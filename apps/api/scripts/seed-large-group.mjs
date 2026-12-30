#!/usr/bin/env node
/**
 * Seed a large plaintext scratch group through the local API.
 * Usage: DIVVY_API=http://localhost:8787 node apps/api/scripts/seed-large-group.mjs
 * Does not talk to the live host. Requires the tester sign-in path (NODE_ENV unset).
 */
const api = process.env.DIVVY_API ?? 'http://localhost:8787'
if (/divvy\.mooo\.com/.test(api)) {
  console.error('Refusing to seed the live host.')
  process.exit(1)
}

async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-divvy-platform': 'ios',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${JSON.stringify(json)}`)
  return json
}

const started = await call('/api/auth/magic-link', { method: 'POST', body: { email: 'scratch-alex@example.com' } })
const session = await call('/api/auth/verify', { method: 'POST', body: { token: started.devToken } })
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
