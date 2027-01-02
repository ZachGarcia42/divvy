import { describe, expect, it } from 'vitest'
import { assertHandle, buildPayLink, checkHandle, normalizeZelle, payLinksFor, zelleDisplay, type PayProvider } from './index.ts'

const ok = (value: string) => ({ ok: true, value })

describe('pasted payment links', () => {
  it('refuses a link that belongs to another app', () => {
    const cases: [PayProvider, string][] = [
      ['paypal', 'https://venmo.com/u/mayarios'],
      ['paypal', 'https://venmo.com/mayarios'],
      ['paypal', 'https://cash.app/$mayarios'],
      ['paypal', 'cash.app/mayarios'],
      ['venmo', 'https://paypal.me/mayarios'],
      ['venmo', 'https://www.paypal.com/paypalme/mayarios'],
      ['venmo', 'https://cash.app/mayarios'],
      ['cashapp', 'paypal.me/mayarios'],
      ['cashapp', 'https://venmo.com/mayarios'],
      ['zelle', 'https://venmo.com/4155550134'],
    ]
    for (const [provider, link] of cases) expect(checkHandle(provider, link).ok, `${provider} ${link}`).toBe(false)
  })

  it('reads the recipient out of every link Divvy builds', () => {
    const venmo = buildPayLink('venmo', 'maya-rios', 4250, 'USD', 'Divvy: Tahoe & co')!
    expect(checkHandle('venmo', venmo.url)).toEqual(ok('maya-rios'))
    expect(checkHandle('venmo', venmo.webUrl)).toEqual(ok('maya-rios'))
    expect(checkHandle('venmo', venmo.appUrl)).toEqual(ok('maya-rios'))
    expect(checkHandle('venmo', 'https://account.venmo.com/pay?txn=pay&recipients=%2Cmaya-rios&amount=5.00')).toEqual(ok('maya-rios'))
    expect(checkHandle('paypal', buildPayLink('paypal', 'mayarios', 4250, 'EUR')!.url)).toEqual(ok('mayarios'))
    expect(checkHandle('paypal', buildPayLink('paypal', 'mayarios', 500, 'JPY')!.url)).toEqual(ok('mayarios'))
    expect(checkHandle('cashapp', buildPayLink('cashapp', 'mayarios', 4250, 'USD')!.url)).toEqual(ok('mayarios'))
  })

  it('keeps accepting ordinary profile links', () => {
    expect(checkHandle('venmo', 'venmo.com/maya-rios/')).toEqual(ok('maya-rios'))
    expect(checkHandle('venmo', 'HTTPS://WWW.VENMO.COM/U/maya-rios#top')).toEqual(ok('maya-rios'))
    expect(checkHandle('paypal', 'https://www.paypal.me/mayarios/20usd?locale.x=en_US')).toEqual(ok('mayarios'))
    expect(checkHandle('cashapp', 'https://cash.app/%24mayarios')).toEqual(ok('mayarios'))
  })

  it('refuses pages on the same site that are not a profile', () => {
    const cases: [PayProvider, string][] = [
      ['venmo', 'https://venmo.com/account/sign-in'],
      ['venmo', 'https://account.venmo.com/settings/profile'],
      ['venmo', 'https://venmo.com/u/maya-rios/extra'],
      ['venmo', 'https://venmo.com/u/'],
      ['venmo', 'https://account.venmo.com/payment-link?txn=pay&amount=5'],
      ['venmo', 'https://account.venmo.com/payment-link?recipients=maya-rios,leo-park'],
      ['venmo', 'https://account.venmo.com/payment-link?recipients=maya-rios&recipients=leo-park'],
      ['venmo', 'https://account.venmo.com/payment-link#?recipients=maya-rios'],
      ['paypal', 'https://paypal.me/pools/c/abc'],
      ['paypal', 'https://www.paypal.com/paypalme/mayarios/friends'],
      ['paypal', 'https://www.paypal.me/'],
      ['cashapp', 'https://cash.app/login'],
      ['cashapp', 'https://cash.app/app/ABC'],
      ['cashapp', 'https://cash.app/$mayarios/extra'],
    ]
    for (const [provider, link] of cases) expect(checkHandle(provider, link).ok, `${provider} ${link}`).toBe(false)
  })
})

describe('Zelle phone numbers', () => {
  it('needs +1 when the number starts with a plus', () => {
    for (const foreign of ['+45 32 12 34 56', '+47 22 34 56 78', '+65 9123 4567', '(+45) 3212 3456', '+415 555 0134']) {
      expect(normalizeZelle(foreign), foreign).toBeNull()
      expect(checkHandle('zelle', foreign).ok, foreign).toBe(false)
    }
    for (const us of ['+1 415 555 0134', '+14155550134', '(+1) 415-555-0134', '1-415-555-0134', '(415) 555-0134', '415\u2013555\u20130134', '\u202A+1 (415) 555-0134\u202C']) {
      expect(normalizeZelle(us), us).toBe('4155550134')
    }
  })

  it('refuses a number mixed with letters', () => {
    for (const bad of ['call me 4155550134', 'maya4155550134gmail.com', '(415) 555-0134 ext']) expect(normalizeZelle(bad), bad).toBeNull()
    expect(normalizeZelle('+maya@example.com')).toBe('+maya@example.com')
  })
})

describe('handles saved before these checks', () => {
  it('still render and can be saved again unchanged', () => {
    const stored = { venmo: 'payment-link', paypal: 'u', cashapp: 'login', zelle: '4532123456' }
    for (const [provider, handle] of Object.entries(stored) as [PayProvider, string][]) {
      expect(checkHandle(provider, handle)).toEqual(ok(handle))
      expect(assertHandle(provider, handle)).toBe(handle)
    }
    expect(payLinksFor(stored, 1000, 'USD').map((link) => link.handle)).toEqual(['payment-link', 'u', 'login'])
    expect(zelleDisplay(stored.zelle)).toBe('(453) 212-3456')
    expect(checkHandle('zelle', zelleDisplay(stored.zelle))).toEqual(ok(stored.zelle))
    expect(checkHandle('zelle', 'maya@example.com')).toEqual(ok('maya@example.com'))
  })
})
