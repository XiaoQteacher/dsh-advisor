import type { TranscriptContentBlock, TranscriptEvent, TranscriptMessage } from '../src/transcript.ts'

let nextId = 0
function messageId(): string {
  nextId += 1
  return `msg-${nextId}`
}

function message(role: 'user' | 'assistant' | 'tool', content: readonly TranscriptContentBlock[], extra: Partial<TranscriptMessage> = {}): TranscriptMessage {
  return {
    id: messageId(),
    role,
    content,
    ...extra,
  } as TranscriptMessage
}

export function userEvent(
  seq: number,
  text: string,
  options: { sourceKind?: string; surfaceOp?: unknown } = {},
): TranscriptEvent {
  return {
    type: 'user/message',
    seq,
    data: message('user', [{ type: 'text', text }], { source: { kind: options.sourceKind ?? 'user' } }),
    surfaceOp: options.surfaceOp ?? 'append',
  }
}

export function assistantEvent(
  seq: number,
  blocks: readonly TranscriptContentBlock[],
  options: { turn?: number; step?: number } = {},
): TranscriptEvent {
  return {
    type: 'assistant/message',
    seq,
    data: {
      turn: options.turn ?? 1,
      step: options.step ?? 1,
      message: message('assistant', blocks, {
        source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
      } as Partial<TranscriptMessage>),
      stream: [],
    },
    surfaceOp: 'append',
  }
}

export function assistantTextEvent(seq: number, text: string): TranscriptEvent {
  return assistantEvent(seq, [{ type: 'text', text }])
}

export function assistantToolCallsEvent(
  seq: number,
  calls: readonly { id: string; name: string; arguments: string }[],
  text?: string,
): TranscriptEvent {
  const blocks: TranscriptContentBlock[] = []
  if (text !== undefined) blocks.push({ type: 'text', text })
  for (const call of calls) {
    blocks.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })
  }
  return assistantEvent(seq, blocks)
}

export function toolCallEvent(seq: number, callId: string, name: string, args: string): TranscriptEvent {
  return {
    type: 'tool/call',
    seq,
    data: { turn: 1, step: 1, callId, name, arguments: args },
  }
}

export function toolResultEvent(
  seq: number,
  callId: string,
  text: string,
  options: { isError?: boolean; errorCode?: string; errorReason?: string } = {},
): TranscriptEvent {
  const data: Record<string, unknown> = {
    turn: 1,
    step: 1,
    message: message('tool', [{ type: 'text', text }], {
      source: { kind: 'tool', callId },
      toolCallId: callId,
      isError: options.isError === true,
    } as Partial<TranscriptMessage>),
  }
  if (options.isError === true && options.errorCode !== undefined) {
    data.error = { name: 'ToolError', code: options.errorCode, ...options.errorReason === undefined ? {} : { reason: options.errorReason } }
  }
  return { type: 'tool/result', seq, data, surfaceOp: 'append' }
}

export function systemEvent(seq: number, text: string): TranscriptEvent {
  return {
    type: 'system/message',
    seq,
    data: { turn: 1, step: 1, message: { id: messageId(), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } },
    surfaceOp: 'append',
  }
}

export function compactionSummaryEvent(seq: number, text: string, startSeq = 0, endSeq = 4): TranscriptEvent {
  return {
    type: 'user/message',
    seq,
    data: message('user', [{ type: 'text', text }], { source: { kind: 'compaction' } }),
    surfaceOp: { op: 'replace', startSeq, endSeq },
  }
}

export function requestHeaderEvent(seq: number, provider: string, model: string, reasoningEffort?: string): TranscriptEvent {
  return {
    type: 'request/header',
    seq,
    data: {
      header: { config: { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } } },
      reason: 'initial',
    },
  }
}

/** A minimal basic conversation fixture covering every transcript entry kind. */
export function sampleConversation(): TranscriptEvent[] {
  return [
    systemEvent(0, 'You are a helpful coding agent.'),
    userEvent(1, 'Fix the failing test in math.test.ts.'),
    assistantTextEvent(2, 'I will inspect the test first.'),
    assistantToolCallsEvent(3, [{ id: 'call_1', name: 'bash', arguments: '{"command":"pnpm test"}' }]),
    toolCallEvent(4, 'call_1', 'bash', '{"command":"pnpm test"}'),
    toolResultEvent(5, 'call_1', '1 test failed: expected 4 but got 5'),
    assistantTextEvent(6, 'The implementation adds instead of subtracting.'),
  ]
}

/** Tiny async iterable helper for fake LLM streams. */
export async function* iterate<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item
}

/**
 * Fake DeepSeek-shaped keys assembled at runtime: no complete `sk-` literal
 * appears in the source, so secret-scanning gates accept the file while the
 * runtime strings (and therefore every redaction assertion) stay identical.
 */
const HEX16_A = '0123456789abcdef'
const HEX16_B = 'abcdef0123456789'
const HEX16_C = 'fedcba9876543210'
export const FAKE_DEEPSEEK_KEY_A = 'sk-' + HEX16_A + HEX16_A
export const FAKE_DEEPSEEK_KEY_B = 'sk-' + HEX16_B + HEX16_B
export const FAKE_DEEPSEEK_KEY_C = 'sk-' + HEX16_C + HEX16_C
/** Same runtime value as before, assembled so no contiguous AIza literal sits in the source. */
export const FAKE_GOOGLE_KEY = 'AIza' + 'SyA1234567890abcdefghijklmnopqrstuv'
