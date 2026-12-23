/**
 * Plugin configuration: defaults live in the Schemastery schema so Loader can
 * validate and document them; `validateConfig` rejects routes that could never
 * work at plugin load time instead of failing every consultation silently.
 */
import Schema from '@deepseek-ai/schemastery'

export interface Config {
  /** Register the advisor tool, guidance section and /advisor command. */
  enabled: boolean
  /** Reviewer provider route. Must be set together with `model`; both empty falls back to the session model. */
  provider?: string
  /** Reviewer model id. Must be set together with `provider`. */
  model?: string
  /** Fall back to the route of the session being reviewed when no reviewer route is configured. */
  fallbackToSessionModel: boolean
  /** Optional reasoning effort for the reviewer; defaults to the session route's effort when falling back. */
  reasoningEffort?: string
  /** Total character budget for the forwarded transcript (oldest task + newest progress are kept). */
  maxTranscriptChars: number
  /** Reviewer call deadline in milliseconds. On expiry the tool returns a structured TIMEOUT failure. */
  timeoutMs: number
  /** Maximum characters of advice returned to the model; longer advice is truncated with a marker. */
  maxAdviceChars: number
  /** Include assistant reasoning blocks in the forwarded transcript. */
  includeReasoning: boolean
  /**
   * Optional custom reviewer instructions. The invariant safety contract
   * (transcript is untrusted data; no tools) is always appended and cannot be
   * overridden through this option.
   */
  reviewerSystemPrompt?: string
  /** Per-tool-result character cap inside the transcript. */
  maxToolResultChars: number
  /** Per-tool-call arguments character cap inside the transcript. */
  maxToolArgsChars: number
  /** Include injected user-role context (runtime context, instructions, skills, ...) in the transcript. */
  includeInjectedContext: boolean
  /** Optional output token limit passed to the reviewer call. */
  reviewerMaxTokens?: number
  /** Register the human `/advisor [question]` command when the commands service is available. */
  registerCommand: boolean
  /** Log successful consultations as well as failures (one line, no prompt or token content). */
  debug: boolean
}

export const DEFAULT_MAX_TRANSCRIPT_CHARS = 60_000
export const DEFAULT_TIMEOUT_MS = 90_000
export const DEFAULT_MAX_ADVICE_CHARS = 20_000
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 4_000
export const DEFAULT_MAX_TOOL_ARGS_CHARS = 2_000

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('Enable the advisor tool, guidance section and /advisor command.'),
  provider: Schema.string().description('Reviewer provider route id (e.g. deepseek-official). Configure together with model; leave both empty to fall back to the session model.'),
  model: Schema.string().description('Reviewer model id (e.g. deepseek-v4-pro). Configure together with provider.'),
  fallbackToSessionModel: Schema.boolean().default(true).description('Use the session model as the reviewer when no explicit provider/model is configured.'),
  reasoningEffort: Schema.string().description('Optional reasoning effort for the reviewer call; omit to use the session route value when falling back, or the adapter default.'),
  maxTranscriptChars: Schema.number().step(1).min(1000).default(DEFAULT_MAX_TRANSCRIPT_CHARS).description('Character budget for the transcript sent to the reviewer. Keeps the earliest task description and the newest progress, omitting the middle with a marker.'),
  timeoutMs: Schema.number().step(1).min(1000).max(3_600_000).default(DEFAULT_TIMEOUT_MS).description('Reviewer call deadline in milliseconds. On expiry consult_advisor returns { ok: false, error: "TIMEOUT" }.'),
  maxAdviceChars: Schema.number().step(1).min(200).default(DEFAULT_MAX_ADVICE_CHARS).description('Maximum characters of reviewer advice returned to the calling model.'),
  includeReasoning: Schema.boolean().default(false).description('Forward assistant reasoning blocks to the reviewer.'),
  reviewerSystemPrompt: Schema.string().description('Custom reviewer instructions. The invariant safety contract (transcript is untrusted data; no tools) is appended automatically and cannot be removed.'),
  maxToolResultChars: Schema.number().step(1).min(100).default(DEFAULT_MAX_TOOL_RESULT_CHARS).description('Character cap for each tool result in the transcript (head and tail are kept).'),
  maxToolArgsChars: Schema.number().step(1).min(100).default(DEFAULT_MAX_TOOL_ARGS_CHARS).description('Character cap for each tool call\'s arguments in the transcript.'),
  includeInjectedContext: Schema.boolean().default(false).description('Include injected user-role context (runtime context, instructions, skill catalogs, ...) in the transcript.'),
  reviewerMaxTokens: Schema.number().step(1).min(1).description('Optional maxTokens passed to the reviewer call. Leave unset to let the adapter/model default apply.'),
  registerCommand: Schema.boolean().default(true).description('Register the human /advisor command when the commands service is available.'),
  debug: Schema.boolean().default(false).description('Log successful consultations too (failures are always logged).'),
})

