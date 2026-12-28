import { randomUUID } from 'node:crypto'
import type { Sql } from './db.ts'

/**
 * Design v2 data migration. Safe to run on every start (it only touches rows that still need it):
 *  - every expense without a split_method gets one, inferred from its stored share lines;
 *  - every expense without history gets a "created" row (plus its edits/deletes) rebuilt from the activity feed.
 * Share amounts are already integer minor units, so no amount is ever changed here.
 */
export async function migrateSplitStorage(sql: Sql): Promise<{ methods: number; history: number }> {
  const methods = await backfillSplitMethods(sql)
  const history = await backfillHistory(sql)
  return { methods, history }
}

/**
 * Multiple-currencies migration. Additive and idempotent: the new columns come from schema.sql (`add column if not exists`), and this fills
 * only what is blank, never an amount:
 *  - an expense with no original currency was entered in its group's currency;
 *  - an expense that already has a stored rate (entered abroad before this release) is labelled as an ECB rate for its own date.
 * Everything else keeps its meaning: an expense in the group currency has rate 1 (stored as null), so every balance is unchanged.
 */
const LINK_WINDOW_MS = 30_000

function timeMs(value: unknown): number {
  if (value instanceof Date) return value.getTime()
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? NaN : parsed
}

function near(a: unknown, b: unknown) {
  const left = timeMs(a)
  const right = timeMs(b)
  return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= LINK_WINDOW_MS
}

function only<T>(rows: T[]): T | null {
  return rows.length === 1 ? rows[0]! : null
}

function payloadRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') return value as Record<string, unknown>
  if (typeof value !== 'string' || !value) return {}
  try { return JSON.parse(value) as Record<string, unknown> } catch { return {} }
}

/**
 * Fill actor_participant_id and payload on legacy notifications. Additive and idempotent: only null actor rows are considered,
 * and title/body are never changed. A row is filled only when one structured link is unique. Notifications store no expense,
 * settlement, comment, invite, or nudge id, so the link is the matching activity, comment, invite, or nudge in the same group.
 */
export async function migrateNotificationActors(sql: Sql): Promise<{ filled: number; leftNull: number }> {
  const notes = await sql.query<{
    id: string
    user_id: string
    kind: string
    title: string
    body: string
    group_id: string | null
    created_at: unknown
  }>(`select id, user_id, kind, title, body, group_id, created_at from notifications where actor_participant_id is null`)
  let filled = 0
  if (notes.length > 0) {
    const activity = await sql.query<{ group_id: string; actor_participant_id: string | null; kind: string; payload: string; created_at: unknown }>(
      `select group_id, actor_participant_id, kind, payload, created_at from activity`,
    )
    const comments = await sql.query<{ id: string; group_id: string; author_participant_id: string; body: string; created_at: unknown }>(
      `select id, group_id, author_participant_id, body, created_at from comments`,
    )
    const invites = await sql.query<{ group_id: string; email: string | null; created_by_user_id: string; created_at: unknown }>(
      `select group_id, email, created_by_user_id, created_at from invites where email is not null`,
    )
    const users = await sql.query<{ id: string; email: string }>(`select id, email from users`)
    const participants = await sql.query<{ id: string; user_id: string | null }>(`select id, user_id from participants`)
    const nudges = await sql.query<{ group_id: string; from_user_id: string; to_participant_id: string; nudge_date: string }>(
      `select group_id, from_user_id, to_participant_id, nudge_date from nudges`,
    )
    const groups = await sql.query<{ id: string; timezone: string }>(`select id, timezone from groups`)
    const settlements = await sql.query<{ id: string; from_participant_id: string; to_participant_id: string; minor: number }>(
      `select id, from_participant_id, to_participant_id, minor from settlements`,
    )
    const settlementOf = new Map(settlements.map((row) => [row.id, row]))
    const emailOf = new Map(users.map((row) => [row.id, row.email]))
    const participantOfUser = new Map(participants.filter((row) => row.user_id).map((row) => [row.user_id!, row.id]))
    const zoneOf = new Map(groups.map((row) => [row.id, row.timezone]))

    for (const note of notes) {
      const link = linkNotification(note, { activity, comments, invites, nudges, emailOf, participantOfUser, zoneOf, settlementOf })
      if (!link) continue
      await sql.query(
        `update notifications set actor_participant_id = $1, payload = $2 where id = $3 and actor_participant_id is null`,
        [link.actorId, JSON.stringify(link.payload), note.id],
      )
      filled += 1
    }
  }
  const left = await sql.query<{ count: string }>(`select count(*) as count from notifications where actor_participant_id is null`)
  const leftNull = Number(left[0]?.count ?? 0)
  if (filled > 0 || leftNull > 0) console.log(`Notification actor backfill: filled ${filled}, left ${leftNull} without an actor`)
  return { filled, leftNull }
}

