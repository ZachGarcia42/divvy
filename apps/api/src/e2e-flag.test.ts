import { describe, expect, it } from 'vitest'
import { compareClientVersion, e2eEncryptionEnabled } from './e2e-flag.ts'

describe('E2E_ENCRYPTION flag', () => {
  it('is off by default and off when NODE_ENV is unset unless the env var is on', () => {
    expect(e2eEncryptionEnabled({})).toBe(false)
    expect(e2eEncryptionEnabled({ E2E_ENCRYPTION: '1' })).toBe(true)
    expect(e2eEncryptionEnabled({ E2E_ENCRYPTION: 'true' })).toBe(true)
    expect(e2eEncryptionEnabled({ NODE_ENV: undefined, E2E_ENCRYPTION: '1' })).toBe(true)
  })

  it('stays off in production even if the env var is set', () => {
    expect(e2eEncryptionEnabled({ NODE_ENV: 'production', E2E_ENCRYPTION: '1' })).toBe(false)
    expect(e2eEncryptionEnabled({ NODE_ENV: 'production' })).toBe(false)
  })

  it('compares client versions for the update gate', () => {
    expect(compareClientVersion('1.0.0', '1.1.0')).toBeLessThan(0)
    expect(compareClientVersion('1.1.0', '1.1.0')).toBe(0)
    expect(compareClientVersion(undefined, '1.1.0')).toBeLessThan(0)
  })
})
