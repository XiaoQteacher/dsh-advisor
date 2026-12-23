/**
 * Conservative, dependency-free credential scrubbing.
 *
 * The advisor transcript leaves the session boundary: it is forwarded to a
 * separate reviewer model, and error details are written to logs. This module
 * redacts common credential shapes before either happens.
 *
 * Limitations (documented in the README): pattern matching is best-effort. It
 * cannot recognise arbitrary secret formats, secrets split across lines or
 * encoded/encrypted values, and it deliberately favours false positives over
 * leaking a recognised credential shape. Redaction is not a substitute for
 * keeping secrets out of model-visible tool output in the first place.
 */

export interface RedactionResult {
  /** Text with recognised credential shapes replaced by `[REDACTED]`. */
  text: string
  /** Number of individual replacements performed. */
  redactions: number
}

type Replacer = (match: string, ...groups: (string | undefined)[]) => string

interface RedactionRule {
  readonly id: string
  readonly pattern: RegExp
  readonly replace: Replacer
}

function fixed(replacement: string): Replacer {
  return () => replacement
}

function keepFirstAndThird(_match: string, first: string | undefined, _second: string | undefined, third: string | undefined): string {
  return `${first ?? ''}[REDACTED]${third ?? ''}`
}

/**
 * Assignment replacer. Groups: (1) key + separator prefix, (2) double-quoted
 * value body, (3) single-quoted value body, (4) unquoted value body.
 * Quoted bodies support spaces and backslash escapes and must close with their
 * matching quote, so an escaped quote can never leave a leaked secret tail.
 */
function keepAssignment(
  _match: string,
  prefix: string | undefined,
  dqValue: string | undefined,
  sqValue: string | undefined,
  _bareValue: string | undefined,
): string {
  const base = prefix ?? ''
  if (dqValue !== undefined) return `${base}"[REDACTED]"`
  if (sqValue !== undefined) return `${base}'[REDACTED]'`
  return `${base}[REDACTED]`
}

/** Linear upper bound for a legitimate PEM block body (128 KiB). */
const MAX_PEM_BLOCK_CHARS = 131_072

/**
 * Redact PEM private-key blocks in one linear pass with a two-pointer sweep.
 * Regex `[\s\S]*?END` pairing backtracks quadratically when a document contains
 * many unclosed BEGIN markers; collecting END positions once and advancing a
 * single cursor avoids rescanning the remainder of the text for each BEGIN.
 */
function redactPemBlocks(input: string): RedactionResult {
  const ends: { start: number; end: number }[] = []
  for (const m of input.matchAll(/-----END [A-Z0-9 ]*PRIVATE KEY-----/g)) {
    const start = m.index ?? 0
    ends.push({ start, end: start + m[0].length })
  }
  if (ends.length === 0) return { text: input, redactions: 0 }

  const parts: string[] = []
  let lastCopied = 0
  let endIndex = 0
  let redactions = 0
  for (const m of input.matchAll(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g)) {
    const start = m.index ?? 0
    if (start < lastCopied) continue
    const bodyStart = start + m[0].length
    while (endIndex < ends.length && ends[endIndex]!.start < bodyStart) endIndex++
    const end = ends[endIndex]
    if (end === undefined) break
    if (end.start - bodyStart <= MAX_PEM_BLOCK_CHARS) {
      parts.push(input.slice(lastCopied, start), '[REDACTED PRIVATE KEY]')
      lastCopied = end.end
      endIndex++
      redactions++
    }
  }
  if (redactions === 0) return { text: input, redactions: 0 }
  parts.push(input.slice(lastCopied))
  return { text: parts.join(''), redactions }
}

/**
 * Remaining rules run after the linear PEM pass, in order. High-confidence token
 * shapes run before generic key/value assignments so a value is not redacted
 * twice (assignments skip an already-redacted value, quoted or bare).
 */
const RULES: readonly RedactionRule[] = [
  {
    id: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
    replace: fixed('[REDACTED JWT]'),
  },
  {
    id: 'url-userinfo',
    // Group 2 is greedy up to the LAST '@' before a plausible host (no '@', ends
    // at '/', '?', '#' or end of string), so passwords containing '@' never
    // leave a suffix exposed. Segment-bounded matching keeps it linear.
    pattern: /(\bhttps?:\/\/[^\s/:?#@]+:)([^\s/?#]+)(@)(?=[^\s/?#@]+(?:[/?#]|$))/gi,
    replace: keepFirstAndThird,
  },
  {
    id: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: fixed('Bearer [REDACTED]'),
  },
  {
    id: 'provider-key-shapes',
    pattern: /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|pk-[A-Za-z0-9_-]{16,}|rk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,})\b/g,
    replace: fixed('[REDACTED]'),
  },
  {
    id: 'upper-case-env-secret',
    // Quoted branches come before the bare branch; the bare branch excludes
    // quotes so a failed/closed quoted value is never partially matched from
    // its inside. `(?:\\.|[^"\\])` branches are first-char disjoint (no ReDoS).
    pattern: /(\b[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*=\s*)(?!["']?\[REDACTED\])(?:"((?:\\[\s\S]|[^"\\]){8,}?)"|'((?:\\[\s\S]|[^'\\]){8,}?)'|([^\s"'`,;]{8,}))/g,
    replace: keepAssignment,
  },
  {
    id: 'key-value-secret',
    // Allows a quoted key (JSON: `"api_key": "..."`), spaces/escapes inside
    // quoted values, and unquoted YAML/kv (`api_key: value`). Skips `[REDACTED]`.
    pattern: /(?<![A-Za-z0-9])((?:api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|private[_-]?key|refresh[_-]?token|access[_-]?token|auth[_-]?token|id[_-]?token|bearer[_-]?token|authorization|token|secret|password|passwd|credential|credentials)\s*["']?\s*[:=]\s*)(?!["']?\[REDACTED\])(?:"((?:\\[\s\S]|[^"\\]){8,}?)"|'((?:\\[\s\S]|[^'\\]){8,}?)'|([^\s"'`,;]{8,}))/gi,
    replace: keepAssignment,
  },
]

/**
 * Replace recognised credential shapes with `[REDACTED]`.
 * Pure and deterministic; safe to call on already-redacted text.
 */
export function redactSecrets(input: string): RedactionResult {
  if (typeof input !== 'string' || input.length === 0) return { text: typeof input === 'string' ? input : '', redactions: 0 }
  const pem = redactPemBlocks(input)
  let text = pem.text
  let redactions = pem.redactions
  for (const rule of RULES) {
    // Every rule pattern is global. Recreate the RegExp so concurrent calls and
    // `lastIndex` state can never interfere with each other.
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags)
    text = text.replace(regex, (...args: unknown[]) => {
      // String.prototype.replace callback arguments: match, ...captureGroups, offset, wholeString.
      // No rule uses named groups, so drop the trailing offset and whole-string arguments.
      const [match, ...rest] = args.slice(0, -2) as (string | undefined)[]
      redactions += 1
      return rule.replace(match as string, ...rest)
    })
  }
  return { text, redactions }
}

/** Convenience wrapper when only the scrubbed text is needed. */
export function scrubSecrets(input: string): string {
  return redactSecrets(input).text
}
