import { isCancel } from './providers'

export const APPLE_DELETE_PROMPT = 'To finish, confirm with Apple one more time.'
export const APPLE_DELETE_CANCELLED = 'Account not deleted. You need to confirm with Apple to delete it.'
export const ACCOUNT_DELETED_TOAST = 'Your account was deleted.'

export function appleDeletionCancel(reason: unknown) {
  return isCancel(reason) || (reason as { error?: string } | null)?.error === 'popup_closed_by_user'
}
