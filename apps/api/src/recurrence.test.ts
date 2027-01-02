import { describe, expect, it, vi } from 'vitest'
import { createApp } from './app.ts'
import type { Sql } from './db.ts'
import { groupOf } from './testkit.ts'

const part = (participantId: string, minor: number) => ({ participantId, minor })

async function setup() {
  const ctx = await groupOf(['Maya'])
  const [you, maya] = ctx.ids as [string, string]
  const body = (extra: Record<string, unknown> = {}) => ({
    description: 'Rent',
    frequency: 'monthly',
    startDate: '2026-11-01',
    settlementMinor: 1000,
    payers: [part(you, 1000)],
    shares: [part(you, 500), part(maya, 500)],
    ...extra,
  })
  const create = (extra: Record<string, unknown> = {}) => ctx.call('POST', `/api/groups/${ctx.groupId}/recurrences`, body(extra))
  const dueDay = (sql: Sql = ctx.sql) => createApp(sql, { now: () => new Date('2026-11-01T12:00:00Z'), dev: true, rateFor: async () => '1' }).repo
  return { ...ctx, you, maya, create, dueDay }
}

describe('recurrences', () => {
  it('validates like an expense, stores plain rows, and locks the group currency', async () => {
    const { call, groupId, detail, you, maya, create } = await setup()
    const refused: [Record<string, unknown>, string][] = [
      [{ categoryId: 'nope' }, 'BAD_CATEGORY'],
      [{ categoryId: {} }, 'BAD_CATEGORY'],
      [{ settlementMinor: 10_000_001, payers: [part(you, 10_000_001)], shares: [part(maya, 10_000_001)] }, 'TOO_LARGE'],
      [{ shares: [part(you, 1500), part(maya, -500)] }, 'BAD_SPLIT'],
      [{ shares: [part(maya, 500), part(maya, 500)] }, 'BAD_SPLIT'],
      [{ shares: [part(you, 499.5), part(maya, 500.5)] }, 'BAD_AMOUNT'],
      [{ shares: [part(maya, 900)] }, 'UNBALANCED'],
      [{ shares: 'everyone' }, 'BAD_SPLIT'],
      [{ shares: [null] }, 'BAD_SPLIT'],
      [{ payers: undefined }, 'BAD_SPLIT'],
      [{ payers: [null, null] }, 'BAD_SPLIT'],
      [{ payers: [{ participantId: 7, minor: 1000 }] }, 'BAD_SPLIT'],
    ]
    for (const [extra, code] of refused) {
      const res = await create(extra)
      expect(res.status, JSON.stringify(extra)).toBe(400)
      expect(res.json.error.code, JSON.stringify(extra)).toBe(code)
    }
    expect((await detail()).recurrences).toEqual([])
    expect((await call('PATCH', `/api/groups/${groupId}`, { currency: 'EUR' })).status).toBe(200)

    const saved = await create({
      description: '  Rent ',
      payers: [{ ...part(you, 1000), junk: 'x'.repeat(100) }],
      shares: [{ ...part(maya, 1000), junk: true }, { participantId: you, minor: null }],
    })
    expect(saved.status).toBe(200)
    expect((await detail()).recurrences).toMatchObject([{
      description: 'Rent', categoryId: 'cat_general', nextDate: '2026-11-01',
    }])
    const [stored] = (await detail()).recurrences
    expect(stored.payers).toEqual([part(you, 1000)])
    expect(stored.shares).toEqual([part(maya, 1000), part(you, 0)])

    const locked = await call('PATCH', `/api/groups/${groupId}`, { currency: 'JPY' })
    expect(locked.status).toBe(400)
    expect(locked.json.error.code).toBe('CURRENCY_LOCKED')
    expect((await detail()).group.currency).toBe('EUR')
  })

  it('isolates failing recurrences and posts each occurrence once', async () => {
    const { sql, create, dueDay, you, maya } = await setup()
    const make = async (description: string, extra: Record<string, unknown> = {}) => (await create({ description, ...extra })).json.id as string
    const row = async (id: string) => (await sql.query(`select next_date, paused, pause_reason from recurrences where id = $1`, [id]))[0]
    const posted = async () => (await sql.query<{ description: string; recurrence_id: string }>(`select description, recurrence_id from expenses order by description`))

    // Rows stored before validation existed.
    const badCategory = await make('A bad category')
    await sql.query(`update recurrences set category_id = 'nope' where id = $1`, [badCategory])
    const badShares = await make('B bad shares')
    await sql.query(`update recurrences set shares = $1 where id = $2`, [JSON.stringify([part(you, 1500), part(maya, -500)]), badShares])
    const badJson = await make('C bad json')
    await sql.query(`update recurrences set payers = 'oops' where id = $1`, [badJson])
    const flaky = await make('D flaky')
    const good = await make('E good', { endDate: '2026-11-01' })

    // The database fails while this one occurrence is being written.
    const failing = (inner: Sql): Sql => ({
      ...inner,
      query: (text, params) => text.includes('insert into expenses') && params?.includes('D flaky') ? Promise.reject(new Error('db down')) : inner.query(text, params),
      tx: (fn) => inner.tx((tx) => fn(failing(tx))),
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await dueDay(failing(sql)).tickRecurrences()
      expect(logged).toHaveBeenCalled()
    } finally {
      logged.mockRestore()
      warned.mockRestore()
    }
    for (const id of [badCategory, badShares, badJson]) {
      expect(await row(id)).toEqual({ next_date: '2026-11-01', paused: true, pause_reason: 'invalid_recurrence' })
    }
    // The unexpected failure rolled back its claim, so a later tick can retry.
    expect(await row(flaky)).toEqual({ next_date: '2026-11-01', paused: false, pause_reason: null })
    expect(await posted()).toEqual([{ description: 'E good', recurrence_id: good }])
    expect(await row(good)).toEqual({ next_date: '2026-11-01', paused: true, pause_reason: null })

    const last = await make('F last', { endDate: '2026-11-01' })
    const repo = dueDay()
    await Promise.all([repo.tickRecurrences(), repo.tickRecurrences(), dueDay().tickRecurrences()])
    expect(await posted()).toEqual([
      { description: 'D flaky', recurrence_id: flaky },
      { description: 'E good', recurrence_id: good },
      { description: 'F last', recurrence_id: last },
    ])
    expect(await row(flaky)).toEqual({ next_date: '2026-12-01', paused: false, pause_reason: null })
    expect(await sql.query(`select id from activity where kind = 'expense.created'`)).toHaveLength(3)
    expect(await sql.query(`select id from expense_history where kind = 'created'`)).toHaveLength(3)
  })
})
