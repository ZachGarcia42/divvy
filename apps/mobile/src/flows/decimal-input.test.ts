import { describe, expect, it } from 'vitest'
import { assertRate } from '@divvy/domain'
import { manualRateOrNull, sheetMoney } from './fx'
import { adjustTyped, amountTooLarge, evaluate, METHODS, newDraft, parsePercentBps, sanitizeAmountText, switchMethod } from './split'

const ids = ['you', 'maya']
const ev = (amount: string, currency = 'EUR') => evaluate(newDraft(ids), ids, amount, currency, 'you')
const total = (amount: string, currency = 'EUR') => {
  const r = ev(amount, currency)
  return r.ok ? Object.values(r.results).reduce((a, b) => a + b, 0) : null
}
const barText = (amount: string, currency = 'EUR') => { const { bar } = ev(amount, currency); return `${bar.left} ${bar.right}` }
/** Key by key, the way the Exact field feeds each keystroke back through the sanitizer. */
const typeKeys = (keys: string, exp = 2, start = '') => [...keys].reduce((shown, ch) => sanitizeAmountText(shown + ch, exp), start)

describe('typed decimals in the main amount', () => {
  it.each([
    ['12,50', 1250], ['12,5', 1250], ['.5', 50], ['.50', 50], [',5', 50], ['5.', 500], ['5,', 500], [' 7,25 ', 725], ['1234,56', 123456],
  ])('reads %s', (text, minor) => {
    expect(sheetMoney(text, 'EUR', 'EUR', null)).toEqual({ original: minor, converted: minor, error: null })
    expect(total(text)).toBe(minor)
  })

  it('reads them in a foreign amount too', () => {
    expect(sheetMoney('12,50', 'EUR', 'USD', '2')).toEqual({ original: 1250, converted: 2500, error: null })
    expect(sheetMoney('500.', 'JPY', 'USD', '0.01')).toEqual({ original: 500, converted: 500, error: null })
  })

  it('keeps thousands commas', () => {
    expect(total('1,000')).toBe(100000)
    expect(total('12,500')).toBe(1250000)
    expect(total('1,000.50')).toBe(100050)
    expect(total('1,000.')).toBe(100000)
    expect(total('15,000', 'JPY')).toBe(15000)
    expect(sheetMoney('1,000,000', 'JPY', 'USD', null).original).toBe(1000000)
  })

  it('never reads a leading zero as thousands', () => {
    expect(total('0,500')).toBeNull()
    expect(sheetMoney('0,500', 'EUR', 'EUR', null).error).toBe('EUR uses 2 decimal places')
    expect(total('0,500.00')).toBeNull()
    expect(total('0,500', 'KWD')).toBe(500)
  })

  it('still reports the cap and carries the split', () => {
    expect(amountTooLarge('100000,01', 'EUR')).toBe(true)
    expect(ev('100001,').cta).toBe('Lower the amount')
    expect(switchMethod(newDraft(ids), 'exact', ids, '12,50', 'EUR', 'you').exact).toEqual({ you: '6.25', maya: '6.25' })
  })
})

describe('typed decimals in percents and rates', () => {
  it('reads percents', () => {
    expect(parsePercentBps('33,5')).toBe(3350)
    expect(parsePercentBps('33,33 %')).toBe(3333)
    expect(parsePercentBps('.5')).toBe(50)
    expect(parsePercentBps(',5')).toBe(50)
    expect(parsePercentBps('5.')).toBe(500)
    for (const bad of ['.', ',', '1,234', '1,2,3', '1.2,3', '-1,5']) expect(parsePercentBps(bad), bad).toBeNull()
    const draft = { ...newDraft(ids), method: 'percent' as const, percent: { you: '33,5', maya: '66,5' } }
    expect(evaluate(draft, ids, '100', 'EUR', 'you').results).toEqual({ you: 3350, maya: 6650 })
  })

  it('returns a rate in the dot form the server accepts', () => {
    for (const [typed, rate] of [['0,92', '0.92'], ['.92', '0.92'], [',92', '0.92'], ['5.', '5'], ['5,', '5'], ['1,125', '1.125'], [' 1,08 ', '1.08']]) {
      expect(manualRateOrNull(typed!), typed).toBe(rate)
      expect(assertRate(manualRateOrNull(typed!))).toBe(rate)
    }
    for (const bad of ['.', ',', '0,', ',0', '0,00', '1,2,3', '1.234,5', '-1,5']) expect(manualRateOrNull(bad), bad).toBeNull()
    expect(() => assertRate('0,92')).toThrow()
  })
})

