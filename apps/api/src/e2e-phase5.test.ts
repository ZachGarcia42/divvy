import { describe, expect, it } from 'vitest'
import {
  bytesToBase64,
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
} from '@divvy/crypto'
import { createApp } from './app.ts'
import { createMemorySql } from './db.ts'
import { SoftwareAuthenticator } from './e2e-authenticator.ts'
import { sessionFor } from './testkit.ts'

const ORIGIN = 'http://localhost:5173'

describe('encrypted recurrences and export', () => {
  it('stores a recurrence as ciphertext and does not post it from the server tick', async () => {
    const sql = await createMemorySql()
    const { app, repo } = createApp(sql, {
      now: () => new Date('2026-10-27T15:00:00Z'),
      dev: true,
      rateFor: async () => '1',
      devSigninEmails: null,
      rateLimit: false,
      webOrigin: ORIGIN,
      rpId: 'localhost',
      e2e: true,
    })
    const token = await sessionFor(app, 'alex@example.com')
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'web', 'x-divvy-client': '1.1.0' }
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: res.status, json: await res.json().catch(() => null), text: '' }
    }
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
    const groupKey = generateGroupKey()
    const created = await call('POST', '/api/groups', {
      name: 'RENT_SECRET',
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: 'RENT_SECRET' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(keys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    const groupId = created.json.group.id as string
    const recurrenceId = '33333333-3333-4333-8333-333333333333'
    const saved = await call('POST', `/api/groups/${groupId}/recurrences`, {
      description: 'RENT_SECRET',
      frequency: 'monthly',
      startDate: '2026-10-01',
      settlementMinor: 9900,
      payers: [],
      shares: [],
      epoch: 1,
      ciphertext: bytesToBase64(encryptRecord(groupKey, 'recurrence', { description: 'RENT_SECRET', settlementMinor: 9900 }, recordAad({ groupId, recordId: recurrenceId, type: 'recurrence', epoch: 1, version: 1 }))),
    })
    expect(saved.status).toBe(200)
    await repo.tickRecurrences()
    const expenses = await sql.query(`select description, settlement_minor from expenses where group_id = $1`, [groupId])
    expect(expenses).toEqual([])
    const rows = await sql.query<{ description: string; settlement_minor: number }>(`select description, settlement_minor from recurrences where group_id = $1`, [groupId])
    expect(rows[0]).toMatchObject({ description: '', settlement_minor: 0 })
    const dump = JSON.stringify(rows)
    expect(dump).not.toContain('RENT_SECRET')
    expect(dump).not.toContain('9900')
    const csv = await app.request(`/api/groups/${groupId}/export.csv`, { headers })
    expect(csv.status).toBe(400)
    expect(await csv.text()).not.toContain('RENT_SECRET')
  })

  it('still posts a plaintext recurrence when the flag is off', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, {
      now: () => new Date('2026-09-26T15:00:00Z'),
      dev: true,
      rateFor: async () => '1',
      devSigninEmails: null,
      rateLimit: false,
      e2e: false,
    })
    const later = createApp(sql, {
      now: () => new Date('2026-10-01T16:00:00Z'),
      dev: true,
      rateFor: async () => '1',
      devSigninEmails: null,
      rateLimit: false,
      e2e: false,
    })
    const token = await sessionFor(app, 'alex@example.com')
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'ios' }
    const created = await (await app.request('/api/groups', { method: 'POST', headers, body: JSON.stringify({ name: 'Home', currency: 'USD', timezone: 'UTC' }) })).json() as { group: { id: string }; members: { id: string }[] }
    const sam = await (await app.request(`/api/groups/${created.group.id}/people`, { method: 'POST', headers, body: JSON.stringify({ displayName: 'Sam' }) })).json() as { participantId: string }
    const saved = await app.request(`/api/groups/${created.group.id}/recurrences`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        description: 'Rent',
        frequency: 'monthly',
        startDate: '2026-10-01',
        settlementMinor: 1000,
        payers: [{ participantId: created.members[0]!.id, minor: 1000 }],
        shares: [{ participantId: created.members[0]!.id, minor: 500 }, { participantId: sam.participantId, minor: 500 }],
      }),
    })
    expect(saved.status).toBe(200)
    await later.repo.tickRecurrences()
    const expenses = await sql.query<{ description: string }>(`select description from expenses where group_id = $1`, [created.group.id])
    expect(expenses.some((row) => row.description === 'Rent')).toBe(true)
  })
})
