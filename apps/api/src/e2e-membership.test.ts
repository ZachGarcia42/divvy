import { describe, expect, it } from 'vitest'
import {
  bytesToBase64,
  encryptRecord,
  generateGroupKey,
  generateIdentity,
  publicIdentity,
  randomBytes,
  recordAad,
  sealTo,
  wrapIdentity,
  wrappingKeyFromPrf,
  generateRecoveryCode,
  wrappingKeyFromRecovery,
} from '@divvy/crypto'
import { createApp } from './app.ts'
import { createMemorySql } from './db.ts'
import { SoftwareAuthenticator } from './e2e-authenticator.ts'
import { sessionFor } from './testkit.ts'

const ORIGIN = 'http://localhost:5173'

async function setup() {
  const sql = await createMemorySql()
  const { app } = createApp(sql, { dev: true, rateFor: async () => '1', devSigninEmails: null, rateLimit: false, webOrigin: ORIGIN, rpId: 'localhost', e2e: true })
  return { sql, app }
}

async function user(app: ReturnType<typeof createApp>['app'], email: string) {
  const token = await sessionFor(app, email)
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'web', 'x-divvy-client': '1.1.0' }
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  const me = await call('GET', '/api/me')
  return { call, userId: me.json.userId as string, participantId: me.json.participantId as string }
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

describe('encrypted membership', () => {
  it('hides the group name on invites, shares the current key, and rotates on removal', async () => {
    const { sql, app } = await setup()
    const alex = await user(app, 'alex@example.com')
    const sam = await user(app, 'sam@example.com')
    const alexKeys = await setupKeys(alex.call)
    const samKeys = await setupKeys(sam.call)
    const groupKey = generateGroupKey()
    const created = await alex.call('POST', '/api/groups', {
      name: 'SECRET_CABIN',
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: 'SECRET_CABIN' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(alexKeys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    const groupId = created.json.group.id as string
    const invited = await alex.call('POST', `/api/groups/${groupId}/people`, { email: 'sam@example.com' })
    expect(invited.status).toBe(200)
    const mail = await sql.query<{ subject: string; body: string }>('select subject, body from outbound_emails')
    expect(JSON.stringify(mail)).not.toContain('SECRET_CABIN')
    const link = await alex.call('POST', `/api/groups/${groupId}/invite-link`)
    const preview = await app.request(`/api/invites/${link.json.token}/preview`)
    expect(await preview.json()).toMatchObject({ groupName: 'a Divvy group' })
    expect((await sam.call('POST', `/api/invites/${link.json.token}/accept`)).status).toBe(200)
    const waiting = await sam.call('GET', `/api/groups/${groupId}`)
    expect(waiting.json.group.envelope).toBeNull()

    const shared = await alex.call('POST', `/api/groups/${groupId}/e2e/envelopes`, {
      epoch: 1,
      envelopes: [{ userId: sam.userId, sealedKey: bytesToBase64(sealTo(samKeys.boxPublic, groupKey)) }],
    })
    expect(shared.status).toBe(200)
    expect((await sam.call('GET', `/api/groups/${groupId}`)).json.group.envelope).toBeTruthy()

    const refused = await alex.call('POST', `/api/groups/${groupId}/members/${sam.participantId}/remove`, {})
    expect(refused.status).toBe(409)
    expect(refused.json.error.code).toBe('ROTATION_REQUIRED')

    const nextKey = generateGroupKey()
    const removed = await alex.call('POST', `/api/groups/${groupId}/members/${sam.participantId}/remove`, {
      epoch: 2,
      envelopes: [{ userId: alex.userId, sealedKey: bytesToBase64(sealTo(alexKeys.boxPublic, nextKey)) }],
    })
    expect(removed.status).toBe(200)
    const stale = await alex.call('POST', `/api/groups/${groupId}/expenses`, {
      epoch: 1,
      ciphertext: bytesToBase64(randomBytes(48)),
    })
    expect(stale.status).toBe(409)
    expect(stale.json.error.code).toBe('STALE_EPOCH')
    expect((await sam.call('GET', `/api/groups/${groupId}`)).status).toBe(403)

    const link2 = await alex.call('POST', `/api/groups/${groupId}/invite-link`)
    expect((await sam.call('POST', `/api/invites/${link2.json.token}/accept`)).status).toBe(200)
    await alex.call('POST', `/api/groups/${groupId}/e2e/envelopes`, {
      epoch: 2,
      envelopes: [{ userId: sam.userId, sealedKey: bytesToBase64(sealTo(samKeys.boxPublic, nextKey)) }],
    })
    const old = await sql.query(`select epoch from e2e_group_envelopes where group_id = $1 and user_id = $2 and epoch = 1`, [groupId, sam.userId])
    expect(old).toEqual([])
    const current = await sam.call('GET', `/api/groups/${groupId}`)
    expect(current.json.group.encryptionEpoch).toBe(2)
  })

  it('still removes a member from a plaintext group without a rotation payload', async () => {
    const sql = await createMemorySql()
    const { app } = createApp(sql, { dev: true, rateFor: async () => '1', devSigninEmails: null, rateLimit: false, e2e: false })
    const alex = await user(app, 'alex@example.com')
    const created = await alex.call('POST', '/api/groups', { name: 'Trip', currency: 'USD', timezone: 'UTC' })
    const added = await alex.call('POST', `/api/groups/${created.json.group.id}/people`, { displayName: 'Sam' })
    const removed = await alex.call('POST', `/api/groups/${created.json.group.id}/members/${added.json.participantId}/remove`, {})
    expect(removed.status).toBe(200)
  })
})
