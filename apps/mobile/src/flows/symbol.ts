// The currency sign shown before typed amounts and on the currency picker tiles.
// Hermes on iOS/macOS has no Intl.NumberFormat.prototype.formatToParts (compiled out under __APPLE__), so without a
// fallback every prefix read "USD" instead of "$" on iPhone. Without it, the symbol is what format(0) prints minus
// the digits, separators and spaces; any Intl failure falls back to the code. Locale and options are unchanged
// ('en', style currency, default symbol display), so Android and web output is the same as before.
// Cached per code: the sheet asks for every row on every keystroke. Dropped if the Intl implementation is swapped.
const cache = new Map<string, string>()
let cacheFrom: unknown
let cacheParts: unknown

export function symbolOf(currency: string): string {
  const impl = typeof Intl === 'undefined' ? undefined : Intl.NumberFormat
  const parts = (impl?.prototype as { formatToParts?: unknown } | undefined)?.formatToParts
  if (impl !== cacheFrom || parts !== cacheParts) {
    cache.clear()
    cacheFrom = impl
    cacheParts = parts
  }
  let symbol = cache.get(currency)
  if (symbol === undefined) {
    symbol = lookup(currency)
    if (cache.size < 500) cache.set(currency, symbol)
  }
  return symbol
}

function lookup(currency: string): string {
  try {
    const nf = new Intl.NumberFormat('en', { style: 'currency', currency })
    if (typeof nf.formatToParts === 'function') return nf.formatToParts(0).find((part) => part.type === 'currency')?.value ?? currency
    return nf.format(0).replace(/[0-9.,\s\u00a0\u202f\u200e\u200f-]/g, '') || currency
  } catch {
    return currency
  }
}
