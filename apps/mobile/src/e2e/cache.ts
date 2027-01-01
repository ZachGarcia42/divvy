import { aeadDecrypt, aeadEncrypt, fromUtf8, hkdf, sha256, utf8, type IdentityKeyPair } from '@divvy/crypto'
import AsyncStorage from '@react-native-async-storage/async-storage'
import type { GroupDetail } from '../types'

type CachedGroup = { epoch: number; stamp: string; since: string; detail: GroupDetail }

const memory = new Map<string, CachedGroup>()
let cacheKey: Uint8Array | null = null

export function unlockGroupCache(identity: IdentityKeyPair) {
  cacheKey = hkdf(sha256, identity.boxSecret, undefined, utf8('divvy e2e cache v1'), 32)
}

export function lockGroupCache() {
  cacheKey = null
  memory.clear()
}

export function peekGroupCache(groupId: string): CachedGroup | null {
  return memory.get(groupId) ?? null
}

function seal(groupId: string, value: CachedGroup): string {
  if (!cacheKey) throw new Error('Unlock this device first')
  const blob = aeadEncrypt(cacheKey, utf8(JSON.stringify(value)), utf8(`divvy-cache-v1|${groupId}`))
  let binary = ''
  for (const byte of blob) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function open(groupId: string, sealed: string): CachedGroup | null {
  if (!cacheKey) return null
  try {
    const binary = atob(sealed)
    const blob = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    return JSON.parse(fromUtf8(aeadDecrypt(cacheKey, blob, utf8(`divvy-cache-v1|${groupId}`)))) as CachedGroup
  } catch {
    return null
  }
}

async function idb(): Promise<any> {
  const indexed = (globalThis as { indexedDB?: { open: (name: string, version: number) => any } }).indexedDB
  if (!indexed) return null
  return new Promise((resolve, reject) => {
    const request = indexed.open('divvy-e2e-cache', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('groups')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

const memoryBlobs = new Map<string, string>()

async function readBlob(groupId: string): Promise<string | null> {
  try {
    const db = await idb()
    if (db) {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('groups').objectStore('groups').get(groupId)
        request.onsuccess = () => resolve(typeof request.result === 'string' ? request.result : null)
        request.onerror = () => reject(request.error)
      })
    }
    return await AsyncStorage.getItem(`divvy.e2e.cache.${groupId}`)
  } catch {
    return memoryBlobs.get(groupId) ?? null
  }
}

async function writeBlob(groupId: string, value: string) {
  memoryBlobs.set(groupId, value)
  try {
    const db = await idb()
    if (db) {
      await new Promise<void>((resolve, reject) => {
        const request = db.transaction('groups', 'readwrite').objectStore('groups').put(value, groupId)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
      return
    }
    await AsyncStorage.setItem(`divvy.e2e.cache.${groupId}`, value)
  } catch {
    // Tests and environments without storage still keep the in-memory copy.
  }
}

async function removeBlob(groupId: string) {
  memoryBlobs.delete(groupId)
  try {
    const db = await idb()
    if (db) {
      await new Promise<void>((resolve, reject) => {
        const request = db.transaction('groups', 'readwrite').objectStore('groups').delete(groupId)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
      return
    }
    await AsyncStorage.removeItem(`divvy.e2e.cache.${groupId}`)
  } catch {
    // The in-memory copy is already gone.
  }
}

export async function readGroupCache(groupId: string): Promise<CachedGroup | null> {
  const hit = memory.get(groupId)
  if (hit) return hit
  const sealed = await readBlob(groupId)
  if (!sealed) return null
  const opened = open(groupId, sealed)
  if (opened) memory.set(groupId, opened)
  return opened
}

export async function writeGroupCache(groupId: string, value: CachedGroup) {
  memory.set(groupId, value)
  if (!cacheKey) return
  await writeBlob(groupId, seal(groupId, value))
}

export async function dropGroupCache(groupId: string) {
  memory.delete(groupId)
  await removeBlob(groupId)
}

export async function clearGroupCache() {
  memory.clear()
  memoryBlobs.clear()
  try {
    const db = await idb()
    if (db) {
      await new Promise<void>((resolve, reject) => {
        const request = db.transaction('groups', 'readwrite').objectStore('groups').clear()
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
    }
    const keys = await AsyncStorage.getAllKeys()
    await AsyncStorage.multiRemove(keys.filter((key) => key.startsWith('divvy.e2e.cache.')))
  } catch {
    // Storage may be unavailable in tests.
  }
}

export function cachedBlobForTest(groupId: string, value: CachedGroup) {
  return seal(groupId, value)
}
