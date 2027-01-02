// Design v2 split editor: pure state + validation for the "+ Add expense" sheet (kept out of the UI so it is unit-tested).
// The server is the authority (it re-validates and refuses a split that does not add up); this mirrors it live.
import { allocateByWeights, computeShares, exponentOf, formatMoney, LedgerError, maxExpenseMinor, parseMajor, type SplitMethod, type SplitSpec } from '@divvy/domain'

export const METHOD_LABELS: Record<SplitMethod, string> = { equal: 'Equal', exact: 'Exact', percent: '%', shares: 'Shares', adjust: 'Adjust' }
export const METHODS: SplitMethod[] = ['equal', 'exact', 'percent', 'shares', 'adjust']

export type Draft = {
  method: SplitMethod
  included: Record<string, boolean>
  exact: Record<string, string>
  percent: Record<string, string>
  shares: Record<string, number>
  adjust: Record<string, string>
  /**
   * The exact cents a % split was switched over from. While the percents and the amount still match, they are
   * what the split computes to (and what is sent), so Exact 2.51/3.50/2.50/1.50 comes back as the same cents.
   */
  percentCarry?: { total: number; bps: Record<string, number>; minors: Record<string, number> }
  /**
   * The split behind tidy Shares `weights` that cannot reproduce it. While those weights are unchanged, the `source`
   * weights are what is sent: the cents it was switched from (only at that `total`), or the oversized weights of a
   * reopened split. A reopened split comes without its amount, so `total` is null and its weights hold at any amount.
   */
  sharesCarry?: { total: number | null; weights: Record<string, number>; source: Record<string, number> }
  /**
   * Where a run of method switches started. While nothing was typed in the methods passed through (and the amount is the
   * same), switching back to `origin` restores exactly what was typed there instead of recomputing it.
   */
  trail?: { origin: SplitMethod; at: SplitMethod; amount: string; slice: string }
}

export type Bar = { tone: 'ok' | 'bad' | 'idle'; left: string; right: string }
export type Evaluation = {
  ok: boolean
  /** Minor units per person (empty when the split cannot be computed yet). */
  results: Record<string, number>
  bar: Bar
  /** What goes to the API; null while invalid. */
  spec: SplitSpec | null
  /** Label for the bottom button. */
  cta: string
  /** The problem is the main amount (over the cap), not a per-person field. */
  amountBad?: boolean
}

export function majorString(minor: number, currency: string) {
  const exp = exponentOf(currency)
  const scale = 10 ** exp
  const abs = Math.abs(minor)
  const fraction = exp === 0 ? '' : `.${String(abs % scale).padStart(exp, '0')}`
  return `${minor < 0 ? '-' : ''}${Math.floor(abs / scale)}${fraction}`
}

/** `majorString` with thousands separators, for showing an amount at rest: 4886224 → "48,862.24". */
export function groupedMajor(minor: number, currency: string) {
  const [whole = '', fraction] = majorString(minor, currency).split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fraction === undefined ? grouped : `${grouped}.${fraction}`
}

const blank = (ids: string[], value: string) => Object.fromEntries(ids.map((id) => [id, value]))

/** Equal by default, everyone included. */
export function newDraft(memberIds: string[]): Draft {
  return {
    method: 'equal',
    included: Object.fromEntries(memberIds.map((id) => [id, true])),
    exact: blank(memberIds, ''),
    percent: blank(memberIds, ''),
    shares: Object.fromEntries(memberIds.map((id) => [id, 1])),
    adjust: blank(memberIds, ''),
  }
}

/** A share or adjustment: blank is 0, a leading + or - is allowed when `signed`. Throws on junk. */
export function parseAmountText(input: string, currency: string, signed: boolean): number {
  let text = input.trim()
  if (!text) return 0
  let sign = 1
  if (signed && /^[+\-−]/.test(text)) {
    sign = text.startsWith('+') ? 1 : -1
    text = text.slice(1).trim()
    if (!text) return 0
  }
  // ".5" and "5." are what someone mid-typing has; a lone zero (0, 0., 0.00, .) is zero, not an error.
  if (text.startsWith('.')) text = `0${text}`
  if (text.endsWith('.')) text = text.slice(0, -1)
  if (/^0*(\.0*)?$/.test(text)) return 0
  return sign * parseMajor(text, currency)
}

