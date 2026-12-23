/**
 * dsh-advisor: an independent reviewer model on call for the main agent.
 *
 * Registers:
 *   - the zero-parameter `consult_advisor` tool;
 *   - a system-prompt section describing when to consult the advisor;
 *   - the human `/advisor [question]` command when `ctx.commands` is present.
 *
 * Everything is registered through Cordis effects so plugin unload/HMR leaves
 * no registrations behind.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm' // brings Context.llm type augmentation
import { defineTool, type ToolDefinition, type ToolResult } from '@deepseek-ai/dsh-tools'
import {
  resolveConfig,
  validateConfig,
  type Config as AdvisorConfig,
  type ResolvedConfig,
} from './config.ts'
import {
  consultAdvisor,
  runAdvisorTool,
  type AdvisorAgentLike,
  type AdvisorEngineDeps,
  type AdvisorLogger,
} from './advisor.ts'
import type { DefaultModelSelection } from './route.ts'
import type { LlmStreamLike, LlmStreamOptionsLike } from './reviewer.ts'
import type { AdvisorValue } from './types.ts'
import {
  ADVISOR_GUIDANCE_TEXT,
  ADVISOR_OUTPUT_SCHEMA,
  ADVISOR_RETIREMENT,
  ADVISOR_SECTION_NAME,
  ADVISOR_TOOL_DESCRIPTION,
  ADVISOR_TOOL_NAME,
  failureHint,
  renderAdvisorValue,
} from './prompts.ts'

export { Config } from './config.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'dsh-advisor'

/** Required Host services; optional services are read with `ctx.get()` / `ctx.inject()`. */
export const inject = ['tools', 'llm', 'systemPrompt']

interface ToolRegister {
  register(tool: ToolDefinition): () => void
}

interface SystemPromptLike {
  section(section: {
    name: string
    order: number
    text: string
    interpolate?: boolean
    retirement?: string
  }): () => void
  getSectionOrder(name: string): number
}

interface CommandInvocationLike {
  agent?: AdvisorAgentLike
  rawInput?: string
  signal?: AbortSignal
}

type CommandResultLike =
  | { kind: 'success'; text?: string }
  | { kind: 'error'; text: string }

interface CommandDefinitionLike {
  name: string
  description: string
  input?: { hint: string; attachments?: boolean }
  recordInput?: boolean
  handler: (invocation: CommandInvocationLike) => CommandResultLike | Promise<CommandResultLike>
}

interface CommandsServiceLike {
  register(definition: CommandDefinitionLike): () => void
}

interface DefaultModelServiceLike {
  currentSelection?: () => DefaultModelSelection
}

