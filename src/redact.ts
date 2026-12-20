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

type Replacer = (match: string, ...groups: string[]) => string

interface RedactionRule {
  readonly id: string
  readonly pattern: RegExp
  readonly replace: Replacer
}

function fixed(replacement: string): Replacer {
  return () => replacement
}

function keepFirstAndThird(match: string, first: string, _second: string, third: string): string {
  return `${first}[REDACTED]${third}`
}

function keepKey(match: string, prefix: string, quote: string): string {
  return `${prefix}${quote}[REDACTED]${quote}`
}

/**
 * Rules are applied in order. High-confidence token shapes run before generic
 * `key=value` assignments so a value is not redacted twice (the generic rules
 * skip an already-redacted value) and so a redactor never hides something it
 * cannot count.
 */
const RULES: readonly RedactionRule[] = [
  {
    id: 'pem-private-key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: fixed('[REDACTED PRIVATE KEY]'),
  },
  {
    id: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
    replace: fixed('[REDACTED JWT]'),
  },
  {
    id: 'url-userinfo',
    pattern: /(\bhttps?:\/\/[^\s/:@]+:)([^\s/@]+)(@)/gi,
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
    pattern: /(\b[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*=\s*)(["']?)(?!\[REDACTED\])([^\s"'`,;]{8,})\2/g,
    replace: keepKey,
  },
  {
    id: 'key-value-secret',
    // Allows a quoted key (JSON: `"api_key": "..."`), optional whitespace,
    // and a quoted value; also covers unquoted YAML/kv (`api_key: value`).
    pattern: /(?<![A-Za-z0-9])((?:api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|private[_-]?key|refresh[_-]?token|access[_-]?token|auth[_-]?token|id[_-]?token|bearer[_-]?token|authorization|token|secret|password|passwd|credential|credentials)\s*["']?\s*[:=]\s*)(["']?)(?!\[REDACTED\])([^\s"'`,;]{8,})\2/gi,
    replace: keepKey,
  },
]

/**
 * Replace recognised credential shapes with `[REDACTED]`.
 * Pure and deterministic; safe to call on already-redacted text.
 */
export function redactSecrets(input: string): RedactionResult {
  if (typeof input !== 'string' || input.length === 0) return { text: typeof input === 'string' ? input : '', redactions: 0 }
  let text = input
  let redactions = 0
  for (const rule of RULES) {
    // Every rule pattern is global. Recreate the RegExp so concurrent calls and
    // `lastIndex` state can never interfere with each other.
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags)
    text = text.replace(regex, (...args: unknown[]) => {
      // String.prototype.replace callback arguments: match, ...captureGroups, offset, wholeString.
      // No rule uses named groups, so drop the trailing offset and whole-string arguments.
      const [match, ...rest] = args.slice(0, -2) as string[]
      redactions += 1
      return rule.replace(match, ...rest)
    })
  }
  return { text, redactions }
}

/** Convenience wrapper when only the scrubbed text is needed. */
export function scrubSecrets(input: string): string {
  return redactSecrets(input).text
}
