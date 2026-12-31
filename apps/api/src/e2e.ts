import { randomInt } from 'node:crypto'
import { LedgerError } from '@divvy/domain'
import { verifyPublicIdentity, type PublicIdentity } from '@divvy/crypto'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import type { Sql } from './db.ts'

type Actor = { userId: string; email: string; participantId: string; displayName: string }

const WRAP_MAX = 16_384
const RECOVERY_WINDOW_MS = 15 * 60 * 1000
const RECOVERY_MAX = 5

export function recoveryAttemptLimit(env: Record<string, string | undefined> = process.env) {
  if (env.NODE_ENV === 'production') return RECOVERY_MAX
  const raised = Number(env.E2E_RECOVERY_RATE_LIMIT)
  return Number.isInteger(raised) && raised > RECOVERY_MAX ? raised : RECOVERY_MAX
}

export type E2eDeps = {
  sql: Sql
  now: () => Date
  rpId: string
  origins: string[]
  recoveryLimit?: number
}

export class E2eKeys {
  private challenges = new Map<string, { challenge: string; kind: 'register' | 'unlock'; expires: number }>()
  private recoveryHits = new Map<string, number[]>()

  constructor(private deps: E2eDeps) {}

  rp() {
    return { rpId: this.deps.rpId, origins: this.deps.origins }
  }

  async status(actor: Actor) {
    const identity = await this.identity(actor.userId)
    const wraps = await this.deps.sql.query<{ kind: string; credential_id: string | null }>(
      `select kind, credential_id from e2e_key_wraps where user_id = $1`,
      [actor.userId],
    )
    const passkeys = await this.deps.sql.query<{ credential_id: string; created_at: string }>(
      `select credential_id, created_at from e2e_passkeys where user_id = $1 order by created_at`,
      [actor.userId],
    )
    return {
      hasIdentity: Boolean(identity),
      hasRecovery: wraps.some((row) => row.kind === 'recovery'),
      hasPassphrase: wraps.some((row) => row.kind === 'passphrase'),
      passkeys: passkeys.map((row) => ({ credentialId: row.credential_id })),
      wraps: wraps.map((row) => ({ kind: row.kind, credentialId: row.credential_id })),
      publicKey: identity
        ? { boxPublic: identity.box_public, signPublic: identity.sign_public, signature: identity.signature }
        : null,
    }
  }

