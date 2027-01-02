import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { createMemorySql } from './db.ts'
import { createVerifier, type IdTokenVerifier } from './oauth.ts'

const NOW = new Date('2026-10-25T15:00:00Z')
const AUD = 'web.apps.googleusercontent.com'
const EXP = Math.floor(NOW.getTime() / 1000) + 3600
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
let verify: IdTokenVerifier
let sign: (n: number) => Promise<string>

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }] })
  verify = createVerifier('google', [AUD], { keys, now: () => NOW })
  sign = (n) => new SignJWT({ sub: 'g-1', email: 'alex@gmail.com', email_verified: true, n })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer('https://accounts.google.com')
    .setAudience(AUD)
    .setExpirationTime(EXP)
    .sign(privateKey)
})

/** Other spellings of the same signature: padding, a flipped unused bit, inserted whitespace. */
const reencoded = (token: string) => [
  `${token}==`,
  token.slice(0, -1) + ALPHABET[ALPHABET.indexOf(token.at(-1)!) ^ 1],
  `${token.slice(0, -10)} ${token.slice(-10)}`,
]

describe('ID token replay without jti', () => {
  it('refuses re-encoded signatures and still accepts distinct tokens', async () => {
    const sql = await createMemorySql()
    const signInWith = (google: IdTokenVerifier) => {
      const { app } = createApp(sql, {
        now: () => NOW, dev: true, rateFor: async () => '1', devSigninEmails: null,
        googleClientIds: AUD, verifiers: { google }, authLog: () => {},
      })
      return async (idToken: string) => (await app.request('/api/auth/google', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken, platform: 'web' }),
      })).status
    }

    // A verifier that ignores the signature segment shows the replay key alone stops re-encodings.
    const token = await sign(1)
    const lenient = signInWith((given) => verify(given.startsWith(token.slice(0, -10)) ? token : given))
    expect(await lenient(token)).toBe(200)
    for (const variant of reencoded(token)) expect(await lenient(variant), variant.slice(-12)).toBe(401)
    expect(await lenient(await sign(2))).toBe(200)

    // Test doubles may take opaque strings; each one is its own token.
    const opaque = signInWith(async () => ({ provider: 'google', sub: 'g-1', email: 'alex@gmail.com', emailVerified: true, name: null, exp: EXP }))
    for (const given of ['first', 'second', 'third.a', 'third.b']) {
      expect(await opaque(given), given).toBe(200)
      expect(await opaque(given), given).toBe(401)
    }
  })

  it('rejects non-canonical base64url in the verifier', async () => {
    const token = await sign(3)
    await expect(verify(token)).resolves.toMatchObject({ sub: 'g-1', jti: null })
    for (const variant of reencoded(token)) await expect(verify(variant), variant.slice(-12)).rejects.toMatchObject({ code: 'BAD_TOKEN' })
  })
})
