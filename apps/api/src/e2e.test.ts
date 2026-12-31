import { describe, expect, it } from 'vitest'
import {
  bytesToBase64,
  generateIdentity,
  generateRecoveryCode,
  publicIdentity,
  randomBytes,
  unwrapIdentity,
  wrapIdentity,
  wrappingKeyFromPrf,
  wrappingKeyFromRecovery,
} from '@divvy/crypto'
import { createApp } from './app.ts'
import { createMemorySql } from './db.ts'
import { SoftwareAuthenticator } from './e2e-authenticator.ts'
import { sessionFor } from './testkit.ts'

const ORIGIN = 'http://localhost:5173'

async function setup(e2e = true) {
  const sql = await createMemorySql()
  const { app } = createApp(sql, {
    dev: true,
    rateFor: async () => '1',
    devSigninEmails: null,
    rateLimit: false,
    webOrigin: ORIGIN,
    rpId: 'localhost',
    e2e,
  })
  return { sql, app }
}

async function authed(app: ReturnType<typeof createApp>['app'], email: string) {
  const token = await sessionFor(app, email)
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-divvy-platform': 'web', origin: ORIGIN }
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const json = await res.json().catch(() => null)
    return { status: res.status, json, headers: res.headers }
  }
  return { token, call }
}

async function registerKeys(call: Awaited<ReturnType<typeof authed>>['call'], prf = randomBytes(32)) {
  const options = await call('POST', '/api/e2e/passkey/register/options')
  expect(options.status).toBe(200)
  expect(options.json.authenticatorSelection.userVerification).toBe('required')
  const authenticator = new SoftwareAuthenticator()
  const response = await authenticator.register(options.json.challenge, ORIGIN, 'localhost')
  const keys = generateIdentity()
  const wrap = wrappingKeyFromPrf(prf)
  const recovery = generateRecoveryCode()
  const salt = bytesToBase64(randomBytes(16))
  const finished = await call('POST', '/api/e2e/passkey/register', {
    response,
    wrappedBlob: bytesToBase64(wrapIdentity(keys, wrap)),
    recovery: { salt, wrappedBlob: bytesToBase64(wrapIdentity(keys, wrappingKeyFromRecovery(recovery, Uint8Array.from(Buffer.from(salt, 'base64'))))) },
    publicKey: publicIdentity(keys),
  })
  return { finished, keys, prf, recovery, salt, authenticator, wrap }
}

describe('e2e flag off', () => {
  it('hides encryption routes and leaves group creation unchanged', async () => {
    const { app } = await setup(false)
    const { call } = await authed(app, 'alex@example.com')
    expect((await call('GET', '/api/e2e/status')).status).toBe(404)
    const created = await call('POST', '/api/groups', { name: 'Trip', currency: 'USD', timezone: 'UTC' })
    expect(created.status).toBe(200)
    expect(created.json.group.name).toBe('Trip')
    expect(await (await app.request('/api/config')).json()).toMatchObject({ e2e: false })
  })
})

