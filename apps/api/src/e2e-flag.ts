/** Feature flag for end-to-end group encryption. Off unless E2E_ENCRYPTION is 1/true/on, and always off in production. */
export const E2E_FLAG_NAME = 'E2E_ENCRYPTION'

export function e2eEncryptionEnabled(
  env: Record<string, string | undefined> = process.env,
  override?: boolean,
): boolean {
  if (override !== undefined) return override
  if ((env.NODE_ENV ?? '') === 'production') return false
  const value = env.E2E_ENCRYPTION?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'on'
}

export function compareClientVersion(got: string | undefined, minimum: string): number {
  const parse = (value: string) => value.split('.').map((part) => Number(part) || 0)
  const a = parse(got ?? '0')
  const b = parse(minimum)
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}
