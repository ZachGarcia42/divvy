import { describe, expect, it } from 'vitest'
import { computeShares, maxExpenseMinor, type SplitMethod, type SplitSpec } from '@divvy/domain'
import { draftFromSpec, evaluate, majorString, newDraft, parsePercentBps, switchMethod, type Draft } from './split'

// Audit C4: switching to % must never throw, and neither may Exact with nobody included.

const people = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`)
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
const centsOf = (results: Record<string, number>, ids: string[]) => ids.map((id) => results[id] ?? 0)
const exactDraft = (ids: string[], cents: number[], currency = 'USD'): Draft => ({
  ...newDraft(ids), method: 'exact', exact: Object.fromEntries(ids.map((id, i) => [id, cents[i] ? majorString(cents[i]!, currency) : ''])),
})

/** A small seeded generator, so a failure is the same on every run. */
function seeded(seed: number) {
  let s = seed >>> 0
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  return (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
}

/** Switches a valid draft to % and returns what is wrong with the result (null when nothing is). */
function percentProblem(draft: Draft, ids: string[], total: number, currency: string, payer: string | null): string | null {
  const amount = majorString(total, currency)
  const before = evaluate(draft, ids, amount, currency, payer)
  if (!before.ok) return `source ${draft.method} invalid: ${before.bar.left}`
  const want = centsOf(before.results, ids)
  try {
    const pct = switchMethod(draft, 'percent', ids, amount, currency, payer)
    const out = evaluate(pct, ids, amount, currency, payer)
    if (!out.ok || !out.spec) return `invalid: ${out.bar.left}`
    const bps = ids.map((id) => parsePercentBps(pct.percent[id] ?? '') ?? -1)
    if (sum(bps) !== 10_000) return `bps add up to ${sum(bps)}`
    const off = bps.findIndex((b, i) => Math.abs(want[i]! * 10_000 - total * b) >= total)
    if (off >= 0) return `bps ${bps.join('/')} off for ${want.join('/')}`
    // Largest remainder: whoever was rounded up had a remainder at least as large as anyone rounded down.
    const rest = want.map((c) => (c * 10_000) % total)
    const up = rest.filter((_, i) => bps[i]! * total > want[i]! * 10_000)
    const down = rest.filter((r, i) => r > 0 && bps[i]! * total < want[i]! * 10_000)
    if (up.length && down.length && Math.min(...up) < Math.max(...down)) return `bps ${bps.join('/')} not largest remainder for ${want.join('/')}`
    const got = centsOf(out.results, ids)
    if (got.some((c, i) => c !== want[i])) return `cents ${got.join('/')} != ${want.join('/')}`
    const server = Object.fromEntries(computeShares(total, out.spec, currency, { payerId: payer }).map((r) => [r.participantId, r.minor]))
    if (centsOf(server, ids).some((c, i) => c !== want[i])) return 'server disagrees'
    const again = evaluate(draftFromSpec(out.spec, ids, currency), ids, amount, currency, payer)
    if (!again.ok || centsOf(again.results, ids).some((c, i) => c !== want[i])) return 'reopening changed the cents'
    const moved = evaluate(pct, ids, majorString(Math.min(maxExpenseMinor(currency), total * 2 + 1), currency), currency, payer)
    if (!moved.ok) return 'invalid after changing the amount'
    return null
  } catch (reason) {
    return `threw ${(reason as Error).message} for ${want.join('/')}`
  }
}

describe('switching to % never crashes', () => {
  it('Exact $15 / $5 / $10 becomes 50 / 16.67 / 33.33 with the same cents', () => {
    const ids = ['a', 'b', 'c']
    const pct = switchMethod(exactDraft(ids, [1500, 500, 1000]), 'percent', ids, '30', 'USD', 'a')
    expect(pct.percent).toEqual({ a: '50', b: '16.67', c: '33.33' })
    expect(evaluate(pct, ids, '30', 'USD', 'a')).toMatchObject({ ok: true, results: { a: 1500, b: 500, c: 1000 } })
  })
  it('Shares 3:2:1 and ¥600 / ¥500 / ¥400 carry over', () => {
    const ids = ['a', 'b', 'c']
    const shares: Draft = { ...newDraft(ids), method: 'shares', shares: { a: 3, b: 2, c: 1 } }
    for (let total = 6; total <= 9600; total += 66) expect(percentProblem(shares, ids, total, 'USD', 'a')).toBeNull()
    expect(percentProblem(exactDraft(ids, [600, 500, 400], 'JPY'), ids, 1500, 'JPY', 'a')).toBeNull()
  })
  it('still gives a tied basis point to whoever is listed first', () => {
    const ids = ['zed', 'amy', 'kim']
    expect(switchMethod(newDraft(ids), 'percent', ids, '', 'USD', 'zed').percent).toEqual({ zed: '33.34', amy: '33.33', kim: '33.33' })
    expect(switchMethod(newDraft(ids), 'percent', ids, '90', 'USD', 'zed').percent).toEqual({ zed: '33.34', amy: '33.33', kim: '33.33' })
  })
  it('falls back to the plain percent split when carried cents are refused', () => {
    const ids = ['a', 'b', 'c']
    const bps = { a: 5001, b: 1666, c: 3333 }
    const draft: Draft = { ...newDraft(ids), method: 'percent', percent: { a: '50.01', b: '16.66', c: '33.33' }, percentCarry: { total: 3000, bps, minors: { a: 1500, b: 500, c: 1000 } } }
    const plain: SplitSpec = { type: 'percent', parts: ids.map((id) => ({ participantId: id, bps: bps[id as keyof typeof bps] })) }
    const out = evaluate(draft, ids, '30', 'USD', 'a')
    expect(out.ok).toBe(true)
    expect(out.spec).toEqual(plain)
    expect(out.results).toEqual(Object.fromEntries(computeShares(3000, plain, 'USD', { payerId: 'a' }).map((r) => [r.participantId, r.minor])))
    expect(out.bar).toEqual({ tone: 'ok', left: '100% of 100%', right: '✓ Adds up' })
    // cents that do not add up fall back too
    const short = evaluate({ ...draft, percentCarry: { total: 3000, bps, minors: { a: 1, b: 1, c: 1 } } }, ids, '30', 'USD', 'a')
    expect(short.spec).toEqual(plain)
  })
})

describe('property: any valid split carries into %', () => {
  const shapes: [string, (r: (lo: number, hi: number) => number) => number][] = [
    ['whole units', (r) => 100 * r(1, 50)],
    ['quarters', (r) => 25 * r(1, 200)],
    ['any cents', (r) => r(1, 20_000)],
    ['a few cents', (r) => r(0, 9)],
    ['some left out', (r) => (r(0, 2) === 0 ? 0 : 500 * r(1, 20))],
    ['lopsided', (r) => (r(0, 3) === 0 ? r(100_000, 900_000) : r(1, 30))],
  ]
  for (const currency of ['USD', 'JPY', 'KWD']) {
    it(`from Exact in ${currency}`, () => {
      const r = seeded(currency.length * 7919 + currency.charCodeAt(0))
      const problems: string[] = []
      for (const [name, gen] of shapes) {
        for (let n = 0; n < 120; n++) {
          const ids = people(r(2, 9))
          if (r(0, 1)) ids.reverse()
          let cents = ids.map(() => gen(r))
          while (sum(cents) > maxExpenseMinor(currency)) cents = cents.map((c) => Math.floor(c / 2))
          if (sum(cents) === 0) cents[0] = 1
          const payer = r(0, 3) === 0 ? null : ids[r(0, ids.length - 1)]!
          const problem = percentProblem(exactDraft(ids, cents, currency), ids, sum(cents), currency, payer)
          if (problem) problems.push(`${name}: ${problem}`)
        }
      }
      expect(problems.slice(0, 5)).toEqual([])
    })
  }
  it('from Equal, Shares and Adjust', () => {
    const r = seeded(4242)
    const problems: string[] = []
    for (let n = 0; n < 300; n++) {
      const ids = people(r(2, 8))
      const total = r(0, 1) ? 100 * r(1, 300) : r(1, 50_000)
      const payer = ids[r(0, ids.length - 1)]!
      const base = newDraft(ids)
      const drafts: Draft[] = [
        { ...base, included: Object.fromEntries(ids.map((id, i) => [id, i === 0 || r(0, 3) > 0])) },
        { ...base, method: 'shares', shares: Object.fromEntries(ids.map((id, i) => [id, r(i === 0 ? 1 : 0, 12)])) },
        { ...base, method: 'adjust', adjust: Object.fromEntries(ids.map((id) => [id, r(0, 1) ? `+${majorString(r(0, Math.floor(total / ids.length)), 'USD')}` : ''])) },
      ]
      for (const draft of drafts) {
        const problem = percentProblem(draft, ids, total, 'USD', payer)
        if (problem) problems.push(`${draft.method}: ${problem}`)
      }
    }
    expect(problems.slice(0, 5)).toEqual([])
  })
  it('near the cap and for every three-way split of a few whole amounts', () => {
    const ids = people(3)
    const problems: string[] = []
    for (let a = 0; a <= 9; a++) for (let b = 0; b <= 9; b++) for (let c = 1; c <= 9; c++) {
      const cents = [a * 100, b * 100, c * 100]
      const problem = percentProblem(exactDraft(ids, cents), ids, sum(cents), 'USD', 'p1')
      if (problem) problems.push(problem)
    }
    const r = seeded(99)
    for (const currency of ['USD', 'KWD']) {
      const cap = maxExpenseMinor(currency)
      for (let n = 0; n < 100; n++) {
        const x = r(1, Math.floor(cap / 2)), y = r(1, Math.floor(cap / 3))
        const problem = percentProblem(exactDraft(ids, [x, y, cap - x - y], currency), ids, cap, currency, 'p0')
        if (problem) problems.push(problem)
      }
    }
    expect(problems.slice(0, 5)).toEqual([])
  })
})

describe('switching with nobody included', () => {
  const ids = people(3)
  const nobody: Draft = { ...newDraft(ids), included: { p0: false, p1: false, p2: false } }
  it('opens Exact with blank cells', () => {
    const next = switchMethod(nobody, 'exact', ids, '30', 'USD', 'p0')
    expect(next.method).toBe('exact')
    expect(next.exact).toEqual({ p0: '', p1: '', p2: '' })
    expect(evaluate(next, ids, '30', 'USD', 'p0').ok).toBe(false)
  })
  it('never throws for any pair of methods', () => {
    const methods: SplitMethod[] = ['equal', 'exact', 'percent', 'shares', 'adjust']
    for (const amount of ['', '0.01', '30', '100000', '100000.01']) for (const payer of ['p0', null]) {
      for (const first of methods) for (const second of methods) {
        const via = switchMethod(nobody, first, ids, amount, 'USD', payer)
        const next = switchMethod(via, second, ids, amount, 'USD', payer)
        expect(() => evaluate(next, ids, amount, 'USD', payer)).not.toThrow()
      }
    }
  })
})
