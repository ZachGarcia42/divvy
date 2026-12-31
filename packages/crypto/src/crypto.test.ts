import { describe, expect, it } from 'vitest'
import {
  ARGON2_MEMLIMIT_KIB,
  ARGON2_OPSLIMIT,
  ARGON2_PARALLELISM,
  PRF_SALT,
  clientSupportsPrfHint,
  decryptPhoto,
  decryptRecord,
  encryptPhoto,
  encryptRecord,
  generateGroupKey,
  generateIdentity,
  generatePhotoKey,
  generateRecoveryCode,
  normalizeRecoveryCode,
  openSeal,
  prfCreateExtensions,
  prfNativeExtensions,
  prfGetOptions,
  publicIdentity,
  readPrfOutput,
  recordAad,
  recoveryCodeLooksValid,
  recoveryEntropyBits,
  sealTo,
  unwrapIdentity,
  verifyPublicIdentity,
  wrapIdentity,
  wrappingKeyFromPrf,
  wrappingKeyFromRecovery,
  wrappingKeyFromPassphrase,
  PASSPHRASE_ARGON2_MEMLIMIT_KIB,
  PASSPHRASE_ARGON2_OPSLIMIT,
  bytesToBase64Url,
  randomBytes,
} from './index.ts'

describe('PRF wrapping', () => {
  it('uses the design salt and always requires user verification', () => {
    expect(PRF_SALT).toBe('divvy e2e identity wrap v1')
    const created = prfCreateExtensions()
    expect(created.prf.eval.first).toBeInstanceOf(Uint8Array)
    expect(Array.from(created.prf.eval.first)).toEqual(Array.from(new TextEncoder().encode(PRF_SALT)))
    const native = prfNativeExtensions()
    expect(native.prf.eval.first).toEqual(Array.from(new TextEncoder().encode(PRF_SALT)))
    const got = prfGetOptions('abc', 'divvy.mooo.com', ['cred'])
    expect(got.userVerification).toBe('required')
    expect(got.extensions.prf.eval.first).toBeInstanceOf(Uint8Array)
  })

  it('derives a wrapping key from a 32-byte PRF output and round-trips identity keys', () => {
    const prf = randomBytes(32)
    const wrap = wrappingKeyFromPrf(prf)
    const keys = generateIdentity()
    const blob = wrapIdentity(keys, wrap)
    const opened = unwrapIdentity(blob, wrap)
    expect(opened.boxSecret).toEqual(keys.boxSecret)
    expect(opened.signSecret).toEqual(keys.signSecret)
    expect(blob).not.toEqual(keys.boxSecret)
  })

  it('refuses a wrapping key from a different PRF output', () => {
    const keys = generateIdentity()
    const blob = wrapIdentity(keys, wrappingKeyFromPrf(randomBytes(32)))
    expect(() => unwrapIdentity(blob, wrappingKeyFromPrf(randomBytes(32)))).toThrow()
  })

  it('reads a 32-byte PRF result from base64url', () => {
    const raw = randomBytes(32)
    expect(readPrfOutput({ first: bytesToBase64Url(raw) })).toEqual(raw)
    expect(readPrfOutput({ first: 'short' })).toBeNull()
  })
})

