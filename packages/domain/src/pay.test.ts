import { describe, expect, it } from 'vitest'
import { assertHandle, buildPayLink, checkHandle, payAmountText, payLinksFor, payNote, payOpening, providerSupports } from './index.ts'

describe('payment handles', () => {
  it('accepts valid handles and strips @, $ and pasted links', () => {
    expect(checkHandle('venmo', '@maya-r_9')).toEqual({ ok: true, value: 'maya-r_9' })
    expect(checkHandle('venmo', '＠maya-rios')).toEqual({ ok: true, value: 'maya-rios' })
    expect(checkHandle('venmo', '\u200B@maya-rios\uFEFF')).toEqual({ ok: true, value: 'maya-rios' })
    expect(checkHandle('venmo', '  @maya-rios  ')).toEqual({ ok: true, value: 'maya-rios' })
    expect(checkHandle('venmo', '@@maya12')).toEqual({ ok: true, value: 'maya12' })
    expect(checkHandle('zelle', 'Maya@Example.COM')).toEqual({ ok: true, value: 'maya@example.com' })
    expect(checkHandle('zelle', 'mailto:maya@example.com')).toEqual({ ok: true, value: 'maya@example.com' })
    expect(checkHandle('zelle', '+1 (415) 555-0134')).toEqual({ ok: true, value: '4155550134' })
    expect(checkHandle('zelle', '415.555.0134')).toEqual({ ok: true, value: '4155550134' })
    expect(checkHandle('venmo', 'https://venmo.com/u/Maya-Rios')).toEqual({ ok: true, value: 'Maya-Rios' })
    expect(checkHandle('venmo', 'account.venmo.com/u/Maya-Rios?x=1')).toEqual({ ok: true, value: 'Maya-Rios' })
    expect(checkHandle('paypal', 'paypal.me/mayarios/20')).toEqual({ ok: true, value: 'mayarios' })
    expect(checkHandle('paypal', 'https://www.paypal.com/paypalme/mayarios')).toEqual({ ok: true, value: 'mayarios' })
    expect(checkHandle('cashapp', '$mayarios')).toEqual({ ok: true, value: 'mayarios' })
    expect(checkHandle('cashapp', 'https://cash.app/$mayarios')).toEqual({ ok: true, value: 'mayarios' })
  })

  it('treats empty and null as clearing the handle', () => {
    for (const input of [null, undefined, '', '   ']) expect(checkHandle('venmo', input)).toEqual({ ok: true, value: null })
  })

  it('rejects the wrong shape', () => {
    for (const bad of ['abcd', 'has space', 'a'.repeat(31), 'a/b/c', 'emoji😀name', 'maya.rios']) expect(checkHandle('venmo', bad).ok).toBe(false)
    for (const bad of ['pay pal', 'a'.repeat(21), 'maya_rios', 'ma-ya']) expect(checkHandle('paypal', bad).ok).toBe(false)
    for (const bad of ['1234', 'a'.repeat(21), 'may a', '$$maya', 'ma-ya']) expect(checkHandle('cashapp', bad).ok).toBe(false)
    for (const bad of ['maya', 'not-an-email', '555-0134', '1234567890', '+44 20 7946 0958', '415555013']) expect(checkHandle('zelle', bad).ok).toBe(false)
    expect(checkHandle('venmo', 42).ok).toBe(false)
    expect(checkHandle('venmo', 'x'.repeat(500)).ok).toBe(false)
    expect(() => assertHandle('cashapp', 'no way')).toThrow(/cashtag/)
  })

  it('never lets a link, query or path character through', () => {
    for (const bad of ['maya&amount=1', 'maya?x=1', 'maya#a', 'maya%2Cevil', 'maya,evil', 'ma ya/../x']) {
      expect(buildPayLink('venmo', bad, 1000, 'USD')).toBeNull()
    }
  })
})

describe('payment amounts', () => {
  it('writes minor units as a plain decimal', () => {
    expect(payAmountText(4250, 'USD')).toBe('42.50')
    expect(payAmountText(5, 'USD')).toBe('0.05')
    expect(payAmountText(100, 'USD')).toBe('1.00')
    expect(payAmountText(500, 'JPY')).toBe('500')
    expect(payAmountText(12345, 'KWD')).toBe('12.345')
    expect(() => payAmountText(-1, 'USD')).toThrow()
    expect(() => payAmountText(1.5, 'USD')).toThrow()
  })
})

