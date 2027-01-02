import { describe, expect, it } from 'vitest'
import type { SplitMethod, SplitSpec } from '@divvy/domain'
import { adjustTyped, draftFromSpec, evaluate, newDraft, switchMethod, toggleAdjustSign, type Draft } from './split'

// Audit C5: an Adjust split remembers who is in it.

const ids = ['alex', 'bob', 'cara', 'dan']
const ev = (draft: Draft, amount: string, payer: string | null = 'alex') => evaluate(draft, ids, amount, 'USD', payer)
const tab = (draft: Draft, to: SplitMethod, amount: string, payer: string | null = 'alex') => switchMethod(draft, to, ids, amount, 'USD', payer)
const who = (draft: Draft, amount: string) => {
  const spec = ev(draft, amount).spec
  expect(spec?.type).toBe('adjust')
  return (spec as Extract<SplitSpec, { type: 'adjust' }>).parts.map((p) => p.participantId)
}
const cell = (draft: Draft, id: string, value: string): Draft => ({ ...draft, adjust: { ...draft.adjust, [id]: value } })
const without = (...out: string[]): Draft => ({ ...newDraft(ids), included: Object.fromEntries(ids.map((id) => [id, !out.includes(id)])) })
const stored: SplitSpec = { type: 'adjust', parts: [{ participantId: 'alex', minor: 0 }, { participantId: 'bob', minor: 1500 }, { participantId: 'cara', minor: 0 }] }

describe('reopening a stored Adjust split', () => {
  it('keeps only the stored participants and shows the others at 0', () => {
    const draft = draftFromSpec(stored, ids, 'USD')
    const out = ev(draft, '90')
    expect(out.ok).toBe(true)
    expect(out.spec).toEqual(stored)
    expect(out.results).toEqual({ alex: 2500, bob: 4000, cara: 2500, dan: 0 })
    expect(out.bar.left).toBe('$75.00 split 3 ways + $15.00')
    expect(ev(draft, '120').results).toEqual({ alex: 3500, bob: 5000, cara: 3500, dan: 0 })
  })
  it('brings an excluded member in when something is typed in their cell', () => {
    const draft = draftFromSpec(stored, ids, 'USD')
    for (const typed of ['0', '0.00', '5', '-5', '.5']) {
      expect(who(cell(draft, 'dan', adjustTyped('', typed)), '90'), typed).toEqual(ids)
    }
    const joined = cell(draft, 'dan', adjustTyped('', '5'))
    expect(ev(joined, '100').results).toEqual({ alex: 2000, bob: 3500, cara: 2000, dan: 2500 })
    expect(ev(joined, '100').bar.left).toBe('$80.00 split 4 ways + $20.00')
    // clearing that cell again leaves them out
    expect(who(cell(joined, 'dan', adjustTyped('+5', '')), '90')).toEqual(['alex', 'bob', 'cara'])
  })
  it('brings an excluded member in when their sign is toggled', () => {
    const draft = cell(draftFromSpec(stored, ids, 'USD'), 'dan', toggleAdjustSign(''))
    expect(who(draft, '95')).toEqual(ids)
    expect(ev(draft, '95').results.dan).toBe(2000)
    expect(who(cell(draft, 'dan', toggleAdjustSign('-')), '95')).toEqual(ids)
  })
  it('keeps a stored participant whose cell is cleared', () => {
    const draft = cell(draftFromSpec(stored, ids, 'USD'), 'bob', '')
    expect(ev(draft, '90').results).toEqual({ alex: 3000, bob: 3000, cara: 3000, dan: 0 })
  })
  it('survives a round trip through other methods', () => {
    const draft = draftFromSpec(stored, ids, 'USD')
    for (const via of ['equal', 'exact', 'percent', 'shares'] as SplitMethod[]) {
      expect(ev(tab(tab(draft, via, '90'), 'adjust', '90'), '90').spec, via).toEqual(stored)
    }
  })
  it('asks for someone when none of the stored participants is known', () => {
    const draft = draftFromSpec({ type: 'adjust', parts: [{ participantId: 'gone', minor: 0 }] }, ids, 'USD')
    const out = ev(draft, '90')
    expect(out.ok).toBe(false)
    expect(out.bar.left).toBe('No one is included')
    expect(ev(cell(draft, 'bob', '+'), '90').results).toEqual({ alex: 0, bob: 9000, cara: 0, dan: 0 })
  })
})

