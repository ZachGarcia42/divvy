import { participantNets, suggestedPayments } from '@divvy/domain'
import {
  base64ToBytes,
  bytesToBase64,
  decryptRecord,
  encryptRecord,
  generateGroupKey,
  openSeal,
  recordAad,
  sealTo,
  signBytes,
  utf8,
  verifyBytes,
  type IdentityKeyPair,
} from '@divvy/crypto'
import type { Expense, GroupDetail, Settlement } from '../types'

const keys = new Map<string, Uint8Array>()
const epochKeysByGroup = new Map<string, Map<number, Uint8Array>>()

export function rememberGroupKey(groupId: string, key: Uint8Array) {
  keys.set(groupId, key)
}

function rememberEpochKeys(groupId: string, epochKeys: Map<number, Uint8Array>) {
  epochKeysByGroup.set(groupId, epochKeys)
}

export function groupKeyOf(groupId: string) {
  return keys.get(groupId) ?? null
}

export function createEncryptedGroupPayload(identity: IdentityKeyPair, name: string, emoji: string) {
  const groupKey = generateGroupKey()
  const epoch = 1
  const nameCiphertext = bytesToBase64(encryptRecord(groupKey, 'group', { name, emoji }, recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch, version: 1 })))
  return {
    groupKey,
    body: {
      encrypted: {
        nameCiphertext,
        emojiCiphertext: null,
        envelope: bytesToBase64(sealTo(identity.boxPublic, groupKey)),
        epoch,
      },
    },
  }
}

export function openGroupEnvelope(identity: IdentityKeyPair, envelope: string) {
  return openSeal(identity.boxSecret, base64ToBytes(envelope))
}

export async function rotateIfPending(
  detail: { group: { id: string; encryptionEpoch?: number; rotationPending?: boolean }; members: { id: string }[] },
  identity: IdentityKeyPair,
  call: (method: string, path: string, body?: unknown) => Promise<{ status?: number } | unknown>,
  lookup: (userIds: string[]) => Promise<{ userId: string; boxPublic: string }[]>,
  memberUserIds: { participantId: string; userId: string }[],
) {
  if (!detail.group.rotationPending) return false
  const envelopes = (detail.group as { envelopes?: { epoch: number; sealedKey: string }[] }).envelopes ?? []
  const current = envelopes.find((row) => row.epoch === (detail.group.encryptionEpoch ?? 1))
  if (!current) throw new Error('This device cannot rotate the group key')
  const nextKey = generateGroupKey()
  rememberGroupKey(detail.group.id, nextKey)
  const keys = await lookup(memberUserIds.map((row) => row.userId))
  await call('POST', `/api/groups/${detail.group.id}/e2e/rotate`, {
    epoch: (detail.group.encryptionEpoch ?? 1) + 1,
    envelopes: keys.map((row) => ({ userId: row.userId, sealedKey: bytesToBase64(sealTo(base64ToBytes(row.boxPublic), nextKey)) })),
  })
  return true
}

type EncryptedDetail = GroupDetail & {
  records?: { id: string; type: string; epoch: number; version: number; ciphertext: string }[]
  recordStamp?: string
  recordsComplete?: boolean
  balanceSnapshot?: { epoch: number; stamp: string; ciphertext: string; signature: string; signerId: string; signPublic: string } | null
  group: GroupDetail['group'] & { encryptionState?: string; encryptionEpoch?: number; nameCiphertext?: string | null; envelope?: string | null; envelopes?: { epoch: number; sealedKey: string }[] }
  pendingWraps?: string[]
}

function epochKeys(detail: EncryptedDetail, identity: IdentityKeyPair) {
  const keys = new Map<number, Uint8Array>()
  for (const row of detail.group.envelopes ?? []) keys.set(row.epoch, openGroupEnvelope(identity, row.sealedKey))
  const current = detail.group.encryptionEpoch ?? 1
  if (!keys.has(current) && detail.group.envelope) keys.set(current, openGroupEnvelope(identity, detail.group.envelope))
  return keys
}

function keyFor(keys: Map<number, Uint8Array>, epoch: number) {
  const key = keys.get(epoch)
  if (!key) throw new Error('This device is missing a group key for an earlier epoch')
  return key
}

