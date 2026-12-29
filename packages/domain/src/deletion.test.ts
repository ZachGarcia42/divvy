import { describe, expect, it } from 'vitest'
import { deletionBalanceWarning, deletionSoloNotice, deletedMemberLabels } from './deletion.ts'

describe('account deletion copy', () => {
  it('warns about open balances without blocking, using the real amounts and group names', () => {
    expect(deletionBalanceWarning([])).toBeNull()
    expect(deletionBalanceWarning([{ groupName: 'Ski trip', currency: 'USD', netMinor: 0 }])).toBeNull()
    expect(deletionBalanceWarning([
      { groupName: 'Ski trip', currency: 'USD', netMinor: -2450 },
      { groupName: 'Rent', currency: 'USD', netMinor: 1200 },
    ])).toBe("You owe $24.50 in Ski trip. You're owed $12.00 in Rent. Once you delete, you won't be able to collect this in Divvy. You can still delete. Your friends can record settle-ups with ‘Deleted user’ later.")
    expect(deletionBalanceWarning([
      { groupName: 'Ski trip', currency: 'USD', netMinor: -2450 },
    ])).toBe("You owe $24.50 in Ski trip. You can still delete. Your friends can record settle-ups with ‘Deleted user’ later.")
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

  it('orders by numeric deletion time across weekdays, months, and years', () => {
    const pairs: [string, string, string, string][] = [
      ['wed', '2026-10-28T15:00:00Z', 'thu', '2026-10-29T15:00:00Z'],
      ['nov', '2026-11-25T15:00:00Z', 'dec', '2026-12-01T15:00:00Z'],
      ['y2026', '2026-12-31T15:00:00Z', 'y2027', '2027-01-01T15:00:00Z'],
    ]
    for (const [earlyId, earlyIso, lateId, lateIso] of pairs) {
      const early = String(new Date(earlyIso))
      const late = String(new Date(lateIso))
      expect(early.localeCompare(late), `${early} vs ${late}`).toBeGreaterThan(0)
      const labels = deletedMemberLabels([
        { id: lateId, deletedAt: late },
        { id: earlyId, deletedAt: new Date(earlyIso) },
      ])
      expect(labels.get(earlyId)).toBe('Deleted user 1')
      expect(labels.get(lateId)).toBe('Deleted user 2')
    }
  })
})