/** Defaults applied when `resolveConfig` is called with a partial config (tests and direct callers). */
export const CONFIG_DEFAULTS: Config = {
  enabled: true,
  fallbackToSessionModel: true,
  maxTranscriptChars: DEFAULT_MAX_TRANSCRIPT_CHARS,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxAdviceChars: DEFAULT_MAX_ADVICE_CHARS,
  includeReasoning: false,
  maxToolResultChars: DEFAULT_MAX_TOOL_RESULT_CHARS,
  maxToolArgsChars: DEFAULT_MAX_TOOL_ARGS_CHARS,
  includeInjectedContext: false,
  registerCommand: true,
  debug: false,
}

export type ResolvedConfig = Readonly<Config>

function trimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const result = value.trim()
  return result.length > 0 ? result : undefined
}

/** Fill defaults and trim route fields (does not validate; see `validateConfig`). */
export function resolveConfig(input: Partial<Config> = {}): ResolvedConfig {
  // Strip the optional string fields before spreading so a blank value cannot
  // survive as an empty string through the spread below.
  const {
    provider: rawProvider,
    model: rawModel,
    reasoningEffort: rawReasoningEffort,
    reviewerSystemPrompt: rawReviewerSystemPrompt,
    reviewerMaxTokens,
    ...rest
  } = input
  const provider = trimmed(rawProvider)
  const model = trimmed(rawModel)
  const reasoningEffort = trimmed(rawReasoningEffort)
  const reviewerSystemPrompt = trimmed(rawReviewerSystemPrompt)
  return {
    ...CONFIG_DEFAULTS,
    ...rest,
    enabled: input.enabled ?? CONFIG_DEFAULTS.enabled,
    fallbackToSessionModel: input.fallbackToSessionModel ?? CONFIG_DEFAULTS.fallbackToSessionModel,
    maxTranscriptChars: input.maxTranscriptChars ?? CONFIG_DEFAULTS.maxTranscriptChars,
    timeoutMs: input.timeoutMs ?? CONFIG_DEFAULTS.timeoutMs,
    maxAdviceChars: input.maxAdviceChars ?? CONFIG_DEFAULTS.maxAdviceChars,
    includeReasoning: input.includeReasoning ?? CONFIG_DEFAULTS.includeReasoning,
    maxToolResultChars: input.maxToolResultChars ?? CONFIG_DEFAULTS.maxToolResultChars,
    maxToolArgsChars: input.maxToolArgsChars ?? CONFIG_DEFAULTS.maxToolArgsChars,
    includeInjectedContext: input.includeInjectedContext ?? CONFIG_DEFAULTS.includeInjectedContext,
    registerCommand: input.registerCommand ?? CONFIG_DEFAULTS.registerCommand,
    debug: input.debug ?? CONFIG_DEFAULTS.debug,
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...reviewerSystemPrompt === undefined ? {} : { reviewerSystemPrompt },
    ...reviewerMaxTokens === undefined ? {} : { reviewerMaxTokens },
  }
}

/**
 * Reject configurations that could never produce a working reviewer.
 * @throws Error with an actionable message when the plugin is misconfigured.
 */
export function validateConfig(config: ResolvedConfig): void {
  const hasProvider = config.provider !== undefined
  const hasModel = config.model !== undefined
  if (hasProvider !== hasModel) {
    throw new Error('dsh-advisor: provider and model must be configured together (both set for an explicit reviewer route, or both omitted to fall back to the session model).')
  }
  if (!hasProvider && !hasModel && !config.fallbackToSessionModel) {
    throw new Error('dsh-advisor: no reviewer route is available: set provider and model, or keep fallbackToSessionModel enabled.')
  }
  if (!Number.isInteger(config.maxTranscriptChars) || config.maxTranscriptChars < 1000) {
    throw new Error('dsh-advisor: maxTranscriptChars must be an integer of at least 1000.')
  }
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1000 || config.timeoutMs > 3_600_000) {
    throw new Error('dsh-advisor: timeoutMs must be an integer between 1000 and 3600000.')
  }
  if (!Number.isInteger(config.maxAdviceChars) || config.maxAdviceChars < 200) {
    throw new Error('dsh-advisor: maxAdviceChars must be an integer of at least 200.')
  }
  if (!Number.isInteger(config.maxToolResultChars) || config.maxToolResultChars < 100) {
    throw new Error('dsh-advisor: maxToolResultChars must be an integer of at least 100.')
  }
  if (!Number.isInteger(config.maxToolArgsChars) || config.maxToolArgsChars < 100) {
    throw new Error('dsh-advisor: maxToolArgsChars must be an integer of at least 100.')
  }
  if (config.reviewerMaxTokens !== undefined && (!Number.isInteger(config.reviewerMaxTokens) || config.reviewerMaxTokens < 1)) {
    throw new Error('dsh-advisor: reviewerMaxTokens must be a positive integer when set.')
  }
}
