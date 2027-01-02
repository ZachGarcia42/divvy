#!/usr/bin/env node
/**
 * Times the main API endpoints on a large group (50 members, 1,000 expenses split 50 ways).
 * Usage: DIVVY_API=http://127.0.0.1:8787 node apps/api/scripts/bench-api.mjs [runs]
 * Seeds the group on first use. Local servers with dev sign-in only; it writes data, so use a scratch database.
 * JSON=1 prints JSON.
 */
import http from 'node:http'

const api = process.env.DIVVY_API ?? 'http://127.0.0.1:8787'
const host = new URL(api).hostname
if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
  console.error('Refusing to benchmark a non-local host.')
  process.exit(1)
}
const runs = Number(process.argv[2] ?? 7)
const agent = new http.Agent({ keepAlive: true })
let token

function call(path, method = 'GET', body) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const req = http.request(new URL(path, api), {
      method, agent,
      headers: {
        'content-type': 'application/json', 'x-divvy-platform': 'ios',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const ms = performance.now() - started
        const buf = Buffer.concat(chunks)
        if (res.statusCode >= 400) return reject(new Error(`${method} ${path} ${res.statusCode} ${buf.toString().slice(0, 200)}`))
        let json = null
        try { json = JSON.parse(buf.toString()) } catch {}
        resolve({ ms, bytes: buf.length, json })
      })
    })
    req.on('error', reject)
    if (payload) req.end(payload); else req.end()
  })
}

const started = await call('/api/auth/magic-link', 'POST', { email: 'scratch-alex@example.com' })
token = (await call('/api/auth/verify', 'POST', { token: started.json.devToken })).json.token
async function seed() {
  const created = (await call('/api/groups', 'POST', { name: 'Scratch thousand', currency: 'USD', timezone: 'UTC' })).json
  const members = [created.members[0].id]
  for (let i = 1; i < 50; i++) members.push((await call(`/api/groups/${created.group.id}/people`, 'POST', { displayName: `Member ${i}` })).json.participantId)
  for (let i = 0; i < 1000; i++) {
    const minor = 1000 + (i % 50)
    await call(`/api/groups/${created.group.id}/expenses`, 'POST', {
      description: `Scratch expense ${i}`, date: '2026-10-01', originalMinor: minor, originalCurrency: 'USD',
      payers: [{ participantId: members[i % members.length], minor }], split: { type: 'equal', participantIds: members },
    })
  }
  return created.group
}
const home = (await call('/api/home')).json
const group = home.groups.find((g) => g.name === 'Scratch thousand') ?? await seed()
const g = `/api/groups/${group.id}`
const detail = (await call(g)).json
const me = detail.yourParticipantId
const ids = detail.members.map((m) => m.id)
const other = ids.find((id) => id !== me)
const expense = detail.expenses[0].id

const results = {}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] }
async function time(name, fn, n = runs) {
  await fn(-1)
  const samples = []
  let bytes = 0
  for (let i = 0; i < n; i++) { const r = await fn(i); samples.push(r.ms); bytes = r.bytes }
  results[name] = { medianMs: +median(samples).toFixed(1), maxMs: +Math.max(...samples).toFixed(1), bytes }
  if (!process.env.JSON) console.log(`${name.padEnd(34)} ${median(samples).toFixed(1).padStart(9)} ms  ${(bytes / 1024).toFixed(1).padStart(9)} KiB`)
}
const get = (name, path) => time(name, () => call(path))

await get('GET /api/me', '/api/me')
await get('GET /api/home', '/api/home')
await get('GET /api/groups/:id', g)
await get('GET .../expenses/:id', `${g}/expenses/${expense}`)
await get('GET /api/feed', '/api/feed')
await get('GET /api/feed/sections', '/api/feed/sections')
await get('GET .../activity', `${g}/activity`)
await get('GET .../charts', `${g}/charts?from=0001-01-01&to=9999-12-31`)
await get('GET /api/me/charts', '/api/me/charts')
await get('GET /api/people/:id', `/api/people/${other}`)
await get('GET /api/search (no match)', '/api/search?q=zzzz')
await get('GET /api/notifications', '/api/notifications')
await get('GET .../export.csv', `${g}/export.csv`)

let made, version
const body = { description: 'Bench', date: '2026-10-01', originalMinor: 5000, originalCurrency: 'USD', payers: [{ participantId: me, minor: 5000 }], split: { type: 'equal', participantIds: ids } }
const w = { create: [], edit: [], del: [], settle: [] }
for (let i = 0; i < Math.min(runs, 5); i++) {
  const c = await call(`${g}/expenses`, 'POST', body); made = c.json.id; version = 1; w.create.push(c.ms)
  w.edit.push((await call(`${g}/expenses/${made}`, 'PATCH', { version: version++, description: 'Bench 2' })).ms)
  w.del.push((await call(`${g}/expenses/${made}?version=${version}`, 'DELETE')).ms)
  const s = await call(`${g}/settlements`, 'POST', { fromId: me, toId: other, minor: 100 }); w.settle.push(s.ms)
  await call(`${g}/settlements/${s.json.id}`, 'DELETE')
}
for (const [k, name] of [['create', 'POST .../expenses'], ['edit', 'PATCH .../expenses/:id'], ['del', 'DELETE .../expenses/:id'], ['settle', 'POST .../settlements']]) {
  results[name] = { medianMs: +median(w[k]).toFixed(1), maxMs: +Math.max(...w[k]).toFixed(1) }
  if (!process.env.JSON) console.log(`${name.padEnd(34)} ${median(w[k]).toFixed(1).padStart(9)} ms`)
}
if (process.env.JSON) console.log(JSON.stringify(results, null, 1))
agent.destroy()
