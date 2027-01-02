import { describe, expect, it } from 'vitest'
import { groupOf, sessionFor } from './testkit.ts'

type Ctx = Awaited<ReturnType<typeof groupOf>>

async function signIn(ctx: Ctx, email: string) {
  const token = await sessionFor(ctx.app, email)
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' }
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await ctx.app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const id = (await call('GET', '/api/me')).json.participantId as string
  return { call, id }
}

async function join(ctx: Ctx, email: string) {
  const person = await signIn(ctx, email)
  const invite = await ctx.call('POST', `/api/groups/${ctx.groupId}/invite-link`)
  expect((await person.call('POST', `/api/invites/${invite.json.token}/accept`)).status).toBe(200)
  return person
}

const part = (participantId: string, minor: number) => ({ participantId, minor })
const byId = (rows: { participantId: string; minor: number }[]) => Object.fromEntries(rows.map((row) => [row.participantId, row.minor]))

describe('merging participants', () => {
  it('keeps a merged self-settlement deleted and still lets the account be deleted', async () => {
    const ctx = await groupOf(['Sam', 'Sammy'])
    const { sql, call, groupId } = ctx
    const [you, sam, sammy] = ctx.ids as [string, string, string]
    const pay = async (fromId: string, toId: string) => (await call('POST', `/api/groups/${groupId}/settlements`, { fromId, toId, minor: 500 })).json.id as string
    const restore = (group: string, id: string) => call('POST', `/api/groups/${group}/settlements/${id}/restore`)
    const live = async (id: string) => (await sql.query(`select deleted_at from settlements where id = $1`, [id]))[0]!.deleted_at === null

    const between = await pay(sam, sammy)
    const other = await pay(sam, you)
    const elsewhere = (await call('POST', '/api/groups', { name: 'Elsewhere', currency: 'USD', timezone: 'UTC' })).json.group.id as string
    const raw = (id: string, group: string, who: string, minor: number, deleted: string | null) => sql.query(
      `insert into settlements (id, group_id, settlement_date, from_participant_id, to_participant_id, minor, deleted_at) values ($1,$2,'2026-10-01',$3,$3,$4,$5)`,
      [id, group, who, minor, deleted],
    )
    await raw('unrelated', elsewhere, 'someone', 700, null)
    await raw('placeholder', elsewhere, sammy, 0, null)

    expect((await call('POST', '/api/participants/link', { sourceId: sam, targetId: sammy })).status).toBe(200)
    expect(await live(between)).toBe(false)
    expect(await live('unrelated')).toBe(true)
    expect(await live('placeholder')).toBe(true)

    const refused = await restore(groupId, between)
    expect(refused.status).toBe(400)
    expect(refused.json.error.code).toBe('BAD_SETTLEMENT')
    expect(await live(between)).toBe(false)
    expect((await call('GET', `/api/groups/${groupId}`)).status).toBe(200)

    // Ordinary payments, and zero-amount placeholder rows, restore as before.
    await call('DELETE', `/api/groups/${groupId}/settlements/${other}`)
    expect((await restore(groupId, other)).status).toBe(200)
    expect(await live(other)).toBe(true)
    await raw('undone-placeholder', elsewhere, you, 0, '2026-10-02T00:00:00Z')
    expect((await restore(elsewhere, 'undone-placeholder')).status).toBe(200)
    expect(await live('undone-placeholder')).toBe(true)

    // A ledger that no longer adds up (a row revived before this fix) does not block deletion.
    await sql.query(`update settlements set deleted_at = null where id = $1`, [between])
    expect((await call('GET', '/api/me/deletion-preview')).status).toBe(400)
    const userId = (await call('GET', '/api/me')).json.userId as string
    await sql.query(`insert into user_identities (provider, sub, user_id) values ('apple', 'sub-1', $1)`, [userId])
    expect((await call('POST', '/api/me/delete', {})).json.error.code).toBe('APPLE_CONFIRMATION_REQUIRED')
    await sql.query(`delete from user_identities`)
    expect((await call('POST', '/api/me/delete', {})).status).toBe(200)
  })

  it('moves every stored reference to the surviving person', async () => {
    const { sql, call, groupId, ids, detail } = await groupOf(['Sam', 'Sammy'])
    const [you, sam, sammy] = ids as [string, string, string]
    const add = async (total: number, extra: Record<string, unknown>) => {
      const res = await call('POST', `/api/groups/${groupId}/expenses`, { description: 'Dinner', date: '2026-10-20', originalMinor: total, payers: [part(you, total)], ...extra })
      expect(res.status, JSON.stringify(res.json)).toBe(200)
      return res.json.id as string
    }
    const weights = (...rows: [string, number][]) => ({ type: 'shares', parts: rows.map(([participantId, weight]) => ({ participantId, weight })) })
    const percents = (...rows: [string, number, number?][]) => ({ type: 'percent', parts: rows.map(([participantId, bps, minor]) => ({ participantId, bps, ...(minor === undefined ? {} : { minor }) })) })

    const alone = await add(900, { split: { type: 'equal', participantIds: [you, sam] } })
    const aloneAdjust = await add(900, { split: { type: 'adjust', parts: [part(you, 0), part(sam, 100)] } })
    const exact = await add(900, { payers: [part(sam, 400), part(sammy, 500)], split: { type: 'exact', amounts: [part(you, 400), part(sam, 200), part(sammy, 300)] } })
    const shares = await add(1000, { split: weights([you, 2], [sam, 1], [sammy, 2]) })
    const percent = await add(1000, { split: percents([you, 5000], [sam, 2000], [sammy, 3000]) })
    const carried = await add(1000, { split: percents([you, 5000, 500], [sam, 2000, 200], [sammy, 3000, 300]) })
    const equal = await add(900, { split: { type: 'equal', participantIds: [you, sam, sammy] } })
    const adjust = await add(900, { split: { type: 'adjust', parts: [part(you, 0), part(sam, 300), part(sammy, 0)] } })
    // 2 cents over 2:1:1 all go to the payer; 2:2 would give one each.
    const drift = await add(2, { split: weights([you, 2], [sam, 1], [sammy, 1]) })
    const items = await add(900, { items: [
      { label: 'Pizza', minor: 600, participantIds: [you, sam, sammy] },
      { label: 'Soda', minor: 300, participantIds: [sam] },
    ] })
    const deleted = await add(900, { split: { type: 'equal', participantIds: [you, sam] } })
    await call('DELETE', `/api/groups/${groupId}/expenses/${deleted}?version=1`)

    expect((await call('PATCH', `/api/groups/${groupId}/expenses/${exact}`, {
      version: 1, description: sam, payers: [part(you, 900)], split: { type: 'exact', amounts: [part(you, 300), part(sam, 100), part(sammy, 500)] },
    })).status).toBe(200)
    await call('POST', `/api/groups/${groupId}/settlements`, { fromId: sam, toId: you, minor: 100 })
    await call('POST', `/api/groups/${groupId}/settlements`, { fromId: you, toId: sam, minor: 100 })
    const recurrence = await call('POST', `/api/groups/${groupId}/recurrences`, {
      description: 'Rent', frequency: 'monthly', startDate: '2026-11-01', settlementMinor: 900,
      payers: [part(sam, 400), part(sammy, 500)], shares: [part(you, 300), part(sam, 200), part(sammy, 400)],
    })
    expect(recurrence.status).toBe(200)
    await sql.query(`insert into recurrences (id, group_id, description, category_id, kind, settlement_minor, payers, shares, frequency, start_date, next_date, paused)
      values ('broken', $1, 'Broken', 'cat_general', 'expense', 100, $2, 'null', 'monthly', '2026-11-01', '2026-11-01', true)`, [groupId, `not json ${sam}`])

    // A placeholder cannot act, but these columns hold participant ids all the same.
    await sql.query(`update expense_history set actor_participant_id = $1 where expense_id = $2`, [sam, alone])
    await sql.query(`insert into expense_photos (id, expense_id, content_type, bytes, uploaded_by) values ('ph1', $1, 'image/jpeg', 10, $2)`, [alone, sam])
    await sql.query(`insert into notifications (id, user_id, kind, title, body, group_id, actor_participant_id, payload) values ('n1', 'u', 'group', 'Settlement', 'x', $1, $2, $3)`,
      [groupId, sam, JSON.stringify({ fromId: sam, toId: you, minor: 100 })])

    expect((await call('POST', '/api/participants/link', { sourceId: sam, targetId: sammy })).status).toBe(200)

    const read = async (id: string) => (await call('GET', `/api/groups/${groupId}/expenses/${id}`)).json
    const splitOf = async (id: string) => { const { expense } = await read(id); return { type: expense.splitMethod, ...expense.splitInputs } }
    expect(await splitOf(alone)).toEqual({ type: 'equal', participantIds: [you, sammy] })
    expect(await splitOf(deleted)).toEqual({ type: 'equal', participantIds: [you, sammy] })
    expect(await splitOf(aloneAdjust)).toEqual({ type: 'adjust', parts: [part(you, 0), part(sammy, 100)] })
    expect(await splitOf(exact)).toEqual({ type: 'exact', amounts: [part(you, 300), part(sammy, 600)] })
    expect(await splitOf(shares)).toEqual(weights([you, 2], [sammy, 3]))
    expect(await splitOf(percent)).toEqual(percents([you, 5000], [sammy, 5000]))
    expect(await splitOf(carried)).toEqual(percents([you, 5000, 500], [sammy, 5000, 500]))
    expect(await splitOf(equal)).toEqual({ type: 'exact', amounts: [part(you, 300), part(sammy, 600)] })
    expect(await splitOf(adjust)).toEqual({ type: 'exact', amounts: [part(you, 200), part(sammy, 700)] })
    expect(await splitOf(drift)).toEqual({ type: 'exact', amounts: [part(you, 2), part(sammy, 0)] })
    expect(byId((await splitOf(items)).amounts)).toEqual({ [you]: 200, [sammy]: 700 })
    // The merged split replays on a new total.
    expect((await call('PATCH', `/api/groups/${groupId}/expenses/${alone}`, { version: 1, originalMinor: 1000 })).status).toBe(200)

    const people = await sql.query(`select i.label, p.participant_id from expense_item_people p join expense_items i on i.id = p.item_id order by i.label`)
    expect(people).toHaveLength(3)
    expect(people).toEqual(expect.arrayContaining([
      { label: 'Pizza', participant_id: you }, { label: 'Pizza', participant_id: sammy }, { label: 'Soda', participant_id: sammy },
    ]))

    const { history } = await read(exact)
    expect(history[1].changes).toEqual(expect.arrayContaining([
      { field: 'description', from: 'Dinner', to: sam },
      { field: 'payer', from: [sammy], to: [you] },
      { field: 'split', from: { [you]: 400, [sammy]: 500 }, to: { [you]: 300, [sammy]: 600 } },
    ]))
    const first = await read(alone)
    expect(first.history[0]).toMatchObject({ actorId: sammy, actorName: 'Sammy' })
    expect(first.photo).toMatchObject({ byId: sammy, byName: 'Sammy' })

    await sql.query(`delete from recurrences where id = 'broken'`)
    const rent = (await detail()).recurrences.find((row: any) => row.id === recurrence.json.id)
    expect(rent.payers).toEqual([part(sammy, 900)])
    expect(rent.shares).toEqual([part(you, 300), part(sammy, 600)])

    const activity = await sql.query<{ payload: string }>(`select payload from activity where kind in ('member.added', 'settlement.created')`)
    expect(activity).toHaveLength(4)
    for (const row of activity) {
      expect(row.payload).not.toContain(sam)
      expect(row.payload).toContain(sammy)
    }
    const [note] = await sql.query<{ actor_participant_id: string; payload: string }>(`select actor_participant_id, payload from notifications where id = 'n1'`)
    expect(note!.actor_participant_id).toBe(sammy)
    expect(JSON.parse(note!.payload)).toEqual({ fromId: sammy, toId: you, minor: 100 })
  })

  it('guards linking and claiming, and scrubs pre-claim history on deletion', async () => {
    const ctx = await groupOf(['Nameless'])
    const { call, groupId, ids } = ctx
    const [you, nameless] = ids as [string, string]
    const jordan = await join(ctx, 'jordan@example.com')
    const add = async (displayName: string, email: string) => (await call('POST', `/api/groups/${groupId}/people`, { displayName, email })).json.participantId as string
    const link = (sourceId: string, targetId: string) => call('POST', '/api/participants/link', { sourceId, targetId })

    const maya = await add('Maya Secretname', 'maya@example.com')
    const maya2 = await add('Maya Again', 'maya@example.com')
    const eve = await add('Eve', 'eve@example.com')
    const refused = await link(maya, eve)
    expect(refused.status).toBe(400)
    expect(refused.json.error.code).toBe('BAD_LINK')
    expect((await link(maya2, maya)).status).toBe(200)
    expect((await link(eve, nameless)).status).toBe(200)

    await call('POST', `/api/groups/${groupId}/settlements`, { fromId: maya, toId: you, minor: 100 })

    const eveUser = await signIn(ctx, 'eve@example.com')
    for (const body of [{}, { action: 'accept' }, null]) {
      const res = await eveUser.call('POST', `/api/claims/${nameless}`, body)
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('BAD_REQUEST')
    }
    expect((await eveUser.call('GET', '/api/claims')).json).toHaveLength(1)
    expect((await eveUser.call('POST', `/api/claims/${nameless}`, { action: 'reject' })).status).toBe(200)
    expect((await eveUser.call('GET', '/api/claims')).json).toHaveLength(0)

    const mayaUser = await signIn(ctx, 'maya@example.com')
    expect((await mayaUser.call('POST', `/api/claims/${maya}`, { action: 'claim' })).status).toBe(200)
    expect((await mayaUser.call('POST', '/api/me/delete', {})).status).toBe(200)

    const summaries = ((await call('GET', `/api/groups/${groupId}/activity`)).json as { summary: string }[]).map((row) => row.summary)
    expect(summaries).toContain('Alex added Deleted user')
    expect(summaries).toContain('Deleted user paid Alex $1.00')
    expect(summaries.join('\n')).not.toContain('Maya')
    const notes = ((await jordan.call('GET', '/api/notifications')).json as { body: string }[]).map((row) => row.body)
    expect(notes).toContain('Deleted user paid Alex $1.00')
  })
})
