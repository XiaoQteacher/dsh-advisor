/**
 * Derive a reviewer-facing transcript from the append-only Session event log,
 * then fit it into a character budget and scrub credentials.
 *
 * The transcript is deliberately built from the raw event log rather than from
 * `Session.deriveMessages()`: the surface projection intentionally hides
 * messages replaced by compaction, while the advisor should see the whole
 * session so far (including the compaction summary node, which is itself a
 * `user/message` with a `replace` surface operation). Message payloads are
 * projected through `Session.deriveEventMessage(event)` when available so the
 * same rules (and any plugin message projections) apply as for model history.
 *
 * This module has no runtime dependency on DSH packages so it can be unit
 * tested in isolation; the structural types below mirror the installed
 * `@deepseek-ai/dsh-session` and `@deepseek-ai/dsh-llm` shapes.
 */
import { redactSecrets } from './redact.ts'

export interface TranscriptContentBlock {
  readonly type?: string
  readonly text?: string
  readonly name?: string
  readonly arguments?: string
  readonly id?: string
  readonly attachment?: { readonly name?: string }
}

export interface TranscriptMessage {
  readonly role?: string
  readonly content?: readonly TranscriptContentBlock[]
  readonly source?: { readonly kind?: string }
  readonly toolCallId?: string
  readonly isError?: boolean
}

export interface TranscriptEvent {
  readonly type?: string
  readonly seq?: number
  readonly data?: unknown
  readonly surfaceOp?: unknown
}

export type TranscriptMessageProjector = (event: TranscriptEvent) => TranscriptMessage | null | undefined

export type TranscriptKind = 'user' | 'injected' | 'summary' | 'assistant' | 'tool_call' | 'tool_result'

export interface TranscriptEntry {
  readonly kind: TranscriptKind
  readonly title: string
  readonly body: string
  readonly seq?: number
}

export interface TranscriptOptions {
  /** Total character budget for the rendered transcript. */
  readonly maxTranscriptChars: number
  /** Per-entry cap for a tool result; `0` disables the cap. */
  readonly maxToolResultChars: number
  /** Per-entry cap for tool-call arguments; `0` disables the cap. */
  readonly maxToolArgsChars: number
  /** Include assistant reasoning blocks in the transcript. */
  readonly includeReasoning: boolean
  /** Include injected user-role context (runtime context, instructions, skills, ...). */
  readonly includeInjectedContext: boolean
}

export interface TranscriptMeta {
  totalEntries: number
  includedEntries: number
  omittedEntries: number
  totalChars: number
  transcriptChars: number
  truncated: boolean
  redactions: number
  userMessages: number
  injectedContexts: number
  assistantMessages: number
  toolCalls: number
  toolResults: number
  compactionSummaries: number
}

export interface TranscriptBuildResult {
  /** Rendered transcript, ready to send to the reviewer. */
  readonly text: string
  /** Cleaned (redacted + per-entry capped) entries, including omitted ones. */
  readonly entries: readonly TranscriptEntry[]
  readonly meta: TranscriptMeta
}

const ENTRY_SEPARATOR = '\n\n'