export async function recordStamp(records: { id: string; type: string; epoch: number; version: number }[]) {
  const lines = records.filter((row) => row.type === 'expense' || row.type === 'settlement').map((row) => `${row.type}|${row.id}|${row.epoch}|${row.version}`).sort().join('\n')
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function balanceMessage(groupId: string, stamp: string, ciphertext: string) {
  return utf8(`divvy-balance-v1|${groupId}|${stamp}|${ciphertext}`)
}

export function sealBalanceSnapshot(identity: IdentityKeyPair, groupId: string, epoch: number, stamp: string, detail: GroupDetail) {
  const groupKey = groupKeyOf(groupId)
  if (!groupKey) throw new Error('Unlock this group first')
  const spendMinor = detail.expenses.filter((expense) => expense.kind !== 'reimbursement').reduce((sum, expense) => sum + expense.settlementMinor, 0)
  const ciphertext = bytesToBase64(encryptRecord(groupKey, 'balance', { stamp, nets: detail.nets, payments: detail.payments, spendMinor }, recordAad({ groupId, recordId: 'balance', type: 'balance', epoch, version: 1 })))
  return {
    epoch,
    stamp,
    ciphertext,
    signature: bytesToBase64(signBytes(identity.signSecret, balanceMessage(groupId, stamp, ciphertext))),
  }
}

export function openBalanceSnapshot(groupId: string, snapshot: NonNullable<EncryptedDetail['balanceSnapshot']>) {
  const groupKey = groupKeyOf(groupId)
  if (!groupKey) return null
  if (!verifyBytes(base64ToBytes(snapshot.signPublic), balanceMessage(groupId, snapshot.stamp, snapshot.ciphertext), base64ToBytes(snapshot.signature))) return null
  try {
    return decryptRecord<{ stamp: string; nets: GroupDetail['nets']; payments: GroupDetail['payments']; spendMinor: number }>(groupKey, 'balance', base64ToBytes(snapshot.ciphertext), recordAad({ groupId, recordId: 'balance', type: 'balance', epoch: snapshot.epoch, version: 1 }))
  } catch {
    return null
  }
}

export function decryptGroupDetail(detail: EncryptedDetail, identity: IdentityKeyPair): GroupDetail {
  if (detail.group.encryptionState !== 'encrypted') return detail
  if (!detail.group.envelope && !(detail.group.envelopes ?? []).length) throw new Error('Waiting for a member to share this group’s key')
  const keys = epochKeys(detail, identity)
  const epoch = detail.group.encryptionEpoch ?? 1
  const groupKey = keyFor(keys, epoch)
  rememberGroupKey(detail.group.id, groupKey)
  rememberEpochKeys(detail.group.id, keys)
  let name = detail.group.name
  let emoji = detail.group.emoji ?? null
  if (detail.group.nameCiphertext) {
    let opened: { name: string; emoji?: string | null } | null = null
    for (let candidate = epoch; candidate >= 1 && !opened; candidate--) {
      const key = keys.get(candidate)
      if (!key) continue
      try {
        opened = decryptRecord<{ name: string; emoji?: string | null }>(key, 'group', base64ToBytes(detail.group.nameCiphertext), recordAad({ groupId: 'new', recordId: 'group', type: 'group', epoch: candidate, version: 1 }))
      } catch {
        opened = null
      }
    }
    if (!opened) throw new Error('Could not read this group name')
    name = opened.name
    emoji = opened.emoji ?? null
  }
  const expenses: Expense[] = []
  const settlements: Settlement[] = []
  const names = new Map(detail.members.map((member) => [member.id, member.name]))
  for (const record of detail.records ?? []) {
    if (record.type !== 'expense' && record.type !== 'settlement') continue
    const recordKeyBytes = keyFor(keys, record.epoch)
    const aad = recordAad({ groupId: detail.group.id, recordId: record.id, type: record.type, epoch: record.epoch, version: record.version })
    const blob = decodeCiphertext(record.ciphertext)
    if (record.type === 'expense') {
      const plain = decryptRecord<Expense>(recordKeyBytes, 'expense', blob, aad)
      expenses.push({
        ...plain,
        id: record.id,
        version: record.version,
        date: typeof plain.date === 'string' && plain.date ? plain.date : '1970-01-01',
        payers: (plain.payers ?? []).map((payer) => ({ ...payer, name: payer.name || names.get(payer.participantId) || '' })),
      })
    } else {
      const plain = decryptRecord<Settlement>(recordKeyBytes, 'settlement', blob, aad)
      settlements.push({ ...plain, id: record.id })
    }
  }
  const netsMap = participantNets(
    expenses.map((expense) => ({ id: expense.id, kind: (expense.kind as 'expense' | 'reimbursement') ?? 'expense', payers: expense.payers, shares: expense.shares ?? [] })),
    settlements.map((settlement) => ({ id: settlement.id, fromId: settlement.fromId, toId: settlement.toId, minor: settlement.minor })),
  )
  const payments = suggestedPayments(
    expenses.map((expense) => ({ id: expense.id, kind: (expense.kind as 'expense' | 'reimbursement') ?? 'expense', payers: expense.payers, shares: expense.shares ?? [] })),
    settlements.map((settlement) => ({ id: settlement.id, fromId: settlement.fromId, toId: settlement.toId, minor: settlement.minor })),
    detail.group.simplify !== false,
  )
  return {
    ...detail,
    group: { ...detail.group, name, emoji },
    expenses,
    settlements,
    nets: detail.members.map((member) => ({ participantId: member.id, netMinor: netsMap.get(member.id) ?? 0 })),
    payments: detail.recordsComplete === false ? [] : payments,
    comments: [],
    settleReady: detail.recordsComplete !== false,
    ledgerCursor: detail.recordStamp,
  } as GroupDetail
}

function decodeCiphertext(value: string) {
  if (typeof atob === 'function') {
    const binary = atob(value)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  }
  return base64ToBytes(value)
}

/** Comments stay sealed until the expense that holds them is opened. */
export function decryptComments(detail: GroupDetail & { records?: { id: string; type: string; epoch: number; version: number; ciphertext: string }[] }, expenseId: string) {
  const held = epochKeysByGroup.get(detail.group.id)
  if (!held) return []
  const comments: { id: string; body: string; targetId?: string }[] = []
  for (const record of detail.records ?? []) {
    if (record.type !== 'comment') continue
    const plain = decryptRecord<{ body: string; targetId?: string }>(keyFor(held, record.epoch), 'comment', decodeCiphertext(record.ciphertext), recordAad({ groupId: detail.group.id, recordId: record.id, type: 'comment', epoch: record.epoch, version: record.version }))
    if (!plain.targetId || plain.targetId === expenseId) comments.push({ id: record.id, body: plain.body, targetId: plain.targetId })
  }
  return comments
}

export function encryptExpensePayload(groupId: string, epoch: number, recordId: string, expense: unknown, version = 1) {
  const groupKey = groupKeyOf(groupId)
  if (!groupKey) throw new Error('Unlock this group first')
  return {
    id: recordId,
    epoch,
    version,
    ciphertext: bytesToBase64(encryptRecord(groupKey, 'expense', expense, recordAad({ groupId, recordId, type: 'expense', epoch, version }))),
  }
}

export function encryptSettlementPayload(groupId: string, epoch: number, recordId: string, settlement: unknown) {
  const groupKey = groupKeyOf(groupId)
  if (!groupKey) throw new Error('Unlock this group first')
  return {
    id: recordId,
    epoch,
    ciphertext: bytesToBase64(encryptRecord(groupKey, 'settlement', settlement, recordAad({ groupId, recordId, type: 'settlement', epoch, version: 1 }))),
  }
}

export function encryptCommentPayload(groupId: string, epoch: number, recordId: string, body: string, targetId?: string) {
  const groupKey = groupKeyOf(groupId)
  if (!groupKey) throw new Error('Unlock this group first')
  return {
    id: recordId,
    epoch,
    ciphertext: bytesToBase64(encryptRecord(groupKey, 'comment', { body, targetId }, recordAad({ groupId, recordId, type: 'comment', epoch, version: 1 }))),
  }
}

export function encryptPhotoBytes(groupId: string, epoch: number, expenseId: string, bytes: Uint8Array) {
  const groupKey = epochKeysByGroup.get(groupId)?.get(epoch) ?? groupKeyOf(groupId)
  if (!groupKey) throw new Error('Unlock this group first')
  return encryptRecord(groupKey, 'photo', { bytes: bytesToBase64(bytes) }, recordAad({ groupId, recordId: expenseId, type: 'photo', epoch, version: 1 }))
}

export function decryptPhotoBytes(groupId: string, epoch: number, expenseId: string, blob: Uint8Array) {
  const candidates = epochKeysByGroup.get(groupId) ?? new Map<number, Uint8Array>()
  const current = groupKeyOf(groupId)
  if (current && !candidates.has(epoch)) candidates.set(epoch, current)
  for (let candidate = epoch; candidate >= 1; candidate--) {
    const groupKey = candidates.get(candidate)
    if (!groupKey) continue
    try {
      const opened = decryptRecord<{ bytes: string }>(groupKey, 'photo', blob, recordAad({ groupId, recordId: expenseId, type: 'photo', epoch: candidate, version: 1 }))
      return base64ToBytes(opened.bytes)
    } catch {
      // The receipt may have been sealed under an earlier epoch.
    }
  }
  throw new Error('Could not read this receipt')
}

export async function sharePendingWraps(
  detail: { group: { id: string; encryptionEpoch?: number; envelope?: string | null; envelopes?: { epoch: number; sealedKey: string }[] }; pendingWraps?: string[] },
  identity: IdentityKeyPair,
  call: (method: string, path: string, body?: unknown) => Promise<unknown>,
  lookup: (userIds: string[]) => Promise<{ userId: string; boxPublic: string }[]>,
) {
  const pending = detail.pendingWraps ?? []
  if (pending.length === 0) return false
  const keys = await lookup(pending)
  if (keys.length === 0) return false
  const envelopes = detail.group.envelopes ?? []
  const opened = envelopes.map((row) => ({ epoch: row.epoch, key: openGroupEnvelope(identity, row.sealedKey) }))
  if (opened.length === 0 && detail.group.envelope) {
    opened.push({ epoch: detail.group.encryptionEpoch ?? 1, key: openGroupEnvelope(identity, detail.group.envelope) })
  }
  if (opened.length === 0) return false
  await call('POST', `/api/groups/${detail.group.id}/e2e/envelopes`, {
    epoch: detail.group.encryptionEpoch ?? 1,
    envelopes: keys.flatMap((person) => opened.map((row) => ({ userId: person.userId, epoch: row.epoch, sealedKey: bytesToBase64(sealTo(base64ToBytes(person.boxPublic), row.key)) }))),
  })
  return true
}

export function newRecordId() {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
