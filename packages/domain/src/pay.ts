// Payment links. Divvy never moves money: it only builds a link that opens Venmo, PayPal or Cash App with the person and the
// amount filled in, and the payer still taps "Record" in Divvy afterwards. Handles are what people type into their Account.
import { exponentOf, LedgerError } from './money.ts'

export const PAY_PROVIDERS = ['venmo', 'paypal', 'cashapp', 'zelle'] as const
export type PayProvider = (typeof PAY_PROVIDERS)[number]
/** A person's saved handles, already normalized. A missing key means none saved. */
export type PayHandles = Partial<Record<PayProvider, string>>

export const PAY_LABELS: Record<PayProvider, string> = { venmo: 'Venmo', paypal: 'PayPal', cashapp: 'Cash App', zelle: 'Zelle' }
/** What the Account field is called, and the hint shown under it. */
export const PAY_FIELD: Record<PayProvider, { label: string; placeholder: string; hint: string }> = {
  venmo: { label: 'Venmo username', placeholder: 'your-username', hint: '5–30 letters, numbers, - or _' },
  paypal: { label: 'PayPal.me name', placeholder: 'yourname', hint: 'The name in paypal.me/yourname · letters and numbers' },
  cashapp: { label: 'Cash App $cashtag', placeholder: 'cashtag', hint: 'Without the $ · letters, numbers or _' },
  zelle: { label: 'Zelle email or phone', placeholder: 'you@email.com or 4155550134', hint: 'The email or US phone number enrolled with Zelle' },
}

type Check = { ok: true; value: string | null } | { ok: false; message: string }

const PATTERNS: Record<PayProvider, RegExp> = {
  venmo: /^[A-Za-z0-9_-]{5,30}$/,
  paypal: /^[A-Za-z0-9]{1,20}$/,
  cashapp: /^(?=.*[A-Za-z])[A-Za-z0-9_]{1,20}$/,
  zelle: /^$/,
}
const MESSAGES: Record<PayProvider, string> = {
  venmo: 'A Venmo username is 5–30 letters, numbers, hyphens or underscores.',
  paypal: 'A PayPal.me name is up to 20 letters and numbers.',
  cashapp: 'A $cashtag is up to 20 letters, numbers or underscores, with at least one letter.',
  zelle: 'Zelle uses an email address or a US phone number.',
}

const ZELLE_EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/** Email, lowercased, or a US number as 10 digits. Null when it is neither. */
export function normalizeZelle(input: string): string | null {
  const text = input.replace(INVISIBLE, '').trim().replace(/^mailto:/i, '')
  if (text.includes('@')) {
    const email = text.toLowerCase()
    return email.length <= 254 && ZELLE_EMAIL.test(email) ? email : null
  }
  if (/\p{L}/u.test(text)) return null
  let digits = text.replace(/[^\d+]/g, '')
  // With a plus the country code has to be there and be 1: "+45 32 12 34 56" is Danish, not a 453 number.
  if (digits.startsWith('+') && !/^\+1\d{10}$/.test(digits)) return null
  digits = digits.replace(/^\+/, '')
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1)
  // NANP: area code and exchange both start 2–9.
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? digits : null
}

/** What the Settle up row shows, and what gets copied. */
export function zelleDisplay(handle: string): string {
  if (handle.includes('@')) return handle
  return `(${handle.slice(0, 3)}) ${handle.slice(3, 6)}-${handle.slice(6)}`
}

/** Zero-width and direction marks that come along when a name is copied out of another app. They look like nothing and break the link. */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g

