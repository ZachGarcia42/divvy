import { describe, expect, it } from 'vitest'
import { allocateByWeights, directEdges, pairwiseFromNets, participantNets, suggestedPayments, type Edge, type LedgerExpense } from './index.ts'

/** How direct debts were worked out before creditors' totals were kept exact. */
function independentRounding(nets: Map<string, number>): Edge[] {
  const weights = [...nets].filter(([, net]) => net > 0).map(([id, weight]) => ({ id, weight }))
  return [...nets].filter(([, net]) => net < 0).flatMap(([fromId, net]) =>
    allocateByWeights(-net, weights).filter((part) => part.minor > 0).map((part) => ({ fromId, toId: part.id, minor: part.minor })))
}

/** The net each person is left with once every edge is paid. Empty when the edges settle everything. */
function leftover(nets: Map<string, number>, edges: Edge[]): [string, number][] {
  const left = new Map(nets)
  for (const edge of edges) {
    left.set(edge.fromId, (left.get(edge.fromId) ?? 0) + edge.minor)
    left.set(edge.toId, (left.get(edge.toId) ?? 0) - edge.minor)
  }
  return [...left].filter(([, net]) => net !== 0)
}

/** A small seeded generator, so a failure can be replayed. */
function seeded(seed: number) {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}

/** `count` positive amounts that add up to `total`. */
function splitTotal(total: number, count: number, next: (below: number) => number): number[] {
  const weights = Array.from({ length: count }, (_, i) => ({ id: `w${i}`, weight: 1 + next(100) }))
  return allocateByWeights(total - count, weights).map((row) => row.minor + 1)
}

describe('direct debts with several payers', () => {
  it('pays each creditor exactly what they are owed', () => {
    const nets = new Map([['a', 4], ['b', 5], ['c', -3], ['d', -3], ['e', -3]])
    const edges = pairwiseFromNets(nets)
    expect(leftover(nets, edges)).toEqual([])
  })

  it('clears every balance once the suggested payments are recorded', () => {
    // $75 paid $40 by A and $35 by B, split four ways.
    const dinner: LedgerExpense = {
      id: 'dinner',
      kind: 'expense',
      payers: [{ participantId: 'a', minor: 4000 }, { participantId: 'b', minor: 3500 }],
      shares: ['a', 'b', 'c', 'd'].map((participantId) => ({ participantId, minor: 1875 })),
    }
    const paid = suggestedPayments([dinner], [], false).map((edge, i) => ({ id: `s${i}`, ...edge }))
    expect(paid.length).toBeGreaterThan(0)
    expect([...participantNets([dinner], paid)]).toEqual([])
    expect(directEdges([dinner], paid)).toEqual([])
  })

  it('conserves every net over random expenses and keeps each edge close to its proportion', () => {
    const next = seeded(20270102)
    let repaired = 0
    let unchanged = 0
    const failures: string[] = []
    for (let run = 0; run < 1000; run++) {
      const creditorCount = 1 + next(5)
      const debtorCount = 1 + next(8)
      const scale = [12, 200, 50_000, 10_000_000][run % 4]!
      const total = Math.max(creditorCount, debtorCount) + next(scale)
      const credit = splitTotal(total, creditorCount, next).map((net, i): [string, number] => [`c${next(1000)}-${i}`, net])
      const debt = splitTotal(total, debtorCount, next).map((net, i): [string, number] => [`d${next(1000)}-${i}`, -net])
      // Mix creditors and debtors the way an expense lists its people.
      const entries = [...credit, ...debt].map((entry) => ({ entry, at: next(1000) })).sort((x, y) => x.at - y.at).map(({ entry }) => entry)
      const nets = new Map(entries)
      const edges = pairwiseFromNets(nets)
      const fail = (why: string) => failures.push(`${why}: ${JSON.stringify(entries)}`)
      if (leftover(nets, edges).length > 0) fail('a net is left over')
      const cell = new Map(edges.map((edge) => [`${edge.fromId}>${edge.toId}`, edge.minor]))
      if (cell.size !== edges.length) fail('an edge is repeated')
      if (!edges.every((edge) => Number.isInteger(edge.minor) && edge.minor > 0 && nets.get(edge.fromId)! < 0 && nets.get(edge.toId)! > 0)) fail('a bad edge')
      for (const [fromId, owed] of debt) {
        for (const [toId, due] of credit) {
          const minor = cell.get(`${fromId}>${toId}`) ?? 0
          if (Math.abs(minor * total + owed * due) >= total) fail(`${fromId}>${toId} is a cent or more off`)
        }
      }
      const before = independentRounding(nets)
      if (leftover(nets, before).length > 0) repaired++
      else {
        unchanged++
        if (JSON.stringify(edges) !== JSON.stringify(before)) fail('an already balanced split changed')
      }
    }
    expect(failures.slice(0, 3)).toEqual([])
    expect(repaired).toBeGreaterThan(100)
    expect(unchanged).toBeGreaterThan(100)
  })

  it('leaves nets that do not add up to zero as they were', () => {
    const nets = new Map([['a', 4], ['b', 5], ['c', -3], ['d', -3]])
    expect(pairwiseFromNets(nets)).toEqual(independentRounding(nets))
    expect(pairwiseFromNets(new Map())).toEqual([])
  })
})
