import {
  DEFAULT_CATEGORY_ID,
  FX_CURRENCIES,
  FEED_KINDS,
  LedgerError,
  AMOUNT_ERROR,
  assertAmount,
  assertExpenseCap,
  assertInvolved,
  assertIsoDate,
  assertRate,
  assertNotFuture,
  assertPayers,
  buildFeedEntry,
  calendarDateInTimeZone,
  clampFeedLimit,
  clampSectionRows,
  decodeFeedCursor,
  encodeFeedCursor,
  canMove,
  canRemove,
  categoryTotals,
  chartEntries,
  monthlyTotals,
  checkVersion,
  computeShares,
  convertMinor,
  exponentOf,
  fillFromRate,
  formatMoney,
  settleItemizedBill,
  nextMoneyFields,
  nextOccurrence,
  participantNets,
  paymentBetween,
  personalChartShares,
  type ChartExpense,
  type FeedChange,
  type FeedEntry,
  type FeedPage,
  type FeedSections,
  retargetSettlement,
  suggestedPayments,
  type Frequency,
  type LedgerExpense,
  type LedgerSettlement,
  type SplitSpec,
  splitFromStored,
  splitToStored,
  shareGapMessage,
  PAY_PROVIDERS,
  assertHandle,
  deletedMemberLabels,
  deletionTimestampMs,
  type PayHandles,
  type PayProvider,
} from '@divvy/domain'
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Sql } from './db.ts'
import { checkPhoto, newPhotoId, type PhotoStore } from './photos.ts'
import {
  ENCRYPTED_ACTIVITY,
  ENCRYPTED_GROUP_NAME,
  ENCRYPTED_NOTICE_BODY,
  ENCRYPTED_NOTICE_TITLE,
  assertClientCanOpenEncrypted,
  assertCiphertext,
  assertCurrentEpoch,
  envelopeFor,
  groupEncryption,
  listRecords,
  markGroupEncrypted,
  putRecord,
  recordStamp,
  type EncryptedCreate,
} from './e2e-groups.ts'

type FeedRow = { id: string; group_id: string; actor_participant_id: string | null; actor_name: string | null; kind: string; summary: string; payload: string; at: string }
type Actor = { userId: string; email: string; participantId: string; displayName: string; homeCurrency: string }

type ExpenseInput = {
  description?: string
  date?: string
  categoryId?: string
  kind?: 'expense' | 'reimbursement'
  originalMinor?: number
  originalCurrency?: string
  settlementMinor?: number
  /** A rate typed by the user (target units per 1 source unit). Wins over the fetched ECB rate. */
  rate?: string
  payers?: { participantId: string; minor: number }[]
  split?: SplitSpec
  /** Default (absent or 'payer'): leftover cents go to the payer first, then member order. 'legacy' keeps the old lowest-id rule. */
  rounding?: 'payer' | 'legacy'
  items?: { label: string; minor: number; participantIds: string[] }[]
  taxMinor?: number
  tipMinor?: number
  discountMinor?: number
  version?: number
  epoch?: number
  ciphertext?: string
}

/**
 * A group currency has to be a real ISO 4217 code: one the rate source lists, or one the runtime knows (KWD and the other
 * three-decimal currencies work with manual rates). A well-formed made-up code like ZZZ is refused.
 */
const KNOWN_CURRENCIES = new Set<string>([...FX_CURRENCIES.map((row) => row.code), ...Intl.supportedValuesOf('currency')])
function assertSupportedCurrency(code: string) {
  if (!KNOWN_CURRENCIES.has(code)) throw new LedgerError('BAD_CURRENCY', `${code} is not a currency Divvy supports`)
}

const newId = () => randomUUID()
/** PGlite (and postgres) hand back timestamptz as Date; String(date) is weekday-first and must not be used for ordering. */
const isoTimestamp = (value: unknown): string | null => {
  if (value == null || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}
const newToken = () => randomBytes(32).toString('base64url')
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
// A code is hashed with its own login row's token hash, so the same 6 digits never hash alike twice.
const hashCode = (code: string, rowHash: string) => createHash('sha256').update(`${rowHash}:${code}`).digest('hex')
export const CODE_MAX_ATTEMPTS = 5
const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}

/** 401 sign-in code errors; attemptsLeft is sent back for BAD_CODE. */
export const COMMENT_TARGETS = ['expense', 'settlement'] as const
export const COMMENT_MAX = 2000

export class CodeError extends LedgerError {
  constructor(code: 'BAD_CODE' | 'CODE_LOCKED' | 'CODE_EXPIRED', message: string, readonly attemptsLeft?: number) {
    super(code, message)
  }
}

export class Repo {
  constructor(
    private sql: Sql,
    private deps: {
      now: () => Date
      rateFor: (from: string, to: string, date: string) => Promise<string>
      /** Like rateFor but also says which day's published rate it was (weekends and holidays use the previous business day). */
      quote: (from: string, to: string, date: string) => Promise<{ rate: string; rateDate: string }>
      webOrigin: string
      /** Where receipt photo files live. Left out, photos are refused (503) so a bare Repo never touches the disk. */
      photos?: PhotoStore
      e2e?: boolean
    },
  ) {}

  private async one<T>(text: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.sql.query<T>(text, params)
    return rows[0] ?? null
  }