describe('new Adjust drafts', () => {
  it('include everyone', () => {
    expect(who({ ...newDraft(ids), method: 'adjust' }, '40')).toEqual(ids)
    expect(who(tab(newDraft(ids), 'adjust', '40'), '40')).toEqual(ids)
    expect(who(tab(newDraft(ids), 'adjust', ''), '40')).toEqual(ids)
    expect(who(tab(draftFromSpec(null, ids, 'USD'), 'adjust', '40'), '40')).toEqual(ids)
  })
})

describe('carrying exclusions into Adjust', () => {
  it('from Equal, and they hold when the total changes', () => {
    const draft = tab(without('dan'), 'adjust', '30')
    expect(draft.adjust).toEqual({ alex: '', bob: '', cara: '', dan: '' })
    expect(ev(draft, '30').results).toEqual({ alex: 1000, bob: 1000, cara: 1000, dan: 0 })
    expect(ev(draft, '60').results).toEqual({ alex: 2000, bob: 2000, cara: 2000, dan: 0 })
    expect(ev(draft, '15').results).toEqual({ alex: 500, bob: 500, cara: 500, dan: 0 })
  })
  it('from Equal before an amount is typed', () => {
    const draft = tab(without('bob', 'dan'), 'adjust', '')
    expect(ev(draft, '30').results).toEqual({ alex: 1500, bob: 0, cara: 1500, dan: 0 })
    for (const via of ['exact', 'percent', 'shares'] as SplitMethod[]) {
      expect(who(tab(tab(without('bob', 'dan'), via, ''), 'adjust', ''), '30'), via).toEqual(['alex', 'cara'])
    }
  })
  it('from a complete % or Shares split before an amount is typed', () => {
    const shares: Draft = { ...newDraft(ids), method: 'shares', shares: { alex: 2, bob: 0, cara: 1, dan: 1 } }
    const pct: Draft = { ...newDraft(ids), method: 'percent', percent: { alex: '50', bob: '', cara: '30', dan: '20' } }
    for (const source of [shares, pct]) expect(who(tab(source, 'adjust', ''), '30'), source.method).toEqual(['alex', 'cara', 'dan'])
    // a half-typed split says nothing about who is out
    const half: Draft = { ...pct, percent: { alex: '50', bob: '', cara: '', dan: '' } }
    expect(who(tab(half, 'adjust', ''), '30')).toEqual(ids)
    const partial: Draft = { ...newDraft(ids), method: 'exact', exact: { alex: '5', bob: '', cara: '', dan: '' } }
    expect(who(tab(partial, 'adjust', ''), '30')).toEqual(ids)
  })
  it('from Exact, % and Shares', () => {
    const sources: Draft[] = [
      { ...newDraft(ids), method: 'exact', exact: { alex: '50', bob: '', cara: '30', dan: '20' } },
      { ...newDraft(ids), method: 'percent', percent: { alex: '50', bob: '', cara: '30', dan: '20' } },
      { ...newDraft(ids), method: 'shares', shares: { alex: 5, bob: 0, cara: 3, dan: 2 } },
    ]
    for (const source of sources) {
      const draft = tab(source, 'adjust', '100')
      expect(ev(draft, '100').results, source.method).toEqual({ alex: 5000, bob: 0, cara: 3000, dan: 2000 })
      expect(ev(draft, '130').results, source.method).toEqual({ alex: 6000, bob: 0, cara: 4000, dan: 3000 })
    }
  })
  it('reproduces odd cents among the people kept', () => {
    for (const payer of ['alex', 'cara', 'dan', null]) for (const amount of ['0.01', '0.02', '10', '10.01', '99.99']) {
      const source = without('dan')
      const want = ev(source, amount, payer).results
      const draft = tab(source, 'adjust', amount, payer)
      expect(ev(draft, amount, payer).results).toEqual({ ...want, dan: 0 })
    }
    const exact: Draft = { ...newDraft(ids), method: 'exact', exact: { alex: '3.33', bob: '3.34', cara: '', dan: '3.34' } }
    expect(ev(tab(exact, 'adjust', '10.01'), '10.01').results).toEqual({ alex: 333, bob: 334, cara: 0, dan: 334 })
  })
  it('drops an earlier exclusion once that person is included again', () => {
    for (const amount of ['', '40']) {
      const first = tab(without('dan'), 'adjust', amount)
      const back = tab(first, 'equal', amount)
      const all = tab({ ...back, included: { ...back.included, dan: true } }, 'adjust', amount)
      expect(who(all, '40')).toEqual(ids)
    }
  })
  it('an exclusion wins over an adjustment typed earlier for that person', () => {
    const typed = cell(tab(newDraft(ids), 'adjust', ''), 'dan', '+5')
    const equal = tab(typed, 'equal', '')
    const draft = tab({ ...equal, included: { ...equal.included, dan: false } }, 'adjust', '')
    expect(who(draft, '30')).toEqual(['alex', 'bob', 'cara'])
  })
  it('with nobody included in Equal, Adjust still opens with everyone', () => {
    expect(who(tab(without(...ids), 'adjust', '40'), '40')).toEqual(ids)
  })
})

