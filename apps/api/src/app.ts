import { LedgerError } from '@divvy/domain'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { compress } from 'hono/compress'
import { createWebDist } from './web.ts'
import { bodyLimit } from 'hono/body-limit'
import { createPhotoStore, defaultPhotoDir, PHOTO_MAX_BYTES, type PhotoStore } from './photos.ts'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { readFileSync } from 'node:fs'
import type { Sql } from './db.ts'
import { appleMayLink, createVerifier, googleMayLink, hashNonce, parseClientIds, type IdTokenVerifier } from './oauth.ts'
import { appleRevokeConfigFromEnv, createAppleRevoker, type AppleRevoker } from './apple.ts'
import { createFxService } from './fx.ts'
import { cleanNextPath, CodeError, normalizeEmail, Repo } from './repo.ts'
import { E2E_MIN_CLIENT } from '@divvy/crypto'
import { e2eEncryptionEnabled } from './e2e-flag.ts'
import { recoveryAttemptLimit } from './e2e.ts'
import { E2eKeys } from './e2e.ts'
import { androidAssetLinks, appleAppSiteAssociation, passkeyOrigins, passkeyRpId } from './well-known.ts'

const COOKIE = 'divvy_session'

class RateLimitError extends LedgerError {
  constructor(readonly max: number, readonly retryAfter: number) {
    super('RATE_LIMITED', 'Too many sign-in links. Wait a few minutes and try again.')
  }
}

const LINK_TOKEN = /^[A-Za-z0-9_-]{16,128}$/
const isLinkToken = (value: unknown): value is string => typeof value === 'string' && LINK_TOKEN.test(value)
const safeNextPath = (next: string | undefined) => {
  if (!next) return null
  try {
    return cleanNextPath(next)
  } catch {
    return null
  }
}
/** Build id for /api/health: BUILD_SHA env, else a BUILD file written at deploy time, else "dev". */
export function resolveBuild(env: string | undefined = process.env.BUILD_SHA, file = 'BUILD') {
  const fromEnv = env?.trim()
  if (fromEnv) return fromEnv
  try {
    const fromFile = readFileSync(file, 'utf8').trim()
    if (fromFile) return fromFile
  } catch {}
  return 'dev'
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)

/** Removes bidi embedding/override/isolate controls so a name can't reorder surrounding text. */
export const stripBidi = (value: string) => value.replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
/** Escaped, bidi-stripped user text wrapped in <bdi> for the page heading. */
export const bdi = (value: string) => `<bdi>${escapeHtml(stripBidi(value))}</bdi>`

/** Minimal page that tries to open the app via a divvy:// deep link. headingHtml must already be escaped. */
/** Phones and tablets only: desktop browsers can't open divvy:// (Chrome shows an "Open xdg-open?" dialog). */
export const isMobileUserAgent = (ua: string | undefined) => !!ua && /Android|iPhone|iPad|iPod|Mobile/i.test(ua)

/** Shared look for the server-rendered pages (link landing pages, privacy policy). */
const LANDING_CSS = `html{background:#f6f7f4}body{font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;max-width:30rem;margin:0 auto;padding:4rem 1.5rem;text-align:center;color:#14221c;background:#f6f7f4}.brand{font-size:2.2rem;font-weight:800;margin:0 0 1.5rem}h1{font-size:1.5rem;font-weight:800}.actions{display:flex;flex-direction:column;gap:.75rem;margin:1.5rem auto;max-width:20rem}a.button{display:block;box-sizing:border-box;width:100%;padding:.8rem 1.4rem;border-radius:999px;background:#0f766e;color:#fff;text-decoration:none;font-weight:700;border:1px solid #0f766e}a.button:hover{background:#0b5e58}a.button.secondary{background:#f3faf7;color:#0f766e;border:1px solid #cfe3db}a.button.secondary:hover{background:#e6f4ef}a.button:focus-visible{outline:3px solid #99d5c9;outline-offset:2px}p{color:#5d6b63}`

/** Plain privacy policy (linked from Google Play). */
export const PRIVACY_CONTACT = 'octovalve42@gmail.com'
export function privacyPage() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Divvy privacy policy</title>
<style>${LANDING_CSS}.policy{text-align:left}.policy h2{font-size:1.1rem;margin:1.5rem 0 .4rem}.policy p,.policy li{color:#33433b;line-height:1.5}a{color:#0f766e}</style>
</head><body>
<div class="brand">Divvy</div>
<h1>Privacy policy</h1>
<p>Last updated: October 26, 2026</p>
<div class="policy">
<h2>What we collect</h2>
<ul><li>Your name and email address, from Sign in with Google or Sign in with Apple.</li>
<li>The groups, expenses and settlements you and your friends enter in Divvy.</li></ul>
<h2>How we use it</h2>
<p>Only to run the app: to sign you in and to show and split shared expenses with the people in your groups. We don’t show ads, we don’t sell your data, and we don’t share it with third parties. Divvy has no in-app payments.</p>
<h2>Storage and security</h2>
<p>Your data is kept on our server and is always sent over HTTPS.</p>
<h2>Deleting your data</h2>
<p>Delete your account in the app or on the web: Account → Delete account. You can also email <a href="mailto:${PRIVACY_CONTACT}">${PRIVACY_CONTACT}</a>. See <a href="/delete-account">how to delete your Divvy account</a>.</p>
</div>
</body></html>`
}

/** How to delete an account (Google Play "Delete account URL"). */
export function deleteAccountPage() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Delete your Divvy account</title>
<style>${LANDING_CSS}.policy{text-align:left}.policy h2{font-size:1.1rem;margin:1.5rem 0 .4rem}.policy p,.policy li{color:#33433b;line-height:1.5}a{color:#0f766e}</style>
</head><body>
<div class="brand">Divvy</div>
<h1>Delete your Divvy account</h1>
<div class="policy">
<h2>How to delete</h2>
<p>Open Divvy, go to <strong>Account → Delete account</strong> in the app or on the web, then confirm. Deletion takes effect immediately. There is no waiting period.</p>
<h2>What we delete</h2>
<p>Right away we remove your sign-in (Google, Apple and any other linked identity), your payment links (Venmo, PayPal, Cash App, Zelle), and your profile, including your name and email address. Invite links you created stop working. Groups where you are the only member are deleted too.</p>
<h2>What stays in shared groups</h2>
<p>Shared groups stay, even if you created them. Expenses and settle-ups stay so no one else’s balances change. In those groups you show as “Deleted user” (or “Deleted user 1”, “Deleted user 2”, and so on if more than one person has deleted). Friends can still record settle-ups with Deleted user.</p>
<p>See also our <a href="/privacy">privacy policy</a>.</p>
</div>
</body></html>`
}

