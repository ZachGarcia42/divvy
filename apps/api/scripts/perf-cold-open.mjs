#!/usr/bin/env node
/**
 * Cold-open timing for an encrypted group in headless Chrome.
 * Usage:
 *   DIVVY_PERF_URL=http://127.0.0.1:8792 npx tsx apps/api/scripts/perf-cold-open.mjs
 * Existing group:
 *   DIVVY_PERF_URL=https://divvy-scratch.mooo.com DIVVY_PERF_GROUP_ID=... DIVVY_PERF_TOKEN=... DIVVY_PERF_RECOVERY=... npx tsx apps/api/scripts/perf-cold-open.mjs
 * Opens the group 5 times in fresh browser contexts and prints median and p95.
 * Does not print the token, recovery code, or response bodies.
 */
import http from 'node:http'
import https from 'node:https'
import { chromium } from 'playwright'

const base = process.env.DIVVY_PERF_URL ?? 'http://127.0.0.1:8792'
if (/divvy\.mooo\.com/.test(base) && !/divvy-scratch\.mooo\.com/.test(base)) {
  console.error('Refusing to measure the live host.')
  process.exit(1)
}

function call(path, { method = 'GET', token, body } = {}) {
  const url = new URL(path, base)
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http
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
        const json = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')
        if (!res.statusCode || res.statusCode >= 400) reject(new Error(`${method} ${path} ${res.statusCode}`))
        else resolve(json)
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function uuid() {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const existingGroup = process.env.DIVVY_PERF_GROUP_ID
const existingToken = process.env.DIVVY_PERF_TOKEN
const existingRecovery = process.env.DIVVY_PERF_RECOVERY
if (existingGroup && (!existingToken || !existingRecovery)) {
  console.error('Existing-group mode needs DIVVY_PERF_GROUP_ID, DIVVY_PERF_TOKEN, and DIVVY_PERF_RECOVERY.')
  process.exit(1)
}

let token = existingToken ?? ''
let recovery = existingRecovery ?? ''
let groupId = existingGroup ?? ''
if (!existingGroup) {
const email = `perf-${Date.now()}@example.com`
const started = await call('/api/auth/magic-link', { method: 'POST', body: { email } })
const session = typeof started.devToken === 'string'
  ? await call('/api/auth/verify', { method: 'POST', body: { token: started.devToken } })
  : await call('/api/auth/verify-code', { method: 'POST', body: { email, code: started.devCode } })
token = session.token
const crypto = await import('../../../packages/crypto/src/index.ts')
const keys = crypto.generateIdentity()
recovery = crypto.generateRecoveryCode()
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
      nameCiphertext: crypto.bytesToBase64(crypto.encryptRecord(groupKey, 'group', { name: 'Perf thousand', emoji: null }, crypto.recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: 1, version: 1 }))),
      envelope: crypto.bytesToBase64(crypto.sealTo(keys.boxPublic, groupKey)),
      epoch: 1,
    },
  },
})
groupId = created.group.id
const ids = [created.members[0].id]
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
  const id = uuid()
  await call(`/api/groups/${groupId}/expenses`, {
    method: 'POST',
    token,
    body: {
      id,
      epoch: 1,
      ciphertext: crypto.bytesToBase64(crypto.encryptRecord(groupKey, 'expense', {
        description: `Perf expense ${i}`,
        date: '2026-10-01',
        settlementMinor: minor,
        payers: [{ participantId: payer, name: '', minor }],
        shares,
      }, crypto.recordAad({ groupId, recordId: id, type: 'expense', epoch: 1, version: 1 }))),
    },
  })
}
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/local/bin/google-chrome', headless: true })

async function signIn(page) {
  await page.goto(`${base}/app/`, { waitUntil: 'domcontentloaded' })
  await page.getByText(/Skip|Unlock encryption/).first().waitFor({ timeout: 30000 })
  const skip = page.getByText('Skip', { exact: true })
  if (await skip.count()) await skip.click()
  await page.getByTestId('e2e-unlock').waitFor({ timeout: 30000 })
  await page.getByTestId('e2e-unlock-recovery').fill(recovery)
  await page.getByTestId('e2e-unlock-recovery-go').click()
  try {
    await page.getByTestId(`group-${groupId}`).waitFor({ timeout: 30000 })
  } catch (error) {
    throw error
  }
}

async function openOnce(page) {
  const group = page.getByTestId(`group-${groupId}`)
  await group.waitFor({ timeout: 30000 })
  await page.evaluate(() => {
    globalThis.__divvyClick = 0
    document.addEventListener('click', () => { globalThis.__divvyClick = performance.now() }, { capture: true, once: true })
  })
  await group.click()
  await page.locator('[data-testid="group-balance"], [data-testid="balances-loading"]').first().waitFor({ timeout: 30000 })
  if (!(await page.locator('[data-testid^="expense-"]').count())) await page.locator('[data-testid^="expense-"]').first().waitFor({ timeout: 30000 })
  const openMs = await page.evaluate(() => {
    return Math.round(performance.now() - (globalThis.__divvyClick || performance.now()))
  })
  await page.getByTestId('group-balance').waitFor({ timeout: 30000 }).catch(() => undefined)
  await page.waitForFunction(() => globalThis.__divvyOpen && globalThis.__divvyOpen.verified === true, null, { timeout: 30000 }).catch(() => undefined)
  const settleMs = await page.evaluate(() => Math.round(performance.now() - (globalThis.__divvyClick || performance.now())))
  const marks = await page.evaluate(() => globalThis.__divvyOpen ?? null)
  return { openMs, settleMs, marks }
}

function summary(samples) {
  const ordered = samples.map((row) => row.openMs).sort((a, b) => a - b)
  const settle = samples.map((row) => row.settleMs).sort((a, b) => a - b)
  return { runs: samples, median: ordered[2], p95: ordered[4], settleMedian: settle[2], settleP95: settle[4] }
}

const cold = []
for (let run = 0; run < 5; run++) {
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.addInitScript((sessionToken) => { localStorage.setItem('divvy.session', sessionToken) }, token)
  await signIn(page)
  cold.push(await openOnce(page))
  await context.close()
}

const warmContext = await browser.newContext()
const warmPage = await warmContext.newPage()
await warmPage.addInitScript((sessionToken) => { localStorage.setItem('divvy.session', sessionToken) }, token)
await signIn(warmPage)
await openOnce(warmPage)
await warmPage.getByTestId('back-to-groups').click()
const warm = []
for (let run = 0; run < 5; run++) {
  warm.push(await openOnce(warmPage))
  await warmPage.getByTestId('back-to-groups').click()
}
await warmContext.close()
await browser.close()
console.log(JSON.stringify({ groupId, cold: summary(cold), warm: summary(warm) }))
