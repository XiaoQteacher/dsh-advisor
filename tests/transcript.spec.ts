import { describe, expect, it } from 'vitest'
import { FAKE_DEEPSEEK_KEY_A, FAKE_DEEPSEEK_KEY_C } from './helpers.ts'
import {
  applyTranscriptBudget,
  buildTranscript,
  deriveTranscriptEntries,
  truncateEnd,
  truncateMiddle,
  type TranscriptEntry,
  type TranscriptOptions,
} from '../src/transcript.ts'
import {
  assistantEvent,
  assistantTextEvent,
  assistantToolCallsEvent,
  compactionSummaryEvent,
  requestHeaderEvent,
  sampleConversation,
  systemEvent,
  toolCallEvent,
  toolResultEvent,
  userEvent,
} from './helpers.ts'

const OPTIONS: TranscriptOptions = {
  maxTranscriptChars: 60_000,
  maxToolResultChars: 4_000,
  maxToolArgsChars: 2_000,
  includeReasoning: false,
  includeInjectedContext: false,
}

describe('deriveTranscriptEntries', () => {
  it('derives user, assistant text, tool call and tool result entries', () => {
    const entries = deriveTranscriptEntries(sampleConversation(), OPTIONS)
    expect(entries.map(entry => entry.kind)).toEqual([
      'user',
      'assistant',
      'tool_call',
      'tool_result',
      'assistant',
    ])
    expect(entries[0]).toMatchObject({ title: 'User', body: 'Fix the failing test in math.test.ts.' })
    expect(entries[1]).toMatchObject({ title: 'Assistant', body: 'I will inspect the test first.' })
    expect(entries[2]!.title).toContain('Tool call: bash')
    expect(entries[2]!.title).toContain('call_1')
    expect(entries[2]!.body).toBe('{"command":"pnpm test"}')
    expect(entries[3]!.title).toContain('Tool result: bash')
    expect(entries[3]!.body).toContain('1 test failed: expected 4 but got 5')
    expect(entries.some(entry => entry.body.includes('You are a helpful coding agent'))).toBe(false)
  })

  it('renders assistant tool-call blocks only through tool/call events (no duplicates)', () => {
    const events = [
      userEvent(1, 'do the thing'),
      assistantToolCallsEvent(2, [
        { id: 'a', name: 'read', arguments: '{"path":"a.txt"}' },
        { id: 'b', name: 'bash', arguments: '{"command":"ls"}' },
      ], 'Let me look.'),
      toolCallEvent(3, 'a', 'read', '{"path":"a.txt"}'),
      toolResultEvent(4, 'a', 'file contents'),
      toolCallEvent(5, 'b', 'bash', '{"command":"ls"}'),
      toolResultEvent(6, 'b', 'a.txt'),
    ]
    const entries = deriveTranscriptEntries(events, OPTIONS)
    expect(entries.map(entry => entry.kind)).toEqual(['user', 'assistant', 'tool_call', 'tool_result', 'tool_call', 'tool_result'])
    expect(entries[1]!.body).toBe('Let me look.')
    expect(entries.filter(entry => entry.kind === 'tool_call')).toHaveLength(2)
  })

  it('excludes reasoning by default and includes it when configured', () => {
    const events = [
      userEvent(1, 'question'),
      assistantEvent(2, [
        { type: 'reasoning', text: 'Let me think carefully.' },
        { type: 'text', text: 'Here is my answer.' },
      ]),
    ]
    const without = deriveTranscriptEntries(events, OPTIONS)
    expect(without[1]!.body).toBe('Here is my answer.')
    expect(without[1]!.body).not.toContain('Let me think')
    const withReasoning = deriveTranscriptEntries(events, { ...OPTIONS, includeReasoning: true })
    expect(withReasoning[1]!.body).toContain('[reasoning]\nLet me think carefully.')
    expect(withReasoning[1]!.body).toContain('Here is my answer.')
  })

  it('labels error tool results with the error code and status', () => {
    const events = [
      userEvent(1, 'run it'),
      toolCallEvent(2, 'call_x', 'bash', '{"command":"false"}'),
      toolResultEvent(3, 'call_x', 'command failed', { isError: true, errorCode: 'TOOL_ERROR', errorReason: 'exit code 1' }),
    ]
    const entries = deriveTranscriptEntries(events, OPTIONS)
    expect(entries[2]!.title).toContain('(error)')
    expect(entries[2]!.body).toContain('[TOOL_ERROR — exit code 1]')
    expect(entries[2]!.body).toContain('command failed')
  })

  it('handles an empty tool result body', () => {
    const events = [toolResultEvent(1, 'missing', '')]
    const entries = deriveTranscriptEntries(events, OPTIONS)
    expect(entries[0]!.body).toBe('(empty result)')
    expect(entries[0]!.title).toContain('unknown')
  })

  it('excludes injected user-role context by default and can include it', () => {
    const events = [
      userEvent(1, 'real task'),
      userEvent(2, 'runtime context snapshot', { sourceKind: 'runtime-context' }),
      userEvent(3, 'skill instructions', { sourceKind: 'skill-catalog' }),
    ]
    const without = deriveTranscriptEntries(events, OPTIONS)
    expect(without.map(entry => entry.body)).toEqual(['real task'])
    const withInjected = deriveTranscriptEntries(events, { ...OPTIONS, includeInjectedContext: true })
    expect(withInjected.map(entry => entry.kind)).toEqual(['user', 'injected', 'injected'])
    expect(withInjected[1]!.title).toBe('Injected context (runtime-context)')
    expect(withInjected[2]!.title).toBe('Injected context (skill-catalog)')
  })

  it('keeps compaction summary nodes labelled even when injected context is excluded', () => {
    const events = [
      userEvent(1, 'task'),
      assistantTextEvent(2, 'worked on it'),
      compactionSummaryEvent(3, 'Summary of earlier work.', 1, 2),
      userEvent(4, 'continue'),
    ]
    const entries = deriveTranscriptEntries(events, OPTIONS)
    expect(entries.map(entry => entry.kind)).toEqual(['user', 'assistant', 'summary', 'user'])
    expect(entries[2]!.title).toContain('Context summary')
    expect(entries[2]!.body).toBe('Summary of earlier work.')
  })

  it('ignores unknown / non-conversation events (forward-compatible log)', () => {
    const events = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
      { type: 'assistant/attempt', seq: 2, data: { turn: 1, step: 1, stream: [] } },
      { type: 'some/future-event', seq: 3, data: { anything: true } },
      requestHeaderEvent(4, 'p', 'm'),
      systemEvent(5, 'sys'),
      { type: 'developer/message', seq: 6, data: { turn: 1, step: 1, message: { role: 'developer', content: [{ type: 'text', text: 'tools changed' }] } } },
      userEvent(7, 'still here'),
    ]
    const entries = deriveTranscriptEntries(events, OPTIONS)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.body).toBe('still here')
  })

  it('uses the supplied projector (deriveEventMessage) and falls back to raw payloads on error', () => {
    const events = [
      userEvent(1, 'original'),
      assistantTextEvent(2, 'reply'),
    ]
    const seen: string[] = []
    const entries = deriveTranscriptEntries(events, OPTIONS, (event) => {
      seen.push(event.type ?? '')
      if (event.type === 'user/message') {
        return { role: 'user', content: [{ type: 'text', text: 'projected user text' }], source: { kind: 'user' } }
      }
      return { role: 'assistant', content: [{ type: 'text', text: 'projected assistant text' }] }
    })
    expect(seen).toEqual(['user/message', 'assistant/message'])
    expect(entries.map(entry => entry.body)).toEqual(['projected user text', 'projected assistant text'])

    const fallback = deriveTranscriptEntries(events, OPTIONS, () => { throw new Error('boom') })
    expect(fallback.map(entry => entry.body)).toEqual(['original', 'reply'])
  })

  it('truncates per-entry tool result and arguments caps', () => {
    const longResult = 'A'.repeat(1000) + 'B'.repeat(1000)
    const longArgs = '{"command":"' + 'x'.repeat(1500) + '"}'
    const events = [
      userEvent(1, 'task'),
      toolCallEvent(2, 'c', 'bash', longArgs),
      toolResultEvent(3, 'c', longResult),
    ]
    const { entries } = buildTranscript(events, { ...OPTIONS, maxToolArgsChars: 100, maxToolResultChars: 120 })
    expect(entries[1]!.body.length).toBeLessThanOrEqual(100)
    expect(entries[1]!.body).toContain('truncated')
    expect(entries[2]!.body.length).toBeLessThanOrEqual(120)
    expect(entries[2]!.body).toContain('characters omitted')
    // Head and tail of a middle-truncated result are both preserved.
    expect(entries[2]!.body.startsWith('A')).toBe(true)
    expect(entries[2]!.body.endsWith('B')).toBe(true)
  })

  it('treats tool-call arguments as JSON even when the model emitted invalid JSON', () => {
    const events = [toolCallEvent(1, 'c', 'write', '{not valid json')]
    const entries = deriveTranscriptEntries(events, OPTIONS)
    expect(entries[0]!.body).toBe('{not valid json')
  })
})

