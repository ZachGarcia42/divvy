import { describe, expect, it } from 'vitest'
import { allocateByWeights } from './allocate.ts'
import { directEdges, expenseNets, pairwiseFromNets, type LedgerExpense } from './ledger.ts'
import { calendarDateInTimeZone, formatMoney } from './money.ts'

let seed = 7
const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }

function sample(i: number): LedgerExpense {
  const ids = ['a', 'b', 'c', 'd', 'e'].filter(() => rand(4) > 0)
  if (ids.length < 2) ids.push('y', 'z')
  const shares = ids.map((participantId) => ({ participantId, minor: rand(500) + 1 }))
  const total = shares.reduce((s, r) => s + r.minor, 0)
  const payers = i % 3 === 0
    ? [{ participantId: ids[0]!, minor: total - 1 }, { participantId: ids[1]!, minor: 1 }]
    : [{ participantId: ids[rand(ids.length)]!, minor: total }]
  return { id: String(i), kind: i % 5 === 0 ? 'reimbursement' : 'expense', payers, shares }
}

// The straightforward versions these replaced.
function slowNets(e: LedgerExpense) {
  const nets = new Map<string, number>()
  for (const id of new Set([...e.payers, ...e.shares].map((r) => r.participantId))) {
    const paid = e.payers.find((r) => r.participantId === id)?.minor ?? 0
    const share = e.shares.find((r) => r.participantId === id)?.minor ?? 0
    const net = e.kind === 'reimbursement' ? share - paid : paid - share
    if (net !== 0) nets.set(id, net)
  }
  return nets
}

describe('faster ledger and money helpers give the same answers', () => {
  it('nets and direct edges', () => {
    const expenses = Array.from({ length: 300 }, (_, i) => sample(i))
    const signed = new Map<string, number>()
    for (const e of expenses) {
      expect([...expenseNets(e)]).toEqual([...slowNets(e)])
      for (const edge of pairwiseFromNets(slowNets(e))) {
        const fwd = edge.fromId < edge.toId
        const key = fwd ? `${edge.fromId}|${edge.toId}` : `${edge.toId}|${edge.fromId}`
        signed.set(key, (signed.get(key) ?? 0) + (fwd ? edge.minor : -edge.minor))
      }
    }
    const expected = [...signed].filter(([, m]) => m !== 0).map(([k, m]) => {
      const [lo, hi] = k.split('|') as [string, string]
      return m > 0 ? { fromId: lo, toId: hi, minor: m } : { fromId: hi, toId: lo, minor: -m }
    }).sort((a, b) => a.fromId.localeCompare(b.fromId) || a.toId.localeCompare(b.toId))
    expect(directEdges(expenses, [])).toEqual(expected)
  })

  it('thousands grouping', () => {
    for (const whole of [0, 1, 999, 1000, 12345, 999999, 1000000, 123456789, 2 ** 40]) {
      expect(formatMoney(whole, 'JPY')).toBe(`¥${whole.toLocaleString('en-US')}`)
      expect(formatMoney(-whole * 100 - 5, 'USD')).toBe(`-$${whole.toLocaleString('en-US')}.05`)
    }
  })

  it('leftover order and time zones', () => {
    const w = ['a', 'b', 'c', 'd'].map((id) => ({ id, weight: 1 }))
    expect(allocateByWeights(6, w, ['c', 'a', 'c']).map((r) => r.minor)).toEqual([2, 1, 2, 1])
    const at = new Date('2026-10-27T20:00:00Z')
    expect(calendarDateInTimeZone('Asia/Tokyo', at)).toBe('2026-10-28')
    expect(calendarDateInTimeZone('Asia/Tokyo', at)).toBe('2026-10-28')
    expect(calendarDateInTimeZone('America/Los_Angeles', at)).toBe('2026-10-27')
    expect(() => calendarDateInTimeZone('Nowhere/Land', at)).toThrow()
    expect(() => calendarDateInTimeZone('Nowhere/Land', at)).toThrow()
  })
})
