import { describe, expect, it } from 'vitest'
import { PRF_SALT, prfGetOptions } from '@divvy/crypto'
import { clientNeedsUpdate, encryptedGroupNeedsUpdate, parseE2eConfig, UPDATE_PROMPT } from './e2e.ts'

describe('e2e client config', () => {
  it('treats a missing flag as off so old servers keep working', () => {
    expect(parseE2eConfig({ devSeed: true })).toEqual({ e2e: false, e2eMinClient: '1.1.0', e2eRpId: null })
    expect(parseE2eConfig({ e2e: true, e2eMinClient: '1.1.0', e2eRpId: 'divvy.mooo.com' }).e2e).toBe(true)
  })

  it('asks old apps to update instead of opening an encrypted group', () => {
    expect(encryptedGroupNeedsUpdate({ encryptionState: 'encrypted' }, '1.0.0')).toBe(true)
    expect(encryptedGroupNeedsUpdate({ encryptionState: 'encrypted' }, '1.1.0')).toBe(false)
    expect(encryptedGroupNeedsUpdate({ encryptionState: 'plaintext' }, '1.0.0')).toBe(false)
    expect(clientNeedsUpdate('1.0.9', '1.1.0')).toBe(true)
    expect(UPDATE_PROMPT).toMatch(/Update Divvy/)
  })

  it('builds PRF get options with required user verification and the design salt', () => {
    const options = prfGetOptions('challenge', 'divvy.mooo.com')
    expect(options.userVerification).toBe('required')
    expect(options.extensions.prf.eval.first).toBeInstanceOf(Uint8Array)
    expect(PRF_SALT).toBe('divvy e2e identity wrap v1')
  })
})