/** Where each app's own links live. Another app's link is left as typed, so it fails the check. */
const LINK_SITES: Record<PayProvider, RegExp | null> = {
  venmo: /^(?:(?:https?:\/\/)?(?:www\.|account\.)?venmo\.com\/|venmo:\/\/(?=paycharge[/?#]))(.*)$/i,
  paypal: /^(?:https?:\/\/)?(?:www\.)?(?:paypal\.me|paypal\.com\/paypalme)\/(.*)$/i,
  cashapp: /^(?:https?:\/\/)?(?:www\.)?cash\.app\/(.*)$/i,
  zelle: null,
}
/** Venmo pages that name the person in `?recipients=`. */
const VENMO_PAY_PAGES = new Set(['payment-link', 'pay', 'paycharge'])
/** The amount that may follow the name in a PayPal.me or Cash App link: 20, 42.50, 42.50USD. */
const LINK_AMOUNT = /^\d+(?:\.\d+)?(?:[A-Za-z]{3})?$/

/** The one person a Venmo payment page names. Older links put a comma in front of the name. */
function venmoRecipient(query: string): string | null {
  const named = query.split('&').filter((pair) => pair.startsWith('recipients='))
  return named.length === 1 ? decodeURIComponent(named[0]!.slice('recipients='.length)).replace(/^,/, '') : null
}

/** The handle in the part of a link after the site, or null when that page is not someone's profile. */
function handleInLink(provider: PayProvider, rest: string): string | null {
  const [, path = '', query = ''] = rest.split('#')[0]!.match(/^([^?]*)(?:\?(.*))?$/) ?? []
  const parts = path.replace(/\/+$/, '').split('/').map(decodeURIComponent)
  if (parts.length > 2) return null
  const [first = '', second] = parts
  if (provider === 'venmo') {
    const page = first.toLowerCase()
    if (page === 'u') return second ?? null
    if (second !== undefined) return null
    return VENMO_PAY_PAGES.has(page) ? venmoRecipient(query) : first
  }
  if (second !== undefined && !LINK_AMOUNT.test(second)) return null
  if (provider === 'cashapp' && !first.startsWith('$')) return null
  return first
}

/**
 * People paste whole links or type the @ / $ sign: take the handle out of those. Null for a link with no handle in it.
 * A bare handle passes through untouched, so one saved earlier always checks out again.
 */
function stripDecor(provider: PayProvider, text: string): string | null {
  let value = text.replace(INVISIBLE, '').trim()
  const site = LINK_SITES[provider]
  const link = site ? value.match(site) : null
  if (link) {
    const handle = handleInLink(provider, link[1] ?? '')
    if (handle === null) return null
    value = handle
  }
  if (provider === 'venmo') value = value.replace(/^[@\uFF20\s]+/, '')
  if (provider === 'cashapp') value = value.replace(/^\$/, '')
  return value.trim()
}

/** Empty input clears the handle (value null). Otherwise the handle with its sign or link stripped, or why it is not valid. */
export function checkHandle(provider: PayProvider, input: unknown): Check {
  if (input === null || input === undefined) return { ok: true, value: null }
  if (typeof input !== 'string') return { ok: false, message: MESSAGES[provider] }
  if (input.trim() === '') return { ok: true, value: null }
  if (input.length > 200) return { ok: false, message: MESSAGES[provider] }
  let value: string | null
  try { value = stripDecor(provider, input) } catch { return { ok: false, message: MESSAGES[provider] } }
  if (value === null) return { ok: false, message: MESSAGES[provider] }
  if (provider === 'zelle') {
    const zelle = normalizeZelle(value)
    return zelle ? { ok: true, value: zelle } : { ok: false, message: MESSAGES.zelle }
  }
  return PATTERNS[provider].test(value) ? { ok: true, value } : { ok: false, message: MESSAGES[provider] }
}

/** Same check, throwing the error the API sends back. */
export function assertHandle(provider: PayProvider, input: unknown): string | null {
  const checked = checkHandle(provider, input)
  if (!checked.ok) throw new LedgerError('BAD_HANDLE', checked.message)
  return checked.value
}

/** Venmo, Cash App and Zelle only work in US dollars. PayPal.me takes an amount with a currency code. */
export function providerSupports(provider: PayProvider, currency: string): boolean {
  const code = currency.toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) return false
  return provider === 'paypal' ? true : code === 'USD'
}

/** Whole minor units as the plain decimal a payment form wants: 4250 → "42.50", JPY 500 → "500". */
export function payAmountText(minor: number, currency: string): string {
  if (!Number.isInteger(minor) || minor < 0) throw new LedgerError('BAD_AMOUNT', 'Amount must be a whole number of minor units')
  const exponent = exponentOf(currency)
  if (exponent === 0) return String(minor)
  const unit = 10 ** exponent
  return `${Math.floor(minor / unit)}.${String(minor % unit).padStart(exponent, '0')}`
}

/** The note that goes with a payment where the app can take one. */
export function payNote(groupName: string): string {
  // Cut by character, not by UTF-16 unit: half an emoji makes encodeURIComponent throw.
  const name = Array.from(groupName.replace(/\s+/g, ' ').trim()).slice(0, 60).join('').trim()
  return name ? `Divvy: ${name}` : 'Divvy'
}

export type PayLink = {
  provider: PayProvider
  /** The https link. Works anywhere; opens the app or the website depending on the device. */
  url: string
  /** The app's own link, when it has one that fills in the payment. Only opens where the app is installed. */
  appUrl: string | null
  /** The website's payment page, for when the app isn't there. Null when `url` already is that page. */
  webUrl: string | null
  /** The handle the link pays, without its sign. */
  handle: string
  amount: string
  noteIncluded: boolean
}

/** Unpaired surrogates make encodeURIComponent throw, and a payment link must never crash the screen it is on. */
function encode(text: string): string {
  let safe = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) { safe += text[i]! + text[i + 1]!; i++; continue }
      safe += '\uFFFD'
    } else if (code >= 0xdc00 && code <= 0xdfff) safe += '\uFFFD'
    else safe += text[i]
  }
  return encodeURIComponent(safe)
}

