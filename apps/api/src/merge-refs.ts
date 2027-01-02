import { computeShares, splitFromStored, splitToStored, type PartyAmount, type SplitSpec } from '@divvy/domain'
import type { Sql } from './db.ts'

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value)

function parse(text: string | null): unknown {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

/**
 * Points the remaining stored references to `sourceId` at `targetId` when two participants are merged: split inputs,
 * recurrences, item people, expense history, photo uploaders, and the ids inside activity and notification payloads.
 * Call it after `expense_lines` were merged, because a split that cannot be combined falls back to those shares.
 * Stored JSON that does not parse is left alone, so one odd row never blocks a merge.
 */
export async function remapParticipantRefs(sql: Sql, sourceId: string, targetId: string) {
  const ids = [targetId, sourceId]

  const expenses = await sql.query<{ id: string; settlement_minor: number; split_method: string | null; split_inputs: string }>(
    `select id, settlement_minor, split_method, split_inputs from expenses where strpos(split_inputs, $1) > 0`,
    [sourceId],
  )
  for (const expense of expenses) {
    const spec = splitFromStored(expense.split_method, expense.split_inputs)
    if (!spec) continue
    const people = peopleOf(spec)
    if (!people.includes(sourceId)) continue
    let next: SplitSpec
    if (people.includes(targetId)) {
      const lines = await sql.query<{ participant_id: string; role: string; minor: number }>(
        `select participant_id, role, minor from expense_lines where expense_id = $1`,
        [expense.id],
      )
      const of = (role: string) => lines.filter((line) => line.role === role).map((line) => ({ participantId: line.participant_id, minor: Number(line.minor) }))
      next = combineSplit(spec, sourceId, targetId, Number(expense.settlement_minor), of('share'), of('payer')[0]?.participantId ?? null)
    } else {
      next = renameSplit(spec, sourceId, targetId)
    }
    const stored = splitToStored(next)
    await sql.query(`update expenses set split_method = $1, split_inputs = $2 where id = $3`, [stored.method, JSON.stringify(stored.inputs), expense.id])
  }

  const recurrences = await sql.query<{ id: string; payers: string; shares: string }>(
    `select id, payers, shares from recurrences where strpos(payers, $1) > 0 or strpos(shares, $1) > 0`,
    [sourceId],
  )
  for (const row of recurrences) {
    const payers = remapParts(row.payers, sourceId, targetId)
    const shares = remapParts(row.shares, sourceId, targetId)
    if (payers !== row.payers || shares !== row.shares) {
      await sql.query(`update recurrences set payers = $1, shares = $2 where id = $3`, [payers, shares, row.id])
    }
  }

  await sql.query(
    `delete from expense_item_people where participant_id = $2
     and item_id in (select item_id from expense_item_people where participant_id = $1)`,
    ids,
  )
  await sql.query(`update expense_item_people set participant_id = $1 where participant_id = $2`, ids)

  await sql.query(`update expense_history set actor_participant_id = $1 where actor_participant_id = $2`, ids)
  const history = await sql.query<{ id: string; changes: string }>(`select id, changes from expense_history where strpos(changes, $1) > 0`, [sourceId])
  for (const row of history) {
    const changes = remapChanges(row.changes, sourceId, targetId)
    if (changes !== row.changes) await sql.query(`update expense_history set changes = $1 where id = $2`, [changes, row.id])
  }

  await sql.query(`update expense_photos set uploaded_by = $1 where uploaded_by = $2`, ids)
  await sql.query(`update notifications set actor_participant_id = $1 where actor_participant_id = $2`, ids)
  for (const table of ['activity', 'notifications']) {
    const rows = await sql.query<{ id: string; payload: string }>(`select id, payload from ${table} where strpos(payload, $1) > 0`, [sourceId])
    for (const row of rows) {
      const payload = remapPayload(row.payload, sourceId, targetId)
      if (payload !== row.payload) await sql.query(`update ${table} set payload = $1 where id = $2`, [payload, row.id])
    }
  }
}

function peopleOf(spec: SplitSpec): string[] {
  if (spec.type === 'equal') return spec.participantIds
  return (spec.type === 'exact' ? spec.amounts : spec.parts).map((row) => row.participantId)
}

function renameSplit(spec: SplitSpec, sourceId: string, targetId: string): SplitSpec {
  const id = (value: string) => (value === sourceId ? targetId : value)
  const rename = <T extends { participantId: string }>(rows: T[]) => rows.map((row) => ({ ...row, participantId: id(row.participantId) }))
  switch (spec.type) {
    case 'equal': return { type: 'equal', participantIds: spec.participantIds.map(id) }
    case 'exact': return { type: 'exact', amounts: rename(spec.amounts) }
    case 'percent': return { type: 'percent', parts: rename(spec.parts) }
    case 'shares': return { type: 'shares', parts: rename(spec.parts) }
    case 'adjust': return { type: 'adjust', parts: rename(spec.parts) }
  }
}

/**
 * A split that names both people. Exact amounts, weights and percents add up; equal and adjust splits give each person
 * one base share, so no single row stands for two. Whenever the combined split would not give back the stored shares,
 * those shares are stored as an exact split.
 */
function combineSplit(spec: SplitSpec, sourceId: string, targetId: string, total: number, shares: PartyAmount[], payerId: string | null): SplitSpec {
  const fold = <T extends { participantId: string }>(rows: T[], add: (a: T, b: T) => T) => foldRows(rows, sourceId, targetId, add)
  let combined: SplitSpec | null = null
  if (spec.type === 'exact') {
    combined = { type: 'exact', amounts: fold(spec.amounts, (a, b) => ({ ...a, minor: a.minor + b.minor })) }
  } else if (spec.type === 'shares') {
    combined = { type: 'shares', parts: fold(spec.parts, (a, b) => ({ ...a, weight: a.weight + b.weight })) }
  } else if (spec.type === 'percent') {
    combined = {
      type: 'percent',
      parts: fold(spec.parts, (a, b) => ({
        ...a,
        bps: a.bps + b.bps,
        ...(typeof a.minor === 'number' && typeof b.minor === 'number' ? { minor: a.minor + b.minor } : {}),
      })),
    }
  }
  if (combined && reproduces(combined, total, shares, payerId)) return combined

  // Keep the order the split listed people in.
  const order = peopleOf(spec).map((id) => (id === sourceId ? targetId : id))
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length)
  return { type: 'exact', amounts: [...shares].sort((a, b) => rank(a.participantId) - rank(b.participantId)) }
}

