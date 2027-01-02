import { describe, expect, it } from 'vitest'
import { computeShares, type SplitMethod, type SplitSpec } from '@divvy/domain'
import { draftFromSpec, evaluate, majorString, newDraft, sharesFromWeights, switchMethod, type Draft } from './split'

// Audit C6: carried shares stay inside the stepper's 0..99 range and still reproduce the cents.

const ids = ['you', 'maya', 'leo']
const ev = (draft: Draft, amount: string, payer: string | null = 'you', currency = 'USD') => evaluate(draft, ids, amount, currency, payer)
const tab = (draft: Draft, to: SplitMethod, amount: string, payer: string | null = 'you', currency = 'USD') => switchMethod(draft, to, ids, amount, currency, payer)
const record = <T,>(values: T[]) => Object.fromEntries(ids.map((id, i) => [id, values[i]!]))
const exact = (cents: number[], currency = 'USD'): Draft => ({ ...newDraft(ids), method: 'exact', exact: record(cents.map((c) => (c ? majorString(c, currency) : ''))) })
const centsOf = (results: Record<string, number>) => ids.map((id) => results[id] ?? 0)
const server = (spec: SplitSpec, total: number, payer: string | null = 'you') => centsOf(Object.fromEntries(computeShares(total, spec, 'USD', { payerId: payer }).map((r) => [r.participantId, r.minor])))
const inRange = (weights: number[]) => weights.every((w) => Number.isInteger(w) && w >= 0 && w <= 99)
/** What the sheet's stepper does. */
const step = (draft: Draft, id: string, by: number): Draft => ({ ...draft, shares: { ...draft.shares, [id]: Math.max(0, Math.min(99, (draft.shares[id] ?? 0) + by)) } })
const plain = (draft: Draft, total: number) => server({ type: 'shares', parts: ids.map((id) => ({ participantId: id, weight: draft.shares[id]! })).filter((r) => r.weight > 0) }, total)
const sharesSpec = (weights: number[]): SplitSpec => ({ type: 'shares', parts: ids.map((id, i) => ({ participantId: id, weight: weights[i]! })).filter((r) => r.weight > 0) })

describe('sharesFromWeights', () => {
  it('never goes above 99', () => {
    expect(inRange(sharesFromWeights([100, 37]))).toBe(true)
    expect(inRange(sharesFromWeights([10000, 3700]))).toBe(true)
    expect(inRange(sharesFromWeights([99999, 1]))).toBe(true)
    expect(inRange(sharesFromWeights([500000]))).toBe(true)
    expect(sharesFromWeights([99, 37])).toEqual([99, 37])
    expect(sharesFromWeights([99999, 1, 0])[1]).toBe(1)
    expect(sharesFromWeights([99999, 1, 0])[2]).toBe(0)
  })
})

