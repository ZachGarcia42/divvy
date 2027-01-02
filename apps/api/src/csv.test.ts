import { describe, expect, it } from 'vitest'
import { groupOf, sessionFor } from './testkit.ts'

describe('CSV export', () => {
  it('leaves out deleted expenses, defuses formulas in text and keeps numbers as they are', async () => {
    const { app, sql, call, groupId, ids } = await groupOf(['=Maya'])
    const [you, maya] = ids as [string, string]
    const token = await sessionFor(app, 'alex@example.com')
    const exported = async () => {
      const res = await app.request(`/api/groups/${groupId}/export.csv`, { headers: { authorization: `Bearer ${token}`, 'x-divvy-platform': 'ios' } })
      expect(res.status).toBe(200)
      return res.text()
    }
    const add = async (description: string, date: string, extra: object = {}) => {
      const res = await call('POST', `/api/groups/${groupId}/expenses`, {
        description, date, originalMinor: 1000, payers: [{ participantId: you, minor: 1000 }],
        split: { type: 'exact', amounts: [{ participantId: maya, minor: 1000 }] }, ...extra,
      })
      expect(res.status, description).toBe(200)
      return res.json.id as string
    }
    const pay = async (note: string, date: string) => {
      const res = await call('POST', `/api/groups/${groupId}/settlements`, { fromId: maya, toId: you, minor: 250, date, note })
      expect(res.status, note).toBe(200)
      return res.json.id as string
    }

    // Deleted expenses stay out, like deleted payments, and come back when restored.
    const gone = await add('Gone', '2026-10-01')
    const undone = await pay('Undone', '2026-10-01')
    expect((await call('DELETE', `/api/groups/${groupId}/expenses/${gone}`, { version: 1 })).status).toBe(200)
    expect((await call('DELETE', `/api/groups/${groupId}/settlements/${undone}`)).status).toBe(200)
    expect((await exported()).split('\n')).toHaveLength(1)
    await call('POST', `/api/groups/${groupId}/expenses/${gone}/restore`)
    expect(await exported()).toContain('expense,2026-10-01,Gone,')
    await call('DELETE', `/api/groups/${groupId}/expenses/${gone}`, { version: 3 })

    // Ordinary text and numbers are untouched; the first name in `people` is defused.
    await add('Lunch - day 1', '2026-10-10', { originalCurrency: 'EUR', rate: '1.0850', split: { type: 'equal', participantIds: [maya] } })
    expect((await exported()).split('\n')[1]).toBe(`expense,2026-10-10,Lunch - day 1,cat_general,1000,EUR,1.0850,1085,USD,'=Maya:1085`)

    const cases: [string, string][] = [
      ['=1+1', `'=1+1`],
      ['+1+1', `'+1+1`],
      ['-1+1', `'-1+1`],
      ['@SUM(1)', `'@SUM(1)`],
      ['=HYPERLINK("http://evil.example","x")', `"'=HYPERLINK(""http://evil.example"",""x"")"`],
      ['Lunch\r=1+1', `"Lunch\r=1+1"`],
      ['Tacos, again', `"Tacos, again"`],
    ]
    for (const [i, [text]] of cases.entries()) await add(text, `2026-10-${11 + i}`)
    // Payment notes are stored untrimmed.
    const notes: [string, string][] = [['\t=1+1', `'\t=1+1`], ['\r=1+1', `"'\r=1+1"`], ['  =1+1', `'  =1+1`]]
    for (const [i, [text]] of notes.entries()) await pay(text, `2026-10-${11 + i}`)
    const text = await exported()
    for (const [i, [, cell]] of cases.entries()) expect(text).toContain(`expense,2026-10-${11 + i},${cell},cat_general,1000,USD,,1000,USD,`)
    for (const [i, [, cell]] of notes.entries()) expect(text).toContain(`settlement,2026-10-${11 + i},${cell},,,,,250,USD,${maya}->${you}`)

    // A negative number in an amount column is still a number.
    const odd = await add('Odd', '2026-10-20')
    await sql.query(`update expenses set original_minor = -1000, settlement_minor = -1000 where id = $1`, [odd])
    expect((await exported()).split('\n')[1]).toBe(`expense,2026-10-20,Odd,cat_general,-1000,USD,,-1000,USD,'=Maya:1000`)
  })
})
