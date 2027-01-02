import type { SplitSpec } from './allocate.ts'

/** The split a new expense starts from. Incomplete defaults (someone has no weight yet) stay equal. */
export function startingSplit(members: { id: string; weight: number | null }[]): SplitSpec {
  const ids = members.map((member) => member.id)
  if (members.length === 0 || members.some((member) => member.weight == null)) {
    return { type: 'equal', participantIds: ids }
  }
  if (members.every((member) => member.weight === 1)) {
    return { type: 'equal', participantIds: ids }
  }
  return {
    type: 'shares',
    parts: members.map((member) => ({ participantId: member.id, weight: member.weight ?? 0 })),
  }
}
