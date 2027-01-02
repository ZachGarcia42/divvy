import { describe, expect, it } from 'vitest'
import { expenseNets } from '@divvy/domain'
import type { Expense } from '../types'
import { breakdown, paidPhrase, rowSubtitle, yourPosition } from './view'

const refund: Expense = {
  id: 'r1', date: '2026-10-27', description: 'Deposit back', kind: 'reimbursement', settlementMinor: 4000, splitMethod: 'equal',
  payers: [{ participantId: 'you', name: 'Zach', minor: 4000 }],
  shares: [{ participantId: 'you', minor: 2000 }, { participantId: 'maya', minor: 2000 }],
}

describe('refunds', () => {
  it('the one who received it owes the others their share', () => {
    expect(yourPosition(refund, 'you')).toEqual({ kind: 'borrowed', minor: 2000 })
    expect(yourPosition(refund, 'maya')).toEqual({ kind: 'lent', minor: 2000 })
    expect(yourPosition(refund, 'leo')).toEqual({ kind: 'none', minor: 0 })
  })

  it('breakdown nets match the ledger', () => {
    const nets = expenseNets({ id: refund.id, kind: 'reimbursement', payers: refund.payers, shares: refund.shares! })
    const rows = breakdown(refund, (id) => id, 'exact', null, ['you', 'maya', 'leo'])
    expect(rows.map((row) => row.net)).toEqual([-2000, 2000, 0])
    for (const row of rows) expect(row.net).toBe(nets.get(row.id) ?? 0)
    expect(rows[0]).toMatchObject({ paid: 4000, share: 2000 })
  })

  it('says a refund was received', () => {
    expect(paidPhrase(refund, 'you', 'USD')).toBe('You received a $40.00 refund')
    expect(paidPhrase(refund, 'maya', 'EUR')).toBe('Zach received a €40.00 refund')
    expect(rowSubtitle(refund, 'you', 'USD')).toBe('You received a $40.00 refund · split equally')
    const shared = { ...refund, payers: [{ participantId: 'you', name: 'Zach', minor: 3000 }, { participantId: 'maya', name: 'Maya', minor: 1000 }] }
    expect(paidPhrase(shared, 'you', 'USD')).toBe('You, Maya received a $40.00 refund')
  })

  it('leaves ordinary expenses alone', () => {
    for (const kind of ['expense', undefined]) {
      const expense = { ...refund, kind }
      expect(yourPosition(expense, 'you')).toEqual({ kind: 'lent', minor: 2000 })
      expect(breakdown(expense, (id) => id, 'equal', null)[0]!.net).toBe(2000)
      expect(paidPhrase(expense, 'you', 'USD')).toBe('You paid $40.00')
    }
  })
})
