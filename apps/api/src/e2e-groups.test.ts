import { describe, expect, it } from 'vitest'
import {
  bytesToBase64,
  encryptRecord,
  generateGroupKey,
  generateIdentity,
  publicIdentity,
  recordAad,
  sealTo,
  wrapIdentity,
  wrappingKeyFromPrf,
  randomBytes,
  generateRecoveryCode,
  wrappingKeyFromRecovery,
} from '@divvy/crypto'
import { createApp } from './app.ts'
import { createMemorySql } from './db.ts'
import { SoftwareAuthenticator } from './e2e-authenticator.ts'
import { sessionFor } from './testkit.ts'

const ORIGIN = 'http://localhost:5173'
const SECRET = 'LEAKCHECK_TAXI_NIGHT_42'

async function setup(e2e: boolean) {
  const sql = await createMemorySql()
  const photos = new Map<string, Uint8Array>()
  const { app } = createApp(sql, {
    dev: true,
    rateFor: async () => '1',
    devSigninEmails: null,
    rateLimit: false,
    webOrigin: ORIGIN,
    rpId: 'localhost',
    e2e,
    photoStore: {
      dir: 'memory',
      put: async (id, bytes) => { photos.set(id, bytes) },
      get: async (id) => photos.get(id) ?? null,
      remove: async (id) => { photos.delete(id) },
    },
  })
  return { sql, app, photos }
}

async function user(app: ReturnType<typeof createApp>['app'], email: string, client = '1.1.0') {
  const token = await sessionFor(app, email)
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'x-divvy-platform': 'web',
    'x-divvy-client': client,
    origin: ORIGIN,
  }
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const json = await res.json().catch(() => null)
    return { status: res.status, json }
  }
  return { call, headers }
}

async function setupKeys(call: Awaited<ReturnType<typeof user>>['call']) {
  const options = await call('POST', '/api/e2e/passkey/register/options')
  const authenticator = new SoftwareAuthenticator()
  const response = await authenticator.register(options.json.challenge, ORIGIN, 'localhost')
  const keys = generateIdentity()
  const saltBytes = randomBytes(16)
  const salt = bytesToBase64(saltBytes)
  const recovery = generateRecoveryCode()
  await call('POST', '/api/e2e/passkey/register', {
    response,
    wrappedBlob: bytesToBase64(wrapIdentity(keys, wrappingKeyFromPrf(randomBytes(32)))),
    recovery: { salt, wrappedBlob: bytesToBase64(wrapIdentity(keys, wrappingKeyFromRecovery(recovery, saltBytes))) },
    publicKey: publicIdentity(keys),
  })
  return keys
}

