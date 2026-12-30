import { x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8 } from './bytes.ts'
import { aeadDecrypt, aeadEncrypt } from './aead.ts'

/** Seal a group key (or identity secret) to a recipient X25519 public key. Anonymous sender. */
export function sealTo(recipientPublic: Uint8Array, plaintext: Uint8Array): Uint8Array {
  if (recipientPublic.length !== 32) throw new Error('Recipient public key must be 32 bytes')
  const ephSecret = x25519.utils.randomSecretKey()
  const ephPublic = x25519.getPublicKey(ephSecret)
  const shared = x25519.getSharedSecret(ephSecret, recipientPublic)
  const key = hkdf(sha256, shared, ephPublic, utf8('divvy-seal-v1'), 32)
  return concatBytes(ephPublic, aeadEncrypt(key, plaintext, concatBytes(utf8('divvy-seal-v1'), recipientPublic, ephPublic)))
}

export function openSeal(recipientSecret: Uint8Array, sealed: Uint8Array): Uint8Array {
  if (sealed.length < 32 + 1 + 24 + 16) throw new Error('Sealed box is too short')
  const ephPublic = sealed.subarray(0, 32)
  const recipientPublic = x25519.getPublicKey(recipientSecret)
  const shared = x25519.getSharedSecret(recipientSecret, ephPublic)
  const key = hkdf(sha256, shared, ephPublic, utf8('divvy-seal-v1'), 32)
  return aeadDecrypt(key, sealed.subarray(32), concatBytes(utf8('divvy-seal-v1'), recipientPublic, ephPublic))
}