/** The sign an Adjust cell is stored with ("+1.00", "-0.50"); a blank or bare cell counts as "+". */
export function adjustSign(value: string): '+' | '-' {
  return /^[-−]/.test(value) ? '-' : '+'
}

/** What an Adjust field shows: the signed amount ("+1.00", "-0.50"), a plain zero, or blank (the placeholder). */
export function adjustDisplay(value: string): string {
  const digits = value.replace(/^[+\-−\s]+/, '')
  if (digits === '') return ''
  if (/^0*\.?0*$/.test(digits)) return digits
  return `${adjustSign(value)}${digits}`
}

/**
 * What an amount field keeps of typed or pasted text: digits and one decimal point, no signs or letters, at most the
 * currency's decimals. With no dot, a comma is a decimal comma ("1,5" is 1.5) unless it is clearly thousands ("1,000"); with a dot, commas are thousands marks.
 */
export function sanitizeAmountText(text: string, exp = 2): string {
  let t = text.replace(/\s/g, '')
  if (!t.includes('.') && t.includes(',') && !/^\d{1,3}(,\d{3})+$/.test(t)) t = t.replace(',', '.')
  t = t.replace(/[^\d.]/g, '')
  const dot = t.indexOf('.')
  if (dot === -1) return t
  const whole = t.slice(0, dot)
  const fraction = t.slice(dot + 1).replace(/\./g, '').slice(0, exp)
  return exp === 0 ? whole : `${whole}.${fraction}`
}

/**
 * The stored cell after the user typed `text` into a field that held `prev`. The last sign typed anywhere in the field wins
 * ("10-" makes it -10); with no sign typed the cell keeps its sign (set with the +/- button). The cell never holds two signs,
 * so "+1.00" can never become "++1.00" and a plain "5" stays "+5".
 */
export function adjustTyped(prev: string, text: string, exp = 2): string {
  const typed = text.replace(/−/g, '-')
  const signs = typed.match(/[+-]/g) ?? []
  const digits = sanitizeAmountText(typed.replace(/[+-]/g, ''), exp)
  const sign = signs.length ? signs[signs.length - 1]! : adjustSign(prev)
  if (digits === '') return signs.length ? sign : ''
  return `${sign}${digits}`
}

/** The +/- button: flip the sign and keep the digits (a blank cell becomes a bare sign the next digits will follow). */
export function toggleAdjustSign(value: string): string {
  return `${adjustSign(value) === '-' ? '+' : '-'}${value.replace(/^[+\-−\s]+/, '')}`
}

/** "33.33" -> 3333 basis points; blank is 0; null when it is not a percent with at most two decimals. */
export function parsePercentBps(input: string): number | null {
  const text = input.trim().replace(/%$/, '').trim()
  if (!text) return 0
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null
  return Math.round(Number(text) * 100)
}