interface AdvisorContextLike {
  tools: ToolRegister
  systemPrompt: SystemPromptLike
  logger?: AdvisorLogger
  effect?(callback: () => (() => void) | void): () => void
  get?(service: string): unknown
  inject?(deps: string[], callback: (subCtx: Context) => void): unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Map the streaming seam options onto upstream GenerateOptions with explicit
 * field types. Only branded scalar identifiers (sessionId / reasoningEffort)
 * need a narrow brand cast; field names and message shapes are type-checked.
 */
function toGenerateOptions(options: LlmStreamOptionsLike): Parameters<LlmRuntime['stream']>[0] {
  type UpstreamOptions = Parameters<LlmRuntime['stream']>[0]
  return {
    provider: options.provider,
    model: options.model,
    ...options.reasoningEffort === undefined
      ? {} : { reasoningEffort: options.reasoningEffort as NonNullable<UpstreamOptions['reasoningEffort']> },
    messages: options.messages.map(message => ({
      role: 'user' as const,
      content: message.content.map(block => ({ type: 'text' as const, text: block.text })),
    })),
    ...options.system === undefined ? {} : { system: options.system },
    ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
    ...options.signal === undefined ? {} : { signal: options.signal },
    ...options.sessionId === undefined
      ? {} : { sessionId: options.sessionId as UpstreamOptions['sessionId'] },
    // Upstream adapters accept transport-purpose strings; callers may pass a
    // custom `purpose` while the default declared purpose is 'dsh-advisor'.
    ...options.purpose === undefined
      ? {} : { purpose: options.purpose as UpstreamOptions['purpose'] },
  }
}

/** Build the engine dependencies from the live Cordis context and resolved config. */
export function createAdvisorDeps(ctx: Context, config: ResolvedConfig): AdvisorEngineDeps {
  const c = ctx as unknown as AdvisorContextLike
  const llm: LlmStreamLike = {
    stream: options => ctx.llm.stream(toGenerateOptions(options)),
  }
  const defaultSelection = (): DefaultModelSelection | undefined => {
    try {
      const service = c.get?.('agentDefaultModel') as DefaultModelServiceLike | undefined
      const selection = service?.currentSelection?.()
      return isRecord(selection) ? selection as unknown as DefaultModelSelection : undefined
    } catch {
      return undefined
    }
  }
  return {
    llm,
    config,
    ...c.logger === undefined ? {} : { logger: c.logger },
    defaultSelection,
  }
}

function describeMetaForCommand(value: AdvisorValue): string {
  const meta = value.meta
  if (meta === undefined) return ''
  const parts: string[] = []
  if (meta.provider !== undefined && meta.model !== undefined) parts.push(`${meta.provider}/${meta.model}`)
  if (meta.elapsedMs !== undefined) parts.push(`${(meta.elapsedMs / 1000).toFixed(1)}s`)
  if (meta.transcriptChars !== undefined) parts.push(`transcript ${meta.transcriptChars} chars`)
  if (meta.transcriptTruncated === true) parts.push('transcript truncated')
  if (meta.adviceTruncated === true) parts.push('advice truncated')
  return parts.length > 0 ? `\n\n(${parts.join(' · ')})` : ''
}

function commandResult(value: AdvisorValue): CommandResultLike {
  if (value.ok === true && typeof value.advice === 'string') {
    return {
      kind: 'success',
      text: `Advisor advice:\n\n${value.advice}${describeMetaForCommand(value)}`,
    }
  }
  const code = value.error ?? 'ADVISOR_ERROR'
  const hint = value.hint ?? failureHint(code)
  const detail = value.meta?.errorDetail
  return {
    kind: 'error',
    text: `Advisor unavailable (${code}). ${hint}${detail !== undefined && detail.length > 0 ? `\nReason: ${detail}` : ''}`,
  }
}

function presentCall(): { card: 'generic'; title: string; kind: 'other' } {
  return { card: 'generic', title: 'Consulting advisor', kind: 'other' }
}

function presentResult(_args: unknown, result: ToolResult): { card: 'generic'; title?: string; content?: typeof result.content } {
  const meta = isRecord(result.meta) ? result.meta : undefined
  const ok = meta?.ok === true
  const error = meta !== undefined && typeof meta.error === 'string' ? meta.error : undefined
  return {
    card: 'generic',
    title: ok ? 'Advisor reviewed the session' : `Advisor unavailable${error === undefined ? '' : ` (${error})`}`,
    content: result.content,
  }
}

/**
 * Register the advisor tool, guidance section and (when available) `/advisor`.
 * @param ctx - plugin context; `tools`, `llm`, `systemPrompt` are injected.
 * @param config - validated Loader configuration with defaults materialized.
 */
export function apply(ctx: Context, config: AdvisorConfig): void {
  const resolved = resolveConfig(config)
  if (!resolved.enabled) return
  validateConfig(resolved)

  const c = ctx as unknown as AdvisorContextLike
  const deps = createAdvisorDeps(ctx, resolved)

  // 1. When-to-consult guidance visible to the main model.
  c.systemPrompt.section({
    name: ADVISOR_SECTION_NAME,
    // No advisor-specific slot exists in SECTION_ORDERS (0.3.0-rc.2); place the
    // guidance at the end with the persona suffix so it reads after tool guidance.
    order: c.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
    text: ADVISOR_GUIDANCE_TEXT,
    interpolate: false,
    retirement: ADVISOR_RETIREMENT,
  })

  // 2. The zero-parameter consult_advisor tool.
  c.tools.register(defineTool({
    name: ADVISOR_TOOL_NAME,
    host: 'independent',
    description: ADVISOR_TOOL_DESCRIPTION,
    parameters: {},
    output: {
      schema: ADVISOR_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderAdvisorValue(value as AdvisorValue) }],
      presentationMeta: (_args, value) => {
        const v = value as AdvisorValue
        return {
          ok: v.ok === true,
          ...v.error === undefined ? {} : { error: v.error },
          ...v.meta?.provider === undefined ? {} : { provider: v.meta.provider },
          ...v.meta?.model === undefined ? {} : { model: v.meta.model },
          ...v.meta?.routeSource === undefined ? {} : { routeSource: v.meta.routeSource },
          ...v.meta?.elapsedMs === undefined ? {} : { elapsedMs: v.meta.elapsedMs },
          ...v.meta?.transcriptTruncated === undefined ? {} : { transcriptTruncated: v.meta.transcriptTruncated },
        }
      },
    },
    timeoutMs: resolved.timeoutMs + 5_000,
    // Read-only consultation: safe to overlap with sibling tool calls. The
    // transcript comes from readEvents(), which captures an immutable prefix
    // when called, so later appends cannot change the consulted snapshot.
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const agent = exec.agent as unknown as AdvisorAgentLike | undefined
      return runAdvisorTool(deps, {
        ...agent === undefined ? {} : { agent },
        signal: exec.signal,
      })
    },
    presentCall,
    presentResult: (args, result) => presentResult(args, result),
  }))

  // 3. Optional human `/advisor [question]` command. Prefer ctx.inject so a
  // late-mounted or hot-reloaded `commands` service registers/rebinds cleanly.
  if (resolved.registerCommand) {
    const definition: CommandDefinitionLike = {
      name: 'advisor',
      description: 'Consult the advisor (independent reviewer model) about the current session',
      input: { hint: '[optional question for the advisor]' },
      recordInput: false,
      async handler(invocation) {
        const result = await consultAdvisor(deps, {
          ...invocation.agent === undefined ? {} : { agent: invocation.agent },
          ...invocation.signal === undefined ? {} : { signal: invocation.signal },
          ...typeof invocation.rawInput === 'string' ? { question: invocation.rawInput } : {},
        })
        return commandResult(result)
      },
    }
    const registerOn = (commands: CommandsServiceLike, host: AdvisorContextLike): void => {
      if (typeof host.effect === 'function') host.effect(() => commands.register(definition))
      else commands.register(definition)
    }
    if (typeof c.inject === 'function') {
      void c.inject(['commands'], (subCtx) => {
        const sub = subCtx as unknown as AdvisorContextLike & { commands?: CommandsServiceLike }
        const commands = sub.commands ?? (sub.get?.('commands') as CommandsServiceLike | undefined)
        if (commands !== undefined && typeof commands.register === 'function') registerOn(commands, sub)
      })
    } else {
      // Fallback for minimal embedding/test contexts that lack ctx.inject.
      const commands = c.get?.('commands') as CommandsServiceLike | undefined
      if (commands !== undefined && typeof commands.register === 'function') {
        registerOn(commands, c)
      } else {
        try {
          c.logger?.info?.('dsh-advisor: commands service is not mounted; /advisor command was not registered.')
        } catch {
          // Best-effort logging.
        }
      }
    }
  }

  if (resolved.debug) {
    try {
      c.logger?.info?.(
        `dsh-advisor: loaded reviewerRoute=${(resolved.provider ?? '<session model>').replace(/[\r\n]+/g, ' ')}`
        + `/${(resolved.model ?? '<session model>').replace(/[\r\n]+/g, ' ')}`
        + ` maxTranscriptChars=${resolved.maxTranscriptChars} timeoutMs=${resolved.timeoutMs}`
        + ` maxAdviceChars=${resolved.maxAdviceChars}`,
      )
    } catch {
      // Best-effort logging.
    }
  }
}
