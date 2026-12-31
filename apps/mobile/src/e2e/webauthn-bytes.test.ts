import { describe, expect, it } from 'vitest'
import { credentialsToBytes } from './webauthn-bytes.ts'

describe('browser WebAuthn credential ids', () => {
  it('turns excludeCredentials and allowCredentials ids into bytes', () => {
    const rows = credentialsToBytes([{ id: 'AQID', type: 'public-key' }])
    expect(rows[0]?.id).toBeInstanceOf(ArrayBuffer)
    expect([...new Uint8Array(rows[0]!.id)]).toEqual([1, 2, 3])
  })
})