  async requestMagicLink(email: string, purpose: 'login' | 'email_change' = 'login', userId?: string, next?: string | null) {
    const normalized = normalizeEmail(email)
    const nextPath = next == null ? null : cleanNextPath(next)
    const token = newToken()
    const rowHash = hashToken(token)
    const now = this.deps.now().getTime()
    const expires = new Date(now + 15 * 60 * 1000)
    // Sign-in also gets a 6-digit code (CSPRNG), valid 10 minutes, tied to this same row: using either
    // the code or the link marks the row used, so they are mutually exclusive.
    const code = purpose === 'login' ? String(randomInt(0, 1_000_000)).padStart(6, '0') : null
    const codeExpires = new Date(now + 10 * 60 * 1000)
    // Insert, then supersede every OTHER live code for this email, in one transaction under a per-email lock.
    // The lock serializes concurrent requests, so whichever commits last sees the others and wins: exactly one
    // live code remains. Superseded hashes are kept until they would have expired, so an old code is recognized
    // (CODE_EXPIRED) instead of counting as a wrong try. Earlier links still work until used or expired.
    await this.sql.tx(async (tx) => {
      if (code) await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`magic:${normalized}`])
      await tx.query(
        `insert into magic_links (token_hash, email, purpose, user_id, expires_at, next_path, code_hash, code_expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [rowHash, normalized, purpose, userId ?? null, expires.toISOString(), nextPath, code ? hashCode(code, rowHash) : null, code ? codeExpires.toISOString() : null],
      )
      if (code) {
        await tx.query(
          `update magic_links set code_superseded_at = now()
           where email = $1 and purpose = 'login' and code_expires_at is not null and code_superseded_at is null and token_hash <> $2`,
          [normalized, rowHash],
        )
      }
    })
    const url = `${this.deps.webOrigin}/login?token=${encodeURIComponent(token)}${nextPath ? `&next=${encodeURIComponent(nextPath)}` : ''}`
    if (code) {
      await this.sendEmail(
        normalized,
        `${code} is your Divvy sign-in code`,
        `Your Divvy code is ${code}. Enter it in the app. It expires in 10 minutes.\n\nOr open this link to sign in. It expires in 15 minutes.\n${url}`,
      )
    } else {
      await this.sendEmail(normalized, 'Your Divvy sign-in link', `Open this link to sign in. It expires in 15 minutes.\n${url}`)
    }
    return { token, url, code }
  }

  async verifyMagicLink(token: string) {
    const link = await this.one<{ email: string; purpose: string; user_id: string | null; expires_at: string; used_at: string | null; next_path: string | null }>(
      `select email, purpose, user_id, expires_at, used_at, next_path from magic_links where token_hash = $1`,
      [hashToken(token)],
    )
    if (!link || link.used_at || new Date(link.expires_at).getTime() < this.deps.now().getTime()) {
      throw new LedgerError('BAD_TOKEN', 'That sign-in link is no longer valid')
    }
    // Claim the row atomically so a link and its code (or two taps) can't both sign in.
    const claimed = await this.sql.query(`update magic_links set used_at = now(), code_hash = null where token_hash = $1 and used_at is null returning token_hash`, [hashToken(token)])
    if (!claimed.length) throw new LedgerError('BAD_TOKEN', 'That sign-in link is no longer valid')
    return this.completeSignIn(link)
  }

  /** Sign in with the 6-digit code from the email. Same result as verifyMagicLink. */
  async verifyCode(email: string, code: string) {
    const normalized = normalizeEmail(email)
    const row = await this.one<{ token_hash: string; email: string; purpose: string; user_id: string | null; expires_at: string; code_hash: string; code_expires_at: string; code_attempts: number; next_path: string | null }>(
      `select token_hash, email, purpose, user_id, expires_at, code_hash, code_expires_at, code_attempts, next_path from magic_links
       where email = $1 and purpose = 'login' and used_at is null and code_hash is not null and code_locked_at is null and code_superseded_at is null
       order by code_expires_at desc limit 1`,
      [normalized],
    )
    const expired = 'That code has expired. Get a new code below.'
    if (!row || new Date(row.code_expires_at).getTime() < this.deps.now().getTime()) throw new CodeError('CODE_EXPIRED', expired)
    if (!sameHash(row.code_hash, hashCode(code, row.token_hash))) {
      // A code from a superseded request is "expired", and does not count against the current code.
      if (await this.matchesSupersededCode(normalized, code)) throw new CodeError('CODE_EXPIRED', expired)
      const bumped = await this.sql.query<{ code_attempts: number }>(
        `update magic_links set code_attempts = code_attempts + 1 where token_hash = $1 and code_hash is not null and code_locked_at is null returning code_attempts`,
        [row.token_hash],
      )
      const attempts = bumped[0]?.code_attempts ?? CODE_MAX_ATTEMPTS
      if (attempts >= CODE_MAX_ATTEMPTS) {
        // Keep the hash (marked locked) so the old code is still recognized as superseded after a Resend.
        await this.sql.query(`update magic_links set code_locked_at = now() where token_hash = $1`, [row.token_hash])
        throw new CodeError('CODE_LOCKED', 'Too many tries. Get a new code below.')
      }
      const left = CODE_MAX_ATTEMPTS - attempts
      throw new CodeError('BAD_CODE', `That code isn’t right. ${left} ${left === 1 ? 'try' : 'tries'} left.`, left)
    }
    const claimed = await this.sql.query(
      `update magic_links set used_at = now(), code_hash = null
       where token_hash = $1 and used_at is null and code_hash is not null and code_locked_at is null and code_superseded_at is null returning token_hash`,
      [row.token_hash],
    )
    if (!claimed.length) throw new CodeError('CODE_EXPIRED', expired)
    return this.completeSignIn(row)
  }

  /** The id of the request whose code is current for this email (used to key the per-email code limit). */
  async currentCodeRequest(email: string) {
    const row = await this.one<{ token_hash: string }>(
      // The latest request, even if its code is locked or used, so locking doesn't reset the bucket.
      `select token_hash from magic_links
       where email = $1 and purpose = 'login' and code_expires_at is not null and code_superseded_at is null
       order by code_expires_at desc limit 1`,
      [normalizeEmail(email)],
    )
    return row?.token_hash ?? null
  }

  private async matchesSupersededCode(email: string, code: string) {
    const rows = await this.sql.query<{ token_hash: string; code_hash: string }>(
      `select token_hash, code_hash from magic_links
       where email = $1 and purpose = 'login' and code_hash is not null and code_superseded_at is not null and code_expires_at > $2`,
      [email, this.deps.now().toISOString()],
    )
    let hit = false
    for (const old of rows) hit = sameHash(old.code_hash, hashCode(code, old.token_hash)) || hit
    return hit
  }

  private async completeSignIn(link: { email: string; purpose: string; user_id: string | null; next_path: string | null }) {
    if (link.purpose === 'email_change') {
      if (!link.user_id) throw new LedgerError('BAD_TOKEN', 'That sign-in link is no longer valid')
      const taken = await this.one(`select id from users where email = $1 and id <> $2`, [link.email, link.user_id])
      if (taken) throw new LedgerError('BAD_EMAIL', 'That email is already on another account')
      await this.sql.query(`update users set email = $1 where id = $2`, [link.email, link.user_id])
    }
    const user = await this.ensureUser(link.purpose === 'email_change' ? link.email : link.email, undefined, link.purpose === 'email_change' ? link.user_id! : undefined)
    if (user.suspended_at) throw new LedgerError('SUSPENDED', 'This account is suspended')
    const session = await this.createSession(user.id)
    const claims = await this.claimRows(user.email)
    return { token: session, user: publicUser(user), claims, next: link.next_path ?? null }
  }

  /**
   * Sign in with a verified Google/Apple identity. Links by provider+sub; on first sign-in, matches an
   * existing user by verified email (or creates one). Returns the same shape as verifyMagicLink.
   */
  async signInWithIdentity(identity: { provider: string; sub: string; email: string | null; emailVerified: boolean; name: string | null; mayLink?: boolean }, next: string | null) {
    const linked = await this.one<{ user_id: string }>(`select user_id from user_identities where provider = $1 and sub = $2`, [identity.provider, identity.sub])
    let userId = linked?.user_id
    if (!userId) {
      if (!identity.email || !identity.emailVerified) throw new LedgerError('EMAIL_UNVERIFIED', 'Your account email isn’t verified. Verify it, then try again.')
      const email = normalizeEmail(identity.email)
      const name = identity.name?.trim() ? identity.name.trim().slice(0, 60) : undefined
      if (identity.mayLink === false) {
        // Not allowed to take over an existing account by email; a new account is fine when the email is free.
        const taken = await this.one<{ id: string }>(`select id from users where email = $1 and deleted_at is null`, [email])
        if (taken) throw new LedgerError('EMAIL_IN_USE', 'An account already uses this email. Sign in the way you did before.')
      }
      const user = await this.ensureUser(email, name)
      userId = user.id
      await this.sql.query(
        `insert into user_identities (provider, sub, user_id, email) values ($1,$2,$3,$4) on conflict (provider, sub) do nothing`,
        [identity.provider, identity.sub, userId, email],
      )
      const winner = await this.one<{ user_id: string }>(`select user_id from user_identities where provider = $1 and sub = $2`, [identity.provider, identity.sub])
      userId = winner!.user_id
    }
    const user = await this.mustUser(userId)
    if (user.deleted_at) throw new LedgerError('UNAUTHENTICATED', 'Sign in')
    if (user.suspended_at) throw new LedgerError('SUSPENDED', 'This account is suspended')
    const session = await this.createSession(user.id)
    const claims = await this.claimRows(user.email)
    return { token: session, user: publicUser(user), claims, next }
  }

  /** True when an account with this email exists and is suspended. */
  async isSuspendedEmail(email: string) {
    const row = await this.one<{ suspended_at: string | null }>(`select suspended_at from users where email = $1`, [normalizeEmail(email)])
    return !!row?.suspended_at
  }

  /** Records a provider ID token as used until it expires; a second use is a replay (401 BAD_TOKEN). */
  async consumeIdToken(provider: string, key: string, exp: number | null) {
    const now = this.deps.now()
    const expires = new Date(exp ? exp * 1000 : now.getTime() + 60 * 60 * 1000)
    await this.sql.query(`delete from used_id_tokens where expires_at < $1`, [now.toISOString()])
    const inserted = await this.sql.query(
      `insert into used_id_tokens (provider, token_key, expires_at) values ($1,$2,$3) on conflict do nothing returning token_key`,
      [provider, key, expires.toISOString()],
    )
    if (!inserted.length) throw new LedgerError('BAD_TOKEN', 'That sign-in didn’t work. Try again.')
  }

  async logout(token: string) {
    await this.sql.query(`delete from sessions where token_hash = $1`, [hashToken(token)])
  }

  /** What the confirm screen needs: open balances, solo-group count, and whether Apple must confirm. */
  async deletionPreview(actor: Actor) {
    const memberships = await this.sql.query<{ group_id: string }>(
      `select group_id from memberships where participant_id = $1 and removed_at is null`,
      [actor.participantId],
    )
    const balances: { groupId: string; groupName: string; currency: string; netMinor: number }[] = []
    let soloGroupCount = 0
    for (const membership of memberships) {
      const members = (await this.memberRows(membership.group_id)).filter((member) => !member.removed_at)
      if (members.length <= 1) {
        soloGroupCount += 1
        continue
      }
      const group = await this.mustGroup(membership.group_id)
      const encryption = await groupEncryption(this.sql, membership.group_id)
      if (encryption?.encryption_state === 'encrypted') continue
      const ledger = await this.loadLedger(membership.group_id)
      const netMinor = participantNets(ledger.expenses, ledger.settlements).get(actor.participantId) ?? 0
      if (netMinor !== 0) {
        balances.push({ groupId: group.id, groupName: group.name, currency: group.settlement_currency, netMinor })
      }
    }
    const apple = await this.one<{ ok: number }>(
      `select 1 as ok from user_identities where user_id = $1 and provider = 'apple'`,
      [actor.userId],
    )
    return { balances, soloGroupCount, appleLinked: Boolean(apple) }
  }

  /**
   * Immediate account deletion. Shared-group expenses and settlements stay so nobody else's balances move.
   * Solo groups (only this member left) are removed. Sessions, identities, payment handles and PII go now.
   */
  async deleteAccount(actor: Actor) {
    const user = await this.mustUser(actor.userId)
    if (user.deleted_at) return
    const now = this.deps.now().toISOString()
    const memberships = await this.sql.query<{ group_id: string }>(
      `select group_id from memberships where participant_id = $1`,
      [actor.participantId],
    )
    const solo: string[] = []
    for (const membership of memberships) {
      const others = await this.one<{ count: string }>(
        `select count(*) as count from memberships where group_id = $1 and participant_id <> $2 and removed_at is null`,
        [membership.group_id, actor.participantId],
      )
      if (Number(others?.count ?? 0) === 0) solo.push(membership.group_id)
    }
    const photoIds: string[] = []
    await this.sql.tx(async (sql) => {
      await sql.query(`delete from sessions where user_id = $1`, [actor.userId])
      await sql.query(`delete from user_identities where user_id = $1`, [actor.userId])
      await sql.query(`delete from e2e_device_links where user_id = $1`, [actor.userId])
      await sql.query(`delete from e2e_key_wraps where user_id = $1`, [actor.userId])
      await sql.query(`delete from e2e_passkeys where user_id = $1`, [actor.userId])
      await sql.query(`delete from e2e_identity_keys where user_id = $1`, [actor.userId])
      await sql.query(`delete from notifications where user_id = $1`, [actor.userId])
      await sql.query(`delete from magic_links where email = $1 or user_id = $2`, [user.email, actor.userId])
      await sql.query(
        `update invites set expires_at = $1, token = null where created_by_user_id = $2 and accepted_at is null`,
        [now, actor.userId],
      )
      await sql.query(
        `update users set email = $1, display_name = 'Deleted user', venmo_handle = null, paypal_handle = null,
           cashapp_handle = null, zelle_handle = null, deleted_at = $2 where id = $3`,
        [`deleted+${actor.userId}@deleted.invalid`, now, actor.userId],
      )
      await sql.query(
        `update participants set display_name = 'Deleted user', email = null, deleted_at = $1 where id = $2`,
        [now, actor.participantId],
      )
      for (const membership of memberships) {
        if (solo.includes(membership.group_id)) continue
        await this.rewriteDeletedActivity(sql, membership.group_id)
        const encryption = await groupEncryption(sql, membership.group_id)
        if (encryption?.encryption_state === 'encrypted') {
          await sql.query(`update groups set rotation_pending = true where id = $1`, [membership.group_id])
          await sql.query(`delete from e2e_group_envelopes where group_id = $1 and user_id = $2`, [membership.group_id, actor.userId])
        }
      }
      for (const groupId of solo) {
        const photos = await sql.query<{ id: string }>(
          `select ph.id from expense_photos ph join expenses e on e.id = ph.expense_id where e.group_id = $1`,
          [groupId],
        )
        photoIds.push(...photos.map((row) => row.id))
        await this.wipeGroup(sql, groupId)
      }
    })
    if (this.deps.photos) {
      for (const id of photoIds) await this.deps.photos.remove(id).catch(() => undefined)
    }
  }

  private async wipeGroup(sql: Sql, groupId: string) {
    const expenses = await sql.query<{ id: string }>(`select id from expenses where group_id = $1`, [groupId])
    for (const expense of expenses) {
      await sql.query(`delete from images where expense_id = $1`, [expense.id])
    }
    await sql.query(`delete from expenses where group_id = $1`, [groupId])
    await sql.query(`delete from settlements where group_id = $1`, [groupId])
    await sql.query(`delete from comments where group_id = $1`, [groupId])
    await sql.query(`delete from activity where group_id = $1`, [groupId])
    await sql.query(`delete from invites where group_id = $1`, [groupId])
    await sql.query(`delete from nudges where group_id = $1`, [groupId])
    await sql.query(`delete from recurrences where group_id = $1`, [groupId])
    await sql.query(`delete from notifications where group_id = $1`, [groupId])
    await sql.query(`delete from groups where id = $1`, [groupId])
  }

  async actorFromToken(token: string | null): Promise<Actor | null> {
    if (!token) return null
    const row = await this.one<{
      id: string
      email: string
      display_name: string
      home_currency: string
      suspended_at: string | null
      deleted_at: string | null
      participant_id: string
      expires_at: string
    }>(
      `select u.id, u.email, u.display_name, u.home_currency, u.suspended_at, u.deleted_at, p.id as participant_id, s.expires_at
       from sessions s
       join users u on u.id = s.user_id
       join participants p on p.user_id = u.id
       where s.token_hash = $1`,
      [hashToken(token)],
    )
    if (!row || new Date(row.expires_at).getTime() < this.deps.now().getTime()) return null
    if (row.deleted_at) return null
    if (row.suspended_at) throw new LedgerError('SUSPENDED', 'This account is suspended')
    return {
      userId: row.id,
      email: row.email,
      participantId: row.participant_id,
      displayName: row.display_name,
      homeCurrency: row.home_currency,
    }
  }

  async updateMe(actor: Actor, patch: { displayName?: string; homeCurrency?: string; pay?: unknown }) {
    // Check every handle first so a bad one changes nothing.
    const pay = patch.pay === undefined ? null : parsePayPatch(patch.pay)
    if (patch.displayName !== undefined) {
      const name = cleanName(patch.displayName)
      await this.sql.query(`update users set display_name = $1 where id = $2`, [name, actor.userId])
      await this.sql.query(`update participants set display_name = $1 where id = $2`, [name, actor.participantId])
    }
    if (patch.homeCurrency !== undefined) {
      exponentOf(patch.homeCurrency)
      await this.sql.query(`update users set home_currency = $1 where id = $2`, [patch.homeCurrency.toUpperCase(), actor.userId])
    }
    if (pay) {
      for (const [provider, value] of Object.entries(pay)) {
        await this.sql.query(`update users set ${PAY_COLUMNS[provider as PayProvider]} = $1 where id = $2`, [value, actor.userId])
      }
    }
    const user = await this.mustUser(actor.userId)
    return { ...publicUser(user), pay: await this.payHandlesOf(actor.userId) }
  }

  /** Your own saved payment names. */
  private async payHandlesOf(userId: string): Promise<PayHandles> {
    const row = await this.one<{ venmo_handle: string | null; paypal_handle: string | null; cashapp_handle: string | null; zelle_handle: string | null }>(
      `select venmo_handle, paypal_handle, cashapp_handle, zelle_handle from users where id = $1`,
      [userId],
    )
    return payHandlesFromRow(row)
  }

  async claims(actor: Actor) {
    return this.claimRows(actor.email)
  }

  async resolveClaim(actor: Actor, participantId: string, action: 'claim' | 'reject') {
    const row = await this.one<{ id: string; email: string | null; user_id: string | null }>(
      `select id, email, user_id from participants where id = $1`,
      [participantId],
    )
    if (!row || row.user_id || row.email?.toLowerCase() !== actor.email) {
      throw new LedgerError('NOT_FOUND', 'There is nothing to claim')
    }
    if (action === 'reject') {
      await this.sql.query(`update participants set email = null where id = $1`, [participantId])
      return
    }
    await this.sql.tx((sql) => this.merge(sql, participantId, actor.participantId))
  }

  async linkParticipants(actor: Actor, sourceId: string, targetId: string) {
    if (sourceId === targetId) return
    const source = await this.mustParticipant(sourceId)
    const target = await this.mustParticipant(targetId)
    if (source.user_id || target.user_id) {
      throw new LedgerError('BAD_LINK', 'Use claim when someone already has an account. Linking is for name-only people.')
    }
    const groups = await this.sql.query<{ group_id: string }>(
      `select distinct group_id from memberships where participant_id in ($1, $2)`,
      [sourceId, targetId],
    )
    for (const group of groups) {
      await this.requireMember(actor, group.group_id)
    }
    await this.sql.tx((sql) => this.merge(sql, sourceId, targetId))
  }

  async home(actor: Actor) {
    const memberships = await this.sql.query<{ group_id: string }>(
      `select group_id from memberships where participant_id = $1 and removed_at is null`,
      [actor.participantId],
    )
    const groups = []
    let estimate = 0
    let approximate = false
    let counted = 0
    for (const membership of memberships) {
      const detail = await this.balanceSummary(membership.group_id, actor.participantId)
      groups.push(detail.summary)
      counted += 1
      if (detail.summary.currency === actor.homeCurrency) {
        estimate += detail.summary.yourNetMinor
      } else if (detail.summary.yourNetMinor !== 0) {
        try {
          const today = calendarDateInTimeZone(detail.summary.timezone, this.deps.now())
          const rate = await this.deps.rateFor(detail.summary.currency, actor.homeCurrency, today)
          const sign = detail.summary.yourNetMinor < 0 ? -1 : 1
          estimate += sign * convertMinor(Math.abs(detail.summary.yourNetMinor), detail.summary.currency, rate, actor.homeCurrency)
          approximate = true
        } catch {
          approximate = true
        }
      }
    }
    groups.sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name))
    const unread = await this.one<{ count: string }>(
      `select count(*) as count from notifications where user_id = $1 and read_at is null`,
      [actor.userId],
    )
    return {
      you: { id: actor.participantId, name: actor.displayName, email: actor.email, homeCurrency: actor.homeCurrency, pay: await this.payHandlesOf(actor.userId) },
      groups,
      estimate: counted === 0 ? null : { homeCurrency: actor.homeCurrency, minor: estimate, approximate },
      unread: Number(unread?.count ?? 0),
    }
  }

  async createGroup(actor: Actor, input: { name: string; currency: string; timezone: string; emoji?: string | null; encrypted?: EncryptedCreate; clientVersion?: string }) {
    if (input.encrypted && !this.deps.e2e) throw new LedgerError('NOT_FOUND', 'Not found')
    if (this.deps.e2e && input.encrypted) assertClientCanOpenEncrypted(input.clientVersion)
    const name = input.encrypted ? ENCRYPTED_GROUP_NAME : cleanName(input.name)
    const emoji = input.encrypted ? null : cleanEmoji(input.emoji) ?? null
    if (typeof input.currency !== 'string') throw new LedgerError('BAD_CURRENCY', 'Choose a currency')
    const currency = input.currency.toUpperCase()
    exponentOf(currency)
    assertSupportedCurrency(currency)
    calendarDateInTimeZone(input.timezone, this.deps.now())
    const id = newId()
    await this.sql.query(
      `insert into groups (id, name, settlement_currency, timezone, emoji) values ($1,$2,$3,$4,$5)`,
      [id, name, currency, input.timezone, emoji],
    )
    await this.sql.query(
      `insert into memberships (group_id, participant_id, default_weight) values ($1,$2,1)`,
      [id, actor.participantId],
    )
    if (input.encrypted) {
      await markGroupEncrypted(this.sql, id, input.encrypted, actor.userId, this.deps.now().toISOString())
      await this.activity(this.sql, id, actor.participantId, 'group.created', ENCRYPTED_ACTIVITY, {})
    } else {
      await this.activity(this.sql, id, actor.participantId, 'group.created', `${actor.displayName} created the group`, {})
    }
    return this.groupDetail(actor, id, input.clientVersion)
  }

  async groupDetail(actor: Actor, groupId: string, clientVersion?: string, page?: { limit: number }) {
    await this.requireMember(actor, groupId)
    const group = await this.mustGroup(groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state === 'encrypted') {
      if (clientVersion !== undefined) assertClientCanOpenEncrypted(clientVersion)
      const encrypted = await this.encryptedGroupDetail(actor, group, encryption, page)
      const retained = await this.one<{ plaintext_retained: boolean }>(`select plaintext_retained from groups where id = $1`, [groupId])
      if (retained?.plaintext_retained) {
        const members = this.labeledMembers(await this.memberRows(groupId))
        const ledger = await this.loadLedger(groupId)
        return {
          ...encrypted,
          dualRead: true,
          plaintext: {
            name: group.name,
            expenses: ledger.views.filter((expense) => !expense.deleted),
            settlements: ledger.settlementViews.filter((settlement) => !settlement.deleted),
            members: members.map(publicMember),
          },
        }
      }
      return encrypted
    }
    const members = this.labeledMembers(await this.memberRows(groupId))
    const ledger = await this.loadLedger(groupId)
    const nets = participantNets(ledger.expenses, ledger.settlements)
    const payments = suggestedPayments(ledger.expenses, ledger.settlements, group.simplify)
    const categories = await this.sql.query<{ id: string; label: string; fixed: boolean; group_id: string | null }>(
      `select id, label, fixed, group_id from categories where group_id is null or group_id = $1 order by label`,
      [groupId],
    )
    const recurrences = await this.sql.query(
      `select id, description, category_id, frequency, next_date, end_date, paused, pause_reason, settlement_minor, payers, shares
       from recurrences where group_id = $1 order by description`,
      [groupId],
    )
    return {
      group: publicGroup(group),
      members: members.map(publicMember),
      yourParticipantId: actor.participantId,
      nets: members
        .filter((member) => !member.removed_at || (nets.get(member.id) ?? 0) !== 0)
        .map((member) => ({ participantId: member.id, name: member.display_name, netMinor: nets.get(member.id) ?? 0 })),
      payments,
      expenses: ledger.views.filter((expense) => !expense.deleted),
      settlements: ledger.settlementViews.filter((settlement) => !settlement.deleted),
      categories: categories.map((category) => ({ id: category.id, label: category.label, fixed: category.fixed })),
      recurrences: recurrences.map((row) => ({
        id: row.id,
        description: row.description,
        categoryId: row.category_id,
        frequency: row.frequency,
        nextDate: row.next_date,
        endDate: row.end_date,
        paused: row.paused === true,
        pauseReason: row.pause_reason,
        settlementMinor: Number(row.settlement_minor),
        payers: JSON.parse(String(row.payers)),
        shares: JSON.parse(String(row.shares)),
      })),
      currency: group.settlement_currency,
    }
  }

  private async encryptedGroupDetail(actor: Actor, group: GroupRow, encryption: { encryption_epoch: number; name_ciphertext: string | null; emoji_ciphertext: string | null }, page?: { limit: number }) {
    const members = this.labeledMembers(await this.memberRows(group.id))
    const records = await listRecords(this.sql, group.id)
    const stamp = recordStamp(records)
    const expenses = records.filter((row) => row.record_type === 'expense').sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || b.record_id.localeCompare(a.record_id))
    const visible = page
      ? [...records.filter((row) => row.record_type === 'member'), ...expenses.slice(0, page.limit)]
      : records
    const snapshot = await this.one<{ epoch: number; stamp: string; ciphertext: string; signature: string; signer_user_id: string; sign_public: string | null }>(
      `select s.epoch, s.stamp, s.ciphertext, s.signature, s.signer_user_id, i.sign_public
       from e2e_balance_snapshots s left join e2e_identity_keys i on i.user_id = s.signer_user_id
       where s.group_id = $1`,
      [group.id],
    )
    const snapshotReady = Boolean(snapshot && snapshot.stamp === stamp && Number(snapshot.epoch) === Number(encryption.encryption_epoch) && snapshot.sign_public)
    const shown = page ? visible : records
    return {
      group: {
        ...publicGroup(group),
        name: ENCRYPTED_GROUP_NAME,
        emoji: null,
        encryptionState: 'encrypted',
        encryptionEpoch: Number(encryption.encryption_epoch),
        nameCiphertext: encryption.name_ciphertext,
        emojiCiphertext: encryption.emoji_ciphertext,
        envelope: await envelopeFor(this.sql, group.id, actor.userId, Number(encryption.encryption_epoch)),
        rotationPending: Boolean((await this.one<{ rotation_pending: boolean }>(`select rotation_pending from groups where id = $1`, [group.id]))?.rotation_pending),
        envelopes: await this.sql.query<{ epoch: number; sealed_key: string }>(
          `select epoch, sealed_key from e2e_group_envelopes where group_id = $1 and user_id = $2 order by epoch`,
          [group.id, actor.userId],
        ).then((rows) => rows.map((row) => ({ epoch: Number(row.epoch), sealedKey: row.sealed_key }))),
      },
      members: members.map((member) => ({ ...publicMember(member), userId: member.removed_at ? null : member.user_id })),
      yourParticipantId: actor.participantId,
      nets: [],
      payments: [],
      expenses: [],
      settlements: [],
      categories: [],
      recurrences: [],
      pendingWraps: await this.sql.query<{ user_id: string }>(`select user_id from e2e_pending_wraps where group_id = $1`, [group.id]).then((rows) => rows.map((row) => row.user_id)),
      records: shown.map((row) => ({
        id: row.record_id,
        type: row.record_type,
        epoch: Number(row.epoch),
        version: Number(row.version),
        ciphertext: row.ciphertext,
      })),
      recordStamp: stamp,
      recordsComplete: shown.length === records.length,
      balanceSnapshot: snapshotReady && snapshot
        ? { epoch: Number(snapshot.epoch), stamp: snapshot.stamp, ciphertext: snapshot.ciphertext, signature: snapshot.signature, signerId: snapshot.signer_user_id, signPublic: snapshot.sign_public }
        : null,
      currency: group.settlement_currency,
    }
  }

  async syncEncryptedGroup(actor: Actor, groupId: string, query: { stamp?: string; epoch?: string; since?: string }) {
    await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state !== 'encrypted') throw new LedgerError('NOT_FOUND', 'Not found')
    const records = await listRecords(this.sql, groupId)
    const stamp = recordStamp(records)
    const epoch = Number(encryption.encryption_epoch)
    if (query.stamp === stamp && Number(query.epoch) === epoch) return { unchanged: true, stamp, epoch }
    const since = query.since && !Number.isNaN(Date.parse(query.since)) ? query.since : null
    const changed = records.filter((row) => (row.record_type === 'expense' || row.record_type === 'settlement') && (!since || String(row.updated_at) > since))
    const detail = await this.encryptedGroupDetail(actor, await this.mustGroup(groupId), encryption)
    return {
      unchanged: false,
      stamp,
      epoch,
      since: new Date().toISOString(),
      records: changed.map((row) => ({ id: row.record_id, type: row.record_type, epoch: Number(row.epoch), version: Number(row.version), ciphertext: row.ciphertext })),
      balanceSnapshot: detail.balanceSnapshot,
    }
  }

  async pageEncryptedRecords(actor: Actor, groupId: string, cursor: string | null, limit: number) {
    await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state !== 'encrypted') throw new LedgerError('NOT_FOUND', 'Not found')
    const records = (await listRecords(this.sql, groupId))
      .filter((row) => row.record_type === 'expense' || row.record_type === 'settlement')
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || b.record_id.localeCompare(a.record_id))
    const cursorOf = (row: { updated_at: string | Date; record_id: string }) => `${row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at)}|${row.record_id}`
    const start = cursor ? records.findIndex((row) => cursorOf(row) === cursor) + 1 : 0
    const slice = records.slice(Math.max(start, 0), Math.max(start, 0) + limit)
    const last = slice.at(-1)
    return {
      records: slice.map((row) => ({ id: row.record_id, type: row.record_type, epoch: Number(row.epoch), version: Number(row.version), ciphertext: row.ciphertext })),
      nextCursor: last && start + slice.length < records.length ? cursorOf(last) : null,
    }
  }

  async saveBalanceSnapshot(actor: Actor, groupId: string, input: { epoch?: number; stamp?: string; ciphertext?: string; signature?: string }) {
    await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state !== 'encrypted') throw new LedgerError('NOT_FOUND', 'Not found')
    assertCurrentEpoch(Number(encryption.encryption_epoch), input.epoch)
    const records = await listRecords(this.sql, groupId)
    const stamp = recordStamp(records)
    if (input.stamp !== stamp) throw new LedgerError('STALE', 'This group changed. Reload and try again.')
    const ciphertext = assertCiphertext(input.ciphertext, 'balance')
    const signature = assertCiphertext(input.signature, 'balance signature')
    await this.sql.query(
      `insert into e2e_balance_snapshots (group_id, epoch, stamp, ciphertext, signature, signer_user_id, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (group_id) do update set epoch = excluded.epoch, stamp = excluded.stamp, ciphertext = excluded.ciphertext, signature = excluded.signature, signer_user_id = excluded.signer_user_id, updated_at = excluded.updated_at`,
      [groupId, Number(encryption.encryption_epoch), stamp, ciphertext, signature, actor.userId, this.deps.now().toISOString()],
    )
    return { ok: true, stamp }
  }

  private async encryptedWrite(groupId: string, epoch: unknown) {
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state !== 'encrypted') return null
    const pending = await this.one<{ rotation_pending: boolean }>(`select rotation_pending from groups where id = $1`, [groupId])
    if (pending?.rotation_pending) throw new LedgerError('ROTATION_REQUIRED', 'This group key must be rotated before the next change')
    assertCurrentEpoch(Number(encryption.encryption_epoch), epoch)
    return encryption
  }

  async updateGroup(actor: Actor, groupId: string, patch: {
    name?: string
    timezone?: string
    simplify?: boolean
    confirm?: boolean
    currency?: string
    muted?: boolean
    emoji?: string | null
    nameCiphertext?: string
    emojiCiphertext?: string | null
    epoch?: number
  }, clientVersion?: string) {
    await this.requireMember(actor, groupId)
    const group = await this.mustGroup(groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state === 'encrypted') {
      if (patch.name !== undefined || patch.emoji !== undefined) {
        throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted groups accept a name or emoji only as ciphertext')
      }
      if (patch.nameCiphertext !== undefined || patch.emojiCiphertext !== undefined) {
        assertCurrentEpoch(Number(encryption.encryption_epoch), patch.epoch)
        if (patch.nameCiphertext !== undefined) {
          await this.sql.query(`update groups set name = $1, name_ciphertext = $2 where id = $3`, [ENCRYPTED_GROUP_NAME, assertCiphertext(patch.nameCiphertext, 'group name'), groupId])
        }
        if (patch.emojiCiphertext !== undefined) {
          await this.sql.query(`update groups set emoji = null, emoji_ciphertext = $1 where id = $2`, [patch.emojiCiphertext == null ? null : assertCiphertext(patch.emojiCiphertext, 'group emoji'), groupId])
        }
      }
    } else {
      const emoji = cleanEmoji(patch.emoji)
      if (emoji !== undefined) await this.sql.query(`update groups set emoji = $1 where id = $2`, [emoji, groupId])
      if (patch.name !== undefined) {
        await this.sql.query(`update groups set name = $1 where id = $2`, [cleanName(patch.name), groupId])
      }
    }
    if (patch.timezone) {
      calendarDateInTimeZone(patch.timezone, this.deps.now())
      await this.sql.query(`update groups set timezone = $1 where id = $2`, [patch.timezone, groupId])
      await this.activity(this.sql, groupId, actor.participantId, 'group.timezone', `${actor.displayName} changed the timezone`, {})
    }
    if (patch.muted !== undefined) {
      await this.sql.query(
        `update memberships set muted = $1 where group_id = $2 and participant_id = $3`,
        [patch.muted, groupId, actor.participantId],
      )
    }
    if (patch.simplify !== undefined && patch.simplify !== group.simplify) {
      if (!patch.simplify) {
        const existing = await this.one<{ count: string }>(
          `select count(*) as count from settlements where group_id = $1 and deleted_at is null`,
          [groupId],
        )
        if (Number(existing?.count ?? 0) > 0 && !patch.confirm) {
          throw new LedgerError(
            'CONFIRM',
            'This group already has settlements. Turning simplify off can make those payments look like they went to the wrong person. Confirm to continue.',
          )
        }
      }
      await this.sql.query(`update groups set simplify = $1 where id = $2`, [patch.simplify, groupId])
      await this.activity(
        this.sql,
        groupId,
        actor.participantId,
        'group.simplify',
        `${actor.displayName} turned simplify ${patch.simplify ? 'on' : 'off'}`,
        {},
      )
      await this.notifyGroup(groupId, actor.participantId, 'Simplify debts', `${actor.displayName} turned simplify ${patch.simplify ? 'on' : 'off'}`)
    }
    if (patch.currency !== undefined && typeof patch.currency !== 'string') throw new LedgerError('BAD_CURRENCY', 'Choose a currency')
    if (patch.currency !== undefined && !patch.currency.trim()) throw new LedgerError('BAD_CURRENCY', 'Choose a currency')
    if (patch.currency && patch.currency.toUpperCase() !== group.settlement_currency) {
      const nextCurrency = patch.currency.toUpperCase()
      exponentOf(nextCurrency)
      assertSupportedCurrency(nextCurrency)
      await this.changeCurrency(actor, group, nextCurrency)
    }
    return this.groupDetail(actor, groupId, clientVersion)
  }

  async archive(actor: Actor, groupId: string, archived: boolean) {
    await this.requireMember(actor, groupId)
    await this.sql.query(`update groups set archived_at = ${archived ? 'now()' : 'null'} where id = $1`, [groupId])
    await this.activity(this.sql, groupId, actor.participantId, archived ? 'group.archived' : 'group.unarchived', `${actor.displayName} ${archived ? 'archived' : 'unarchived'} the group`, {})
    return this.groupDetail(actor, groupId)
  }

  async deleteGroup(actor: Actor, groupId: string) {
    await this.requireMember(actor, groupId)
    const expenses = await this.one<{ count: string }>(`select count(*) as count from expenses where group_id = $1`, [groupId])
    const settlements = await this.one<{ count: string }>(`select count(*) as count from settlements where group_id = $1`, [groupId])
    if (Number(expenses?.count ?? 0) > 0 || Number(settlements?.count ?? 0) > 0) {
      throw new LedgerError('NOT_EMPTY', 'Only a group with no expenses and no settlements can be deleted')
    }
    await this.sql.query(`delete from groups where id = $1`, [groupId])
  }

  async addPerson(actor: Actor, groupId: string, input: { displayName?: string; email?: string; epoch?: number; nameCiphertext?: string }) {
    const { group } = await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    const encrypted = encryption?.encryption_state === 'encrypted'
    if (input.email) {
      const email = normalizeEmail(input.email)
      await this.assertInviteCap(actor.userId)
      const existing = await this.one<{ id: string }>(`select id from users where email = $1`, [email])
      if (existing) {
        if (await this.isBlocked(actor.userId, existing.id)) {
          throw new LedgerError('BLOCKED', 'You cannot invite this person')
        }
        const participant = await this.one<{ id: string }>(`select id from participants where user_id = $1`, [existing.id])
        if (!participant) throw new LedgerError('NOT_FOUND', 'Account is missing a profile')
        const membership = await this.membership(groupId, participant.id)
        if (membership && !membership.removed_at) throw new LedgerError('BAD_INVITE', 'They are already in this group')
        const token = await this.insertInvite(groupId, email, actor.userId)
        const encryption = await groupEncryption(this.sql, groupId)
        const inviteName = encryption?.encryption_state === 'encrypted' ? 'a Divvy group' : group.name
        await this.sendEmail(email, `Join ${inviteName} on Divvy`, `${actor.displayName} invited you to ${inviteName}.\n${this.inviteUrl(token)}`)
        await this.sql.query(
          `insert into notifications (id, user_id, kind, title, body, group_id, actor_participant_id, payload) values ($1,$2,'invite',$3,$4,$5,$6,$7)`,
          [newId(), existing.id, `Invite to ${inviteName}`, `${actor.displayName} invited you`, groupId, actor.participantId, '{}'],
        )
        return { status: 'invited' as const }
      }
      const participantId = newId()
      const name = encrypted ? null : cleanName(input.displayName || email.split('@')[0] || 'New person')
      if (encrypted) await this.storeEncryptedMemberName(groupId, participantId, encryption!, input)
      await this.sql.query(`insert into participants (id, display_name, email) values ($1,$2,$3)`, [participantId, name, encrypted ? null : email])
      await this.sql.query(`insert into memberships (group_id, participant_id) values ($1,$2)`, [groupId, participantId])
      await this.sendEmail(email, `You were added to ${encrypted ? 'a Divvy group' : group.name} on Divvy`, `${actor.displayName} added you to ${encrypted ? 'a Divvy group' : group.name}. Sign in with this email to claim the history.\n${this.deps.webOrigin}`)
      await this.activity(this.sql, groupId, actor.participantId, 'member.added', encrypted ? ENCRYPTED_ACTIVITY : `${actor.displayName} added ${name}`, { participantId })
      return { status: 'added' as const, participantId, suggestDefault: true }
    }
    const name = encrypted ? null : cleanName(input.displayName ?? '')
    const participantId = newId()
    if (encrypted) await this.storeEncryptedMemberName(groupId, participantId, encryption!, input)
    await this.sql.query(`insert into participants (id, display_name) values ($1,$2)`, [participantId, name])
    await this.sql.query(`insert into memberships (group_id, participant_id) values ($1,$2)`, [groupId, participantId])
    await this.activity(this.sql, groupId, actor.participantId, 'member.added', encrypted ? ENCRYPTED_ACTIVITY : `${actor.displayName} added ${name}`, { participantId })
    return { status: 'added' as const, participantId, suggestDefault: true }
  }

  private async storeEncryptedMemberName(groupId: string, participantId: string, encryption: { encryption_epoch: number }, input: { nameCiphertext?: string; epoch?: number }) {
    assertCurrentEpoch(Number(encryption.encryption_epoch), input.epoch)
    if (typeof input.nameCiphertext !== 'string') throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted member names must be sent as ciphertext')
    await putRecord(this.sql, groupId, participantId, 'member', Number(encryption.encryption_epoch), 1, input.nameCiphertext, this.deps.now().toISOString())
  }

  async groupInviteLink(actor: Actor, groupId: string) {
    await this.requireMember(actor, groupId)
    const existing = await this.one<{ token: string }>(
      `select token from invites
       where group_id = $1 and kind = 'group' and token is not null and accepted_at is null and expires_at > $2
       order by created_at desc
       limit 1`,
      [groupId, this.deps.now().toISOString()],
    )
    if (existing?.token) return { token: existing.token, url: this.inviteUrl(existing.token) }
    await this.assertInviteCap(actor.userId)
    const token = newToken()
    const expires = new Date(this.deps.now().getTime() + 14 * 24 * 60 * 60 * 1000)
    await this.sql.query(
      `insert into invites (id, group_id, email, token, token_hash, expires_at, created_by_user_id, kind)
       values ($1,$2,null,$3,$4,$5,$6,'group')`,
      [newId(), groupId, token, hashToken(token), expires.toISOString(), actor.userId],
    )
    return { token, url: this.inviteUrl(token) }
  }

  /** Unauthenticated preview: only the group name, inviter name, and status. Never members or emails. */
  async publicInvitePreview(token: string) {
    const invite = await this.one<{ group_id: string; expires_at: string; accepted_at: string | null; created_by_user_id: string }>(
      `select group_id, expires_at, accepted_at, created_by_user_id from invites where token_hash = $1`,
      [hashToken(token)],
    )
    if (!invite) throw new LedgerError('NOT_FOUND', 'That invite does not exist')
    const group = await this.one<{ name: string; archived_at: string | null }>(`select name, archived_at from groups where id = $1`, [invite.group_id])
    if (!group) throw new LedgerError('NOT_FOUND', 'That invite does not exist')
    const inviter = await this.one<{ display_name: string }>(`select display_name from users where id = $1`, [invite.created_by_user_id])
    const status = group.archived_at ? 'archived' as const
      : invite.accepted_at ? 'used' as const
      : new Date(invite.expires_at).getTime() < this.deps.now().getTime() ? 'expired' as const
      : 'valid' as const
    const encryption = await groupEncryption(this.sql, invite.group_id)
    return { groupName: encryption?.encryption_state === 'encrypted' ? 'a Divvy group' : group.name, inviterName: inviter?.display_name ?? null, status }
  }

  async previewInvite(actor: Actor, token: string) {
    // A current member reopening a link (even a used or expired one) gets the preview with youAreMember,
    // so the app can say "You're already in X" instead of "this link doesn't work".
    // An email invite stays private to its addressee, member or not.
    const raw = await this.one<{ group_id: string; kind: string | null; email: string | null }>(
      `select group_id, kind, email from invites where token_hash = $1`,
      [hashToken(token)],
    )
    if (raw && !isGroupInvite(raw) && raw.email !== actor.email) throw new LedgerError('FORBIDDEN', 'This invite was sent to a different email')
    const mine = raw ? await this.membership(raw.group_id, actor.participantId) : null
    const youAreMember = !!mine && !mine.removed_at
    const invite = youAreMember ? raw! : await this.mustInvite(token)
    if (!youAreMember && !isGroupInvite(invite) && invite.email !== actor.email) throw new LedgerError('FORBIDDEN', 'This invite was sent to a different email')
    const members = this.labeledMembers(await this.memberRows(invite.group_id))
    const blockedIds = new Set(
      (await this.sql.query<{ user_id: string }>(
        `select case when blocker_user_id = $1 then blocked_user_id else blocker_user_id end as user_id
         from blocks where blocker_user_id = $1 or blocked_user_id = $1`,
        [actor.userId],
      )).map((row) => row.user_id),
    )
    const group = await this.mustGroup(invite.group_id)
    return {
      group: { id: group.id, name: group.name },
      members: members.filter((member) => !member.removed_at).map((member) => ({
        id: member.id,
        name: member.display_name,
        blocked: member.user_id ? blockedIds.has(member.user_id) : false,
      })),
      kind: isGroupInvite(invite) ? 'group' as const : 'email' as const,
      youAreMember,
    }
  }

  async acceptInvite(actor: Actor, token: string) {
    const invite = await this.mustInvite(token)
    const target = await this.one<{ archived_at: string | null }>(`select archived_at from groups where id = $1`, [invite.group_id])
    if (target?.archived_at) throw new LedgerError('ARCHIVED', 'This group is archived and is not taking new members')
    const groupLink = isGroupInvite(invite)
    if (!groupLink && invite.email !== actor.email) throw new LedgerError('FORBIDDEN', 'This invite was sent to a different email')
    if (!groupLink && invite.email) {
      const ghost = await this.one<{ id: string }>(
        `select p.id from participants p
         join memberships m on m.participant_id = p.id
         where m.group_id = $1 and lower(p.email) = $2 and p.user_id is null`,
        [invite.group_id, invite.email],
      )
      if (ghost) {
        await this.sql.tx((sql) => this.merge(sql, ghost.id, actor.participantId))
      }
    }
    const membership = await this.membership(invite.group_id, actor.participantId)
    const alreadyIn = Boolean(membership && !membership.removed_at)
    if (!membership) {
      await this.sql.query(`insert into memberships (group_id, participant_id) values ($1,$2)`, [invite.group_id, actor.participantId])
    } else if (membership.removed_at) {
      await this.sql.query(`update memberships set removed_at = null where group_id = $1 and participant_id = $2`, [invite.group_id, actor.participantId])
    }
    if (!groupLink) {
      await this.sql.query(`update invites set accepted_at = now() where id = $1`, [invite.id])
    }
    if (!alreadyIn) {
      const encryption = await groupEncryption(this.sql, invite.group_id)
      await this.activity(this.sql, invite.group_id, actor.participantId, 'member.joined', encryption?.encryption_state === 'encrypted' ? ENCRYPTED_ACTIVITY : `${actor.displayName} joined`, {})
      if (encryption?.encryption_state === 'encrypted') {
        await this.sql.query(
          `insert into e2e_pending_wraps (group_id, user_id) values ($1,$2) on conflict do nothing`,
          [invite.group_id, actor.userId],
        )
      }
    }
    return this.groupDetail(actor, invite.group_id)
  }

  async removeMember(actor: Actor, groupId: string, participantId: string, rotation?: { epoch: number; envelopes: { userId: string; sealedKey: string }[] }) {
    await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    const encrypted = encryption?.encryption_state === 'encrypted'
    if (!encrypted) {
      const ledger = await this.loadLedger(groupId)
      const net = participantNets(ledger.expenses, ledger.settlements).get(participantId) ?? 0
      if (!canRemove(net)) {
        throw new LedgerError('OUTSTANDING', 'Settle their balance before removing them. Forgiveness is a settlement with a note.')
      }
    }
    if (encrypted) {
      if (!rotation || rotation.epoch !== Number(encryption!.encryption_epoch) + 1) {
        throw new LedgerError('ROTATION_REQUIRED', 'Removing a member must rotate the group key to the next epoch')
      }
    }
    const accounts = await this.sql.query<{ participant_id: string }>(
      `select m.participant_id from memberships m
       join participants p on p.id = m.participant_id
       where m.group_id = $1 and m.removed_at is null and p.user_id is not null`,
      [groupId],
    )
    const target = await this.mustParticipant(participantId)
    const history = await this.one<{ count: string }>(
      `select (select count(*) from expenses where group_id = $1) + (select count(*) from settlements where group_id = $1) as count`,
      [groupId],
    )
    if (target.user_id && accounts.length === 1 && accounts[0]?.participant_id === participantId && Number(history?.count ?? 0) > 0) {
      throw new LedgerError('LAST_MEMBER', 'The last person with an account cannot leave a group that has history. Archive it instead.')
    }
    const removedUser = target.user_id
    if (encrypted && rotation && removedUser && rotation.envelopes.some((row) => row.userId === removedUser)) {
      throw new LedgerError('BAD_WRAP', 'The removed member must not receive the new group key')
    }
    await this.sql.tx(async (sql) => {
      await sql.query(`update memberships set removed_at = now() where group_id = $1 and participant_id = $2`, [groupId, participantId])
      await this.pauseRecurrencesFor(groupId, participantId, sql)
      if (encrypted && rotation) {
        await sql.query(`update groups set encryption_epoch = $1 where id = $2`, [rotation.epoch, groupId])
        for (const envelope of rotation.envelopes) {
          await sql.query(
            `insert into e2e_group_envelopes (group_id, epoch, user_id, sealed_key) values ($1,$2,$3,$4)
             on conflict (group_id, epoch, user_id) do update set sealed_key = excluded.sealed_key`,
            [groupId, rotation.epoch, envelope.userId, envelope.sealedKey],
          )
        }
        if (removedUser) {
          await sql.query(`delete from e2e_pending_wraps where group_id = $1 and user_id = $2`, [groupId, removedUser])
          await sql.query(`delete from e2e_group_envelopes where group_id = $1 and user_id = $2`, [groupId, removedUser])
        }
      }
      await this.activity(sql, groupId, actor.participantId, 'member.removed', encrypted ? ENCRYPTED_ACTIVITY : `${target.display_name} left the group`, { participantId })
    })
  }

  async startMigration(actor: Actor, groupId: string) {
    if (!this.deps.e2e) throw new LedgerError('NOT_FOUND', 'Not found')
    await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state === 'encrypted') throw new LedgerError('ALREADY_ENCRYPTED', 'This group is already encrypted')
    const lock = await this.one<{ user_id: string }>(`select user_id from e2e_migration_locks where group_id = $1`, [groupId])
    if (lock && lock.user_id !== actor.userId) throw new LedgerError('MIGRATING', 'Another member is encrypting this group')
    await this.sql.query(
      `insert into e2e_migration_locks (group_id, user_id) values ($1,$2) on conflict (group_id) do update set user_id = excluded.user_id, started_at = now()`,
      [groupId, actor.userId],
    )
    await this.sql.query(`update groups set encryption_state = 'migrating' where id = $1`, [groupId])
    return this.groupDetail(actor, groupId)
  }

  async commitMigration(actor: Actor, groupId: string, input: {
    nameCiphertext: string
    envelope: string
    records: { id: string; type: string; ciphertext: string }[]
    envelopes?: { userId: string; sealedKey: string }[]
  }) {
    if (!this.deps.e2e) throw new LedgerError('NOT_FOUND', 'Not found')
    await this.requireMember(actor, groupId)
    const lock = await this.one<{ user_id: string }>(`select user_id from e2e_migration_locks where group_id = $1`, [groupId])
    if (!lock || lock.user_id !== actor.userId) throw new LedgerError('MIGRATING', 'Start encryption again before saving it')
    const now = this.deps.now().toISOString()
    const kept = await this.mustGroup(groupId)
    await markGroupEncrypted(this.sql, groupId, { nameCiphertext: input.nameCiphertext, envelope: input.envelope, epoch: 1 }, actor.userId, now)
    // Migration is non-destructive: restore the plaintext name and emoji so dual-read and rollback still work.
    await this.sql.query(`update groups set name = $1, emoji = $2, plaintext_retained = true where id = $3`, [kept.name, kept.emoji ?? null, groupId])
    for (const record of input.records ?? []) {
      await putRecord(this.sql, groupId, record.id, record.type, 1, 1, record.ciphertext, now)
    }
    for (const envelope of input.envelopes ?? []) {
      await this.sql.query(
        `insert into e2e_group_envelopes (group_id, epoch, user_id, sealed_key) values ($1,1,$2,$3) on conflict do nothing`,
        [groupId, envelope.userId, envelope.sealedKey],
      )
    }
    await this.sql.query(
      `update notifications set title = $1, body = $2 where group_id = $3`,
      ['Group update', 'Open Divvy to see what changed.', groupId],
    )
    await this.sql.query(`delete from e2e_migration_locks where group_id = $1`, [groupId])
    return this.groupDetail(actor, groupId)
  }

  async rotateGroup(actor: Actor, groupId: string, epoch: number, envelopes: { userId: string; sealedKey: string }[]) {
    await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state !== 'encrypted') throw new LedgerError('NOT_FOUND', 'Not found')
    const pending = await this.one<{ rotation_pending: boolean }>(`select rotation_pending from groups where id = $1`, [groupId])
    if (!pending?.rotation_pending) throw new LedgerError('BAD_WRAP', 'This group does not need a rotation')
    if (epoch !== Number(encryption.encryption_epoch) + 1) throw new LedgerError('STALE_EPOCH', 'Rotate to the next epoch')
    await this.sql.query(`update groups set encryption_epoch = $1, rotation_pending = false where id = $2`, [epoch, groupId])
    for (const envelope of envelopes) {
      await this.sql.query(
        `insert into e2e_group_envelopes (group_id, epoch, user_id, sealed_key) values ($1,$2,$3,$4)
         on conflict (group_id, epoch, user_id) do update set sealed_key = excluded.sealed_key`,
        [groupId, epoch, envelope.userId, envelope.sealedKey],
      )
    }
    return { ok: true, epoch }
  }

  async shareEnvelopes(actor: Actor, groupId: string, epoch: number, envelopes: { userId: string; sealedKey: string; epoch?: number }[]) {
    await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state !== 'encrypted') throw new LedgerError('NOT_FOUND', 'Not found')
    for (const envelope of envelopes) {
      const envelopeEpoch = envelope.epoch ?? epoch
      if (!Number.isInteger(envelopeEpoch) || envelopeEpoch < 1 || envelopeEpoch > Number(encryption.encryption_epoch)) {
        throw new LedgerError('STALE_EPOCH', 'Envelope epoch is outside this group history')
      }
      const member = await this.one<{ user_id: string }>(
        `select p.user_id from memberships m join participants p on p.id = m.participant_id
         where m.group_id = $1 and p.user_id = $2 and m.removed_at is null`,
        [groupId, envelope.userId],
      )
      if (!member) throw new LedgerError('NOT_FOUND', 'That person is not in this group')
      await this.sql.query(
        `insert into e2e_group_envelopes (group_id, epoch, user_id, sealed_key) values ($1,$2,$3,$4)
         on conflict (group_id, epoch, user_id) do update set sealed_key = excluded.sealed_key`,
        [groupId, envelopeEpoch, envelope.userId, envelope.sealedKey],
      )
      await this.sql.query(`delete from e2e_pending_wraps where group_id = $1 and user_id = $2`, [groupId, envelope.userId])
    }
    return { ok: true }
  }

  async setDefaults(actor: Actor, groupId: string, weights: { participantId: string; weight: number | null }[]) {
    await this.requireMember(actor, groupId)
    if (!Array.isArray(weights) || weights.some((entry) => !entry || typeof entry !== 'object' || typeof entry.participantId !== 'string')) {
      throw new LedgerError('BAD_SPLIT', 'Send a list of weights, one per person')
    }
    for (const entry of weights) {
      if (entry.weight !== null && (!Number.isInteger(entry.weight) || entry.weight < 0)) {
        throw new LedgerError('BAD_SPLIT', 'Weights must be zero or a positive integer')
      }
      await this.sql.query(
        `update memberships set default_weight = $1 where group_id = $2 and participant_id = $3 and removed_at is null`,
        [entry.weight, groupId, entry.participantId],
      )
    }
    await this.activity(this.sql, groupId, actor.participantId, 'group.defaults', `${actor.displayName} updated the default split`, {})
  }

  async createCategory(actor: Actor, groupId: string, input: string | { label?: string; ciphertext?: string; epoch?: number }) {
    await this.requireMember(actor, groupId)
    const body = typeof input === 'string' ? { label: input } : input
    const encryption = await groupEncryption(this.sql, groupId)
    const id = newId()
    if (encryption?.encryption_state === 'encrypted') {
      if (body.label !== undefined) throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted category labels must be sent as ciphertext')
      assertCurrentEpoch(Number(encryption.encryption_epoch), body.epoch)
      const ciphertext = assertCiphertext(body.ciphertext, 'category label')
      await this.sql.query(`insert into categories (id, group_id, label, fixed) values ($1,$2,'',false)`, [id, groupId])
      await putRecord(this.sql, groupId, id, 'category', Number(encryption.encryption_epoch), 1, ciphertext, this.deps.now().toISOString())
      return { id, label: '', fixed: false }
    }
    const label = cleanName(body.label ?? '')
    await this.sql.query(`insert into categories (id, group_id, label, fixed) values ($1,$2,$3,false)`, [id, groupId, label])
    return { id, label, fixed: false }
  }

  async renameCategory(actor: Actor, groupId: string, categoryId: string, input: string | { label?: string; ciphertext?: string; epoch?: number }) {
    await this.requireMember(actor, groupId)
    const category = await this.mustCategory(categoryId, groupId)
    const body = typeof input === 'string' ? { label: input } : input
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state === 'encrypted') {
      if (body.label !== undefined) throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted category labels must be sent as ciphertext')
      assertCurrentEpoch(Number(encryption.encryption_epoch), body.epoch)
      await this.sql.query(`update categories set label = '' where id = $1`, [category.id])
      await putRecord(this.sql, groupId, category.id, 'category', Number(encryption.encryption_epoch), 2, assertCiphertext(body.ciphertext, 'category label'), this.deps.now().toISOString())
      return
    }
    await this.sql.query(`update categories set label = $1 where id = $2`, [cleanName(body.label ?? ''), category.id])
  }

  async deleteCategory(actor: Actor, groupId: string, categoryId: string) {
    await this.requireMember(actor, groupId)
    const category = await this.mustCategory(categoryId, groupId)
    if (category.fixed) throw new LedgerError('BAD_CATEGORY', 'Built-in categories can be renamed, not deleted')
    const used = await this.one<{ count: string }>(
      `select (select count(*) from expenses where category_id = $1) + (select count(*) from recurrences where category_id = $1) as count`,
      [categoryId],
    )
    if (Number(used?.count ?? 0) > 0) {
      throw new LedgerError('IN_USE', 'Move expenses off this category before deleting it')
    }
    await this.sql.query(`delete from categories where id = $1`, [categoryId])
  }

  async createExpense(actor: Actor, groupId: string, input: ExpenseInput) {
    await this.requireMember(actor, groupId)
    const encrypted = await this.encryptedWrite(groupId, input.epoch)
    if (encrypted) {
      const id = typeof (input as { id?: string }).id === 'string' && /^[0-9a-f-]{36}$/i.test((input as { id?: string }).id!) ? (input as { id: string }).id : newId()
      const ciphertext = input.ciphertext
      if (typeof ciphertext !== 'string') throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted expenses must be sent as ciphertext')
      await this.sql.tx(async (sql) => {
        await sql.query(
          `insert into expenses (id, group_id, expense_date, description, category_id, kind, original_currency, original_minor, settlement_minor, version)
           values ($1,$2,$3,'', $4, 'expense', $5, 0, 0, 1)`,
          [id, groupId, '1970-01-01', 'cat_general', 'USD'],
        )
        await putRecord(sql, groupId, id, 'expense', Number(encrypted.encryption_epoch), 1, ciphertext, this.deps.now().toISOString())
        await this.activity(sql, groupId, actor.participantId, 'expense.created', ENCRYPTED_ACTIVITY, { expenseId: id })
      })
      await this.notifyGroup(groupId, actor.participantId, ENCRYPTED_NOTICE_TITLE, ENCRYPTED_NOTICE_BODY)
      return { id }
    }
    const prepared = await this.prepareExpense(actor, groupId, input, null)
    const id = newId()
    await this.sql.tx(async (sql) => {
      await this.insertExpense(sql, id, groupId, prepared, null)
      await this.activity(sql, groupId, actor.participantId, 'expense.created', `${actor.displayName} added ${expenseLabel(prepared.description)}`, {
        expenseId: id,
        settlementMinor: prepared.settlementMinor,
        originalMinor: prepared.originalMinor,
        originalCurrency: prepared.originalCurrency,
        description: prepared.description,
      })
      await this.history(sql, id, actor.participantId, 'created', null)
    })
    await this.notifyGroup(groupId, actor.participantId, prepared.description || `${actor.displayName} added an expense`, `${actor.displayName} added an expense for ${formatMoney(prepared.settlementMinor, prepared.groupCurrency)}`)
    return { id }
  }

  async updateExpense(actor: Actor, groupId: string, expenseId: string, input: ExpenseInput) {
    await this.requireMember(actor, groupId)
    const encrypted = await this.encryptedWrite(groupId, (input as { epoch?: number }).epoch)
    if (encrypted) {
      const ciphertext = (input as { ciphertext?: string }).ciphertext
      if (typeof ciphertext !== 'string') throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted expenses must be sent as ciphertext')
      const current = await this.one<{ version: number }>(`select version from expenses where id = $1 and group_id = $2`, [expenseId, groupId])
      if (!current) throw new LedgerError('NOT_FOUND', 'Expense not found')
      const version = Number(current.version) + 1
      await this.sql.query(`update expenses set version = $1 where id = $2`, [version, expenseId])
      await putRecord(this.sql, groupId, expenseId, 'expense', Number(encrypted.encryption_epoch), version, ciphertext, this.deps.now().toISOString())
      return
    }
    const current = await this.mustExpense(groupId, expenseId)
    if (current.deleted_at) throw new LedgerError('NOT_FOUND', 'Expense not found')
    if (input.version === undefined) throw new LedgerError('STALE', 'Reload this expense and try again')
    checkVersion(current.version, input.version)
    const prepared = await this.prepareExpense(actor, groupId, { ...expenseToInput(current), ...input }, current)
    await this.sql.tx(async (sql) => {
      await sql.query(`delete from expense_lines where expense_id = $1`, [expenseId])
      await sql.query(`delete from expense_items where expense_id = $1`, [expenseId])
      await sql.query(`delete from expense_extras where expense_id = $1`, [expenseId])
      await sql.query(
        `update expenses set expense_date=$1, description=$2, category_id=$3, kind=$4, original_currency=$5, original_minor=$6,
         settlement_minor=$7, rate=$8, overridden=$9, split_method=$11, split_inputs=$12, rate_source=$13, rate_date=$14, version=version+1 where id=$10`,
        [
          prepared.date,
          prepared.description,
          prepared.categoryId,
          prepared.kind,
          prepared.originalCurrency,
          prepared.originalMinor,
          prepared.settlementMinor,
          prepared.rate,
          prepared.overridden,
          expenseId,
          prepared.splitMethod,
          prepared.splitInputs,
          prepared.rateSource,
          prepared.rateDate,
        ],
      )
      await this.insertLines(sql, expenseId, prepared)
      const historyId = newId()
      await this.activity(sql, groupId, actor.participantId, 'expense.updated', `${actor.displayName} edited ${expenseLabel(prepared.description)}`, {
        expenseId,
        previous: { settlementMinor: current.settlement_minor, originalMinor: current.original_minor, originalCurrency: current.original_currency, description: current.description },
        settlementMinor: prepared.settlementMinor,
        originalMinor: prepared.originalMinor,
        originalCurrency: prepared.originalCurrency,
        description: prepared.description,
        historyId,
      })
      await this.history(sql, expenseId, actor.participantId, 'edited', diffExpense(current, prepared), historyId)
    })
    await this.notifyGroup(groupId, actor.participantId, prepared.description || `${actor.displayName} edited an expense`, `${actor.displayName} edited an expense`)
  }

  /** One expense with who changed what and when (oldest first). */
  async expenseDetail(actor: Actor, groupId: string, expenseId: string) {
    await this.requireMember(actor, groupId)
    const ledger = await this.loadLedger(groupId)
    const expense = ledger.views.find((row) => row.id === expenseId)
    if (!expense) throw new LedgerError('NOT_FOUND', 'Expense not found')
    const rows = await this.sql.query<{ id: string; actor_participant_id: string | null; actor_name: string | null; kind: string; changes: string | null; created_at: unknown }>(
      `select h.id, h.actor_participant_id, p.display_name as actor_name, h.kind, h.changes, h.created_at
       from expense_history h left join participants p on p.id = h.actor_participant_id
       where h.expense_id = $1 order by h.created_at, h.seq`,
      [expenseId],
    )
    const names = await this.labeledNameOf(groupId)
    return {
      expense,
      photo: await this.photoInfo(expenseId),
      history: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        actorId: row.actor_participant_id,
        actorName: (row.actor_participant_id && names.get(row.actor_participant_id)) || row.actor_name,
        changes: parseJson(row.changes),
        at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      })),
    }
  }

  async deleteExpense(actor: Actor, groupId: string, expenseId: string, version?: number) {
    await this.requireMember(actor, groupId)
    const current = await this.mustExpense(groupId, expenseId)
    // Already deleted: nothing to do, and nothing for the feed, history or notifications (the restore path guards the same way).
    if (current.deleted_at) throw new LedgerError('STALE', 'This expense was already deleted')
    if (version === undefined || !Number.isInteger(version)) throw new LedgerError('STALE', 'Reload this expense and try again')
    checkVersion(current.version, version)
    await this.sql.query(`update expenses set deleted_at = now(), version = version + 1 where id = $1`, [expenseId])
    await this.activity(this.sql, groupId, actor.participantId, 'expense.deleted', `${actor.displayName} deleted ${expenseLabel(current.description)}`, {
      expenseId,
      settlementMinor: current.settlement_minor,
      description: current.description,
    })
    await this.history(this.sql, expenseId, actor.participantId, 'deleted', null)
    await this.notifyGroup(groupId, actor.participantId, current.description || `${actor.displayName} deleted an expense`, `${actor.displayName} deleted an expense`)
  }

  async restoreExpense(actor: Actor, groupId: string, expenseId: string) {
    await this.requireMember(actor, groupId)
    const current = await this.mustExpense(groupId, expenseId)
    if (!current.deleted_at) return // nothing to undo, so nothing for the feed
    await this.sql.query(`update expenses set deleted_at = null, version = version + 1 where id = $1`, [expenseId])
    await this.activity(this.sql, groupId, actor.participantId, 'expense.restored', `${actor.displayName} restored ${expenseLabel(current.description)}`, {
      expenseId,
      settlementMinor: current.settlement_minor,
      description: current.description,
    })
    await this.history(this.sql, expenseId, actor.participantId, 'restored', null)
  }

  async moveExpense(actor: Actor, groupId: string, expenseId: string, destinationGroupId: string) {
    const source = await this.requireMember(actor, groupId)
    const destination = await this.requireMember(actor, destinationGroupId)
    const expense = await this.mustExpense(groupId, expenseId)
    if (expense.deleted_at) throw new LedgerError('NOT_FOUND', 'Expense not found')
    const people = expense.lines.map((line) => line.participant_id)
    const destMembers = (await this.memberRows(destinationGroupId)).filter((member) => !member.removed_at).map((member) => member.id)
    if (!canMove({
      actorInSource: true,
      actorInDestination: true,
      participantIds: [...new Set(people)],
      destinationMemberIds: destMembers,
    })) {
      throw new LedgerError('BAD_MOVE', 'Everyone on this expense has to already be in the destination group')
    }
    if (source.group.settlement_currency !== destination.group.settlement_currency) {
      throw new LedgerError('MIXED_CURRENCY', 'Move this into a group that uses the same currency, or enter it again there')
    }
    await this.sql.query(`update expenses set group_id = $1, version = version + 1 where id = $2`, [destinationGroupId, expenseId])
    await this.history(this.sql, expenseId, actor.participantId, 'moved', null)
    const moved = { expenseId, settlementMinor: expense.settlement_minor, description: expense.description }
    await this.activity(this.sql, groupId, actor.participantId, 'expense.moved', `${actor.displayName} moved ${expenseLabel(expense.description)} out`, { ...moved, direction: 'out', otherGroupId: destinationGroupId })
    await this.activity(this.sql, destinationGroupId, actor.participantId, 'expense.moved', `${actor.displayName} moved ${expenseLabel(expense.description)} in`, { ...moved, direction: 'in', otherGroupId: groupId })
  }

  async createSettlement(actor: Actor, groupId: string, input: { fromId: string; toId: string; minor: number; date?: string; note?: string; epoch?: number; ciphertext?: string; id?: string; ledgerCursor?: string }) {
    await this.requireMember(actor, groupId)
    const encrypted = await this.encryptedWrite(groupId, input.epoch)
    if (encrypted) {
      if (typeof input.ciphertext !== 'string') throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted settlements must be sent as ciphertext')
      const stamp = recordStamp(await listRecords(this.sql, groupId))
      if (input.ledgerCursor !== stamp) throw new LedgerError('STALE_LEDGER', 'This group changed. Reload before recording a settlement.')
      const id = typeof input.id === 'string' && /^[0-9a-f-]{36}$/i.test(input.id) ? input.id : newId()
      await this.sql.query(
        `insert into settlements (id, group_id, settlement_date, from_participant_id, to_participant_id, minor, note) values ($1,$2,'1970-01-01',$3,$4,0,'')`,
        [id, groupId, actor.participantId, actor.participantId],
      )
      await putRecord(this.sql, groupId, id, 'settlement', Number(encrypted.encryption_epoch), 1, input.ciphertext, this.deps.now().toISOString())
      await this.activity(this.sql, groupId, actor.participantId, 'settlement.created', ENCRYPTED_ACTIVITY, { settlementId: id })
      await this.notifyGroup(groupId, actor.participantId, ENCRYPTED_NOTICE_TITLE, ENCRYPTED_NOTICE_BODY)
      return { id }
    }
    const { group } = await this.requireMember(actor, groupId)
    const today = calendarDateInTimeZone(group.timezone, this.deps.now())
    const date = input.date ?? today
    assertNotFuture(date, today)
    assertAmount(input.minor, 'Settlement')
    if (input.fromId === input.toId) throw new LedgerError('BAD_SETTLEMENT', 'A settlement needs two different people')
    await this.assertCurrentMembers(groupId, [input.fromId, input.toId])
    const id = newId()
    await this.sql.query(
      `insert into settlements (id, group_id, settlement_date, from_participant_id, to_participant_id, minor, note)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [id, groupId, date, input.fromId, input.toId, input.minor, (input.note ?? '').slice(0, 500)],
    )
    const names = await this.labeledNameOf(groupId)
    const summary = `${names.get(input.fromId) ?? await this.participantName(input.fromId)} paid ${names.get(input.toId) ?? await this.participantName(input.toId)} ${formatMoney(input.minor, group.settlement_currency)}`
    await this.activity(this.sql, groupId, actor.participantId, 'settlement.created', summary, { settlementId: id, minor: input.minor, fromId: input.fromId, toId: input.toId })
    await this.notifyGroup(groupId, actor.participantId, 'Settlement', summary, { fromId: input.fromId, toId: input.toId, minor: input.minor })
    return { id }
  }