describe('truncate helpers', () => {
  it('never exceeds the cap and records the omitted amount', () => {
    const text = 'x'.repeat(500)
    const cut = truncateEnd(text, 100)
    expect(cut.length).toBeLessThanOrEqual(100)
    expect(cut).toContain('[truncated;')
    expect(cut.startsWith('x')).toBe(true)
  })

  it('returns short text unchanged', () => {
    expect(truncateEnd('short', 100)).toBe('short')
    expect(truncateMiddle('short', 100)).toBe('short')
  })

  it('keeps head and tail with middle truncation', () => {
    const text = 'H'.repeat(300) + 'M'.repeat(300) + 'T'.repeat(300)
    const cut = truncateMiddle(text, 200)
    expect(cut.length).toBeLessThanOrEqual(200)
    expect(cut.startsWith('H')).toBe(true)
    expect(cut.endsWith('T')).toBe(true)
    expect(cut).toContain('characters omitted')
  })
})

describe('applyTranscriptBudget', () => {
  const entries = [
    { kind: 'user' as const, title: 'User', body: 'TASK: ' + 't'.repeat(200) },
    { kind: 'assistant' as const, title: 'Assistant', body: 'A'.repeat(300) },
    { kind: 'tool_call' as const, title: 'Tool call: bash', body: '{"command":"ls"}' },
    { kind: 'tool_result' as const, title: 'Tool result: bash', body: 'R'.repeat(500) },
    { kind: 'assistant' as const, title: 'Assistant', body: 'LATEST: ' + 'z'.repeat(100) },
  ]

  it('keeps everything when it fits', () => {
    const result = applyTranscriptBudget(entries, 100_000)
    expect(result.truncated).toBe(false)
    expect(result.includedEntries).toBe(5)
    expect(result.omittedEntries).toBe(0)
  })

  it('keeps the earliest task and the newest progress, omitting the middle with a marker', () => {
    const result = applyTranscriptBudget(entries, 800)
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBeLessThanOrEqual(800)
    expect(result.text).toContain('TASK:')
    expect(result.text).toContain('LATEST:')
    expect(result.text).toContain('transcript entries omitted')
    expect(result.text).not.toContain('A'.repeat(100))
    expect(result.omittedEntries).toBeGreaterThan(0)
    expect(result.includedEntries + result.omittedEntries).toBe(entries.length)
  })

  it('reports omitted counts consistently in the marker', () => {
    const result = applyTranscriptBudget(entries, 800)
    expect(result.text).toMatch(new RegExp(`\\.\\.\\. ${result.omittedEntries} transcript entr`))
    expect(result.text).toContain('characters')
  })

  it('truncates an over-long first task message while still showing recent progress', () => {
    const big = [
      { kind: 'user' as const, title: 'User', body: 'HUGE TASK ' + 'q'.repeat(5000) },
      { kind: 'assistant' as const, title: 'Assistant', body: 'recent progress' },
    ]
    const result = applyTranscriptBudget(big, 1000)
    expect(result.text.length).toBeLessThanOrEqual(1000)
    expect(result.text).toContain('HUGE TASK')
    expect(result.text).toContain('truncated')
    expect(result.text).toContain('recent progress')
  })

  it('falls back to a truncated slice for tiny budgets', () => {
    const result = applyTranscriptBudget(entries, 60)
    expect(result.text.length).toBeLessThanOrEqual(60)
    expect(result.truncated).toBe(true)
  })

  it('sizes the head marker and omitted count even when the newest entry is huge', () => {
    const huge = [
      { kind: 'user' as const, title: 'User', body: 'start ' + 's'.repeat(300) },
      { kind: 'tool_result' as const, title: 'Tool result: bash', body: 'END-' + 'e'.repeat(5000) },
    ]
    const result = applyTranscriptBudget(huge, 1000)
    expect(result.text.length).toBeLessThanOrEqual(1000)
    expect(result.text).toContain('start ')
    expect(result.omittedEntries).toBeGreaterThanOrEqual(0)
  })
})

