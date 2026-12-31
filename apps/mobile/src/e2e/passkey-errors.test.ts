import { describe, expect, it } from 'vitest'
import { passkeyFailure } from './passkey-errors.ts'
import { PRF_SALT_BYTES, prfCreateExtensions, prfNativeExtensions } from '@divvy/crypto'

describe('passkey client errors', () => {
  it('sends browser PRF salt as bytes and native salt as a byte array', () => {
    expect(prfCreateExtensions().prf.eval.first).toBeInstanceOf(Uint8Array)
    expect(prfNativeExtensions().prf.eval.first).toEqual(Array.from(PRF_SALT_BYTES))
  })

  it('turns a browser cancel into a friendly message', () => {
    const cancelled = passkeyFailure(Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' }))
    expect(cancelled.message).toBe('Passkey was cancelled')
    expect(cancelled.message).not.toMatch(/timed out or was not allowed/)
  })
})
