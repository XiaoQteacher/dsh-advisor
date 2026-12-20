import { describe, expect, it } from 'vitest'
import { resolveReviewerRoute, routeFromEvents, routeFromSelection, routeFromSession } from '../src/route.ts'
import { requestHeaderEvent } from './helpers.ts'

const baseConfig = { fallbackToSessionModel: true }

describe('resolveReviewerRoute', () => {
  it('prefers an explicit provider/model configuration', () => {
    const route = resolveReviewerRoute({
      config: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high', fallbackToSessionModel: true },
      session: { requestHeader: () => ({ config: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' } }) },
      agentSelection: { provider: 'agent-provider', model: 'agent-model' },
      defaultSelection: { provider: 'default-provider', model: 'default-model' },
    })
    expect(route).toEqual({ provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high', source: 'config' })
  })

  it('prefers the session request header over the Agent current selection', () => {
    const route = resolveReviewerRoute({
      config: baseConfig,
      agentSelection: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
      session: { requestHeader: () => ({ config: { provider: 'other', model: 'other-model' } }) },
      defaultSelection: { provider: 'default-provider', model: 'default-model' },
    })
    expect(route).toEqual({ provider: 'other', model: 'other-model', source: 'session' })
  })

  it('falls back to the session request header', () => {
    const route = resolveReviewerRoute({
      config: baseConfig,
      session: { requestHeader: () => ({ config: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' } }) },
    })
    expect(route).toEqual({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max', source: 'session' })
  })

  it('uses the Agent current selection when the session has no recorded request route yet', () => {
    const route = resolveReviewerRoute({
      config: baseConfig,
      agentSelection: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
      session: {},
      defaultSelection: { provider: 'default-provider', model: 'default-model' },
    })
    expect(route).toEqual({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max', source: 'session' })
  })

  it('falls back to session request context when the header has no route', () => {
    const route = resolveReviewerRoute({
      config: baseConfig,
      session: { requestContext: () => ({ provider: 'deepseek-account', model: 'deepseek-v4-flash' }) },
    })
    expect(route).toEqual({ provider: 'deepseek-account', model: 'deepseek-v4-flash', source: 'session' })
  })

  it('falls back to the latest request event when folded accessors are unavailable', () => {
    const events = [
      requestHeaderEvent(1, 'first-provider', 'first-model'),
      requestHeaderEvent(2, 'workbuddy', 'deepseek-v4.1-flash', 'high'),
      { type: 'request/context', seq: 3, data: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' } },
    ]
    const route = resolveReviewerRoute({ config: baseConfig, session: {}, events })
    expect(route).toEqual({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', source: 'session' })
  })

  it('falls back to the profile default selection last', () => {
    const route = resolveReviewerRoute({
      config: baseConfig,
      session: {},
      defaultSelection: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
    })
    expect(route).toEqual({ provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max', source: 'default' })
  })

  it('lets config.reasoningEffort override the fallback effort', () => {
    const route = resolveReviewerRoute({
      config: { fallbackToSessionModel: true, reasoningEffort: 'low' },
      session: { requestHeader: () => ({ config: { provider: 'p', model: 'm', reasoningEffort: 'max' } }) },
      agentSelection: { provider: 'p', model: 'm', reasoningEffort: 'max' },
    })
    expect(route).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'low', source: 'session' })
  })

  it('returns undefined when fallback is disabled and no route is configured', () => {
    const route = resolveReviewerRoute({
      config: { fallbackToSessionModel: false },
      agentSelection: { provider: 'p', model: 'm' },
      session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
      defaultSelection: { provider: 'p', model: 'm' },
    })
    expect(route).toBeUndefined()
  })

  it('ignores blank provider/model values and treats them as unconfigured', () => {
    const route = resolveReviewerRoute({
      config: { provider: '  ', model: '', fallbackToSessionModel: true },
      session: {},
      agentSelection: { provider: 'p', model: 'm' },
    })
    expect(route).toEqual({ provider: 'p', model: 'm', source: 'session' })
  })
})

describe('route helpers', () => {
  it('routeFromSelection honours the source label', () => {
    expect(routeFromSelection({ provider: 'p', model: 'm' }, 'session')).toEqual({ provider: 'p', model: 'm', source: 'session' })
    expect(routeFromSelection({ provider: 'p', model: 'm' })).toEqual({ provider: 'p', model: 'm', source: 'default' })
    expect(routeFromSelection({ provider: '', model: 'm' })).toBeUndefined()
  })

  it('routeFromSession tolerates throwing accessors', () => {
    expect(routeFromSession({
      requestHeader: () => { throw new Error('unregistered state') },
      requestContext: () => ({ provider: 'p2', model: 'm2' }),
    })).toEqual({ provider: 'p2', model: 'm2', source: 'session' })
    expect(routeFromSession({
      requestHeader: () => { throw new Error('x') },
      requestContext: () => { throw new Error('y') },
    })).toBeUndefined()
  })

  it('routeFromEvents scans newest first and skips incomplete headers', () => {
    const events = [
      { type: 'request/header', seq: 1, data: { header: { config: { provider: 'p1', model: 'm1' } } } },
      { type: 'request/header', seq: 2, data: { header: { config: { provider: 'p2' } } } },
    ]
    expect(routeFromEvents(events)).toEqual({ provider: 'p1', model: 'm1', source: 'session' })
    expect(routeFromSession(undefined)).toBeUndefined()
  })
})