export function bpsText(bps: number) {
  const text = (bps / 100).toFixed(2)
  return text.replace(/\.?0+$/, '')
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function totalOf(amountText: string, currency: string): number | null {
  try { return parseMajor(amountText, currency) } catch { return null }
}

/** True when the amount is a well-formed number above the per-expense cap (the API's cap, 100,000 major units). */
export function amountTooLarge(amountText: string, currency: string): boolean {
  try { parseMajor(amountText, currency); return false } catch (reason) { return reason instanceof LedgerError && reason.code === 'TOO_LARGE' }
}

function gcd(a: number, b: number): number { return b === 0 ? a : gcd(b, a % b) }

/** The most shares the stepper gives one person. */
const MAX_SHARES = 99

/** Whole-number shares that reproduce `weights` (reduced; falls back to whole percents when that gets unwieldy). */
export function sharesFromWeights(weights: number[]): number[] {
  const positive = weights.filter((w) => w > 0)
  if (positive.length === 0) return weights.map(() => 1)
  const lo = Math.min(...positive)
  const hi = Math.max(...positive)
  if (hi - lo <= 2) return weights.map((w) => (w > 0 ? 1 : 0))
  const g = positive.reduce(gcd)
  const reduced = weights.map((w) => w / g)
  if (Math.max(...reduced) <= MAX_SHARES) return reduced
  const total = weights.reduce((a, b) => a + b, 0)
  return weights.map((w) => (w > 0 ? Math.min(MAX_SHARES, Math.max(1, Math.round((w / total) * 100))) : 0))
}

/**
 * Whole shares for the target: the tidy ones from `sharesFromWeights`. When they do not reproduce the source cents,
 * those cents ride along in `sharesCarry`.
 */
function carryShares(next: Draft, weights: number[], memberIds: string[], known: Record<string, number> | null, total: number | null, payerId: string | null) {
  const tidy = sharesFromWeights(weights)
  next.shares = Object.fromEntries(memberIds.map((id, i) => [id, tidy[i]!]))
  delete next.sharesCarry
  if (!known || total === null) return
  const parts = memberIds.map((id, i) => ({ participantId: id, weight: tidy[i]! })).filter((row) => row.weight > 0)
  try {
    const got = computeShares(total, { type: 'shares', parts }, undefined, { payerId })
    const same = memberIds.every((id) => (got.find((row) => row.participantId === id)?.minor ?? 0) === (known[id] ?? 0))
    if (same) return
  } catch { return }
  next.sharesCarry = { total, weights: { ...next.shares }, source: Object.fromEntries(memberIds.map((id) => [id, known[id] ?? 0])) }
}

/** A spec that computes to what `carry` holds: its weights as shares (cents as weights give back exactly those cents). */
function carriedSharesSpec(carry: NonNullable<Draft['sharesCarry']>, memberIds: string[]): SplitSpec {
  const parts = memberIds.map((id) => ({ participantId: id, weight: carry.source[id] ?? 0 })).filter((row) => row.weight > 0)
  // total * weight must stay a safe integer for the server's arithmetic.
  if (carry.total !== null && carry.total * carry.total > Number.MAX_SAFE_INTEGER) return { type: 'exact', amounts: parts.map((row) => ({ participantId: row.participantId, minor: row.weight })) }
  return { type: 'shares', parts }
}

/** Stored weights beyond the stepper's range open as tidy ones, with the stored weights carried alongside. */
function reopenShares(draft: Draft, memberIds: string[]) {
  const stored = memberIds.map((id) => draft.shares[id] ?? 0)
  if (!stored.some((w) => w > MAX_SHARES) || !stored.every((w) => Number.isInteger(w) && w >= 0)) return
  const tidy = sharesFromWeights(stored)
  const weights = Object.fromEntries(memberIds.map((id, i) => [id, tidy[i]!]))
  draft.sharesCarry = { total: null, weights, source: draft.shares }
  draft.shares = weights
}

/** The raw inputs of one method, as a comparable string. */
const sliceOf = (draft: Draft, method: SplitMethod) => JSON.stringify(method === 'equal' ? draft.included : draft[method])

/** Compute what each person owes under the current method, or say what is wrong. */
export function evaluate(draft: Draft, memberIds: string[], amountText: string, currency: string, payerId: string | null, nameOf: (id: string) => string = (id) => id): Evaluation {
  const total = totalOf(amountText, currency)
  const money = (minor: number) => formatMoney(minor, currency)
  const idle = (left: string): Evaluation => ({ ok: false, results: {}, bar: { tone: 'idle', left, right: '' }, spec: null, cta: 'Enter an amount' })
  const bad = (left: string, right: string, results: Record<string, number> = {}): Evaluation => ({ ok: false, results, bar: { tone: 'bad', left, right }, spec: null, cta: 'Fix the split to save' })
  const done = (spec: SplitSpec, left: string): Evaluation => {
    const rows = computeShares(total as number, spec, currency, { payerId })
    return { ok: true, results: Object.fromEntries(rows.map((row) => [row.participantId, row.minor])), bar: { tone: 'ok', left, right: '✓ Adds up' }, spec, cta: 'Add expense' }
  }
  if (total === null && amountTooLarge(amountText, currency)) {
    return { ok: false, results: {}, bar: { tone: 'bad', left: `Max is ${money(maxExpenseMinor(currency))}`, right: 'Lower the amount' }, spec: null, cta: 'Lower the amount', amountBad: true }
  }
  if (draft.method === 'equal') {
    const ids = memberIds.filter((id) => draft.included[id])
    if (ids.length === 0) return bad('No one is included', 'Pick at least one person')
    if (total === null) return idle(`${plural(ids.length, 'person', 'people')} included`)
    const spec: SplitSpec = { type: 'equal', participantIds: ids }
    const rows = computeShares(total, spec, currency, { payerId })
    const base = Math.floor(total / ids.length)
    const extra = rows.filter((row) => row.minor > base).map((row) => nameOf(row.participantId))
    const note = extra.length ? ` · +${money(1)} to ${extra.join(', ')}` : ''
    return done(spec, `${money(base)} each · ${plural(ids.length, 'person', 'people')}${note}`)
  }
  if (draft.method === 'exact') {
    const amounts: { participantId: string; minor: number }[] = []
    for (const id of memberIds) {
      try { amounts.push({ participantId: id, minor: parseAmountText(draft.exact[id] ?? '', currency, false) }) } catch (reason) {
        return bad('Check the amounts', reason instanceof Error ? reason.message : 'Not an amount')
      }
    }
    const sum = amounts.reduce((acc, row) => acc + row.minor, 0)
    if (total === null) return idle(`${money(sum)} entered`)
    const results = Object.fromEntries(amounts.map((row) => [row.participantId, row.minor]))
    if (sum !== total) {
      const gap = total - sum
      return bad(`${money(sum)} of ${money(total)}`, gap > 0 ? `${money(gap)} left` : `${money(-gap)} over`, results)
    }
    return done({ type: 'exact', amounts: amounts.filter((row) => row.minor > 0) }, `${money(sum)} of ${money(total)}`)
  }
  if (draft.method === 'percent') {
    const parts: { participantId: string; bps: number }[] = []
    for (const id of memberIds) {
      const bps = parsePercentBps(draft.percent[id] ?? '')
      if (bps === null) return bad('Check the percents', 'Use up to two decimals')
      parts.push({ participantId: id, bps })
    }
    const sum = parts.reduce((acc, row) => acc + row.bps, 0)
    if (sum !== 10_000) {
      const gap = 10_000 - sum
      return bad(`${bpsText(sum) || '0'}% of 100%`, gap > 0 ? `${bpsText(gap)}% left` : `${bpsText(-gap)}% over`)
    }
    if (total === null) return idle('100% of 100%')
    const carry = draft.percentCarry
    if (carry && carry.total === total && parts.every((row) => row.bps === (carry.bps[row.participantId] ?? 0))) {
      const carried = parts.map((row) => ({ ...row, minor: carry.minors[row.participantId] ?? 0 })).filter((row) => row.bps > 0 || row.minor > 0)
      return done({ type: 'percent', parts: carried }, '100% of 100%')
    }
    return done({ type: 'percent', parts: parts.filter((row) => row.bps > 0) }, '100% of 100%')
  }
  if (draft.method === 'shares') {
    const parts = memberIds.map((id) => ({ participantId: id, weight: Math.max(0, Math.floor(draft.shares[id] ?? 0)) }))
    const sum = parts.reduce((acc, row) => acc + row.weight, 0)
    if (sum === 0) return bad('0 shares', 'Give someone a share')
    if (total === null) return idle(`${plural(sum, 'share')}`)
    const per = Math.floor(total / sum)
    const left = `${plural(sum, 'share')} · ${money(per)} per share`
    const carry = draft.sharesCarry
    if (carry && (carry.total === null || carry.total === total) && parts.every((row) => row.weight === (carry.weights[row.participantId] ?? 0))) {
      return done(carriedSharesSpec(carry, memberIds), left)
    }
    return done({ type: 'shares', parts: parts.filter((row) => row.weight > 0) }, left)
  }
  // adjust
  const parts: { participantId: string; minor: number }[] = []
  for (const id of memberIds) {
    try { parts.push({ participantId: id, minor: parseAmountText(draft.adjust[id] ?? '', currency, true) }) } catch (reason) {
      return bad('Check the adjustments', reason instanceof Error ? reason.message : 'Not an amount')
    }
  }
  const adjusted = parts.reduce((acc, row) => acc + row.minor, 0)
  if (total === null) return idle(`${money(adjusted)} adjusted`)
  const spec: SplitSpec = { type: 'adjust', parts }
  try {
    const rows = computeShares(total, spec, currency, { payerId })
    const rest = total - adjusted
    const results = Object.fromEntries(rows.map((row) => [row.participantId, row.minor]))
    return { ok: true, results, bar: { tone: 'ok', left: `${money(rest)} split ${memberIds.length} ways${adjusted ? ` + ${money(adjusted)}` : ''}`, right: '✓ Adds up' }, spec, cta: 'Add expense' }
  } catch (reason) {
    if (!(reason instanceof LedgerError)) throw reason
    const rest = total - adjusted
    if (rest < 0) return bad(`Adjustments ${money(adjusted)}`, `${money(-rest)} over total`)
    return bad('Would owe less than zero', 'Lower one')
  }
}

/** The weights the current split stands for: its computed amounts, or an even split of whoever is included. */
function currentWeights(draft: Draft, memberIds: string[], results: Record<string, number> | null) {
  if (results && Object.keys(results).length) return memberIds.map((id) => results[id] ?? 0)
  if (draft.method === 'equal') return memberIds.map((id) => (draft.included[id] ? 1 : 0))
  return memberIds.map(() => 1)
}

/**
 * Switch methods carrying the current split over (Equal $40/$40/$40 becomes Exact 40/40/40) instead of resetting.
 * Only a valid, computed split carries amounts; otherwise the target method keeps what you already typed there.
 */
export function switchMethod(draft: Draft, to: SplitMethod, memberIds: string[], amountText: string, currency: string, payerId: string | null): Draft {
  if (to === draft.method) return draft
  const evaluation = evaluate(draft, memberIds, amountText, currency, payerId)
  const total = totalOf(amountText, currency)
  const known = evaluation.ok ? evaluation.results : null
  const weights = currentWeights(draft, memberIds, known)
  const next: Draft = { ...draft, method: to }
  // Coming back to where a run of switches started, with nothing typed in between, restores what was typed there.
  const stamp = amountText.trim()
  const trail = draft.trail
  const untouched = !!trail && trail.at === draft.method && trail.amount === stamp && trail.slice === sliceOf(draft, draft.method)
  if (untouched && trail!.origin === to) return { ...draft, method: to, trail: undefined }
  const origin = untouched ? trail!.origin : draft.method
  const settle = (result: Draft): Draft => ({ ...result, trail: { origin, at: to, amount: stamp, slice: sliceOf(result, to) } })
  const sumW = weights.reduce((a, b) => a + b, 0)
  // A half-typed or invalid split in another method does not carry: the target keeps what is already there.
  if (!known && draft.method !== 'equal') return settle(next)
  if (to === 'equal') {
    const any = weights.some((w) => w > 0)
    next.included = Object.fromEntries(memberIds.map((id, i) => [id, any ? weights[i]! > 0 : true]))
  } else if (to === 'exact') {
    if (known) next.exact = Object.fromEntries(memberIds.map((id) => [id, known[id] ? majorString(known[id], currency) : '']))
    else if (total !== null) {
      const even = allocateByWeights(total, memberIds.map((id, i) => ({ id, weight: weights[i]! })), payerId ? [payerId, ...memberIds] : memberIds)
      next.exact = Object.fromEntries(even.map((row) => [row.id, row.minor ? majorString(row.minor, currency) : '']))
    }
  } else if (to === 'percent') {
    if (sumW > 0) {
      const rows = allocateByWeights(10_000, memberIds.map((id, i) => ({ id, weight: weights[i]! })), memberIds)
      next.percent = Object.fromEntries(rows.map((row) => [row.id, row.minor ? bpsText(row.minor) : '']))
      // Two decimals of percent cannot always say which cent went where, so a valid split brings its cents along.
      if (known && total !== null) {
        next.percentCarry = { total, bps: Object.fromEntries(rows.map((row) => [row.id, row.minor])), minors: Object.fromEntries(memberIds.map((id) => [id, known[id] ?? 0])) }
      } else delete next.percentCarry
    }
  } else if (to === 'shares') {
    carryShares(next, weights, memberIds, known, total, payerId)
  } else {
    // adjust: an even split carries as all zeros; an uneven one as offsets from the even base, which reproduces it exactly.
    if (known && total !== null) {
      const amounts = memberIds.map((id) => known[id] ?? 0)
      const spread = Math.max(...amounts) - Math.min(...amounts)
      const evenSplit = allocateByWeights(total, memberIds.map((id) => ({ id, weight: 1 })), payerId ? [payerId, ...memberIds] : memberIds)
      // Blank adjustments mean "an even split", which only reproduces the cents when the leftover cent lands on the same people.
      if (spread <= 1 && evenSplit.every((row, i) => row.minor === amounts[i])) next.adjust = blank(memberIds, '')
      else {
        const base = Math.floor(total / memberIds.length)
        next.adjust = Object.fromEntries(memberIds.map((id, i) => {
          const adj = amounts[i]! - base
          return [id, adj === 0 ? '' : `${adj > 0 ? '+' : '-'}${majorString(Math.abs(adj), currency)}`]
        }))
      }
    }
  }
  return settle(next)
}

/** Back from a stored split (editing an expense) into the editor. */
export function draftFromSpec(spec: SplitSpec | null, memberIds: string[], currency: string): Draft {
  const draft = newDraft(memberIds)
  if (!spec) return draft
  draft.method = spec.type
  if (spec.type === 'equal') draft.included = Object.fromEntries(memberIds.map((id) => [id, spec.participantIds.includes(id)]))
  else if (spec.type === 'exact') draft.exact = Object.fromEntries(memberIds.map((id) => { const row = spec.amounts.find((r) => r.participantId === id); return [id, row && row.minor ? majorString(row.minor, currency) : ''] }))
  else if (spec.type === 'percent') draft.percent = Object.fromEntries(memberIds.map((id) => { const row = spec.parts.find((r) => r.participantId === id); return [id, row && row.bps ? bpsText(row.bps) : ''] }))
  else if (spec.type === 'shares') {
    draft.shares = Object.fromEntries(memberIds.map((id) => [id, spec.parts.find((r) => r.participantId === id)?.weight ?? 0]))
    reopenShares(draft, memberIds)
  }
  else draft.adjust = Object.fromEntries(memberIds.map((id) => { const row = spec.parts.find((r) => r.participantId === id); return [id, row && row.minor ? `${row.minor > 0 ? '+' : '-'}${majorString(Math.abs(row.minor), currency)}` : ''] }))
  if (spec.type === 'percent' && spec.parts.length > 0 && spec.parts.every((r) => typeof r.minor === 'number')) {
    draft.percentCarry = {
      total: spec.parts.reduce((acc, r) => acc + (r.minor as number), 0),
      bps: Object.fromEntries(spec.parts.map((r) => [r.participantId, r.bps])),
      minors: Object.fromEntries(spec.parts.map((r) => [r.participantId, r.minor as number])),
    }
  }
  return draft
}

/** "Discard expense?" only when there is something to lose. */
export function isDirty(amountText: string, description: string, draft: Draft, memberIds: string[]) {
  return !!amountText.trim() || !!description.trim() || JSON.stringify(draft) !== JSON.stringify(newDraft(memberIds))
}
