#!/usr/bin/env node
/**
 * Seed a large plaintext scratch group through the local API.
 * Usage: DIVVY_API=http://localhost:8787 node apps/api/scripts/seed-large-group.mjs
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
const created = await call('/api/groups', { method: 'POST', token, body: { name: 'Scratch thousand', currency: 'USD', timezone: 'UTC' } })
const groupId = created.group.id
const ids = [created.members[0].id]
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
console.log(JSON.stringify({ groupId, members: ids.length, expenses: 1000 }))