  async deleteSettlement(actor: Actor, groupId: string, settlementId: string) {
    await this.requireMember(actor, groupId)
    const row = await this.settlementRow(groupId, settlementId)
    await this.sql.query(`update settlements set deleted_at = now(), version = version + 1 where id = $1 and group_id = $2`, [settlementId, groupId])
    // Only a real change reaches the feed: a missing or already-undone payment leaves no ghost entry.
    if (!row || row.deleted_at) return
    await this.activity(this.sql, groupId, actor.participantId, 'settlement.deleted', `${actor.displayName} deleted a settlement`, settlementPayload(settlementId, row))
  }

  async restoreSettlement(actor: Actor, groupId: string, settlementId: string) {
    await this.requireMember(actor, groupId)
    const row = await this.settlementRow(groupId, settlementId)
    await this.sql.query(`update settlements set deleted_at = null, version = version + 1 where id = $1 and group_id = $2`, [settlementId, groupId])
    if (!row || !row.deleted_at) return
    await this.activity(this.sql, groupId, actor.participantId, 'settlement.restored', `${actor.displayName} restored a settlement`, settlementPayload(settlementId, row))
  }

  async moveSettlement(actor: Actor, groupId: string, settlementId: string, destinationGroupId: string) {
    const source = await this.requireMember(actor, groupId)
    const destination = await this.requireMember(actor, destinationGroupId)
    const row = await this.one<{ from_participant_id: string; to_participant_id: string; minor: number }>(
      `select from_participant_id, to_participant_id, minor from settlements where id = $1 and group_id = $2 and deleted_at is null`,
      [settlementId, groupId],
    )
    if (!row) throw new LedgerError('NOT_FOUND', 'Settlement not found')
    const destMembers = (await this.memberRows(destinationGroupId)).filter((member) => !member.removed_at).map((member) => member.id)
    if (!canMove({
      actorInSource: true,
      actorInDestination: true,
      participantIds: [row.from_participant_id, row.to_participant_id],
      destinationMemberIds: destMembers,
    })) {
      throw new LedgerError('BAD_MOVE', 'Both people have to already be in the destination group')
    }
    if (source.group.settlement_currency !== destination.group.settlement_currency) {
      throw new LedgerError('MIXED_CURRENCY', 'Move this into a group that uses the same currency')
    }
    await this.sql.query(`update settlements set group_id = $1, version = version + 1 where id = $2`, [destinationGroupId, settlementId])
    const moved = settlementPayload(settlementId, row)
    await this.activity(this.sql, groupId, actor.participantId, 'settlement.moved', `${actor.displayName} moved a settlement out`, { ...moved, direction: 'out', otherGroupId: destinationGroupId })
    await this.activity(this.sql, destinationGroupId, actor.participantId, 'settlement.moved', `${actor.displayName} moved a settlement in`, { ...moved, direction: 'in', otherGroupId: groupId })
  }

