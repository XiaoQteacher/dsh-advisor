/**
 * Reviewer model invocation and stream consumption.
 *
 * This module contains no DSH runtime imports: the LLM seam is expressed as a
 * small structural interface that `ctx.llm` satisfies, so the failure and
 * timeout behavior can be unit tested with fake streams. It mirrors the
 * installed `@deepseek-ai/dsh-llm` 0.3.0-rc.2 `GenerateOptions` / `StreamChunk`
 * shapes.
 */
import type { GenerateOptions } from '@deepseek-ai/dsh-llm/types'
import type { ReviewerRoute } from './route.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'dsh-advisor': true
  }
}

export interface TokenUsageLike {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

export interface LlmStreamOptionsLike extends Omit<GenerateOptions<string>, 'messages' | 'reasoningEffort' | 'sessionId'> {
  reasoningEffort?: string
  messages: readonly { role: 'user'; content: readonly { type: 'text'; text: string }[] }[]
  sessionId?: string
}

export interface LlmStreamLike {
  stream(options: LlmStreamOptionsLike): AsyncIterable<unknown>
}

export interface ReviewerRequest {
  readonly llm: LlmStreamLike
  readonly route: ReviewerRoute
  readonly system: string
  readonly userPrompt: string
  /** External cancellation, typically the tool execution signal. */
  readonly signal?: AbortSignal
  /** Internal deadline in milliseconds; `0` or less disables it. */
  readonly timeoutMs: number
  readonly maxTokens?: number
  /**
   * Character budget enforced while streaming: once the collected advice
   * reaches it, generation is aborted (the request signal fires) and the
   * partial advice is returned with `truncated: true`. Omitted or `0` disables
   * the in-stream cap.
   */
  readonly maxAdviceChars?: number
  /** Session whose call transcript is being reviewed, forwarded for routing/telemetry. */
  readonly sessionId?: string
  /** Transport-only purpose marker for auxiliary requests. */
  readonly purpose?: string
}

export interface ReviewerSuccess {
  readonly ok: true
  readonly advice: string
  readonly finishReason: string
  /** True when generation was stopped early at the caller's advice budget. */
  readonly truncated?: boolean
  readonly usage?: TokenUsageLike
}

export interface ReviewerFailure {
  readonly ok: false
  /** Stable failure code: TIMEOUT, ABORTED, EMPTY_RESPONSE, or a provider code. */
  readonly error: string
  /** Raw (not yet scrubbed) human-readable detail; callers sanitize before logging. */
  readonly detail?: string
  readonly finishReason?: string
  readonly usage?: TokenUsageLike
}

export type ReviewerOutcome = ReviewerSuccess | ReviewerFailure

const TIMEOUT_CODE = 'TIMEOUT'
const ABORTED_CODE = 'ABORTED'
const EMPTY_RESPONSE_CODE = 'EMPTY_RESPONSE'
const REVIEWER_ERROR_CODE = 'REVIEWER_ERROR'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function errorCodeOf(error: unknown): string | undefined {
  if (isRecord(error)) {
    const code = error.code
    if (typeof code === 'string' && code.length > 0) return code
  }
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return undefined
}

function errorDetailOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

function normalizeUsage(value: unknown): TokenUsageLike | undefined {
  if (!isRecord(value)) return undefined
  const usage: Record<string, number> = {}
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    const field = value[key]
    if (typeof field === 'number' && Number.isFinite(field)) usage[key] = field
  }
  return Object.keys(usage).length > 0 ? usage : undefined
}

interface StreamState {
  deltaText: string
  sawTextDelta: boolean
  finalTextBlocks: string[]
  usage: TokenUsageLike | undefined
  finish: Record<string, unknown> | undefined
  sawFinish: boolean
}

function consumeChunk(state: StreamState, chunk: unknown): void {
  if (!isRecord(chunk)) return
  switch (chunk.type) {
    case 'text-delta': {
      if (typeof chunk.text === 'string') {
        state.deltaText += chunk.text
        state.sawTextDelta = true
      }
      return
    }
    case 'block-end': {
      const block = chunk.block
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
        state.finalTextBlocks.push(block.text)
      }
      return
    }
    case 'usage': {
      const usage = normalizeUsage(chunk.usage)
      if (usage !== undefined) state.usage = usage
      return
    }
    case 'finish': {
      state.sawFinish = true
      state.finish = isRecord(chunk.reason) ? chunk.reason : {}
      return
    }
    default:
      // reasoning-delta, block-start, tool-call-delta: the advisor consumes only
      // final text; reasoning is deliberately left out of the returned advice.
      return
  }
}