describe('buildTranscript', () => {
  it('returns the full transcript when within budget', () => {
    const result = buildTranscript(sampleConversation(), OPTIONS)
    expect(result.meta.truncated).toBe(false)
    expect(result.meta.omittedEntries).toBe(0)
    expect(result.meta.totalEntries).toBe(5)
    expect(result.meta.userMessages).toBe(1)
    expect(result.meta.assistantMessages).toBe(2)
    expect(result.meta.toolCalls).toBe(1)
    expect(result.meta.toolResults).toBe(1)
    expect(result.meta.transcriptChars).toBe(result.text.length)
    expect(result.text).toContain('### User')
    expect(result.text).toContain('### Tool call: bash')
    expect(result.text).toContain('### Tool result: bash')
  })

  it('scrubs credentials before truncation and reports redactions', () => {
    const events = [
      userEvent(1, 'use key ' + FAKE_DEEPSEEK_KEY_A + ' to call the API'),
      toolCallEvent(2, 'c', 'bash', '{"command":"curl -H \\"Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345\\" https://x"}'),
      toolResultEvent(3, 'c', 'DEEPSEEK_API_KEY=' + FAKE_DEEPSEEK_KEY_C),
    ]
    const result = buildTranscript(events, OPTIONS)
    expect(result.text).not.toContain('sk-0123456789abcdef')
    expect(result.text).not.toContain('abcdefghijklmnopqrstuvwxyz012345')
    expect(result.text).not.toContain('sk-fedcba9876543210')
    expect(result.meta.redactions).toBeGreaterThanOrEqual(3)
    expect(result.text).toContain('[REDACTED]')
  })

  it('applies the transcript budget and records counts in meta', () => {
    const events = [userEvent(1, 'task ' + 'a'.repeat(500))]
    for (let i = 0; i < 30; i++) {
      events.push(assistantTextEvent(i * 2 + 2, `step ${i} ` + 'b'.repeat(200)))
    }
    const options: TranscriptOptions = { ...OPTIONS, maxTranscriptChars: 2000 }
    const result = buildTranscript(events, options)
    expect(result.text.length).toBeLessThanOrEqual(2000)
    expect(result.meta.truncated).toBe(true)
    expect(result.meta.omittedEntries).toBeGreaterThan(0)
    expect(result.text).toContain('task')
    expect(result.text).toContain(`step 29`)
    expect(result.text).toContain('transcript entries omitted')
  })

  it('handles an empty event log', () => {
    const result = buildTranscript([], OPTIONS)
    expect(result.text).toBe('')
    expect(result.meta.totalEntries).toBe(0)
    expect(result.meta.truncated).toBe(false)
  })
})