  async settleAll(actor: Actor, otherParticipantId: string, lines: { groupId: string; fromId: string; toId: string; minor: number }[]) {
    if (lines.length === 0) throw new LedgerError('BAD_SETTLEMENT', 'Nothing to settle')
    const currencies = new Set<string>()
    for (const line of lines) {
      const { group } = await this.requireMember(actor, line.groupId)
      currencies.add(group.settlement_currency)
      assertAmount(line.minor, 'Settlement')
      const pair = new Set([line.fromId, line.toId])
      if (!pair.has(actor.participantId) || !pair.has(otherParticipantId) || line.fromId === line.toId) {
        throw new LedgerError('BAD_SETTLEMENT', 'Each settlement has to be between you and that person')
      }
      await this.assertCurrentMembers(line.groupId, [line.fromId, line.toId])
    }
    if (currencies.size > 1) {
      throw new LedgerError('MIXED_CURRENCY', 'Settle each currency on its own')
    }
    await this.sql.tx(async (sql) => {
      for (const line of lines) {
        const group = await this.mustGroup(line.groupId)
        const today = calendarDateInTimeZone(group.timezone, this.deps.now())
        const id = newId()
        await sql.query(
          `insert into settlements (id, group_id, settlement_date, from_participant_id, to_participant_id, minor, note)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [id, line.groupId, today, line.fromId, line.toId, line.minor, 'Settled across groups'],
        )
        await this.activity(sql, line.groupId, actor.participantId, 'settlement.created', `${actor.displayName} settled across groups`, { settlementId: id, minor: line.minor, fromId: line.fromId, toId: line.toId })
      }
    })
  }

  async person(actor: Actor, otherParticipantId: string) {
    const mine = await this.sql.query<{ group_id: string }>(
      `select group_id from memberships where participant_id = $1 and removed_at is null`,
      [actor.participantId],
    )
    const lines = []
    const labels = new Set<string>()
    for (const membership of mine) {
      const other = await this.membership(membership.group_id, otherParticipantId)
      if (!other || other.removed_at) continue
      const group = await this.mustGroup(membership.group_id)
      const encryption = await groupEncryption(this.sql, membership.group_id)
      if (encryption?.encryption_state === 'encrypted') continue
      const ledger = await this.loadLedger(membership.group_id)
      const edge = paymentBetween(
        suggestedPayments(ledger.expenses, ledger.settlements, group.simplify),
        actor.participantId,
        otherParticipantId,
      )
      const names = await this.labeledNameOf(group.id)
      const label = names.get(otherParticipantId) ?? null
      if (label) labels.add(label)
      lines.push({
        groupId: group.id,
        groupName: group.name,
        currency: group.settlement_currency,
        archived: Boolean(group.archived_at),
        fromId: edge?.fromId ?? null,
        toId: edge?.toId ?? null,
        minor: edge?.minor ?? 0,
        name: label,
      })
    }
    const nonzero = lines.filter((line) => line.minor > 0)
    const currencies = new Set(nonzero.map((line) => line.currency))
    const other = await this.mustParticipant(otherParticipantId)
    const deleted = await this.one<{ deleted_at: string | Date | null }>(`select deleted_at from participants where id = $1`, [otherParticipantId])
    // Numbering is per group, so the top-level name uses the shared label only when every overlapping group agrees.
    const name = !deleted?.deleted_at ? other.display_name
      : labels.size === 1 ? [...labels][0]!
      : 'Deleted user'
    return {
      participant: { id: other.id, name },
      lines,
      canSettleAll: nonzero.length > 0 && currencies.size === 1,
    }
  }

  async charts(actor: Actor, groupId: string, from?: string, to?: string) {
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state === 'encrypted') {
      throw new LedgerError('ENCRYPTED', 'Charts for this encrypted group are built on the device')
    }
    const { group } = await this.requireMember(actor, groupId)
    const today = calendarDateInTimeZone(group.timezone, this.deps.now())
    const start = from ?? `${today.slice(0, 7)}-01`
    const ledger = await this.loadLedger(groupId)
    const end = to ?? today
    return this.chartPayload(group.settlement_currency, start, end, ledger.chartExpenses, actor.participantId)
  }

  async personalCharts(actor: Actor, from: string, to: string) {
    const memberships = await this.sql.query<{ group_id: string }>(
      `select group_id from memberships where participant_id = $1 and removed_at is null`,
      [actor.participantId],
    )
    const home: ChartExpense[] = []
    for (const membership of memberships) {
      const encryption = await groupEncryption(this.sql, membership.group_id)
      if (encryption?.encryption_state === 'encrypted') continue
      const ledger = await this.loadLedger(membership.group_id)
      for (const expense of ledger.chartExpenses) {
        if (expense.deleted || expense.date < from || expense.date > to) continue
        let rate: string | null = null
        if (expense.settlementCurrency !== actor.homeCurrency && (expense.overridden || expense.originalCurrency !== actor.homeCurrency)) {
          rate = await this.deps.rateFor(expense.settlementCurrency, actor.homeCurrency, expense.date)
        }
        const money = {
          originalMinor: expense.originalMinor,
          originalCurrency: expense.originalCurrency,
          settlementMinor: expense.settlementMinor,
          settlementCurrency: expense.settlementCurrency,
          homeCurrency: actor.homeCurrency,
          overridden: expense.overridden,
          rateHomePerSettlement: rate,
        }
        home.push({
          ...expense,
          shares: personalChartShares({ ...money, shares: expense.shares }),
          payers: personalChartShares({ ...money, shares: expense.payers }),
        })
      }
    }
    return this.chartPayload(actor.homeCurrency, from, to, home, actor.participantId)
  }

  private async chartPayload(currency: string, from: string, to: string, expenses: ChartExpense[], participantId: string) {
    const labels = new Map((await this.sql.query<{ id: string; label: string }>(`select id, label from categories`)).map((row) => [row.id, row.label]))
    const named = <T extends { categoryId: string }>(row: T) => ({ ...row, label: labels.get(row.categoryId) ?? 'Other' })
    return {
      currency,
      from,
      to,
      categories: categoryTotals(expenses, participantId, from, to).map(named),
      months: monthlyTotals(expenses, participantId, from, to),
      entries: chartEntries(expenses, participantId, from, to).map(named),
    }
  }

  async search(actor: Actor, query: string) {
    const q = query.trim()
    if (!q) return []
    // Encrypted groups are excluded below by requiring plaintext state.
    const like = `%${q.replace(/[%_]/g, '')}%`
    const expenses = await this.sql.query(
      `select e.id, e.group_id, g.name as group_name, e.description, e.expense_date, e.settlement_minor, g.settlement_currency
       from expenses e
       join groups g on g.id = e.group_id
       join memberships m on m.group_id = e.group_id and m.participant_id = $1 and m.removed_at is null
       where e.deleted_at is null and coalesce(g.encryption_state, 'plaintext') = 'plaintext' and (
         e.description ilike $2
         or exists (select 1 from categories c where c.id = e.category_id and c.label ilike $2)
         or exists (
           select 1 from expense_lines el
           join participants p on p.id = el.participant_id
           where el.expense_id = e.id and p.display_name ilike $2
         )
       )
       order by e.expense_date desc, e.created_at desc, e.id desc
       limit 50`,
      [actor.participantId, like],
    )
    return expenses.map((row) => ({
      type: 'expense' as const,
      id: String(row.id),
      groupId: String(row.group_id),
      groupName: String(row.group_name),
      description: String(row.description),
      date: String(row.expense_date),
      minor: Number(row.settlement_minor),
      currency: String(row.settlement_currency),
    }))
  }

  async comments(actor: Actor, groupId: string, targetId: string) {
    await this.requireMember(actor, groupId)
    const rows = await this.sql.query(
      `select c.id, c.body, c.created_at, c.author_participant_id, p.display_name
       from comments c join participants p on p.id = c.author_participant_id
       where c.group_id = $1 and c.target_id = $2 and c.deleted_at is null
       order by c.created_at`,
      [groupId, targetId],
    )
    const names = await this.labeledNameOf(groupId)
    return rows.map((row) => ({
      id: String(row.id),
      body: String(row.body),
      authorId: String(row.author_participant_id),
      authorName: names.get(String(row.author_participant_id)) ?? String(row.display_name),
      createdAt: String(row.created_at),
      mine: row.author_participant_id === actor.participantId,
    }))
  }

  async addComment(actor: Actor, groupId: string, targetType: unknown, targetId: unknown, body: unknown, extra?: { epoch?: number; ciphertext?: string; id?: string }) {
    await this.requireMember(actor, groupId)
    const encrypted = await this.encryptedWrite(groupId, extra?.epoch)
    if (encrypted) {
      if (typeof extra?.ciphertext !== 'string') throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted comments must be sent as ciphertext')
      const id = typeof extra.id === 'string' && /^[0-9a-f-]{36}$/i.test(extra.id) ? extra.id : newId()
      await this.sql.query(
        `insert into comments (id, group_id, target_type, target_id, author_participant_id, body) values ($1,$2,$3,$4,$5,'')`,
        [id, groupId, typeof targetType === 'string' ? targetType : 'expense', typeof targetId === 'string' ? targetId : id, actor.participantId],
      )
      await putRecord(this.sql, groupId, id, 'comment', Number(encrypted.encryption_epoch), 1, extra.ciphertext, this.deps.now().toISOString())
      return { id }
    }
    await this.requireMember(actor, groupId)
    if (typeof targetType !== 'string' || !(COMMENT_TARGETS as readonly string[]).includes(targetType)) {
      throw new LedgerError('BAD_COMMENT', `targetType must be one of: ${COMMENT_TARGETS.join(', ')}`)
    }
    if (typeof targetId !== 'string' || !targetId.trim()) throw new LedgerError('BAD_COMMENT', 'targetId is required')
    if (typeof body !== 'string') throw new LedgerError('BAD_COMMENT', 'Write a comment first')
    const text = body.trim()
    if (!text) throw new LedgerError('BAD_COMMENT', 'Write a comment first')
    if (text.length > COMMENT_MAX) throw new LedgerError('BAD_COMMENT', `Keep comments to ${COMMENT_MAX} characters or fewer`)
    const table = targetType === 'expense' ? 'expenses' : 'settlements'
    const target = await this.one(`select id from ${table} where id = $1 and group_id = $2 and deleted_at is null`, [targetId, groupId])
    if (!target) throw new LedgerError('NOT_FOUND', `That ${targetType} isn't in this group`)
    const id = newId()
    await this.sql.query(
      `insert into comments (id, group_id, target_type, target_id, author_participant_id, body) values ($1,$2,$3,$4,$5,$6)`,
      [id, groupId, targetType, targetId, actor.participantId, text],
    )
    const involved = await this.sql.query<{ user_id: string; participant_id: string }>(
      `select distinct p.user_id, p.id as participant_id
       from expense_lines el
       join participants p on p.id = el.participant_id
       where el.expense_id = $1 and p.user_id is not null`,
      [targetId],
    )
    for (const person of involved) {
      if (person.participant_id === actor.participantId || !person.user_id) continue
      await this.sql.query(
        `insert into notifications (id, user_id, kind, title, body, group_id, actor_participant_id, payload) values ($1,$2,'comment',$3,$4,$5,$6,$7)`,
        [newId(), person.user_id, 'Comment', `${actor.displayName}: ${text.slice(0, 140)}`, groupId, actor.participantId, '{}'],
      )
    }
    return { id }
  }

  async deleteComment(actor: Actor, groupId: string, commentId: string) {
    await this.requireMember(actor, groupId)
    const comment = await this.one<{ author_participant_id: string }>(`select author_participant_id from comments where id = $1 and group_id = $2`, [commentId, groupId])
    if (!comment || comment.author_participant_id !== actor.participantId) {
      throw new LedgerError('FORBIDDEN', 'You can delete your own comments')
    }
    await this.sql.query(`update comments set deleted_at = now() where id = $1`, [commentId])
  }

  async history(sql: Sql, expenseId: string, actorParticipantId: string | null, kind: 'created' | 'edited' | 'deleted' | 'restored' | 'moved', changes: unknown[] | null, id: string = newId()) {
    await sql.query(
      `insert into expense_history (id, expense_id, actor_participant_id, kind, changes) values ($1,$2,$3,$4,$5)`,
      [id, expenseId, actorParticipantId, kind, changes ? JSON.stringify(changes) : null],
    )
    return id
  }

  async activity(sql: Sql, groupId: string, actorParticipantId: string | null, kind: string, summary: string, payload: unknown) {
    await sql.query(
      `insert into activity (id, group_id, actor_participant_id, kind, summary, payload) values ($1,$2,$3,$4,$5,$6)`,
      [newId(), groupId, actorParticipantId, kind, summary, JSON.stringify(payload)],
    )
  }

  async listActivity(actor: Actor, groupId: string) {
    await this.requireMember(actor, groupId)
    const rows = await this.sql.query<{ id: string; kind: string; summary: string; payload: string; created_at: unknown; actor_participant_id: string | null }>(
      `select id, kind, summary, payload, created_at, actor_participant_id from activity where group_id = $1 order by created_at desc limit 100`,
      [groupId],
    )
    const members = await this.memberRows(groupId)
    const deletedIds = new Set(members.filter((member) => member.deleted_at).map((member) => member.id))
    const labels = new Map(this.labeledMembers(members).map((member) => [member.id, member.display_name]))
    const currency = (await this.mustGroup(groupId)).settlement_currency
    const settlements = deletedIds.size ? await this.settlementParties(groupId) : new Map()
    return rows.map((row) => ({
      id: String(row.id),
      kind: String(row.kind),
      summary: deletedIds.size ? rewriteActivitySlots({ ...row, payload: withSettlementIds(row.payload, settlements) }, labels, deletedIds, currency) : String(row.summary),
      payload: JSON.parse(String(row.payload)),
      createdAt: String(row.created_at),
    }))
  }

  /**
   * The Activity feed, newest first: expense adds, edits, deletes, restores and moves, plus payments and undone payments.
   * One group (`groupId`, members only) or every group the caller is in. Keyset pagination on (created_at, id), so pages
   * stay stable while new rows arrive; `cursor` is the `nextCursor` of the previous page.
   */
  async feed(actor: Actor, opts: { groupId?: string; limit?: unknown; cursor?: string | null }): Promise<FeedPage> {
    const limit = clampFeedLimit(opts.limit)
    const cursor = decodeFeedCursor(opts.cursor)
    if (opts.groupId) await this.requireMember(actor, opts.groupId)
    const params: unknown[] = []
    const ph = (value: unknown) => { params.push(value); return `$${params.length}` }
    const scope = opts.groupId
      ? `a.group_id = ${ph(opts.groupId)}`
      : `a.group_id in (select group_id from memberships where participant_id = ${ph(actor.participantId)} and removed_at is null)`
    const kinds = `a.kind in (${FEED_KINDS.map((kind) => ph(kind)).join(',')})`
    const after = cursor ? `and (a.created_at, a.id) < (${ph(cursor.at)}::timestamptz, ${ph(cursor.id)})` : ''
    const rows = await this.sql.query<FeedRow>(
      `select a.id, a.group_id, a.actor_participant_id, p.display_name as actor_name, a.kind, a.summary, a.payload,
              to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
       from activity a left join participants p on p.id = a.actor_participant_id
       where ${scope} and ${kinds} ${after}
       order by a.created_at desc, a.id desc
       limit ${ph(limit + 1)}`,
      params,
    )
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    const nextCursor = rows.length > limit && last ? encodeFeedCursor({ at: last.at, id: last.id }) : null

    return { items: await this.hydrateFeed(page), nextCursor }
  }

  /** The Activity feed in one section per group: each group's newest `per` entries and how many it has in all, the group with the latest activity first. */
  async feedSections(actor: Actor, opts: { per?: unknown }): Promise<FeedSections> {
    const per = clampSectionRows(opts.per)
    const params: unknown[] = [actor.participantId]
    const kinds = FEED_KINDS.map((kind) => { params.push(kind); return `$${params.length}` }).join(',')
    params.push(per)
    const rows = await this.sql.query<FeedRow & { total: string | number }>(
      `select * from (
         select a.id, a.group_id, a.actor_participant_id, p.display_name as actor_name, a.kind, a.summary, a.payload,
                to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
                a.created_at as sort_at,
                row_number() over (partition by a.group_id order by a.created_at desc, a.id desc) as rn,
                count(*) over (partition by a.group_id) as total
         from activity a left join participants p on p.id = a.actor_participant_id
         where a.group_id in (select group_id from memberships where participant_id = $1 and removed_at is null) and a.kind in (${kinds})
       ) t
       where rn <= $${params.length}
       order by sort_at desc, id desc`,
      params,
    )
    const entries = await this.hydrateFeed(rows)
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    const sections: FeedSections['sections'] = []
    const at = new Map<string, FeedSections['sections'][number]>()
    for (const row of rows) {
      const entry = byId.get(row.id)
      if (!entry) continue
      let section = at.get(row.group_id)
      if (!section) {
        section = { group: entry.group, total: Number(row.total), items: [] }
        at.set(row.group_id, section)
        sections.push(section)
      }
      section.items.push(entry)
    }
    return { sections }
  }

  /** Turn feed rows (newest first) into entries: the group, expense, payment and edit details each one needs. */
  private async hydrateFeed(page: FeedRow[]): Promise<FeedEntry[]> {
    const payloads = page.map((row) => obj(parseJson(row.payload)))
    const unique = (values: (string | null | undefined)[]) => [...new Set(values.filter((value): value is string => typeof value === 'string' && value !== ''))]
    const numbered = (ids: string[], offset = 0) => ids.map((_, i) => `$${offset + i + 1}`).join(',')
    const lookup = async <T>(table: string, columns: string, ids: string[], where = 'id'): Promise<T[]> =>
      ids.length === 0 ? [] : this.sql.query<T>(`select ${columns} from ${table} where ${where} in (${numbered(ids)})`, ids)

    const groupIds = unique(page.map((row) => row.group_id))
    const expenseIds = unique(payloads.map((payload) => str(payload.expenseId)))
    const settlementIds = unique(payloads.map((payload) => str(payload.settlementId)))
    const [groups, expenses, settlements] = await Promise.all([
      lookup<{ id: string; name: string; emoji: string | null; settlement_currency: string }>('groups', 'id, name, emoji, settlement_currency', groupIds),
      lookup<{ id: string; description: string; settlement_minor: number; expense_date: string; deleted_at: unknown; original_minor: number | null; original_currency: string | null }>('expenses', 'id, description, settlement_minor, expense_date, deleted_at, original_minor, original_currency', expenseIds),
      settlementIds.length === 0 ? Promise.resolve([]) : this.sql.query<{ id: string; from_id: string; to_id: string; from_name: string | null; to_name: string | null; minor: number; deleted_at: unknown }>(
        `select s.id, s.from_participant_id as from_id, s.to_participant_id as to_id, pf.display_name as from_name, pt.display_name as to_name, s.minor, s.deleted_at
         from settlements s left join participants pf on pf.id = s.from_participant_id left join participants pt on pt.id = s.to_participant_id
         where s.id in (${numbered(settlementIds)})`,
        settlementIds,
      ),
    ])
    // Edit details: the history row an edit wrote (by id when the payload names it, else the one written at the same instant).
    const edits = page.filter((row) => row.kind === 'expense.updated')
    const editExpenseIds = unique(edits.map((row) => str(obj(parseJson(row.payload)).expenseId)))
    const history = editExpenseIds.length === 0 ? [] : await this.sql.query<{ id: string; expense_id: string; changes: string | null; at: string }>(
      `select id, expense_id, changes, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
       from expense_history where kind = 'edited' and expense_id in (${numbered(editExpenseIds)})`,
      editExpenseIds,
    )

    const groupById = new Map(groups.map((row) => [row.id, { id: row.id, name: row.name, emoji: row.emoji ?? null, currency: row.settlement_currency }]))
    const namesByGroup = new Map<string, Map<string, string>>()
    const deletedByGroup = new Map<string, Set<string>>()
    for (const groupId of groupIds) {
      const members = await this.memberRows(groupId)
      deletedByGroup.set(groupId, new Set(members.filter((member) => member.deleted_at).map((member) => member.id)))
      namesByGroup.set(groupId, new Map(this.labeledMembers(members).map((member) => [member.id, member.display_name])))
    }
    const expenseById = new Map(expenses.map((row) => [row.id, { id: row.id, description: row.description, settlementMinor: Number(row.settlement_minor), deleted: row.deleted_at != null, date: row.expense_date ? String(row.expense_date) : null, originalMinor: row.original_minor == null ? null : Number(row.original_minor), originalCurrency: row.original_currency ?? null }]))
    const settlementById = new Map(settlements.map((row) => [row.id, {
      id: row.id,
      from: { id: row.from_id, name: row.from_name },
      to: { id: row.to_id, name: row.to_name },
      minor: Number(row.minor),
      deleted: row.deleted_at != null,
    }]))

    const items: FeedEntry[] = []
    page.forEach((row, index) => {
      const payload = payloads[index]!
      const group = groupById.get(row.group_id)
      if (!group) return
      let changes: FeedChange[] | null = null
      if (row.kind === 'expense.updated') {
        const historyId = str(payload.historyId)
        const found = history.find((h) => (historyId ? h.id === historyId : h.expense_id === str(payload.expenseId) && h.at === row.at))
        const parsed = found ? parseJson(found.changes) : null
        changes = Array.isArray(parsed) ? (parsed as FeedChange[]) : null
      }
      const names = namesByGroup.get(row.group_id) ?? new Map<string, string>()
      const settlement = settlementById.get(str(payload.settlementId) ?? '') ?? null
      const deletedIds = deletedByGroup.get(row.group_id) ?? new Set<string>()
      if (settlement && deletedIds.size) {
        settlement.from.name = names.get(settlement.from.id) ?? settlement.from.name
        settlement.to.name = names.get(settlement.to.id) ?? settlement.to.name
      }
      const actorName = deletedIds.size && row.actor_participant_id
        ? (names.get(row.actor_participant_id) ?? row.actor_name)
        : row.actor_name
      const entry = buildFeedEntry(
        { id: row.id, kind: row.kind, summary: deletedIds.size ? rewriteActivitySlots({ ...row, payload: withSettlementIds(payload, settlement ? new Map([[settlement.id, { fromId: settlement.from.id, toId: settlement.to.id, minor: settlement.minor }]]) : new Map()) }, names, deletedIds, group.currency) : String(row.summary), payload, at: `${row.at.slice(0, 23)}Z`, actor: { id: row.actor_participant_id, name: actorName } },
        {
          group,
          expense: expenseById.get(str(payload.expenseId) ?? '') ?? null,
          settlement,
          changes,
        },
      )
      if (entry) items.push(entry)
    })
    return items
  }

  private async settlementRow(groupId: string, settlementId: string) {
    return this.one<{ from_participant_id: string; to_participant_id: string; minor: number; deleted_at: unknown }>(
      `select from_participant_id, to_participant_id, minor, deleted_at from settlements where id = $1 and group_id = $2`,
      [settlementId, groupId],
    )
  }

  async nudge(actor: Actor, groupId: string, toParticipantId: string) {
    const { group } = await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state === 'encrypted') {
      throw new LedgerError('ENCRYPTED', 'Nudges for this encrypted group are decided on the device')
    }
    const today = calendarDateInTimeZone(group.timezone, this.deps.now())
    const ledger = await this.loadLedger(groupId)
    const edge = paymentBetween(suggestedPayments(ledger.expenses, ledger.settlements, group.simplify), actor.participantId, toParticipantId)
    if (!edge || edge.minor <= 0) throw new LedgerError('BAD_NUDGE', 'There is no outstanding balance to nudge')
    try {
      await this.sql.query(
        `insert into nudges (id, group_id, from_user_id, to_participant_id, nudge_date) values ($1,$2,$3,$4,$5)`,
        [newId(), groupId, actor.userId, toParticipantId, today],
      )
    } catch {
      throw new LedgerError('BAD_NUDGE', 'You already nudged this person in this group today')
    }
    const target = await this.mustParticipant(toParticipantId)
    const text = `${actor.displayName} nudged you about ${formatMoney(edge.minor, group.settlement_currency)} in ${group.name}`
    if (target.user_id) {
      await this.sql.query(
        `insert into notifications (id, user_id, kind, title, body, group_id, actor_participant_id, payload) values ($1,$2,'nudge',$3,$4,$5,$6,$7)`,
        [newId(), target.user_id, 'Nudge', text, groupId, actor.participantId, JSON.stringify({ toId: toParticipantId })],
      )
      const user = await this.mustUser(target.user_id)
      await this.sendEmail(user.email, `Divvy nudge for ${group.name}`, text)
    } else if (target.email) {
      await this.sendEmail(target.email, `Divvy nudge for ${group.name}`, text)
    }
  }

  async block(actor: Actor, otherUserId: string) {
    if (otherUserId === actor.userId) throw new LedgerError('BAD_BLOCK', 'You cannot block yourself')
    await this.sql.query(
      `insert into blocks (blocker_user_id, blocked_user_id) values ($1,$2) on conflict do nothing`,
      [actor.userId, otherUserId],
    )
  }

  async report(actor: Actor, targetType: string, targetId: string, reason: string) {
    const text = reason.trim()
    if (!text) throw new LedgerError('BAD_REPORT', 'Add a short reason')
    await this.sql.query(
      `insert into reports (id, reporter_user_id, target_type, target_id, reason) values ($1,$2,$3,$4,$5)`,
      [newId(), actor.userId, targetType, targetId, text.slice(0, 2000)],
    )
  }

  async suspend(userId: string) {
    await this.sql.query(`update users set suspended_at = now() where id = $1`, [userId])
    await this.sql.query(`delete from sessions where user_id = $1`, [userId])
  }

  async notifications(actor: Actor) {
    const rows = await this.sql.query<{ id: string; kind: string; title: string; body: string; group_id: string | null; read_at: unknown; created_at: unknown; actor_participant_id: string | null; payload: string | null }>(
      `select id, kind, title, body, group_id, read_at, created_at, actor_participant_id, payload from notifications
       where user_id = $1 order by created_at desc limit 50`,
      [actor.userId],
    )
    const out = []
    for (const row of rows) {
      let title = String(row.title)
      let body = String(row.body)
      if (row.group_id) {
        const members = await this.memberRows(String(row.group_id))
        const deletedIds = new Set(members.filter((member) => member.deleted_at).map((member) => member.id))
        if (deletedIds.size) {
          const labels = new Map(this.labeledMembers(members).map((member) => [member.id, member.display_name]))
          const currency = (await this.mustGroup(String(row.group_id))).settlement_currency
          const settlements = await this.settlementParties(String(row.group_id))
          const next = rewriteNotificationSlots({ ...row, payload: withSettlementIds(row.payload, settlements) }, labels, deletedIds, currency)
          title = next.title
          body = next.body
        }
      }
      out.push({
        id: String(row.id),
        kind: String(row.kind),
        title,
        body,
        groupId: row.group_id ? String(row.group_id) : null,
        read: Boolean(row.read_at),
        createdAt: String(row.created_at),
      })
    }
    return out
  }

  async readNotifications(actor: Actor) {
    await this.sql.query(`update notifications set read_at = now() where user_id = $1 and read_at is null`, [actor.userId])
  }

  async exportGroup(actor: Actor, groupId: string) {
    await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state === 'encrypted') {
      throw new LedgerError('ENCRYPTED', 'Export this encrypted group from the app after unlocking it')
    }
    const group = await this.mustGroup(groupId)
    const ledger = await this.loadLedger(groupId)
    const header = ['type', 'date', 'description', 'category', 'original_minor', 'original_currency', 'rate', 'settlement_minor', 'settlement_currency', 'people']
    const lines = [header.join(',')]
    for (const expense of ledger.views) {
      lines.push([
        expense.kind,
        expense.date,
        expense.description,
        expense.categoryId,
        String(expense.originalMinor),
        expense.originalCurrency,
        expense.rate ?? '',
        String(expense.settlementMinor),
        group.settlement_currency,
        expense.shares.map((share) => `${share.name}:${share.minor}`).join('|'),
      ].map(csv).join(','))
    }
    for (const settlement of ledger.settlementViews.filter((row) => !row.deleted)) {
      lines.push(['settlement', settlement.date, settlement.note, '', '', '', '', String(settlement.minor), group.settlement_currency, `${settlement.fromId}->${settlement.toId}`].map(csv).join(','))
    }
    return lines.join('\n')
  }

  async addImage(actor: Actor, groupId: string, expenseId: string, contentType: string, dataBase64: string) {
    await this.requireMember(actor, groupId)
    await this.mustExpense(groupId, expenseId)
    if (dataBase64.length > 2_800_000) throw new LedgerError('BAD_IMAGE', 'That image is too large')
    const count = await this.one<{ count: string }>(`select count(*) as count from images where expense_id = $1`, [expenseId])
    if (Number(count?.count ?? 0) >= 4) throw new LedgerError('BAD_IMAGE', 'An expense can hold four images')
    const id = newId()
    await this.sql.query(`insert into images (id, expense_id, content_type, data_base64) values ($1,$2,$3,$4)`, [id, expenseId, contentType, dataBase64])
    return { id }
  }

  // ───────────── Receipt photos (one per expense; files on disk, served only through an authenticated route) ─────────────

  private photoStore() {
    if (!this.deps.photos) throw new LedgerError('NOT_CONFIGURED', 'Photo storage is not set up')
    return this.deps.photos
  }

  private async photoRow(expenseId: string) {
    return this.one<{ id: string; content_type: string; bytes: number; created_at: unknown; uploaded_by: string | null; uploader_name: string | null }>(
      `select ph.id, ph.content_type, ph.bytes, ph.created_at, ph.uploaded_by, p.display_name as uploader_name
       from expense_photos ph left join participants p on p.id = ph.uploaded_by where ph.expense_id = $1`,
      [expenseId],
    )
  }

  /** What the clients need to show a photo: its id (a cache key), type, size, when it was set and by whom. null when there is none. */
  async photoInfo(expenseId: string) {
    const row = await this.photoRow(expenseId)
    if (!row) return null
    const expense = await this.one<{ group_id: string }>(`select group_id from expenses where id = $1`, [expenseId])
    const names = expense ? await this.labeledNameOf(expense.group_id) : null
    return {
      id: row.id,
      contentType: row.content_type,
      bytes: Number(row.bytes),
      at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      byId: row.uploaded_by,
      byName: (row.uploaded_by && names?.get(row.uploaded_by)) || row.uploader_name,
    }
  }

  /** Adds or replaces the photo. Does not bump the expense version (a photo never conflicts with an open edit). */
  async setExpensePhoto(actor: Actor, groupId: string, expenseId: string, bytes: Uint8Array) {
    await this.requireMember(actor, groupId)
    const current = await this.mustExpense(groupId, expenseId)
    if (current.deleted_at) throw new LedgerError('NOT_FOUND', 'Expense not found')
    const encryption = await groupEncryption(this.sql, groupId)
    const encrypted = encryption?.encryption_state === 'encrypted'
    const contentType = encrypted ? 'application/octet-stream' : checkPhoto(bytes)
    if (encrypted && (bytes[0] === 0xff || (bytes[0] === 0x89 && bytes[1] === 0x50) || (bytes[0] === 0x52 && bytes[1] === 0x49))) {
      throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted groups accept receipt photos only as ciphertext')
    }
    if (encrypted && (bytes.length === 0 || bytes.length > 5 * 1024 * 1024 + 64)) throw new LedgerError('PHOTO_TOO_LARGE', 'That photo is over 5 MB. Choose a smaller one.')
    const store = this.photoStore()
    const id = newPhotoId()
    await store.put(id, bytes)
    let previous: string | null = null
    try {
      await this.sql.tx(async (sql) => {
        const old = await sql.query<{ id: string }>(`select id from expense_photos where expense_id = $1`, [expenseId])
        previous = old[0]?.id ?? null
        await sql.query(
          `insert into expense_photos (id, expense_id, content_type, bytes, uploaded_by) values ($1,$2,$3,$4,$5)
           on conflict (expense_id) do update set id = excluded.id, content_type = excluded.content_type, bytes = excluded.bytes,
             uploaded_by = excluded.uploaded_by, created_at = now()`,
          [id, expenseId, contentType, bytes.length, actor.participantId],
        )
        await this.history(sql, expenseId, actor.participantId, 'edited', [
          previous ? { field: 'photo', from: 'added', to: 'replaced' } : { field: 'photo', from: null, to: 'added' },
        ])
        await this.activity(sql, groupId, actor.participantId, previous ? 'expense.photo_replaced' : 'expense.photo_added',
          encrypted ? ENCRYPTED_ACTIVITY : `${actor.displayName} ${previous ? 'replaced the receipt on' : 'added a receipt to'} ${expenseLabel(current.description)}`, encrypted ? { expenseId } : { expenseId, description: current.description })
      })
    } catch (error) {
      await store.remove(id).catch(() => undefined)
      throw error
    }
    if (previous) await store.remove(previous).catch(() => undefined)
    return (await this.photoInfo(expenseId))!
  }

  async removeExpensePhoto(actor: Actor, groupId: string, expenseId: string) {
    await this.requireMember(actor, groupId)
    const current = await this.mustExpense(groupId, expenseId)
    if (current.deleted_at) throw new LedgerError('NOT_FOUND', 'Expense not found')
    const store = this.photoStore()
    let removed: string | null = null
    await this.sql.tx(async (sql) => {
      const old = await sql.query<{ id: string }>(`select id from expense_photos where expense_id = $1`, [expenseId])
      removed = old[0]?.id ?? null
      if (!removed) return
      await sql.query(`delete from expense_photos where expense_id = $1`, [expenseId])
      await this.history(sql, expenseId, actor.participantId, 'edited', [{ field: 'photo', from: 'added', to: 'removed' }])
      await this.activity(sql, groupId, actor.participantId, 'expense.photo_removed', `${actor.displayName} removed the receipt from ${expenseLabel(current.description)}`, { expenseId, description: current.description })
    })
    if (removed) await store.remove(removed).catch(() => undefined)
  }

  /** Members only. A deleted expense keeps its photo (Undo restores it), so it is still readable until the expense is purged. */
  async readExpensePhoto(actor: Actor, groupId: string, expenseId: string) {
    await this.requireMember(actor, groupId)
    const expense = await this.mustExpense(groupId, expenseId)
    if (expense.deleted_at) throw new LedgerError('NOT_FOUND', 'No photo on this expense')
    const row = await this.photoRow(expenseId)
    if (!row) throw new LedgerError('NOT_FOUND', 'No photo on this expense')
    const bytes = await this.photoStore().get(row.id)
    if (!bytes) throw new LedgerError('NOT_FOUND', 'No photo on this expense')
    return { id: row.id, contentType: row.content_type, bytes }
  }

  /**
   * Permanently removes expenses that were deleted at least `retentionDays` ago, with their photo files. Not scheduled yet:
   * a deleted expense (and its photo) stays restorable until something calls this.
   */
  async purgeDeletedExpenses(retentionDays = 30) {
    const cutoff = new Date(this.deps.now().getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
    const rows = await this.sql.query<{ id: string }>(`select id from expenses where deleted_at is not null and deleted_at <= $1`, [cutoff])
    for (const row of rows) {
      const photo = await this.photoRow(row.id)
      await this.sql.tx(async (sql) => { await sql.query(`delete from expenses where id = $1`, [row.id]) })
      if (photo && this.deps.photos) await this.deps.photos.remove(photo.id).catch(() => undefined)
    }
    return { purged: rows.length }
  }

  async createRecurrence(actor: Actor, groupId: string, input: {
    description: string
    categoryId?: string
    frequency: Frequency
    startDate: string
    endDate?: string | null
    settlementMinor: number
    payers: { participantId: string; minor: number }[]
    shares: { participantId: string; minor: number }[]
  }) {
    const { group } = await this.requireMember(actor, groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    if (encryption?.encryption_state === 'encrypted') {
      const extra = input as { epoch?: number; ciphertext?: string }
      assertCurrentEpoch(Number(encryption.encryption_epoch), extra.epoch)
      if (typeof extra.ciphertext !== 'string') throw new LedgerError('BAD_CIPHERTEXT', 'Encrypted recurrences must be sent as ciphertext')
      const id = newId()
      await this.sql.query(
        `insert into recurrences (id, group_id, description, category_id, kind, settlement_minor, payers, shares, frequency, start_date, next_date)
         values ($1,$2,'','cat_general','expense',0,'[]','[]',$3,$4,$4)`,
        [id, groupId, input.frequency, input.startDate],
      )
      await putRecord(this.sql, groupId, id, 'recurrence', Number(encryption.encryption_epoch), 1, extra.ciphertext, this.deps.now().toISOString())
      return { id }
    }
    const today = calendarDateInTimeZone(group.timezone, this.deps.now())
    const next = nextOccurrence(input.startDate, input.frequency, today, input.endDate)
    if (!next) throw new LedgerError('BAD_DATE', 'That recurrence has no upcoming date')
    assertAmount(input.settlementMinor, 'Amount')
    assertPayers(input.settlementMinor, input.payers)
    const shareSum = input.shares.reduce((sum, share) => sum + share.minor, 0)
    if (shareSum !== input.settlementMinor) throw new LedgerError('UNBALANCED', 'Shares must add up to the total')
    assertInvolved(input.payers, input.shares)
    await this.assertCurrentMembers(groupId, [...input.payers.map((row) => row.participantId), ...input.shares.map((row) => row.participantId)])
    const id = newId()
    await this.sql.query(
      `insert into recurrences (id, group_id, description, category_id, kind, settlement_minor, payers, shares, frequency, start_date, next_date, end_date)
       values ($1,$2,$3,$4,'expense',$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        groupId,
        cleanName(input.description),
        input.categoryId ?? DEFAULT_CATEGORY_ID,
        input.settlementMinor,
        JSON.stringify(input.payers),
        JSON.stringify(input.shares),
        input.frequency,
        input.startDate,
        next,
        input.endDate ?? null,
      ],
    )
    return { id, nextDate: next }
  }

  async tickRecurrences() {
    const groups = await this.sql.query<{ id: string; timezone: string; settlement_currency: string }>(
      `select id, timezone, settlement_currency from groups`,
    )
    for (const group of groups) {
      const encryption = await groupEncryption(this.sql, group.id)
      if (encryption?.encryption_state === 'encrypted' && !(await this.one(`select 1 as ok from groups where id = $1 and plaintext_retained = true`, [group.id]))) continue
      let today = '1970-01-01'
      try {
        today = calendarDateInTimeZone(group.timezone, this.deps.now())
      } catch {
        continue
      }
      const due = await this.sql.query(
        `select * from recurrences where group_id = $1 and paused = false and next_date <= $2`,
        [group.id, today],
      )
      for (const recurrence of due) {
        await this.postRecurrence(group, recurrence, today)
      }
    }
  }

  async seed() {
    const alex = await this.ensureUser('alex@demo.divvy', 'Alex')
    const jordan = await this.ensureUser('jordan@demo.divvy', 'Jordan')
    const alexActor = await this.actorFor(alex)
    const existing = await this.one<{ id: string }>(
      `select g.id from groups g
       join memberships m on m.group_id = g.id
       where g.name = 'Apartment' and m.participant_id = $1 and m.removed_at is null`,
      [alexActor.participantId],
    )
    if (!existing) {
      const created = await this.createGroup(alexActor, { name: 'Apartment', currency: 'USD', timezone: 'America/New_York' })
      const casey = await this.addPerson(alexActor, created.group.id, { displayName: 'Casey' })
      const jordanParticipant = (await this.one<{ id: string }>(`select id from participants where user_id = $1`, [jordan.id]))!
      await this.sql.query(`insert into memberships (group_id, participant_id, default_weight) values ($1,$2,1)`, [created.group.id, jordanParticipant.id])
      const members = await this.memberRows(created.group.id)
      const byName = Object.fromEntries(members.map((member) => [member.display_name, member.id]))
      const alexId = byName.Alex!
      const jordanId = byName.Jordan!
      const caseyId = byName.Casey!
      await this.setDefaults(alexActor, created.group.id, [
        { participantId: alexId, weight: 1 },
        { participantId: jordanId, weight: 1 },
        { participantId: caseyId, weight: 1 },
      ])
      await this.createExpense(alexActor, created.group.id, {
        description: 'September rent',
        date: '2026-09-01',
        categoryId: 'cat_rent',
        originalMinor: 200000,
        originalCurrency: 'USD',
        payers: [{ participantId: alexId, minor: 200000 }],
        split: { type: 'equal', participantIds: [alexId, jordanId, caseyId] },
      })
      await this.createExpense(alexActor, created.group.id, {
        description: 'Groceries',
        date: '2026-09-12',
        categoryId: 'cat_groceries',
        originalMinor: 8640,
        originalCurrency: 'USD',
        payers: [{ participantId: jordanId, minor: 8640 }],
        split: { type: 'equal', participantIds: [alexId, jordanId, caseyId] },
      })
      await this.createExpense(alexActor, created.group.id, {
        description: 'Dinner',
        date: '2026-09-20',
        categoryId: 'cat_dining',
        originalMinor: 9000,
        originalCurrency: 'USD',
        payers: [{ participantId: alexId, minor: 9000 }],
        split: { type: 'equal', participantIds: [alexId, jordanId] },
      })
      const weekend = await this.createGroup(alexActor, { name: 'Weekend', currency: 'USD', timezone: 'America/New_York' })
      await this.sql.query(`insert into memberships (group_id, participant_id) values ($1,$2)`, [weekend.group.id, jordanId])
      await this.createExpense(alexActor, weekend.group.id, {
        description: 'Concert tickets',
        date: '2026-09-18',
        categoryId: 'cat_entertainment',
        originalMinor: 8000,
        originalCurrency: 'USD',
        payers: [{ participantId: jordanId, minor: 8000 }],
        split: { type: 'equal', participantIds: [alexId, jordanId] },
      })
      const trip = await this.createGroup(alexActor, { name: 'Lisbon', currency: 'EUR', timezone: 'Europe/Lisbon' })
      await this.sql.query(`insert into memberships (group_id, participant_id) values ($1,$2)`, [trip.group.id, jordanId])
      await this.createExpense(alexActor, trip.group.id, {
        description: 'Hotel',
        date: '2026-09-04',
        categoryId: 'cat_travel',
        originalMinor: 20000,
        originalCurrency: 'EUR',
        payers: [{ participantId: alexId, minor: 20000 }],
        split: { type: 'equal', participantIds: [alexId, jordanId] },
      })
      const hotelRate = await this.deps.rateFor('EUR', 'USD', '2026-09-04')
      const hotelMinor = convertMinor(20000, 'EUR', hotelRate, 'USD')
      await this.createExpense(alexActor, created.group.id, {
        description: 'Lisbon hotel share',
        date: '2026-09-04',
        categoryId: 'cat_travel',
        originalMinor: 20000,
        originalCurrency: 'EUR',
        payers: [{ participantId: alexId, minor: hotelMinor }],
        split: { type: 'equal', participantIds: [alexId, jordanId] },
      })
    }
    await this.ensureRichSample(alexActor)
    const session = await this.createSession(alex.id)
    return { token: session, user: publicUser(alex) }
  }

  private async ensureRichSample(actor: Actor) {
    const apartment = await this.groupIdFor(actor, 'Apartment')
    const weekend = await this.groupIdFor(actor, 'Weekend')
    const lisbon = await this.groupIdFor(actor, 'Lisbon')
    if (!apartment) return
    const priya = await this.ensureMember(actor, apartment.id, 'Priya')
    const sam = await this.ensureMember(actor, apartment.id, 'Sam')
    const riley = await this.ensureMember(actor, apartment.id, 'Riley')
    const members = await this.memberRows(apartment.id)
    const idOf = Object.fromEntries(members.map((member) => [member.display_name, member.id]))
    const alex = idOf.Alex!
    const jordan = idOf.Jordan!
    const casey = idOf.Casey!
    const everyone = [alex, jordan, casey, priya, sam, riley]
    await this.ensureSampleExpense(actor, apartment.id, {
      description: 'July power bill',
      date: '2026-07-18',
      categoryId: 'cat_utilities',
      originalMinor: 15000,
      originalCurrency: 'USD',
      payers: [{ participantId: alex, minor: 6000 }, { participantId: priya, minor: 9000 }],
      split: { type: 'equal', participantIds: everyone },
    })
    await this.ensureSampleExpense(actor, apartment.id, {
      description: 'August train',
      date: '2026-08-08',
      categoryId: 'cat_transport',
      originalMinor: 8400,
      originalCurrency: 'USD',
      payers: [{ participantId: sam, minor: 8400 }],
      split: { type: 'equal', participantIds: [alex, sam, riley] },
    })
    await this.ensureSampleExpense(actor, apartment.id, {
      description: 'Birthday dinner',
      date: '2026-08-22',
      categoryId: 'cat_dining',
      originalMinor: 24000,
      originalCurrency: 'USD',
      payers: [{ participantId: riley, minor: 24000 }],
      split: {
        type: 'percent',
        parts: [
          { participantId: alex, bps: 2500 },
          { participantId: jordan, bps: 1500 },
          { participantId: casey, bps: 2000 },
          { participantId: priya, bps: 1500 },
          { participantId: sam, bps: 1500 },
          { participantId: riley, bps: 1000 },
        ],
      },
    })
    await this.ensureSampleExpense(actor, apartment.id, {
      description: 'September internet',
      date: '2026-09-08',
      categoryId: 'cat_utilities',
      originalMinor: 7200,
      originalCurrency: 'USD',
      payers: [{ participantId: casey, minor: 7200 }],
      split: {
        type: 'shares',
        parts: [
          { participantId: alex, weight: 2 },
          { participantId: jordan, weight: 2 },
          { participantId: casey, weight: 1 },
          { participantId: priya, weight: 1 },
          { participantId: sam, weight: 1 },
          { participantId: riley, weight: 1 },
        ],
      },
    })
    await this.ensureSampleExpense(actor, apartment.id, {
      description: 'Market run',
      date: '2026-09-15',
      categoryId: 'cat_groceries',
      originalMinor: 5400,
      originalCurrency: 'USD',
      payers: [{ participantId: jordan, minor: 5400 }],
      split: {
        type: 'exact',
        amounts: [
          { participantId: alex, minor: 1500 },
          { participantId: jordan, minor: 900 },
          { participantId: casey, minor: 900 },
          { participantId: priya, minor: 900 },
          { participantId: sam, minor: 600 },
          { participantId: riley, minor: 600 },
        ],
      },
    })
    await this.ensureSampleExpense(actor, apartment.id, {
      description: 'Airport shuttle',
      date: '2026-09-03',
      categoryId: 'cat_transport',
      originalMinor: 3600,
      originalCurrency: 'USD',
      payers: [{ participantId: priya, minor: 3600 }],
      split: { type: 'equal', participantIds: everyone },
    })
    await this.ensureSampleExpense(actor, apartment.id, {
      description: 'Security deposit back',
      date: '2026-09-21',
      categoryId: 'cat_rent',
      kind: 'reimbursement',
      originalMinor: 12000,
      originalCurrency: 'USD',
      payers: [{ participantId: alex, minor: 12000 }],
      split: { type: 'equal', participantIds: [alex, jordan, casey] },
    })
    const settled = await this.one<{ id: string }>(
      `select id from settlements where group_id = $1 and note = 'Sample settlement from Sam' and deleted_at is null`,
      [apartment.id],
    )
    if (!settled) {
      await this.createSettlement(actor, apartment.id, {
        fromId: sam,
        toId: alex,
        minor: 5000,
        date: '2026-09-10',
        note: 'Sample settlement from Sam',
      })
    }
    const rentRepeat = await this.one<{ id: string }>(
      `select id from recurrences where group_id = $1 and description = 'Monthly rent'`,
      [apartment.id],
    )
    if (!rentRepeat) {
      const share = 30000
      await this.createRecurrence(actor, apartment.id, {
        description: 'Monthly rent',
        categoryId: 'cat_rent',
        frequency: 'monthly',
        startDate: '2026-09-01',
        settlementMinor: share * everyone.length,
        payers: [{ participantId: alex, minor: share * everyone.length }],
        shares: everyone.map((participantId) => ({ participantId, minor: share })),
      })
    }
    if (weekend) {
      await this.ensureMembership(weekend.id, sam)
      await this.ensureSampleExpense(actor, weekend.id, {
        description: 'Cabin deposit',
        date: '2026-08-14',
        categoryId: 'cat_travel',
        originalMinor: 30000,
        originalCurrency: 'USD',
        payers: [{ participantId: alex, minor: 30000 }],
        split: { type: 'equal', participantIds: [alex, jordan, sam] },
      })
      await this.ensureSampleExpense(actor, weekend.id, {
        description: 'Gas',
        date: '2026-09-18',
        categoryId: 'cat_transport',
        originalMinor: 4500,
        originalCurrency: 'USD',
        payers: [{ participantId: jordan, minor: 4500 }],
        split: { type: 'shares', parts: [{ participantId: alex, weight: 1 }, { participantId: jordan, weight: 1 }, { participantId: sam, weight: 2 }] },
      })
    }
    if (lisbon) {
      const ines = await this.ensureMember(actor, lisbon.id, 'Ines')
      await this.ensureSampleExpense(actor, lisbon.id, {
        description: 'Pastelaria',
        date: '2026-09-05',
        categoryId: 'cat_dining',
        originalMinor: 8600,
        originalCurrency: 'EUR',
        payers: [{ participantId: alex, minor: 8600 }],
        split: {
          type: 'percent',
          parts: [
            { participantId: alex, bps: 5000 },
            { participantId: jordan, bps: 3000 },
            { participantId: ines, bps: 2000 },
          ],
        },
      })
      await this.ensureSampleExpense(actor, lisbon.id, {
        description: 'Museum tickets',
        date: '2026-09-06',
        categoryId: 'cat_entertainment',
        originalMinor: 2400,
        originalCurrency: 'EUR',
        payers: [{ participantId: jordan, minor: 1600 }, { participantId: ines, minor: 800 }],
        split: { type: 'equal', participantIds: [alex, jordan, ines] },
      })
    }
  }

  private async groupIdFor(actor: Actor, name: string) {
    return this.one<{ id: string }>(
      `select g.id from groups g
       join memberships m on m.group_id = g.id
       where m.participant_id = $1 and m.removed_at is null and g.name = $2`,
      [actor.participantId, name],
    )
  }

  private async ensureMember(actor: Actor, groupId: string, displayName: string) {
    const existing = await this.one<{ id: string }>(
      `select p.id from participants p
       join memberships m on m.participant_id = p.id
       where m.group_id = $1 and m.removed_at is null and p.display_name = $2`,
      [groupId, displayName],
    )
    if (existing) return existing.id
    const added = await this.addPerson(actor, groupId, { displayName })
    if (!('participantId' in added) || !added.participantId) throw new LedgerError('BAD_MEMBER', `Could not add ${displayName}`)
    return added.participantId
  }

  private async ensureMembership(groupId: string, participantId: string) {
    await this.sql.query(
      `insert into memberships (group_id, participant_id) values ($1,$2) on conflict do nothing`,
      [groupId, participantId],
    )
  }

  private async ensureSampleExpense(actor: Actor, groupId: string, input: ExpenseInput & { description: string }) {
    const found = await this.one<{ id: string }>(
      `select id from expenses where group_id = $1 and description = $2 and deleted_at is null`,
      [groupId, input.description],
    )
    if (found) return
    await this.createExpense(actor, groupId, input)
  }

  async outbox() {
    const rows = await this.sql.query(`select to_email, subject, body, created_at from outbound_emails order by created_at desc limit 20`)
    return rows
  }

  private async postRecurrence(
    group: { id: string; timezone: string; settlement_currency: string },
    recurrence: Record<string, unknown>,
    today: string,
  ) {
    const nextDate = String(recurrence.next_date)
    const start = String(recurrence.start_date)
    const frequency = String(recurrence.frequency) as Frequency
    const end = recurrence.end_date ? String(recurrence.end_date) : null
    if (nextDate < today) {
      const upcoming = nextOccurrence(start, frequency, today, end)
      await this.sql.query(`update recurrences set next_date = $1, paused = $2, pause_reason = $3 where id = $4`, [
        upcoming ?? nextDate,
        upcoming ? false : true,
        upcoming ? 'skipped_missed_dates' : 'ended',
        recurrence.id,
      ])
      return
    }
    const payers = JSON.parse(String(recurrence.payers)) as { participantId: string; minor: number }[]
    const shares = JSON.parse(String(recurrence.shares)) as { participantId: string; minor: number }[]
    const current = new Set((await this.memberRows(group.id)).filter((member) => !member.removed_at).map((member) => member.id))
    const needed = [...payers.map((row) => row.participantId), ...shares.map((row) => row.participantId)]
    if (needed.some((id) => !current.has(id)) || new Set(needed).size < 2) {
      await this.sql.query(`update recurrences set paused = true, pause_reason = $1 where id = $2`, ['member_removed', recurrence.id])
      return
    }
    const actor = await this.one<{ user_id: string; id: string }>(
      `select p.user_id, p.id from participants p
       join memberships m on m.participant_id = p.id
       where m.group_id = $1 and m.removed_at is null and p.user_id is not null limit 1`,
      [group.id],
    )
    if (!actor?.user_id) return
    const actorUser = await this.actorFor(await this.mustUser(actor.user_id))
    const created = await this.createExpense(actorUser, group.id, {
      description: String(recurrence.description),
      date: nextDate,
      categoryId: String(recurrence.category_id),
      originalMinor: Number(recurrence.settlement_minor),
      originalCurrency: group.settlement_currency,
      payers,
      split: { type: 'exact', amounts: shares.map((share) => ({ participantId: share.participantId, minor: share.minor })) },
    })
    await this.sql.query(`update expenses set recurrence_id = $1 where id = $2`, [recurrence.id, created.id])
    const upcoming = nextOccurrence(start, frequency, nextDate, end)
    await this.sql.query(`update recurrences set next_date = $1, paused = $2, pause_reason = null where id = $3`, [
      upcoming ?? nextDate,
      !upcoming,
      recurrence.id,
    ])
  }

  private async pauseRecurrencesFor(groupId: string, participantId: string, sql: Sql = this.sql) {
    const rows = await sql.query<{ id: string; payers: string; shares: string }>(
      `select id, payers, shares from recurrences where group_id = $1 and paused = false`,
      [groupId],
    )
    for (const row of rows) {
      const ids = [
        ...(JSON.parse(row.payers) as { participantId: string }[]),
        ...(JSON.parse(row.shares) as { participantId: string }[]),
      ].map((entry) => entry.participantId)
      if (ids.includes(participantId)) {
        await sql.query(`update recurrences set paused = true, pause_reason = 'member_removed' where id = $1`, [row.id])
      }
    }
  }

  private async changeCurrency(actor: Actor, group: GroupRow, nextCurrency: string) {
    // A group's currency is chosen when it is created. After that every stored amount, rate and payment is in it, so changing it
    // would move people's balances; it is only allowed while the group has no expenses or payments at all.
    const used = await this.one<{ n: number }>(
      `select (select count(*) from expenses where group_id = $1) + (select count(*) from settlements where group_id = $1) as n`,
      [group.id],
    )
    if (Number(used?.n ?? 0) > 0) throw new LedgerError('CURRENCY_LOCKED', 'This group already has expenses, so its currency can’t change. Start a new group in the other currency.')
    const ledger = await this.loadLedger(group.id)
    const updates: { id: string; settlementMinor: number; rate: string | null; overridden: boolean }[] = []
    for (const expense of ledger.raw) {
      if (expense.deleted_at) continue
      const next = retargetSettlement({
        originalMinor: expense.original_minor,
        originalCurrency: expense.original_currency,
        settlementMinor: expense.settlement_minor,
        overridden: expense.overridden,
        rate: expense.rate,
        fromCurrency: group.settlement_currency,
        toCurrency: nextCurrency,
        rateOriginalToTarget: expense.original_currency === nextCurrency ? null : await this.deps.rateFor(expense.original_currency, nextCurrency, expense.expense_date),
        rateSettlementToTarget: await this.deps.rateFor(group.settlement_currency, nextCurrency, expense.expense_date),
      })
      const payers = scaleParts(expense.lines.filter((line) => line.role === 'payer').map((line) => ({ participantId: line.participant_id, minor: line.minor })), expense.settlement_minor, next.settlementMinor)
      const shares = scaleParts(expense.lines.filter((line) => line.role === 'share').map((line) => ({ participantId: line.participant_id, minor: line.minor })), expense.settlement_minor, next.settlementMinor)
      updates.push({ id: expense.id, ...next, })
      expense.scaledPayers = payers
      expense.scaledShares = shares
    }
    await this.sql.tx(async (sql) => {
      await sql.query(`update groups set settlement_currency = $1 where id = $2`, [nextCurrency, group.id])
      for (const update of updates) {
        const expense = ledger.raw.find((row) => row.id === update.id)!
        await sql.query(
          `update expenses set settlement_minor = $1, rate = $2, overridden = $3, version = version + 1 where id = $4`,
          [update.settlementMinor, update.rate, update.overridden, update.id],
        )
        // Percent / shares / equal inputs don't depend on the amount; exact and adjust inputs do, so they become the scaled exact amounts.
        if (expense.split_method === 'exact' || expense.split_method === 'adjust') {
          await sql.query(`update expenses set split_method = 'exact', split_inputs = $1 where id = $2`, [
            JSON.stringify({ amounts: expense.scaledShares ?? [] }),
            update.id,
          ])
        }
        await sql.query(`delete from expense_lines where expense_id = $1`, [update.id])
        for (const payer of expense.scaledPayers ?? []) {
          await sql.query(`insert into expense_lines (expense_id, participant_id, role, minor) values ($1,$2,'payer',$3)`, [update.id, payer.participantId, payer.minor])
        }
        for (const share of expense.scaledShares ?? []) {
          await sql.query(`insert into expense_lines (expense_id, participant_id, role, minor) values ($1,$2,'share',$3)`, [update.id, share.participantId, share.minor])
        }
      }
      await this.activity(sql, group.id, actor.participantId, 'group.currency', `${actor.displayName} changed the currency to ${nextCurrency}`, {})
    })
    await this.notifyGroup(group.id, actor.participantId, 'Currency change', `${actor.displayName} changed the group currency to ${nextCurrency}`)
  }

  /** The rate a new expense in `from` on `date` would get in this group's currency: what the add-expense sheet previews. */
  async fxQuote(actor: Actor, groupId: string, fromRaw: string, date: string) {
    const { group } = await this.requireMember(actor, groupId)
    const from = fromRaw.trim().toUpperCase()
    exponentOf(from)
    assertIsoDate(date)
    assertNotFuture(date, calendarDateInTimeZone(group.timezone, this.deps.now()))
    const to = group.settlement_currency
    if (from === to) return { from, to, date, rate: '1', rateDate: date, source: null }
    const quote = await this.deps.quote(from, to, date)
    return { from, to, date, rate: quote.rate, rateDate: quote.rateDate, source: 'ecb' as const }
  }

  private async prepareExpense(actor: Actor, groupId: string, input: ExpenseInput, current: ExpenseRecord | null) {
    const { group } = await this.requireMember(actor, groupId)
    const today = calendarDateInTimeZone(group.timezone, this.deps.now())
    const description = cleanExpenseDescription(input.description === undefined ? current?.description ?? '' : input.description)
    const date = input.date ?? current?.expense_date ?? today
    assertNotFuture(date, today)
    const kind = input.kind ?? current?.kind ?? 'expense'
    if (kind !== 'expense' && kind !== 'reimbursement') throw new LedgerError('BAD_EXPENSE', 'Unknown expense type')
    if (input.originalCurrency !== undefined && input.originalCurrency !== null && typeof input.originalCurrency !== 'string') throw new LedgerError('BAD_CURRENCY', 'Currency must be text')
    const originalCurrency = (input.originalCurrency ?? current?.original_currency ?? group.settlement_currency).toUpperCase()
    const originalMinor = input.originalMinor ?? current?.original_minor
    if (originalMinor === undefined) throw new LedgerError('BAD_AMOUNT', 'Enter an amount')
    if (typeof originalMinor === 'number' && originalMinor <= 0) throw new LedgerError('BAD_AMOUNT', AMOUNT_ERROR)
    assertAmount(originalMinor, 'Amount')
    exponentOf(originalCurrency)
    const categoryId = input.categoryId ?? current?.category_id ?? DEFAULT_CATEGORY_ID
    await this.mustCategory(categoryId, groupId)
    // Which rate applies. Same currency: none (rate 1). A rate typed by the user wins. An edit that leaves the currency and date alone
    // keeps the rate stored on the expense, so balances never shift afterwards. Anything else gets that day's published rate.
    const groupCurrency = group.settlement_currency
    const sameCurrency = originalCurrency === groupCurrency
    const manualRate = input.rate === undefined || input.rate === null || input.rate === '' ? null : assertRate(input.rate)
    const fxUnchanged = !!current && current.rate !== null && current.original_currency === originalCurrency && current.expense_date === date
    let applied: { rate: string; source: 'ecb' | 'manual'; rateDate: string } | null = null
    if (!sameCurrency) {
      if (fxUnchanged && (!manualRate || manualRate === current!.rate)) {
        applied = { rate: current!.rate!, source: (current!.rate_source as 'ecb' | 'manual' | null) ?? 'ecb', rateDate: current!.rate_date ?? current!.expense_date }
      } else if (manualRate) {
        applied = { rate: manualRate, source: 'manual', rateDate: date }
      } else {
        const quote = await this.deps.quote(originalCurrency, groupCurrency, date)
        applied = { rate: quote.rate, source: 'ecb', rateDate: quote.rateDate }
      }
    }
    const marketRate = applied?.rate ?? null
    const base = current
      ? {
          originalMinor: current.original_minor,
          originalCurrency: current.original_currency,
          settlementMinor: current.settlement_minor,
          overridden: current.overridden,
          date: current.expense_date,
          rate: current.rate,
        }
      : {
          ...fillFromRate({ originalMinor, originalCurrency, groupCurrency, rate: marketRate }),
          originalMinor,
          originalCurrency,
          date,
        }
    const fields = nextMoneyFields({
      current: base,
      patch: {
        ...(input.originalMinor !== undefined ? { originalMinor: input.originalMinor } : {}),
        ...(input.originalCurrency !== undefined ? { originalCurrency } : {}),
        ...(input.date !== undefined ? { date } : {}),
        ...(input.settlementMinor !== undefined ? { settlementMinor: input.settlementMinor } : {}),
      },
      groupCurrency,
      rateFor: () => marketRate,
    })
    // The $100,000 limit is on what the expense counts as in the group's currency (the converted amount), not on the typed amount.
    assertExpenseCap(fields.settlementMinor, groupCurrency)
    let settlementMinor = fields.settlementMinor
    const payers = input.payers ?? current?.lines.filter((line) => line.role === 'payer').map((line) => ({ participantId: line.participant_id, minor: line.minor }))
    if (!payers) throw new LedgerError('BAD_SPLIT', 'Choose who paid')
    const rounding = input.rounding === 'legacy' ? undefined : { payerId: payers[0]?.participantId ?? null }
    const currentShares = current?.lines.filter((line) => line.role === 'share').map((line) => ({ participantId: line.participant_id, minor: line.minor }))
    let spec: SplitSpec | null = input.split ?? null
    if (!spec && current && !input.items && settlementMinor !== current.settlement_minor) {
      // The amount moved but no new split came with it: replay the stored method on the new total.
      spec = splitFromStored(current.split_method, current.split_inputs)
    }
    let shares = spec ? computeShares(settlementMinor, spec, group.settlement_currency, rounding) : currentShares
    let stored: { method: string; inputs: unknown } | null = spec
      ? splitToStored(spec)
      : current?.split_method ? { method: current.split_method, inputs: current.split_inputs ? JSON.parse(current.split_inputs) : null } : null
    let itemRows: { label: string; minor: number; participantIds: string[] }[] | null = null
    let extras = { taxMinor: input.taxMinor ?? 0, tipMinor: input.tipMinor ?? 0, discountMinor: input.discountMinor ?? 0 }
    if (input.items) {
      const itemized = settleItemizedBill({
        items: input.items,
        ...extras,
        originalCurrency,
        groupCurrency: group.settlement_currency,
        rate: marketRate,
      })
      fields.originalMinor = itemized.originalMinor
      fields.originalCurrency = itemized.originalCurrency
      fields.settlementMinor = itemized.settlementMinor
      fields.rate = itemized.rate
      fields.overridden = false
      assertExpenseCap(fields.settlementMinor, groupCurrency)
      shares = itemized.shares
      itemRows = input.items
      stored = null
    }
    if (!shares || shares.length === 0) throw new LedgerError('BAD_SPLIT', 'Choose how to split this')
    // Whatever route the shares took, they have to add up to the total before anything is saved.
    const shareSum = shares.reduce((acc, row) => acc + row.minor, 0)
    if (shareSum !== fields.settlementMinor) {
      throw new LedgerError('UNBALANCED', shareGapMessage(shareSum, fields.settlementMinor, group.settlement_currency) ?? 'Shares have to add up to the total.')
    }
    if (!stored) stored = splitToStored({ type: 'exact', amounts: shares })
    if (payers.length === 1 && payers[0]) {
      payers[0] = { participantId: payers[0].participantId, minor: fields.settlementMinor }
    }
    assertPayers(fields.settlementMinor, payers)
    assertInvolved(payers, shares)
    await this.assertCurrentMembers(groupId, [...payers.map((row) => row.participantId), ...shares.map((row) => row.participantId)])
    return {
      description,
      date,
      kind,
      categoryId,
      originalCurrency: fields.originalCurrency,
      originalMinor: fields.originalMinor,
      settlementMinor: fields.settlementMinor,
      rate: fields.rate,
      rateSource: fields.rate ? (applied?.source ?? null) : null,
      rateDate: fields.rate ? (applied?.rateDate ?? date) : null,
      overridden: fields.overridden,
      payers,
      shares,
      splitMethod: stored.method,
      splitInputs: JSON.stringify(stored.inputs),
      itemRows,
      extras,
      groupCurrency: group.settlement_currency,
    }
  }

  private async insertExpense(sql: Sql, id: string, groupId: string, prepared: Awaited<ReturnType<Repo['prepareExpense']>>, recurrenceId: string | null) {
    await sql.query(
      `insert into expenses (id, group_id, expense_date, description, category_id, kind, original_currency, original_minor, settlement_minor, rate, overridden, recurrence_id, split_method, split_inputs, rate_source, rate_date)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        id,
        groupId,
        prepared.date,
        prepared.description,
        prepared.categoryId,
        prepared.kind,
        prepared.originalCurrency,
        prepared.originalMinor,
        prepared.settlementMinor,
        prepared.rate,
        prepared.overridden,
        recurrenceId,
        prepared.splitMethod,
        prepared.splitInputs,
        prepared.rateSource,
        prepared.rateDate,
      ],
    )
    await this.insertLines(sql, id, prepared)
  }

  private async insertLines(sql: Sql, expenseId: string, prepared: { payers: { participantId: string; minor: number }[]; shares: { participantId: string; minor: number }[]; itemRows: { label: string; minor: number; participantIds: string[] }[] | null; extras: { taxMinor: number; tipMinor: number; discountMinor: number } }) {
    for (const payer of prepared.payers) {
      await sql.query(`insert into expense_lines (expense_id, participant_id, role, minor) values ($1,$2,'payer',$3)`, [expenseId, payer.participantId, payer.minor])
    }
    for (const share of prepared.shares) {
      await sql.query(`insert into expense_lines (expense_id, participant_id, role, minor) values ($1,$2,'share',$3)`, [expenseId, share.participantId, share.minor])
    }
    if (prepared.itemRows) {
      for (let index = 0; index < prepared.itemRows.length; index += 1) {
        const item = prepared.itemRows[index]!
        const itemId = newId()
        await sql.query(`insert into expense_items (id, expense_id, label, minor, position) values ($1,$2,$3,$4,$5)`, [itemId, expenseId, item.label, item.minor, index])
        for (const participantId of item.participantIds) {
          await sql.query(`insert into expense_item_people (item_id, participant_id) values ($1,$2)`, [itemId, participantId])
        }
      }
      await sql.query(
        `insert into expense_extras (expense_id, tax_minor, tip_minor, discount_minor) values ($1,$2,$3,$4)`,
        [expenseId, prepared.extras.taxMinor, prepared.extras.tipMinor, prepared.extras.discountMinor],
      )
    }
  }

  private async loadLedger(groupId: string) {
    const expenses = await this.sql.query(
      // Newest day first; within a day, newest created first, then id as the tiebreaker (the client sorts the same way).
      `select * from expenses where group_id = $1 order by expense_date desc, created_at desc, id desc`,
      [groupId],
    )
    const createdAtOf = new Map(expenses.map((row) => [String(row.id), row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)]))
    const lines = await this.sql.query<{ expense_id: string; participant_id: string; role: string; minor: number }>(
      `select el.expense_id, el.participant_id, el.role, el.minor
       from expense_lines el join expenses e on e.id = el.expense_id
       where e.group_id = $1`,
      [groupId],
    )
    const settlements = await this.sql.query(
      `select * from settlements where group_id = $1`,
      [groupId],
    )
    const nameOf = await this.labeledNameOf(groupId)
    const group = await this.mustGroup(groupId)
    const raw: ExpenseRecord[] = expenses.map((row) => ({
      id: String(row.id),
      group_id: groupId,
      expense_date: String(row.expense_date),
      description: String(row.description),
      category_id: String(row.category_id),
      kind: String(row.kind) as 'expense' | 'reimbursement',
      original_currency: String(row.original_currency),
      original_minor: Number(row.original_minor),
      settlement_minor: Number(row.settlement_minor),
      rate: row.rate ? String(row.rate) : null,
      rate_source: row.rate_source ? String(row.rate_source) : null,
      rate_date: row.rate_date ? String(row.rate_date) : null,
      overridden: row.overridden === true || row.overridden === 't' || row.overridden === 'true',
      version: Number(row.version),
      split_method: row.split_method ? String(row.split_method) : null,
      split_inputs: row.split_inputs ? String(row.split_inputs) : null,
      deleted_at: row.deleted_at ? String(row.deleted_at) : null,
      lines: lines.filter((line) => line.expense_id === row.id).map((line) => ({
        participant_id: line.participant_id,
        role: line.role,
        minor: Number(line.minor),
      })),
    }))
    const domainExpenses: LedgerExpense[] = raw.map(toDomainExpense)
    const domainSettlements: LedgerSettlement[] = settlements.map((row) => ({
      id: String(row.id),
      deleted: Boolean(row.deleted_at),
      fromId: String(row.from_participant_id),
      toId: String(row.to_participant_id),
      minor: Number(row.minor),
    }))
    return {
      raw,
      expenses: domainExpenses,
      settlements: domainSettlements,
      views: raw.map((expense) => ({
        id: expense.id,
        date: expense.expense_date,
        createdAt: createdAtOf.get(expense.id) ?? null,
        description: expense.description,
        categoryId: expense.category_id,
        kind: expense.kind,
        originalMinor: expense.original_minor,
        originalCurrency: expense.original_currency,
        settlementMinor: expense.settlement_minor,
        currency: group.settlement_currency,
        rate: expense.rate,
        rateSource: expense.rate ? (expense.rate_source ?? 'ecb') : null,
        rateDate: expense.rate ? (expense.rate_date ?? expense.expense_date) : null,
        overridden: expense.overridden,
        version: expense.version,
        splitMethod: expense.split_method ?? 'exact',
        splitInputs: parseJson(expense.split_inputs),
        deleted: Boolean(expense.deleted_at),
        payers: expense.lines.filter((line) => line.role === 'payer').map((line) => ({
          participantId: line.participant_id,
          name: nameOf.get(line.participant_id) ?? 'Unknown',
          minor: line.minor,
        })),
        shares: expense.lines.filter((line) => line.role === 'share').map((line) => ({
          participantId: line.participant_id,
          name: nameOf.get(line.participant_id) ?? 'Unknown',
          minor: line.minor,
        })),
      })),
      settlementViews: settlements.map((row) => ({
        id: String(row.id),
        date: String(row.settlement_date),
        fromId: String(row.from_participant_id),
        toId: String(row.to_participant_id),
        fromName: nameOf.get(String(row.from_participant_id)) ?? 'Unknown',
        toName: nameOf.get(String(row.to_participant_id)) ?? 'Unknown',
        minor: Number(row.minor),
        note: String(row.note),
        version: Number(row.version),
        deleted: Boolean(row.deleted_at),
      })),
      chartExpenses: raw.map((expense) => ({
        ...toDomainExpense(expense),
        categoryId: expense.category_id,
        date: expense.expense_date,
        originalMinor: expense.original_minor,
        originalCurrency: expense.original_currency,
        settlementMinor: expense.settlement_minor,
        settlementCurrency: group.settlement_currency,
        overridden: expense.overridden,
      })),
    }
  }

  private async balanceSummary(groupId: string, participantId: string) {
    const group = await this.mustGroup(groupId)
    const encryption = await groupEncryption(this.sql, groupId)
    const encrypted = encryption?.encryption_state === 'encrypted'
    const ledger = encrypted ? null : await this.loadLedger(groupId)
    const net = ledger ? participantNets(ledger.expenses, ledger.settlements).get(participantId) ?? 0 : 0
    const members = this.labeledMembers(await this.memberRows(groupId)).filter((member) => !member.removed_at).map((member) => member.display_name)
    const latest = encrypted ? undefined : ledger?.views
      .filter((expense) => !expense.deleted)
      .sort((a, b) => b.date.localeCompare(a.date))[0]
    return {
      summary: {
        id: group.id,
        name: encrypted ? ENCRYPTED_GROUP_NAME : group.name,
        encryptionState: encrypted ? 'encrypted' : 'plaintext',
        nameCiphertext: encrypted ? encryption?.name_ciphertext ?? null : null,
        encryptionEpoch: encrypted ? Number(encryption?.encryption_epoch ?? 0) : 0,
        emoji: group.emoji ?? null,
        currency: group.settlement_currency,
        timezone: group.timezone,
        archived: Boolean(group.archived_at),
        yourNetMinor: encrypted ? 0 : net,
        simplify: group.simplify,
        members,
        latest: latest ? { description: latest.description, date: latest.date } : null,
      },
    }
  }

  private async ensureUser(email: string, displayName?: string, existingUserId?: string) {
    if (existingUserId) {
      const current = await this.mustUser(existingUserId)
      return { ...current, email }
    }
    const found = await this.one<{ id: string; email: string; display_name: string; home_currency: string; suspended_at: string | null }>(
      `select id, email, display_name, home_currency, suspended_at from users where email = $1 and deleted_at is null`,
      [email],
    )
    if (found) return found
    const id = newId()
    const local = email.split('@')[0] ?? 'friend'
    const name = cleanName(displayName || derivedDisplayName(local))
    await this.sql.query(`insert into users (id, email, display_name) values ($1,$2,$3)`, [id, email, name])
    await this.sql.query(`insert into participants (id, display_name, email, user_id) values ($1,$2,$3,$4)`, [newId(), name, email, id])
    return (await this.mustUser(id))
  }

  private async createSession(userId: string) {
    const token = newToken()
    const expires = new Date(this.deps.now().getTime() + 30 * 24 * 60 * 60 * 1000)
    await this.sql.query(`insert into sessions (token_hash, user_id, expires_at) values ($1,$2,$3)`, [hashToken(token), userId, expires.toISOString()])
    return token
  }

  private async actorFor(user: { id: string; email: string; display_name: string; home_currency: string }): Promise<Actor> {
    const participant = await this.one<{ id: string }>(`select id from participants where user_id = $1`, [user.id])
    if (!participant) throw new LedgerError('NOT_FOUND', 'Profile missing')
    return { userId: user.id, email: user.email, participantId: participant.id, displayName: user.display_name, homeCurrency: user.home_currency }
  }

  private async claimRows(email: string) {
    const rows = await this.sql.query<{ id: string; display_name: string; group_name: string }>(
      `select p.id, p.display_name, g.name as group_name
       from participants p
       join memberships m on m.participant_id = p.id
       join groups g on g.id = m.group_id
       where lower(p.email) = $1 and p.user_id is null and m.removed_at is null`,
      [email],
    )
    return rows.map((row) => ({ participantId: row.id, name: row.display_name, groupName: row.group_name }))
  }

  private async requireMember(actor: Actor, groupId: string) {
    const group = await this.mustGroup(groupId)
    const membership = await this.membership(groupId, actor.participantId)
    if (!membership || membership.removed_at) throw new LedgerError('FORBIDDEN', 'You are not in this group')
    return { group, membership }
  }

  private async mustGroup(groupId: string): Promise<GroupRow> {
    const group = await this.one<GroupRow>(
      `select id, name, emoji, settlement_currency, timezone, simplify, archived_at from groups where id = $1`,
      [groupId],
    )
    if (!group) throw new LedgerError('NOT_FOUND', 'Group not found')
    return { ...group, simplify: group.simplify === true, archived_at: group.archived_at ? String(group.archived_at) : null }
  }

  private async mustUser(userId: string) {
    const user = await this.one<{ id: string; email: string; display_name: string; home_currency: string; suspended_at: string | null; deleted_at: string | null }>(
      `select id, email, display_name, home_currency, suspended_at, deleted_at from users where id = $1`,
      [userId],
    )
    if (!user) throw new LedgerError('NOT_FOUND', 'Account not found')
    return user
  }

  private async mustParticipant(participantId: string) {
    const row = await this.one<{ id: string; display_name: string; email: string | null; user_id: string | null }>(
      `select id, display_name, email, user_id from participants where id = $1`,
      [participantId],
    )
    if (!row) throw new LedgerError('NOT_FOUND', 'Person not found')
    return row
  }

  private async participantName(participantId: string) {
    return (await this.mustParticipant(participantId)).display_name
  }

  private async membership(groupId: string, participantId: string) {
    return this.one<{ removed_at: string | null; default_weight: number | null }>(
      `select removed_at, default_weight from memberships where group_id = $1 and participant_id = $2`,
      [groupId, participantId],
    )
  }

  private async memberRows(groupId: string, sql: Sql = this.sql) {
    return sql.query<MemberRow>(
      `select p.id, p.display_name, p.email, p.user_id, p.deleted_at, m.removed_at, m.default_weight, m.muted, u.venmo_handle, u.paypal_handle, u.cashapp_handle, u.zelle_handle
       from memberships m join participants p on p.id = m.participant_id
       left join users u on u.id = p.user_id
       where m.group_id = $1 order by p.display_name`,
      [groupId],
    )
  }

  private async rewriteDeletedActivity(sql: Sql, groupId: string) {
    const group = await sql.query<{ settlement_currency: string }>(`select settlement_currency from groups where id = $1`, [groupId])
    const currency = group[0]?.settlement_currency
    if (!currency) return
    const members = await this.memberRows(groupId, sql)
    const labels = new Map(this.labeledMembers(members).map((member) => [member.id, member.display_name]))
    const deletedIds = new Set(members.filter((member) => member.deleted_at).map((member) => member.id))
    if (deletedIds.size === 0) return
    const settlements = await this.settlementParties(groupId, sql)
    const rows = await sql.query<{ id: string; kind: string; summary: string; payload: string; actor_participant_id: string | null }>(
      `select id, kind, summary, payload, actor_participant_id from activity where group_id = $1`,
      [groupId],
    )
    for (const row of rows) {
      const next = rewriteActivitySlots({ ...row, payload: withSettlementIds(row.payload, settlements) }, labels, deletedIds, currency)
      if (next !== row.summary) await sql.query(`update activity set summary = $1 where id = $2`, [next, row.id])
    }
    const notes = await sql.query<{ id: string; kind: string; title: string; body: string; actor_participant_id: string | null; payload: string | null }>(
      `select id, kind, title, body, actor_participant_id, payload from notifications where group_id = $1`,
      [groupId],
    )
    for (const note of notes) {
      const next = rewriteNotificationSlots({ ...note, payload: withSettlementIds(note.payload, settlements) }, labels, deletedIds, currency)
      if (next.title !== note.title || next.body !== note.body) {
        await sql.query(`update notifications set title = $1, body = $2 where id = $3`, [next.title, next.body, note.id])
      }
    }
  }

  private async settlementParties(groupId: string, sql: Sql = this.sql) {
    const rows = await sql.query<{ id: string; from_participant_id: string; to_participant_id: string; minor: number }>(
      `select id, from_participant_id, to_participant_id, minor from settlements where group_id = $1`,
      [groupId],
    )
    return new Map(rows.map((row) => [row.id, { fromId: row.from_participant_id, toId: row.to_participant_id, minor: Number(row.minor) }]))
  }

  private labeledMembers(members: MemberRow[]) {
    const labels = deletedMemberLabels(members.map((member) => ({
      id: member.id,
      deletedAt: deletionTimestampMs(member.deleted_at instanceof Date ? member.deleted_at : isoTimestamp(member.deleted_at)),
    })))
    return members.map((member) => labels.has(member.id) ? { ...member, display_name: labels.get(member.id)! } : member)
  }

  private async labeledNameOf(groupId: string, sql: Sql = this.sql) {
    const members = this.labeledMembers(await this.memberRows(groupId, sql))
    return new Map(members.map((member) => [member.id, member.display_name]))
  }

  private async mustExpense(groupId: string, expenseId: string) {
    const ledger = await this.loadLedger(groupId)
    const expense = ledger.raw.find((row) => row.id === expenseId)
    if (!expense) throw new LedgerError('NOT_FOUND', 'Expense not found')
    return expense
  }

  private async mustCategory(categoryId: string, groupId: string) {
    const category = await this.one<{ id: string; fixed: boolean; group_id: string | null }>(
      `select id, fixed, group_id from categories where id = $1 and (group_id is null or group_id = $2)`,
      [categoryId, groupId],
    )
    if (!category) throw new LedgerError('BAD_CATEGORY', 'Pick a category')
    return category
  }

  private async assertCurrentMembers(groupId: string, participantIds: string[]) {
    const members = new Set((await this.memberRows(groupId)).filter((member) => !member.removed_at).map((member) => member.id))
    for (const participantId of new Set(participantIds)) {
      if (!members.has(participantId)) throw new LedgerError('BAD_MEMBER', 'Everyone on this entry has to be in the group')
    }
  }

  private async assertInviteCap(userId: string) {
    const count = await this.one<{ count: string }>(
      `select count(*) as count from invites where created_by_user_id = $1 and created_at > now() - interval '1 day'`,
      [userId],
    )
    if (Number(count?.count ?? 0) >= 50) throw new LedgerError('RATE_LIMIT', 'Invite limit reached for today')
  }

  private async insertInvite(groupId: string, email: string, userId: string) {
    const token = newToken()
    const expires = new Date(this.deps.now().getTime() + 14 * 24 * 60 * 60 * 1000)
    await this.sql.query(
      `insert into invites (id, group_id, email, token_hash, expires_at, created_by_user_id) values ($1,$2,$3,$4,$5,$6)`,
      [newId(), groupId, email, hashToken(token), expires.toISOString(), userId],
    )
    return token
  }

  private inviteUrl(token: string) {
    return `${this.deps.webOrigin}/invite/${token}`
  }

  private async mustInvite(token: string) {
    const invite = await this.one<{ id: string; group_id: string; email: string | null; kind: string | null; expires_at: string; accepted_at: string | null }>(
      `select id, group_id, email, kind, expires_at, accepted_at from invites where token_hash = $1`,
      [hashToken(token)],
    )
    if (!invite || invite.accepted_at || new Date(invite.expires_at).getTime() < this.deps.now().getTime()) {
      throw new LedgerError('BAD_TOKEN', 'That invite is no longer valid')
    }
    return invite
  }

  private async isBlocked(a: string, b: string) {
    const row = await this.one(
      `select 1 as ok from blocks where (blocker_user_id = $1 and blocked_user_id = $2) or (blocker_user_id = $2 and blocked_user_id = $1)`,
      [a, b],
    )
    return Boolean(row)
  }

  private async notifyGroup(groupId: string, actorParticipantId: string, title: string, body: string, payload: unknown = {}) {
    const group = await this.mustGroup(groupId)
    if (group.archived_at) return
    const members = await this.sql.query<{ user_id: string; participant_id: string; muted: boolean }>(
      `select p.user_id, p.id as participant_id, m.muted
       from memberships m join participants p on p.id = m.participant_id
       where m.group_id = $1 and m.removed_at is null and p.user_id is not null`,
      [groupId],
    )
    for (const member of members) {
      if (member.participant_id === actorParticipantId || member.muted || !member.user_id) continue
      await this.sql.query(
        `insert into notifications (id, user_id, kind, title, body, group_id, actor_participant_id, payload) values ($1,$2,'group',$3,$4,$5,$6,$7)`,
        [newId(), member.user_id, title, body, groupId, actorParticipantId, JSON.stringify(payload)],
      )
    }
  }

  private async sendEmail(to: string, subject: string, body: string) {
    await this.sql.query(`insert into outbound_emails (id, to_email, subject, body) values ($1,$2,$3,$4)`, [newId(), to, subject, body])
  }

  private async merge(sql: Sql, sourceId: string, targetId: string) {
    if (sourceId === targetId) return
    const source = await sql.query<{ email: string | null }>(`select email from participants where id = $1`, [sourceId])
    const memberships = await sql.query<{ group_id: string; removed_at: string | null; default_weight: number | null }>(
      `select group_id, removed_at, default_weight from memberships where participant_id = $1`,
      [sourceId],
    )
    for (const membership of memberships) {
      const existing = await sql.query<{ removed_at: string | null }>(
        `select removed_at from memberships where group_id = $1 and participant_id = $2`,
        [membership.group_id, targetId],
      )
      if (existing[0]) {
        if (existing[0].removed_at && !membership.removed_at) {
          await sql.query(`update memberships set removed_at = null where group_id = $1 and participant_id = $2`, [membership.group_id, targetId])
        }
        await sql.query(`delete from memberships where group_id = $1 and participant_id = $2`, [membership.group_id, sourceId])
      } else {
        await sql.query(`update memberships set participant_id = $1 where group_id = $2 and participant_id = $3`, [targetId, membership.group_id, sourceId])
      }
    }
    const lines = await sql.query<{ expense_id: string; role: string; minor: number }>(
      `select expense_id, role, minor from expense_lines where participant_id = $1`,
      [sourceId],
    )
    for (const line of lines) {
      const clash = await sql.query(`select 1 as ok from expense_lines where expense_id = $1 and participant_id = $2 and role = $3`, [line.expense_id, targetId, line.role])
      if (clash[0]) {
        await sql.query(`update expense_lines set minor = minor + $1 where expense_id = $2 and participant_id = $3 and role = $4`, [Number(line.minor), line.expense_id, targetId, line.role])
        await sql.query(`delete from expense_lines where expense_id = $1 and participant_id = $2 and role = $3`, [line.expense_id, sourceId, line.role])
      } else {
        await sql.query(`update expense_lines set participant_id = $1 where expense_id = $2 and participant_id = $3 and role = $4`, [targetId, line.expense_id, sourceId, line.role])
      }
    }
    await sql.query(`update settlements set from_participant_id = $1 where from_participant_id = $2`, [targetId, sourceId])
    await sql.query(`update settlements set to_participant_id = $1 where to_participant_id = $2`, [targetId, sourceId])
    await sql.query(`update settlements set deleted_at = now() where from_participant_id = to_participant_id and deleted_at is null`)
    await sql.query(`update comments set author_participant_id = $1 where author_participant_id = $2`, [targetId, sourceId])
    await sql.query(`update activity set actor_participant_id = $1 where actor_participant_id = $2`, [targetId, sourceId])
    const email = source[0]?.email
    if (email) {
      const target = await sql.query<{ email: string | null }>(`select email from participants where id = $1`, [targetId])
      if (target[0] && !target[0].email) {
        await sql.query(`update participants set email = $1 where id = $2`, [email, targetId])
      }
    }
    await sql.query(`delete from participants where id = $1`, [sourceId])
  }
}

type GroupRow = {
  id: string
  name: string
  emoji?: string | null
  settlement_currency: string
  timezone: string
  simplify: boolean
  archived_at: string | null
}

type ExpenseRecord = {
  id: string
  group_id: string
  expense_date: string
  description: string
  category_id: string
  kind: 'expense' | 'reimbursement'
  original_currency: string
  original_minor: number
  settlement_minor: number
  rate: string | null
  rate_source: string | null
  rate_date: string | null
  overridden: boolean
  version: number
  split_method: string | null
  split_inputs: string | null
  deleted_at: string | null
  lines: { participant_id: string; role: string; minor: number }[]
  scaledPayers?: { participantId: string; minor: number }[]
  scaledShares?: { participantId: string; minor: number }[]
}

function toDomainExpense(expense: ExpenseRecord): LedgerExpense {
  return {
    id: expense.id,
    deleted: Boolean(expense.deleted_at),
    kind: expense.kind,
    payers: expense.lines.filter((line) => line.role === 'payer').map((line) => ({ participantId: line.participant_id, minor: line.minor })),
    shares: expense.lines.filter((line) => line.role === 'share').map((line) => ({ participantId: line.participant_id, minor: line.minor })),
  }
}

function expenseToInput(expense: ExpenseRecord): ExpenseInput {
  return {
    description: expense.description,
    date: expense.expense_date,
    categoryId: expense.category_id,
    kind: expense.kind,
    originalMinor: expense.original_minor,
    originalCurrency: expense.original_currency,
    payers: expense.lines.filter((line) => line.role === 'payer').map((line) => ({ participantId: line.participant_id, minor: line.minor })),
  }
}

type PreparedForDiff = {
  settlementMinor: number
  description: string
  date: string
  categoryId: string
  payers: { participantId: string; minor: number }[]
  shares: { participantId: string; minor: number }[]
  splitMethod: string
  originalCurrency?: string
  rate?: string | null
}

/** What an edit changed, as {field, from, to} rows for the expense history. Payers and shares are {participantId: minor} maps. */
export function diffExpense(current: ExpenseRecord, next: PreparedForDiff) {
  const changes: { field: string; from: unknown; to: unknown }[] = []
  const push = (field: string, from: unknown, to: unknown) => {
    if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ field, from, to })
  }
  const map = (rows: { participantId: string; minor: number }[]) =>
    Object.fromEntries([...rows].sort((a, b) => (a.participantId < b.participantId ? -1 : 1)).map((row) => [row.participantId, row.minor]))
  const lines = (role: string) => current.lines.filter((line) => line.role === role).map((line) => ({ participantId: line.participant_id, minor: line.minor }))
  push('amount', current.settlement_minor, next.settlementMinor)
  // Entered in another currency, or priced at another day's rate (the date moved): the amount line alone would not say why it changed.
  if (next.originalCurrency !== undefined) {
    if (current.original_currency !== next.originalCurrency) push('currency', current.original_currency, next.originalCurrency)
    else if (next.rate !== undefined && current.rate !== null && next.rate !== null) push('rate', current.rate, next.rate)
  }
  push('description', current.description, next.description)
  push('date', current.expense_date, next.date)
  push('category', current.category_id, next.categoryId)
  push('payer', Object.keys(map(lines('payer'))), Object.keys(map(next.payers)))
  push('method', current.split_method, next.splitMethod)
  push('split', map(lines('share')), map(next.shares))
  return changes
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function settlementPayload(settlementId: string, row: { from_participant_id: string; to_participant_id: string; minor: number } | null) {
  return row ? { settlementId, minor: Number(row.minor), fromId: row.from_participant_id, toId: row.to_participant_id } : { settlementId }
}

function parseJson(text: string | null): unknown {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

function scaleParts(parts: { participantId: string; minor: number }[], fromTotal: number, toTotal: number) {
  if (fromTotal === toTotal) return parts
  if (fromTotal === 0) return parts.map((part, index) => ({ ...part, minor: index === 0 ? toTotal : 0 }))
  const weights = parts.map((part) => ({ id: part.participantId, weight: part.minor }))
  const allocated = computeShares(toTotal, { type: 'shares', parts: weights.map((row) => ({ participantId: row.id, weight: row.weight })) })
  return allocated
}

function publicGroup(group: GroupRow) {
  return {
    id: group.id,
    name: group.name,
    emoji: group.emoji ?? null,
    currency: group.settlement_currency,
    timezone: group.timezone,
    simplify: group.simplify,
    archived: Boolean(group.archived_at),
  }
}

type MemberRow = {
  id: string; display_name: string; email: string | null; user_id: string | null; deleted_at?: string | Date | null; removed_at: string | null; default_weight: number | null; muted: boolean
  venmo_handle?: string | null; paypal_handle?: string | null; cashapp_handle?: string | null; zelle_handle?: string | null
}

const PAY_COLUMNS: Record<PayProvider, string> = { venmo: 'venmo_handle', paypal: 'paypal_handle', cashapp: 'cashapp_handle', zelle: 'zelle_handle' }

function payHandlesFromRow(row: { venmo_handle?: string | null; paypal_handle?: string | null; cashapp_handle?: string | null; zelle_handle?: string | null } | null | undefined): PayHandles {
  const out: PayHandles = {}
  if (row?.venmo_handle) out.venmo = row.venmo_handle
  if (row?.paypal_handle) out.paypal = row.paypal_handle
  if (row?.cashapp_handle) out.cashapp = row.cashapp_handle
  if (row?.zelle_handle) out.zelle = row.zelle_handle
  return out
}

/** { venmo: 'name' | '' | null } → the normalized value per provider (null clears). Unknown apps and bad shapes are errors. */
function parsePayPatch(input: unknown): Record<string, string | null> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new LedgerError('BAD_HANDLE', 'Send payment names as an object')
  const out: Record<string, string | null> = {}
  for (const [provider, value] of Object.entries(input)) {
    if (!(PAY_PROVIDERS as readonly string[]).includes(provider)) throw new LedgerError('BAD_HANDLE', `Divvy doesn’t link to ${provider}`)
    out[provider] = assertHandle(provider as PayProvider, value)
  }
  return out
}

function publicMember(member: MemberRow) {
  const deleted = Boolean(member.deleted_at)
  const pay = member.removed_at || !member.user_id || deleted ? {} : payHandlesFromRow(member)
  return {
    id: member.id,
    name: member.display_name,
    email: deleted ? null : member.email,
    hasAccount: Boolean(member.user_id) && !deleted,
    removed: Boolean(member.removed_at),
    deleted,
    defaultWeight: member.default_weight,
    muted: member.muted === true,
    // Only group members ever get a group's member list, so these are shared with the people you split with and no one else.
    ...(Object.keys(pay).length > 0 ? { pay } : {}),
  }
}

function publicUser(user: { id: string; email: string; display_name: string; home_currency: string }) {
  return { id: user.id, email: user.email, displayName: user.display_name, homeCurrency: user.home_currency }
}

export function normalizeEmail(email: unknown) {
  if (typeof email !== 'string') throw new LedgerError('BAD_EMAIL', 'Enter a valid email')
  const normalized = email.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new LedgerError('BAD_EMAIL', 'Enter a valid email')
  return normalized
}

/** What a new account is called: the email local part, first letter capitalized, trimmed to 80 characters. */
function derivedDisplayName(local: string) {
  let name = (local.charAt(0).toUpperCase() + local.slice(1)).slice(0, 80)
  if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1)
  return name.trim() || 'Friend'
}

