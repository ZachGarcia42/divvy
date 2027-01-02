import { describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { createMemorySql, type Sql } from './db.ts'
import { sessionFor } from './testkit.ts'

async function counted() {
  const inner = await createMemorySql()
  const log: string[] = []
  const wrap = (sql: Sql): Sql => ({
    query: (text, params) => { log.push(text); return sql.query(text, params) },
    exec: (text) => sql.exec(text),
    tx: (fn) => sql.tx((tx) => fn(wrap(tx))),
  })
  let now = new Date('2026-10-27T15:00:00Z')
  const { app, repo } = createApp(wrap(inner), { now: () => now, dev: true, rateFor: async () => '1', rateLimit: false })
  const user = async (email: string) => {
    const headers = { authorization: `Bearer ${await sessionFor(app, email)}`, 'content-type': 'application/json' }
    return async (method: string, path: string, body?: unknown) =>
      (await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })).json() as Promise<any>
  }
  const count = (pattern: RegExp) => log.filter((q) => pattern.test(q)).length
  return { sql: inner, repo, log, count, user, setNow: (iso: string) => { now = new Date(iso) } }
}

describe('batched writes and reads', () => {
  it('writes lines, items and notifications in one statement each', async () => {
    const t = await counted()
    const alex = await t.user('alex@example.com')
    const made = await alex('POST', '/api/groups', { name: 'Trip', timezone: 'UTC' })
    const g = `/api/groups/${made.group.id}`
    const link = (await alex('POST', `${g}/invite-link`)).token
    const others = [await t.user('bo@example.com'), await t.user('cy@example.com')]
    const ids: string[] = [made.yourParticipantId]
    for (const other of others) ids.push((await other('POST', `/api/invites/${link}/accept`)).yourParticipantId)

    t.log.length = 0
    const expense = await alex('POST', `${g}/expenses`, {
      description: 'Dinner', originalMinor: 900, payers: [{ participantId: ids[0], minor: 900 }],
      items: [{ label: 'A', minor: 600, participantIds: ids }, { label: 'B', minor: 300, participantIds: ids.slice(1) }],
    })
    expect(t.count(/insert into expense_lines/)).toBe(1)
    expect(t.count(/insert into expense_items/)).toBe(1)
    expect(t.count(/insert into expense_item_people/)).toBe(1)
    expect(t.count(/insert into notifications/)).toBe(1)
    expect(await t.sql.query(`select id from notifications`)).toHaveLength(2)
    expect(await t.sql.query(`select * from expense_item_people`)).toHaveLength(5)
    const saved = (await alex('GET', `${g}/expenses/${expense.id}`)).expense
    expect(Object.fromEntries(saved.shares.map((s: any) => [s.participantId, s.minor]))).toEqual({ [ids[0]!]: 200, [ids[1]!]: 350, [ids[2]!]: 350 })

    // Notifications: members are read once per group, and deleted names are still scrubbed.
    for (let i = 0; i < 3; i++) await others[0]!('POST', `${g}/settlements`, { fromId: ids[1], toId: ids[0], minor: 10 })
    await others[0]!('POST', '/api/me/delete', {})
    t.log.length = 0
    const notes = await alex('GET', '/api/notifications')
    expect(notes).toHaveLength(3)
    expect(notes[0].body).toBe('Deleted user paid Alex $0.10')
    expect(t.count(/from memberships m join participants p/)).toBe(1)

    // The tick only visits groups with an active recurrence.
    await alex('POST', '/api/groups', { name: 'Quiet', timezone: 'UTC' })
    await alex('POST', `${g}/recurrences`, {
      description: 'Rent', frequency: 'weekly', startDate: '2026-10-28', settlementMinor: 100,
      payers: [{ participantId: ids[0], minor: 100 }], shares: [{ participantId: ids[0], minor: 50 }, { participantId: ids[2], minor: 50 }],
    })
    t.setNow('2026-10-28T15:00:00Z')
    t.log.length = 0
    await t.repo.tickRecurrences()
    expect(t.count(/from recurrences where group_id/)).toBe(1)
    expect((await alex('GET', g)).expenses.map((e: any) => e.description)).toContain('Rent')
  })
})
