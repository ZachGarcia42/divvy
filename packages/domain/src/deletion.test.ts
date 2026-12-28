import { describe, expect, it } from 'vitest'
import { deletionBalanceWarning, deletionSoloNotice, deletedMemberLabels } from './deletion.ts'

describe('account deletion copy', () => {
  it('warns about open balances without blocking, using the real amounts and group names', () => {
    expect(deletionBalanceWarning([])).toBeNull()
    expect(deletionBalanceWarning([{ groupName: 'Ski trip', currency: 'USD', netMinor: 0 }])).toBeNull()
    expect(deletionBalanceWarning([
      { groupName: 'Ski trip', currency: 'USD', netMinor: -2450 },
      { groupName: 'Rent', currency: 'USD', netMinor: 1200 },
    ])).toBe("You owe $24.50 in Ski trip. You're owed $12.00 in Rent. You can still delete. Your friends can record settle-ups with 'Deleted user' later.")
  })

  it('uses singular and plural for solo groups', () => {
    expect(deletionSoloNotice(0)).toBeNull()
    expect(deletionSoloNotice(1)).toBe('Your 1 group with no other members will be deleted too.')
    expect(deletionSoloNotice(3)).toBe('Your 3 groups with no other members will be deleted too.')
  })

  it('labels one deleted member plainly and several by deletion order', () => {
    expect([...deletedMemberLabels([{ id: 'a', deletedAt: '2026-01-01T00:00:00Z' }, { id: 'b', deletedAt: null }]).entries()])
      .toEqual([['a', 'Deleted user']])
    const labels = deletedMemberLabels([
      { id: 'later', deletedAt: '2026-02-02T00:00:00Z' },
      { id: 'early', deletedAt: '2026-01-01T00:00:00Z' },
      { id: 'tie-b', deletedAt: '2026-03-03T00:00:00Z' },
      { id: 'tie-a', deletedAt: '2026-03-03T00:00:00Z' },
    ])
    expect(labels.get('early')).toBe('Deleted user 1')
    expect(labels.get('later')).toBe('Deleted user 2')
    expect(labels.get('tie-a')).toBe('Deleted user 3')
    expect(labels.get('tie-b')).toBe('Deleted user 4')
  })

  it('orders by actual deletion time even when Date strings start with weekday names', () => {
    // Date.prototype.toString() is weekday-first: "Thu..." < "Wed...", which is the reverse of clock order.
    const wednesday = String(new Date('2026-10-28T15:00:00Z'))
    const thursday = String(new Date('2026-10-29T15:00:00Z'))
    expect(wednesday.localeCompare(thursday)).toBeGreaterThan(0)
    const labels = deletedMemberLabels([
      { id: 'wed', deletedAt: wednesday },
      { id: 'thu', deletedAt: thursday },
    ])
    expect(labels.get('wed')).toBe('Deleted user 1')
    expect(labels.get('thu')).toBe('Deleted user 2')
  })
})
