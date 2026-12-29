import { describe, expect, it } from 'vitest'
import { ACCOUNT_DELETED_TOAST, APPLE_DELETE_CANCELLED, APPLE_DELETE_PROMPT, appleDeletionCancel } from './deletion-copy'
import { deletionBalanceWarning, deletionSoloNotice } from '@divvy/domain'

describe('account deletion copy', () => {
  it('uses the required confirm, cancel and toast strings', () => {
    expect(APPLE_DELETE_PROMPT).toBe('To finish, confirm with Apple one more time.')
    expect(APPLE_DELETE_CANCELLED).toBe('Account not deleted. You need to confirm with Apple to delete it.')
    expect(ACCOUNT_DELETED_TOAST).toBe('Your account was deleted.')
  })

  it('treats Apple sheet dismissal as cancel, not a failed delete', () => {
    expect(appleDeletionCancel({ code: 'ERR_REQUEST_CANCELED' })).toBe(true)
    expect(appleDeletionCancel({ error: 'popup_closed_by_user' })).toBe(true)
    expect(appleDeletionCancel({ code: 'BAD_TOKEN' })).toBe(false)
  })

  it('builds the balance warning and solo-group notice from the preview', () => {
    expect(deletionBalanceWarning([{ groupName: 'Ski trip', currency: 'USD', netMinor: -2450 }]))
      .toContain('You owe $24.50 in Ski trip.')
    expect(deletionBalanceWarning([{ groupName: 'Rent', currency: 'USD', netMinor: 1200 }]))
      .toContain("Once you delete, you won't be able to collect this in Divvy.")
    expect(deletionBalanceWarning([{ groupName: 'Rent', currency: 'USD', netMinor: 1200 }]))
      .toContain('‘Deleted user’')
    expect(deletionSoloNotice(1)).toBe('Your 1 group with no other members will be deleted too.')
  })
})
