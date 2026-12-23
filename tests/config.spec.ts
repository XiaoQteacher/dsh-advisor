import { describe, expect, it } from 'vitest'
import {
  CONFIG_DEFAULTS,
  Config,
  resolveConfig,
  validateConfig,
} from '../src/config.ts'

describe('Config schema', () => {
  it('materializes all documented defaults from an empty config', () => {
    const parsed = Config({} as never)
    expect(parsed).toEqual(CONFIG_DEFAULTS)
    expect(parsed.enabled).toBe(true)
    expect(parsed.fallbackToSessionModel).toBe(true)
    expect(parsed.maxTranscriptChars).toBe(60_000)
    expect(parsed.timeoutMs).toBe(90_000)
    expect(parsed.maxAdviceChars).toBe(20_000)
    expect(parsed.includeReasoning).toBe(false)
    expect(parsed.includeInjectedContext).toBe(false)
    expect(parsed.registerCommand).toBe(true)
    expect(parsed.debug).toBe(false)
  })

  it('keeps explicit values and fills the rest', () => {
    const parsed = Config({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      maxTranscriptChars: 12_000,
      timeoutMs: 30_000,
      includeReasoning: true,
      registerCommand: false,
    } as never)
    expect(parsed.provider).toBe('deepseek-official')
    expect(parsed.model).toBe('deepseek-v4-pro')
    expect(parsed.maxTranscriptChars).toBe(12_000)
    expect(parsed.timeoutMs).toBe(30_000)
    expect(parsed.includeReasoning).toBe(true)
    expect(parsed.registerCommand).toBe(false)
    expect(parsed.maxAdviceChars).toBe(20_000)
  })

  it('rejects invalid types and out-of-range numbers', () => {
    expect(() => Config({ enabled: 'yes' } as never)).toThrow()
    expect(() => Config({ maxTranscriptChars: 10 } as never)).toThrow()
    expect(() => Config({ timeoutMs: 0 } as never)).toThrow()
    expect(() => Config({ maxAdviceChars: 1 } as never)).toThrow()
  })
})

describe('resolveConfig', () => {
  it('fills defaults and trims route strings', () => {
    const resolved = resolveConfig({ provider: ' deepseek-official ', model: ' deepseek-v4-pro ', reasoningEffort: ' high ' })
    expect(resolved.provider).toBe('deepseek-official')
    expect(resolved.model).toBe('deepseek-v4-pro')
    expect(resolved.reasoningEffort).toBe('high')
    expect(resolved.maxTranscriptChars).toBe(60_000)
  })

  it('treats blank optional strings as unset', () => {
    const resolved = resolveConfig({ provider: '   ', model: '', reviewerSystemPrompt: '  ', reasoningEffort: '' })
    expect(resolved.provider).toBeUndefined()
    expect(resolved.model).toBeUndefined()
    expect(resolved.reasoningEffort).toBeUndefined()
    expect(resolved.reviewerSystemPrompt).toBeUndefined()
  })

  it('preserves explicit reviewerMaxTokens and custom prompt', () => {
    const resolved = resolveConfig({ reviewerMaxTokens: 4096, reviewerSystemPrompt: 'Custom reviewer.' })
    expect(resolved.reviewerMaxTokens).toBe(4096)
    expect(resolved.reviewerSystemPrompt).toBe('Custom reviewer.')
  })
})

describe('validateConfig', () => {
  it('accepts explicit routes and pure session fallback', () => {
    expect(() => validateConfig(resolveConfig({ provider: 'p', model: 'm' }))).not.toThrow()
    expect(() => validateConfig(resolveConfig({}))).not.toThrow()
  })

  it('rejects a half-configured route', () => {
    expect(() => validateConfig(resolveConfig({ provider: 'p' }))).toThrow(/provider and model must be configured together/)
    expect(() => validateConfig(resolveConfig({ model: 'm' }))).toThrow(/provider and model must be configured together/)
  })

  it('rejects fallback disabled without an explicit route', () => {
    expect(() => validateConfig(resolveConfig({ fallbackToSessionModel: false }))).toThrow(/no reviewer route is available/)
    expect(() => validateConfig(resolveConfig({ fallbackToSessionModel: false, provider: 'p', model: 'm' }))).not.toThrow()
  })

  it('rejects budgets below the schema minimum when called directly', () => {
    expect(() => validateConfig(resolveConfig({ maxTranscriptChars: 999 }))).toThrow(/maxTranscriptChars/)
    expect(() => validateConfig(resolveConfig({ timeoutMs: 999 }))).toThrow(/timeoutMs/)
    expect(() => validateConfig(resolveConfig({ maxAdviceChars: 199 }))).toThrow(/maxAdviceChars/)
  })

  it('rejects non-finite, non-integer and out-of-range numbers when called directly', () => {
    expect(() => validateConfig(resolveConfig({ maxTranscriptChars: Number.NaN }))).toThrow(/maxTranscriptChars/)
    expect(() => validateConfig(resolveConfig({ timeoutMs: Number.POSITIVE_INFINITY }))).toThrow(/timeoutMs/)
    expect(() => validateConfig(resolveConfig({ timeoutMs: 3_600_001 }))).toThrow(/timeoutMs/)
    expect(() => validateConfig(resolveConfig({ timeoutMs: 1000.5 }))).toThrow(/timeoutMs/)
    expect(() => validateConfig(resolveConfig({ maxAdviceChars: Number.NaN }))).toThrow(/maxAdviceChars/)
    expect(() => validateConfig(resolveConfig({ maxToolResultChars: -1 }))).toThrow(/maxToolResultChars/)
    expect(() => validateConfig(resolveConfig({ maxToolResultChars: 99 }))).toThrow(/maxToolResultChars/)
    expect(() => validateConfig(resolveConfig({ maxToolArgsChars: 0 }))).toThrow(/maxToolArgsChars/)
    expect(() => validateConfig(resolveConfig({ reviewerMaxTokens: 0 }))).toThrow(/reviewerMaxTokens/)
    expect(() => validateConfig(resolveConfig({ reviewerMaxTokens: 1.5 }))).toThrow(/reviewerMaxTokens/)
    expect(() => validateConfig(resolveConfig({ reviewerMaxTokens: Number.NaN }))).toThrow(/reviewerMaxTokens/)
  })
})
