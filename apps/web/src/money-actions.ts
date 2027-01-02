import { parseMajor, type DraftItem } from '@divvy/domain'
import { ApiError } from './api.ts'

/** A ref-shaped flag. It flips synchronously, so a second click in the same tick is caught before React re-renders. */
export type SubmitLock = { current: boolean }

export type SubmitOptions = {
  onBusy: (busy: boolean) => void
  onError: (message: string | null) => void
  fallback: string
  /** Stay locked after success. For a form that navigates away, which stays on screen until the route change renders. */
  holdOnSuccess?: boolean
}

/** Runs one money write at a time per lock. A call made while another is in flight is ignored; failures go to `onError`. */
export async function submitOnce(lock: SubmitLock, task: () => Promise<unknown>, options: SubmitOptions): Promise<void> {
  if (lock.current) return
  lock.current = true
  options.onBusy(true)
  options.onError(null)
  let hold = false
  try {
    await task()
    hold = options.holdOnSuccess === true
  } catch (reason) {
    options.onError(reason instanceof Error ? reason.message : options.fallback)
  } finally {
    if (!hold) {
      lock.current = false
      options.onBusy(false)
    }
  }
}

export type ItemRow = { label: string; amount: string; people: string[] }

/** Turns the itemized rows into the API payload. Rows left behind with itemizing off are ignored. */
export function parseItems(itemize: boolean, rows: ItemRow[], currency: string): DraftItem[] {
  if (!itemize) return []
  const items: DraftItem[] = []
  for (const row of rows) {
    const label = row.label.trim()
    const amount = row.amount.trim()
    if (!label && !amount) continue
    if (!label) throw new ApiError('Each item needs a name')
    if (!amount) throw new ApiError(`Enter an amount for ${label}`)
    items.push({ label, minor: parseMajor(amount, currency), participantIds: row.people })
  }
  if (items.length === 0) throw new ApiError('Add at least one item')
  if (items.some((item) => item.participantIds.length === 0)) {
    throw new ApiError('Assign each item to the people who had it')
  }
  return items
}
