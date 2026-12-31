import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { argon2id } from '@noble/hashes/argon2.js'
import { utf8 } from './bytes.ts'
import {
  ARGON2_DKLEN,
  ARGON2_MEMLIMIT_KIB,
  ARGON2_OPSLIMIT,
  ARGON2_PARALLELISM,
  PASSPHRASE_ARGON2_MEMLIMIT_KIB,
  PASSPHRASE_ARGON2_OPSLIMIT,
  PASSPHRASE_HKDF_INFO,
  PRF_HKDF_INFO,
  RECOVERY_HKDF_INFO,
} from './constants.ts'

export function wrappingKeyFromPrf(prfOutput: Uint8Array): Uint8Array {
  if (prfOutput.length !== 32) throw new Error('PRF output must be 32 bytes')
  return hkdf(sha256, prfOutput, undefined, utf8(PRF_HKDF_INFO), 32)
}

export function wrappingKeyFromRecovery(code: string, salt: Uint8Array): Uint8Array {
  const stretched = argon2id(utf8(normalizeRecoveryCode(code)), salt, {
    t: ARGON2_OPSLIMIT,
    m: ARGON2_MEMLIMIT_KIB,
    p: ARGON2_PARALLELISM,
    dkLen: ARGON2_DKLEN,
  })
  return hkdf(sha256, stretched, salt, utf8(RECOVERY_HKDF_INFO), 32)
}

export function wrappingKeyFromPassphrase(passphrase: string, salt: Uint8Array): Uint8Array {
  if (passphrase.trim().length < 8) throw new Error('Use a passphrase of at least 8 characters')
  const stretched = argon2id(utf8(passphrase), salt, {
    t: PASSPHRASE_ARGON2_OPSLIMIT,
    m: PASSPHRASE_ARGON2_MEMLIMIT_KIB,
    p: ARGON2_PARALLELISM,
    dkLen: ARGON2_DKLEN,
  })
  return hkdf(sha256, stretched, salt, utf8(PASSPHRASE_HKDF_INFO), 32)
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^A-Z0-9]/g, '')
}