/** Render one entry as a Markdown-like block. */
export function renderEntry(entry: TranscriptEntry): string {
  return `### ${entry.title}\n${entry.body}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isReplacementSurfaceOp(op: unknown): boolean {
  return isRecord(op) && op.op === 'replace'
}

function fallbackMessage(event: TranscriptEvent): TranscriptMessage | null {
  if (!isRecord(event.data)) return null
  switch (event.type) {
    case 'user/message':
      return event.data as TranscriptMessage
    case 'assistant/message':
    case 'tool/result': {
      const message = (event.data as Record<string, unknown>).message
      return isRecord(message) ? message as TranscriptMessage : null
    }
    default:
      return null
  }
}

function projectMessage(event: TranscriptEvent, project?: TranscriptMessageProjector): TranscriptMessage | null {
  if (project !== undefined) {
    try {
      return project(event) ?? null
    } catch {
      // A malformed or unknown event must not break the transcript: fall back
      // to reading the raw event payload.
      return fallbackMessage(event)
    }
  }
  return fallbackMessage(event)
}

function renderBlocks(blocks: readonly TranscriptContentBlock[] | undefined, includeReasoning: boolean): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (!isRecord(block)) continue
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
        break
      case 'reasoning':
        if (includeReasoning && typeof block.text === 'string' && block.text.length > 0) {
          parts.push(`[reasoning]\n${block.text}`)
        }
        break
      case 'image':
        parts.push('[image omitted]')
        break
      case 'file':
        parts.push(`[file: ${isRecord(block.attachment) && typeof block.attachment.name === 'string' ? block.attachment.name : 'attachment'}]`)
        break
      default:
        // tool-call blocks are represented by their `tool/call` events; control
        // blocks (tool-addition / tool-removal) are not conversation content.
        break
    }
  }
  return parts.join('\n\n')
}

function formatToolArguments(raw: unknown): string {
  if (typeof raw !== 'string') {
    return raw === undefined ? '' : safeJson(raw)
  }
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    return JSON.stringify(JSON.parse(trimmed))
  } catch {
    return raw
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

function shortId(id: string): string {
  return id.length <= 48 ? id : `${id.slice(0, 24)}…${id.slice(-12)}`
}

function toolErrorTag(rawError: unknown): string | undefined {
  if (typeof rawError === 'string' && rawError.length > 0) return `[${rawError}]`
  if (!isRecord(rawError)) return undefined
  const code = typeof rawError.code === 'string' && rawError.code.length > 0 ? rawError.code : undefined
  const reason = typeof rawError.reason === 'string' && rawError.reason.length > 0
    ? rawError.reason
    : typeof rawError.message === 'string' && rawError.message.length > 0 ? rawError.message : undefined
  const detail = [code, reason].filter((part): part is string => part !== undefined).join(' — ')
  return detail.length > 0 ? `[${detail}]` : undefined
}

/**
 * Pure projection of Session events into transcript entries (before redaction,
 * per-entry caps and the global budget). Unknown events are ignored, matching
 * the forward-compatible handling required for plugin-added event types.
 */
export function deriveTranscriptEntries(
  events: readonly TranscriptEvent[],
  options: Pick<TranscriptOptions, 'includeReasoning' | 'includeInjectedContext'>,
  project?: TranscriptMessageProjector,
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  const callNames = new Map<string, string>()

  for (const event of events) {
    if (!isRecord(event)) continue
    const seq = typeof event.seq === 'number' ? event.seq : undefined
    switch (event.type) {
      case 'tool/call': {
        const data = isRecord(event.data) ? event.data : {}
        const callId = typeof data.callId === 'string' ? data.callId : ''
        const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : 'unknown'
        if (callId.length > 0) callNames.set(callId, name)
        const args = formatToolArguments(data.arguments)
        entries.push({
          kind: 'tool_call',
          title: `Tool call: ${name}${callId.length > 0 ? ` (id: ${shortId(callId)})` : ''}`,
          body: args.length > 0 ? args : '(no arguments)',
          ...seq === undefined ? {} : { seq },
        })
        break
      }
      case 'tool/ptc-dispatch': {
        // Programmatic tool-calling (run_code) inner calls do NOT emit tool/call
        // or tool/result events of their own. Each tool/ptc-dispatch record
        // carries the inner arguments and their result together; expand it into
        // a call + result pair so the reviewer sees real inner evidence.
        const data = isRecord(event.data) ? event.data : {}
        const subCallId = typeof data.subCallId === 'string' ? data.subCallId : ''
        const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : 'unknown'
        if (subCallId.length > 0) callNames.set(subCallId, name)
        const args = formatToolArguments(data.arguments)
        entries.push({
          kind: 'tool_call',
          title: `Tool call: ${name}${subCallId.length > 0 ? ` (PTC id: ${shortId(subCallId)})` : ''}`,
          body: args.length > 0 ? args : '(no arguments)',
          ...seq === undefined ? {} : { seq },
        })
        const isError = data.isError === true
        const content = typeof data.content === 'string'
          ? data.content
          : renderBlocks(Array.isArray(data.content) ? data.content as TranscriptContentBlock[] : undefined, false)
        let body = content.trim()
        const errorTag = toolErrorTag(data.error)
        if (errorTag !== undefined) body = body.length > 0 ? `${errorTag}\n${body}` : errorTag
        if (body.length === 0) body = '(empty result)'
        entries.push({
          kind: 'tool_result',
          title: `Tool result: ${name}${isError ? ' (error)' : ''}${subCallId.length > 0 ? ` (PTC id: ${shortId(subCallId)})` : ''}`,
          body,
          ...seq === undefined ? {} : { seq },
        })
        break
      }
      case 'user/message': {
        const message = projectMessage(event, project)
        if (message === null) break
        if (message.role !== undefined && message.role !== 'user') break
        const body = renderBlocks(message.content, false).trim()
        if (body.length === 0) break
        const sourceKind = typeof message.source?.kind === 'string' ? message.source.kind : undefined
        if (isReplacementSurfaceOp(event.surfaceOp) && (sourceKind === undefined || sourceKind === 'compaction')) {
          entries.push({
            kind: 'summary',
            title: 'Context summary (compaction replaced earlier context in the main model\'s view)',
            body,
            ...seq === undefined ? {} : { seq },
          })
        } else if (sourceKind === undefined || sourceKind === 'user') {
          entries.push({ kind: 'user', title: 'User', body, ...seq === undefined ? {} : { seq } })
        } else if (options.includeInjectedContext) {
          entries.push({
            kind: 'injected',
            title: `Injected context (${sourceKind})`,
            body,
            ...seq === undefined ? {} : { seq },
          })
        }
        break
      }
      case 'assistant/message': {
        const message = projectMessage(event, project)
        if (message === null) break
        if (message.role !== undefined && message.role !== 'assistant') break
        const body = renderBlocks(message.content, options.includeReasoning).trim()
        if (body.length === 0) break
        entries.push({ kind: 'assistant', title: 'Assistant', body, ...seq === undefined ? {} : { seq } })
        break
      }
      case 'tool/result': {
        const message = projectMessage(event, project)
        if (message === null) break
        if (message.role !== undefined && message.role !== 'tool') break
        const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
        const name = callId.length > 0 && callNames.has(callId) ? callNames.get(callId)! : 'unknown'
        const isError = message.isError === true
        // Prior advisor outputs are reviewer opinions, not empirical tool
        // evidence; replaying them in full anchors later consultations and
        // consumes budget that belongs to real tool output. Keep failures.
        let body = name === 'consult_advisor' && !isError
          ? '[earlier advisor advice omitted to avoid reviewer anchoring]'
          : renderBlocks(message.content, false).trim()
        const errorTag = isRecord(event.data) ? toolErrorTag(event.data.error) : undefined
        if (errorTag !== undefined) body = body.length > 0 ? `${errorTag}\n${body}` : errorTag
        if (body.length === 0) body = '(empty result)'
        entries.push({
          kind: 'tool_result',
          title: `Tool result: ${name}${isError ? ' (error)' : ''}${callId.length > 0 ? ` (id: ${shortId(callId)})` : ''}`,
          body,
          ...seq === undefined ? {} : { seq },
        })
        break
      }
      default:
        // system/message, developer/message, turn/*, step/*, assistant/attempt,
        // request/header, request/context, compaction/* and plugin-specific
        // events are not conversation content for the reviewer.
        break
    }
  }
  return entries
}

/**
 * Truncate the end of `text` so the result (including an omission marker) is at
 * most `cap` characters long.
 */
export function truncateEnd(text: string, cap: number): string {
  if (cap <= 0) return ''
  if (text.length <= cap) return text
  let keep = cap
  let marker = ''
  for (let i = 0; i < 5; i++) {
    marker = `\n…[truncated; ${text.length - keep} characters omitted]`
    const nextKeep = cap - marker.length
    if (nextKeep === keep) break
    keep = nextKeep
  }
  if (keep <= 0) return text.slice(0, cap)
  return text.slice(0, keep) + marker
}

/**
 * Keep the head and tail of `text` when it exceeds `cap` characters, marking
 * the omitted middle. The returned length, marker included, is at most `cap`.
 */
export function truncateMiddle(text: string, cap: number): string {
  if (cap <= 0) return ''
  if (text.length <= cap) return text
  let keep = Math.max(0, cap - 40)
  let marker = ''
  for (let i = 0; i < 5; i++) {
    marker = `\n…[${text.length - keep} characters omitted]…\n`
    const nextKeep = cap - marker.length
    if (nextKeep === keep) break
    keep = nextKeep
  }
  if (keep < 24) return truncateEnd(text, cap)
  const headLength = Math.ceil(keep * 0.7)
  const tailLength = keep - headLength
  return text.slice(0, headLength) + marker + (tailLength > 0 ? text.slice(text.length - tailLength) : '')
}

function omittedMarker(entries: number, characters: number): string {
  return `### [omitted]\n[... ${entries} transcript ${entries === 1 ? 'entry' : 'entries'} omitted (${characters} characters) ...]`
}