describe('encrypted new groups', () => {
  it('stores only ciphertext for the group name, expense, comment, photo and notifications', async () => {
    const { sql, app, photos } = await setup(true)
    const alex = await user(app, 'alex@example.com')
    const keys = await setupKeys(alex.call)
    const groupKey = generateGroupKey()
    const created = await alex.call('POST', '/api/groups', {
      name: SECRET,
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: SECRET, emoji: '🚕' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(keys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    expect(created.status).toBe(200)
    expect(created.json.group.name).toBe('Encrypted group')
    expect(created.json.group.encryptionState).toBe('encrypted')
    const groupId = created.json.group.id as string
    const expenseId = '22222222-2222-4222-8222-222222222222'
    const expense = await alex.call('POST', `/api/groups/${groupId}/expenses`, {
      id: expenseId,
      epoch: 1,
      ciphertext: bytesToBase64(encryptRecord(groupKey, 'expense', { description: SECRET, settlementMinor: 4200 }, recordAad({ groupId, recordId: expenseId, type: 'expense', epoch: 1, version: 1 }))),
    })
    expect(expense.status).toBe(200)
    const commentId = '33333333-3333-4333-8333-333333333333'
    const commented = await alex.call('POST', `/api/groups/${groupId}/comments`, {
      id: commentId,
      targetType: 'expense',
      targetId: expenseId,
      body: SECRET,
      epoch: 1,
      ciphertext: bytesToBase64(encryptRecord(groupKey, 'comment', { body: SECRET }, recordAad({ groupId, recordId: commentId, type: 'comment', epoch: 1, version: 1 }))),
    })
    expect(commented.json.id).toBe(commentId)
    const rejected = await app.request(`/api/groups/${groupId}/expenses/${expenseId}/photo`, {
      method: 'PUT',
      headers: { ...alex.headers, 'content-type': 'image/jpeg' },
      body: Uint8Array.of(0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01, 0x02, 0x03) as unknown as BodyInit,
    })
    expect(rejected.status).toBe(400)
    const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01, 0x02, 0x03)
    const photoCipher = encryptRecord(groupKey, 'photo', { note: SECRET }, recordAad({ groupId, recordId: expenseId, type: 'photo', epoch: 1, version: 1 }))
    const uploaded = await app.request(`/api/groups/${groupId}/expenses/${expenseId}/photo`, {
      method: 'PUT',
      headers: { ...alex.headers, 'content-type': 'application/octet-stream' },
      body: photoCipher as unknown as BodyInit,
    })
    expect(uploaded.status).toBe(200)
    const storedPhoto = [...photos.values()][0]
    expect(storedPhoto?.[0]).not.toBe(0xff)

    const dump = JSON.stringify({
      groups: await sql.query('select * from groups'),
      expenses: await sql.query('select * from expenses'),
      comments: await sql.query('select * from comments'),
      activity: await sql.query('select * from activity'),
      notifications: await sql.query('select * from notifications'),
      records: await sql.query('select * from e2e_records'),
    })
    expect(dump).not.toContain(SECRET)
    expect(dump).not.toContain('4200')

    const canary = 'CANARY_NAME_ONLY_77'
    const added = await alex.call('POST', `/api/groups/${groupId}/people`, {
      displayName: canary,
      epoch: 1,
      nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'member', { name: canary }, recordAad({ groupId, recordId: 'pending', type: 'member', epoch: 1, version: 1 }))),
    })
    expect(added.status).toBe(200)
    const people = JSON.stringify(await sql.query('select id, display_name, email from participants'))
    expect(people).not.toContain(canary)
    const stored = await sql.query<{ display_name: string | null }>(`select display_name from participants where id = $1`, [added.json.participantId])
    expect(stored[0]?.display_name ?? null).toBeNull()

    const stale = await alex.call('POST', `/api/groups/${groupId}/expenses`, { epoch: 0, ciphertext: bytesToBase64(randomBytes(40)) })
    expect(stale.status).toBe(409)
    expect(stale.json.error.code).toBe('STALE_EPOCH')

    const old = await user(app, 'alex@example.com', '1.0.0')
    const blocked = await old.call('GET', `/api/groups/${groupId}`)
    expect(blocked.status).toBe(426)
    expect(blocked.json.error.code).toBe('UPDATE_REQUIRED')
  })

  it('writes nothing when the flag is off and an encrypted create is requested', async () => {
    const { sql, app } = await setup(false)
    const alex = await user(app, 'alex@example.com')
    const beforeGroups = await sql.query('select id from groups')
    const beforeMembers = await sql.query('select group_id from memberships')
    const created = await alex.call('POST', '/api/groups', {
      name: 'Trip',
      currency: 'USD',
      timezone: 'UTC',
      encrypted: { nameCiphertext: 'x'.repeat(24), envelope: 'y'.repeat(24), epoch: 1 },
    })
    expect(created.status).toBe(404)
    expect(await sql.query('select id from groups')).toEqual(beforeGroups)
    expect(await sql.query('select group_id from memberships')).toEqual(beforeMembers)
  })

  it('rejects plaintext names, emojis and category labels on encrypted groups', async () => {
    const { sql, app } = await setup(true)
    const alex = await user(app, 'alex@example.com')
    const keys = await setupKeys(alex.call)
    const groupKey = generateGroupKey()
    const created = await alex.call('POST', '/api/groups', {
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: SECRET }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(keys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    const groupId = created.json.group.id as string
    const renamed = await alex.call('PATCH', `/api/groups/${groupId}`, { name: 'PLAINTEXT_RENAME_91', emoji: '🚕' })
    expect(renamed.status).toBe(400)
    expect(renamed.json.error.code).toBe('BAD_CIPHERTEXT')
    const stored = await sql.query<{ name: string; emoji: string | null }>(`select name, emoji from groups where id = $1`, [groupId])
    expect(stored[0]?.name).toBe('Encrypted group')
    expect(stored[0]?.emoji ?? null).toBeNull()
    expect(JSON.stringify(stored)).not.toContain('PLAINTEXT_RENAME_91')

    const cipherName = bytesToBase64(encryptRecord(groupKey, 'group', { name: 'PLAINTEXT_RENAME_91' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 })))
    const sealed = await alex.call('PATCH', `/api/groups/${groupId}`, { nameCiphertext: cipherName, epoch: 1 })
    expect(sealed.status).toBe(200)
    expect((await sql.query<{ name: string }>(`select name from groups where id = $1`, [groupId]))[0]?.name).toBe('Encrypted group')

    const label = 'CATEGORY_CANARY_55'
    const plainCategory = await alex.call('POST', `/api/groups/${groupId}/categories`, { label })
    expect(plainCategory.status).toBe(400)
    expect(plainCategory.json.error.code).toBe('BAD_CIPHERTEXT')
    const categoryIdProbe = await sql.query(`select label from categories where group_id = $1`, [groupId])
    expect(JSON.stringify(categoryIdProbe)).not.toContain(label)

    const categoryCipher = bytesToBase64(encryptRecord(groupKey, 'category', { label }, recordAad({ groupId, recordId: 'pending', type: 'category', epoch: 1, version: 1 })))
    const encryptedCategory = await alex.call('POST', `/api/groups/${groupId}/categories`, { epoch: 1, ciphertext: categoryCipher })
    expect(encryptedCategory.status).toBe(200)
    const labels = JSON.stringify(await sql.query(`select label from categories where group_id = $1`, [groupId]))
    expect(labels).not.toContain(label)
    const records = JSON.stringify(await sql.query(`select ciphertext from e2e_records where group_id = $1 and record_type = 'category'`, [groupId]))
    expect(records).not.toContain(label)
  })

  it('lets account deletion and member removal proceed after an encrypted settlement', async () => {
    const { app } = await setup(true)
    const alex = await user(app, 'alex@example.com')
    const keys = await setupKeys(alex.call)
    const groupKey = generateGroupKey()
    const created = await alex.call('POST', '/api/groups', {
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: 'Cabin' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(keys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    const groupId = created.json.group.id as string
    const added = await alex.call('POST', `/api/groups/${groupId}/people`, {
      displayName: 'Sam',
      epoch: 1,
      nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'member', { name: 'Sam' }, recordAad({ groupId, recordId: 'pending', type: 'member', epoch: 1, version: 1 }))),
    })
    expect(added.status).toBe(200)
    const beforeSettle = await alex.call('GET', `/api/groups/${groupId}`)
    const settled = await alex.call('POST', `/api/groups/${groupId}/settlements`, {
      epoch: 1,
      ledgerCursor: beforeSettle.json.recordStamp,
      ciphertext: bytesToBase64(encryptRecord(groupKey, 'settlement', { minor: 500 }, recordAad({ groupId, recordId: 's1', type: 'settlement', epoch: 1, version: 1 }))),
    })
    expect(settled.status).toBe(200)
    const staleSettle = await alex.call('POST', `/api/groups/${groupId}/settlements`, {
      epoch: 1,
      ledgerCursor: beforeSettle.json.recordStamp,
      ciphertext: bytesToBase64(encryptRecord(groupKey, 'settlement', { minor: 100 }, recordAad({ groupId, recordId: 's2', type: 'settlement', epoch: 1, version: 1 }))),
    })
    expect(staleSettle.status).toBe(409)
    expect(staleSettle.json.error.code).toBe('STALE_LEDGER')
    const home = await alex.call('GET', '/api/home')
    expect(home.status).toBe(200)
    const preview = await alex.call('GET', '/api/me/deletion-preview')
    expect(preview.status).toBe(200)
    const nextKey = generateGroupKey()
    const removed = await alex.call('POST', `/api/groups/${groupId}/members/${added.json.participantId}/remove`, {
      epoch: 2,
      envelopes: [{ userId: (await alex.call('GET', '/api/me')).json.userId, sealedKey: bytesToBase64(sealTo(keys.boxPublic, nextKey)) }],
    })
    expect(removed.status).toBe(200)
    const deleted = await alex.call('POST', '/api/me/delete', {})
    expect(deleted.status).toBe(200)
  })

  it('returns forbidden to a non-member before checking the epoch', async () => {
    const { app } = await setup(true)
    const alex = await user(app, 'alex@example.com')
    const outsider = await user(app, 'outsider@example.com')
    const keys = await setupKeys(alex.call)
    const groupKey = generateGroupKey()
    const created = await alex.call('POST', '/api/groups', {
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: 'Cabin' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(keys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    const groupId = created.json.group.id as string
    const expense = await outsider.call('POST', `/api/groups/${groupId}/expenses`, { epoch: 0, ciphertext: bytesToBase64(randomBytes(40)) })
    expect(expense.status).toBe(403)
    expect(expense.json.error.code).toBe('FORBIDDEN')
    const settlement = await outsider.call('POST', `/api/groups/${groupId}/settlements`, { epoch: 0, ciphertext: bytesToBase64(randomBytes(40)) })
    expect(settlement.status).toBe(403)
    const comment = await outsider.call('POST', `/api/groups/${groupId}/comments`, { targetType: 'expense', targetId: groupId, epoch: 0, ciphertext: bytesToBase64(randomBytes(40)) })
    expect(comment.status).toBe(403)
  })

  it('keeps flag-off and unencrypted groups on the old plaintext path', async () => {
    const { app } = await setup(false)
    const alex = await user(app, 'alex@example.com', '1.0.0')
    const created = await alex.call('POST', '/api/groups', { name: 'Trip', currency: 'USD', timezone: 'UTC' })
    expect(created.json.group.name).toBe('Trip')
    const sam = await alex.call('POST', `/api/groups/${created.json.group.id}/people`, { displayName: 'Sam' })
    const expense = await alex.call('POST', `/api/groups/${created.json.group.id}/expenses`, {
      description: 'Taxi',
      date: '2026-10-01',
      originalMinor: 1200,
      originalCurrency: 'USD',
      payers: [{ participantId: created.json.members[0].id, minor: 1200 }],
      split: { type: 'equal', participantIds: [created.json.members[0].id, sam.json.participantId] },
    })
    expect(expense.status, JSON.stringify(expense.json)).toBe(200)
    const detail = await alex.call('GET', `/api/groups/${created.json.group.id}`)
    expect(detail.json.expenses[0].description).toBe('Taxi')
    expect(detail.json.group.encryptionState).toBeUndefined()
  })

  it('compresses JSON, pages encrypted expenses, and stores only a signed balance snapshot', async () => {
    const { sql, app } = await setup(true)
    const alex = await user(app, 'alex@example.com')
    const keys = await setupKeys(alex.call)
    const groupKey = generateGroupKey()
    const created = await alex.call('POST', '/api/groups', {
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: 'Paged', emoji: null }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(keys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    const groupId = created.json.group.id as string
    for (let i = 0; i < 3; i++) {
      const id = `44444444-4444-4444-8444-44444444444${i}`
      await alex.call('POST', `/api/groups/${groupId}/expenses`, {
        id,
        epoch: 1,
        ciphertext: bytesToBase64(encryptRecord(groupKey, 'expense', { description: SECRET, settlementMinor: 1000 + i }, recordAad({ groupId, recordId: id, type: 'expense', epoch: 1, version: 1 }))),
      })
    }
    const before = await alex.call('GET', `/api/groups/${groupId}?records=page&limit=2`)
    expect(before.status).toBe(200)
    expect(before.json.records.filter((row: { type: string }) => row.type === 'expense')).toHaveLength(2)
    expect(before.json.recordsComplete).toBe(false)
    const stampBeforeComment = before.json.recordStamp
    await alex.call('POST', `/api/groups/${groupId}/comments`, {
      id: '55555555-5555-4555-8555-555555555555',
      targetType: 'expense',
      targetId: '44444444-4444-4444-8444-444444444440',
      epoch: 1,
      ciphertext: bytesToBase64(encryptRecord(groupKey, 'comment', { body: SECRET }, recordAad({ groupId, recordId: '55555555-5555-4555-8555-555555555555', type: 'comment', epoch: 1, version: 1 }))),
    })
    const afterComment = await alex.call('GET', `/api/groups/${groupId}?records=page&limit=2`)
    expect(afterComment.json.recordStamp).toBe(stampBeforeComment)
    expect(JSON.stringify(before.json)).not.toContain(SECRET)
    const full = await alex.call('GET', `/api/groups/${groupId}`)
    const saved = await alex.call('POST', `/api/groups/${groupId}/e2e/balances`, {
      epoch: 1,
      stamp: full.json.recordStamp,
      ciphertext: bytesToBase64(encryptRecord(groupKey, 'balance', { stamp: full.json.recordStamp, nets: [], payments: [], spendMinor: 3000 }, recordAad({ groupId, recordId: 'balance', type: 'balance', epoch: 1, version: 1 }))),
      signature: bytesToBase64(randomBytes(64)),
    })
    expect(saved.status).toBe(200)
    const stored = await sql.query<{ ciphertext: string }>(`select ciphertext from e2e_balance_snapshots where group_id = $1`, [groupId])
    expect(stored[0]?.ciphertext).not.toContain('3000')
    const again = await alex.call('GET', `/api/groups/${groupId}?records=page&limit=2`)
    expect(again.json.balanceSnapshot?.stamp).toBe(full.json.recordStamp)
    expect(again.json.records.filter((row: { type: string }) => row.type === 'expense')).toHaveLength(2)
    expect(again.json.recordsComplete).toBe(false)
    const stale = await alex.call('POST', `/api/groups/${groupId}/e2e/balances`, { epoch: 1, stamp: 'nope', ciphertext: bytesToBase64(randomBytes(40)), signature: bytesToBase64(randomBytes(64)) })
    expect(stale.status).toBe(409)
    const zipped = await app.request(`/api/groups/${groupId}`, { headers: { ...alex.headers, 'accept-encoding': 'gzip' } })
    expect(zipped.headers.get('content-encoding')).toBe('gzip')
    const unchanged = await alex.call('GET', `/api/groups/${groupId}/e2e/sync?stamp=${encodeURIComponent(full.json.recordStamp)}&epoch=1`)
    expect(unchanged.json).toMatchObject({ unchanged: true, stamp: full.json.recordStamp })
    expect(JSON.stringify(unchanged.json).length).toBeLessThan(200)
    const pageOnly = await alex.call('GET', `/api/groups/${groupId}?records=page&limit=2`)
    expect(pageOnly.json.records.some((row: { type: string }) => row.type === 'comment')).toBe(false)
    const records = await alex.call('GET', `/api/groups/${groupId}/e2e/records?limit=2`)
    expect(records.json.records).toHaveLength(2)
    expect(records.json.nextCursor).toBeTruthy()
  })
})
