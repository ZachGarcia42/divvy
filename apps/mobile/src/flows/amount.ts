import { AMOUNT_ERROR, LedgerError, parseMajor } from '@divvy/domain'

// Width for an auto-sized amount input. A TextInput stretched across the sheet leaves the caret at its far edge on Android,
// away from the centred text (and ~20 characters wide on web), so the input is sized to what it shows and centred by its row.
// The placeholder's text is used while the field is empty so the caret sits inside "0.00".
export function amountWidth(text: string, placeholder: string, fontSize: number): number {
  const shown = text.length > 0 ? text : placeholder
  const em = [...shown].reduce((w, ch) => w + (/\d/.test(ch) ? 0.57 : 0.27), 0.4)
  return Math.ceil(em * fontSize)
}

/**
 * A typed decimal in the plain form the parsers take: a single comma is a decimal comma (many keypads offer no dot), and
 * ".5" and "5." are filled in. "12,5" → "12.5", ".5" → "0.5", "5." → "5". Anything else comes back trimmed, to be refused.
 */
export function normalizeDecimal(input: string): string {
  const text = input.trim()
  const match = /^(\d*)[.,](\d*)$/.exec(text)
  if (!match || (!match[1] && !match[2])) return text
  const whole = match[1] || '0'
  return match[2] ? `${whole}.${match[2]}` : whole
}

/** Well-placed thousands commas: "1,000", "12,500,000". A leading zero is never grouped, so "0,500" is a decimal. */
export const isCommaGrouped = (text: string) => /^[1-9]\d{0,2}(,\d{3})+$/.test(text)

/** `parseMajor` for what someone typed: thousands commas as before, otherwise `normalizeDecimal`. */
export function parseTypedAmount(input: string, currency: string, options?: { cap?: boolean }): number {
  let text = input.trim()
  const [whole = '', ...rest] = text.split('.')
  if (isCommaGrouped(whole)) text = [whole.replace(/,/g, ''), ...rest].join('.')
  text = normalizeDecimal(text)
  // parseMajor would still read "0,500.00" as thousands.
  if (text.includes(',')) throw new LedgerError('BAD_AMOUNT', AMOUNT_ERROR)
  return parseMajor(text, currency, options)
}

/** Why a typed amount was refused, for the split bar. Null while it is blank or on its way to one ("0", "0.", "."). */
export function amountProblem(input: string, currency: string): { left: string; right: string } | null {
  const text = input.trim()
  if (/^0*([.,]0*)?$/.test(text)) return null
  try {
    parseTypedAmount(text, currency)
    return null
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : AMOUNT_ERROR
    if (message !== AMOUNT_ERROR) return { left: message, right: '' }
    if (/^[-−]/.test(text)) return { left: message, right: '' }
    return { left: 'Check the amount', right: 'Not a valid number' }
  }
}

/**
 * A pasted amount without the currency around it ("$1,250", "Rs. 500", "1,250 kr."), with dot grouping undone ("1.234,56",
 * "1.500.000", and "12.000" for a currency with no decimals). Only shapes that typing one key at a time cannot produce are
 * rewritten, so a stray key in a filled field is handled as before.
 */
export function ungroupPasted(text: string, exp: number): string {
  if (!/\d/.test(text)) return text
  const core = text
    .replace(/^[^\d.,]*[\p{L}/]\.\s*(?=\d)/u, '')
    .replace(/^[^\d.,]+/, '')
    .replace(/[^\d.,][^\d]*$/, '')
  const compact = core.replace(/[\s'’]/g, '')
  const european = /^([1-9]\d{0,2}(?:\.\d{3})+),(\d+)$/.exec(compact)
  if (european) return `${european[1]!.replace(/\./g, '')}.${european[2]}`
  if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(compact) || (exp === 0 && /^[1-9]\d{0,2}\.\d{3}$/.test(compact))) return compact.replace(/\./g, '')
  return core
}
