import { describe, expect, it } from 'vitest'
import { generateIdentity } from '@divvy/crypto'
import { cachedBlobForTest, clearGroupCache, lockGroupCache, peekGroupCache, unlockGroupCache, writeGroupCache } from './cache.ts'

const detail = {
  group: { id: 'g1', name: 'Cabin' },
  members: [],
  yourParticipantId: 'a',
  nets: [],
  payments: [],
  expenses: [{ id: 'e1', description: 'LEAKCHECK_CACHE_CANARY', settlementMinor: 4200 }],
  settlements: [],
  currency: 'USD',
}

describe('encrypted group cache', () => {
  it('stores no plaintext and drops the cache when the device locks', async () => {
    const identity = generateIdentity()
    unlockGroupCache(identity)
    await writeGroupCache('g1', { epoch: 1, stamp: 's', since: '2026-10-01T00:00:00.000Z', detail: detail as never })
    expect(peekGroupCache('g1')?.detail.expenses[0]?.description).toBe('LEAKCHECK_CACHE_CANARY')
    expect(cachedBlobForTest('g1', { epoch: 1, stamp: 's', since: '2026-10-01T00:00:00.000Z', detail: detail as never })).not.toContain('LEAKCHECK_CACHE_CANARY')
    lockGroupCache()
    expect(peekGroupCache('g1')).toBeNull()
    await clearGroupCache()
  })

  it('does not open a cached group after the cache key is gone', async () => {
    unlockGroupCache(generateIdentity())
    await writeGroupCache('g2', { epoch: 2, stamp: 's', since: '2026-10-01T00:00:00.000Z', detail: detail as never })
    lockGroupCache()
    unlockGroupCache(generateIdentity())
    const { readGroupCache } = await import('./cache.ts')
    expect(await readGroupCache('g2')).toBeNull()
    await clearGroupCache()
  })
})
