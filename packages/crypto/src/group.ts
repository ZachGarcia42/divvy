import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes, utf8 } from './bytes.ts'
import { aeadDecrypt, aeadEncrypt } from './aead.ts'
import { fromUtf8 } from './bytes.ts'

export type RecordType =
  | 'group'
  | 'expense'
  | 'settlement'
  | 'comment'
  | 'activity'
  | 'history'
  | 'photo'
  | 'recurrence'
  | 'category'
  | 'member'
  | 'balance'

export function generateGroupKey(): Uint8Array {
  return randomBytes(32)
}

const recordKeys = new WeakMap<Uint8Array, Map<RecordType, Uint8Array>>()

export function recordKey(groupKey: Uint8Array, type: RecordType): Uint8Array {
  let byType = recordKeys.get(groupKey)
  if (!byType) {
    byType = new Map()
    recordKeys.set(groupKey, byType)
  }
  const cached = byType.get(type)
  if (cached) return cached
  const derived = hkdf(sha256, groupKey, undefined, utf8(`divvy-record-${type}-v1`), 32)
  byType.set(type, derived)
  return derived
}

export function recordAad(input: {
  groupId: string
  recordId: string
  type: RecordType
  epoch: number
  version: number
}): Uint8Array {
  return utf8(`divvy-aad-v1|${input.groupId}|${input.recordId}|${input.type}|${input.epoch}|${input.version}`)
}

export function encryptRecord(groupKey: Uint8Array, type: RecordType, plaintext: unknown, aad: Uint8Array): Uint8Array {
  return aeadEncrypt(recordKey(groupKey, type), utf8(JSON.stringify(plaintext)), aad)
}

export function decryptRecord<T>(groupKey: Uint8Array, type: RecordType, blob: Uint8Array, aad: Uint8Array): T {
  return JSON.parse(fromUtf8(aeadDecrypt(recordKey(groupKey, type), blob, aad))) as T
}

export function encryptPhoto(photoKey: Uint8Array, bytes: Uint8Array, aad: Uint8Array): Uint8Array {
  return aeadEncrypt(photoKey, bytes, aad)
}

export function decryptPhoto(photoKey: Uint8Array, blob: Uint8Array, aad: Uint8Array): Uint8Array {
  return aeadDecrypt(photoKey, blob, aad)
}

export function generatePhotoKey(): Uint8Array {
  return randomBytes(32)
}
