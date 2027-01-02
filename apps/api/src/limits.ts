// Bounds on what one request, and the sign-in rate limiter, may hold in memory.
import { createHash } from 'node:crypto'

/** Sign-in bodies carry at most an 8 KB ID token and a few short fields. */
export const AUTH_BODY_MAX = 64 * 1024
/** Every other JSON body. The largest legitimate one is a legacy base64 image (2.8 MB). */
export const BODY_MAX = 4 * 1024 * 1024

const PHOTO_PATH = /^\/api\/groups\/[^/]+\/expenses\/[^/]+\/photo$/

/** The body limit for a request, or null when the route enforces its own (receipt photos). */
export function bodyMaxFor(method: string, path: string): number | null {
  if (method === 'GET' || method === 'HEAD') return null
  if (method === 'PUT' && PHOTO_PATH.test(path)) return null
  return path.startsWith('/api/auth/') ? AUTH_BODY_MAX : BODY_MAX
}

/**
 * Sliding-window hit counts per key. Refused requests add no keys, and the map never holds more than `maxKeys`:
 * expired keys go first, then the ones touched longest ago.
 */
export function createHitWindow(windowMs: number, maxKeys = 10_000) {
  const hits = new Map<string, number[]>()
  const live = (key: string, now: number) => (hits.get(key) ?? []).filter((at) => now - at < windowMs)
  const makeRoom = (now: number) => {
    for (const [key, list] of hits) if (!list.some((at) => now - at < windowMs)) hits.delete(key)
    // Still nearly full: drop the oldest tenth at once, so a flood doesn't rescan the map on every request.
    const target = Math.floor(maxKeys * 0.9)
    if (hits.size < maxKeys) return
    for (const key of hits.keys()) {
      if (hits.size <= target) break
      hits.delete(key)
    }
  }
  return {
    get size() { return hits.size },
    /** Records one hit on every key unless one is already at `max`. `recent` is each key's hits before this one. */
    take(keys: string[], max: number, now: number): { ok: boolean; recent: number[][] } {
      const bounded = keys.map((key) => (key.length > 400 ? createHash('sha256').update(key).digest('hex') : key))
      const recent = bounded.map((key) => live(key, now))
      if (recent.some((list) => list.length >= max)) return { ok: false, recent }
      bounded.forEach((key, index) => {
        hits.delete(key)
        if (hits.size >= maxKeys) makeRoom(now)
        hits.set(key, [...recent[index]!, now])
      })
      return { ok: true, recent }
    },
  }
}
