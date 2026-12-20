/**
 * Reviewer route resolution.
 *
 * Precedence (fallback applies only when `fallbackToSessionModel` is true):
 *   1. explicit config `provider` + `model` (route source `config`)
 *   2. the session's folded request header / route context, then the Agent's
 *      current selection, then the latest route recorded in the event log
 *      (`session`)
 *   3. the profile's default model selection, when the caller provides it
 *      (`default`)
 *   4. otherwise no route -> structured failure, never a thrown error.
 */
import type { TranscriptEvent } from './transcript.ts'

export interface ReviewerRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
  readonly source: 'config' | 'session' | 'default'
}

export interface ReviewerRouteConfig {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly fallbackToSessionModel: boolean
}

export interface RouteSessionLike {
  requestHeader?: () => unknown
  requestContext?: () => unknown
}

export interface DefaultModelSelection {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function routeFromHeader(header: unknown): ReviewerRoute | undefined {
  if (!isRecord(header)) return undefined
  const config = isRecord(header.config) ? header.config : undefined
  if (config === undefined) return undefined
  const provider = nonEmpty(config.provider)
  const model = nonEmpty(config.model)
  if (provider === undefined || model === undefined) return undefined
  const reasoningEffort = nonEmpty(config.reasoningEffort)
  return { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort }, source: 'session' }
}

function routeFromContext(context: unknown): ReviewerRoute | undefined {
  if (!isRecord(context)) return undefined
  const provider = nonEmpty(context.provider)
  const model = nonEmpty(context.model)
  if (provider === undefined || model === undefined) return undefined
  return { provider, model, source: 'session' }
}

/** Read the current route from the live Session's folded request state. */
export function routeFromSession(session: RouteSessionLike | undefined): ReviewerRoute | undefined {
  if (session === undefined) return undefined
  try {
    const fromHeader = routeFromHeader(typeof session.requestHeader === 'function' ? session.requestHeader() : undefined)
    if (fromHeader !== undefined) return fromHeader
  } catch {
    // Request-header state may be unavailable on a detached/foreign session;
    // fall through to route context and the event scan.
  }
  try {
    return routeFromContext(typeof session.requestContext === 'function' ? session.requestContext() : undefined)
  } catch {
    return undefined
  }
}

/** Scan events newest-first for the last recorded request route. */
export function routeFromEvents(events: readonly TranscriptEvent[]): ReviewerRoute | undefined {
  // Prefer the latest full request header (which carries reasoningEffort)
  // over a later request/context record, which only carries provider/model.
  let fromContext: ReviewerRoute | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!isRecord(event)) continue
    if (event.type === 'request/header') {
      const data = isRecord(event.data) ? event.data : undefined
      const route = routeFromHeader(data?.header)
      if (route !== undefined) return route
    } else if (event.type === 'request/context') {
      const route = routeFromContext(event.data)
      if (fromContext === undefined && route !== undefined) fromContext = route
    }
  }
  return fromContext
}

/** Read a route from an Agent or profile model selection. */
export function routeFromSelection(
  selection: DefaultModelSelection | undefined,
  source: 'session' | 'default' = 'default',
): ReviewerRoute | undefined {
  if (selection === undefined) return undefined
  const provider = nonEmpty(selection.provider)
  const model = nonEmpty(selection.model)
  if (provider === undefined || model === undefined) return undefined
  const reasoningEffort = nonEmpty(selection.reasoningEffort)
  return { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort }, source }
}

export interface ResolveRouteInput {
  readonly config: ReviewerRouteConfig
  readonly session?: RouteSessionLike
  readonly events?: readonly TranscriptEvent[]
  /** `exec.agent.model.current()`: the Agent's own current selection, if available. */
  readonly agentSelection?: DefaultModelSelection
  /** `ctx.agentDefaultModel.currentSelection()`: the profile default. */
  readonly defaultSelection?: DefaultModelSelection
}

/** Resolve the reviewer route, or `undefined` when none can be determined. */
export function resolveReviewerRoute(input: ResolveRouteInput): ReviewerRoute | undefined {
  const { config } = input
  const configuredProvider = nonEmpty(config.provider)
  const configuredModel = nonEmpty(config.model)
  if (configuredProvider !== undefined && configuredModel !== undefined) {
    const reasoningEffort = nonEmpty(config.reasoningEffort)
    return {
      provider: configuredProvider,
      model: configuredModel,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      source: 'config',
    }
  }
  if (!config.fallbackToSessionModel) return undefined

  const overrideEffort = nonEmpty(config.reasoningEffort)
  const fallback = routeFromSession(input.session)
    ?? routeFromSelection(input.agentSelection, 'session')
    ?? (input.events === undefined ? undefined : routeFromEvents(input.events))
  if (fallback !== undefined) {
    const reasoningEffort = overrideEffort ?? fallback.reasoningEffort
    return {
      provider: fallback.provider,
      model: fallback.model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      source: 'session',
    }
  }
  const fromDefault = routeFromSelection(input.defaultSelection)
  if (fromDefault !== undefined) {
    const reasoningEffort = overrideEffort ?? fromDefault.reasoningEffort
    return {
      provider: fromDefault.provider,
      model: fromDefault.model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      source: 'default',
    }
  }
  return undefined
}
