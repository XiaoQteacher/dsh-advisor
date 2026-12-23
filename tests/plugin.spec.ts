import { describe, expect, it } from 'vitest'
import * as plugin from '../src/index.ts'
import { apply, createAdvisorDeps } from '../src/index.ts'
import { resolveConfig, type Config } from '../src/config.ts'
import type { AdvisorSessionLike } from '../src/advisor.ts'
import { sampleConversation, userEvent } from './helpers.ts'
import type { TranscriptEvent } from '../src/transcript.ts'

interface ProbeOptions {
  commands?: boolean
  stream?: (options: unknown) => AsyncIterable<unknown>
}

function makeCtx(options: ProbeOptions = {}) {
  const tools: any[] = []
  const sections: any[] = []
  const commands: any[] = []
  const logs: string[] = []
  const llmCalls: any[] = []
  let disposed = 0
  const ctx: any = {
    tools: {
      register(tool: unknown) {
        tools.push(tool)
        return () => { disposed += 1 }
      },
    },
    llm: {
      stream(opts: unknown) {
        llmCalls.push(opts)
        if (options.stream !== undefined) return options.stream(opts)
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'Try checking the assertion order.' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    systemPrompt: {
      section(section: unknown) {
        sections.push(section)
        return () => { disposed += 1 }
      },
      getSectionOrder(name: string) {
        return name === 'DEPLOYMENT_PERSONA_SUFFIX' ? 10200 : 0
      },
    },
    logger: {
      info(message: string) { logs.push(`info:${message}`) },
      warn(message: string) { logs.push(`warn:${message}`) },
    },
    effect(callback: () => (() => void) | void) {
      const disposer = callback()
      return () => { if (typeof disposer === 'function') disposer() }
    },
    get(name: string) {
      if (name === 'commands' && options.commands !== false) {
        return {
          register(definition: unknown) {
            commands.push(definition)
            return () => { disposed += 1 }
          },
        }
      }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) }
      }
      return undefined
    },
  }
  return { ctx, tools, sections, commands, logs, llmCalls, get disposed() { return disposed } }
}

function makeSession(events: readonly TranscriptEvent[], provider = 'workbuddy', model = 'deepseek-v4.1-flash'): AdvisorSessionLike {
  return {
    id: 'session-1',
    readEvents: async () => events,
    requestHeader: () => ({ config: { provider, model, reasoningEffort: 'max' } }),
  }
}

function pluginConfig(overrides: Partial<Config> = {}): Config {
  return resolveConfig({
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    timeoutMs: 5000,
    ...overrides,
  })
}

describe('plugin exports', () => {
  it('exports the Cordis plugin shape and the Schemastery Config schema', () => {
    expect(plugin.name).toBe('dsh-advisor')
    expect(plugin.inject).toEqual(['tools', 'llm', 'systemPrompt'])
    expect(typeof plugin.apply).toBe('function')
    expect(typeof (plugin as any).Config).toBe('function')
    expect((plugin as any).Config({})).toMatchObject({ enabled: true, maxTranscriptChars: 60_000, timeoutMs: 90_000 })
  })
})