  async registrationOptions(actor: Actor) {
    const existing = await this.deps.sql.query<{ credential_id: string }>(
      `select credential_id from e2e_passkeys where user_id = $1`,
      [actor.userId],
    )
    const options = await generateRegistrationOptions({
      rpName: 'Divvy',
      rpID: this.deps.rpId,
      userName: actor.email,
      userDisplayName: actor.displayName,
      userID: new TextEncoder().encode(actor.userId),
      attestationType: 'none',
      excludeCredentials: existing.map((row) => ({ id: row.credential_id })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      extensions: { prf: {} },
    })
    this.remember(actor.userId, options.challenge, 'register')
    return options
  }

  async finishRegistration(actor: Actor, body: { response: RegistrationResponseJSON; wrappedBlob: string; recovery?: { salt: string; wrappedBlob: string }; publicKey: PublicIdentity }) {
    const pending = this.take(actor.userId, 'register')
    const verified = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: pending,
      expectedOrigin: this.deps.origins,
      expectedRPID: this.deps.rpId,
      requireUserVerification: true,
    })
    if (!verified.verified || !verified.registrationInfo) throw new LedgerError('BAD_PASSKEY', 'That passkey could not be verified')
    this.assertPublicKey(body.publicKey)
    this.assertWrap(body.wrappedBlob)
    const existingRecovery = await this.deps.sql.query(`select 1 as ok from e2e_key_wraps where user_id = $1 and kind = 'recovery'`, [actor.userId])
    if (!body.recovery && existingRecovery.length === 0) {
      throw new LedgerError('RECOVERY_REQUIRED', 'Save a recovery code before finishing encryption setup')
    }
    if (body.recovery) {
      this.assertWrap(body.recovery.wrappedBlob)
      if (!body.recovery.salt) throw new LedgerError('BAD_WRAP', 'Recovery wrap needs a salt')
    }
    const credential = verified.registrationInfo.credential
    const now = this.deps.now().toISOString()
    await this.deps.sql.tx(async (sql) => {
      await sql.query(
        `insert into e2e_passkeys (credential_id, user_id, public_key, sign_count, transports, aaguid, created_at, last_used_at)
         values ($1,$2,$3,$4,$5,$6,$7,$7)
         on conflict (credential_id) do update set public_key = excluded.public_key, sign_count = excluded.sign_count, last_used_at = excluded.last_used_at`,
        [
          credential.id,
          actor.userId,
          Buffer.from(credential.publicKey).toString('base64'),
          credential.counter,
          JSON.stringify(credential.transports ?? []),
          verified.registrationInfo!.aaguid,
          now,
        ],
      )
      await this.upsertIdentity(sql, actor.userId, body.publicKey, now)
      await sql.query(`delete from e2e_key_wraps where user_id = $1 and kind = 'passkey' and credential_id = $2`, [actor.userId, credential.id])
      await sql.query(
        `insert into e2e_key_wraps (id, user_id, kind, credential_id, wrapped_blob, salt, created_at)
         values ($1,$2,'passkey',$3,$4,null,$5)`,
        [crypto.randomUUID(), actor.userId, credential.id, body.wrappedBlob, now],
      )
      if (body.recovery) {
        this.assertWrap(body.recovery.wrappedBlob)
        if (!body.recovery.salt) throw new LedgerError('BAD_WRAP', 'Recovery wrap needs a salt')
        await sql.query(`delete from e2e_key_wraps where user_id = $1 and kind = 'recovery'`, [actor.userId])
        await sql.query(
          `insert into e2e_key_wraps (id, user_id, kind, credential_id, wrapped_blob, salt, created_at)
           values ($1,$2,'recovery',null,$3,$4,$5)`,
          [crypto.randomUUID(), actor.userId, body.recovery.wrappedBlob, body.recovery.salt, now],
        )
      }
    })
    const recovery = await this.deps.sql.query(`select 1 as ok from e2e_key_wraps where user_id = $1 and kind = 'recovery'`, [actor.userId])
    if (recovery.length === 0) throw new LedgerError('RECOVERY_REQUIRED', 'Save a recovery code before finishing encryption setup')
    return this.status(actor)
  }

  async unlockOptions(actor: Actor) {
    const passkeys = await this.deps.sql.query<{ credential_id: string }>(
      `select credential_id from e2e_passkeys where user_id = $1`,
      [actor.userId],
    )
    const options = await generateAuthenticationOptions({
      rpID: this.deps.rpId,
      userVerification: 'required',
      allowCredentials: passkeys.map((row) => ({ id: row.credential_id })),
      extensions: { prf: {} },
    })
    this.remember(actor.userId, options.challenge, 'unlock')
    return options
  }

  async finishUnlock(actor: Actor, response: AuthenticationResponseJSON) {
    const pending = this.take(actor.userId, 'unlock')
    const row = await this.passkey(actor.userId, response.id)
    const verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge: pending,
      expectedOrigin: this.deps.origins,
      expectedRPID: this.deps.rpId,
      requireUserVerification: true,
      credential: {
        id: row.credential_id,
        publicKey: Uint8Array.from(Buffer.from(row.public_key, 'base64')),
        counter: Number(row.sign_count),
      },
    })
    if (!verified.verified) throw new LedgerError('BAD_PASSKEY', 'That passkey could not be verified')
    await this.deps.sql.query(
      `update e2e_passkeys set sign_count = $1, last_used_at = $2 where credential_id = $3`,
      [verified.authenticationInfo.newCounter, this.deps.now().toISOString(), row.credential_id],
    )
    const wrap = await this.deps.sql.query<{ wrapped_blob: string }>(
      `select wrapped_blob from e2e_key_wraps where user_id = $1 and kind = 'passkey' and credential_id = $2`,
      [actor.userId, row.credential_id],
    )
    if (!wrap[0]) throw new LedgerError('NOT_FOUND', 'No wrapped key for that passkey')
    return { credentialId: row.credential_id, wrappedBlob: wrap[0].wrapped_blob }
  }

  async removePasskey(actor: Actor, credentialId: string) {
    const passkeys = await this.deps.sql.query<{ credential_id: string }>(`select credential_id from e2e_passkeys where user_id = $1`, [actor.userId])
    if (!passkeys.some((row) => row.credential_id === credentialId)) throw new LedgerError('NOT_FOUND', 'That passkey is not on this account')
    const wraps = await this.deps.sql.query<{ kind: string }>(`select kind from e2e_key_wraps where user_id = $1`, [actor.userId])
    const remainingPasskeys = passkeys.length - 1
    const otherMethods = wraps.filter((row) => row.kind === 'recovery' || row.kind === 'passphrase').length
    if (remainingPasskeys + otherMethods < 1) throw new LedgerError('LAST_UNLOCK', 'Keep at least one way to unlock encryption')
    await this.deps.sql.query(`delete from e2e_key_wraps where user_id = $1 and kind = 'passkey' and credential_id = $2`, [actor.userId, credentialId])
    await this.deps.sql.query(`delete from e2e_passkeys where user_id = $1 and credential_id = $2`, [actor.userId, credentialId])
    return this.status(actor)
  }

  async recoveryBlob(actor: Actor) {
    this.hitRecovery(actor.userId)
    const row = await this.deps.sql.query<{ wrapped_blob: string; salt: string }>(
      `select wrapped_blob, salt from e2e_key_wraps where user_id = $1 and kind = 'recovery'`,
      [actor.userId],
    )
    if (!row[0]) throw new LedgerError('NOT_FOUND', 'No recovery wrap is stored')
    return { wrappedBlob: row[0].wrapped_blob, salt: row[0].salt }
  }

  async saveRecovery(actor: Actor, salt: string, wrappedBlob: string) {
    this.assertWrap(wrappedBlob)
    if (!salt) throw new LedgerError('BAD_WRAP', 'Recovery wrap needs a salt')
    const identity = await this.identity(actor.userId)
    if (!identity) throw new LedgerError('NO_IDENTITY', 'Set up encryption keys first')
    const now = this.deps.now().toISOString()
    await this.deps.sql.query(`delete from e2e_key_wraps where user_id = $1 and kind = 'recovery'`, [actor.userId])
    await this.deps.sql.query(
      `insert into e2e_key_wraps (id, user_id, kind, credential_id, wrapped_blob, salt, created_at) values ($1,$2,'recovery',null,$3,$4,$5)`,
      [crypto.randomUUID(), actor.userId, wrappedBlob, salt, now],
    )
    return { ok: true }
  }

  async passphraseBlob(actor: Actor) {
    this.hitRecovery(actor.userId)
    const row = await this.deps.sql.query<{ wrapped_blob: string; salt: string }>(
      `select wrapped_blob, salt from e2e_key_wraps where user_id = $1 and kind = 'passphrase'`,
      [actor.userId],
    )
    if (!row[0]) throw new LedgerError('NOT_FOUND', 'No passphrase wrap is stored')
    return { wrappedBlob: row[0].wrapped_blob, salt: row[0].salt }
  }

  async savePassphrase(actor: Actor, salt: string, wrappedBlob: string) {
    this.assertWrap(wrappedBlob)
    if (!salt) throw new LedgerError('BAD_WRAP', 'Passphrase wrap needs a salt')
    const identity = await this.identity(actor.userId)
    if (!identity) throw new LedgerError('NO_IDENTITY', 'Set up encryption keys first')
    const now = this.deps.now().toISOString()
    await this.deps.sql.query(`delete from e2e_key_wraps where user_id = $1 and kind = 'passphrase'`, [actor.userId])
    await this.deps.sql.query(
      `insert into e2e_key_wraps (id, user_id, kind, credential_id, wrapped_blob, salt, created_at) values ($1,$2,'passphrase',null,$3,$4,$5)`,
      [crypto.randomUUID(), actor.userId, wrappedBlob, salt, now],
    )
    return { ok: true }
  }

  async publishIdentity(actor: Actor, publicKey: PublicIdentity) {
    this.assertPublicKey(publicKey)
    await this.upsertIdentity(this.deps.sql, actor.userId, publicKey, this.deps.now().toISOString())
    return this.status(actor)
  }

  async directory(actor: Actor, userIds: string[]) {
    const ids = [...new Set(userIds)].slice(0, 50)
    if (ids.length === 0) return { keys: [] }
    const rows: { user_id: string; box_public: string; sign_public: string; signature: string }[] = []
    for (const id of ids) {
      const found = await this.deps.sql.query<{ user_id: string; box_public: string; sign_public: string; signature: string }>(
        `select user_id, box_public, sign_public, signature from e2e_identity_keys where user_id = $1`,
        [id],
      )
      if (found[0]) rows.push(found[0])
    }
    // Continuity: members may look up keys of people they share a group with. The route checks membership separately.
    void actor
    return {
      keys: rows.map((row) => ({
        userId: row.user_id,
        boxPublic: row.box_public,
        signPublic: row.sign_public,
        signature: row.signature,
      })),
    }
  }

  async startLink(actor: Actor, ephemeralPublic: string) {
    if (!ephemeralPublic) throw new LedgerError('BAD_WRAP', 'Linking needs a device public key')
    const id = crypto.randomUUID()
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const expires = new Date(this.deps.now().getTime() + 5 * 60 * 1000).toISOString()
    await this.deps.sql.query(
      `insert into e2e_device_links (id, user_id, code, ephemeral_public, sealed_blob, expires_at) values ($1,$2,$3,$4,null,$5)`,
      [id, actor.userId, code, ephemeralPublic, expires],
    )
    return { id, code, expiresAt: expires }
  }

  async linkStatus(actor: Actor, id: string) {
    const row = await this.linkRow(actor.userId, id)
    return { id: row.id, code: row.code, sealedBlob: row.sealed_blob, expiresAt: row.expires_at }
  }

  async completeLink(actor: Actor, id: string, sealedBlob: string) {
    this.assertWrap(sealedBlob)
    const row = await this.linkRow(actor.userId, id)
    await this.deps.sql.query(`update e2e_device_links set sealed_blob = $1 where id = $2`, [sealedBlob, row.id])
    return { ok: true }
  }

  async deleteUserKeys(userId: string) {
    await this.deps.sql.query(`delete from e2e_device_links where user_id = $1`, [userId])
    await this.deps.sql.query(`delete from e2e_key_wraps where user_id = $1`, [userId])
    await this.deps.sql.query(`delete from e2e_passkeys where user_id = $1`, [userId])
    await this.deps.sql.query(`delete from e2e_identity_keys where user_id = $1`, [userId])
  }

  private hitRecovery(userId: string) {
    const now = this.deps.now().getTime()
    const recent = (this.recoveryHits.get(userId) ?? []).filter((at) => now - at < RECOVERY_WINDOW_MS)
    if (recent.length >= (this.deps.recoveryLimit ?? RECOVERY_MAX)) {
      throw Object.assign(new LedgerError('RATE_LIMITED', 'Too many recovery attempts. Wait a few minutes and try again.'), {
        retryAfter: Math.ceil((recent[0]! + RECOVERY_WINDOW_MS - now) / 1000),
      })
    }
    recent.push(now)
    this.recoveryHits.set(userId, recent)
  }

  private remember(userId: string, challenge: string, kind: 'register' | 'unlock') {
    this.challenges.set(userId, { challenge, kind, expires: this.deps.now().getTime() + 5 * 60 * 1000 })
  }

  private take(userId: string, kind: 'register' | 'unlock') {
    const pending = this.challenges.get(userId)
    this.challenges.delete(userId)
    if (!pending || pending.kind !== kind || pending.expires < this.deps.now().getTime()) {
      throw new LedgerError('BAD_PASSKEY', 'That passkey challenge expired. Try again.')
    }
    return pending.challenge
  }

  private assertWrap(blob: string) {
    if (typeof blob !== 'string' || blob.length < 16 || blob.length > WRAP_MAX) {
      throw new LedgerError('BAD_WRAP', 'Wrapped key blob is missing or too large')
    }
  }

  private assertPublicKey(record: PublicIdentity) {
    if (!record || !verifyPublicIdentity(record)) throw new LedgerError('BAD_KEY', 'Public key record is not self-signed')
  }

  private async identity(userId: string) {
    const rows = await this.deps.sql.query<{ box_public: string; sign_public: string; signature: string }>(
      `select box_public, sign_public, signature from e2e_identity_keys where user_id = $1`,
      [userId],
    )
    return rows[0] ?? null
  }

  private async passkey(userId: string, credentialId: string) {
    const rows = await this.deps.sql.query<{ credential_id: string; public_key: string; sign_count: number }>(
      `select credential_id, public_key, sign_count from e2e_passkeys where user_id = $1 and credential_id = $2`,
      [userId, credentialId],
    )
    if (!rows[0]) throw new LedgerError('NOT_FOUND', 'Passkey not found')
    return rows[0]
  }

  private async linkRow(userId: string, id: string) {
    const rows = await this.deps.sql.query<{ id: string; code: string; sealed_blob: string | null; expires_at: string }>(
      `select id, code, sealed_blob, expires_at from e2e_device_links where id = $1 and user_id = $2`,
      [id, userId],
    )
    if (!rows[0] || new Date(rows[0].expires_at).getTime() < this.deps.now().getTime()) {
      throw new LedgerError('NOT_FOUND', 'That device link expired')
    }
    return rows[0]
  }

  private async upsertIdentity(sql: Sql, userId: string, publicKey: PublicIdentity, now: string) {
    await sql.query(
      `insert into e2e_identity_keys (user_id, box_public, sign_public, signature, created_at)
       values ($1,$2,$3,$4,$5)
       on conflict (user_id) do update set box_public = excluded.box_public, sign_public = excluded.sign_public, signature = excluded.signature`,
      [userId, publicKey.boxPublic, publicKey.signPublic, publicKey.signature, now],
    )
  }
}