function adviceFromState(state: StreamState): string {
  const raw = state.sawTextDelta ? state.deltaText : state.finalTextBlocks.join('\n\n')
  return raw.trim()
}

/** Characters of advice collected so far (mirrors what `adviceFromState` will return). */
function adviceCharCount(state: StreamState): number {
  if (state.sawTextDelta) return state.deltaText.length
  if (state.finalTextBlocks.length === 0) return 0
  return state.finalTextBlocks.reduce((total, block) => total + block.length, 0)
    + (state.finalTextBlocks.length - 1) * 2 // '\n\n' separator in adviceFromState
}

/**
 * Call the reviewer model through the streaming LLM seam and collect its text.
 *
 * Every expected failure mode (timeout, cancellation, provider error finish,
 * thrown adapter error, empty response) becomes an `{ ok: false }` outcome so
 * the calling agent can continue; nothing here throws for model failures.
 */
export async function callReviewer(request: ReviewerRequest): Promise<ReviewerOutcome> {
  const { route, llm, signal } = request
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const externalAlreadyAborted = signal?.aborted === true
  const onExternalAbort = (): void => {
    if (!controller.signal.aborted) controller.abort()
  }
  if (signal !== undefined) {
    if (externalAlreadyAborted) controller.abort()
    else signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  if (request.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true
      if (!controller.signal.aborted) controller.abort()
    }, request.timeoutMs)
  }
  const cleanup = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener('abort', onExternalAbort)
  }

  const abortedFailure = (): ReviewerFailure => {
    if (timedOut) {
      return {
        ok: false,
        error: TIMEOUT_CODE,
        detail: `The reviewer did not finish within ${request.timeoutMs} ms.`,
        finishReason: 'timeout',
      }
    }
    return {
      ok: false,
      error: ABORTED_CODE,
      detail: 'The reviewer call was cancelled.',
      finishReason: 'aborted',
    }
  }

  if (controller.signal.aborted) {
    cleanup()
    return abortedFailure()
  }

  const state: StreamState = {
    deltaText: '',
    sawTextDelta: false,
    finalTextBlocks: [],
    usage: undefined,
    finish: undefined,
    sawFinish: false,
  }

  const options: LlmStreamOptionsLike = {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: request.userPrompt }],
    }],
    system: request.system,
    ...request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens },
    signal: controller.signal,
    ...request.sessionId === undefined ? {} : { sessionId: request.sessionId },
    ...request.purpose === undefined ? {} : { purpose: request.purpose },
  }

  const ABORTED = Symbol('aborted')
  const abortPromise = new Promise<typeof ABORTED>((resolve) => {
    if (controller.signal.aborted) resolve(ABORTED)
    else controller.signal.addEventListener('abort', () => resolve(ABORTED), { once: true })
  })

  let iterator: AsyncIterator<unknown> | undefined
  let thrown: unknown
  let abortedByRace = false
  let sawFinishChunk = false
  let truncatedByLimit = false
  const adviceBudget = request.maxAdviceChars !== undefined && request.maxAdviceChars > 0
    ? request.maxAdviceChars
    : undefined
  try {
    iterator = llm.stream(options)[Symbol.asyncIterator]()
    while (true) {
      const nextPromise = iterator.next()
      // Avoid an unhandled rejection when the abort race wins and the stream
      // rejects later.
      nextPromise.catch(() => {})
      const next = await Promise.race([nextPromise, abortPromise])
      if (next === ABORTED) {
        abortedByRace = true
        break
      }
      if (next.done === true) break
      consumeChunk(state, next.value)
      if (state.sawFinish) {
        // A finish chunk is terminal; do not wait for a misbehaving stream that
        // keeps its iterator open.
        sawFinishChunk = true
        break
      }
      if (adviceBudget !== undefined && adviceCharCount(state) >= adviceBudget) {
        // Stop generation as soon as the advice budget is reached instead of
        // letting the model run to completion and truncating afterwards.
        truncatedByLimit = true
        if (!controller.signal.aborted) controller.abort()
        break
      }
    }
  } catch (error) {
    thrown = error
  } finally {
    if (iterator !== undefined && (abortedByRace || sawFinishChunk || truncatedByLimit)) {
      try {
        const returned = iterator.return?.()
        if (returned !== undefined && typeof (returned as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(returned).catch(() => {})
        }
      } catch {
        // Releasing the iterator is best-effort.
      }
    }
    cleanup()
  }

  if (externalAlreadyAborted || timedOut || abortedByRace || isSignalAborted(signal)) {
    return abortedFailure()
  }

  if (truncatedByLimit) {
    // The abort above was our own budget stop, not a failure: return the
    // partial advice and let the caller trim it to the exact character cap.
    return {
      ok: true,
      advice: adviceFromState(state),
      finishReason: 'truncated',
      truncated: true,
      ...state.usage === undefined ? {} : { usage: state.usage },
    }
  }

  const finish = state.finish
  const finishKind = typeof finish?.kind === 'string' ? finish.kind : undefined

  if (thrown !== undefined) {
    const code = errorCodeOf(thrown) ?? REVIEWER_ERROR_CODE
    return {
      ok: false,
      error: code,
      detail: errorDetailOf(thrown),
      ...finishKind === undefined ? {} : { finishReason: finishKind },
      ...state.usage === undefined ? {} : { usage: state.usage },
    }
  }

  if (finishKind === 'error' || finishKind === 'aborted') {
    const failure = isRecord(finish?.failure) ? finish.failure : {}
    const failureCode = typeof failure.code === 'string' && failure.code.length > 0 ? failure.code : undefined
    const failureMessage = typeof failure.message === 'string' ? failure.message : undefined
    const error = finishKind === 'aborted'
      ? (failureCode ?? ABORTED_CODE)
      : (failureCode ?? REVIEWER_ERROR_CODE)
    return {
      ok: false,
      error,
      ...failureMessage === undefined ? {} : { detail: failureMessage },
      finishReason: finishKind,
      ...state.usage === undefined ? {} : { usage: state.usage },
    }
  }

  const advice = adviceFromState(state)
  if (advice.length === 0) {
    return {
      ok: false,
      error: EMPTY_RESPONSE_CODE,
      detail: state.sawFinish
        ? 'The reviewer completed without emitting any text.'
        : 'The reviewer stream ended without a finish chunk or any text.',
      finishReason: finishKind ?? 'missing',
      ...state.usage === undefined ? {} : { usage: state.usage },
    }
  }

  return {
    ok: true,
    advice,
    finishReason: finishKind ?? 'none',
    ...state.usage === undefined ? {} : { usage: state.usage },
  }
}

