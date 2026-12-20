/**
 * Advisor consultation orchestration.
 *
 * Flow: read the Session's append-only event log -> project a transcript ->
 * resolve a reviewer route (explicit config; otherwise, when fallback is
 * enabled: the session's folded request header/context, the Agent's current
 * selection, the latest route recorded in the event log, then the profile
 * default) -> call the reviewer model -> return a canonical `AdvisorValue`.
 * Every expected failure becomes `{ ok: false }`
 * (logged as one line without prompt or credential content); no model failure
 * is allowed to throw into the main agent loop.
 */
import type { ResolvedConfig } from './config.ts'
import {
  composeReviewerSystemPrompt,
  failureHint,
} from './prompts.ts'
import {
  redactSecrets,
} from './redact.ts'
import {
  buildReviewerUserPrompt,
  callReviewer,
  type LlmStreamLike,
  type TokenUsageLike,
} from './reviewer.ts'
import {
  resolveReviewerRoute,
  type DefaultModelSelection,
  type ReviewerRoute,
} from './route.ts'
import {
  buildTranscript,
  truncateEnd,
  type TranscriptEvent,
  type TranscriptMessage,
  type TranscriptMeta,
} from './transcript.ts'
import { compactMeta, type AdvisorMeta, type AdvisorValue } from './types.ts'

export interface AdvisorSessionLike {
  readonly id?: string
  readEvents?: (fromSeq?: number, toSeqExclusive?: number) => Promise<readonly TranscriptEvent[]>
  snapshotEvents?: (fromSeq?: number, toSeqExclusive?: number) => readonly TranscriptEvent[]
  deriveEventMessage?: (event: unknown) => TranscriptMessage | null
  requestHeader?: () => unknown
  requestContext?: () => unknown
}

export interface AdvisorAgentLike {
  readonly id?: string
  readonly session?: AdvisorSessionLike
  /** Live `Agent.model.current()` selection accessor. */
  readonly model?: { current?: () => unknown }
}

export interface AdvisorLogger {
  warn?(message: string): void
  info?(message: string): void
  debug?(message: string): void
}

export interface AdvisorEngineDeps {
  readonly llm: LlmStreamLike
  readonly config: ResolvedConfig
  readonly logger?: AdvisorLogger
  /** Profile-wide default selection, used only when no session/agent route exists. */
  readonly defaultSelection?: () => DefaultModelSelection | undefined
  readonly now?: () => number
}

export interface AdvisorConsultInput {
  readonly agent?: AdvisorAgentLike
  readonly session?: AdvisorSessionLike
  readonly sessionId?: string
  readonly signal?: AbortSignal
  /** Optional extra question (used by the `/advisor [question]` command). */
  readonly question?: string
  /** Transport-only purpose marker; defaults to `dsh-advisor`. */
  readonly purpose?: string
}

export interface AdvisorToolExecLike {
  readonly agent?: AdvisorAgentLike
  readonly signal?: AbortSignal
}

const DEFAULT_PURPOSE = 'dsh-advisor'

class AdvisorSessionError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'AdvisorSessionError'
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

/** Scrub and bound a diagnostic string before it is logged or returned. */
export function sanitizeDetail(input: string): string {
  const redacted = redactSecrets(input).text
  return truncateEnd(redacted, 600)
}

function routeMeta(route: ReviewerRoute | undefined): AdvisorMeta {
  if (route === undefined) return {}
  return {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
    routeSource: route.source,
  }
}

function usageMeta(usage: TokenUsageLike | undefined): AdvisorMeta {
  if (usage === undefined) return {}
  return {
    ...typeof usage.inputTokens === 'number' ? { inputTokens: usage.inputTokens } : {},
    ...typeof usage.outputTokens === 'number' ? { outputTokens: usage.outputTokens } : {},
  }
}

function transcriptMeta(meta: TranscriptMeta | undefined): AdvisorMeta {
  if (meta === undefined) return {}
  return {
    transcriptEntries: meta.totalEntries,
    transcriptChars: meta.transcriptChars,
    transcriptTruncated: meta.truncated,
    transcriptOmittedEntries: meta.omittedEntries,
    redactions: meta.redactions,
  }
}

function readAgentSelection(agent: AdvisorAgentLike | undefined): DefaultModelSelection | undefined {
  if (agent?.model === undefined || typeof agent.model.current !== 'function') return undefined
  try {
    const selection = agent.model.current()
    if (!isRecord(selection)) return undefined
    const provider = typeof selection.provider === 'string' ? selection.provider : undefined
    const model = typeof selection.model === 'string' ? selection.model : undefined
    const reasoningEffort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort : undefined
    if (provider === undefined || model === undefined) return undefined
    return { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } }
  } catch {
    return undefined
  }
}

