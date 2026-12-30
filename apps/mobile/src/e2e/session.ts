import {
  bytesToBase64,
  generateIdentity,
  generateRecoveryCode,
  publicIdentity,
  randomBytes,
  unwrapIdentity,
  wrapIdentity,
  wrappingKeyFromPrf,
  wrappingKeyFromRecovery,
  base64ToBytes,
  type IdentityKeyPair,
} from '@divvy/crypto'

let memory: IdentityKeyPair | null = null

export function cachedIdentity() {
  return memory
}

export function rememberIdentity(keys: IdentityKeyPair | null) {
  memory = keys
}

export function setupMaterial(prfOutput: Uint8Array | null) {
  const keys = generateIdentity()
  const recoveryCode = generateRecoveryCode()
  const salt = randomBytes(16)
  const recoveryWrap = wrapIdentity(keys, wrappingKeyFromRecovery(recoveryCode, salt))
  const passkeyWrap = prfOutput ? wrapIdentity(keys, wrappingKeyFromPrf(prfOutput)) : null
  return {
    keys,
    recoveryCode,
    publicKey: publicIdentity(keys),
    recovery: { salt: bytesToBase64(salt), wrappedBlob: bytesToBase64(recoveryWrap) },
    passkeyWrap: passkeyWrap ? bytesToBase64(passkeyWrap) : null,
  }
}

export function unlockWithPrf(wrappedBlob: string, prfOutput: Uint8Array) {
  const keys = unwrapIdentity(base64ToBytes(wrappedBlob), wrappingKeyFromPrf(prfOutput))
  rememberIdentity(keys)
  return keys
}

export function unlockWithRecovery(wrappedBlob: string, salt: string, code: string) {
  const keys = unwrapIdentity(base64ToBytes(wrappedBlob), wrappingKeyFromRecovery(code, base64ToBytes(salt)))
  rememberIdentity(keys)
  return keys
}
