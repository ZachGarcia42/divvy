import { exportPKCS8, generateKeyPair } from 'jose'
import { describe, expect, it } from 'vitest'
import { createLocalJWKSet, exportJWK, SignJWT } from 'jose'
import { createApp } from './app.ts'
import { createMemorySql } from './db.ts'
import { migrateNotificationActors } from './migrate.ts'
import { createVerifier, hashNonce } from './oauth.ts'
import { sessionFor } from './testkit.ts'
import { APPLE_REVOKE_URL, APPLE_TOKEN_URL } from './apple.ts'

const NOW = new Date('2026-10-27T15:00:00Z')

describe('account deletion', () => {
  it('warns about unsettled balances, keeps remaining members’ cents, and lets them settle with Deleted user', async () => {
    const sql = await createMemorySql()
    const app = createApp(sql, { now: () => NOW, dev: true, rateFor: async () => '1' }).app
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const alexTok = await sessionFor(app, 'alex@example.com')
    const mayaTok = await sessionFor(app, 'maya@example.com')
    const alex = as(alexTok)
    const maya = as(mayaTok)
    const created = (await alex('POST', '/api/groups', { name: 'Ski trip', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const link = (await alex('POST', `/api/groups/${groupId}/invite-link`)).json as { token: string }
    expect((await maya('POST', `/api/invites/${link.token}/accept`)).status).toBe(200)
    const detail = (await alex('GET', `/api/groups/${groupId}`)).json
    const alexId = detail.members.find((m: { name: string }) => m.name === 'Alex').id
    const mayaId = detail.members.find((m: { name: string }) => m.name === 'Maya').id
    expect((await alex('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Lift tickets', date: '2026-10-27',
      originalMinor: 4900, originalCurrency: 'USD',
      payers: [{ participantId: alexId, minor: 4900 }],
      split: { type: 'equal', participantIds: [alexId, mayaId] },
    })).status).toBe(200)
    const beforeMaya = (await maya('GET', `/api/groups/${groupId}`)).json.nets.find((n: { participantId: string }) => n.participantId === mayaId).netMinor
    const preview = await alex('GET', '/api/me/deletion-preview')
    expect(preview.status).toBe(200)
    expect(preview.json.appleLinked).toBe(false)
    expect(preview.json.balances).toEqual([expect.objectContaining({ groupName: 'Ski trip', currency: 'USD', netMinor: 2450 })])
    expect((await alex('POST', '/api/me/delete', {})).status).toBe(200)
    const after = (await maya('GET', `/api/groups/${groupId}`)).json
    const deleted = after.members.find((m: { deleted?: boolean }) => m.deleted)
    expect(deleted.name).toBe('Deleted user')
    expect(deleted.pay).toBeUndefined()
    expect(after.nets.find((n: { participantId: string }) => n.participantId === mayaId).netMinor).toBe(beforeMaya)
    expect(after.nets.find((n: { participantId: string }) => n.participantId === alexId).netMinor).toBe(2450)
    const settled = await maya('POST', `/api/groups/${groupId}/settlements`, { fromId: mayaId, toId: alexId, minor: 2450 })
    expect(settled.status).toBe(200)
    const done = (await maya('GET', `/api/groups/${groupId}`)).json
    expect(done.nets.every((n: { netMinor: number }) => n.netMinor === 0)).toBe(true)
    expect((await alex('GET', '/api/home')).status).toBe(401)
  })

  it('numbers two deleted members by deletion order and does not reshuffle later', async () => {
    const sql = await createMemorySql()
    let now = new Date('2026-10-27T15:00:00Z')
    const { app } = createApp(sql, { now: () => now, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const alex = as(await sessionFor(app, 'alex@example.com'))
    const mayaTok = await sessionFor(app, 'maya@example.com')
    const samTok = await sessionFor(app, 'sam@example.com')
    const maya = as(mayaTok)
    const sam = as(samTok)
    const created = (await alex('POST', '/api/groups', { name: 'House', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const invite = async () => (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await maya('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    expect((await sam('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    const before = (await alex('GET', `/api/groups/${groupId}`)).json.members as { id: string; name: string }[]
    const mayaId = before.find((m) => m.name === 'Maya')!.id
    const samId = before.find((m) => m.name === 'Sam')!.id
    expect((await maya('POST', '/api/me/delete', {})).status).toBe(200)
    now = new Date('2026-10-28T15:00:00Z')
    expect((await sam('POST', '/api/me/delete', {})).status).toBe(200)
    const labeled = (await alex('GET', `/api/groups/${groupId}`)).json.members as { id: string; name: string; deleted?: boolean }[]
    expect(labeled.find((m) => m.id === mayaId)?.name).toBe('Deleted user 1')
    expect(labeled.find((m) => m.id === samId)?.name).toBe('Deleted user 2')
    const again = (await alex('GET', `/api/groups/${groupId}`)).json.members as { id: string; name: string }[]
    expect(again.find((m) => m.id === mayaId)?.name).toBe('Deleted user 1')
    expect(again.find((m) => m.id === samId)?.name).toBe('Deleted user 2')
  })

  it('numbers deleted members by clock time when weekday names would sort the other way', async () => {
    // Wednesday then Thursday: Date#toString() sorts Thu before Wed, so a string compare would swap the labels.
    const sql = await createMemorySql()
    let now = new Date('2026-10-28T15:00:00Z')
    const { app } = createApp(sql, { now: () => now, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const alex = as(await sessionFor(app, 'alex@example.com'))
    const maya = as(await sessionFor(app, 'maya@example.com'))
    const sam = as(await sessionFor(app, 'sam@example.com'))
    const created = (await alex('POST', '/api/groups', { name: 'House', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const invite = async () => (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await maya('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    expect((await sam('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    const before = (await alex('GET', `/api/groups/${groupId}`)).json.members as { id: string; name: string }[]
    const mayaId = before.find((m) => m.name === 'Maya')!.id
    const samId = before.find((m) => m.name === 'Sam')!.id
    expect((await maya('POST', '/api/me/delete', {})).status).toBe(200)
    now = new Date('2026-10-29T15:00:00Z')
    expect((await sam('POST', '/api/me/delete', {})).status).toBe(200)
    const labeled = (await alex('GET', `/api/groups/${groupId}`)).json.members as { id: string; name: string }[]
    expect(labeled.find((m) => m.id === mayaId)?.name).toBe('Deleted user 1')
    expect(labeled.find((m) => m.id === samId)?.name).toBe('Deleted user 2')
  })

  it('numbers deleted members by clock time across months and years', async () => {
    for (const [first, second] of [
      ['2026-11-25T15:00:00Z', '2026-12-01T15:00:00Z'],
      ['2026-12-31T15:00:00Z', '2027-01-01T15:00:00Z'],
    ] as const) {
      const sql = await createMemorySql()
      let now = new Date(first)
      const { app } = createApp(sql, { now: () => now, dev: true, rateFor: async () => '1' })
      const as = (token: string) => async (method: string, path: string, body?: unknown) => {
        const res = await app.request(path, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        return { status: res.status, json: await res.json().catch(() => null) as any }
      }
      const alex = as(await sessionFor(app, 'alex@example.com'))
      const maya = as(await sessionFor(app, 'maya@example.com'))
      const sam = as(await sessionFor(app, 'sam@example.com'))
      const created = (await alex('POST', '/api/groups', { name: 'House', currency: 'USD', timezone: 'UTC' })).json
      const groupId = created.group.id as string
      const invite = async () => (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
      expect((await maya('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
      expect((await sam('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
      const before = (await alex('GET', `/api/groups/${groupId}`)).json.members as { id: string; name: string }[]
      const mayaId = before.find((m) => m.name === 'Maya')!.id
      const samId = before.find((m) => m.name === 'Sam')!.id
      expect((await maya('POST', '/api/me/delete', {})).status).toBe(200)
      now = new Date(second)
      expect((await sam('POST', '/api/me/delete', {})).status).toBe(200)
      const labeled = (await alex('GET', `/api/groups/${groupId}`)).json.members as { id: string; name: string }[]
      expect(labeled.find((m) => m.id === mayaId)?.name, first).toBe('Deleted user 1')
      expect(labeled.find((m) => m.id === samId)?.name, second).toBe('Deleted user 2')
    }
  })

  it('scrubs a deleted member’s old name out of activity summaries', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { now: () => NOW, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const alex = as(await sessionFor(app, 'alex@example.com'))
    const maya = as(await sessionFor(app, 'maya@example.com'))
    const created = (await alex('POST', '/api/groups', { name: 'Cabin', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const link = (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await maya('POST', `/api/invites/${link}/accept`)).status).toBe(200)
    const detail = (await maya('GET', `/api/groups/${groupId}`)).json
    const mayaId = detail.members.find((m: { name: string }) => m.name === 'Maya').id as string
    expect((await maya('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Firewood', date: '2026-10-27',
      originalMinor: 2000, originalCurrency: 'USD',
      payers: [{ participantId: mayaId, minor: 2000 }],
      split: { type: 'equal', participantIds: detail.members.map((m: { id: string }) => m.id) },
    })).status).toBe(200)
    expect((await maya('POST', '/api/me/delete', {})).status).toBe(200)
    const activity = (await alex('GET', `/api/groups/${groupId}/activity`)).json as { summary: string }[]
    expect(activity.some((row) => /Maya/.test(row.summary))).toBe(false)
    expect(activity.some((row) => row.summary.includes('Deleted user added Firewood') || row.summary.includes('Deleted user joined'))).toBe(true)
    const stored = await sql.query<{ summary: string }>(`select summary from activity where group_id = $1`, [groupId])
    expect(stored.some((row) => /Maya/.test(row.summary))).toBe(false)
  })

  it('keeps a renamed member’s historical activity text after someone else deletes', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { now: () => NOW, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const alex = as(await sessionFor(app, 'alex@example.com'))
    const maya = as(await sessionFor(app, 'maya@example.com'))
    const created = (await alex('POST', '/api/groups', { name: 'Cabin', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const link = (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await maya('POST', `/api/invites/${link}/accept`)).status).toBe(200)
    const detail = (await alex('GET', `/api/groups/${groupId}`)).json
    const alexId = detail.members.find((m: { name: string }) => m.name === 'Alex').id as string
    const mayaId = detail.members.find((m: { name: string }) => m.name === 'Maya').id as string
    expect((await alex('POST', `/api/groups/${groupId}/expenses`, {
      description: "Anna's Chilis", date: '2026-10-27',
      originalMinor: 2000, originalCurrency: 'USD',
      payers: [{ participantId: alexId, minor: 2000 }],
      split: { type: 'equal', participantIds: [alexId, mayaId] },
    })).status).toBe(200)
    expect((await alex('PATCH', '/api/me', { displayName: 'Renamed Person' })).status).toBe(200)
    const before = (await sql.query<{ summary: string }>(`select summary from activity where group_id = $1`, [groupId])).map((row) => row.summary)
    expect(before.some((summary) => summary === "Alex added Anna's Chilis")).toBe(true)
    expect((await maya('POST', '/api/me/delete', {})).status).toBe(200)
    const activity = (await alex('GET', `/api/groups/${groupId}/activity`)).json as { summary: string }[]
    expect(activity.some((row) => row.summary === "Alex added Anna's Chilis")).toBe(true)
    expect(activity.some((row) => /Renamed Person/.test(row.summary))).toBe(false)
    const stored = (await sql.query<{ summary: string }>(`select summary from activity where group_id = $1`, [groupId])).map((row) => row.summary)
    expect(stored.some((summary) => summary === "Alex added Anna's Chilis")).toBe(true)
    expect(stored.some((summary) => /Renamed Person/.test(summary))).toBe(false)
    expect(stored.some((summary) => /Maya/.test(summary))).toBe(false)
  })

  it('scrubs a legacy settle-up whose payload only has a settlement id', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { now: () => NOW, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const tester = as(await sessionFor(app, 'tester@example.com'))
    const octo = as(await sessionFor(app, 'octo@example.com'))
    const sneha = as(await sessionFor(app, 'sneha@example.com'))
    expect((await tester('PATCH', '/api/me', { displayName: 'Tester' })).status).toBe(200)
    expect((await octo('PATCH', '/api/me', { displayName: 'Octo' })).status).toBe(200)
    const created = (await tester('POST', '/api/groups', { name: 'Live copy', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const invite = async () => (await tester('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await octo('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    expect((await sneha('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    const detail = (await tester('GET', `/api/groups/${groupId}`)).json
    const testerId = detail.members.find((m: { name: string }) => m.name === 'Tester').id as string
    const octoId = detail.members.find((m: { name: string }) => m.name === 'Octo').id as string
    expect((await tester('POST', `/api/groups/${groupId}/settlements`, { fromId: testerId, toId: octoId, minor: 1300 })).status).toBe(200)
    const activity = await sql.query<{ id: string; payload: string }>(
      `select id, payload from activity where group_id = $1 and kind = 'settlement.created'`,
      [groupId],
    )
    const settlementId = JSON.parse(activity[0]!.payload).settlementId as string
    await sql.query(`update activity set payload = $1 where id = $2`, [JSON.stringify({ settlementId }), activity[0]!.id])
    await sql.query(`update notifications set actor_participant_id = null, payload = null where group_id = $1 and title = 'Settlement'`, [groupId])
    const filled = await migrateNotificationActors(sql)
    expect(filled.filled).toBeGreaterThan(0)
    const linked = await sql.query<{ actor_participant_id: string | null; payload: string | null }>(
      `select actor_participant_id, payload from notifications where group_id = $1 and title = 'Settlement'`,
      [groupId],
    )
    expect(linked[0]?.actor_participant_id).toBe(testerId)
    expect(JSON.parse(linked[0]!.payload ?? '{}')).toMatchObject({ settlementId, fromId: testerId, toId: octoId, minor: 1300 })
    expect((await octo('POST', '/api/me/delete', {})).status).toBe(200)
    const read = (await tester('GET', `/api/groups/${groupId}/activity`)).json as { summary: string }[]
    const notes = (await sneha('GET', '/api/notifications')).json as { title: string; body: string }[]
    const storedActivity = await sql.query<{ summary: string }>(`select summary from activity where group_id = $1 and kind = 'settlement.created'`, [groupId])
    const storedNotes = await sql.query<{ body: string }>(`select body from notifications where group_id = $1 and title = 'Settlement'`, [groupId])
    expect(read.some((row) => row.summary === 'Tester paid Deleted user $13.00')).toBe(true)
    expect(storedActivity[0]?.summary).toBe('Tester paid Deleted user $13.00')
    expect(notes.some((row) => row.body === 'Tester paid Deleted user $13.00')).toBe(true)
    expect(storedNotes[0]?.body).toBe('Tester paid Deleted user $13.00')
    expect([...read.map((row) => row.summary), ...notes.map((row) => row.body), storedActivity[0]!.summary, storedNotes[0]!.body].join('\n')).not.toMatch(/Octo/)
  })

  it('backfills a legacy notification, then scrubs the name when its author deletes', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { now: () => NOW, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const maya = as(await sessionFor(app, 'maya@example.com'))
    const alex = as(await sessionFor(app, 'alex@example.com'))
    const created = (await maya('POST', '/api/groups', { name: 'Cabin', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const link = (await maya('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await alex('POST', `/api/invites/${link}/accept`)).status).toBe(200)
    const detail = (await maya('GET', `/api/groups/${groupId}`)).json
    const mayaId = detail.members.find((m: { name: string }) => m.name === 'Maya').id as string
    const alexId = detail.members.find((m: { name: string }) => m.name === 'Alex').id as string
    expect((await maya('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Firewood', date: '2026-10-27', originalMinor: 2000, originalCurrency: 'USD',
      payers: [{ participantId: mayaId, minor: 2000 }], split: { type: 'equal', participantIds: [mayaId, alexId] },
    })).status).toBe(200)
    const before = await sql.query<{ id: string; title: string; body: string }>(
      `select id, title, body from notifications where group_id = $1 and title = 'Firewood'`,
      [groupId],
    )
    expect(before).toHaveLength(1)
    await sql.query(`update notifications set actor_participant_id = null, payload = null where id = $1`, [before[0]!.id])
    const filled = await migrateNotificationActors(sql)
    expect(filled.filled).toBeGreaterThan(0)
    const backfilled = await sql.query<{ title: string; body: string; actor_participant_id: string | null }>(
      `select title, body, actor_participant_id from notifications where id = $1`,
      [before[0]!.id],
    )
    expect(backfilled[0]).toMatchObject({ title: before[0]!.title, body: before[0]!.body, actor_participant_id: mayaId })
    expect((await maya('POST', '/api/me/delete', {})).status).toBe(200)
    const notes = (await alex('GET', '/api/notifications')).json as { title: string; body: string }[]
    const stored = await sql.query<{ title: string; body: string }>(`select title, body from notifications where id = $1`, [before[0]!.id])
    expect([...notes.flatMap((row) => [row.title, row.body]), stored[0]!.title, stored[0]!.body].join('\n')).not.toMatch(/Maya/)
    expect(stored[0]!.body).toContain('Deleted user added an expense')
  })

  it('scrubs every earlier name after a renamed member deletes', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { now: () => NOW, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const samTok = await sessionFor(app, 'sam@example.com')
    const joTok = await sessionFor(app, 'jo@example.com')
    const sam = as(samTok)
    const jo = as(joTok)
    const created = (await sam('POST', '/api/groups', { name: 'Flat', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const link = (await sam('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await jo('POST', `/api/invites/${link}/accept`)).status).toBe(200)
    const detail = (await sam('GET', `/api/groups/${groupId}`)).json
    const samId = detail.members.find((m: { name: string }) => m.name === 'Sam').id as string
    const joId = detail.members.find((m: { name: string }) => m.name === 'Jo').id as string
    expect((await sam('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Groceries', date: '2026-10-27', originalMinor: 600, originalCurrency: 'USD',
      payers: [{ participantId: samId, minor: 600 }], split: { type: 'equal', participantIds: [samId, joId] },
    })).status).toBe(200)
    expect((await sam('PATCH', '/api/me', { displayName: 'Samuel' })).status).toBe(200)
    expect((await sam('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Coffee', date: '2026-10-27', originalMinor: 400, originalCurrency: 'USD',
      payers: [{ participantId: samId, minor: 400 }], split: { type: 'equal', participantIds: [samId, joId] },
    })).status).toBe(200)
    expect((await sam('POST', `/api/groups/${groupId}/settlements`, { fromId: samId, toId: joId, minor: 300 })).status).toBe(200)
    expect((await sam('POST', '/api/me/delete', {})).status).toBe(200)
    const activity = (await jo('GET', `/api/groups/${groupId}/activity`)).json as { summary: string }[]
    const notes = (await jo('GET', '/api/notifications')).json as { title: string; body: string }[]
    const storedActivity = await sql.query<{ summary: string }>(`select summary from activity where group_id = $1`, [groupId])
    const storedNotes = await sql.query<{ title: string; body: string }>(`select title, body from notifications where group_id = $1`, [groupId])
    const blob = [...activity.map((row) => row.summary), ...storedActivity.map((row) => row.summary), ...notes.flatMap((row) => [row.title, row.body]), ...storedNotes.flatMap((row) => [row.title, row.body])].join('\n')
    expect(blob).not.toMatch(/\bSam\b/)
    expect(blob).not.toMatch(/\bSamuel\b/)
    expect(activity.some((row) => row.summary === 'Deleted user added Groceries')).toBe(true)
    expect(activity.some((row) => row.summary === 'Deleted user added Coffee')).toBe(true)
  })

  it('leaves expense titles and other members alone when Al deletes', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { now: () => NOW, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const al = as(await sessionFor(app, 'al@example.com'))
    const alex = as(await sessionFor(app, 'alex@example.com'))
    const jo = as(await sessionFor(app, 'jo@example.com'))
    expect((await al('PATCH', '/api/me', { displayName: 'Al' })).status).toBe(200)
    const created = (await alex('POST', '/api/groups', { name: 'Kitchen', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const invite = async () => (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await al('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    expect((await jo('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    const detail = (await alex('GET', `/api/groups/${groupId}`)).json
    const alexId = detail.members.find((m: { name: string }) => m.name === 'Alex').id as string
    const alId = detail.members.find((m: { name: string }) => m.name === 'Al').id as string
    const joId = detail.members.find((m: { name: string }) => m.name === 'Jo').id as string
    for (const description of ['Dinner with Al', 'Almond milk']) {
      expect((await alex('POST', `/api/groups/${groupId}/expenses`, {
        description, date: '2026-10-27', originalMinor: 1000, originalCurrency: 'USD',
        payers: [{ participantId: alexId, minor: 1000 }], split: { type: 'equal', participantIds: [alexId, alId, joId] },
      })).status).toBe(200)
    }
    expect((await al('POST', '/api/me/delete', {})).status).toBe(200)
    const activity = (await alex('GET', `/api/groups/${groupId}/activity`)).json as { summary: string }[]
    const notes = (await jo('GET', '/api/notifications')).json as { title: string; body: string }[]
    expect(activity.some((row) => row.summary === 'Alex added Dinner with Al')).toBe(true)
    expect(activity.some((row) => row.summary === 'Alex added Almond milk')).toBe(true)
    expect(notes.some((row) => row.title === 'Dinner with Al')).toBe(true)
    expect(notes.some((row) => row.title === 'Almond milk')).toBe(true)
    const stored = await sql.query<{ summary: string }>(`select summary from activity where group_id = $1`, [groupId])
    expect(stored.some((row) => row.summary === 'Alex added Dinner with Al')).toBe(true)
    const storedNotes = await sql.query<{ title: string }>(`select title from notifications where group_id = $1`, [groupId])
    expect(storedNotes.some((row) => row.title === 'Dinner with Al')).toBe(true)
  })

  it('never changes an expense title across two deletions', async () => {
    const sql = await createMemorySql()
    let now = new Date('2026-10-27T15:00:00Z')
    const { app } = createApp(sql, { now: () => now, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const alex = as(await sessionFor(app, 'alex@example.com'))
    const maya = as(await sessionFor(app, 'maya@example.com'))
    const sam = as(await sessionFor(app, 'sam@example.com'))
    const created = (await alex('POST', '/api/groups', { name: 'House', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const invite = async () => (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await maya('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    expect((await sam('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    const detail = (await alex('GET', `/api/groups/${groupId}`)).json
    const ids = detail.members.map((m: { id: string }) => m.id)
    expect((await alex('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Dinner with Al', date: '2026-10-27', originalMinor: 900, originalCurrency: 'USD',
      payers: [{ participantId: ids[0], minor: 900 }], split: { type: 'equal', participantIds: ids },
    })).status).toBe(200)
    expect((await maya('POST', '/api/me/delete', {})).status).toBe(200)
    now = new Date('2026-10-28T15:00:00Z')
    expect((await sam('POST', '/api/me/delete', {})).status).toBe(200)
    const activity = (await alex('GET', `/api/groups/${groupId}/activity`)).json as { summary: string }[]
    expect(activity.some((row) => row.summary === 'Alex added Dinner with Al')).toBe(true)
    const stored = await sql.query<{ summary: string }>(`select summary from activity where group_id = $1`, [groupId])
    expect(stored.some((row) => row.summary === 'Alex added Dinner with Al')).toBe(true)
  })

  it('uses the same numbered deleted-user label on comments, history, feed, and people', async () => {
    const sql = await createMemorySql()
    let now = new Date('2026-10-27T15:00:00Z')
    const { app } = createApp(sql, { now: () => now, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const alex = as(await sessionFor(app, 'alex@example.com'))
    const maya = as(await sessionFor(app, 'maya@example.com'))
    const sam = as(await sessionFor(app, 'sam@example.com'))
    const created = (await alex('POST', '/api/groups', { name: 'House', currency: 'USD', timezone: 'UTC' })).json
    const groupId = created.group.id as string
    const invite = async () => (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await maya('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    expect((await sam('POST', `/api/invites/${await invite()}/accept`)).status).toBe(200)
    const before = (await alex('GET', `/api/groups/${groupId}`)).json
    const mayaId = before.members.find((m: { name: string }) => m.name === 'Maya').id as string
    const samId = before.members.find((m: { name: string }) => m.name === 'Sam').id as string
    const alexId = before.members.find((m: { name: string }) => m.name === 'Alex').id as string
    const expense = await maya('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Logs', date: '2026-10-27',
      originalMinor: 3000, originalCurrency: 'USD',
      payers: [{ participantId: mayaId, minor: 3000 }],
      split: { type: 'equal', participantIds: [alexId, mayaId, samId] },
    })
    expect(expense.status).toBe(200)
    expect((await maya('POST', `/api/groups/${groupId}/comments`, { targetType: 'expense', targetId: expense.json.id, body: 'Paid already' })).status).toBe(200)
    expect((await maya('POST', '/api/me/delete', {})).status).toBe(200)
    now = new Date('2026-10-28T15:00:00Z')
    expect((await sam('POST', '/api/me/delete', {})).status).toBe(200)
    const comments = (await alex('GET', `/api/groups/${groupId}/comments?targetId=${expense.json.id}`)).json as { authorName: string }[]
    expect(comments[0]?.authorName).toBe('Deleted user 1')
    const history = (await alex('GET', `/api/groups/${groupId}/expenses/${expense.json.id}`)).json.history as { actorName: string }[]
    expect(history.some((row) => row.actorName === 'Deleted user 1')).toBe(true)
    const feed = (await alex('GET', `/api/groups/${groupId}/feed`)).json as { items: { actor: { name: string | null } }[] }
    expect(feed.items.some((item) => item.actor.name === 'Deleted user 1')).toBe(true)
    const person = (await alex('GET', `/api/people/${mayaId}`)).json as { participant: { name: string }; lines: { name: string | null }[] }
    expect(person.participant.name).toBe('Deleted user 1')
    expect(person.lines[0]?.name).toBe('Deleted user 1')
  })

  it('deletes a sole-member group and keeps a multi-member group the deleted user created', async () => {
    const { app } = createApp(await createMemorySql(), { now: () => NOW, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const alexTok = await sessionFor(app, 'alex@example.com')
    const mayaTok = await sessionFor(app, 'maya@example.com')
    const alex = as(alexTok)
    const maya = as(mayaTok)
    const solo = (await alex('POST', '/api/groups', { name: 'Solo', currency: 'USD', timezone: 'UTC' })).json.group.id as string
    const shared = (await alex('POST', '/api/groups', { name: 'Shared', currency: 'USD', timezone: 'UTC' })).json
    const link = (await alex('POST', `/api/groups/${shared.group.id}/invite-link`)).json.token as string
    expect((await maya('POST', `/api/invites/${link}/accept`)).status).toBe(200)
    const preview = await alex('GET', '/api/me/deletion-preview')
    expect(preview.json.soloGroupCount).toBe(1)
    expect((await alex('POST', '/api/me/delete', {})).status).toBe(200)
    expect((await maya('GET', `/api/groups/${shared.group.id}`)).status).toBe(200)
    expect((await maya('GET', `/api/groups/${solo}`)).status).toBeGreaterThanOrEqual(400)
  })

  it('invalidates a second device immediately, clears payment handles, and kills invite links', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { now: () => NOW, dev: true, rateFor: async () => '1' })
    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, json: await res.json().catch(() => null) as any }
    }
    const phone = await sessionFor(app, 'alex@example.com')
    const tablet = await sessionFor(app, 'alex@example.com')
    const alex = as(phone)
    await alex('PATCH', '/api/me', { pay: { venmo: 'alex-r', paypal: 'alexr', cashapp: 'alexr', zelle: 'alex@example.com' } })
    const groupId = (await alex('POST', '/api/groups', { name: 'Trip', currency: 'USD', timezone: 'UTC' })).json.group.id as string
    const invite = (await alex('POST', `/api/groups/${groupId}/invite-link`)).json.token as string
    expect((await as(tablet)('GET', '/api/home')).status).toBe(200)
    expect((await alex('POST', '/api/me/delete', {})).status).toBe(200)
    expect((await as(tablet)('GET', '/api/home')).status).toBe(401)
    expect((await as(phone)('GET', '/api/me')).json).toBeNull()
    const row = (await sql.query<{ venmo_handle: string | null; email: string; display_name: string }>(
      `select venmo_handle, paypal_handle, cashapp_handle, zelle_handle, email, display_name from users where display_name = 'Deleted user'`,
    ))[0]
    expect(row).toMatchObject({ venmo_handle: null, paypal_handle: null, cashapp_handle: null, zelle_handle: null, display_name: 'Deleted user' })
    expect(row!.email).not.toBe('alex@example.com')
    const preview = await app.request(`/api/invites/${invite}/preview`)
    const body = await preview.json() as { status: string }
    expect(body.status).not.toBe('valid')
    const maya = as(await sessionFor(app, 'maya@example.com'))
    expect((await maya('POST', `/api/invites/${invite}/accept`)).status).toBeGreaterThanOrEqual(400)
  })
})

describe('re-sign-in after deletion', () => {
  it('creates a fresh empty account for the same Google or Apple identity', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }
    const keys = createLocalJWKSet({ keys: [jwk] })
    let jti = 0
    const sign = (claims: Record<string, unknown>, iss: string, aud: string) => new SignJWT({ jti: `jti-${++jti}`, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(iss)
      .setAudience(aud)
      .setIssuedAt(Math.floor(NOW.getTime() / 1000) - 10)
      .setExpirationTime(Math.floor(NOW.getTime() / 1000) + 3600)
      .sign(privateKey)
    const sql = await createMemorySql()
    const { app } = createApp(sql, {
      now: () => NOW, dev: true, rateFor: async () => '1',
      googleClientIds: 'web.apps.googleusercontent.com',
      appleClientIds: 'app.divvy.ledger',
      appleRevoker: async () => undefined,
      verifiers: {
        google: createVerifier('google', ['web.apps.googleusercontent.com'], { keys, now: () => NOW }),
        apple: createVerifier('apple', ['app.divvy.ledger'], { keys, now: () => NOW }),
      },
    })
    const post = (path: string, body: unknown, token?: string) => app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-divvy-platform': 'ios', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
    const google = await sign({ sub: 'g-del', email: 'gone@gmail.com', email_verified: true, name: 'Gone' }, 'https://accounts.google.com', 'web.apps.googleusercontent.com')
    const first = await (await post('/api/auth/google', { idToken: google, platform: 'web' })).json() as { token: string; user: { id: string } }
    await app.request('/api/groups', { method: 'POST', headers: { authorization: `Bearer ${first.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Old', currency: 'USD', timezone: 'UTC' }) })
    expect((await post('/api/me/delete', {}, first.token)).status).toBe(200)
    const google2 = await sign({ sub: 'g-del', email: 'gone@gmail.com', email_verified: true, name: 'Gone' }, 'https://accounts.google.com', 'web.apps.googleusercontent.com')
    const again = await (await post('/api/auth/google', { idToken: google2, platform: 'web' })).json() as { token: string; user: { id: string } }
    expect(again.user.id).not.toBe(first.user.id)
    const home = await (await app.request('/api/home', { headers: { authorization: `Bearer ${again.token}` } })).json() as { groups: unknown[] }
    expect(home.groups).toEqual([])

    const RAW = 'raw-nonce-0123456789abcdef'
    const apple = await sign({ sub: 'a-del', email: 'gone.apple@icloud.com', email_verified: 'true', nonce: hashNonce(RAW) }, 'https://appleid.apple.com', 'app.divvy.ledger')
    const appleFirst = await (await post('/api/auth/apple', { identityToken: apple, nonce: RAW, platform: 'ios' })).json() as { token: string; user: { id: string } }
    expect((await post('/api/me/delete', { appleAuthorizationCode: 'code', platform: 'ios' }, appleFirst.token)).status).toBe(200)
    const apple2 = await sign({ sub: 'a-del', email: 'gone.apple@icloud.com', email_verified: 'true', nonce: hashNonce(RAW) }, 'https://appleid.apple.com', 'app.divvy.ledger')
    const appleAgain = await (await post('/api/auth/apple', { identityToken: apple2, nonce: RAW, platform: 'ios' })).json() as { user: { id: string } }
    expect(appleAgain.user.id).not.toBe(appleFirst.user.id)
  })
})

describe('Apple token revocation on delete', () => {
  it('exchanges the authorization code and revokes the token before deleting', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const appleKey = await generateKeyPair('ES256', { extractable: true })
    const pem = await exportPKCS8(appleKey.privateKey)
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }
    const keys = createLocalJWKSet({ keys: [jwk] })
    let jti = 0
    const sign = (claims: Record<string, unknown>) => new SignJWT({ jti: `jti-${++jti}`, nonce: hashNonce(RAW), ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer('https://appleid.apple.com')
      .setAudience('app.divvy.ledger')
      .setIssuedAt(Math.floor(NOW.getTime() / 1000) - 10)
      .setExpirationTime(Math.floor(NOW.getTime() / 1000) + 3600)
      .sign(privateKey)
    const RAW = 'raw-nonce-0123456789abcdef'
    const calls: { url: string; body: string }[] = []
    const appleFetch: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') })
      if (String(url) === APPLE_TOKEN_URL) {
        return new Response(JSON.stringify({ refresh_token: 'r1', access_token: 'a1' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (String(url) === APPLE_REVOKE_URL) return new Response('', { status: 200 })
      return new Response('no', { status: 404 })
    }
    const { app } = createApp(await createMemorySql(), {
      now: () => NOW, dev: true, rateFor: async () => '1',
      appleClientIds: 'app.divvy.ledger',
      appleTeamId: 'TEAMID1234', appleKeyId: 'KEYID1234', applePrivateKey: pem,
      appleFetch,
      verifiers: { apple: createVerifier('apple', ['app.divvy.ledger'], { keys, now: () => NOW }) },
    })
    const tokenRes = await app.request('/api/auth/apple', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
      body: JSON.stringify({ identityToken: await sign({ sub: 'a-rev', email: 'rev@icloud.com', email_verified: 'true' }), nonce: RAW, platform: 'ios' }),
    })
    const session = await tokenRes.json() as { token: string }
    const preview = await (await app.request('/api/me/deletion-preview', { headers: { authorization: `Bearer ${session.token}` } })).json() as { appleLinked: boolean }
    expect(preview.appleLinked).toBe(true)
    const missing = await app.request('/api/me/delete', {
      method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(missing.status).toBe(400)
    expect((await missing.json() as { error: { code: string } }).error.code).toBe('APPLE_CONFIRMATION_REQUIRED')
    expect((await app.request('/api/home', { headers: { authorization: `Bearer ${session.token}` } })).status).toBe(200)
    const deleted = await app.request('/api/me/delete', {
      method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ appleAuthorizationCode: 'auth-code-1', platform: 'ios' }),
    })
    expect(deleted.status).toBe(200)
    expect(calls.map((call) => call.url)).toEqual([APPLE_TOKEN_URL, APPLE_REVOKE_URL])
    expect(calls[0]!.body).toContain('code=auth-code-1')
    expect(calls[1]!.body).toContain('token=r1')
    expect((await app.request('/api/home', { headers: { authorization: `Bearer ${session.token}` } })).status).toBe(401)
  })

  it('does not delete when Apple revoke fails', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const appleKey = await generateKeyPair('ES256', { extractable: true })
    const pem = await exportPKCS8(appleKey.privateKey)
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }
    const keys = createLocalJWKSet({ keys: [jwk] })
    const RAW = 'raw-nonce-0123456789abcdef'
    const sign = (claims: Record<string, unknown>) => new SignJWT({ jti: 'jti-fail', nonce: hashNonce(RAW), ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer('https://appleid.apple.com')
      .setAudience('app.divvy.ledger')
      .setIssuedAt(Math.floor(NOW.getTime() / 1000) - 10)
      .setExpirationTime(Math.floor(NOW.getTime() / 1000) + 3600)
      .sign(privateKey)
    const { app } = createApp(await createMemorySql(), {
      now: () => NOW, dev: true, rateFor: async () => '1',
      appleClientIds: 'app.divvy.ledger',
      appleTeamId: 'TEAMID1234', appleKeyId: 'KEYID1234', applePrivateKey: pem,
      appleFetch: async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
      verifiers: { apple: createVerifier('apple', ['app.divvy.ledger'], { keys, now: () => NOW }) },
    })
    const tokenRes = await app.request('/api/auth/apple', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-divvy-platform': 'ios' },
      body: JSON.stringify({ identityToken: await sign({ sub: 'a-fail', email: 'fail@icloud.com', email_verified: 'true' }), nonce: RAW, platform: 'ios' }),
    })
    const session = await tokenRes.json() as { token: string }
    const failed = await app.request('/api/me/delete', {
      method: 'POST', headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ appleAuthorizationCode: 'bad', platform: 'ios' }),
    })
    expect(failed.status).toBe(502)
    expect((await app.request('/api/home', { headers: { authorization: `Bearer ${session.token}` } })).status).toBe(200)
  })
})
