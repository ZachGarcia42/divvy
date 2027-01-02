const ZERO_EXPONENT = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF',
  'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
])

const THREE_EXPONENT = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'])

export function exponentOf(currency: string): number {
  const code = currency.toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new LedgerError('BAD_CURRENCY', `Unknown currency ${currency}`)
  }
  if (ZERO_EXPONENT.has(code)) return 0
  if (THREE_EXPONENT.has(code)) return 3
  return 2
}

export class LedgerError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
    this.name = 'LedgerError'
  }
}

export function assertMinor(value: number, label: string): void {
  if (!Number.isInteger(value)) {
    throw new LedgerError('BAD_AMOUNT', `${label} must be an integer number of minor units`)
  }
}

const MAX_MINOR = 2_000_000_000

export function assertAmount(value: number, label: string): void {
  assertMinor(value, label)
  if (value <= 0 || value > MAX_MINOR) {
    throw new LedgerError('BAD_AMOUNT', `${label} must be a positive amount`)
  }
}

export const AMOUNT_ERROR = 'Enter an amount greater than 0'

/** The most one expense can be: 100,000 major units (e.g. $100,000.00). */
export function maxExpenseMinor(currency: string): number {
  return 100_000 * 10 ** exponentOf(currency)
}

/** Rejects an expense amount over the per-expense cap, with a message naming the cap. */
export function assertExpenseCap(minor: number, currency: string): void {
  const cap = maxExpenseMinor(currency)
  if (minor > cap) throw new LedgerError('TOO_LARGE', `An expense can be at most ${formatMoney(cap, currency)}`)
}

/**
 * Parses a typed amount into integer minor units. By default it also enforces the per-expense cap; pass `{ cap: false }`
 * for an amount in the currency the expense was *entered* in, because the cap applies to the converted (group-currency) amount.
 */
export function parseMajor(input: string, currency: string, options?: { cap?: boolean }): number {
  // Thousands separators are fine when well placed: 1,000,000.00
  const raw = input.trim()
  const trimmed = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw) ? raw.replace(/,/g, '') : raw
  const exp = exponentOf(currency)
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new LedgerError('BAD_AMOUNT', AMOUNT_ERROR)
  }
  const [whole, frac = ''] = trimmed.split('.')
  if (frac.length > exp) {
    throw new LedgerError('BAD_AMOUNT', `${currency} uses ${exp} decimal places`)
  }
  const padded = frac.padEnd(exp, '0')
  const minor = Number(whole + padded)
  if (minor <= 0) throw new LedgerError('BAD_AMOUNT', AMOUNT_ERROR)
  if (options?.cap !== false) assertExpenseCap(minor, currency)
  assertAmount(minor, 'Amount')
  return minor
}

// Hermes on iOS/macOS has no Intl.NumberFormat.prototype.formatToParts (it is compiled out under __APPLE__), so calling
// it threw "formatToParts is not a function" and crashed the release app on the first screen that printed money.
// Without it, the symbol is what format(0) prints minus the digits, separators and spaces. Any Intl failure falls
// back to the code, so formatting money can never take a screen down.
const symbolOf = (code: string, display: 'narrowSymbol' | 'symbol'): string => {
  try {
    const nf = new Intl.NumberFormat('en-US', { style: 'currency', currency: code, currencyDisplay: display })
    if (typeof nf.formatToParts === 'function') return nf.formatToParts(0).find((part) => part.type === 'currency')?.value ?? code
    return nf.format(0).replace(/[0-9.,\s\u00a0\u202f\u200e\u200f-]/g, '') || code
  } catch {
    return code
  }
}

