import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { concatBytes, randomBytes } from './bytes.ts'
import { RECORD_VERSION } from './constants.ts'

const NONCE_LEN = 24

export function aeadEncrypt(key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error('AEAD key must be 32 bytes')
  const nonce = randomBytes(NONCE_LEN)
  const cipher = xchacha20poly1305(key, nonce, aad)
  return concatBytes(Uint8Array.of(RECORD_VERSION), nonce, cipher.encrypt(plaintext))
}

export function aeadDecrypt(key: Uint8Array, blob: Uint8Array, aad: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new Error('AEAD key must be 32 bytes')
  if (blob.length < 1 + NONCE_LEN + 16) throw new Error('Ciphertext is too short')
  if (blob[0] !== RECORD_VERSION) throw new Error('Unsupported ciphertext version')
  const nonce = blob.subarray(1, 1 + NONCE_LEN)
  const cipher = xchacha20poly1305(key, nonce, aad)
  return cipher.decrypt(blob.subarray(1 + NONCE_LEN))
}
