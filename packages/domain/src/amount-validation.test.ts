import { describe, expect, it } from 'vitest'
import { MAX_SPLIT_ROWS } from './allocate.ts'
import { assertRate, assertSplitSize, computeShares, convertMinor, settleItemizedBill, sharesFromItems, splitFromStored, splitToStored, type SplitSpec } from './index.ts'

const people = (count: number) => Array.from({ length: count }, (_, i) => `p${i}`)
const bill = (items: unknown) => sharesFromItems({ items: items as never, taxMinor: 0, tipMinor: 0, discountMinor: 0 })
const item = (extra: object = {}) => ({ label: 'Pizza', minor: 1000, participantIds: ['a', 'b'], ...extra })
const badSplit = expect.objectContaining({ code: 'BAD_SPLIT' })

describe('exchange rates', () => {
  it('refuses zero however it is written', () => {
    for (const zero of ['00', '000', '00.0', '000.000', ' 00.00 ']) {
      expect(() => assertRate(zero), zero).toThrow(expect.objectContaining({ code: 'BAD_RATE', message: 'Exchange rate must be a positive decimal' }))
    }
    expect(assertRate('01.50')).toBe('01.50')
    expect(assertRate('0.000000000001')).toBe('0.000000000001')
  })

  it('refuses a rate padded with leading zeros', () => {
    expect(() => assertRate(`${'0'.repeat(1000)}1`)).toThrow(expect.objectContaining({ code: 'BAD_RATE' }))
    expect(() => assertRate(`${'0'.repeat(40)}1`)).toThrow(expect.objectContaining({ code: 'BAD_RATE' }))
    expect(assertRate('123456.123456789012')).toBe('123456.123456789012')
  })

  it('still converts with a zero rate saved before the check', () => {
    expect(convertMinor(1000, 'EUR', '00', 'USD')).toBe(0)
  })
})

describe('stored splits', () => {
  it('keeps only the known keys of each method', () => {
    const specs: SplitSpec[] = [
      { type: 'exact', amounts: [{ participantId: 'a', minor: 600 }, { participantId: 'b', minor: 400 }] },
      { type: 'percent', parts: [{ participantId: 'a', bps: 6000 }, { participantId: 'b', bps: 4000 }] },
      { type: 'percent', parts: [{ participantId: 'a', bps: 6000, minor: 600 }, { participantId: 'b', bps: 4000, minor: 400 }] },
      { type: 'shares', parts: [{ participantId: 'a', weight: 3 }, { participantId: 'b', weight: 2 }] },
      { type: 'adjust', parts: [{ participantId: 'a', minor: 100 }, { participantId: 'b', minor: -100 }] },
    ]
    for (const spec of specs) {
      const key = spec.type === 'exact' ? 'amounts' : 'parts'
      const rows = (spec as unknown as Record<string, object[]>)[key]!
      const padded = { type: spec.type, junk: 'x', [key]: rows.map((row) => ({ junk: 'x'.repeat(100), name: 'Ann', ...row })) } as unknown as SplitSpec
      computeShares(1000, padded)
      const stored = splitToStored(padded)
      expect(stored, spec.type).toStrictEqual({ method: spec.type, inputs: { [key]: rows } })
      expect(splitFromStored(stored.method, JSON.stringify(stored.inputs))).toEqual(spec)
    }
    const blank = { type: 'percent', parts: [{ participantId: 'a', bps: 10_000, minor: null }] } as unknown as SplitSpec
    expect(splitToStored(blank).inputs).toStrictEqual({ parts: [{ participantId: 'a', bps: 10_000 }] })
  })

  it('limits how many people one split can list', () => {
    const specs = (ids: string[]): SplitSpec[] => [
      { type: 'equal', participantIds: ids },
      { type: 'exact', amounts: ids.map((participantId, i) => ({ participantId, minor: i === 0 ? 1000 : 0 })) },
      { type: 'percent', parts: ids.map((participantId, i) => ({ participantId, bps: i === 0 ? 10_000 : 0 })) },
      { type: 'shares', parts: ids.map((participantId) => ({ participantId, weight: 1 })) },
      { type: 'adjust', parts: ids.map((participantId) => ({ participantId, minor: 0 })) },
    ]
    for (const spec of specs(people(MAX_SPLIT_ROWS))) expect(() => assertSplitSize(spec), spec.type).not.toThrow()
    for (const spec of specs(people(MAX_SPLIT_ROWS + 1))) expect(() => assertSplitSize(spec), spec.type).toThrow(`at most ${MAX_SPLIT_ROWS} people`)
    // Malformed splits are left for computeShares to explain.
    for (const junk of [null, 'equal', { type: 'equal' }, { type: 'exact', amounts: 'x' }]) expect(() => assertSplitSize(junk)).not.toThrow()
  })
})

describe('itemized bills', () => {
  it('limits item names, item counts and the people on them', () => {
    expect(bill([item({ label: 'x'.repeat(100) })]).totalMinor).toBe(1000)
    expect(() => bill([item({ label: 'x'.repeat(101) })])).toThrow(badSplit)
    expect(bill(Array.from({ length: 100 }, () => item())).totalMinor).toBe(100_000)
    expect(() => bill(Array.from({ length: 101 }, () => item()))).toThrow(badSplit)
    expect(() => bill([item({ participantIds: people(MAX_SPLIT_ROWS + 1) })])).toThrow(badSplit)
    const everyone = people(MAX_SPLIT_ROWS + 1)
    const spread = [item({ participantIds: everyone.slice(0, 300) }), item({ participantIds: everyone.slice(300) })]
    expect(() => bill(spread)).toThrow(badSplit)
    expect(() => settleItemizedBill({ items: spread, taxMinor: 0, tipMinor: 0, discountMinor: 0, originalCurrency: 'EUR', groupCurrency: 'USD', rate: '1.1' })).toThrow(badSplit)
  })

  it('refuses malformed items with a validation error', () => {
    for (const items of ['abc', {}, 5, { length: 2 }, [null], ['Pizza'], [{ minor: 5 }], [item({ label: 5 })], [item({ label: null })], [item({ label: ['Pizza'] })],
      [item({ participantIds: 'ab' })], [item({ participantIds: undefined })], [item({ participantIds: { length: 1 } })], [item({ participantIds: [5] })], [item({ participantIds: [{ id: 'a' }] })]]) {
      expect(() => bill(items), JSON.stringify(items)).toThrow(badSplit)
    }
    expect(() => bill([item({ minor: '1000' })])).toThrow(expect.objectContaining({ code: 'BAD_AMOUNT' }))
  })
})