describe('apply', () => {
  it('registers the zero-parameter consult_advisor tool, guidance section and /advisor command', () => {
    const probe = makeCtx()
    apply(probe.ctx, pluginConfig())
    expect(probe.tools).toHaveLength(1)
    const tool = probe.tools[0]!
    expect(tool.name).toBe('consult_advisor')
    expect(tool.parameters).toEqual({ type: 'object', properties: {} })
    expect(tool.host).toBe('independent')
    expect(tool.timeoutMs).toBe(10_000)
    expect(tool.isConcurrencySafe({})).toBe(true)
    expect(tool.description).toContain('NO parameters')
    expect(tool.description).toContain('before starting substantive work')
    expect(tool.description).toContain('when you believe you are finished')
    expect(tool.description).toContain('when you are stuck')
    expect(tool.description).toContain('before switching to a fundamentally different approach')
    expect(tool.description).toContain('do not silently switch')
    expect(tool.description).toContain('call consult_advisor once more')
    expect(tool.description).toContain('does not read files, run commands, or change code')

    expect(probe.sections).toHaveLength(1)
    const section = probe.sections[0]!
    expect(section.name).toBe('dsh-advisor:guidance')
    expect(section.order).toBe(10200)
    expect(section.interpolate).toBe(false)
    expect(typeof section.retirement).toBe('string')
    expect(section.retirement.length).toBeGreaterThan(0)
    expect(section.text).toContain('consult_advisor')
    expect(section.text).toContain('independent reviewer model')
    expect(section.text).toContain('do not silently switch')

    expect(probe.commands).toHaveLength(1)
    const command = probe.commands[0]!
    expect(command.name).toBe('advisor')
    expect(command.recordInput).toBe(false)
    expect(command.input).toEqual({ hint: '[optional question for the advisor]' })
    expect(typeof command.handler).toBe('function')
  })

  it('registers nothing when enabled is false', () => {
    const probe = makeCtx()
    apply(probe.ctx, pluginConfig({ enabled: false }))
    expect(probe.tools).toHaveLength(0)
    expect(probe.sections).toHaveLength(0)
    expect(probe.commands).toHaveLength(0)
  })

  it('still registers the tool when the commands service is not mounted', () => {
    const probe = makeCtx({ commands: false })
    apply(probe.ctx, pluginConfig())
    expect(probe.tools).toHaveLength(1)
    expect(probe.sections).toHaveLength(1)
    expect(probe.commands).toHaveLength(0)
    expect(probe.logs.some(line => line.includes('commands service is not mounted'))).toBe(true)
  })

  it('throws a clear error for a half-configured route at load time', () => {
    const probe = makeCtx()
    expect(() => apply(probe.ctx, resolveConfig({ provider: 'deepseek-official' }))).toThrow(/provider and model must be configured together/)
    expect(probe.tools).toHaveLength(0)
  })

  it('executes consult_advisor end-to-end through defineTool with a zero-argument call', async () => {
    const probe = makeCtx()
    apply(probe.ctx, pluginConfig())
    const tool = probe.tools[0]!
    const session = makeSession(sampleConversation())
    const controller = new AbortController()
    const value = await tool.execute({}, {
      callId: 'call-1',
      name: 'consult_advisor',
      arguments: {},
      agent: { id: 'session-1', session },
      signal: controller.signal,
      token: Symbol('test-token'),
    })
    expect(value).toMatchObject({ ok: true, advice: 'Try checking the assertion order.' })
    expect(value.meta).toMatchObject({ provider: 'deepseek-official', model: 'deepseek-v4-pro', routeSource: 'config' })
    expect(probe.llmCalls).toHaveLength(1)
    const prompt = probe.llmCalls[0].messages[0].content[0].text
    expect(prompt).toContain('Fix the failing test in math.test.ts.')
    expect(prompt).toContain('1 test failed: expected 4 but got 5')
    expect(probe.llmCalls[0].purpose).toBe('dsh-advisor')
    expect(probe.llmCalls[0].sessionId).toBe('session-1')

    const rendered = tool.output.render({}, value)
    expect(rendered[0].type).toBe('text')
    expect(rendered[0].text).toContain('Advisor advice:')
    expect(rendered[0].text).toContain('Try checking the assertion order.')
  })

  it('uses the session/default model fallback when only fallback is configured', async () => {
    const probe = makeCtx()
    apply(probe.ctx, resolveConfig({ timeoutMs: 5000, provider: undefined, model: undefined }))
    const tool = probe.tools[0]!
    const value = await tool.execute({}, {
      callId: 'call-1',
      name: 'consult_advisor',
      arguments: {},
      agent: { id: 'session-1', session: makeSession(sampleConversation(), 'workbuddy', 'deepseek-v4.1-flash') },
      signal: new AbortController().signal,
      token: Symbol('test-token'),
    })
    expect(value.ok).toBe(true)
    expect(value.meta).toMatchObject({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', routeSource: 'session' })
  })

  it('returns a structured failure (never isError) from the tool when the reviewer is unreachable', async () => {
    const probe = makeCtx({
      stream: () => (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: 'provider route is not registered' } } }
      })(),
    })
    apply(probe.ctx, pluginConfig())
    const tool = probe.tools[0]!
    const value = await tool.execute({}, {
      callId: 'call-1',
      name: 'consult_advisor',
      arguments: {},
      agent: { id: 'session-1', session: makeSession(sampleConversation()) },
      signal: new AbortController().signal,
      token: Symbol('test-token'),
    })
    expect(value).toMatchObject({ ok: false, error: 'NO_ADAPTER' })
    expect(value.hint).toContain('Continue with your own judgment')
    expect(value.meta?.errorDetail).toContain('provider route is not registered')
    const rendered = tool.output.render({}, value)
    expect(rendered[0].text).toContain('Advisor unavailable')
    expect(rendered[0].text).toContain('NO_ADAPTER')
    expect(rendered[0].text).toContain('Continue with your own judgment')
  })

  it('returns a structured failure when no Agent is attached to the call', async () => {
    const probe = makeCtx()
    apply(probe.ctx, pluginConfig())
    const tool = probe.tools[0]!
    const value = await tool.execute({}, {
      callId: 'call-1',
      name: 'consult_advisor',
      arguments: {},
      signal: new AbortController().signal,
      token: Symbol('test-token'),
    })
    expect(value).toMatchObject({ ok: false, error: 'NO_ADVISOR_SESSION' })
    expect(probe.llmCalls).toHaveLength(0)
  })

  it('provides pure presentation cards', () => {
    const probe = makeCtx()
    apply(probe.ctx, pluginConfig())
    const tool = probe.tools[0]!
    expect(tool.presentCall({})).toMatchObject({ card: 'generic', title: 'Consulting advisor', kind: 'other' })
    const projected = tool.output.presentationMeta({}, { ok: true, advice: 'x' })
    expect(projected).toEqual({ ok: true })
    const projectedMeta = tool.output.presentationMeta({}, {
      ok: true,
      advice: 'x',
      meta: { provider: 'workbuddy', model: 'deepseek-v4-pro', routeSource: 'config', elapsedMs: 12, transcriptTruncated: false },
    })
    expect(projectedMeta).toEqual({
      ok: true,
      provider: 'workbuddy',
      model: 'deepseek-v4-pro',
      routeSource: 'config',
      elapsedMs: 12,
      transcriptTruncated: false,
    })
    const okCard = tool.presentResult({}, { content: [{ type: 'text', text: 'Advisor advice' }], isError: false, meta: projected })
    expect(okCard.card).toBe('generic')
    expect(okCard.title).toContain('Advisor reviewed')
    const failProjected = tool.output.presentationMeta({}, { ok: false, error: 'TIMEOUT' })
    expect(failProjected).toEqual({ ok: false, error: 'TIMEOUT' })
    const failCard = tool.presentResult({}, { content: [], isError: false, meta: failProjected })
    expect(failCard.title).toContain('Advisor unavailable (TIMEOUT)')
    expect(tool.presentCall({})).toMatchObject({ card: 'generic' })
  })

  it('runs the /advisor command handler and surfaces advice or structured errors', async () => {
    const probe = makeCtx()
    apply(probe.ctx, pluginConfig())
    const command = probe.commands[0]!
    const session = makeSession(sampleConversation())
    const result = await command.handler({
      agent: { id: 'session-1', session },
      rawInput: '  Is the test fix on the right track?  ',
      signal: new AbortController().signal,
    })
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Advisor advice:')
    expect(result.text).toContain('Try checking the assertion order.')
    expect(result.text).toContain('deepseek-official/deepseek-v4-pro')
    const prompt = probe.llmCalls[0].messages[0].content[0].text
    expect(prompt).toContain('The caller additionally asks:')
    expect(prompt).toContain('Is the test fix on the right track?')

    const failing = makeCtx({
      stream: () => (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'invalid key' } } }
      })(),
    })
    apply(failing.ctx, pluginConfig())
    const failed = await failing.commands[0]!.handler({
      agent: { id: 'session-1', session },
      rawInput: '',
      signal: new AbortController().signal,
    })
    expect(failed.kind).toBe('error')
    expect(failed.text).toContain('Advisor unavailable (AUTH)')
    expect(failed.text).toContain('Continue with your own judgment')
  })

  it('creates engine dependencies whose default selection reads agentDefaultModel', async () => {
    const probe = makeCtx()
    const deps = createAdvisorDeps(probe.ctx, resolveConfig({}))
    expect(deps.config.provider).toBeUndefined()
    expect(deps.defaultSelection?.()).toEqual({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' })
    expect(deps.logger).toBeDefined()
    expect(typeof deps.llm.stream).toBe('function')
  })

  it('keeps multiple user prompts in the transcript passed to the reviewer', async () => {
    const probe = makeCtx()
    apply(probe.ctx, pluginConfig())
    const events = [
      userEvent(1, 'first request'),
      userEvent(2, 'second request'),
    ]
    const value = await probe.tools[0]!.execute({}, {
      callId: 'c', name: 'consult_advisor', arguments: {},
      agent: { id: 'session-1', session: makeSession(events) },
      signal: new AbortController().signal, token: Symbol('t'),
    })
    expect(value.ok).toBe(true)
    const prompt = probe.llmCalls[0].messages[0].content[0].text
    expect(prompt).toContain('first request')
    expect(prompt).toContain('second request')
  })

  it('disposes the command registration through the managed effect disposer', () => {
    const live: any[] = []
    const disposers: (() => void)[] = []
    const ctx: any = {
      tools: { register: () => () => {} },
      llm: { stream: () => (async function* () {})() },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 10200 },
      effect(cb: () => (() => void) | void) {
        const inner = cb()
        const wrapped = () => { if (typeof inner === 'function') inner() }
        disposers.push(wrapped)
        return wrapped
      },
      get(name: string) {
        if (name !== 'commands') return undefined
        return {
          register(definition: any) {
            live.push(definition)
            return () => {
              const at = live.indexOf(definition)
              if (at >= 0) live.splice(at, 1)
            }
          },
        }
      },
    }
    apply(ctx, pluginConfig())
    expect(live).toHaveLength(1)
    for (const dispose of disposers) dispose()
    expect(live).toHaveLength(0)
  })

  it('uses ctx.inject to register /advisor on late service mount and rebind on restart', () => {
    const live: any[] = []
    let captured: { deps: string[]; cb: (subCtx: any) => void } | undefined
    const ctx: any = {
      tools: { register: () => () => {} },
      llm: { stream: () => (async function* () {})() },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 10200 },
      effect: (cb: () => unknown) => cb(),
      inject(deps: string[], cb: (subCtx: any) => void) {
        captured = { deps, cb }
      },
    }
    apply(ctx, pluginConfig())
    expect(captured?.deps).toEqual(['commands'])
    expect(live).toHaveLength(0)

    const makeSubCtx = () => {
      const subDisposers: (() => void)[] = []
      const subCtx: any = {
        commands: {
          register(definition: any) {
            live.push(definition)
            return () => {
              const at = live.indexOf(definition)
              if (at >= 0) live.splice(at, 1)
            }
          },
        },
        effect(cb: () => (() => void) | void) {
          const inner = cb()
          const wrapped = () => { if (typeof inner === 'function') inner() }
          subDisposers.push(wrapped)
          return wrapped
        },
      }
      return { subCtx, dispose: () => subDisposers.forEach(d => d()) }
    }

    const first = makeSubCtx()
    captured!.cb(first.subCtx)
    expect(live).toHaveLength(1)
    first.dispose()
    expect(live).toHaveLength(0)

    const second = makeSubCtx()
    captured!.cb(second.subCtx)
    expect(live).toHaveLength(1)
  })
})