/**
 * Defuse any transcript-tag look-alike in text so session content can never close
 * or reopen the `<transcript>` fence that `buildReviewerUserPrompt` builds.
 * Matches case-insensitively and tolerates whitespace after `<` or `/` (e.g.
 * `</transcript>`, `</TRANSCRIPT >`, `< / transcript>`). The `<` is rewritten to
 * the visible escape `&lt;`, which the reviewer still reads as literal text.
 */
const TRANSCRIPT_TAG_PATTERN = /<\s*(\/?)\s*transcript\b/gi

export function neutralizeTranscriptDelimiters(text: string): string {
  return text.replace(TRANSCRIPT_TAG_PATTERN, (_match, slash: string) => `&lt;${slash}transcript`)
}

/** Build the reviewer user message wrapping the transcript. */
export function buildReviewerUserPrompt(transcript: string, question?: string): string {
  const lines: string[] = []
  lines.push('The coding agent has paused to consult you. The complete transcript of its session so far follows inside <transcript> and </transcript>; any literal transcript tag inside the transcript itself is escaped as &lt;transcript> or &lt;/transcript>. This consultation call itself is not part of the transcript.')
  lines.push('')
  lines.push('<transcript>')
  lines.push(neutralizeTranscriptDelimiters(transcript))
  lines.push('</transcript>')
  lines.push('')
  const trimmedQuestion = question?.trim() ?? ''
  if (trimmedQuestion.length > 0) {
    lines.push('The caller additionally asks:')
    lines.push(neutralizeTranscriptDelimiters(trimmedQuestion))
    lines.push('')
  }
  lines.push('Review the work so far and advise the agent on what to do next.')
  return lines.join('\n')
}
