import { formatMoney } from './money.ts'

export type DeletionBalance = {
  groupName: string
  currency: string
  /** Signed net in minor units: negative = you owe, positive = you are owed. */
  netMinor: number
}

/** Confirm-screen warning. Open balances never block deletion. */
export function deletionBalanceWarning(balances: DeletionBalance[]): string | null {
  const open = balances.filter((row) => row.netMinor !== 0)
  if (open.length === 0) return null
  const sentences = open.map((row) => {
    const amount = formatMoney(Math.abs(row.netMinor), row.currency)
    return row.netMinor < 0
      ? `You owe ${amount} in ${row.groupName}.`
      : `You're owed ${amount} in ${row.groupName}.`
  })
  const collect = open.some((row) => row.netMinor > 0) ? " Once you delete, you won't be able to collect this in Divvy." : ''
  return `${sentences.join(' ')}${collect} You can still delete. Your friends can record settle-ups with ‘Deleted user’ later.`
}

export function deletionSoloNotice(count: number): string | null {
  if (count <= 0) return null
  if (count === 1) return 'Your 1 group with no other members will be deleted too.'
  return `Your ${count} groups with no other members will be deleted too.`
}

/** Milliseconds for a deletion timestamp. Date, epoch ms, ISO, and Date#toString() all work. */
export function deletionTimestampMs(value: string | number | Date | null | undefined): number | null {
  if (value == null || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime()
  const parsed = Date.parse(value)
  if (!Number.isNaN(parsed)) return parsed
  const fallback = new Date(value).getTime()
  return Number.isNaN(fallback) ? null : fallback
}

/**
 * Labels for deleted members in one group. One deleted member is "Deleted user";
 * two or more are numbered by deletion order (deleted_at ascending, then id).
 */
export function deletedMemberLabels(
  members: { id: string; deletedAt: string | number | Date | null }[],
): Map<string, string> {
  const deleted = members
    .filter((member) => deletionTimestampMs(member.deletedAt) != null)
    .sort((a, b) => (deletionTimestampMs(a.deletedAt)! - deletionTimestampMs(b.deletedAt)!) || a.id.localeCompare(b.id))
  const labels = new Map<string, string>()
  if (deleted.length === 1) {
    labels.set(deleted[0]!.id, 'Deleted user')
    return labels
  }
  deleted.forEach((member, index) => labels.set(member.id, `Deleted user ${index + 1}`))
  return labels
}