export interface TranscriptBudgetResult {
  readonly text: string
  readonly totalEntries: number
  readonly includedEntries: number
  readonly omittedEntries: number
  readonly totalChars: number
  readonly truncated: boolean
}

function countEntriesIntersectingPrefix(rendered: readonly string[], prefixLength: number): number {
  if (prefixLength <= 0) return 0
  let used = 0
  let count = 0
  for (const text of rendered) {
    if (used >= prefixLength) break
    count++
    used += text.length + ENTRY_SEPARATOR.length
  }
  return count
}

/**
 * Fit rendered entries into `maxChars` characters, keeping the earliest task
 * description (the first human user entry, or the first ordinary entry when
 * there is none) and as much of the newest progress as fits. Omitted entries
 * are replaced by one explicit marker carrying the omitted count and size.
 * Tail collection skips only the chosen head anchor (never every entry before
 * it), so a late or sole user message at the end cannot collapse the budget.
 */
export function applyTranscriptBudget(entries: readonly TranscriptEntry[], maxChars: number): TranscriptBudgetResult {
  const rendered = entries.map(renderEntry)
  const totalEntries = entries.length
  const totalChars = rendered.join(ENTRY_SEPARATOR).length
  if (totalEntries === 0) {
    return { text: '', totalEntries: 0, includedEntries: 0, omittedEntries: 0, totalChars: 0, truncated: false }
  }
  if (totalChars <= maxChars) {
    return {
      text: rendered.join(ENTRY_SEPARATOR),
      totalEntries,
      includedEntries: totalEntries,
      omittedEntries: 0,
      totalChars,
      truncated: false,
    }
  }
  if (maxChars <= 0) {
    return { text: '', totalEntries, includedEntries: 0, omittedEntries: totalEntries, totalChars, truncated: true }
  }

  const worstReserve = omittedMarker(totalEntries, totalChars).length + 2 * ENTRY_SEPARATOR.length
  // Budget too small to hold a meaningful head, marker and tail: fall back to a
  // single head slice rather than producing a confusing fragment.
  if (maxChars < worstReserve + 80) {
    const text = truncateEnd(rendered.join(ENTRY_SEPARATOR), maxChars)
    const markerAt = text.indexOf('\n…[truncated;')
    const prefixLength = markerAt >= 0 ? markerAt : text.length
    const included = countEntriesIntersectingPrefix(rendered, prefixLength)
    return {
      text,
      totalEntries,
      includedEntries: included,
      omittedEntries: totalEntries - included,
      totalChars,
      truncated: true,
    }
  }

  let headIndex = entries.findIndex(entry => entry.kind === 'user')
  if (headIndex < 0) headIndex = entries.findIndex(entry => entry.kind !== 'tool_call' && entry.kind !== 'tool_result')
  if (headIndex < 0) headIndex = 0

  const headBudget = Math.max(
    40,
    Math.min(rendered[headIndex]!.length, Math.floor(maxChars * 0.35), maxChars - worstReserve - 40),
  )
  const headText = truncateEnd(rendered[headIndex]!, headBudget)
  const tailBudget = maxChars - headText.length - worstReserve

  let tailUsed = 0
  const tail: { index: number; text: string }[] = []
  for (let i = totalEntries - 1; i >= 0; i--) {
    if (i === headIndex) continue
    const length = rendered[i]!.length + (tail.length > 0 ? ENTRY_SEPARATOR.length : 0)
    if (tailUsed + length > tailBudget) break
    tail.unshift({ index: i, text: rendered[i]! })
    tailUsed += length
  }
  if (tail.length === 0 && tailBudget >= 20) {
    // The newest non-head entry alone is larger than the remaining tail budget:
    // keep its head so the newest progress is still represented.
    for (let i = totalEntries - 1; i >= 0; i--) {
      if (i === headIndex) continue
      const text = truncateEnd(rendered[i]!, tailBudget)
      if (text.length > 0) tail.push({ index: i, text })
      break
    }
  }

  const included = new Set<number>([headIndex, ...tail.map(item => item.index)])
  let omittedEntries = 0
  let omittedChars = 0
  for (let i = 0; i < totalEntries; i++) {
    if (included.has(i)) continue
    omittedEntries += 1
    omittedChars += rendered[i]!.length
  }

  const parts: string[] = [headText]
  if (omittedEntries > 0) parts.push(omittedMarker(omittedEntries, omittedChars))
  for (const item of tail) parts.push(item.text)
  let text = parts.join(ENTRY_SEPARATOR)
  // Defensive: marker sizing reserves the worst case, so this should not trim.
  if (text.length > maxChars) text = truncateEnd(text, maxChars)

  return {
    text,
    totalEntries,
    includedEntries: included.size,
    omittedEntries,
    totalChars,
    truncated: true,
  }
}