function reproduces(spec: SplitSpec, total: number, shares: PartyAmount[], payerId: string | null) {
  try {
    const stored = new Map(shares.map((row) => [row.participantId, row.minor]))
    const computed = computeShares(total, spec, undefined, { payerId })
    return computed.length === stored.size && computed.every((row) => stored.get(row.participantId) === row.minor)
  } catch {
    return false
  }
}

/** Renames the source row to the target, folding it into the target's row (at the earlier of the two places) when both exist. */
function foldRows<T extends { participantId: string }>(rows: T[], sourceId: string, targetId: string, add: (a: T, b: T) => T): T[] {
  const out: T[] = []
  let at = -1
  for (const row of rows) {
    if (row.participantId !== sourceId && row.participantId !== targetId) {
      out.push(row)
    } else if (at === -1) {
      at = out.push({ ...row, participantId: targetId }) - 1
    } else {
      out[at] = add(out[at]!, row)
    }
  }
  return out
}

/** Recurrence payers or shares: [{ participantId, minor }]. */
function remapParts(text: string, sourceId: string, targetId: string): string {
  const rows = parse(text)
  if (!Array.isArray(rows) || !rows.some((row) => isObj(row) && row.participantId === sourceId)) return text
  if (!rows.every((row) => isObj(row) && typeof row.minor === 'number')) {
    return JSON.stringify(rows.map((row) => (isObj(row) && row.participantId === sourceId ? { ...row, participantId: targetId } : row)))
  }
  return JSON.stringify(foldRows(rows as PartyAmount[], sourceId, targetId, (a, b) => ({ ...a, minor: a.minor + b.minor })))
}

const sorted = (ids: Iterable<string>) => [...ids].sort((a, b) => (a < b ? -1 : 1))

/** Expense history: `payer` holds lists of ids and `split` holds { participantId: minor } maps. Other fields are free text. */
function remapChanges(text: string, sourceId: string, targetId: string): string {
  const changes = parse(text)
  if (!Array.isArray(changes)) return text
  let touched = false
  const side = (field: unknown, value: unknown): unknown => {
    if (field === 'payer' && Array.isArray(value) && value.includes(sourceId)) {
      touched = true
      return sorted(new Set(value.map((id) => (id === sourceId ? targetId : id))))
    }
    if (field === 'split' && isObj(value) && Object.hasOwn(value, sourceId)) {
      touched = true
      const { [sourceId]: moved, ...rest } = value
      rest[targetId] = Object.hasOwn(rest, targetId) ? Number(rest[targetId]) + Number(moved) : moved
      return Object.fromEntries(sorted(Object.keys(rest)).map((id) => [id, rest[id]]))
    }
    return value
  }
  const next = changes.map((change) => (isObj(change) && (change.field === 'payer' || change.field === 'split')
    ? { ...change, from: side(change.field, change.from), to: side(change.field, change.to) }
    : change))
  return touched ? JSON.stringify(next) : text
}

const PAYLOAD_IDS = ['participantId', 'fromId', 'toId']

function remapPayload(text: string, sourceId: string, targetId: string): string {
  const payload = parse(text)
  if (!isObj(payload)) return text
  const keys = PAYLOAD_IDS.filter((key) => payload[key] === sourceId)
  if (keys.length === 0) return text
  for (const key of keys) payload[key] = targetId
  return JSON.stringify(payload)
}