describe('review regressions', () => {
  it('expands tool/ptc-dispatch inner calls and results including errors', () => {
    const events = [
      toolCallEvent(1, 'root1', 'run_code', '{"code":"await tools.pwsh({command: 1})"}'),
      {
        type: 'tool/ptc-dispatch',
        seq: 2,
        data: {
          rootCallId: 'root1',
          parentCallId: 'root1',
          subCallId: 'root1:ptc:1',
          name: 'pwsh',
          arguments: { command: 'npm test' },
          isError: true,
          content: [{ type: 'text', text: 'inner command failed output' }],
          error: { code: 'EXIT_1', message: 'non-zero exit' },
        },
      },
      {
        type: 'tool/result',
        seq: 3,
        data: { message: { role: 'tool', toolCallId: 'root1', content: [{ type: 'text', text: 'outer script completed' }] } },
      },
    ]
    const entries = deriveTranscriptEntries(events, OPTIONS)
    expect(entries.map(e => e.kind)).toEqual(['tool_call', 'tool_call', 'tool_result', 'tool_result'])
    expect(entries[1]!.title).toContain('PTC')
    expect(entries[1]!.title).toContain('pwsh')
    expect(entries[1]!.body).toBe('{"command":"npm test"}')
    expect(entries[2]!.title).toContain('(error)')
    expect(entries[2]!.body).toContain('[EXIT_1 — non-zero exit]')
    expect(entries[2]!.body).toContain('inner command failed output')
    const built = buildTranscript(events, OPTIONS)
    expect(built.meta.toolCalls).toBe(2)
    expect(built.meta.toolResults).toBe(2)
  })

  it('omits prior successful advisor advice from later reviewer context', () => {
    const events = [
      toolCallEvent(1, 'adv1', 'consult_advisor', '{}'),
      toolResultEvent(2, 'adv1', 'PREVIOUS_OPINION_MUST_NOT_ANCHOR'),
      toolCallEvent(3, 'c1', 'bash', '{"command":"ls"}'),
      toolResultEvent(4, 'c1', 'real tool output'),
    ]
    const { entries } = buildTranscript(events, OPTIONS)
    expect(entries[1]!.body).not.toContain('PREVIOUS_OPINION_MUST_NOT_ANCHOR')
    expect(entries[1]!.body).toContain('earlier advisor advice omitted')
    expect(entries[3]!.body).toBe('real tool output')
  })

  it('does not mislabel non-compaction replacement user messages as summaries', () => {
    const events = [userEvent(1, 'edited human message', { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } })]
    const entries = deriveTranscriptEntries(events, OPTIONS)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.kind).toBe('user')
    expect(entries[0]!.title).toBe('User')
  })

  it('uses the budget on real tool entries when no user entry exists and the anchor is last', () => {
    const many = Array.from({ length: 300 }, (_, i) => ({
      kind: (i % 2 === 0 ? 'tool_call' : 'tool_result') as TranscriptEntry['kind'],
      title: i % 2 === 0 ? 'Tool call: read' : 'Tool result: read',
      body: `entry-${i} ` + 'r'.repeat(900),
    }))
    const typedMany: TranscriptEntry[] = [...many, { kind: 'assistant', title: 'Assistant', body: 'final summary at the end' }]
    const result = applyTranscriptBudget(typedMany, 60_000)
    expect(result.includedEntries).toBeGreaterThan(20)
    expect(result.includedEntries + result.omittedEntries).toBe(typedMany.length)
    expect(result.text.length).toBeGreaterThan(20_000)
    expect(result.text.length).toBeLessThanOrEqual(60_000)
    expect(result.text).toContain('final summary at the end')
  })

  it('backfills entries before a sole late user anchor instead of collapsing', () => {
    const entries: TranscriptEntry[] = [
      ...Array.from({ length: 200 }, (_, i) => ({
        kind: 'assistant' as const,
        title: 'Assistant',
        body: `work step ${i} ` + 'x'.repeat(800),
      })),
      { kind: 'user', title: 'User', body: 'late user instruction' },
    ]
    const result = applyTranscriptBudget(entries, 60_000)
    expect(result.includedEntries).toBeGreaterThan(30)
    expect(result.includedEntries + result.omittedEntries).toBe(entries.length)
    expect(result.text.length).toBeGreaterThan(20_000)
    expect(result.text.length).toBeLessThanOrEqual(60_000)
    expect(result.text).toContain('late user instruction')
  })
})
