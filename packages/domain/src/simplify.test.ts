import { describe, expect, it } from 'vitest'
import { SIMPLIFY_COPY, SIMPLIFY_EXAMPLE, participantNets, savingsText, simplifyNets, simplifySavings, suggestedPayments } from './index.ts'

const ana = 'ana'
const ben = 'ben'
const cleo = 'cleo'

/** Ana owes Ben $20, Ben owes Cleo $20. */
const chain = {
  expenses: [
    { id: '1', kind: 'expense' as const, payers: [{ participantId: ben, minor: 4000 }], shares: [{ participantId: ana, minor: 2000 }, { participantId: ben, minor: 2000 }] },
    { id: '2', kind: 'expense' as const, payers: [{ participantId: cleo, minor: 4000 }], shares: [{ participantId: ben, minor: 2000 }, { participantId: cleo, minor: 2000 }] },
  ],
  settlements: [],
}

describe('simplified debts explainer', () => {
  it('says in plain language why a payment can go to someone who did not pay', () => {
    expect(SIMPLIFY_COPY.title).toMatch(/paying someone else/i)
    expect(SIMPLIFY_COPY.lead).toMatch(/didn’t cover your expense/)
    expect(SIMPLIFY_COPY.promise).toMatch(/balance stays exactly the same/)
    expect(SIMPLIFY_EXAMPLE.before).toHaveLength(2)
    expect(SIMPLIFY_EXAMPLE.after).toEqual([{ from: 'Ana', to: 'Cleo' }])
  })

  it('counts the payments simplifying saves, and stays quiet when it saves none', () => {
    const payments = suggestedPayments(chain.expenses, chain.settlements, true)
    const nets = [...participantNets(chain.expenses, chain.settlements)].map(([participantId, netMinor]) => ({ participantId, netMinor }))
    expect(payments).toEqual([{ fromId: ana, toId: cleo, minor: 2000 }])
    expect(simplifyNets(participantNets(chain.expenses, chain.settlements))).toEqual(payments)
    const savings = simplifySavings({ ...chain, payments, nets })
    expect(savings).toEqual({ before: 2, after: 1 })
    expect(savingsText(savings!)).toBe('In this group: 1 payment instead of 2.')
    const direct = suggestedPayments(chain.expenses, chain.settlements, false)
    expect(simplifySavings({ ...chain, payments: direct, nets })).toBeNull()
  })

  it('does not guess when the rows on hand do not match the balances', () => {
    const payments = suggestedPayments(chain.expenses, chain.settlements, true)
    expect(simplifySavings({ ...chain, payments, nets: [{ participantId: ana, netMinor: -1 }] })).toBeNull()
    expect(simplifySavings({ expenses: [], settlements: [], payments: [], nets: [] })).toBeNull()
  })
})
