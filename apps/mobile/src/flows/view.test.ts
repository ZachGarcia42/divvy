import { describe, expect, it } from 'vitest'
import { defaultPayment, contentTopGap, NEW_GROUP_CURRENCY, SNACK_MS, snackOwner, snackStays, breakdown, dateHeading, groupByDate, historyLines, methodPhrase, netTone, overallUsd, paidPhrase, rowSubtitle, signedMoney, groupIcon, PICKER_EMOJIS, splitGroupName, startScreen, updatedPhrase, yourPosition } from './view'
import { originalText, rowOriginalText } from './fx'

const g = (id: string, net: number, extra: object = {}) => ({ id, name: id, currency: 'USD', yourNetMinor: net, archived: false, ...extra })

describe('groups home', () => {
  it('sums the overall USD net with owed and owe broken out', () => {
    const o = overallUsd([g('a', 9625), g('b', -4250), g('c', 3250), g('d', 0)])
    expect(o).toMatchObject({ net: 8625, owed: 12875, owe: 4250, groupCount: 4, leftOut: 0 })
    expect(signedMoney(o.net)).toBe('+$86.25')
    expect(signedMoney(-5)).toBe('-$0.05')
    expect(signedMoney(0)).toBe('$0.00')
  })
  it('is USD only: other currencies are left out and flagged, archived groups do not count', () => {
    const o = overallUsd([g('a', 1000), g('b', 99999, { currency: 'EUR' }), g('c', -500, { archived: true })])
    expect(o).toMatchObject({ net: 1000, owed: 1000, owe: 0, groupCount: 2, usdCount: 1, leftOut: 1 })
  })
  it('labels each group row', () => {
    expect([netTone(1), netTone(-1), netTone(0)]).toEqual(['owed', 'owe', 'settled'])
  })
  it('keeps the icon as a leading emoji in the name', () => {
    expect(splitGroupName('🏔️ Tahoe cabin weekend')).toEqual({ emoji: '🏔️', title: 'Tahoe cabin weekend' })
    expect(splitGroupName('Mission St apartment')).toEqual({ emoji: '👥', title: 'Mission St apartment' })
    expect(splitGroupName('👨‍👩‍👧 Family')).toEqual({ emoji: '👨‍👩‍👧', title: 'Family' })
    expect(splitGroupName('2025 trip')).toEqual({ emoji: '👥', title: '2025 trip' })
  })
  it('says when a group was last touched', () => {
    expect(updatedPhrase('2026-10-27', '2026-10-27')).toBe('updated today')
    expect(updatedPhrase('2026-10-26', '2026-10-27')).toBe('yesterday')
    expect(updatedPhrase('2026-10-22', '2026-10-27')).toBe('Oct 22')
    expect(updatedPhrase(null, '2026-10-27')).toBe('no expenses yet')
  })
})