// The narrow symbol is only unambiguous for the currency that owns the bare sign: "$" is USD, "¥" is JPY.
// Every other dollar, yuan or krona currency would print the same sign, so it gets its own form (CA$, A$, CN¥, "SEK 12.00").
const BARE_SIGN_OWNER: Record<string, string> = { '$': 'USD', '¥': 'JPY' }
const SHARED_SIGNS = new Set(['$', '¥', 'kr'])
// Intl has no short form for these in en-US (it returns the code), so give the one people actually write.
const OWN_SYMBOL: Record<string, string> = { SGD: 'S$' }

// Building an Intl.NumberFormat costs far more than the rest of formatMoney, and a long list formats thousands of
// amounts. Symbols are cached per code, and the cache is dropped if the Intl implementation itself is swapped.
const symbols = new Map<string, string>()
let symbolsFrom: unknown
let symbolsParts: unknown

export function currencySymbol(currency: string): string {
  const code = currency.toUpperCase()
  const impl = typeof Intl === 'undefined' ? undefined : Intl.NumberFormat
  const parts = (impl?.prototype as { formatToParts?: unknown } | undefined)?.formatToParts
  if (impl !== symbolsFrom || parts !== symbolsParts) {
    symbols.clear()
    symbolsFrom = impl
    symbolsParts = parts
  }
  let symbol = symbols.get(code)
  if (symbol === undefined) {
    symbol = lookupSymbol(code)
    if (symbols.size < 500) symbols.set(code, symbol)
  }
  return symbol
}

function lookupSymbol(code: string): string {
  const narrow = symbolOf(code, 'narrowSymbol')
  if (!SHARED_SIGNS.has(narrow) || BARE_SIGN_OWNER[narrow] === code) return narrow
  return OWN_SYMBOL[code] ?? symbolOf(code, 'symbol')
}

export function formatMoney(minor: number, currency: string): string {
  assertMinor(minor, 'Amount')
  const exp = exponentOf(currency)
  const negative = minor < 0
  const abs = Math.abs(minor)
  const scale = 10 ** exp
  const whole = Math.floor(abs / scale)
  const fraction = exp === 0 ? '' : `.${String(abs % scale).padStart(exp, '0')}`
  const symbol = currencySymbol(currency)
  // A currency with no symbol of its own comes back as its code ("KWD", "CHF"): keep it apart from the digits.
  const lead = /^[A-Za-z]{2,}$/.test(symbol) ? `${symbol} ` : symbol
  return `${negative ? '-' : ''}${lead}${groupThousands(whole)}${fraction}`
}

/** What toLocaleString('en-US') prints for a whole number, without going through Intl. */
function groupThousands(whole: number): string {
  if (whole < 1000) return String(whole)
  if (!Number.isSafeInteger(whole)) return whole.toLocaleString('en-US')
  return String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>()

export function calendarDateInTimeZone(timeZone: string, now: Date): string {
  try {
    let format = zoneFormats.get(timeZone)
    if (!format) {
      format = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
      if (typeof timeZone === 'string' && zoneFormats.size < 500) zoneFormats.set(timeZone, format)
    }
    const parts = format.formatToParts(now)
    const year = parts.find((part) => part.type === 'year')?.value
    const month = parts.find((part) => part.type === 'month')?.value
    const day = parts.find((part) => part.type === 'day')?.value
    if (!year || !month || !day) {
      throw new Error('missing')
    }
    return `${year}-${month}-${day}`
  } catch {
    throw new LedgerError('BAD_TIMEZONE', `Unknown timezone ${timeZone}`)
  }
}

export function assertIsoDate(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new LedgerError('BAD_DATE', 'Date must be YYYY-MM-DD')
  }
  const [year, month, day] = value.split('-').map(Number)
  const check = new Date(Date.UTC(year!, month! - 1, day))
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month! - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new LedgerError('BAD_DATE', 'Date must be YYYY-MM-DD')
  }
}

export function assertNotFuture(date: string, today: string): void {
  assertIsoDate(date)
  assertIsoDate(today)
  if (date > today) {
    throw new LedgerError('FUTURE_DATE', 'An expense cannot be dated in the future')
  }
}
