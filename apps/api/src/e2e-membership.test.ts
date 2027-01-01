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
    expect(waiting.json.pendingWraps).toContain(sam.userId)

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
      envelopes: [
        { userId: sam.userId, epoch: 1, sealedKey: bytesToBase64(sealTo(samKeys.boxPublic, groupKey)) },
        { userId: sam.userId, epoch: 2, sealedKey: bytesToBase64(sealTo(samKeys.boxPublic, nextKey)) },
      ],
    })
    const history = await sql.query<{ epoch: number }>(`select epoch from e2e_group_envelopes where group_id = $1 and user_id = $2 order by epoch`, [groupId, sam.userId])
    expect(history.map((row) => Number(row.epoch))).toEqual([1, 2])
    const current = await sam.call('GET', `/api/groups/${groupId}`)
    expect(current.json.group.encryptionEpoch).toBe(2)
    expect(current.json.group.envelopes.map((row: { epoch: number }) => row.epoch)).toEqual([1, 2])
  })

  it('marks encrypted groups rotation_pending after account deletion and lets a remaining member rotate', async () => {
    const { sql, app } = await setup()
    const alex = await user(app, 'alex@example.com')
    const sam = await user(app, 'sam@example.com')
    const alexKeys = await setupKeys(alex.call)
    const samKeys = await setupKeys(sam.call)
    const groupKey = generateGroupKey()
    const created = await alex.call('POST', '/api/groups', {
      name: 'Cabin',
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: 'Cabin' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(alexKeys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    const groupId = created.json.group.id as string
    const link = await alex.call('POST', `/api/groups/${groupId}/invite-link`)
    await sam.call('POST', `/api/invites/${link.json.token}/accept`)
    await alex.call('POST', `/api/groups/${groupId}/e2e/envelopes`, {
      epoch: 1,
      envelopes: [{ userId: sam.userId, sealedKey: bytesToBase64(sealTo(samKeys.boxPublic, groupKey)) }],
    })
    expect((await sam.call('POST', '/api/me/delete', {})).status).toBe(200)
    const pending = await sql.query<{ rotation_pending: boolean }>(`select rotation_pending from groups where id = $1`, [groupId])
    expect(pending[0]?.rotation_pending).toBe(true)
    const blocked = await alex.call('POST', `/api/groups/${groupId}/expenses`, { epoch: 1, ciphertext: bytesToBase64(randomBytes(48)) })
    expect(blocked.status).toBe(409)
    expect(blocked.json.error.code).toBe('ROTATION_REQUIRED')
    const opened = await alex.call('GET', `/api/groups/${groupId}`)
    expect(opened.json.group.rotationPending).toBe(true)
    const nextKey = generateGroupKey()
    const rotated = await alex.call('POST', `/api/groups/${groupId}/e2e/rotate`, {
      epoch: 2,
      envelopes: [{ userId: alex.userId, sealedKey: bytesToBase64(sealTo(alexKeys.boxPublic, nextKey)) }],
    })
    expect(rotated.status).toBe(200)
    const cleared = await sql.query<{ rotation_pending: boolean; encryption_epoch: number }>(`select rotation_pending, encryption_epoch from groups where id = $1`, [groupId])
    expect(cleared[0]).toMatchObject({ rotation_pending: false, encryption_epoch: 2 })
  })

  it('leaves the member and epoch unchanged when rotation includes the removed member', async () => {
    const { sql, app } = await setup()
    const alex = await user(app, 'alex@example.com')
    const sam = await user(app, 'sam@example.com')
    const alexKeys = await setupKeys(alex.call)
    const samKeys = await setupKeys(sam.call)
    const groupKey = generateGroupKey()
    const created = await alex.call('POST', '/api/groups', {
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: bytesToBase64(encryptRecord(groupKey, 'group', { name: 'Cabin' }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: bytesToBase64(sealTo(alexKeys.boxPublic, groupKey)),
        epoch: 1,
      },
    })
    const groupId = created.json.group.id as string
    const link = await alex.call('POST', `/api/groups/${groupId}/invite-link`)
    await sam.call('POST', `/api/invites/${link.json.token}/accept`)
    await alex.call('POST', `/api/groups/${groupId}/e2e/envelopes`, {
      epoch: 1,
      envelopes: [{ userId: sam.userId, sealedKey: bytesToBase64(sealTo(samKeys.boxPublic, groupKey)) }],
    })
    const nextKey = generateGroupKey()
    const refused = await alex.call('POST', `/api/groups/${groupId}/members/${sam.participantId}/remove`, {
      epoch: 2,
      envelopes: [
        { userId: alex.userId, sealedKey: bytesToBase64(sealTo(alexKeys.boxPublic, nextKey)) },
        { userId: sam.userId, sealedKey: bytesToBase64(sealTo(samKeys.boxPublic, nextKey)) },
      ],
    })
    expect(refused.status).toBe(400)
    expect(refused.json.error.code).toBe('BAD_WRAP')
    const membership = await sql.query<{ removed_at: string | null }>(
      `select removed_at from memberships where group_id = $1 and participant_id = $2`,
      [groupId, sam.participantId],
    )
    expect(membership[0]?.removed_at ?? null).toBeNull()
    const epoch = await sql.query<{ encryption_epoch: number }>(`select encryption_epoch from groups where id = $1`, [groupId])
    expect(Number(epoch[0]?.encryption_epoch)).toBe(1)
    expect((await sam.call('GET', `/api/groups/${groupId}`)).status).toBe(200)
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