export function cleanNextPath(value: unknown) {
  // Relative in-app paths only. Checked on the raw value and once percent-decoded: one leading slash,
  // no "//" anywhere, no "." or ".." path segments, no backslash, whitespace, or control characters.
  const bad = () => new LedgerError('BAD_NEXT', 'next must be a relative path like /invite/<token>')
  if (typeof value !== 'string' || value.length > 512) throw bad()
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    throw bad()
  }
  for (const candidate of [value, decoded]) {
    const path = candidate.split(/[?#]/)[0]!
    if (!candidate.startsWith('/') || candidate.includes('//') || /^\/[^/?#]*:/.test(candidate) || /[\\\s\u0000-\u001f\u007f]/.test(candidate)
      || path.split('/').some((segment) => segment === '.' || segment === '..')) {
      throw bad()
    }
  }
  return value
}

/** undefined = leave alone, null/'' = clear, otherwise exactly one emoji. */
function cleanEmoji(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new LedgerError('BAD_EMOJI', 'Pick a single emoji')
  const text = value.trim()
  if (!text) return null
  const parts = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)]
  if (parts.length !== 1 || text.length > 16 || !/\p{Extended_Pictographic}/u.test(text)) throw new LedgerError('BAD_EMOJI', 'Pick a single emoji')
  return text
}

