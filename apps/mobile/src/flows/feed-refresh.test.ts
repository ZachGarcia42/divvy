import { describe, expect, it } from 'vitest'
import { buildSections, emptyFeed, feedArrived, feedFailed, feedRefreshed, feedRequested, feedRow, feedTarget, SECTION_ROWS, type FeedEntry, type FeedState } from './feed'

const group = { id: 'g1', name: 'Tahoe', emoji: null, currency: 'USD' }
const entry = (n: number, over: Partial<FeedEntry> = {}): FeedEntry => ({
  id: `f${n}`,
  kind: 'expense.created',
  at: new Date(Date.UTC(2026, 10, 1) + n * 60_000).toISOString(),
  actor: { id: 'me', name: 'Zach' },
  group,
  target: { type: 'expense', id: `e${n}`, label: 'Dinner', live: true },
  expenseDate: null,
  amountMinor: 4000,
  previousAmountMinor: null,
  currency: 'USD',
  originalMinor: null,
  originalCurrency: null,
  from: null,
  to: null,
  changes: null,
  direction: null,
  undo: false,
  ...over,
})
const about = (n: number, target: string | null, live: boolean, over: Partial<FeedEntry> = {}, type: 'expense' | 'settlement' = 'expense') =>
  entry(n, { target: { type, id: target, label: `Row ${n}`, live }, ...over })
/** Newest first, `count` entries from `top` down. */
const range = (top: number, count: number) => Array.from({ length: count }, (_, i) => entry(top - i))
const ids = (items: FeedEntry[]) => items.map((item) => item.id)
const loaded = (items: FeedEntry[], nextCursor: string | null = null) => feedArrived(emptyFeed, { items, nextCursor }, false)

describe('refreshing a feed with older pages loaded', () => {
  const deep = (old: FeedEntry) => feedArrived(loaded(range(100, 30), 'c1'), { items: [old, entry(69)], nextCursor: 'c2' }, true)
  const refresh = (state: FeedState, fresh: FeedEntry) => feedRefreshed(feedRequested(state, false), { items: [fresh, ...range(100, 29)], nextCursor: 'c9' })
  const find = (state: FeedState, id: string) => state.items.find((item) => item.id === id)!

  it('an older row for an expense deleted since opens the deleted view', () => {
    const old = about(70, 'e70', true)
    const back = refresh(deep(old), about(101, 'e70', false, { kind: 'expense.deleted' }))
    expect(feedTarget(find(back, 'f70'))).toEqual({ kind: 'deleted', groupId: 'g1', expenseId: 'e70' })
    expect(find(back, 'f70').target.label).toBe('Row 70')
    expect(old.target.live).toBe(true)
    expect(back.nextCursor).toBe('c2')
  })

  it('an older row for an expense restored since opens the expense', () => {
    const back = refresh(deep(about(70, 'e70', false, { kind: 'expense.deleted' })), about(101, 'e70', true, { kind: 'expense.restored' }))
    expect(feedTarget(find(back, 'f70'))).toEqual({ kind: 'expense', groupId: 'g1', expenseId: 'e70' })
  })

  it('an older payment undone since is struck through', () => {
    const back = refresh(deep(about(70, 's1', true, { kind: 'settlement.created' }, 'settlement')), about(101, 's1', false, { kind: 'settlement.deleted' }, 'settlement'))
    expect(feedRow(find(back, 'f70'), 'me', { showGroup: false }).struckAmount).toBe(true)
  })

  it('leaves other rows as they were', () => {
    const state = deep(about(70, 'x', true))
    expect(find(refresh(state, about(101, 'x', false, { kind: 'settlement.deleted' }, 'settlement')), 'f70')).toBe(find(state, 'f70'))
    expect(find(refresh(state, about(101, 'x', true, { kind: 'expense.updated' })), 'f70')).toBe(find(state, 'f70'))
    const anonymous = deep(about(70, null, true))
    expect(find(refresh(anonymous, about(101, null, false)), 'f70').target.live).toBe(true)
  })
})

describe('an open section whose summary is newer than its loaded page', () => {
  const all = range(10, 6)
  const build = (top: FeedEntry[], total: number, page: FeedState) => buildSections([{ group, total, items: top.slice(0, SECTION_ROWS) }], { g1: page }, { g1: true })[0]!

  it('shows the newer entries on top', () => {
    for (const page of [loaded(all), feedRequested(loaded(all), false), feedFailed(loaded(all), 'x')]) {
      expect(ids(build(range(12, 4), 8, page).shown)).toEqual(ids(range(12, 8)))
    }
    expect(build(range(12, 4), 8, loaded(all)).hidden).toBe(0)
    const partial = build(range(102, 4), 102, loaded(range(100, 30), 'c1'))
    expect(ids(partial.shown)).toEqual(ids(range(102, 32)))
    expect(partial.hidden).toBe(70)
  })

  it('carries a newer deletion down to the older row', () => {
    const section = build([about(11, 'e5', false, { kind: 'expense.deleted' }), ...all], 7, loaded(all))
    expect(feedTarget(section.shown[section.shown.length - 1]!).kind).toBe('deleted')
  })

  it('shows the newer entries even when they do not reach back to the page', () => {
    expect(ids(build(range(20, 4), 16, loaded(all)).shown)).toEqual(ids([...range(20, 4), ...all]))
  })

  it('keeps the page when it is the newer of the two', () => {
    const page = loaded(range(20, 16))
    expect(build(range(18, 4), 14, page).shown).toBe(page.items)
    expect(build(range(10, 4), 6, page).shown).toBe(page.items)
    const same = loaded(all)
    expect(build(all, 6, same).shown).toBe(same.items)
  })

  it('offers Try again after a failed refresh, even with everything loaded', () => {
    expect(build(all, 6, feedFailed(loaded(all), 'x'))).toMatchObject({ failed: true, hidden: 1 })
    expect(build(range(11, 4), 7, feedFailed(loaded(all), 'x'))).toMatchObject({ failed: true, hidden: 1 })
    expect(build(all, 6, loaded(all)).hidden).toBe(0)
  })
})
