import { describe, expect, it } from 'vitest'
import { redactSecrets, scrubSecrets } from '../src/redact.ts'
import { FAKE_DEEPSEEK_KEY_A, FAKE_DEEPSEEK_KEY_B, FAKE_GOOGLE_KEY } from './helpers.ts'

describe('redactSecrets', () => {
  it('redacts common provider key shapes', () => {
    const input = [
      'deepseek=' + FAKE_DEEPSEEK_KEY_A,
      'openai-like sk-proj-abcdefghijklmnopqrstuvwx',
      'github ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
      'slack xoxb-1234567890-abcdefghijkl',
      'aws AKIAIOSFODNN7EXAMPLE',
      'google ' + FAKE_GOOGLE_KEY,
    ].join('\n')
    const result = redactSecrets(input)
    expect(result.text).not.toContain('sk-0123456789abcdef')
    expect(result.text).not.toContain('ghp_abcdef')
    expect(result.text).not.toContain('github_pat_11ABC')
    expect(result.text).not.toContain('xoxb-1234567890')
    expect(result.text).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(result.text).not.toContain('AIzaSyA1234567890')
    expect(result.redactions).toBe(7)
    expect(result.text).toContain('[REDACTED]')
  })

  it('redacts JWTs and PEM private keys', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END PRIVATE KEY-----'
    const result = redactSecrets(`auth=${jwt}\n${pem}\n`)
    expect(result.text).not.toContain(jwt)
    expect(result.text).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ')
    expect(result.text).toContain('[REDACTED JWT]')
    expect(result.text).toContain('[REDACTED PRIVATE KEY]')
    expect(result.redactions).toBe(2)
  })

  it('redacts bearer tokens but leaves the auth scheme word', () => {
    const result = redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345')
    expect(result.text).toBe('Authorization: Bearer [REDACTED]')
    expect(result.redactions).toBe(1)
  })

  it('redacts credentials embedded in URLs while keeping the user name', () => {
    const result = redactSecrets('clone https://alice:sup3rs3cr3t@git.example.com/repo.git')
    expect(result.text).toBe('clone https://alice:[REDACTED]@git.example.com/repo.git')
    expect(result.redactions).toBe(1)
  })

  it('redacts env-style and key/value assignments', () => {
    const input = [
      'DEEPSEEK_API_KEY=' + FAKE_DEEPSEEK_KEY_B,
      'MY_SERVICE_TOKEN=another-secret-value',
      'api_key: "plain-secret-value"',
      'password = hunter2hunter2',
      'client_secret=abcdef123456',
    ].join('\n')
    const result = redactSecrets(input)
    expect(result.text).not.toContain('another-secret-value')
    expect(result.text).not.toContain('plain-secret-value')
    expect(result.text).not.toContain('hunter2hunter2')
    expect(result.text).not.toContain('abcdef123456')
    expect(result.redactions).toBeGreaterThanOrEqual(4)
    expect(result.text).toContain('DEEPSEEK_API_KEY=[REDACTED]')
    expect(result.text).toContain('api_key: "[REDACTED]"')
  })

  it('does not touch ordinary numbers or harmless prose', () => {
    const input = [
      'max_tokens: 128000',
      'The token count is 42 and the total is 1024.',
      'To reset your password, open settings.',
      'function getToken() { return count }',
      'This is a normal sentence about API keys in general.',
    ].join('\n')
    const result = redactSecrets(input)
    expect(result.text).toBe(input)
    expect(result.redactions).toBe(0)
  })

  it('redacts sensitive keys inside JSON objects and quoted YAML values', () => {
    const input = [
      '{"api_key": "abcdef123456", "nested": {"client_secret": "fedcba654321"}}',
      '"token":"abcdef123456"',
      'api_key: "abcdef123456"',
    ].join('\n')
    const result = redactSecrets(input)
    expect(result.text).not.toContain('abcdef123456')
    expect(result.text).not.toContain('fedcba654321')
    expect(result.redactions).toBe(4)
    expect(result.text).toContain('"api_key": "[REDACTED]"')
    expect(result.text).toContain('"client_secret": "[REDACTED]"')
    expect(result.text).toContain('"token":"[REDACTED]"')
    expect(result.text).toContain('api_key: "[REDACTED]"')
  })

  it('is idempotent and does not double-count already-redacted values', () => {
    const first = redactSecrets('DEEPSEEK_API_KEY=' + FAKE_DEEPSEEK_KEY_B)
    const second = redactSecrets(first.text)
    expect(second.text).toBe(first.text)
    expect(second.redactions).toBe(0)
  })

  it('handles empty input', () => {
    expect(redactSecrets('')).toEqual({ text: '', redactions: 0 })
  })

  it('scrubSecrets returns only text', () => {
    expect(scrubSecrets('token=verysecretvalue')).toBe('token=[REDACTED]')
  })

  it('redacts quoted secrets containing spaces and stays idempotent', () => {
    const input = [
      'API_KEY="my secret passphrase with spaces"',
      "AWS_SECRET_ACCESS_KEY = 'spaces in secret value'",
      'password: "correct horse battery staple"',
    ].join('\n')
    const first = redactSecrets(input)
    expect(first.text).not.toContain('passphrase')
    expect(first.text).not.toContain('spaces in secret')
    expect(first.text).not.toContain('correct horse')
    expect(first.redactions).toBe(3)
    expect(first.text).toContain('API_KEY="[REDACTED]"')
    expect(first.text).toContain("AWS_SECRET_ACCESS_KEY = '[REDACTED]'")
    expect(first.text).toContain('password: "[REDACTED]"')
    const second = redactSecrets(first.text)
    expect(second.text).toBe(first.text)
    expect(second.redactions).toBe(0)
  })

  it('does not leave a tail after an escaped quote inside a JSON secret value', () => {
    const input = '{"password":"abcdefghijk\\"TAILSECRET123"}'
    const result = redactSecrets(input)
    expect(result.redactions).toBe(1)
    expect(result.text).toBe('{"password":"[REDACTED]"}')
    expect(result.text).not.toContain('TAILSECRET123')
  })

  it('redacts the whole URL userinfo password even when it contains @', () => {
    const result = redactSecrets('fetch https://user:secretpart1@secretpart2@example.com/repo.git')
    expect(result.text).toBe('fetch https://user:[REDACTED]@example.com/repo.git')
    expect(result.redactions).toBe(1)
  })

  it('handles thousands of unclosed PEM headers in linear time', () => {
    const flood = '-----BEGIN PRIVATE KEY-----abcd'.repeat(9_600)
    const started = performance.now()
    const result = redactSecrets(flood)
    const elapsed = performance.now() - started
    expect(result.text).toBe(flood)
    expect(result.redactions).toBe(0)
    expect(elapsed).toBeLessThan(1_000)
  })
})