function cleanName(value: unknown) {
  if (typeof value !== 'string') throw new LedgerError('BAD_NAME', 'Name must be text')
  const name = value.trim()
  if (!name) throw new LedgerError('BAD_NAME', "Name can't be blank")
  if (name.length > 80) throw new LedgerError('BAD_NAME', 'Use a name of 80 characters or fewer')
  return name
}

function cleanExpenseDescription(value: unknown) {
  if (value == null) return ''
  if (typeof value !== 'string') throw new LedgerError('BAD_DESCRIPTION', 'Description must be text')
  const name = value.trim()
  if (name.length > 80) throw new LedgerError('BAD_DESCRIPTION', 'Use a description of 80 characters or fewer')
  return name
}

function expenseLabel(description: string) {
  return description.trim() || 'an expense'
}

function payloadOf(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return (parseJson(value) as Record<string, unknown> | null) ?? {}
  return obj(value)
}

/** Legacy settlement payloads may only name the settlement. Fill payer, payee, and amount from that row. */
function withSettlementIds(payload: unknown, settlements: Map<string, { fromId: string; toId: string; minor: number }>) {
  const current = payloadOf(payload)
  const settlementId = typeof current.settlementId === 'string' ? current.settlementId : null
  const settlement = settlementId ? settlements.get(settlementId) : undefined
  if (!settlement) return current
  return {
    ...current,
    fromId: typeof current.fromId === 'string' ? current.fromId : settlement.fromId,
    toId: typeof current.toId === 'string' ? current.toId : settlement.toId,
    minor: typeof current.minor === 'number' ? current.minor : settlement.minor,
  }
}