/**
 * Venmo's three doors to the same filled-in payment.
 *  - `venmo://paycharge` is what the app itself listens for, and where Venmo's website sends phones.
 *  - `venmo.com/<name>?txn=pay` is the public link: Venmo sends a phone to the app and a computer to the payment page.
 *  - `account.venmo.com/payment-link` is that payment page: it names the person and the amount, then asks to sign in.
 * `account.venmo.com/pay` is none of these. It is a signed-in page the app does not claim, so everyone else lands on a bare
 * sign-in form with nothing filled in. The recipient is the plain name: no @ and no leading comma.
 */
function venmoUrls(handle: string, amount: string, note: string) {
  const details = `amount=${amount}${note ? `&note=${encode(note)}` : ''}&audience=private`
  return {
    url: `https://venmo.com/${encode(handle)}?txn=pay&${details}`,
    appUrl: `venmo://paycharge?txn=pay&recipients=${encode(handle)}&${details}`,
    webUrl: `https://account.venmo.com/payment-link?txn=pay&recipients=${encode(handle)}&${details}`,
  }
}

/**
 * The link for one provider, or null when it can't be built: no valid handle, a currency the app doesn't take, or nothing to pay.
 * PayPal.me has no note field; Cash App's link has none that is documented.
 */
export function buildPayLink(provider: PayProvider, handle: string | null | undefined, minor: number, currency: string, note?: string): PayLink | null {
  if (!handle || !providerSupports(provider, currency)) return null
  if (!Number.isInteger(minor) || minor <= 0) return null
  const checked = checkHandle(provider, handle)
  if (!checked.ok || !checked.value) return null
  const clean = checked.value
  const amount = payAmountText(minor, currency)
  // Zelle has no payment link. The client copies the saved email or phone instead.
  if (provider === 'zelle') return null
  if (provider === 'venmo') {
    const text = note?.trim() ?? ''
    return { provider, handle: clean, amount, noteIncluded: text !== '', ...venmoUrls(clean, amount, text) }
  }
  const url = provider === 'paypal'
    ? `https://paypal.me/${encode(clean)}/${amount}${currency.toUpperCase()}`
    : `https://cash.app/$${encode(clean)}/${amount}`
  return { provider, handle: clean, amount, noteIncluded: false, url, appUrl: null, webUrl: null }
}

export type PayOpening = {
  url: string
  /** Tried when `url` can't be opened (the app isn't installed). */
  fallback: string | null
  /** An app link in a phone browser replaces nothing, so it opens in place; a new tab would be left behind blank. */
  sameTab: boolean
}

/** Which of a link's addresses one tap should open. `native` is the Divvy app; in a browser the user agent decides. */
export function payOpening(link: Pick<PayLink, 'url' | 'appUrl' | 'webUrl'>, device: { native: boolean; userAgent?: string }): PayOpening {
  if (link.appUrl && device.native) return { url: link.appUrl, fallback: link.webUrl ?? link.url, sameTab: false }
  // iPads are left on the https link: the Venmo app is phone-only, and most iPads don't have it.
  if (link.appUrl && /\b(?:iPhone|iPod|Android)\b/i.test(device.userAgent ?? '')) return { url: link.appUrl, fallback: link.url, sameTab: true }
  return { url: link.url, fallback: null, sameTab: false }
}

/** Every provider the payee has a handle for and that takes this currency, in the order Venmo, PayPal, Cash App. */
export function payLinksFor(handles: PayHandles | null | undefined, minor: number, currency: string, note?: string): PayLink[] {
  if (!handles) return []
  return PAY_PROVIDERS.flatMap((provider) => {
    const link = buildPayLink(provider, handles[provider], minor, currency, note)
    return link ? [link] : []
  })
}
