import { describe, expect, it } from 'vitest'
import { generateIdentity } from '@divvy/crypto'
import { createEncryptedGroupPayload, decryptGroupDetail, encryptExpensePayload, newRecordId, rememberGroupKey } from './groups.ts'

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
    expect(detail.payments[0]).toMatchObject({ fromId: 'b', toId: 'a', minor: 500 })
  })
})