function labelOf(id: string | null | undefined, labels: Map<string, string>, deletedIds: Set<string>, fallback: string) {
  if (id && deletedIds.has(id)) return labels.get(id) ?? 'Deleted user'
  return fallback
}

/** Replace a leading person slot when the row ends with a fixed template tail. */
function replaceLeadingSlot(text: string, tail: string, label: string): string | null {
  if (!text.endsWith(tail) || text.length <= tail.length) return null
  return label + text.slice(text.length - tail.length)
}

function rewriteActivitySlots(
  row: { kind: string; summary: string; payload: unknown; actor_participant_id: string | null },
  labels: Map<string, string>,
  deletedIds: Set<string>,
  currency: string,
): string {
  const summary = String(row.summary)
  const payload = payloadOf(row.payload)
  const actorId = row.actor_participant_id
  const actorDeleted = !!actorId && deletedIds.has(actorId)
  const actorLabel = actorDeleted ? (labels.get(actorId!) ?? 'Deleted user') : null
  const subjectId = typeof payload.participantId === 'string' ? payload.participantId : null
  const fromId = typeof payload.fromId === 'string' ? payload.fromId : null
  const toId = typeof payload.toId === 'string' ? payload.toId : null
  const title = expenseLabel(typeof payload.description === 'string' ? payload.description : '')

  const actorTail = (tail: string, generic: string) => {
    if (!actorDeleted) return summary
    return replaceLeadingSlot(summary, tail, actorLabel!) ?? generic
  }

  switch (row.kind) {
    case 'group.created': return actorTail(' created the group', `${actorLabel} created the group`)
    case 'group.timezone': return actorTail(' changed the timezone', `${actorLabel} changed the timezone`)
    case 'group.simplify': {
      if (!actorDeleted) return summary
      if (summary.endsWith(' turned simplify on')) return `${actorLabel} turned simplify on`
      if (summary.endsWith(' turned simplify off')) return `${actorLabel} turned simplify off`
      return `${actorLabel} updated simplify`
    }
    case 'group.archived': return actorTail(' archived the group', `${actorLabel} archived the group`)
    case 'group.unarchived': return actorTail(' unarchived the group', `${actorLabel} unarchived the group`)
    case 'group.defaults': return actorTail(' updated the default split', `${actorLabel} updated the default split`)
    case 'group.currency': {
      if (!actorDeleted) return summary
      const match = summary.match(/ changed the currency to ([A-Z]{3})$/)
      return match ? `${actorLabel} changed the currency to ${match[1]}` : `${actorLabel} changed the currency`
    }
    case 'member.joined': return actorTail(' joined', `${actorLabel} joined`)
    case 'member.removed': {
      if (!subjectId || !deletedIds.has(subjectId)) return summary
      return replaceLeadingSlot(summary, ' left the group', labels.get(subjectId) ?? 'Deleted user') ?? `${labels.get(subjectId) ?? 'Deleted user'} left the group`
    }
    case 'member.added': {
      const memberDeleted = !!subjectId && deletedIds.has(subjectId)
      if (!actorDeleted && !memberDeleted) return summary
      const split = summary.indexOf(' added ')
      if (split <= 0) return `${actorDeleted ? actorLabel : 'Someone'} added ${memberDeleted ? (labels.get(subjectId!) ?? 'Deleted user') : 'a member'}`
      const actorSlot = actorDeleted ? actorLabel! : summary.slice(0, split)
      const memberSlot = memberDeleted ? (labels.get(subjectId!) ?? 'Deleted user') : summary.slice(split + ' added '.length)
      return `${actorSlot} added ${memberSlot}`
    }
    case 'expense.created':
    case 'expense.updated':
    case 'expense.deleted':
    case 'expense.restored': {
      const verb = row.kind === 'expense.created' ? 'added' : row.kind === 'expense.updated' ? 'edited' : row.kind === 'expense.deleted' ? 'deleted' : 'restored'
      if (!actorDeleted) return summary
      const exact = replaceLeadingSlot(summary, ` ${verb} ${title}`, actorLabel!)
      if (exact) return exact
      const at = summary.indexOf(` ${verb} `)
      return at > 0 ? actorLabel + summary.slice(at) : `${actorLabel} ${verb} an expense`
    }
    case 'expense.moved': {
      const direction = payload.direction === 'in' || summary.endsWith(' in') ? 'in' : 'out'
      return actorTail(` moved ${title} ${direction}`, `${actorLabel} moved ${title} ${direction}`)
    }
    case 'expense.photo_added': return actorTail(` added a receipt to ${title}`, `${actorLabel} added a receipt to ${title}`)
    case 'expense.photo_replaced': return actorTail(` replaced the receipt on ${title}`, `${actorLabel} replaced the receipt on ${title}`)
    case 'expense.photo_removed': return actorTail(` removed the receipt from ${title}`, `${actorLabel} removed the receipt from ${title}`)
    case 'settlement.created': {
      if (summary.endsWith(' settled across groups')) return actorTail(' settled across groups', `${actorLabel} settled across groups`)
      const fromDeleted = !!fromId && deletedIds.has(fromId)
      const toDeleted = !!toId && deletedIds.has(toId)
      if (!fromDeleted && !toDeleted) return summary
      const minor = typeof payload.minor === 'number' ? payload.minor : typeof payload.minor === 'string' && payload.minor !== '' ? Number(payload.minor) : null
      const money = minor == null ? null : formatMoney(minor, currency)
      if (money && summary.endsWith(` ${money}`)) {
        const head = summary.slice(0, summary.length - money.length - 1)
        const at = head.indexOf(' paid ')
        if (at > 0 && head.indexOf(' paid ', at + 1) === -1) {
          const fromSlot = fromDeleted ? (labels.get(fromId!) ?? 'Deleted user') : head.slice(0, at)
          const toSlot = toDeleted ? (labels.get(toId!) ?? 'Deleted user') : head.slice(at + ' paid '.length)
          return `${fromSlot} paid ${toSlot} ${money}`
        }
      }
      return 'A settlement was recorded'
    }
    case 'settlement.deleted': return actorTail(' deleted a settlement', `${actorLabel} deleted a settlement`)
    case 'settlement.restored': return actorTail(' restored a settlement', `${actorLabel} restored a settlement`)
    case 'settlement.moved': {
      const direction = payload.direction === 'in' || summary.endsWith(' in') ? 'in' : 'out'
      return actorTail(` moved a settlement ${direction}`, `${actorLabel} moved a settlement ${direction}`)
    }
    default: return summary
  }
}