describe('explaining an amount that cannot be used', () => {
  it('says why in the bar', () => {
    const r = ev('12.345')
    expect(r).toMatchObject({ ok: false, spec: null, amountBad: true, bar: { tone: 'bad' } })
    expect(barText('12.345')).toContain('EUR uses 2 decimal places')
    expect(barText('10.5', 'JPY')).toContain('JPY uses 0 decimal places')
    for (const bad of ['abc', '1..5', '1,2,3', '$5']) {
      expect(ev(bad), bad).toMatchObject({ ok: false, amountBad: true, bar: { tone: 'bad' } })
      expect(ev(bad).bar.left).not.toMatch(/included/)
    }
  })

  it('says why in every split method', () => {
    for (const method of METHODS) {
      expect(evaluate({ ...newDraft(ids), method }, ids, '1.999', 'EUR', 'you').bar.left, method).toContain('EUR uses 2 decimal places')
    }
  })

  it('stays quiet while the amount is on its way', () => {
    for (const partial of ['', '  ', '0', '00', '0.', '0.0', '0.00', '.', '.0', ',', '0,', '0,0', ',0']) {
      expect(ev(partial), partial).toMatchObject({ ok: false, cta: 'Enter an amount', bar: { tone: 'idle', left: '2 people included' } })
    }
  })

  it('explains a foreign amount that converts to zero', () => {
    const r = sheetMoney('50', 'IDR', 'USD', '0.00006')
    expect(r.converted).toBeNull()
    expect(r.error).toContain('$0.00')
    expect(sheetMoney('0.01', 'USD', 'JPY', '0.1').error).toContain('¥0')
    expect(sheetMoney('100', 'IDR', 'USD', '0.00006')).toEqual({ original: 10000, converted: 1, error: null })
  })
})

describe('pasted amounts in a split cell', () => {
  it.each([
    ['$1,250', 2, '1250'],
    ['1,250€', 2, '1250'],
    ['1,250 €', 2, '1250'],
    ['CA$1,234.56', 2, '1234.56'],
    ['₩15,000', 0, '15000'],
    ['1.234,56', 2, '1234.56'],
    ['€ 1.234,56', 2, '1234.56'],
    ['1.234.567,8 €', 2, '1234567.8'],
    ['1.500.000', 2, '1500000'],
    ['1.500.000', 0, '1500000'],
    ['12.000', 0, '12000'],
    ['¥12.000', 0, '12000'],
    ['0,500', 2, '0.50'],
    ['Rs. 500', 2, '500'],
    ['Rs.1,500', 2, '1500'],
    ['1,250 kr.', 2, '1250'],
    ['€12,50', 2, '12.50'],
    ['$.50', 2, '.50'],
    ['1 234,56 €', 2, '1234.56'],
    ['$1,250.00', 2, '1250.00'],
  ])('%s with %i decimals is %s', (pasted, exp, want) => {
    expect(sanitizeAmountText(pasted, exp)).toBe(want)
  })

  it('works in an Adjust cell', () => {
    expect(adjustTyped('', '-$1,250')).toBe('-1250')
    expect(adjustTyped('', '1.234,56')).toBe('+1234.56')
  })

  it('leaves key-by-key typing alone', () => {
    expect(typeKeys('12.345')).toBe('12.34')
    expect(typeKeys('12,50')).toBe('12.50')
    expect(typeKeys('.5')).toBe('.5')
    expect(typeKeys(',5')).toBe('.5')
    expect(typeKeys('5.')).toBe('5.')
    expect(typeKeys('5,')).toBe('5.')
    expect(typeKeys('1.2.3')).toBe('1.23')
    expect(typeKeys('12.', 0)).toBe('12')
    expect(typeKeys('12,000', 0)).toBe('12000')
    expect(typeKeys('1.2345', 3)).toBe('1.234')
    // a stray key in a filled cell changes nothing
    for (const stray of ['12.50.', '12.50,', '12.5,0', '12.5.0', '12.50a', 'a12.50', '12.5a0']) expect(sanitizeAmountText(stray), stray).toBe('12.50')
    expect(sanitizeAmountText('1.234,', 3)).toBe('1.234')
    expect(sanitizeAmountText('1.234.', 3)).toBe('1.234')
  })
})
