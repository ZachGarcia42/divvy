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
  return `${sentences.join(' ')} You can still delete. Your friends can record settle-ups with 'Deleted user' later.`
}

export function deletionSoloNotice(count: number): string | null {
  if (count <= 0) return null
  if (count === 1) return 'Your 1 group with no other members will be deleted too.'
  return `Your ${count} groups with no other members will be deleted too.`
}

/**
 * Labels for deleted members in one group. One deleted member is "Deleted user";
 * two or more are numbered by deletion order (deleted_at ascending, then id).
 */
export function deletedMemberLabels(
  members: { id: string; deletedAt: string | null }[],
): Map<string, string> {
  const deleted = members
    .filter((member) => member.deletedAt)
    .sort((a, b) => {
      const delta = Date.parse(a.deletedAt!) - Date.parse(b.deletedAt!)
      const byTime = Number.isNaN(delta) ? a.deletedAt!.localeCompare(b.deletedAt!) : delta
      return byTime || a.id.localeCompare(b.id)
    })
  const labels = new Map<string, string>()
  if (deleted.length === 1) {
    labels.set(deleted[0]!.id, 'Deleted user')
    return labels
  }
  deleted.forEach((member, index) => labels.set(member.id, `Deleted user ${index + 1}`))
  return labels
}
