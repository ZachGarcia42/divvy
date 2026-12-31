import { describe, expect, it } from 'vitest'
import { bytesToBase64, generateIdentity } from '@divvy/crypto'
import { createEncryptedGroupPayload, decryptComments, decryptGroupDetail, decryptPhotoBytes, encryptCommentPayload, encryptExpensePayload, encryptPhotoBytes, encryptSettlementPayload, newRecordId, openBalanceSnapshot, rememberGroupKey, sealBalanceSnapshot } from './groups.ts'

describe('encrypted group client math', () => {
  it('creates a sealed group and decrypts an expense into client-side balances', () => {
    const identity = generateIdentity()
    const created = createEncryptedGroupPayload(identity, 'Cabin', '🏠')
    const groupId = '11111111-1111-4111-8111-111111111111'
    rememberGroupKey(groupId, created.groupKey)
    const expenseId = newRecordId()
    const expense = {
      date: '2026-10-27',
      description: 'Firewood',
      settlementMinor: 1000,
      payers: [{ participantId: 'a', name: 'Alex', minor: 1000 }],
      shares: [{ participantId: 'a', minor: 500 }, { participantId: 'b', minor: 500 }],
    }
    const payload = encryptExpensePayload(groupId, 1, expenseId, expense)
    const detail = decryptGroupDetail({
      group: {
        id: groupId,
        name: 'Encrypted group',
        encryptionState: 'encrypted',
        encryptionEpoch: 1,
        nameCiphertext: created.body.encrypted.nameCiphertext,
        envelope: created.body.encrypted.envelope,
        simplify: true,
      },
      members: [{ id: 'a', name: 'Alex', removed: false }, { id: 'b', name: 'Sam', removed: false }],
      yourParticipantId: 'a',
      nets: [],
      payments: [],
      expenses: [],
      settlements: [],
      currency: 'USD',
      records: [{ id: expenseId, type: 'expense', epoch: 1, version: 1, ciphertext: payload.ciphertext }],
    }, identity)
    expect(detail.expenses[0]?.description).toBe('Firewood')
    expect(detail.nets.find((row) => row.participantId === 'a')?.netMinor).toBe(500)
    expect(detail.expenses[0]?.shares).toEqual(expense.shares)
    expect(detail.payments[0]).toMatchObject({ fromId: 'b', toId: 'a', minor: 500 })
  })

  it('does not suggest a settlement from a partial first page', () => {
    const identity = generateIdentity()
    const created = createEncryptedGroupPayload(identity, 'Cabin', '🏠')
    const groupId = '11111111-1111-4111-8111-111111111111'
    rememberGroupKey(groupId, created.groupKey)
    const firstId = newRecordId()
    const laterId = newRecordId()
    const first = encryptExpensePayload(groupId, 1, firstId, {
      date: '2026-10-27',
      description: 'Early',
      settlementMinor: 2217,
      payers: [{ participantId: 'b', name: 'Sam', minor: 2217 }],
      shares: [{ participantId: 'a', minor: 2217 }],
    })
    const later = encryptExpensePayload(groupId, 1, laterId, {
      date: '2026-10-28',
      description: 'Later',
      settlementMinor: 4834,
      payers: [{ participantId: 'a', name: 'Alex', minor: 4834 }],
      shares: [{ participantId: 'b', minor: 4834 }],
    })
    const base = {
      group: { id: groupId, name: 'Encrypted group', encryptionState: 'encrypted', encryptionEpoch: 1, nameCiphertext: created.body.encrypted.nameCiphertext, envelope: created.body.encrypted.envelope, simplify: true },
      members: [{ id: 'a', name: 'Alex', removed: false }, { id: 'b', name: 'Sam', removed: false }],
      yourParticipantId: 'a', nets: [], payments: [], expenses: [], settlements: [], currency: 'USD',
    }
    const partial = decryptGroupDetail({
      ...base,
      recordsComplete: false,
      records: [{ id: firstId, type: 'expense', epoch: 1, version: 1, ciphertext: first.ciphertext }],
    }, identity)
    expect(partial.settleReady).toBe(false)
    expect(partial.payments).toEqual([])
    const full = decryptGroupDetail({
      ...base,
      recordsComplete: true,
      records: [
        { id: firstId, type: 'expense', epoch: 1, version: 1, ciphertext: first.ciphertext },
        { id: laterId, type: 'expense', epoch: 1, version: 1, ciphertext: later.ciphertext },
      ],
    }, identity)
    expect(full.settleReady).toBe(true)
    expect(full.payments[0]).toMatchObject({ fromId: 'b', toId: 'a', minor: 2617 })
  })

  it('opens a default-date expense and fills the payer name from the members', async () => {
    const { groupByDate } = await import('../flows/view.ts')
    const identity = generateIdentity()
    const created = createEncryptedGroupPayload(identity, 'Cabin', '🏠')
    const groupId = '11111111-1111-4111-8111-111111111111'
    rememberGroupKey(groupId, created.groupKey)
    const expenseId = newRecordId()
    const payload = encryptExpensePayload(groupId, 1, expenseId, {
      date: null,
      description: 'Today',
      settlementMinor: 1000,
      payers: [{ participantId: 'a', name: '', minor: 1000 }],
      shares: [{ participantId: 'a', minor: 500 }, { participantId: 'b', minor: 500 }],
    })
    const detail = decryptGroupDetail({
      group: { id: groupId, name: 'Encrypted group', encryptionState: 'encrypted', encryptionEpoch: 1, nameCiphertext: created.body.encrypted.nameCiphertext, envelope: created.body.encrypted.envelope, simplify: true },
      members: [{ id: 'a', name: 'Alex', removed: false }, { id: 'b', name: 'Sam', removed: false }],
      yourParticipantId: 'a', nets: [], payments: [], expenses: [], settlements: [], currency: 'USD',
      records: [{ id: expenseId, type: 'expense', epoch: 1, version: 1, ciphertext: payload.ciphertext }],
    }, identity)
    expect(detail.group.name).toBe('Cabin')
    expect(detail.expenses[0]?.date).toBe('1970-01-01')
    expect(detail.expenses[0]?.payers[0]?.name).toBe('Alex')
    expect(() => groupByDate(detail.expenses, '2026-10-27')).not.toThrow()
  })

  it('decrypts a comment with the client-chosen record id and encrypts a settlement', () => {
    const identity = generateIdentity()
    const created = createEncryptedGroupPayload(identity, 'Cabin', '🏠')
    const groupId = '11111111-1111-4111-8111-111111111111'
    rememberGroupKey(groupId, created.groupKey)
    const commentId = newRecordId()
    const comment = encryptCommentPayload(groupId, 1, commentId, 'Bring the canoe', 'expense-1')
    const settlementId = newRecordId()
    const settlement = encryptSettlementPayload(groupId, 1, settlementId, { fromId: 'b', toId: 'a', minor: 500, fromName: 'Sam', toName: 'Alex' })
    const detail = decryptGroupDetail({
      group: { id: groupId, name: 'Encrypted group', encryptionState: 'encrypted', encryptionEpoch: 1, nameCiphertext: created.body.encrypted.nameCiphertext, envelope: created.body.encrypted.envelope, simplify: true },
      members: [{ id: 'a', name: 'Alex', removed: false }, { id: 'b', name: 'Sam', removed: false }],
      yourParticipantId: 'a', nets: [], payments: [], expenses: [], settlements: [], currency: 'USD',
      records: [
        { id: commentId, type: 'comment', epoch: 1, version: 1, ciphertext: comment.ciphertext },
        { id: settlementId, type: 'settlement', epoch: 1, version: 1, ciphertext: settlement.ciphertext },
      ],
    }, identity)
    expect(detail.comments ?? []).toEqual([])
    expect(decryptComments(detail as never, 'expense-1')[0]).toMatchObject({ id: commentId, body: 'Bring the canoe', targetId: 'expense-1' })
    expect(detail.settlements[0]).toMatchObject({ id: settlementId, minor: 500 })
  })

  it('opens a signed balance snapshot and rejects a changed signature', () => {
    const identity = generateIdentity()
    const created = createEncryptedGroupPayload(identity, 'Cabin', '🏠')
    const groupId = '11111111-1111-4111-8111-111111111111'
    rememberGroupKey(groupId, created.groupKey)
    const detail = decryptGroupDetail({
      group: { id: groupId, name: 'Encrypted group', encryptionState: 'encrypted', encryptionEpoch: 1, nameCiphertext: created.body.encrypted.nameCiphertext, envelope: created.body.encrypted.envelope, simplify: true },
      members: [{ id: 'a', name: 'Alex', removed: false }],
      yourParticipantId: 'a', nets: [], payments: [], expenses: [], settlements: [], currency: 'USD',
      records: [],
    }, identity)
    const sealed = sealBalanceSnapshot(identity, groupId, 1, 'stamp', { ...detail, nets: [{ participantId: 'a', netMinor: 250 }], payments: [], expenses: [{ settlementMinor: 250, kind: 'expense' }] as never })
    const snapshot = { ...sealed, signerId: 'u1', signPublic: bytesToBase64(identity.signPublic) }
    expect(openBalanceSnapshot(groupId, snapshot)).toMatchObject({ stamp: 'stamp', spendMinor: 250 })
    expect(openBalanceSnapshot(groupId, { ...snapshot, signature: bytesToBase64(identity.boxPublic) })).toBeNull()
  })

  it('decrypts the group name and an old expense with the epoch that wrote them', async () => {
    const { encryptRecord, generateGroupKey, recordAad, sealTo, bytesToBase64 } = await import('@divvy/crypto')
    const identity = generateIdentity()
    const created = createEncryptedGroupPayload(identity, 'Cabin', '🏠')
    const groupId = '11111111-1111-4111-8111-111111111111'
    const expenseId = newRecordId()
    const expense = { date: '2026-10-27', description: 'Firewood', settlementMinor: 1000, payers: [{ participantId: 'a', minor: 1000 }], shares: [{ participantId: 'a', minor: 500 }, { participantId: 'b', minor: 500 }] }
    const oldCipher = bytesToBase64(encryptRecord(created.groupKey, 'expense', expense, recordAad({ groupId, recordId: expenseId, type: 'expense', epoch: 1, version: 1 })))
    const nextKey = generateGroupKey()
    const detail = decryptGroupDetail({
      group: {
        id: groupId, name: 'Encrypted group', encryptionState: 'encrypted', encryptionEpoch: 2,
        nameCiphertext: created.body.encrypted.nameCiphertext,
        envelope: bytesToBase64(sealTo(identity.boxPublic, nextKey)),
        envelopes: [
          { epoch: 1, sealedKey: created.body.encrypted.envelope },
          { epoch: 2, sealedKey: bytesToBase64(sealTo(identity.boxPublic, nextKey)) },
        ],
        simplify: true,
      },
      members: [{ id: 'a', name: 'Alex', removed: false }, { id: 'b', name: 'Sam', removed: false }],
      yourParticipantId: 'a', nets: [], payments: [], expenses: [], settlements: [], currency: 'USD',
      records: [{ id: expenseId, type: 'expense', epoch: 1, version: 1, ciphertext: oldCipher }],
    }, identity)
    expect(detail.group.name).toBe('Cabin')
    expect(detail.expenses[0]?.description).toBe('Firewood')
    rememberGroupKey(groupId, created.groupKey)
    const photo = encryptPhotoBytes(groupId, 1, expenseId, Uint8Array.of(0xff, 0xd8, 0xff))
    decryptGroupDetail({
      group: {
        id: groupId, name: 'Encrypted group', encryptionState: 'encrypted', encryptionEpoch: 2,
        nameCiphertext: created.body.encrypted.nameCiphertext,
        envelope: bytesToBase64(sealTo(identity.boxPublic, nextKey)),
        envelopes: [
          { epoch: 1, sealedKey: created.body.encrypted.envelope },
          { epoch: 2, sealedKey: bytesToBase64(sealTo(identity.boxPublic, nextKey)) },
        ],
        simplify: true,
      },
      members: [{ id: 'a', name: 'Alex', removed: false }, { id: 'b', name: 'Sam', removed: false }],
      yourParticipantId: 'a', nets: [], payments: [], expenses: [], settlements: [], currency: 'USD',
      records: [{ id: expenseId, type: 'expense', epoch: 1, version: 1, ciphertext: oldCipher }],
    }, identity)
    expect(decryptPhotoBytes(groupId, 2, expenseId, photo)).toEqual(Uint8Array.of(0xff, 0xd8, 0xff))
  })
})
