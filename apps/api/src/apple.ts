import { importPKCS8, SignJWT } from 'jose'
import { LedgerError } from '@divvy/domain'

export const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token'
export const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke'

export type AppleRevokeConfig = {
  teamId: string
  keyId: string
  privateKey: string
  /** Native bundle id (iOS authorization codes). */
  clientId: string
  /** Web Services ID, when the code came from Apple JS. */
  webClientId?: string | null
  webRedirectUri?: string | null
}

export type AppleRevoker = (input: { code: string; platform: 'ios' | 'android' | 'web' }) => Promise<void>

const pem = (raw: string) => raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw

export async function appleClientSecret(config: AppleRevokeConfig, clientId: string, now = new Date()) {
  const key = await importPKCS8(pem(config.privateKey), 'ES256')
  const iat = Math.floor(now.getTime() / 1000)
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: config.keyId })
    .setIssuer(config.teamId)
    .setIssuedAt(iat)
    .setExpirationTime(iat + 60 * 5)
    .setAudience('https://appleid.apple.com')
    .setSubject(clientId)
    .sign(key)
}

async function appleForm(fetchImpl: typeof fetch, url: string, body: Record<string, string>) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try { json = text ? JSON.parse(text) as Record<string, unknown> : {} } catch { json = {} }
  return { ok: res.ok, status: res.status, json, text }
}

/**
 * Exchange a fresh Sign in with Apple authorization code, then revoke the resulting token.
 * Apple requires this when an account that used Sign in with Apple is deleted.
 */
export function createAppleRevoker(config: AppleRevokeConfig, fetchImpl: typeof fetch = fetch, now: () => Date = () => new Date()): AppleRevoker {
  return async ({ code, platform }) => {
    const clientId = platform === 'web' ? (config.webClientId || config.clientId) : config.clientId
    const secret = await appleClientSecret(config, clientId, now())
    const tokenBody: Record<string, string> = {
      client_id: clientId,
      client_secret: secret,
      code,
      grant_type: 'authorization_code',
    }
    if (platform === 'web' && config.webRedirectUri) tokenBody.redirect_uri = config.webRedirectUri
    const exchanged = await appleForm(fetchImpl, APPLE_TOKEN_URL, tokenBody)
    const refresh = typeof exchanged.json.refresh_token === 'string' ? exchanged.json.refresh_token : null
    const access = typeof exchanged.json.access_token === 'string' ? exchanged.json.access_token : null
    const token = refresh ?? access
    if (!exchanged.ok || !token) {
      throw new LedgerError('APPLE_REVOKE_FAILED', 'Apple couldn’t confirm the deletion. Try again.')
    }
    const revoked = await appleForm(fetchImpl, APPLE_REVOKE_URL, {
      client_id: clientId,
      client_secret: secret,
      token,
      token_type_hint: refresh ? 'refresh_token' : 'access_token',
    })
    if (!revoked.ok) throw new LedgerError('APPLE_REVOKE_FAILED', 'Apple couldn’t confirm the deletion. Try again.')
  }
}

export function appleRevokeConfigFromEnv(env: Record<string, string | undefined> = process.env): AppleRevokeConfig | null {
  const teamId = env.APPLE_TEAM_ID?.trim()
  const keyId = env.APPLE_KEY_ID?.trim()
  const privateKey = env.APPLE_PRIVATE_KEY?.trim()
  const ids = (env.APPLE_CLIENT_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean)
  const webIds = (env.APPLE_WEB_CLIENT_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean)
  const clientId = ids.find((id) => !webIds.includes(id)) ?? ids[0]
  if (!teamId || !keyId || !privateKey || !clientId) return null
  return {
    teamId,
    keyId,
    privateKey,
    clientId,
    webClientId: webIds[0] ?? null,
    webRedirectUri: env.APPLE_WEB_REDIRECT_URI?.trim() || env.EXPO_PUBLIC_APPLE_WEB_REDIRECT_URI?.trim() || null,
  }
}
