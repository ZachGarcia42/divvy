import { describe, expect, it } from 'vitest'
import { createMemorySql } from './db.ts'

describe('lookup indexes', () => {
  it('serve the per-group and per-user lookups', async () => {
    const sql = await createMemorySql()
    await sql.exec('set enable_seqscan = off')
    const cases: [string, string][] = [
      ['settlements_group', `select * from settlements where group_id = 'g'`],
      ['notifications_user', `select id from notifications where user_id = 'u' order by created_at desc limit 50`],
      ['notifications_group', `select id from notifications where group_id = 'g'`],
      ['comments_target', `select id from comments where group_id = 'g' and target_id = 't'`],
      ['recurrences_group', `select id from recurrences where group_id = 'g'`],
      ['expense_items_expense', `delete from expense_items where expense_id = 'e'`],
      ['expense_lines_participant', `select expense_id from expense_lines where participant_id = 'p'`],
      ['sessions_user', `delete from sessions where user_id = 'u'`],
      ['invites_group', `select token from invites where group_id = 'g' and kind = 'group'`],
      ['invites_creator', `select count(*) from invites where created_by_user_id = 'u' and created_at > now() - interval '1 day'`],
      ['participants_claim_email', `select id from participants where lower(email) = 'a@b.c' and user_id is null`],
    ]
    for (const [index, query] of cases) {
      const plan = (await sql.query<{ 'QUERY PLAN': string }>(`explain ${query}`)).map((row) => row['QUERY PLAN']).join('\n')
      expect(plan, query).toContain(index)
    }
  })
})
