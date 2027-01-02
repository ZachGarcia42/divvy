import { describe, expect, it } from 'vitest'
import { groupOf } from './testkit.ts'

describe('concurrent writes to one expense', () => {
  it('lets exactly one write per version through', async () => {
    const { call, sql, groupId, ids, detail } = await groupOf(['Maya'])
    const [you] = ids as [string, string]
    const made = await call('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Dinner', originalMinor: 2000, payers: [{ participantId: you, minor: 2000 }], split: { type: 'equal', participantIds: ids },
    })
    const path = `/api/groups/${groupId}/expenses/${made.json.id}`
    const history = async () => (await call('GET', path)).json.history.map((row: any) => row.kind)
    const statuses = (results: { status: number }[]) => results.map((r) => r.status).sort()

    const edits = await Promise.all([3000, 4000, 5000].map((originalMinor) => call('PATCH', path, { version: 1, originalMinor })))
    expect(statuses(edits)).toEqual([200, 409, 409])
    const saved = (await detail()).expenses[0]
    expect(saved.version).toBe(2)
    expect(saved.shares.reduce((sum: number, row: any) => sum + row.minor, 0)).toBe(saved.settlementMinor)
    expect(await history()).toEqual(['created', 'edited'])

    const mixed = await Promise.all([call('PATCH', path, { version: 2, description: 'Lunch' }), call('DELETE', `${path}?version=2`)])
    expect(statuses(mixed)).toEqual([200, 409])
    if (mixed[0]!.status === 200) expect((await call('DELETE', `${path}?version=3`)).status).toBe(200)

    const before = (await history()).length
    const restores = await Promise.all([1, 2, 3].map(() => call('POST', `${path}/restore`)))
    expect(statuses(restores)).toEqual([200, 200, 200])
    expect((await history()).slice(before)).toEqual(['restored'])

    const version = (await detail()).expenses[0].version
    const deletes = await Promise.all([1, 2, 3].map(() => call('DELETE', `${path}?version=${version}`)))
    expect(statuses(deletes)).toEqual([200, 409, 409])
    expect((await history()).slice(before)).toEqual(['restored', 'deleted'])
    const feed = await sql.query(`select id from activity where kind = 'expense.deleted'`)
    expect(feed).toHaveLength(mixed[1]!.status === 200 ? 2 : 1)
  })
})
