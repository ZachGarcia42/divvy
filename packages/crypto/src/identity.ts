import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { base64ToBytes, bytesToBase64, concatBytes, randomBytes, utf8 } from './bytes.ts'
import { aeadDecrypt, aeadEncrypt } from './aead.ts'

export type IdentityKeyPair = {
  boxSecret: Uint8Array
  boxPublic: Uint8Array
  signSecret: Uint8Array
  signPublic: Uint8Array
}

export type PublicIdentity = {
  boxPublic: string
  signPublic: string
  signature: string
}

export function generateIdentity(): IdentityKeyPair {
  const boxSecret = x25519.utils.randomSecretKey()
  const signSecret = ed25519.utils.randomSecretKey()
  return {
    boxSecret,
    boxPublic: x25519.getPublicKey(boxSecret),
    signSecret,
    signPublic: ed25519.getPublicKey(signSecret),
  }
}

export function encodeIdentitySecret(keys: IdentityKeyPair): Uint8Array {
  return concatBytes(keys.boxSecret, keys.signSecret)
}

export function decodeIdentitySecret(bytes: Uint8Array): IdentityKeyPair {
  if (bytes.length !== 64) throw new Error('Identity secret must be 64 bytes')
  const boxSecret = bytes.subarray(0, 32)
  const signSecret = bytes.subarray(32, 64)
  return {
    boxSecret,
    boxPublic: x25519.getPublicKey(boxSecret),
    signSecret,
    signPublic: ed25519.getPublicKey(signSecret),
  }
}

export function publicIdentity(keys: IdentityKeyPair): PublicIdentity {
  const payload = concatBytes(utf8('divvy-id-v1'), keys.boxPublic, keys.signPublic)
  return {
    boxPublic: bytesToBase64(keys.boxPublic),
    signPublic: bytesToBase64(keys.signPublic),
    signature: bytesToBase64(ed25519.sign(payload, keys.signSecret)),
  }
}

export function signBytes(secret: Uint8Array, message: Uint8Array): Uint8Array {
  return ed25519.sign(message, secret)
}

export function verifyBytes(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return ed25519.verify(signature, message, publicKey)
  } catch {
    return false
  }
}

export function verifyPublicIdentity(record: PublicIdentity): boolean {
  try {
    const boxPublic = base64ToBytes(record.boxPublic)
    const signPublic = base64ToBytes(record.signPublic)
    const signature = base64ToBytes(record.signature)
    if (boxPublic.length !== 32 || signPublic.length !== 32 || signature.length !== 64) return false
    return ed25519.verify(signature, concatBytes(utf8('divvy-id-v1'), boxPublic, signPublic), signPublic)
  } catch {
    return false
  }
}

export function wrapIdentity(keys: IdentityKeyPair, wrappingKey: Uint8Array): Uint8Array {
  return aeadEncrypt(wrappingKey, encodeIdentitySecret(keys), utf8('divvy-identity-wrap-v1'))
}

export function unwrapIdentity(blob: Uint8Array, wrappingKey: Uint8Array): IdentityKeyPair {
  return decodeIdentitySecret(aeadDecrypt(wrappingKey, blob, utf8('divvy-identity-wrap-v1')))
}

export function safetyNumber(a: Uint8Array, b: Uint8Array): string {
  const [left, right] = compareBytes(a, b) <= 0 ? [a, b] : [b, a]
  const mixed = concatBytes(left, right)
  let n = 0n
  for (const byte of mixed.subarray(0, 8)) n = (n << 8n) | BigInt(byte)
  const digits = (n % 1_000_000_000_000n).toString().padStart(12, '0')
  return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 12)}`
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!
  }
  return a.length - b.length
}

export function fingerprint(publicKey: Uint8Array): string {
  return bytesToBase64(publicKey).slice(0, 12)
}

export { randomBytes }
