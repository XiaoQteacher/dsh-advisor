/**
 * Canonical JSON result of the `consult_advisor` tool.
 *
 * The tool never throws for expected failures: `ok: false` with a stable
 * `error` code and a continuation `hint` lets the main agent read the outcome
 * and keep working. `meta` carries diagnostics that are safe to return to the
 * model (no prompt text, no credentials).
 */
export interface AdvisorMeta {
  provider?: string
  model?: string
  reasoningEffort?: string
  routeSource?: string
  elapsedMs?: number
  transcriptEntries?: number
  transcriptChars?: number
  transcriptTruncated?: boolean
  transcriptOmittedEntries?: number
  redactions?: number
  adviceChars?: number
  adviceTruncated?: boolean
  finishReason?: string
  errorDetail?: string
  inputTokens?: number
  outputTokens?: number
}

export interface AdvisorValue {
  ok: boolean
  advice?: string
  error?: string
  hint?: string
  meta?: AdvisorMeta
}

/** Remove `undefined` members so the value is lossless JSON and validates. */
export function compactMeta(meta: AdvisorMeta): AdvisorMeta {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined) result[key] = value
  }
  return result as AdvisorMeta
}