function linkNotification(
  note: { user_id: string; kind: string; title: string; body: string; group_id: string | null; created_at: unknown },
  data: {
    activity: { group_id: string; actor_participant_id: string | null; kind: string; payload: string; created_at: unknown }[]
    comments: { id: string; group_id: string; author_participant_id: string; body: string; created_at: unknown }[]
    invites: { group_id: string; email: string | null; created_by_user_id: string; created_at: unknown }[]
    nudges: { group_id: string; from_user_id: string; to_participant_id: string; nudge_date: string }[]
    emailOf: Map<string, string>
    participantOfUser: Map<string, string>
    zoneOf: Map<string, string>
    settlementOf: Map<string, { from_participant_id: string; to_participant_id: string; minor: number }>
  },
): { actorId: string; payload: Record<string, unknown> } | null {
  if (!note.group_id) return null
  if (note.kind === 'comment') {
    const split = note.body.indexOf(': ')
    if (split < 0) return null
    const text = note.body.slice(split + 2)
    const matches = data.comments.filter((comment) => comment.group_id === note.group_id && comment.body.slice(0, 140) === text && near(comment.created_at, note.created_at))
    const comment = only(matches)
    return comment ? { actorId: comment.author_participant_id, payload: { commentId: comment.id } } : null
  }
  if (note.kind === 'invite') {
    const email = data.emailOf.get(note.user_id)
    if (!email) return null
    const matches = data.invites.filter((invite) => invite.group_id === note.group_id && invite.email === email && near(invite.created_at, note.created_at))
    const invite = only(matches)
    const actorId = invite ? data.participantOfUser.get(invite.created_by_user_id) : null
    return actorId ? { actorId, payload: {} } : null
  }
  if (note.kind === 'nudge') {
    const recipient = data.participantOfUser.get(note.user_id)
    const zone = data.zoneOf.get(note.group_id)
    if (!recipient || !zone) return null
    const day = calendarDay(note.created_at, zone)
    if (!day) return null
    const matches = data.nudges.filter((nudge) => nudge.group_id === note.group_id && nudge.to_participant_id === recipient && nudge.nudge_date === day)
    const nudge = only(matches)
    const actorId = nudge ? data.participantOfUser.get(nudge.from_user_id) : null
    return actorId ? { actorId, payload: { toId: recipient } } : null
  }
  if (note.kind !== 'group') return null
  const activityKind = note.title === 'Settlement' ? 'settlement.created'
    : note.body.includes(' added an expense for ') ? 'expense.created'
    : note.body.endsWith(' edited an expense') ? 'expense.updated'
    : note.body.endsWith(' deleted an expense') ? 'expense.deleted'
    : null
  if (!activityKind) return null
  let matches = data.activity.filter((row) => row.group_id === note.group_id && row.kind === activityKind && row.actor_participant_id && near(row.created_at, note.created_at))
  if (activityKind.startsWith('expense.') && note.title && !/ (added|edited|deleted) an expense$/.test(note.title)) {
    const titled = matches.filter((row) => payloadRecord(row.payload).description === note.title)
    if (titled.length > 0) matches = titled
  }
  if (activityKind.startsWith('expense.') && matches.length > 1) {
    const actors = new Set(matches.map((row) => row.actor_participant_id).filter((id): id is string => !!id))
    if (actors.size === 1) return { actorId: [...actors][0]!, payload: {} }
    return null
  }
  const event = only(matches)
  if (!event?.actor_participant_id) return null
  const payload = payloadRecord(event.payload)
  if (activityKind === 'settlement.created') {
    const settlementId = typeof payload.settlementId === 'string' ? payload.settlementId : null
    const settlement = settlementId ? data.settlementOf.get(settlementId) : undefined
    const fromId = typeof payload.fromId === 'string' ? payload.fromId : settlement?.from_participant_id
    const toId = typeof payload.toId === 'string' ? payload.toId : settlement?.to_participant_id
    const minor = typeof payload.minor === 'number' ? payload.minor : settlement ? Number(settlement.minor) : undefined
    if (!fromId || !toId) return null
    return { actorId: event.actor_participant_id, payload: { settlementId, fromId, toId, minor } }
  }
  if (typeof payload.expenseId !== 'string') return null
  return { actorId: event.actor_participant_id, payload: { expenseId: payload.expenseId, description: payload.description } }
}

function calendarDay(value: unknown, timeZone: string): string | null {
  const ms = timeMs(value)
  if (!Number.isFinite(ms)) return null
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))
}

/** Add fromId, toId, and minor to legacy settlement.created payloads. Never changes summary text. */
export async function migrateSettlementActivityIds(sql: Sql): Promise<number> {
  const rows = await sql.query<{ id: string; payload: string }>(
    `select id, payload from activity where kind = 'settlement.created'`,
  )
  let filled = 0
  for (const row of rows) {
    const payload = payloadRecord(row.payload)
    if (typeof payload.settlementId !== 'string') continue
    if (typeof payload.fromId === 'string' && typeof payload.toId === 'string' && typeof payload.minor === 'number') continue
    const settlement = (await sql.query<{ from_participant_id: string; to_participant_id: string; minor: number }>(
      `select from_participant_id, to_participant_id, minor from settlements where id = $1`,
      [payload.settlementId],
    ))[0]
    if (!settlement) continue
    const next = {
      ...payload,
      fromId: typeof payload.fromId === 'string' ? payload.fromId : settlement.from_participant_id,
      toId: typeof payload.toId === 'string' ? payload.toId : settlement.to_participant_id,
      minor: typeof payload.minor === 'number' ? payload.minor : Number(settlement.minor),
    }
    await sql.query(`update activity set payload = $1 where id = $2`, [JSON.stringify(next), row.id])
    filled += 1
  }
  if (filled > 0) console.log(`Settlement activity backfill: filled ${filled} payloads`)
  return filled
}