async function readSessionEvents(session: AdvisorSessionLike): Promise<readonly TranscriptEvent[]> {
  if (typeof session.readEvents === 'function') {
    const events = await session.readEvents()
    if (!Array.isArray(events)) throw new AdvisorSessionError('SESSION_READ_FAILED', 'Session.readEvents() did not return an array.')
    return events as readonly TranscriptEvent[]
  }
  if (typeof session.snapshotEvents === 'function') {
    const events = session.snapshotEvents()
    if (!Array.isArray(events)) throw new AdvisorSessionError('SESSION_READ_FAILED', 'Session.snapshotEvents() did not return an array.')
    return events as readonly TranscriptEvent[]
  }
  throw new AdvisorSessionError('SESSION_UNREADABLE', 'The session exposes neither readEvents() nor snapshotEvents().')
}

function logFailure(deps: AdvisorEngineDeps, message: string): void {
  deps.logger?.warn?.(message)
}

/**
 * Run one consultation. Never throws for model/session/configuration failures;
 * returns `{ ok: false, error, hint, meta? }` so the main agent can continue.
 */
export async function consultAdvisor(deps: AdvisorEngineDeps, input: AdvisorConsultInput): Promise<AdvisorValue> {
  const { config } = deps
  const now = deps.now ?? Date.now
  const startedAt = now()
  let route: ReviewerRoute | undefined
  let transcriptStats: TranscriptMeta | undefined

  const failure = (
    code: string,
    detail?: string,
    extra?: { finishReason?: string; usage?: TokenUsageLike },
  ): AdvisorValue => {
    const safeDetail = detail === undefined ? undefined : sanitizeDetail(detail)
    const meta = compactMeta({
      ...routeMeta(route),
      elapsedMs: Math.max(0, now() - startedAt),
      ...transcriptMeta(transcriptStats),
      ...(extra?.finishReason === undefined ? {} : { finishReason: extra.finishReason }),
      ...usageMeta(extra?.usage),
      ...safeDetail === undefined || safeDetail.length === 0 ? {} : { errorDetail: safeDetail },
    })
    logFailure(
      deps,
      `dsh-advisor: consultation failed code=${code}`
      + `${route === undefined ? '' : ` provider=${route.provider} model=${route.model}`}`
      + ` elapsedMs=${String(Math.max(0, now() - startedAt))}`
      + `${safeDetail === undefined || safeDetail.length === 0 ? '' : ` detail=${safeDetail}`}`,
    )
    return {
      ok: false,
      error: code,
      hint: failureHint(code),
      ...Object.keys(meta).length === 0 ? {} : { meta },
    }
  }

  try {
    const session = input.session ?? input.agent?.session
    if (session === undefined) {
      return failure('NO_ADVISOR_SESSION', 'No session is attached to this execution.')
    }
    // Prefer the Session's own id; the Agent id is a Session-backed identity
    // in DSH, but session.id is the semantically direct source.
    const sessionId = input.sessionId
      ?? (typeof session.id === 'string' && session.id.length > 0 ? session.id : undefined)
      ?? (typeof input.agent?.id === 'string' && input.agent.id.length > 0 ? input.agent.id : undefined)

    let events: readonly TranscriptEvent[]
    try {
      events = await readSessionEvents(session)
    } catch (error) {
      return failure(
        error instanceof AdvisorSessionError ? error.code : 'SESSION_READ_FAILED',
        errorDetail(error),
      )
    }

    if (isSignalAborted(input.signal)) {
      return failure('ABORTED', 'The consultation was cancelled before the reviewer call.')
    }

    const projector = typeof session.deriveEventMessage === 'function'
      ? (event: TranscriptEvent): TranscriptMessage | null => session.deriveEventMessage!(event)
      : undefined

    const transcript = buildTranscript(
      events,
      {
        maxTranscriptChars: config.maxTranscriptChars,
        maxToolResultChars: config.maxToolResultChars,
        maxToolArgsChars: config.maxToolArgsChars,
        includeReasoning: config.includeReasoning,
        includeInjectedContext: config.includeInjectedContext,
      },
      projector,
    )
    transcriptStats = transcript.meta
    if (transcript.meta.totalEntries === 0 || transcript.text.trim().length === 0) {
      return failure('NO_TRANSCRIPT', 'The session has no conversation content to send to the advisor yet.')
    }

    const agentSelection = readAgentSelection(input.agent)
    const defaultSelection = deps.defaultSelection?.()
    const resolvedRoute = resolveReviewerRoute({
      config,
      session,
      events,
      ...agentSelection === undefined ? {} : { agentSelection },
      ...defaultSelection === undefined ? {} : { defaultSelection },
    })
    if (resolvedRoute === undefined) {
      return failure('NO_REVIEWER_ROUTE', 'No reviewer route could be resolved from configuration, the agent, the session log, or the profile default.')
    }
    route = resolvedRoute

    if (isSignalAborted(input.signal)) {
      return failure('ABORTED', 'The consultation was cancelled before the reviewer call.')
    }

    let question: string | undefined
    if (input.question !== undefined && input.question.trim().length > 0) {
      question = redactSecrets(input.question.trim()).text
    }
    const system = composeReviewerSystemPrompt(config.reviewerSystemPrompt)
    const userPrompt = buildReviewerUserPrompt(transcript.text, question)
    const outcome = await callReviewer({
      llm: deps.llm,
      route,
      system,
      userPrompt,
      ...input.signal === undefined ? {} : { signal: input.signal },
      timeoutMs: config.timeoutMs,
      maxAdviceChars: config.maxAdviceChars,
      ...config.reviewerMaxTokens === undefined ? {} : { maxTokens: config.reviewerMaxTokens },
      ...sessionId === undefined ? {} : { sessionId },
      purpose: input.purpose ?? DEFAULT_PURPOSE,
    })

    if (!outcome.ok) {
      return failure(outcome.error, outcome.detail, {
        ...outcome.finishReason === undefined ? {} : { finishReason: outcome.finishReason },
        ...outcome.usage === undefined ? {} : { usage: outcome.usage },
      })
    }

    const adviceScrub = redactSecrets(outcome.advice)
    let advice = adviceScrub.text
    const adviceTruncated = outcome.truncated === true || advice.length > config.maxAdviceChars
    if (adviceTruncated) advice = truncateEnd(advice, config.maxAdviceChars)
    if (advice.trim().length === 0) {
      return failure('EMPTY_RESPONSE', 'The reviewer advice was empty after scrubbing.', {
        ...outcome.finishReason === undefined ? {} : { finishReason: outcome.finishReason },
        ...outcome.usage === undefined ? {} : { usage: outcome.usage },
      })
    }
    const elapsedMs = Math.max(0, now() - startedAt)
    const meta = compactMeta({
      ...routeMeta(route),
      elapsedMs,
      transcriptEntries: transcript.meta.totalEntries,
      transcriptChars: transcript.meta.transcriptChars,
      transcriptTruncated: transcript.meta.truncated,
      transcriptOmittedEntries: transcript.meta.omittedEntries,
      redactions: transcript.meta.redactions + adviceScrub.redactions,
      adviceChars: advice.length,
      adviceTruncated,
      finishReason: outcome.finishReason,
      ...usageMeta(outcome.usage),
    })
    if (config.debug) {
      deps.logger?.info?.(
        `dsh-advisor: consultation ok provider=${route.provider} model=${route.model} elapsedMs=${String(elapsedMs)}`
        + ` transcriptEntries=${String(transcript.meta.totalEntries)} transcriptChars=${String(transcript.meta.transcriptChars)}`
        + ` transcriptTruncated=${String(transcript.meta.truncated)} adviceChars=${String(advice.length)}`,
      )
    }
    return { ok: true, advice, meta }
  } catch (error) {
    return failure('ADVISOR_ERROR', errorDetail(error))
  }
}

/** Execute one `consult_advisor` tool call against `exec.agent.session`. */
export async function runAdvisorTool(deps: AdvisorEngineDeps, exec: AdvisorToolExecLike): Promise<AdvisorValue> {
  if (isSignalAborted(exec.signal)) {
    logFailure(deps, 'dsh-advisor: consultation failed code=ABORTED (signal already aborted)')
    return { ok: false, error: 'ABORTED', hint: failureHint('ABORTED') }
  }
  if (exec.agent?.session === undefined) {
    logFailure(deps, 'dsh-advisor: consultation failed code=NO_ADVISOR_SESSION (no agent session on tool execution)')
    return { ok: false, error: 'NO_ADVISOR_SESSION', hint: failureHint('NO_ADVISOR_SESSION') }
  }
  return consultAdvisor(deps, {
    agent: exec.agent,
    ...exec.signal === undefined ? {} : { signal: exec.signal },
  })
}