describe('passkey registration, unlock, recovery', () => {
  it('registers a passkey wrap, requires a recovery code, and unlocks the same blob', async () => {
    const { sql, app } = await setup(true)
    const { call } = await authed(app, 'alex@example.com')
    const registered = await registerKeys(call)
    expect(registered.finished.status).toBe(200)
    expect(registered.finished.json.hasIdentity).toBe(true)
    expect(registered.finished.json.hasRecovery).toBe(true)

    const unlockOpts = await call('POST', '/api/e2e/passkey/unlock/options')
    expect(unlockOpts.json.userVerification).toBe('required')
    const assertion = await registered.authenticator.assert(unlockOpts.json.challenge, ORIGIN, 'localhost')
    const unlocked = await call('POST', '/api/e2e/passkey/unlock', { response: assertion })
    expect(unlocked.status).toBe(200)
    const opened = unwrapIdentity(Uint8Array.from(Buffer.from(unlocked.json.wrappedBlob, 'base64')), wrappingKeyFromPrf(registered.prf))
    expect(opened.boxPublic).toEqual(registered.keys.boxPublic)

    const recovery = await call('GET', '/api/e2e/recovery')
    expect(recovery.status).toBe(200)
    const fromRecovery = unwrapIdentity(
      Uint8Array.from(Buffer.from(recovery.json.wrappedBlob, 'base64')),
      wrappingKeyFromRecovery(registered.recovery, Uint8Array.from(Buffer.from(recovery.json.salt, 'base64'))),
    )
    expect(fromRecovery.signPublic).toEqual(registered.keys.signPublic)

    const dump = JSON.stringify(await sql.query(`select wrapped_blob, salt from e2e_key_wraps`))
    expect(dump).not.toContain(Buffer.from(registered.keys.boxSecret).toString('base64'))
    expect(dump).not.toContain(registered.recovery.replace(/-/g, ''))
  })

  it('refuses setup without a recovery wrap and stores no passkey or identity', async () => {
    const { app, sql } = await setup(true)
    const { call } = await authed(app, 'alex@example.com')
    const options = await call('POST', '/api/e2e/passkey/register/options')
    const authenticator = new SoftwareAuthenticator()
    const response = await authenticator.register(options.json.challenge, ORIGIN, 'localhost')
    const keys = generateIdentity()
    const finished = await call('POST', '/api/e2e/passkey/register', {
      response,
      wrappedBlob: bytesToBase64(wrapIdentity(keys, wrappingKeyFromPrf(randomBytes(32)))),
      publicKey: publicIdentity(keys),
    })
    expect(finished.status).toBe(400)
    expect(finished.json.error.code).toBe('RECOVERY_REQUIRED')
    expect(await sql.query('select credential_id from e2e_passkeys')).toEqual([])
    expect(await sql.query('select user_id from e2e_identity_keys')).toEqual([])
    expect(await sql.query('select id from e2e_key_wraps')).toEqual([])
  })

  it('removes a passkey and warns through status when one unlock method remains', async () => {
    const { app, sql } = await setup(true)
    const { call } = await authed(app, 'alex@example.com')
    await registerKeys(call)
    const before = await call('GET', '/api/e2e/status')
    expect(before.json.passkeys).toHaveLength(1)
    const removed = await call('DELETE', `/api/e2e/passkey/${encodeURIComponent(before.json.passkeys[0].credentialId)}`)
    expect(removed.status).toBe(200)
    expect(removed.json.passkeys).toHaveLength(0)
    expect(removed.json.hasRecovery).toBe(true)
    expect(await sql.query('select credential_id from e2e_passkeys')).toEqual([])
  })

  it('raises the recovery rate limit only outside production', async () => {
    const { recoveryAttemptLimit } = await import('./e2e.ts')
    expect(recoveryAttemptLimit({})).toBe(5)
    expect(recoveryAttemptLimit({ E2E_RECOVERY_RATE_LIMIT: '40' })).toBe(40)
    expect(recoveryAttemptLimit({ NODE_ENV: 'production', E2E_RECOVERY_RATE_LIMIT: '40' })).toBe(5)
  })

  it('rate-limits recovery blob fetches per user', async () => {
    const { app } = await setup(true)
    const { call } = await authed(app, 'alex@example.com')
    await registerKeys(call)
    for (let i = 0; i < 5; i++) expect((await call('GET', '/api/e2e/recovery')).status).toBe(200)
    const blocked = await call('GET', '/api/e2e/recovery')
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.code).toBe('RATE_LIMITED')
  })

  it('stores an optional passphrase wrap separately from the recovery wrap', async () => {
    const { app } = await setup(true)
    const { call } = await authed(app, 'alex@example.com')
    await registerKeys(call)
    const saved = await call('POST', '/api/e2e/passphrase', { salt: bytesToBase64(randomBytes(16)), wrappedBlob: bytesToBase64(randomBytes(80)) })
    expect(saved.status).toBe(200)
    const fetched = await call('GET', '/api/e2e/passphrase')
    expect(fetched.status).toBe(200)
    expect(fetched.json.wrappedBlob).toBeTruthy()
    const status = await call('GET', '/api/e2e/status')
    expect(status.json.hasPassphrase).toBe(true)
    expect(status.json.hasRecovery).toBe(true)
  })

  it('does not return another user recovery blob', async () => {
    const { app } = await setup(true)
    const alex = await authed(app, 'alex@example.com')
    await registerKeys(alex.call)
    const sam = await authed(app, 'sam@example.com')
    expect((await sam.call('GET', '/api/e2e/recovery')).status).toBe(404)
  })
})

describe('well-known passkey association files', () => {
  it('serves AASA and assetlinks on explicit routes even though dotfiles are otherwise refused', async () => {
    const { app } = await setup(false)
    const aasa = await app.request('/.well-known/apple-app-site-association')
    expect(aasa.status).toBe(200)
    expect(await aasa.json()).toEqual({ webcredentials: { apps: ['5E845TX3E6.app.divvy.ledger'] } })
    const links = await app.request('/.well-known/assetlinks.json')
    expect(links.status).toBe(200)
    const body = await links.json() as { target: { package_name: string; sha256_cert_fingerprints: string[] } }[]
    expect(body[0]?.target.package_name).toBe('app.divvy.ledger')
    expect(body[0]?.target.sha256_cert_fingerprints).toEqual([])
    expect((await app.request('/.well-known/other')).status).toBe(404)
  })

  it('reads scratch RP, Apple app ids, Android package and cert list from env', async () => {
    const { appleAppSiteAssociation, androidAssetLinks, passkeyRpId } = await import('./well-known.ts')
    const env = {
      E2E_RP_ID: 'scratch.example.test',
      E2E_AASA_APPS: 'TEAMID1234.app.divvy.scratch,TEAMID1234.app.divvy.ledger',
      E2E_ANDROID_PACKAGE: 'app.divvy.scratch',
      ANDROID_SHA256_CERTS: 'AA:BB, CC:DD',
    }
    expect(passkeyRpId(env, 'https://divvy.mooo.com')).toBe('scratch.example.test')
    expect(appleAppSiteAssociation(env).webcredentials.apps).toEqual(['TEAMID1234.app.divvy.scratch', 'TEAMID1234.app.divvy.ledger'])
    expect(androidAssetLinks(env)[0]?.target).toMatchObject({
      package_name: 'app.divvy.scratch',
      sha256_cert_fingerprints: ['AA:BB', 'CC:DD'],
    })
  })
})

describe('device linking fallback', () => {
  it('stores only a sealed blob for QR linking', async () => {
    const { sql, app } = await setup(true)
    const { call } = await authed(app, 'alex@example.com')
    const registered = await registerKeys(call)
    const started = await call('POST', '/api/e2e/link/start', { ephemeralPublic: bytesToBase64(randomBytes(32)) })
    expect(started.status).toBe(200)
    const sealed = bytesToBase64(randomBytes(80))
    expect((await call('POST', `/api/e2e/link/${started.json.id}`, { sealedBlob: sealed })).status).toBe(200)
    const status = await call('GET', `/api/e2e/link/${started.json.id}`)
    expect(status.json.sealedBlob).toBe(sealed)
    const dump = JSON.stringify(await sql.query(`select * from e2e_device_links`))
    expect(dump).not.toContain(Buffer.from(registered.keys.boxSecret).toString('hex'))
  })
})
