import { createHash } from 'node:crypto'
import { LedgerError } from '@divvy/domain'
import { E2E_MIN_CLIENT } from '@divvy/crypto'
import type { Sql } from './db.ts'
import { compareClientVersion } from './e2e-flag.ts'

export const ENCRYPTED_GROUP_NAME = 'Encrypted group'
export const ENCRYPTED_ACTIVITY = 'Encrypted activity'
export const ENCRYPTED_NOTICE_TITLE = 'Group update'
export const ENCRYPTED_NOTICE_BODY = 'Open Divvy to see what changed.'

export type EncryptedCreate = {
  nameCiphertext: string
  emojiCiphertext?: string | null
  envelope: string
  epoch?: number
}

export function assertClientCanOpenEncrypted(clientVersion: string | undefined) {
  if (compareClientVersion(clientVersion, E2E_MIN_CLIENT) < 0) {
    throw new LedgerError('UPDATE_REQUIRED', 'This group is encrypted. Update Divvy to open it.')
  }
}

export function assertCiphertext(value: unknown, label = 'ciphertext') {
  if (typeof value !== 'string' || value.length < 16 || value.length > 200_000) {
    throw new LedgerError('BAD_CIPHERTEXT', `Encrypted ${label} is missing or too large`)
  }
  return value
}

export async function groupEncryption(sql: Sql, groupId: string) {
  const rows = await sql.query<{ encryption_state: string; encryption_epoch: number; name_ciphertext: string | null; emoji_ciphertext: string | null }>(
    `select encryption_state, encryption_epoch, name_ciphertext, emoji_ciphertext from groups where id = $1`,
    [groupId],
  )
  return rows[0] ?? null
}

export async function markGroupEncrypted(sql: Sql, groupId: string, input: EncryptedCreate, userId: string, now: string) {
  const epoch = input.epoch ?? 1
  await sql.query(
    `update groups set encryption_state = 'encrypted', encryption_epoch = $1, name = $2, emoji = null, name_ciphertext = $3, emoji_ciphertext = $4 where id = $5`,
    [epoch, ENCRYPTED_GROUP_NAME, assertCiphertext(input.nameCiphertext, 'group name'), input.emojiCiphertext ?? null, groupId],
  )
  await sql.query(
    `insert into e2e_group_envelopes (group_id, epoch, user_id, sealed_key, created_at) values ($1,$2,$3,$4,$5)`,
    [groupId, epoch, userId, assertCiphertext(input.envelope, 'group key'), now],
  )
}

export async function putRecord(sql: Sql, groupId: string, recordId: string, recordType: string, epoch: number, version: number, ciphertext: string, now: string) {
  await sql.query(
    `insert into e2e_records (group_id, record_id, record_type, epoch, version, ciphertext, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (group_id, record_id, record_type) do update set epoch = excluded.epoch, version = excluded.version, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
    [groupId, recordId, recordType, epoch, version, assertCiphertext(ciphertext), now],
  )
}

export async function listRecords(sql: Sql, groupId: string) {
  return sql.query<{ record_id: string; record_type: string; epoch: number; version: number; ciphertext: string; updated_at: string }>(
    `select record_id, record_type, epoch, version, ciphertext, updated_at from e2e_records where group_id = $1`,
    [groupId],
  )
}

export function recordStamp(records: { record_id: string; record_type: string; epoch: number; version: number }[]) {
  const lines = records
    .filter((row) => row.record_type === 'expense' || row.record_type === 'settlement')
    .map((row) => `${row.record_type}|${row.record_id}|${Number(row.epoch)}|${Number(row.version)}`)
    .sort()
    .join('\n')
  return createHash('sha256').update(lines).digest('hex')
}

export async function envelopeFor(sql: Sql, groupId: string, userId: string, epoch: number) {
  const rows = await sql.query<{ sealed_key: string }>(
    `select sealed_key from e2e_group_envelopes where group_id = $1 and user_id = $2 and epoch = $3`,
    [groupId, userId, epoch],
  )
  return rows[0]?.sealed_key ?? null
}

export function assertCurrentEpoch(groupEpoch: number, writeEpoch: unknown) {
  const epoch = Number(writeEpoch)
  if (!Number.isInteger(epoch) || epoch !== groupEpoch) {
    throw new LedgerError('STALE_EPOCH', 'This group key changed. Reload and try again.')
  }
}

export function looksLikePlaintextLeak(haystack: string, needles: string[]) {
  return needles.filter((needle) => needle && haystack.includes(needle))
}