function rewriteNotificationSlots(
  row: { kind: string; title: string; body: string; actor_participant_id?: string | null; payload?: unknown },
  labels: Map<string, string>,
  deletedIds: Set<string>,
  currency: string,
): { title: string; body: string } {
  const title = String(row.title)
  const body = String(row.body)
  // Older notifications have no actor id. Rewriting those would require matching name text, so they stay as stored.
  const actorId = row.actor_participant_id ?? null
  if (!actorId) return { title, body }
  const payload = payloadOf(row.payload)
  const actorDeleted = deletedIds.has(actorId)
  const actorLabel = labels.get(actorId) ?? 'Deleted user'
  const kind = String(row.kind)

  if (kind === 'invite' || kind === 'comment' || kind === 'nudge') {
    if (!actorDeleted) return { title, body }
    if (kind === 'invite') return { title, body: replaceLeadingSlot(body, ' invited you', actorLabel) ?? `${actorLabel} invited you` }
    if (kind === 'nudge') {
      const at = body.indexOf(' nudged you about ')
      return { title, body: at > 0 ? actorLabel + body.slice(at) : `${actorLabel} sent a nudge` }
    }
    const at = body.indexOf(': ')
    return { title, body: at > 0 ? `${actorLabel}${body.slice(at)}` : `${actorLabel} commented` }
  }

  // Group notifications: title is an expense title unless the expense had no description, in which case the title is a person slot.
  let nextTitle = title
  let nextBody = body
  if (actorDeleted && / (added|edited|deleted) an expense$/.test(title)) {
    const verb = title.endsWith(' added an expense') ? 'added' : title.endsWith(' edited an expense') ? 'edited' : 'deleted'
    nextTitle = replaceLeadingSlot(title, ` ${verb} an expense`, actorLabel) ?? `${actorLabel} ${verb} an expense`
  }
  if (title === 'Settlement') {
    nextBody = rewriteActivitySlots({ kind: 'settlement.created', summary: body, payload, actor_participant_id: actorId }, labels, deletedIds, currency)
  } else if (actorDeleted) {
    if (body.includes(' added an expense for ')) {
      const at = body.indexOf(' added an expense for ')
      nextBody = at > 0 ? actorLabel + body.slice(at) : `${actorLabel} added an expense`
    } else if (body.endsWith(' edited an expense')) nextBody = replaceLeadingSlot(body, ' edited an expense', actorLabel) ?? `${actorLabel} edited an expense`
    else if (body.endsWith(' deleted an expense')) nextBody = replaceLeadingSlot(body, ' deleted an expense', actorLabel) ?? `${actorLabel} deleted an expense`
    else if (body.endsWith(' turned simplify on') || body.endsWith(' turned simplify off')) {
      nextBody = replaceLeadingSlot(body, body.endsWith(' on') ? ' turned simplify on' : ' turned simplify off', actorLabel) ?? body
    } else if (body.includes(' changed the group currency to ')) {
      const at = body.indexOf(' changed the group currency to ')
      nextBody = at > 0 ? actorLabel + body.slice(at) : body
    }
  }
  return { title: nextTitle, body: nextBody }
}

function isGroupInvite(invite: { kind: string | null }) {
  return invite.kind === 'group'
}

function csv(value: string) {
  if (/[",\n]/.test(value)) return `"${value.replaceAll('"', '""')}"`
  return value
}