describe('recovery code', () => {
  it('is about 120 bits and accepted only in the generated alphabet', () => {
    const code = generateRecoveryCode()
    expect(recoveryCodeLooksValid(code)).toBe(true)
    expect(recoveryEntropyBits(code)).toBe(120)
    expect(recoveryCodeLooksValid('nope')).toBe(false)
  })

  it('maps Crockford aliases O to 0 and I or L to 1', () => {
    expect(normalizeRecoveryCode('oIlL-01')).toBe('011101')
    const salt = randomBytes(16)
    const keys = generateIdentity()
    const blob = wrapIdentity(keys, wrappingKeyFromRecovery('0123-4567-89AB-CDEF-GHJK-MNPQ', salt))
    const opened = unwrapIdentity(blob, wrappingKeyFromRecovery('OI23-4567-89AB-CDEF-GHJK-MNPQ', salt))
    expect(opened.signPublic).toEqual(keys.signPublic)
  })

  it('documents Argon2id opslimit and memlimit and unwraps with the same code', () => {
    expect(ARGON2_OPSLIMIT).toBe(2)
    expect(ARGON2_MEMLIMIT_KIB).toBe(19456)
    expect(ARGON2_PARALLELISM).toBe(1)
    const code = generateRecoveryCode()
    const salt = randomBytes(16)
    const keys = generateIdentity()
    const blob = wrapIdentity(keys, wrappingKeyFromRecovery(code, salt))
    const opened = unwrapIdentity(blob, wrappingKeyFromRecovery(code.toLowerCase(), salt))
    expect(opened.signPublic).toEqual(keys.signPublic)
  })

  it('wraps an optional passphrase with stronger Argon2id params than the recovery code', () => {
    expect(PASSPHRASE_ARGON2_OPSLIMIT).toBeGreaterThanOrEqual(3)
    expect(PASSPHRASE_ARGON2_MEMLIMIT_KIB).toBeGreaterThanOrEqual(65536)
    const salt = randomBytes(16)
    const keys = generateIdentity()
    const blob = wrapIdentity(keys, wrappingKeyFromPassphrase('correct horse', salt))
    expect(unwrapIdentity(blob, wrappingKeyFromPassphrase('correct horse', salt)).boxPublic).toEqual(keys.boxPublic)
    expect(() => wrappingKeyFromPassphrase('short', salt)).toThrow()
  })
})

describe('identity directory records', () => {
  it('self-signs public keys and rejects a swapped box key', () => {
    const keys = generateIdentity()
    const published = publicIdentity(keys)
    expect(verifyPublicIdentity(published)).toBe(true)
    const other = publicIdentity(generateIdentity())
    expect(verifyPublicIdentity({ ...published, boxPublic: other.boxPublic })).toBe(false)
  })
})

describe('group records and photos', () => {
  it('round-trips a record and binds associated data', () => {
    const groupKey = generateGroupKey()
    const aad = recordAad({ groupId: 'g1', recordId: 'e1', type: 'expense', epoch: 1, version: 1 })
    const blob = encryptRecord(groupKey, 'expense', { description: 'Taxi', settlementMinor: 1200 }, aad)
    expect(decryptRecord(groupKey, 'expense', blob, aad)).toEqual({ description: 'Taxi', settlementMinor: 1200 })
    const other = recordAad({ groupId: 'g1', recordId: 'e1', type: 'expense', epoch: 2, version: 1 })
    expect(() => decryptRecord(groupKey, 'expense', blob, other)).toThrow()
  })

  it('encrypts photo bytes so the stored file is not a JPEG', () => {
    const photoKey = generatePhotoKey()
    const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xdb, 1, 2, 3, 4)
    const aad = recordAad({ groupId: 'g1', recordId: 'p1', type: 'photo', epoch: 1, version: 1 })
    const blob = encryptPhoto(photoKey, jpeg, aad)
    expect(blob[0]).not.toBe(0xff)
    expect(decryptPhoto(photoKey, blob, aad)).toEqual(jpeg)
  })

  it('seals a group key to a member and opens it only with that member secret', () => {
    const alice = generateIdentity()
    const bob = generateIdentity()
    const groupKey = generateGroupKey()
    const sealed = sealTo(alice.boxPublic, groupKey)
    expect(openSeal(alice.boxSecret, sealed)).toEqual(groupKey)
    expect(() => openSeal(bob.boxSecret, sealed)).toThrow()
  })
})

describe('PRF platform hint', () => {
  it('treats iOS 15.1 through 18.3 as no-PRF and iOS 18.4 as PRF-capable', () => {
    expect(clientSupportsPrfHint('ios', '15.1')).toBe(false)
    expect(clientSupportsPrfHint('ios', '17.6')).toBe(false)
    expect(clientSupportsPrfHint('ios', '18.3')).toBe(false)
    expect(clientSupportsPrfHint('ios', '18.4')).toBe(true)
    expect(clientSupportsPrfHint('android', '14')).toBe(true)
  })
})
