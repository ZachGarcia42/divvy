import { describe, expect, it } from 'vitest'
import { groupOf, sessionFor } from './testkit.ts'

async function setup() {
  const ctx = await groupOf([])
  const base = `/api/groups/${ctx.groupId}`
  const link = (await ctx.call('POST', `${base}/invite-link`)).json.token as string
  const signIn = async (email: string) => {
    const headers = { authorization: `Bearer ${await sessionFor(ctx.app, email)}`, 'content-type': 'application/json' }
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await ctx.app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const me = (await call('GET', '/api/me')).json
    return { call, id: me.participantId as string, userId: me.userId as string }
  }
  const join = async (email: string) => {
    const user = await signIn(email)
    expect((await user.call('POST', `/api/invites/${link}/accept`)).status).toBe(200)
    return user
  }
  const alexId = ctx.ids[0]!
  const expense = (people: string[], description = 'Dinner') => ({
    description, date: '2026-10-27', originalMinor: 1000 * people.length,
    payers: [{ participantId: people[0], minor: 1000 * people.length }],
    split: { type: 'equal', participantIds: people },
  })
  return { ...ctx, base, alexId, signIn, join, expense }
}

describe('member privacy', () => {
  it('hides account emails and removes a deleted account’s outbox mail and invites', async () => {
    const { sql, call, base, alexId, detail, signIn, join } = await setup()
    const maya = await join('maya@example.com')
    const sam = await join('sam@example.com')
    await signIn('kim@example.com')
    expect((await call('POST', `${base}/members/${sam.id}/remove`)).status).toBe(200)
    const ghost = (await call('POST', `${base}/people`, { displayName: 'Ghost', email: 'ghost@example.com' })).json.participantId

    const emails = Object.fromEntries((await detail()).members.map((m: any) => [m.id, m.email]))
    expect(emails).toEqual({ [alexId]: null, [maya.id]: null, [sam.id]: null, [ghost]: 'ghost@example.com' })

    const other = (await call('POST', '/api/groups', { name: 'Other', currency: 'USD', timezone: 'UTC' })).json.group.id
    for (const email of ['maya@example.com', 'kim@example.com']) {
      expect((await call('POST', `/api/groups/${other}/people`, { email })).json.status).toBe('invited')
    }
    const addressed = async () => ({
      mail: (await sql.query<{ to_email: string }>(`select distinct to_email from outbound_emails order by to_email`)).map((row) => row.to_email),
      invites: (await sql.query<{ email: string }>(`select email from invites where kind = 'email' order by email`)).map((row) => row.email),
    })
    expect(await addressed()).toEqual({
      mail: ['alex@example.com', 'ghost@example.com', 'kim@example.com', 'maya@example.com', 'sam@example.com'],
      invites: ['kim@example.com', 'maya@example.com'],
    })
    expect((await maya.call('POST', '/api/me/delete', {})).status).toBe(200)
    expect(await addressed()).toEqual({
      mail: ['alex@example.com', 'ghost@example.com', 'kim@example.com', 'sam@example.com'],
      invites: ['kim@example.com'],
    })
  })

  it('scrubs notifications for an expense titled Settlement and still recognizes real settlements', async () => {
    const { sql, call, base, groupId, alexId, join, expense } = await setup()
    const maya = await join('maya@example.com')
    const alexUser = (await call('GET', '/api/me')).json.userId
    const id = (await maya.call('POST', `${base}/expenses`, expense([maya.id, alexId], 'Settlement'))).json.id
    expect((await maya.call('PATCH', `${base}/expenses/${id}`, { version: 1, originalMinor: 2000 })).status).toBe(200)
    expect((await maya.call('DELETE', `${base}/expenses/${id}?version=2`)).status).toBe(200)
    const paid = (await maya.call('POST', `${base}/settlements`, { fromId: alexId, toId: maya.id, minor: 500 })).json.id
    // Older rows: no payload at all, or only the settlement's id.
    for (const [legacy, title, body, payload] of [
      ['legacy-null', 'Lunch', 'Maya edited an expense', null],
      ['legacy-empty', 'Settlement', 'Alex paid Maya $5.00', '{}'],
      ['legacy-id', 'Settlement', 'Alex paid Maya $5.00', JSON.stringify({ settlementId: paid })],
    ]) {
      await sql.query(
        `insert into notifications (id, user_id, kind, title, body, group_id, actor_participant_id, payload) values ($1,$2,'group',$3,$4,$5,$6,$7)`,
        [legacy, alexUser, title, body, groupId, maya.id, payload],
      )
    }
    expect((await maya.call('POST', '/api/me/delete', {})).status).toBe(200)
    const expected = [
      'Alex paid Deleted user $5.00',
      'Alex paid Deleted user $5.00',
      'Alex paid Maya $5.00', // no ids to go on, as before
      'Deleted user added an expense for $20.00',
      'Deleted user deleted an expense',
      'Deleted user edited an expense',
      'Deleted user edited an expense',
    ]
    const stored = await sql.query<{ body: string }>(`select body from notifications where user_id = $1`, [alexUser])
    expect(stored.map((row) => row.body).sort()).toEqual(expected)
    expect((await call('GET', '/api/notifications')).json.map((row: any) => row.body).sort()).toEqual(expected)
  })

  it('sends comment and nudge notifications only to current, unmuted members', async () => {
    const { sql, call, base, join, expense, alexId } = await setup()
    const [ann, ben, cal] = [await join('ann@example.com'), await join('ben@example.com'), await join('cal@example.com')]
    const id = (await call('POST', `${base}/expenses`, expense([alexId, ann.id, ben.id, cal.id]))).json.id
    expect((await ben.call('PATCH', base, { muted: true })).status).toBe(200)
    const paid = (await call('POST', `${base}/settlements`, { fromId: cal.id, toId: alexId, minor: 1000 })).json.id
    expect((await call('POST', `${base}/members/${cal.id}/remove`)).status).toBe(200)
    expect((await call('DELETE', `${base}/settlements/${paid}`)).status).toBe(200)

    expect((await call('POST', `${base}/comments`, { targetType: 'expense', targetId: id, body: 'Hello' })).status).toBe(200)
    expect((await call('POST', `${base}/nudges`, { toParticipantId: ann.id })).status).toBe(200)
    expect((await call('POST', `${base}/nudges`, { toParticipantId: ben.id })).status).toBe(200)
    expect((await call('POST', `${base}/nudges`, { toParticipantId: cal.id })).status).toBe(400)

    const notes = await sql.query<{ user_id: string; kind: string }>(`select user_id, kind from notifications where kind in ('comment','nudge') order by kind`)
    expect(notes).toEqual([{ user_id: ann.userId, kind: 'comment' }, { user_id: ann.userId, kind: 'nudge' }])
    const mail = await sql.query<{ to_email: string }>(`select to_email from outbound_emails where subject like 'Divvy nudge%'`)
    expect(mail).toEqual([{ to_email: 'ann@example.com' }])
  })
})