describe('group screen rows', () => {
  const payers = (id: string, name: string, minor: number) => [{ participantId: id, name, minor }]
  const groceries = { id: 'e1', date: '2026-10-27', description: 'Groceries', settlementMinor: 12000, splitMethod: 'shares', payers: payers('you', 'You', 12000), shares: [{ participantId: 'you', minor: 4000 }, { participantId: 'maya', minor: 2000 }, { participantId: 'leo', minor: 2000 }, { participantId: 'priya', minor: 4000 }] }
  const gas = { id: 'e2', date: '2026-10-27', description: 'Gas, drive up', settlementMinor: 6400, splitMethod: 'equal', payers: payers('maya', 'Maya', 6400), shares: [{ participantId: 'you', minor: 1600 }, { participantId: 'maya', minor: 1600 }, { participantId: 'leo', minor: 1600 }, { participantId: 'priya', minor: 1600 }] }
  it('shows what you lent or borrowed', () => {
    expect(yourPosition(groceries, 'you')).toEqual({ kind: 'lent', minor: 8000 })
    expect(yourPosition(gas, 'you')).toEqual({ kind: 'borrowed', minor: 1600 })
    expect(yourPosition(gas, 'zed')).toEqual({ kind: 'none', minor: 0 })
    expect(paidPhrase(groceries, 'you', 'USD')).toBe('You paid $120.00')
    expect(paidPhrase(gas, 'you', 'USD')).toBe('Maya paid $64.00')
    expect(methodPhrase('shares')).toBe('shares')
    expect(methodPhrase('equal')).toBe('split equally')
    expect(methodPhrase(undefined)).toBe('custom split')
  })
  it('keeps the original amount out of the grey line: it sits under the amount instead', () => {
    const eur = { ...groceries, id: 'e3', settlementMinor: 10765, originalMinor: 4200, originalCurrency: 'EUR', payers: payers('you', 'You', 10765) }
    expect(rowSubtitle(eur, 'you', 'USD')).toBe('You paid $107.65 · shares')
    expect(originalText(eur, 'USD')).toBe('€42.00')
    expect(rowOriginalText(eur, 'USD')).toBe('of €42.00')
    expect(rowOriginalText({ ...eur, originalCurrency: 'JPY', originalMinor: 15000 }, 'USD')).toBe('of ¥15,000')
    expect(rowOriginalText(groceries, 'USD')).toBeNull()
    expect(rowSubtitle(groceries, 'you', 'USD')).toBe('You paid $120.00 · shares')
    expect(originalText({ ...groceries, originalMinor: 12000, originalCurrency: 'USD' }, 'USD')).toBeNull()
    expect(originalText(groceries, 'USD')).toBeNull()
  })
  it('groups by date, newest first', () => {
    const older = { ...gas, id: 'e0', date: '2026-10-24' }
    const out = groupByDate([older, gas, groceries], '2026-10-27')
    expect(out.map((d) => d.heading)).toEqual(['TODAY · OCT 27', 'SAT · OCT 24'])
    expect(out[0]!.items.map((e) => e.id)).toEqual(['e2', 'e1'])
    expect(dateHeading('2026-10-26', '2026-10-27')).toBe('YESTERDAY · OCT 26')
  })
  it('sorts same-day expenses by created time, then id', () => {
    const at = (id: string, createdAt: string | null) => ({ ...gas, id, createdAt })
    const out = groupByDate([at('a', '2026-10-27T09:00:00.000Z'), at('z', '2026-10-27T08:00:00.000Z'), at('m', '2026-10-27T09:00:00.000Z'), at('b', '2026-10-27T10:30:00.000Z')], '2026-10-27')
    // newest created first; equal times fall back to the larger id first
    expect(out[0]!.items.map((e) => e.id)).toEqual(['b', 'm', 'a', 'z'])
    // an older day never jumps ahead because it was created later
    const later = { ...gas, id: 'old', date: '2026-10-20', createdAt: '2026-10-27T23:00:00.000Z' }
    expect(groupByDate([later, at('a', '2026-10-27T09:00:00.000Z')], '2026-10-27').map((d) => d.items[0]!.id)).toEqual(['a', 'old'])
  })

  it('groups an expense whose date is missing instead of crashing', () => {
    const undated = { id: 'u', date: null, description: 'Today', settlementMinor: 100, payers: [] } as never
    expect(() => groupByDate([undated], '2026-10-27')).not.toThrow()
  })
  it('builds the detail breakdown', () => {
    const rows = breakdown(groceries, (id) => id, 'shares', { parts: [{ participantId: 'you', weight: 2 }, { participantId: 'maya', weight: 1 }, { participantId: 'leo', weight: 1 }, { participantId: 'priya', weight: 2 }] })
    expect(rows[0]).toEqual({ id: 'you', name: 'you', paid: 12000, share: 4000, net: 8000, note: '2 shares of 6' })
    expect(rows[1]).toMatchObject({ net: -2000, note: '1 share of 6' })
    expect(rows.reduce((a, r) => a + r.net, 0)).toBe(0)
    const pct = breakdown(gas, (id) => id, 'percent', { parts: [{ participantId: 'maya', bps: 2550 }] })
    expect(pct.find((r) => r.id === 'maya')!.note).toBe('25.5%')
  })
  it('lists members with $0 or 0 shares as owing nothing (exact, shares, percent)', () => {
    const members = ['you', 'maya', 'leo', 'priya']
    const only = { ...groceries, payers: payers('you', 'You', 12000), shares: [{ participantId: 'you', minor: 8000 }, { participantId: 'maya', minor: 4000 }] }
    for (const method of ['exact', 'shares', 'percent']) {
      const rows = breakdown(only, (id) => id, method, null, members)
      expect(rows.map((r) => r.id)).toEqual(members)
      expect(rows.find((r) => r.id === 'priya')).toMatchObject({ paid: 0, share: 0, net: 0 })
    }
    expect(breakdown(only, (id) => id, 'equal', null, members).map((r) => r.id)).toEqual(['you', 'maya'])
    expect(breakdown(only, (id) => id, 'exact', null).map((r) => r.id)).toEqual(['you', 'maya'])
  })
})

