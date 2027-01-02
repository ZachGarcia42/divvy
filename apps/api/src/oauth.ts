import { LedgerError } from '@divvy/domain'
import { createHash } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'

export type Provider = 'google' | 'apple'
export type VerifiedIdentity = {
  provider: Provider; sub: string; email: string | null; emailVerified: boolean; name: string | null
  /** Token claims used for nonce, per-platform aud and linking checks (optional so test doubles stay small). */
  nonce?: string | null; aud?: string | null; azp?: string | null; hd?: string | null
  /** Expiry (unix seconds) and jti, used to remember the token until it expires so it can't be replayed. */
  exp?: number | null; jti?: string | null
}

/** Apple's convention, used for every provider: the client hands sha256(raw nonce) as hex to the provider, sends raw to us. */
export const hashNonce = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('hex')

/** True when every segment is unpadded base64url with no stray characters or unused bits set. */
const isCanonicalJwt = (token: string) => {
  const parts = token.split('.')
  return parts.length === 3 && parts.every((part) => part !== '' && Buffer.from(part, 'base64url').toString('base64url') === part)
}

/** Google may auto-link by email only when Google owns the address: @gmail.com or a Workspace (hd) account. */
export const isGmail = (email: string | null | undefined) =>
  !!email && (email.toLowerCase().endsWith('@gmail.com') || email.toLowerCase().endsWith('@googlemail.com'))
export const googleMayLink = (identity: Pick<VerifiedIdentity, 'email' | 'hd'>) =>
  isGmail(identity.email) || (!!identity.hd && !!identity.email?.toLowerCase().endsWith(`@${identity.hd.toLowerCase()}`))
/** Apple private-relay addresses never auto-link (known limitation: invites to the real email won't attach). */
export const isPrivateRelay = (email: string | null) => !!email?.endsWith('@privaterelay.appleid.com')
/**
 * Apple may auto-link by email only when Apple says the address is verified (`true` or `"true"`)
 * and it is not a Hide My Email relay. Missing / false / `"false"` never links.
 */
export const appleMayLink = (identity: Pick<VerifiedIdentity, 'email' | 'emailVerified'>) =>
  identity.emailVerified === true && !!identity.email && !isPrivateRelay(identity.email)

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
export const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys'
const ISSUERS: Record<Provider, string[]> = {
  google: ['accounts.google.com', 'https://accounts.google.com'],
  apple: ['https://appleid.apple.com'],
}

export const parseClientIds = (raw: string | string[] | null | undefined) =>
  raw == null ? [] : (Array.isArray(raw) ? raw : raw.split(',')).map((id) => id.trim()).filter(Boolean)

const truthy = (value: unknown) => value === true || value === 'true'

export type IdTokenVerifier = (token: string) => Promise<VerifiedIdentity>

/**
 * Verifies a provider ID token: signature against the provider's JWKS, issuer, audience (one of
 * clientIds), and exp/nbf. Any failure is a 401 BAD_TOKEN. `keys` is injectable so tests can sign locally.
 */
export function createVerifier(provider: Provider, clientIds: string[], options?: { keys?: JWTVerifyGetKey; now?: () => Date }): IdTokenVerifier {
  const keys = options?.keys ?? createRemoteJWKSet(new URL(provider === 'google' ? GOOGLE_JWKS_URL : APPLE_JWKS_URL))
  return async (token) => {
    // jose decodes base64url leniently; only the one canonical encoding of a token is accepted.
    if (!isCanonicalJwt(token)) throw new LedgerError('BAD_TOKEN', 'That sign-in didn’t work. Try again.')
    let payload
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer: ISSUERS[provider],
        audience: clientIds,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
        currentDate: options?.now?.(),
      }))
    } catch {
      throw new LedgerError('BAD_TOKEN', 'That sign-in didn’t work. Try again.')
    }
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null
    const name = typeof payload.name === 'string' ? payload.name : null
    const str = (value: unknown) => typeof value === 'string' ? value : null
    const aud = Array.isArray(payload.aud) ? payload.aud.find((id: string) => clientIds.includes(id)) ?? null : str(payload.aud)
    return {
      provider, sub: String(payload.sub), email, emailVerified: truthy(payload.email_verified), name,
      nonce: str(payload.nonce), aud, azp: str(payload.azp), hd: str(payload.hd),
      exp: typeof payload.exp === 'number' ? payload.exp : null, jti: str(payload.jti),
    }
  }
}
