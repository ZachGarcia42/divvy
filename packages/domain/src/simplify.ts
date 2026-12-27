// The words and the arithmetic behind "How simplified debts work", shared by the web and mobile info cards.
import { directEdges, participantNets, type Edge, type LedgerExpense, type LedgerSettlement } from './ledger.ts'

export const SIMPLIFY_COPY = {
  title: 'Why am I paying someone else?',
  /** The label on the small link that brings the card back once it has been read. */
  reopen: 'How this works',
  lead: 'Divvy combines everyone’s debts into as few payments as it can. So you may pay someone who didn’t cover your expense, because that person is owed money too.',
  beforeLabel: 'Without simplifying',
  afterLabel: 'Simplified',
  promise: 'Your balance stays exactly the same.',
  done: 'Got it',
} as const

/** Ana owes Ben, Ben owes Cleo the same amount, so Ana can pay Cleo directly. `minor` is an amount in the group's currency. */
export const SIMPLIFY_EXAMPLE = {
  minor: 2000,
  before: [{ from: 'Ana', to: 'Ben' }, { from: 'Ben', to: 'Cleo' }],
  after: [{ from: 'Ana', to: 'Cleo' }],
  outcome: 'Ben was only passing money along, so he drops out.',
} as const

/**
 * How many payments simplifying saves in a group, or null when there is nothing worth saying: it saves none, or the rows on
 * hand don't add up to the balances the server sent (an older or partial list), where any number would be a guess.
 */
export function simplifySavings(input: {
  expenses: LedgerExpense[]
  settlements: LedgerSettlement[]
  payments: Edge[]
  nets: { participantId: string; netMinor: number }[]
}): { before: number; after: number } | null {
  let direct: Edge[]
  let nets: Map<string, number>
  try {
    direct = directEdges(input.expenses, input.settlements)
    nets = participantNets(input.expenses, input.settlements)
  } catch { return null }
  const sent = input.nets.filter((net) => net.netMinor !== 0)
  if (sent.length !== nets.size || sent.some((net) => nets.get(net.participantId) !== net.netMinor)) return null
  const before = direct.length
  const after = input.payments.length
  return after > 0 && after < before ? { before, after } : null
}

export function savingsText(savings: { before: number; after: number }): string {
  return `In this group: ${savings.after} ${savings.after === 1 ? 'payment' : 'payments'} instead of ${savings.before}.`
}
