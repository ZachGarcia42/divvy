#!/usr/bin/env node
/**
 * Seed a large plaintext scratch group through the local API.
 * Usage: DIVVY_API=http://localhost:8787 node apps/api/scripts/seed-large-group.mjs
 * Encrypted: DIVVY_SEED_ENCRYPTED=1 DIVVY_API=http://localhost:8787 node apps/api/scripts/seed-large-group.mjs
 * Does not talk to the live host. Requires the tester sign-in path (NODE_ENV unset).
 *
 * Node's fetch sends Sec-Fetch-Mode, which the API treats as a browser and then
 * withholds the tester dev token. This script uses node:http and the native
 * platform header so local sign-in can finish.
 */
import http from 'node:http'
import https from 'node:https'

const api = process.env.DIVVY_API ?? 'http://localhost:8787'
if (/divvy\.mooo\.com/.test(api)) {
  console.error('Refusing to seed the live host.')
  process.exit(1)
}

function call(path, { method = 'GET', token, body } = {}) {
  const url = new URL(path, api)
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const lib = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-divvy-platform': 'ios',
        'x-divvy-client': '1.1.0',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { json = null }
        if (!res.statusCode || res.statusCode >= 400) {
          reject(new Error(`${method} ${path} ${res.statusCode} ${JSON.stringify(json)}`))
          return
        }
        resolve(json)
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const email = 'scratch-alex@example.com'
const started = await call('/api/auth/magic-link', { method: 'POST', body: { email } })
const session = typeof started.devToken === 'string'
  ? await call('/api/auth/verify', { method: 'POST', body: { token: started.devToken } })
  : typeof started.devCode === 'string'
    ? await call('/api/auth/verify-code', { method: 'POST', body: { email, code: started.devCode } })
    : null
if (!session?.token) throw new Error('Tester sign-in did not return a session. Leave NODE_ENV unset and do not send browser fetch headers.')
const token = session.token
const encrypted = process.env.DIVVY_SEED_ENCRYPTED === '1'
let groupId
let ids
if (encrypted) {
  const crypto = await import('../../../packages/crypto/src/index.ts')
  const keys = crypto.generateIdentity()
  const recovery = crypto.generateRecoveryCode()
  const salt = crypto.randomBytes(16)
  await call('/api/e2e/identity', { method: 'POST', token, body: crypto.publicIdentity(keys) })
  await call('/api/e2e/recovery', { method: 'POST', token, body: { salt: crypto.bytesToBase64(salt), wrappedBlob: crypto.bytesToBase64(crypto.wrapIdentity(keys, crypto.wrappingKeyFromRecovery(recovery, salt))) } })
  const groupKey = crypto.generateGroupKey()
  const created = await call('/api/groups', {
    method: 'POST',
    token,
    body: {
      currency: 'USD',
      timezone: 'UTC',
      encrypted: {
        nameCiphertext: crypto.bytesToBase64(crypto.encryptRecord(groupKey, 'group', { name: 'Scratch thousand', emoji: null }, crypto.recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
        envelope: crypto.bytesToBase64(crypto.sealTo(keys.boxPublic, groupKey)),
        epoch: 1,
      },
    },
  })
  groupId = created.group.id
  ids = [created.members[0].id]
  for (let i = 1; i < 50; i++) {
    const name = `Member ${i}`
    const added = await call(`/api/groups/${groupId}/people`, {
      method: 'POST',
      token,
      body: {
        displayName: name,
        epoch: 1,
        nameCiphertext: crypto.bytesToBase64(crypto.encryptRecord(groupKey, 'member', { name }, crypto.recordAad({ groupId, recordId: 'pending', type: 'member', epoch: 1, version: 1 }))),
      },
    })
    ids.push(added.participantId)
  }
  for (let i = 0; i < 1000; i++) {
    const payer = ids[i % ids.length]
    const minor = 1000 + (i % 50)
    const share = Math.floor(minor / ids.length)
    const shares = ids.map((participantId, index) => ({ participantId, minor: index === 0 ? minor - share * (ids.length - 1) : share }))
    const recordId = crypto.bytesToBase64(crypto.randomBytes(16))
    void recordId
    const id = randomUuid()
    await call(`/api/groups/${groupId}/expenses`, {
      method: 'POST',
      token,
      body: {
        id,
        epoch: 1,
        ciphertext: crypto.bytesToBase64(crypto.encryptRecord(groupKey, 'expense', {
          description: `Scratch expense ${i}`,
          date: '2026-10-01',
          settlementMinor: minor,
          payers: [{ participantId: payer, minor }],
          shares,
        }, crypto.recordAad({ groupId, recordId: id, type: 'expense', epoch: 1, version: 1 }))),
      },
    })
  }
} else {
  const created = await call('/api/groups', { method: 'POST', token, body: { name: 'Scratch thousand', currency: 'USD', timezone: 'UTC' } })
  groupId = created.group.id
  ids = [created.members[0].id]
  for (let i = 1; i < 50; i++) {
    const added = await call(`/api/groups/${groupId}/people`, { method: 'POST', token, body: { displayName: `Member ${i}` } })
    ids.push(added.participantId)
  }
  for (let i = 0; i < 1000; i++) {
    const payer = ids[i % ids.length]
    await call(`/api/groups/${groupId}/expenses`, {
      method: 'POST',
      token,
      body: {
        description: `Scratch expense ${i}`,
        date: '2026-10-01',
        originalMinor: 1000 + (i % 50),
        originalCurrency: 'USD',
        payers: [{ participantId: payer, minor: 1000 + (i % 50) }],
        split: { type: 'equal', participantIds: ids },
      },
    })
  }
}
console.log(JSON.stringify({ groupId, members: ids.length, expenses: 1000, encrypted }))

function randomUuid() {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