describe('history lines', () => {
  const name = (id: string) => ({ you: 'You', maya: 'Maya' } as Record<string, string>)[id] ?? id
  it('says who changed what', () => {
    const lines = historyLines([
      { id: '1', kind: 'created', actorId: 'you', actorName: 'Zach', changes: null, at: 'a' },
      { id: '2', kind: 'edited', actorId: 'maya', actorName: 'Maya', changes: [{ field: 'method', from: 'equal', to: 'shares' }, { field: 'split', from: {}, to: {} }], at: 'b' },
      { id: '3', kind: 'edited', actorId: 'you', actorName: 'Zach', changes: [{ field: 'amount', from: 1, to: 2500 }, { field: 'description', from: '', to: 'Gas' }], at: 'c' },
      { id: '4', kind: 'edited', actorId: 'you', actorName: 'Zach', changes: null, at: 'd' },
      { id: '5', kind: 'deleted', actorId: null, actorName: null, changes: null, at: 'e' },
    ], 'you', 'USD', name, (iso) => `@${iso}`)
    expect(lines.map((l) => l.text)).toEqual([
      'Someone deleted this',
      'You edited this',
      'You changed the amount to $25.00 and the description to “Gas”',
      'Maya changed the split to shares',
      'You added this',
    ])
    expect(lines[0]!.time).toBe('@e')
    expect(lines[4]!.time).toBe('@a')
  })
  it('describes receipt photo changes in plain words', () => {
    const row = (id: string, to: string) => ({ id, kind: 'edited', actorId: 'maya', actorName: 'Maya', changes: [{ field: 'photo', from: null, to }], at: id })
    const lines = historyLines([row('1', 'added'), row('2', 'replaced'), row('3', 'removed')], 'you', 'USD', name, (iso) => iso)
    expect(lines.map((l) => l.text)).toEqual(['Maya removed the receipt photo', 'Maya replaced the receipt photo', 'Maya added a receipt photo'])
  })
  it('lists newest first without touching the order it was given', () => {
    const rows = [
      { id: '1', kind: 'created', actorId: 'you', actorName: 'Zach', changes: null, at: '2026-10-01T10:00:00Z' },
      { id: '2', kind: 'edited', actorId: 'you', actorName: 'Zach', changes: null, at: '2026-10-02T10:00:00Z' },
    ]
    expect(historyLines(rows, 'you', 'USD', name, (iso) => iso).map((l) => l.id)).toEqual(['2', '1'])
    expect(rows.map((r) => r.id)).toEqual(['1', '2'])
    expect(historyLines([], 'you', 'USD', name, (iso) => iso)).toEqual([])
  })
})

describe('new groups', () => {
  it('are always created in USD', () => {
    expect(NEW_GROUP_CURRENCY).toBe('USD')
  })
})

describe('opening the app', () => {
  it('reopens the last group, else shows Groups', () => {
    const groups = [{ id: 'a' }, { id: 'b', archived: true }]
    expect(startScreen(groups, 'a')).toEqual({ screen: 'group', groupId: 'a' })
    expect(startScreen(groups, 'b')).toEqual({ screen: 'groups', groupId: null })
    expect(startScreen(groups, 'gone')).toEqual({ screen: 'groups', groupId: null })
    expect(startScreen(groups, null)).toEqual({ screen: 'groups', groupId: null })
    expect(startScreen([], 'a').screen).toBe('groups')
  })

  it('groupIcon prefers the stored emoji and falls back to a leading emoji, then the default', () => {
    expect(groupIcon({ name: 'Trip', emoji: '🏔️' })).toEqual({ emoji: '🏔️', title: 'Trip' })
    expect(groupIcon({ name: '🏠 Home', emoji: '🐶' })).toEqual({ emoji: '🐶', title: 'Home' })
    expect(groupIcon({ name: '🏠 Home', emoji: null })).toEqual({ emoji: '🏠', title: 'Home' })
    expect(groupIcon({ name: 'Plain' })).toEqual({ emoji: '👥', title: 'Plain' })
  })
})

describe('undo snackbar lifetime', () => {
  it('lasts six seconds and belongs to the screen it was raised on', () => {
    expect(SNACK_MS).toBe(6000)
    const owner = snackOwner('group', 'g1')
    expect(snackStays(owner, 'group', 'g1')).toBe(true)
    expect(snackStays(owner, 'settle', 'g1')).toBe(false)
    expect(snackStays(owner, 'group', 'g2')).toBe(false)
    expect(snackStays(undefined, 'group', 'g1')).toBe(false)
  })
})

describe('contentTopGap', () => {
  it('phones keep only a small gap below the (single) safe-area inset; web has no inset and keeps 18', () => {
    expect(contentTopGap('android')).toBeLessThanOrEqual(4)
    expect(contentTopGap('ios')).toBeLessThanOrEqual(4)
    expect(contentTopGap('web')).toBe(18)
  })
})

describe('Settle up default transfer', () => {
  const sam = { fromId: 's', toId: 'j', minor: 9000 }
  const youPay = { fromId: 'me', toId: 'j', minor: 1000 }
  const youGet = { fromId: 's', toId: 'me', minor: 500 }
  it('opens on what you owe even when another transfer is larger', () => {
    expect(defaultPayment([sam, youGet, youPay], 'me')).toBe(youPay)
  })
  it('then on what you are owed', () => {
    expect(defaultPayment([sam, youGet], 'me')).toBe(youGet)
  })
  it('falls back to the largest when you are in none, or your id is unknown', () => {
    expect(defaultPayment([sam], 'me')).toBe(sam)
    expect(defaultPayment([sam, youPay], null)).toBe(sam)
    expect(defaultPayment([], 'me')).toBeNull()
  })
})