describe('payment links', () => {
  const note = payNote('Lisbon trip')
  it('builds the Venmo links that fill in the recipient, the amount and a private note', () => {
    const link = buildPayLink('venmo', '@maya-rios', 4250, 'USD', note)!
    expect(link.handle).toBe('maya-rios')
    expect(link.url).toBe('https://venmo.com/maya-rios?txn=pay&amount=42.50&note=Divvy%3A%20Lisbon%20trip&audience=private')
    expect(link.appUrl).toBe('venmo://paycharge?txn=pay&recipients=maya-rios&amount=42.50&note=Divvy%3A%20Lisbon%20trip&audience=private')
    expect(link.webUrl).toBe('https://account.venmo.com/payment-link?txn=pay&recipients=maya-rios&amount=42.50&note=Divvy%3A%20Lisbon%20trip&audience=private')
    expect(link.noteIncluded).toBe(true)
    expect(link.url).not.toContain('account.venmo.com/pay')
    expect(link.url).not.toContain('%2C')
    expect(link.appUrl).not.toContain('%40')
  })
  it('encodes notes so they cannot add parameters, including punctuation and emoji', () => {
    const link = buildPayLink('venmo', 'maya-rios', 100, 'USD', payNote('A&B=1 #x'))!
    expect(new URL(link.url).searchParams.get('note')).toBe('Divvy: A&B=1 #x')
    expect(new URL(link.url).searchParams.get('amount')).toBe('1.00')
    expect(new URL(link.url).searchParams.get('recipients')).toBeNull()
    const fancy = buildPayLink('venmo', 'maya-rios', 123450, 'USD', 'Café & Bar 🏠 100% + tip #1')!
    const app = new URL(fancy.appUrl!)
    expect(app.searchParams.get('recipients')).toBe('maya-rios')
    expect(app.searchParams.get('amount')).toBe('1234.50')
    expect(app.searchParams.get('note')).toBe('Café & Bar 🏠 100% + tip #1')
  })
  it('writes cents, whole dollars and a missing note without grouping or a currency sign', () => {
    expect(buildPayLink('venmo', 'maya-rios', 5, 'USD')!.url).toBe('https://venmo.com/maya-rios?txn=pay&amount=0.05&audience=private')
    expect(buildPayLink('venmo', 'maya-rios', 100000, 'USD')!.amount).toBe('1000.00')
    expect(buildPayLink('venmo', 'maya-rios', 4250, 'USD')!.noteIncluded).toBe(false)
  })
  it('opens the Venmo app on a phone and the https link on a computer', () => {
    const link = buildPayLink('venmo', 'maya-rios', 4250, 'USD', note)!
    expect(payOpening(link, { native: true })).toEqual({ url: link.appUrl, fallback: link.webUrl, sameTab: false })
    expect(payOpening(link, { native: false, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' })).toEqual({ url: link.appUrl, fallback: link.url, sameTab: true })
    expect(payOpening(link, { native: false, userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' }).url).toBe(link.appUrl)
    expect(payOpening(link, { native: false, userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)' })).toEqual({ url: link.url, fallback: null, sameTab: false })
    expect(payOpening(link, { native: false, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toEqual({ url: link.url, fallback: null, sameTab: false })
    const paypal = buildPayLink('paypal', 'mayarios', 4250, 'USD')!
    expect(payOpening(paypal, { native: true })).toEqual({ url: paypal.url, fallback: null, sameTab: false })
  })
  it('builds PayPal.me and Cash App links, which carry no note', () => {
    expect(buildPayLink('paypal', 'mayarios', 4250, 'USD', note)).toMatchObject({ provider: 'paypal', amount: '42.50', noteIncluded: false, url: 'https://paypal.me/mayarios/42.50USD', appUrl: null })
    expect(buildPayLink('cashapp', 'mayarios', 4250, 'USD', note)).toMatchObject({ provider: 'cashapp', amount: '42.50', noteIncluded: false, url: 'https://cash.app/$mayarios/42.50', appUrl: null })
  })
  it('is USD only for Venmo and Cash App; PayPal takes the currency code', () => {
    expect(providerSupports('venmo', 'EUR')).toBe(false)
    expect(providerSupports('cashapp', 'GBP')).toBe(false)
    expect(providerSupports('zelle', 'USD')).toBe(true)
    expect(providerSupports('zelle', 'EUR')).toBe(false)
    expect(buildPayLink('zelle', 'maya@example.com', 1000, 'USD')).toBeNull()
    expect(providerSupports('paypal', 'eur')).toBe(true)
    expect(buildPayLink('venmo', 'maya-rios', 1000, 'EUR')).toBeNull()
    expect(buildPayLink('cashapp', 'mayarios', 1000, 'EUR')).toBeNull()
    expect(buildPayLink('paypal', 'mayarios', 1000, 'EUR')!.url).toBe('https://paypal.me/mayarios/10.00EUR')
    expect(buildPayLink('paypal', 'mayarios', 500, 'JPY')!.url).toBe('https://paypal.me/mayarios/500JPY')
  })
  it('returns nothing without a handle or an amount', () => {
    expect(buildPayLink('venmo', null, 1000, 'USD')).toBeNull()
    expect(buildPayLink('venmo', '', 1000, 'USD')).toBeNull()
    expect(buildPayLink('venmo', 'maya-rios', 0, 'USD')).toBeNull()
    expect(buildPayLink('venmo', 'maya-rios', -5, 'USD')).toBeNull()
    expect(payLinksFor(null, 1000, 'USD')).toEqual([])
  })
  it('lists the links the payee can take, Venmo first', () => {
    expect(payLinksFor({ cashapp: 'mayarios', venmo: 'maya-rios' }, 1000, 'USD').map((l) => l.provider)).toEqual(['venmo', 'cashapp'])
    expect(payLinksFor({ cashapp: 'mayarios', venmo: 'maya-rios', paypal: 'mayarios' }, 1000, 'EUR').map((l) => l.provider)).toEqual(['paypal'])
  })
  it('keeps the note short', () => {
    expect(payNote('')).toBe('Divvy')
    expect(payNote('x'.repeat(200)).length).toBe('Divvy: '.length + 60)
    const cut = payNote(`${'a'.repeat(59)}🏠extra`)
    expect(cut).toBe(`Divvy: ${'a'.repeat(59)}🏠`)
    expect(() => buildPayLink('venmo', 'maya-rios', 100, 'USD', cut)).not.toThrow()
    expect(new URL(buildPayLink('venmo', 'maya-rios', 100, 'USD', cut)!.url).searchParams.get('note')).toBe(cut)
  })
})