describe('a share that only rounded to 0 is not an exclusion', () => {
  const sources: Draft[] = [
    newDraft(ids),
    { ...newDraft(ids), method: 'shares', shares: { alex: 1, bob: 1, cara: 1, dan: 1 } },
    { ...newDraft(ids), method: 'percent', percent: { alex: '25', bob: '25', cara: '25', dan: '25' } },
  ]
  it('switching straight to Adjust', () => {
    for (const source of sources) {
      const draft = tab(source, 'adjust', '0.02')
      expect(ev(draft, '0.02').results, source.method).toEqual({ alex: 1, bob: 1, cara: 0, dan: 0 })
      expect(ev(draft, '40').results, source.method).toEqual({ alex: 1000, bob: 1000, cara: 1000, dan: 1000 })
    }
  })
  it('for an uneven split too', () => {
    const source: Draft = { ...newDraft(ids), method: 'shares', shares: { alex: 10, bob: 10, cara: 1, dan: 0 } }
    const want = ev(source, '0.10').results
    expect(want.cara).toBe(0)
    const draft = tab(source, 'adjust', '0.10')
    expect(ev(draft, '0.10').results).toEqual({ ...want, dan: 0 })
    expect(who(draft, '0.10')).toEqual(['alex', 'bob', 'cara'])
  })
  it('passing through other methods on the way', () => {
    const source = without('dan')
    for (const via of [['exact'], ['percent'], ['shares'], ['exact', 'percent', 'shares'], ['shares', 'exact']] as SplitMethod[][]) {
      const draft = [...via, 'adjust' as const].reduce((d, to) => tab(d, to, '0.01'), source)
      expect(ev(draft, '30').results, via.join('>')).toEqual({ alex: 1000, bob: 1000, cara: 1000, dan: 0 })
    }
    const shares: Draft = { ...newDraft(ids), method: 'shares', shares: { alex: 1, bob: 1, cara: 1, dan: 0 } }
    const draft = tab(tab(shares, 'equal', '0.01'), 'adjust', '0.01')
    expect(ev(draft, '30').results).toEqual({ alex: 1000, bob: 1000, cara: 1000, dan: 0 })
  })
})
