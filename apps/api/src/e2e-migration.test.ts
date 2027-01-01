import { describe, expect, it } from 'vitest'
import {
  bytesToBase64,
  decryptRecord,
  encryptRecord,
  generateGroupKey,
  generateIdentity,
  generateRecoveryCode,
  publicIdentity,
  randomBytes,
  recordAad,
  sealTo,
  wrapIdentity,
  wrappingKeyFromPrf,
  wrappingKeyFromRecovery,
  base64ToBytes,
} from '@divvy/crypto'
import { createApp } from './app.ts'
import { createMemorySql } from './db.ts'
import { SoftwareAuthenticator } from './e2e-authenticator.ts'
import { sessionFor } from './testkit.ts'

const ORIGIN = 'http://localhost:5173'

async function user(app: ReturnType<typeof createApp>['app'], email: string) {
  const token = await sessionFor(app, email)
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'web', 'x-divvy-client': '1.1.0' }
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  return { call }
}

async function setupKeys(call: Awaited<ReturnType<typeof user>>['call']) {
  const options = await call('POST', '/api/e2e/passkey/register/options')
  const authenticator = new SoftwareAuthenticator()
  const response = await authenticator.register(options.json.challenge, ORIGIN, 'localhost')
  const keys = generateIdentity()
  const saltBytes = randomBytes(16)
  await call('POST', '/api/e2e/passkey/register', {
    response,
    wrappedBlob: bytesToBase64(wrapIdentity(keys, wrappingKeyFromPrf(randomBytes(32)))),
    recovery: { salt: bytesToBase64(saltBytes), wrappedBlob: bytesToBase64(wrapIdentity(keys, wrappingKeyFromRecovery(generateRecoveryCode(), saltBytes))) },
    publicKey: publicIdentity(keys),
  })
  return keys
}

describe('client-side migration', () => {
  it('encrypts an existing group, keeps the plaintext copy, and dual-reads', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { dev: true, rateFor: async () => '1', devSigninEmails: null, rateLimit: false, webOrigin: ORIGIN, rpId: 'localhost', e2e: true })
    const alex = await user(app, 'alex@example.com')
    const keys = await setupKeys(alex.call)
    const created = await alex.call('POST', '/api/groups', { name: 'Lake trip', currency: 'USD', timezone: 'UTC' })
    const groupId = created.json.group.id as string
    const sam = await alex.call('POST', `/api/groups/${groupId}/people`, { displayName: 'Sam' })
    const expense = await alex.call('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Canoe',
      date: '2026-10-01',
      originalMinor: 3000,
      originalCurrency: 'USD',
      payers: [{ participantId: created.json.members[0].id, minor: 3000 }],
      split: { type: 'equal', participantIds: [created.json.members[0].id, sam.json.participantId] },
    })
    expect(expense.status).toBe(200)
    const started = await alex.call('POST', `/api/groups/${groupId}/e2e/migrate/start`)
    expect(started.status).toBe(200)
    expect(started.json.expenses[0].description).toBe('Canoe')

    const groupKey = generateGroupKey()
    const committed = await alex.call('POST', `/api/groups/${groupId}/e2e/migrate/commit`, {
      nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: 'Lake trip' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
      envelope: bytesToBase64(sealTo(keys.boxPublic, groupKey)),
      records: [{
        id: expense.json.id,
        type: 'expense',
        ciphertext: bytesToBase64(encryptRecord(groupKey, 'expense', { description: 'Canoe', settlementMinor: 3000 }, recordAad({ groupId, recordId: expense.json.id, type: 'expense', epoch: 1, version: 1 }))),
      }],
    })
    expect(committed.status).toBe(200)
    expect(committed.json.dualRead).toBe(true)
    expect(committed.json.plaintext.name).toBe('Lake trip')
    expect(committed.json.plaintext.expenses[0].description).toBe('Canoe')
    const opened = decryptRecord<{ description: string }>(groupKey, 'expense', base64ToBytes(committed.json.records[0].ciphertext), recordAad({ groupId, recordId: expense.json.id, type: 'expense', epoch: 1, version: 1 }))
    expect(opened.description).toBe('Canoe')
    const row = await sql.query<{ name: string; description: string; plaintext_retained: boolean }>(
      `select g.name, e.description, g.plaintext_retained from groups g join expenses e on e.group_id = g.id where g.id = $1`,
      [groupId],
    )
    expect(row[0]).toMatchObject({ name: 'Lake trip', description: 'Canoe', plaintext_retained: true })
  })

  it('returns 409 when another member already holds the migration lock', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { dev: true, rateFor: async () => '1', devSigninEmails: null, rateLimit: false, webOrigin: ORIGIN, rpId: 'localhost', e2e: true })
    const alex = await user(app, 'alex@example.com')
    const sam = await user(app, 'sam@example.com')
    const created = await alex.call('POST', '/api/groups', { name: 'Lake trip', currency: 'USD', timezone: 'UTC' })
    const groupId = created.json.group.id as string
    const link = await alex.call('POST', `/api/groups/${groupId}/invite-link`)
    expect((await sam.call('POST', `/api/invites/${link.json.token}/accept`)).status).toBe(200)
    expect((await alex.call('POST', `/api/groups/${groupId}/e2e/migrate/start`)).status).toBe(200)
    const blocked = await sam.call('POST', `/api/groups/${groupId}/e2e/migrate/start`)
    expect(blocked.status).toBe(409)
    expect(blocked.json.error.code).toBe('MIGRATING')
  })

  it('does not migrate while the flag is off, and leaves an unopened group plaintext', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { dev: true, rateFor: async () => '1', devSigninEmails: null, rateLimit: false, e2e: false })
    const alex = await user(app, 'alex@example.com')
    const created = await alex.call('POST', '/api/groups', { name: 'Quiet', currency: 'USD', timezone: 'UTC' })
    expect((await alex.call('POST', `/api/groups/${created.json.group.id}/e2e/migrate/start`)).status).toBe(404)
    const row = await sql.query<{ encryption_state: string; name: string }>(`select encryption_state, name from groups where id = $1`, [created.json.group.id])
    expect(row[0]).toMatchObject({ encryption_state: 'plaintext', name: 'Quiet' })
  })
})