/**
 * Full pipeline: derive entries from events, scrub credentials, apply
 * per-entry caps, then apply the global character budget.
 */
export function buildTranscript(
  events: readonly TranscriptEvent[],
  options: TranscriptOptions,
  project?: TranscriptMessageProjector,
): TranscriptBuildResult {
  const rawEntries = deriveTranscriptEntries(events, options, project)

  let redactions = 0
  const cleaned: TranscriptEntry[] = rawEntries.map((entry) => {
    const scrubbed = redactSecrets(entry.body)
    redactions += scrubbed.redactions
    let body = scrubbed.text
    if (entry.kind === 'tool_call' && options.maxToolArgsChars > 0) {
      body = truncateEnd(body, options.maxToolArgsChars)
    } else if (entry.kind === 'tool_result' && options.maxToolResultChars > 0) {
      body = truncateMiddle(body, options.maxToolResultChars)
    }
    return { ...entry, body }
  })

  const budget = applyTranscriptBudget(cleaned, options.maxTranscriptChars)
  const counts = {
    userMessages: 0,
    injectedContexts: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolResults: 0,
    compactionSummaries: 0,
  }
  for (const entry of cleaned) {
    switch (entry.kind) {
      case 'user': counts.userMessages++; break
      case 'injected': counts.injectedContexts++; break
      case 'assistant': counts.assistantMessages++; break
      case 'tool_call': counts.toolCalls++; break
      case 'tool_result': counts.toolResults++; break
      case 'summary': counts.compactionSummaries++; break
    }
  }
  return {
    text: budget.text,
    entries: cleaned,
    meta: {
      totalEntries: budget.totalEntries,
      includedEntries: budget.includedEntries,
      omittedEntries: budget.omittedEntries,
      totalChars: budget.totalChars,
      transcriptChars: budget.text.length,
      truncated: budget.truncated,
      redactions,
      ...counts,
    },
  }
}