export async function migrateCurrencies(sql: Sql): Promise<{ currencies: number; rates: number }> {
  const currencies = await sql.query<{ id: string }>(
    `update expenses set original_currency = (select settlement_currency from groups where groups.id = expenses.group_id)
     where original_currency is null or original_currency = '' returning id`,
  )
  const rates = await sql.query<{ id: string }>(
    `update expenses set rate_source = 'ecb', rate_date = expense_date where rate is not null and rate_source is null returning id`,
  )
  return { currencies: currencies.length, rates: rates.length }
}

type Line = { participant_id: string; minor: number }

/** How a legacy set of share lines was most likely entered. Exposed for tests. */
export function inferSplit(shares: Line[], itemized: boolean): { method: 'equal' | 'exact'; inputs: unknown } {
  const amounts = shares.map((line) => line.minor)
  if (!itemized && amounts.length > 0 && Math.max(...amounts) - Math.min(...amounts) <= 1) {
    return { method: 'equal', inputs: { participantIds: shares.map((line) => line.participant_id) } }
  }
  return { method: 'exact', inputs: { amounts: shares.map((line) => ({ participantId: line.participant_id, minor: line.minor })) } }
}

async function backfillSplitMethods(sql: Sql): Promise<number> {
  const rows = await sql.query<{ id: string }>(`select id from expenses where split_method is null`)
  if (rows.length === 0) return 0
  const lines = await sql.query<{ expense_id: string; participant_id: string; minor: number }>(
    `select el.expense_id, el.participant_id, el.minor from expense_lines el
     join expenses e on e.id = el.expense_id where e.split_method is null and el.role = 'share'
     order by el.expense_id, el.participant_id`,
  )
  const itemized = new Set((await sql.query<{ expense_id: string }>(
    `select distinct i.expense_id from expense_items i join expenses e on e.id = i.expense_id where e.split_method is null`,
  )).map((row) => row.expense_id))
  const byExpense = new Map<string, Line[]>()
  for (const line of lines) {
    const list = byExpense.get(line.expense_id) ?? []
    list.push({ participant_id: line.participant_id, minor: Number(line.minor) })
    byExpense.set(line.expense_id, list)
  }
  await sql.tx(async (tx) => {
    for (const row of rows) {
      const inferred = inferSplit(byExpense.get(row.id) ?? [], itemized.has(row.id))
      await tx.query(`update expenses set split_method = $1, split_inputs = $2 where id = $3 and split_method is null`, [
        inferred.method,
        JSON.stringify(inferred.inputs),
        row.id,
      ])
    }
  })
  return rows.length
}

const HISTORY_KINDS: Record<string, string> = {
  'expense.created': 'created',
  'expense.updated': 'edited',
  'expense.deleted': 'deleted',
  'expense.restored': 'restored',
}

async function backfillHistory(sql: Sql): Promise<number> {
  const bare = await sql.query<{ id: string; created_at: string }>(
    `select e.id, e.created_at from expenses e where not exists (select 1 from expense_history h where h.expense_id = e.id)`,
  )
  if (bare.length === 0) return 0
  const events = await sql.query<{ actor_participant_id: string | null; kind: string; payload: string; created_at: string }>(
    `select actor_participant_id, kind, payload, created_at from activity
     where kind in ('expense.created','expense.updated','expense.deleted','expense.restored') order by created_at, id`,
  )
  const byExpense = new Map<string, typeof events>()
  for (const event of events) {
    let expenseId: unknown
    try { expenseId = (JSON.parse(event.payload) as { expenseId?: unknown }).expenseId } catch { continue }
    if (typeof expenseId !== 'string') continue
    const list = byExpense.get(expenseId) ?? []
    list.push(event)
    byExpense.set(expenseId, list)
  }
  let written = 0
  await sql.tx(async (tx) => {
    for (const expense of bare) {
      const own = byExpense.get(expense.id) ?? []
      const rows: { actor: string | null; kind: string; at: unknown }[] = own.map((event) => ({
        actor: event.actor_participant_id,
        kind: HISTORY_KINDS[event.kind]!,
        at: event.created_at,
      }))
      if (!rows.some((row) => row.kind === 'created')) {
        rows.unshift({ actor: null, kind: 'created', at: expense.created_at })
      }
      for (const row of rows) {
        await tx.query(
          `insert into expense_history (id, expense_id, actor_participant_id, kind, changes, created_at) values ($1,$2,$3,$4,null,$5)`,
          [randomUUID(), expense.id, row.actor, row.kind, row.at],
        )
        written += 1
      }
    }
  })
  return written
}