export function linkPage(title: string, deepLink: string | null, headingHtml?: string, webLink?: string | null, autoOpen = false) {
  const t = escapeHtml(title)
  const href = deepLink ? escapeHtml(deepLink) : null
  const web = webLink ? escapeHtml(webLink) : null
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">
<title>${t}</title>
<style>${LANDING_CSS}</style>
${href && autoOpen ? `<meta http-equiv="refresh" content="0;url=${href}">` : ''}
</head><body>
<div class="brand">Divvy</div>
<h1>${headingHtml ?? t}</h1>
${href || web ? `<div class="actions">${href ? `<a class="button" href="${href}">Open in the Divvy app</a>` : ''}${web ? `<a class="button secondary" href="${web}">Continue on the web</a>` : ''}</div>` : '<p>Ask for a new link.</p>'}
${web ? '' : href ? '<p>Need the app? It’s in testing.</p>' : ''}
</body></html>`
}

/** Landing pages use only an inline <style>, a meta refresh and a divvy:// link: no scripts, fonts or frames. */
export const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

export const isLoopback = (ip: string | null) =>
  !!ip && (ip === '::1' || ip.startsWith('127.') || ip.startsWith('::ffff:127.'))

export function createApp(sql: Sql, options?: {
  now?: () => Date
  rateFor?: (from: string, to: string, date: string) => Promise<string>
  /** fetch used for exchange rates (default: global fetch). */
  fxFetch?: typeof fetch
  webOrigin?: string
  /** Directory of the Expo web export to serve (default WEB_DIST); null turns it off. */
  webDist?: string | null
  dev?: boolean
  devSigninEmails?: string[] | string | null
  adminToken?: string | null
  /** Per-email and per-IP limit on sign-in/email-change links. false disables (tests only). */
  rateLimit?: { max: number; windowMs: number } | false
  /** Trust the last X-Forwarded-For entry as the client IP (only behind a proxy you control). */
  trustProxy?: boolean
  /** Where receipt photos are stored (default PHOTO_DIR, else <data>/photos). Created on the first upload. */
  photoDir?: string
  /** Test hook: replace the photo store. */
  photoStore?: PhotoStore
  /** Build id reported by /api/health (defaults to resolveBuild()). */
  build?: string
  /** Allowed Google OAuth client ids (aud). Defaults to GOOGLE_CLIENT_IDS; empty means /api/auth/google is 503. */
  googleClientIds?: string[] | string | null
  /** Google iOS OAuth client ids (azp) whose tokens may carry the SDK's own nonce. Defaults to GOOGLE_IOS_CLIENT_IDS; empty means none. */
  googleIosClientIds?: string[] | string | null
  /** Allowed Apple client ids (aud). Defaults to APPLE_CLIENT_IDS; unset/empty means Apple is off (503). */
  appleClientIds?: string[] | string | null
  /** Test hook: replace JWKS-backed verification (e.g. a locally signed key). */
  verifiers?: { google?: IdTokenVerifier; apple?: IdTokenVerifier }
  /** Test hook: replace Apple token exchange + revoke. */
  appleRevoker?: AppleRevoker
  appleTeamId?: string
  appleKeyId?: string
  applePrivateKey?: string
  appleFetch?: typeof fetch
  appleWebRedirectUri?: string
  /** Apple Service IDs (web flow aud). Defaults to APPLE_WEB_CLIENT_IDS. */
  appleWebClientIds?: string[] | string | null
  /** Per-provider nonce requirement. Defaults: apple true (APPLE_REQUIRE_NONCE), google false (GOOGLE_REQUIRE_NONCE). */
  requireNonce?: { google?: boolean; apple?: boolean }
  /** Whether sign-in emails are really delivered. No mail provider exists yet, so default false (the outbox is dev-only). */
  emailDelivery?: boolean
  /** One-line, PII-free notes about refused sign-ins (default console.warn, so they land in api.log). */
  authLog?: (line: string) => void
  /** Override the E2E_ENCRYPTION flag (tests). Production stays off regardless of env. */
  e2e?: boolean
  /** WebAuthn RP ID. Defaults to the WEB_ORIGIN hostname. */
  rpId?: string
}) {
  const build = options?.build ?? resolveBuild()
  const dev = options?.dev ?? process.env.NODE_ENV !== 'production'
  // Lockdown is on whenever an allowlist is supplied at all: the createApp option (even an empty
  // array or string) or the DEV_SIGNIN_EMAILS env var being present (even empty or whitespace).
  // Locked means only listed emails get a devToken (an empty list means no one does) and
  // /api/dev/* returns 404. Only an absent env var with no option keeps the old open dev behavior;
  // passing devSigninEmails: null explicitly opts out (tests only).
  const allowRaw = options?.devSigninEmails !== undefined ? options.devSigninEmails : process.env.DEV_SIGNIN_EMAILS
  const restricted = allowRaw != null
  const allowList = restricted
    ? (Array.isArray(allowRaw) ? allowRaw : allowRaw.split(',')).map((email) => String(email).trim().toLowerCase()).filter(Boolean)
    : []
  const devTokenFor = (email: unknown) => {
    if (!dev) return false
    if (!restricted) return true
    return typeof email === 'string' && allowList.includes(email.trim().toLowerCase())
  }
  const devRoutes = dev && !restricted
  // Where a sign-in email can actually be read: a real mail provider (none yet) or the dev outbox (open dev only).
  const emailReadable = options?.emailDelivery === true || devRoutes
  // Only the iOS app has an Apple button; Android and the web (browser, or no/unknown platform) offer Google alone.
  const emailUnavailableMessage = (platform: string | undefined) => platform?.trim().toLowerCase() === 'ios'
    ? 'Email sign-in isn’t available yet. Use Sign in with Google or Apple.'
    : 'Email sign-in isn’t available yet. Use Sign in with Google.'
  const authLog = options?.authLog ?? ((line: string) => console.warn(`${new Date().toISOString()} ${line}`))
  // Dev tester sign-in is for the native tester builds only, never a browser (the hosted web app is public).
  // Native builds send x-divvy-platform: ios|android on every call and never send Origin/Sec-Fetch-* headers.
  // A missing or unknown platform header, or any browser header, means no devToken.
  const fromBrowser = (c: { req: { header: (name: string) => string | undefined } }) => {
    const platform = c.req.header('x-divvy-platform')?.trim().toLowerCase()
    if (platform !== 'ios' && platform !== 'android') return true
    return !!(c.req.header('origin') || c.req.header('sec-fetch-site') || c.req.header('sec-fetch-mode') || c.req.header('sec-fetch-dest') || c.req.header('sec-fetch-user'))
  }
  // Tokens handed out as devTokens, so /api/auth/verify can refuse them from a browser too.
  const devIssued = new Set<string>()
  const rememberDev = (token: string) => {
    devIssued.add(token)
    if (devIssued.size > 1000) devIssued.delete(devIssued.values().next().value as string)
    return token
  }
  const adminToken = (options?.adminToken !== undefined ? options.adminToken : process.env.ADMIN_TOKEN) || ''
  const limit = options?.rateLimit === undefined ? { max: 5, windowMs: 15 * 60 * 1000 } : options.rateLimit
  const trustProxy = options?.trustProxy ?? process.env.TRUST_PROXY === '1'
  const clock = () => (options?.now ?? (() => new Date()))().getTime()
  const hits = new Map<string, number[]>()
  const clientIp = (c: { req: { header: (name: string) => string | undefined }; env?: unknown }) => {
    const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
    const remote = env?.incoming?.socket?.remoteAddress ?? null
    // Trust X-Forwarded-For when TRUST_PROXY=1, or when the hop is loopback (Caddy on the same machine).
    if (trustProxy || isLoopback(remote)) {
      // The last entry is the one our own proxy appended; earlier entries are client-controlled.
      const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()
      if (forwarded) return forwarded
    }
    return remote
  }
  /**
   * Throws RATE_LIMITED (429) if this email or IP already used its quota in the window; otherwise records the hit.
   * Code checks use their own buckets ('code') with twice the quota, so a few typos plus a Resend still fit.
   */
  const throttle = (c: { header: (name: string, value: string) => void }, email: string | null, ip: string | null, bucket: 'link' | 'code' | 'oauth' = 'link', request?: string | null) => {
    if (!limit) return
    const now = clock()
    const prefix = bucket === 'link' ? '' : `${bucket}-`
    // Provider sign-in is per IP only (there's no email before the token is verified), with 4x the quota.
    const max = bucket === 'code' ? limit.max * 2 : bucket === 'oauth' ? limit.max * 4 : limit.max
    // Code checks are limited per email *and current request*, so someone who only knows your email can't
    // burn your attempts for the whole window: a Resend starts a fresh bucket. The per-IP limit is unchanged.
    // Residual risk: they can still lock each new code (5 tries) and trigger Resends, but Resends are capped by
    // the link limit (5 per email per 15 min) and the magic link keeps working even when the code is locked.
    const emailKey = `${prefix}email:${(email ?? '').trim().toLowerCase()}${bucket === 'code' ? `:${request ?? 'none'}` : ''}`
    const keys = [...(email === null ? [] : [emailKey]), ...(ip ? [`${prefix}ip:${ip}`] : [])]
    if (!keys.length) return
    const recent = keys.map((key) => (hits.get(key) ?? []).filter((at) => now - at < limit.windowMs))
    keys.forEach((key, index) => hits.set(key, recent[index]!))
    // IETF RateLimit headers: the tightest of this request's buckets.
    const oldest = recent.map((list) => list[0]).filter((at): at is number => at !== undefined)
    const resetSeconds = (full: number[][]) => Math.max(1, Math.ceil(Math.max(0, ...full.map((list) => (list[0] ?? now) + limit.windowMs - now)) / 1000))
    if (recent.some((list) => list.length >= max)) {
      const reset = resetSeconds(recent.filter((list) => list.length >= max))
      throw new RateLimitError(max, reset)
    }
    keys.forEach((key, index) => recent[index]!.push(now))
    const remaining = Math.max(0, max - Math.max(...recent.map((list) => list.length)))
    c.header('RateLimit-Limit', String(max))
    c.header('RateLimit-Remaining', String(remaining))
    c.header('RateLimit-Reset', String(oldest.length ? resetSeconds(recent) : Math.ceil(limit.windowMs / 1000)))
    if (hits.size > 10_000) {
      for (const [key, list] of hits) if (!list.some((at) => now - at < limit.windowMs)) hits.delete(key)
    }
  }
  const fx = createFxService(sql, { now: options?.now, fetch: options?.fxFetch })
  // Tests inject a plain rate function; production uses the cached ECB service. Either way a quote carries the day it was published for.
  const quote = options?.rateFor
    ? async (from: string, to: string, date: string) => ({ rate: await options.rateFor!(from, to, date), rateDate: date })
    : fx.quote
  const e2eOn = e2eEncryptionEnabled(process.env, options?.e2e)
  const webOrigin = (options?.webOrigin ?? process.env.WEB_ORIGIN ?? 'http://localhost:5173').trim().replace(/\/+$/, '')
  const rpId = passkeyRpId(process.env, webOrigin, options?.rpId)
  const e2e = new E2eKeys({
    sql,
    now: options?.now ?? (() => new Date()),
    rpId,
    origins: passkeyOrigins(process.env, webOrigin),
    recoveryLimit: recoveryAttemptLimit(process.env),
  })
  const repo = new Repo(sql, {
    now: options?.now ?? (() => new Date()),
    rateFor: async (from, to, date) => (await quote(from, to, date)).rate,
    quote,
    webOrigin,
      photos: options?.photoStore ?? createPhotoStore(options?.photoDir ?? defaultPhotoDir()),
      e2e: e2eOn,
    })
  const app = new Hono()
  app.use('*', async (c, next) => {
    await next()
    c.res.headers.set('Strict-Transport-Security', 'max-age=31536000')
    c.res.headers.set('X-Content-Type-Options', 'nosniff')
    // The web app shell sets its own (wider) CSP and Referrer-Policy; everything else gets the strict ones.
    if (!c.res.headers.has('Referrer-Policy')) c.res.headers.set('Referrer-Policy', 'no-referrer')
    if (c.res.headers.get('content-type')?.startsWith('text/html') && !c.res.headers.has('Content-Security-Policy')) c.res.headers.set('Content-Security-Policy', HTML_CSP)
  })
  app.use('*', compress())
  app.use('*', cors({
    origin: (process.env.CORS_ORIGIN ?? 'http://localhost:5173,http://localhost:8081').split(','),
    credentials: true,
    allowHeaders: ['content-type', 'authorization', 'x-admin-token', 'x-divvy-platform', 'x-divvy-client'],
  }))
  app.onError((error, c) => {
    if (error instanceof CodeError) {
      return c.json({ error: { code: error.code, message: error.message, ...(error.attemptsLeft !== undefined ? { attemptsLeft: error.attemptsLeft } : {}) } }, 401)
    }
    if (error instanceof RateLimitError) {
      c.header('Retry-After', String(error.retryAfter))
      c.header('RateLimit-Limit', String(error.max))
      c.header('RateLimit-Remaining', '0')
      c.header('RateLimit-Reset', String(error.retryAfter))
    }
    if (error instanceof LedgerError) {
      const status = error.code === 'UNAUTHENTICATED' || error.code === 'BAD_TOKEN' ? 401
        : error.code === 'NOT_CONFIGURED' || error.code === 'RATE_UNAVAILABLE' ? 503
        : error.code === 'FORBIDDEN' || error.code === 'EMAIL_UNAVAILABLE' || error.code === 'EMAIL_UNVERIFIED' || error.code === 'SUSPENDED' || error.code === 'BLOCKED' ? 403
        : error.code === 'APPLE_CONFIRMATION_REQUIRED' ? 400
        : error.code === 'APPLE_REVOKE_FAILED' ? 502
        : error.code === 'NOT_FOUND' ? 404
        : error.code === 'STALE' || error.code === 'STALE_EPOCH' || error.code === 'STALE_LEDGER' || error.code === 'ROTATION_REQUIRED' || error.code === 'MIGRATING' || error.code === 'EMAIL_IN_USE' ? 409
        : error.code === 'UPDATE_REQUIRED' ? 426
        : error.code === 'RATE_LIMITED' ? 429
        : error.code === 'ARCHIVED' ? 410
        : error.code === 'PHOTO_TOO_LARGE' ? 413
        : 400
      return c.json({ error: { code: error.code, message: error.message } }, status)
    }
    // Postgres refuses a NUL in text (22021 invalid byte sequence, 22P05 untranslatable character): the caller's input, not ours.
    const pgCode = (error as { code?: unknown } | null)?.code
    if (pgCode === '22021' || pgCode === '22P05') return c.json({ error: { code: 'BAD_INPUT', message: 'The request contains a character that is not allowed' } }, 400)
    // A body that is not valid JSON (any route that reads one) is the caller's mistake, not ours.
    if (error instanceof SyntaxError) return c.json({ error: { code: 'BAD_JSON', message: 'The request body is not valid JSON' } }, 400)
    console.error(error)
    return c.json({ error: { code: 'INTERNAL', message: 'Something went wrong' } }, 500)
  })

  // A NUL byte in an id (the path, or ?groupId=) can never match a group: a plain 404, not a database error.
  app.use('/api/*', async (c, next) => {
    const raw = c.req.url
    const target = raw.slice(raw.indexOf('/api'))
    const [path = '', query = ''] = target.split('?', 2)
    const nul = (text: string) => { try { return decodeURIComponent(text).includes('\u0000') } catch { return false } }
    const groupId = new URLSearchParams(query).getAll('groupId')
    if (nul(path) || groupId.some((id) => id.includes('\u0000'))) return c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
    // Any other query value with a NUL (?targetId=, ?version=, ...) can never be valid either: 400 before it reaches the database.
    const params = new URLSearchParams(query)
    if ([...params.entries()].some(([key, value]) => key.includes('\u0000') || value.includes('\u0000'))) return c.json({ error: { code: 'BAD_INPUT', message: 'The request contains a character that is not allowed' } }, 400)
    // A NUL inside a JSON string (written \u0000) is rejected the same way, for every route that reads a JSON body.
    const type = c.req.header('content-type') ?? ''
    if (type.includes('json') && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const text = await c.req.text().catch(() => '')
      if (text.includes('u0000') && jsonHasNul(text)) return c.json({ error: { code: 'BAD_INPUT', message: 'The request contains a character that is not allowed' } }, 400)
    }
    await next()
  })
  const tokenOf = (c: { req: { header: (name: string) => string | undefined } }) => {
    const header = c.req.header('authorization')
    if (header?.toLowerCase().startsWith('bearer ')) return header.slice(7)
    return getCookie(c as never, COOKIE) ?? null
  }
  const actor = async (c: Parameters<typeof tokenOf>[0] & { json: Function }) => {
    try {
      const found = await repo.actorFromToken(tokenOf(c))
      if (!found) throw new LedgerError('UNAUTHENTICATED', 'Sign in')
      return found
    } catch (error) {
      if (error instanceof LedgerError) throw error
      throw error
    }
  }

  const web = createWebDist(options?.webDist !== undefined ? options.webDist : process.env.WEB_DIST)
  // Landing pages for links in emails and shares (WEB_ORIGIN may be this API). Each opens the app.
  // Passkey domain association. Explicit routes: the static handler refuses dotfile paths such as /.well-known/.
  app.get('/.well-known/apple-app-site-association', (c) => c.json(appleAppSiteAssociation()))
  app.get('/.well-known/assetlinks.json', (c) => c.json(androidAssetLinks()))
  app.get('/privacy', (c) => c.html(privacyPage()))
  app.get('/delete-account', (c) => c.html(deleteAccountPage()))
  app.get('/login', (c) => {
    const token = c.req.query('token')
    if (!isLinkToken(token)) return c.html(linkPage('That sign-in link isn’t valid', null), 400)
    const next = safeNextPath(c.req.query('next'))
    const query = `token=${encodeURIComponent(token)}${next ? `&next=${encodeURIComponent(next)}` : ''}`
    return c.html(linkPage('Sign in to Divvy', `divvy://login?${query}`, undefined, web.enabled ? `/app/login?${query}` : null, isMobileUserAgent(c.req.header('user-agent'))))
  })
  app.get('/invite/:token', async (c) => {
    const token = c.req.param('token')
    if (!isLinkToken(token)) return c.html(linkPage('That invite link isn’t valid', null), 400)
    const deepLink = `divvy://invite/${encodeURIComponent(token)}`
    let title = 'You’re invited to a Divvy group'
    let heading: string | undefined
    try {
      const preview = await repo.publicInvitePreview(token)
      if (preview.status === 'valid' && preview.groupName) {
        const group = stripBidi(preview.groupName)
        const inviter = preview.inviterName ? stripBidi(preview.inviterName) : null
        title = inviter ? `${inviter} invited you to ${group}` : `You’re invited to ${group}`
        heading = inviter ? `${bdi(inviter)} invited you to ${bdi(group)}` : `You’re invited to ${bdi(group)}`
      }
    } catch {}
    return c.html(linkPage(title, deepLink, heading, web.enabled ? `/app/invite/${encodeURIComponent(token)}` : null, isMobileUserAgent(c.req.header('user-agent'))))
  })

  app.get('/api/health', (c) => c.json({ ok: true, build }))
  // Lets clients hide tester-only affordances (the sample apartment) without probing /api/dev/*.
  app.get('/api/config', (c) => c.json({
    devSeed: devRoutes,
    e2e: e2eOn,
    e2eMinClient: E2E_MIN_CLIENT,
    e2eRpId: e2eOn ? rpId : null,
  }))

  const readBody = async (c: { req: { json: () => Promise<unknown> } }) => {
    const body = await c.req.json().catch(() => null)
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null
  }
  const emailFromBody = (body: Record<string, unknown> | null) => {
    const email = body?.email
    if (typeof email !== 'string') throw new LedgerError('BAD_EMAIL', 'Enter a valid email')
    normalizeEmail(email) // validate before the request counts against the rate limit
    return email
  }
  const nextFromBody = (body: Record<string, unknown> | null) => {
    const next = body?.next
    if (next === undefined || next === null || next === '') return null
    return cleanNextPath(next)
  }

  app.post('/api/auth/magic-link', async (c) => {
    const raw = await readBody(c)
    const body = { email: emailFromBody(raw), next: nextFromBody(raw) }
    throttle(c, body.email, clientIp(c))
    // Without a mail provider only allowlisted native testers (devToken) can finish; anyone else would wait on
    // "Check your email" for a code that never arrives. Say so instead, and store nothing.
    if (!emailReadable && !(!fromBrowser(c) && devTokenFor(body.email))) {
      authLog(`auth email refused: no email delivery (platform=${c.req.header('x-divvy-platform') ?? 'none'})`)
      throw new LedgerError('EMAIL_UNAVAILABLE', emailUnavailableMessage(c.req.header('x-divvy-platform')))
    }
    const issued = await repo.requestMagicLink(body.email, 'login', undefined, body.next)
    const dev = !fromBrowser(c) && devTokenFor(body.email) && !(await repo.isSuspendedEmail(body.email))
    return c.json({ ok: true, devToken: dev ? rememberDev(issued.token) : undefined, devCode: dev && issued.code ? issued.code : undefined })
  })

  app.post('/api/auth/verify', async (c) => {
    const body = await c.req.json().catch(() => null) as { token?: unknown } | null
    const token = body && typeof body === 'object' ? body.token : undefined
    if (typeof token !== 'string' || !token) throw new LedgerError('BAD_TOKEN', 'That sign-in link is no longer valid')
    if (devIssued.has(token) && fromBrowser(c)) throw new LedgerError('BAD_TOKEN', 'That sign-in link is no longer valid')
    const result = await repo.verifyMagicLink(token)
    setCookie(c, COOKIE, result.token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 24 * 30 })
    return c.json(result)
  })

  app.post('/api/auth/verify-code', async (c) => {
    const body = await readBody(c)
    const email = emailFromBody(body)
    const code = body?.code
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new LedgerError('BAD_REQUEST', 'Enter the 6-digit code')
    throttle(c, email, clientIp(c), 'code', await repo.currentCodeRequest(email))
    const result = await repo.verifyCode(email, code)
    setCookie(c, COOKIE, result.token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 24 * 30 })
    return c.json(result)
  })

  // Sign in with Google / Apple. Each provider is off (503) until its client ids are configured.
  const clientIdsFor = (option: string[] | string | null | undefined, env: string | undefined, fallback?: string) =>
    parseClientIds(option !== undefined ? option : env !== undefined ? env : fallback)
  const googleIds = clientIdsFor(options?.googleClientIds, process.env.GOOGLE_CLIENT_IDS)
  // The iOS OAuth client ids (GOOGLE_IOS_CLIENT_IDS). Only tokens whose azp is one of these get the AppAuth-nonce
  // exception below; unset means no exception (fail closed). Never decided from the client's platform field.
  const googleIosIds = clientIdsFor(options?.googleIosClientIds, process.env.GOOGLE_IOS_CLIENT_IDS)
  const appleIds = clientIdsFor(options?.appleClientIds, process.env.APPLE_CLIENT_IDS)
  // Apple Service IDs (web/Android flow). When set, an Apple token's aud must match the caller's platform.
  const appleWebIds = clientIdsFor(options?.appleWebClientIds, process.env.APPLE_WEB_CLIENT_IDS)
  const appleRevokeEnv = appleRevokeConfigFromEnv({
    APPLE_TEAM_ID: options?.appleTeamId ?? process.env.APPLE_TEAM_ID,
    APPLE_KEY_ID: options?.appleKeyId ?? process.env.APPLE_KEY_ID,
    APPLE_PRIVATE_KEY: options?.applePrivateKey ?? process.env.APPLE_PRIVATE_KEY,
    APPLE_CLIENT_IDS: appleIds.join(','),
    APPLE_WEB_CLIENT_IDS: appleWebIds.join(','),
    APPLE_WEB_REDIRECT_URI: options?.appleWebRedirectUri ?? process.env.APPLE_WEB_REDIRECT_URI,
  })
  const appleRevoker = options?.appleRevoker
    ?? (appleRevokeEnv ? createAppleRevoker(appleRevokeEnv, options?.appleFetch ?? fetch, options?.now) : null)
  // Nonce is required for Apple (expo-apple-authentication takes one). The free google-signin SDK can't take a
  // nonce, so Google requires it only when GOOGLE_REQUIRE_NONCE=true; a nonce that is sent is always checked.
  const flag = (option: boolean | undefined, env: string | undefined, fallback: boolean) =>
    option ?? (env === undefined || env === '' ? fallback : env === 'true')
  const requireNonce = {
    google: flag(options?.requireNonce?.google, process.env.GOOGLE_REQUIRE_NONCE, false),
    apple: flag(options?.requireNonce?.apple, process.env.APPLE_REQUIRE_NONCE, true),
  }
  const verifiers = {
    google: googleIds.length ? options?.verifiers?.google ?? createVerifier('google', googleIds, { now: options?.now }) : null,
    apple: appleIds.length ? options?.verifiers?.apple ?? createVerifier('apple', appleIds, { now: options?.now }) : null,
  }
  const providerSignIn = (provider: 'google' | 'apple', tokenField: 'idToken' | 'identityToken') => app.post(`/api/auth/${provider}`, async (c) => {
    const verify = verifiers[provider]
    if (!verify) throw new LedgerError('NOT_CONFIGURED', `Sign in with ${provider === 'google' ? 'Google' : 'Apple'} isn’t set up on this server`)
    const body = await readBody(c)
    const token = body?.[tokenField]
    if (typeof token !== 'string' || !token || token.length > 8192) throw new LedgerError('BAD_TOKEN', 'That sign-in didn’t work. Try again.')
    const next = nextFromBody(body)
    throttle(c, null, clientIp(c), 'oauth')
    const platform = body?.platform === 'web' || body?.platform === 'ios' || body?.platform === 'android' ? body.platform : null
    const badToken = (why: string) => {
      authLog(`auth ${provider} refused: ${why} (platform=${platform ?? 'none'})`)
      return new LedgerError('BAD_TOKEN', 'That sign-in didn’t work. Try again.')
    }
    let identity
    try {
      identity = await verify(token)
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'BAD_TOKEN') throw badToken('signature, issuer, audience or expiry')
      throw error
    }
    const raw = typeof body?.nonce === 'string' && body.nonce.length >= 16 && body.nonce.length <= 256 ? body.nonce : null
    if (body?.nonce !== undefined && raw === null) throw badToken('malformed nonce')
    // Google Sign-In on iOS (AppAuth) puts its own random nonce in every ID token and never tells the app, so an
    // iOS Google token always has a nonce claim with no raw value to match. Accept that one case unless
    // GOOGLE_REQUIRE_NONCE is on. "iOS" means the signed token's azp is a configured iOS client id, not what the
    // client claims in `platform` (a web token relabeled ios stays refused). aud, signature, expiry and one-use still apply.
    const iosAppAuthNonce = provider === 'google' && raw === null && !!identity.nonce && !requireNonce.google
      && !!identity.azp && googleIosIds.includes(identity.azp)
    if (!iosAppAuthNonce && (raw !== null || identity.nonce || requireNonce[provider])) {
      if (raw === null || !identity.nonce || identity.nonce !== hashNonce(raw)) throw badToken(raw === null ? 'nonce missing' : !identity.nonce ? 'token has no nonce' : 'nonce mismatch')
    }
    if (!platform) throw new LedgerError('BAD_PLATFORM', 'Send platform: ios, android or web')
    if (provider === 'apple' && appleWebIds.length && platform && identity.aud) {
      // Native iOS tokens carry the bundle id; the web/Android flow carries a Service ID.
      const isService = appleWebIds.includes(identity.aud)
      if ((platform === 'ios') === isService) throw badToken('apple aud does not match platform')
    }
    if (provider === 'google' && platform === 'web' && identity.azp && identity.azp !== identity.aud) throw badToken('web azp is another client')
    if (provider === 'apple') {
      // Apple sends the name only on the very first authorization, from the device, not in the token.
      const cap = (part: unknown) => typeof part === 'string' ? part.slice(0, 100) : undefined
      const full = body?.fullName as { givenName?: unknown; familyName?: unknown } | string | null | undefined
      const name = typeof full === 'string' ? full.slice(0, 200)
        : full && typeof full === 'object' ? [cap(full.givenName), cap(full.familyName)].filter((part): part is string => !!part?.trim()).join(' ')
        : ''
      identity.name = name.trim() || null
    }
    // Google links only for Gmail/Workspace. Apple links when the ID token's email is verified and is not Hide My Email.
    const mayLink = provider === 'google' ? googleMayLink(identity) : appleMayLink(identity)
    // One use per token: remember it (jti, else the token's hash) until it expires.
    try {
      await repo.consumeIdToken(provider, identity.jti ? `jti:${identity.jti}` : `tok:${hashNonce(token)}`, identity.exp ?? null)
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'BAD_TOKEN') throw badToken('token already used (replay)')
      throw error
    }
    const result = await repo.signInWithIdentity({ ...identity, mayLink }, next)
    setCookie(c, COOKIE, result.token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 24 * 30 })
    return c.json(result)
  })
  providerSignIn('google', 'idToken')
  providerSignIn('apple', 'identityToken')
  // What the login screen should offer. `email` is the tester email path (on when any devToken can be issued).
  app.get('/api/auth/providers', (c) => c.json({ google: !!verifiers.google, apple: !!verifiers.apple, email: dev && (!restricted || allowList.length > 0) && !fromBrowser(c) }))

  app.post('/api/auth/logout', async (c) => {
    const token = tokenOf(c)
    if (token) await repo.logout(token)
    deleteCookie(c, COOKIE, { path: '/' })
    return c.json({ ok: true })
  })

  app.get('/api/me', async (c) => {
    const found = await repo.actorFromToken(tokenOf(c))
    return c.json(found)
  })
  app.get('/api/me/deletion-preview', async (c) => c.json(await repo.deletionPreview(await actor(c))))
  app.post('/api/me/delete', async (c) => {
    const current = await actor(c)
    const preview = await repo.deletionPreview(current)
    const body = await readBody(c) ?? {}
    if (preview.appleLinked) {
      const code = typeof body.appleAuthorizationCode === 'string' ? body.appleAuthorizationCode.trim() : ''
      if (!code) throw new LedgerError('APPLE_CONFIRMATION_REQUIRED', 'To finish, confirm with Apple one more time.')
      const platform = body.platform === 'web' || body.platform === 'ios' || body.platform === 'android' ? body.platform : 'ios'
      const revoke = options?.appleRevoker ?? appleRevoker
      if (!revoke) throw new LedgerError('NOT_CONFIGURED', 'Apple account deletion isn’t set up on this server')
      await revoke({ code, platform })
    }
    await repo.deleteAccount(current)
    deleteCookie(c, COOKIE, { path: '/' })
    return c.json({ ok: true })
  })
  app.patch('/api/me', async (c) => {
    const current = await actor(c)
    const body = await readBody(c)
    if (!body) throw new LedgerError('BAD_REQUEST', 'Send a JSON object')
    if (body.homeCurrency !== undefined && typeof body.homeCurrency !== 'string') throw new LedgerError('BAD_CURRENCY', 'Currency must be text')
    return c.json(await repo.updateMe(current, body as { displayName?: string; homeCurrency?: string; pay?: unknown }))
  })
  app.post('/api/me/email', async (c) => {
    const current = await actor(c)
    const body = { email: emailFromBody(await readBody(c)) }
    throttle(c, body.email, clientIp(c))
    const issued = await repo.requestMagicLink(body.email, 'email_change', current.userId)
    return c.json({ ok: true, devToken: !fromBrowser(c) && devTokenFor(body.email) ? rememberDev(issued.token) : undefined })
  })
  app.get('/api/claims', async (c) => c.json(await repo.claims(await actor(c))))
  app.post('/api/claims/:id', async (c) => {
    const body = await c.req.json<{ action: 'claim' | 'reject' }>()
    await repo.resolveClaim(await actor(c), c.req.param('id'), body.action)
    return c.json({ ok: true })
  })
  app.post('/api/participants/link', async (c) => {
    const body = await c.req.json<{ sourceId: string; targetId: string }>()
    await repo.linkParticipants(await actor(c), body.sourceId, body.targetId)
    return c.json({ ok: true })
  })

  const requireE2e = () => {
    if (!e2eOn) throw new LedgerError('NOT_FOUND', 'Not found')
  }
  app.get('/api/e2e/status', async (c) => {
    requireE2e()
    return c.json(await e2e.status(await actor(c)))
  })
  app.post('/api/e2e/passkey/register/options', async (c) => {
    requireE2e()
    return c.json(await e2e.registrationOptions(await actor(c)))
  })
  app.post('/api/e2e/passkey/register', async (c) => {
    requireE2e()
    return c.json(await e2e.finishRegistration(await actor(c), await c.req.json()))
  })
  app.post('/api/e2e/passkey/unlock/options', async (c) => {
    requireE2e()
    return c.json(await e2e.unlockOptions(await actor(c)))
  })
  app.post('/api/e2e/passkey/unlock', async (c) => {
    requireE2e()
    const body = await c.req.json<{ response: never }>()
    return c.json(await e2e.finishUnlock(await actor(c), body.response))
  })
  app.delete('/api/e2e/passkey/:credentialId', async (c) => {
    requireE2e()
    return c.json(await e2e.removePasskey(await actor(c), c.req.param('credentialId')))
  })
  app.get('/api/e2e/recovery', async (c) => {
    requireE2e()
    try {
      return c.json(await e2e.recoveryBlob(await actor(c)))
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'RATE_LIMITED') {
        const retry = (error as { retryAfter?: number }).retryAfter ?? 60
        c.header('Retry-After', String(retry))
      }
      throw error
    }
  })
  app.post('/api/e2e/recovery', async (c) => {
    requireE2e()
    const body = await c.req.json<{ salt: string; wrappedBlob: string }>()
    return c.json(await e2e.saveRecovery(await actor(c), body.salt, body.wrappedBlob))
  })
  app.get('/api/e2e/passphrase', async (c) => {
    requireE2e()
    try {
      return c.json(await e2e.passphraseBlob(await actor(c)))
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'RATE_LIMITED') {
        c.header('Retry-After', String((error as { retryAfter?: number }).retryAfter ?? 60))
      }
      throw error
    }
  })
  app.post('/api/e2e/passphrase', async (c) => {
    requireE2e()
    const body = await c.req.json<{ salt: string; wrappedBlob: string }>()
    return c.json(await e2e.savePassphrase(await actor(c), body.salt, body.wrappedBlob))
  })
  app.post('/api/e2e/identity', async (c) => {
    requireE2e()
    return c.json(await e2e.publishIdentity(await actor(c), await c.req.json()))
  })
  app.post('/api/e2e/directory', async (c) => {
    requireE2e()
    const body = await c.req.json<{ userIds: string[] }>()
    return c.json(await e2e.directory(await actor(c), Array.isArray(body.userIds) ? body.userIds : []))
  })
  app.post('/api/e2e/link/start', async (c) => {
    requireE2e()
    const body = await c.req.json<{ ephemeralPublic: string }>()
    return c.json(await e2e.startLink(await actor(c), body.ephemeralPublic))
  })
  app.get('/api/e2e/link/:id', async (c) => {
    requireE2e()
    return c.json(await e2e.linkStatus(await actor(c), c.req.param('id')))
  })
  app.post('/api/e2e/link/:id', async (c) => {
    requireE2e()
    const body = await c.req.json<{ sealedBlob: string }>()
    return c.json(await e2e.completeLink(await actor(c), c.req.param('id'), body.sealedBlob))
  })

  app.get('/api/home', async (c) => c.json(await repo.home(await actor(c))))
  app.post('/api/groups', async (c) => {
    const body = await c.req.json()
    return c.json(await repo.createGroup(await actor(c), { ...body, currency: body.currency === undefined ? 'USD' : body.currency, clientVersion: c.req.header('x-divvy-client') }))
  })
  app.get('/api/groups/:id', async (c) => {
    const limit = Number(c.req.query('limit'))
    const page = c.req.query('records') === 'page' && Number.isInteger(limit) && limit > 0 && limit <= 200 ? { limit } : undefined
    return c.json(await repo.groupDetail(await actor(c), c.req.param('id'), c.req.header('x-divvy-client') ?? '', page))
  })
  app.post('/api/groups/:id/e2e/balances', async (c) => {
    requireE2e()
    return c.json(await repo.saveBalanceSnapshot(await actor(c), c.req.param('id'), await c.req.json()))
  })
  app.get('/api/groups/:id/e2e/sync', async (c) => {
    requireE2e()
    return c.json(await repo.syncEncryptedGroup(await actor(c), c.req.param('id'), { stamp: c.req.query('stamp'), epoch: c.req.query('epoch'), since: c.req.query('since') }))
  })
  app.get('/api/groups/:id/e2e/records', async (c) => {
    requireE2e()
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 50) || 50))
    return c.json(await repo.pageEncryptedRecords(await actor(c), c.req.param('id'), c.req.query('cursor') ?? null, limit))
  })
  app.patch('/api/groups/:id', async (c) => {
    const body = await c.req.json()
    return c.json(await repo.updateGroup(await actor(c), c.req.param('id'), body, c.req.header('x-divvy-client') ?? ''))
  })
  app.post('/api/groups/:id/archive', async (c) => c.json(await repo.archive(await actor(c), c.req.param('id'), true)))
  app.post('/api/groups/:id/unarchive', async (c) => c.json(await repo.archive(await actor(c), c.req.param('id'), false)))
  app.delete('/api/groups/:id', async (c) => {
    await repo.deleteGroup(await actor(c), c.req.param('id'))
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/people', async (c) => c.json(await repo.addPerson(await actor(c), c.req.param('id'), await c.req.json())))
  app.post('/api/groups/:id/invite-link', async (c) => c.json(await repo.groupInviteLink(await actor(c), c.req.param('id'))))
  app.post('/api/groups/:id/defaults', async (c) => {
    const body = await c.req.json<{ weights: { participantId: string; weight: number | null }[] }>()
    await repo.setDefaults(await actor(c), c.req.param('id'), body?.weights as never)
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/members/:participantId/remove', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { epoch?: number; envelopes?: { userId: string; sealedKey: string }[] }
    await repo.removeMember(await actor(c), c.req.param('id'), c.req.param('participantId'), body.epoch && body.envelopes ? { epoch: body.epoch, envelopes: body.envelopes } : undefined)
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/e2e/rotate', async (c) => {
    if (!e2eOn) throw new LedgerError('NOT_FOUND', 'Not found')
    const body = await c.req.json<{ epoch: number; envelopes: { userId: string; sealedKey: string }[] }>()
    return c.json(await repo.rotateGroup(await actor(c), c.req.param('id'), body.epoch, body.envelopes ?? []))
  })
  app.post('/api/groups/:id/e2e/migrate/start', async (c) => {
    if (!e2eOn) throw new LedgerError('NOT_FOUND', 'Not found')
    return c.json(await repo.startMigration(await actor(c), c.req.param('id')))
  })
  app.post('/api/groups/:id/e2e/migrate/commit', async (c) => {
    if (!e2eOn) throw new LedgerError('NOT_FOUND', 'Not found')
    return c.json(await repo.commitMigration(await actor(c), c.req.param('id'), await c.req.json()))
  })
  app.post('/api/groups/:id/e2e/envelopes', async (c) => {
    if (!e2eOn) throw new LedgerError('NOT_FOUND', 'Not found')
    const body = await c.req.json<{ epoch: number; envelopes: { userId: string; sealedKey: string }[] }>()
    return c.json(await repo.shareEnvelopes(await actor(c), c.req.param('id'), body.epoch, body.envelopes ?? []))
  })
  app.post('/api/groups/:id/categories', async (c) => c.json(await repo.createCategory(await actor(c), c.req.param('id'), await c.req.json())))
  app.patch('/api/groups/:id/categories/:categoryId', async (c) => {
    await repo.renameCategory(await actor(c), c.req.param('id'), c.req.param('categoryId'), await c.req.json())
    return c.json({ ok: true })
  })
  app.delete('/api/groups/:id/categories/:categoryId', async (c) => {
    await repo.deleteCategory(await actor(c), c.req.param('id'), c.req.param('categoryId'))
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/expenses', async (c) => {
    const body = await c.req.json()
    return c.json(await repo.createExpense(await actor(c), c.req.param('id'), body))
  })
  /** The exchange rate an expense in ?from= dated ?date= would get in this group's currency (cached; same call the save makes). */
  app.get('/api/groups/:id/fx', async (c) => c.json(await repo.fxQuote(await actor(c), c.req.param('id'), c.req.query('from') ?? '', c.req.query('date') ?? '')))
  app.get('/api/groups/:id/expenses/:expenseId', async (c) => c.json(await repo.expenseDetail(await actor(c), c.req.param('id'), c.req.param('expenseId'))))
  app.patch('/api/groups/:id/expenses/:expenseId', async (c) => {
    const body = await c.req.json()
    await repo.updateExpense(await actor(c), c.req.param('id'), c.req.param('expenseId'), body)
    return c.json({ ok: true })
  })
  app.delete('/api/groups/:id/expenses/:expenseId', async (c) => {
    // The version comes from ?version= or a JSON body; a delete without one is refused (409 STALE).
    const raw = c.req.query('version') ?? (await c.req.json().catch(() => null) as { version?: unknown } | null)?.version
    const version = raw === undefined || raw === null || raw === '' ? undefined : Number(raw)
    await repo.deleteExpense(await actor(c), c.req.param('id'), c.req.param('expenseId'), version)
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/expenses/:expenseId/restore', async (c) => {
    await repo.restoreExpense(await actor(c), c.req.param('id'), c.req.param('expenseId'))
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/expenses/:expenseId/move', async (c) => {
    const body = await c.req.json<{ destinationGroupId: string }>()
    await repo.moveExpense(await actor(c), c.req.param('id'), c.req.param('expenseId'), body.destinationGroupId)
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/expenses/:expenseId/images', async (c) => {
    const body = await c.req.json<{ contentType: string; dataBase64: string }>()
    return c.json(await repo.addImage(await actor(c), c.req.param('id'), c.req.param('expenseId'), body.contentType, body.dataBase64))
  })
  // Receipt photo: one per expense. Raw image bytes in the body (not JSON); members only, checked on every request.
  const photoTooBig = (c: { json: Function }) => c.json({ error: { code: 'PHOTO_TOO_LARGE', message: 'That photo is over 5 MB. Choose a smaller one.' } }, 413)
  app.put('/api/groups/:id/expenses/:expenseId/photo', bodyLimit({ maxSize: PHOTO_MAX_BYTES, onError: photoTooBig as never }), async (c) => {
    const who = await actor(c)
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    return c.json({ photo: await repo.setExpensePhoto(who, c.req.param('id'), c.req.param('expenseId'), bytes) })
  })
  app.get('/api/groups/:id/expenses/:expenseId/photo', async (c) => {
    const found = await repo.readExpensePhoto(await actor(c), c.req.param('id'), c.req.param('expenseId'))
    return new Response(found.bytes as unknown as ArrayBuffer, {
      status: 200,
      headers: {
        'content-type': found.contentType,
        'content-length': String(found.bytes.length),
        'cache-control': 'private, no-store',
        'content-disposition': 'inline',
        'content-security-policy': "default-src 'none'; sandbox",
        'cross-origin-resource-policy': 'same-origin',
      },
    })
  })
  app.delete('/api/groups/:id/expenses/:expenseId/photo', async (c) => {
    await repo.removeExpensePhoto(await actor(c), c.req.param('id'), c.req.param('expenseId'))
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/settlements', async (c) => c.json(await repo.createSettlement(await actor(c), c.req.param('id'), await c.req.json())))
  app.delete('/api/groups/:id/settlements/:settlementId', async (c) => {
    await repo.deleteSettlement(await actor(c), c.req.param('id'), c.req.param('settlementId'))
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/settlements/:settlementId/restore', async (c) => {
    await repo.restoreSettlement(await actor(c), c.req.param('id'), c.req.param('settlementId'))
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/settlements/:settlementId/move', async (c) => {
    const body = await c.req.json<{ destinationGroupId: string }>()
    await repo.moveSettlement(await actor(c), c.req.param('id'), c.req.param('settlementId'), body.destinationGroupId)
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/nudges', async (c) => {
    await repo.nudge(await actor(c), c.req.param('id'), (await c.req.json<{ toParticipantId: string }>()).toParticipantId)
    return c.json({ ok: true })
  })
  app.post('/api/groups/:id/recurrences', async (c) => c.json(await repo.createRecurrence(await actor(c), c.req.param('id'), await c.req.json())))
  app.get('/api/groups/:id/activity', async (c) => c.json(await repo.listActivity(await actor(c), c.req.param('id'))))
  app.get('/api/groups/:id/feed', async (c) => c.json(await repo.feed(await actor(c), { groupId: c.req.param('id'), limit: c.req.query('limit'), cursor: c.req.query('cursor') })))
  // `?groupId=` narrows it to one group (members only), the same page as /api/groups/:id/feed.
  // The All view: one section per group with activity (its newest `per` entries, default 4, and its total), latest activity first.
  app.get('/api/feed/sections', async (c) => c.json(await repo.feedSections(await actor(c), { per: c.req.query('per') })))
  app.get('/api/feed', async (c) => c.json(await repo.feed(await actor(c), { groupId: c.req.query('groupId') || undefined, limit: c.req.query('limit'), cursor: c.req.query('cursor') })))
  app.get('/api/groups/:id/charts', async (c) => c.json(await repo.charts(await actor(c), c.req.param('id'), c.req.query('from'), c.req.query('to'))))
  app.get('/api/groups/:id/comments', async (c) => c.json(await repo.comments(await actor(c), c.req.param('id'), c.req.query('targetId') ?? '')))
  app.post('/api/groups/:id/comments', async (c) => {
    const body = await readBody(c)
    if (!body) throw new LedgerError('BAD_COMMENT', 'Send a JSON object')
    return c.json(await repo.addComment(await actor(c), c.req.param('id'), body.targetType, body.targetId, body.body, { epoch: typeof body.epoch === 'number' ? body.epoch : undefined, ciphertext: typeof body.ciphertext === 'string' ? body.ciphertext : undefined, id: typeof body.id === 'string' ? body.id : undefined }))
  })
  app.delete('/api/groups/:id/comments/:commentId', async (c) => {
    await repo.deleteComment(await actor(c), c.req.param('id'), c.req.param('commentId'))
    return c.json({ ok: true })
  })
  app.get('/api/groups/:id/export.csv', async (c) => {
    const csv = await repo.exportGroup(await actor(c), c.req.param('id'))
    return c.text(csv, 200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="divvy.csv"' })
  })

  app.get('/api/invites/:token/preview', async (c) => c.json(await repo.publicInvitePreview(c.req.param('token'))))
  app.get('/api/invites/:token', async (c) => c.json(await repo.previewInvite(await actor(c), c.req.param('token'))))
  app.post('/api/invites/:token/accept', async (c) => c.json(await repo.acceptInvite(await actor(c), c.req.param('token'))))
  app.get('/api/people/:id', async (c) => c.json(await repo.person(await actor(c), c.req.param('id'))))
  app.post('/api/settle-all', async (c) => {
    const body = await c.req.json<{ otherParticipantId: string; lines: { groupId: string; fromId: string; toId: string; minor: number }[] }>()
    await repo.settleAll(await actor(c), body.otherParticipantId, body.lines)
    return c.json({ ok: true })
  })
  app.get('/api/search', async (c) => c.json(await repo.search(await actor(c), c.req.query('q') ?? '')))
  app.get('/api/me/charts', async (c) => c.json(await repo.personalCharts(await actor(c), c.req.query('from') ?? '0001-01-01', c.req.query('to') ?? '9999-12-31')))
  app.get('/api/notifications', async (c) => c.json(await repo.notifications(await actor(c))))
  app.post('/api/notifications/read', async (c) => {
    await repo.readNotifications(await actor(c))
    return c.json({ ok: true })
  })
  app.post('/api/blocks', async (c) => {
    const who = await actor(c)
    const blockBody = await c.req.json<{ userId?: unknown }>().catch(() => null)
    if (typeof blockBody?.userId !== 'string' || !blockBody.userId) throw new LedgerError('BAD_BLOCK', 'Choose who to block')
    await repo.block(who, blockBody.userId)
    return c.json({ ok: true })
  })
  app.post('/api/reports', async (c) => {
    const body = await c.req.json<{ targetType: string; targetId: string; reason: string }>()
    await repo.report(await actor(c), body.targetType, body.targetId, body.reason)
    return c.json({ ok: true })
  })

  app.post('/api/dev/seed', async (c) => {
    if (!devRoutes) return c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
    const result = await repo.seed()
    setCookie(c, COOKIE, result.token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 24 * 30 })
    return c.json(result)
  })
  app.get('/api/dev/outbox', async (c) => {
    if (!devRoutes) return c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
    return c.json(await repo.outbox())
  })
  app.post('/api/admin/users/:id/suspend', async (c) => {
    if (!adminToken || c.req.header('x-admin-token') !== adminToken) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Admin token required' } }, 403)
    }
    await repo.suspend(c.req.param('id'))
    return c.json({ ok: true })
  })

  // Anything else under /api is a JSON 404 in the usual error shape (never the SPA shell or plain text).
  const apiNotFound = (c: { json: Function }) => c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
  app.all('/api', apiNotFound as never)
  app.all('/api/*', apiNotFound as never)

  // The Expo web export (WEB_DIST): static files, then the SPA shell for any other non-/api GET.
  app.get('*', async (c, next) => {
    // Judge the raw request target (the node adapter's URL parsing already collapsed /%2e%2e/ and /../).
    const raw = (c.env as { incoming?: { url?: string } } | undefined)?.incoming?.url
    const rawPath = typeof raw === 'string' && raw.startsWith('/') ? (raw.split(/[?#]/)[0] ?? raw) : null
    const pathname = new URL(c.req.url).pathname
    if (rawPath !== null && rawPath !== pathname && rawPath.split('/').some((part) => part.startsWith('.') || /^%2e/i.test(part))) {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' } })
    }
    const found = await web.serve(rawPath ?? pathname)
    if (!found) return next()
    return new Response(c.req.method === 'HEAD' ? null : found.body as unknown as ArrayBuffer, { status: found.status, headers: found.headers })
  })

  return { app, repo }
}

/** True when a JSON text holds a NUL in any string value or key. Text that does not parse is left for the route to refuse. */
export function jsonHasNul(text: string): boolean {
  let found = false
  try {
    JSON.parse(text, (key, value) => {
      if (key.includes('\u0000') || (typeof value === 'string' && value.includes('\u0000'))) found = true
      return value
    })
  } catch { return false }
  return found
}