describe('carrying a split into Shares', () => {
  const cents = [1250, 2025, 724]
  const carried = () => tab(exact(cents), 'shares', '39.99')

  it('shows tidy weights and keeps the exact cents', () => {
    const draft = carried()
    expect(inRange(Object.values(draft.shares))).toBe(true)
    const out = ev(draft, '39.99')
    expect(out.ok).toBe(true)
    expect(centsOf(out.results)).toEqual(cents)
    expect(server(out.spec!, 3999)).toEqual(cents)
    const sum = Object.values(draft.shares).reduce((a, b) => a + b, 0)
    expect(out.bar.left).toBe(`${sum} shares · $${majorString(Math.floor(3999 / sum), 'USD')} per share`)
  })
  it('a step moves the weight by one and the result a little', () => {
    const draft = carried()
    for (const by of [1, -1]) {
      const next = step(draft, 'you', by)
      expect(next.shares.you).toBe(draft.shares.you! + by)
      const got = centsOf(ev(next, '39.99').results)
      expect(got).toEqual(plain(next, 3999))
      expect(Math.sign(got[0]! - 1250)).toBe(by)
      expect(Math.abs(got[0]! - 1250)).toBeLessThan(150)
    }
  })
  it('stops carrying when the total changes', () => {
    const draft = carried()
    expect(centsOf(ev(draft, '80').results)).toEqual(plain(draft, 8000))
    expect(centsOf(ev(draft, '39.99').results)).toEqual(cents)
  })
  it('survives a round trip and is dropped by a later tidy carry', () => {
    const draft = carried()
    expect(centsOf(ev(tab(tab(draft, 'exact', '39.99'), 'shares', '39.99'), '39.99').results)).toEqual(cents)
    const back = tab(draft, 'exact', '39.99')
    const tidy = tab({ ...back, exact: { you: '20', maya: '10', leo: '9.99' } }, 'shares', '39.99')
    expect(centsOf(ev(tidy, '39.99').results)).toEqual([2000, 1000, 999])
    const even = tab({ ...tab(draft, 'equal', ''), trail: undefined }, 'shares', '')
    expect(even.shares).toEqual({ you: 1, maya: 1, leo: 1 })
    expect(centsOf(ev(even, '39.99').results)).toEqual([1333, 1333, 1333])
  })
  it('drops stale cents even when the new weights happen to match', () => {
    // 1.01/1.00/1.00 with the odd cent on the last person needs a carry; the same weights from Equal do not.
    const odd = tab(exact([100, 100, 101]), 'shares', '3.01')
    expect(odd.shares).toEqual({ you: 1, maya: 1, leo: 1 })
    expect(centsOf(ev(odd, '3.01').results)).toEqual([100, 100, 101])
    const equal = tab(odd, 'equal', '3.01')
    const again = tab({ ...equal, trail: undefined }, 'shares', '3.01')
    expect(centsOf(ev(again, '3.01').results)).toEqual([101, 100, 100])
  })
  it('reopens what was saved with the same weights and cents', () => {
    const draft = carried()
    const reopened = draftFromSpec(ev(draft, '39.99').spec, ids, 'USD')
    expect(reopened.method).toBe('shares')
    expect(reopened.shares).toEqual(draft.shares)
    expect(centsOf(ev(reopened, '39.99').results)).toEqual(cents)
  })
  it('holds for many splits, payers and currencies', () => {
    let seed = 7
    const r = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
    for (const currency of ['USD', 'JPY', 'KWD']) for (let n = 0; n < 150; n++) {
      const scale = currency === 'KWD' && n % 5 === 0 ? 30_000_000 : 20_000
      const c = [1 + r(scale), r(scale), n % 3 ? r(scale) : 0]
      const total = c.reduce((a, b) => a + b, 0)
      const amount = majorString(total, currency)
      const payer = n % 4 === 3 ? null : ids[n % 3]!
      const draft = tab(exact(c, currency), 'shares', amount, payer, currency)
      expect(inRange(Object.values(draft.shares)), c.join('/')).toBe(true)
      expect(ids.map((id) => draft.shares[id]! > 0)).toEqual(c.map((v) => v > 0))
      const out = ev(draft, amount, payer, currency)
      expect(centsOf(out.results), c.join('/')).toEqual(c)
      expect(server(out.spec!, total, payer)).toEqual(c)
    }
  })
  it('carries from Adjust too', () => {
    const adjust: Draft = { ...newDraft(ids), method: 'adjust', adjust: { you: '+1.37', maya: '', leo: '-0.52' } }
    const want = centsOf(ev(adjust, '50').results)
    const draft = tab(adjust, 'shares', '50')
    expect(inRange(Object.values(draft.shares))).toBe(true)
    expect(centsOf(ev(draft, '50').results)).toEqual(want)
  })
})

describe('reopening a stored Shares split above 99', () => {
  it('normalizes the weights and keeps the cents', () => {
    const spec = sharesSpec([3333, 6667, 0])
    const draft = draftFromSpec(spec, ids, 'USD')
    expect(draft.shares).toEqual({ you: 33, maya: 67, leo: 0 })
    const out = ev(draft, '100')
    expect(centsOf(out.results)).toEqual([3333, 6667, 0])
    expect(out.spec).toEqual(spec)
    const next = step(draft, 'you', 1)
    expect(next.shares.you).toBe(34)
    expect(centsOf(ev(next, '100').results)).toEqual(plain(next, 10000))
  })
  it('keeps the stored split when its weights are not the cents', () => {
    for (const weights of [[150, 250, 0], [200, 100, 0], [301, 302, 300], [100, 37, 11]]) {
      const spec = sharesSpec(weights)
      const draft = draftFromSpec(spec, ids, 'USD')
      expect(inRange(Object.values(draft.shares)), weights.join('/')).toBe(true)
      for (const total of [4999, 10001, 777]) expect(centsOf(ev(draft, majorString(total, 'USD'), 'maya').results)).toEqual(server(spec, total, 'maya'))
    }
  })
  it('leaves weights within range alone', () => {
    const draft = draftFromSpec(sharesSpec([99, 40, 0]), ids, 'USD')
    expect(draft.shares).toEqual({ you: 99, maya: 40, leo: 0 })
    expect(ev(draft, '10').spec).toEqual(sharesSpec([99, 40, 0]))
  })
})
