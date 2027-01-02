import { describe, expect, it } from 'vitest'
import { unpackLines } from './repo.ts'
import { groupOf } from './testkit.ts'

describe('ledger loading', () => {
  it('unpacks lines whatever the id contains', () => {
    const lines = [
      { participant_id: 'a:b;c', role: 'payer', minor: 1200 },
      { participant_id: '😀x', role: 'share', minor: 0 },
      { participant_id: 'p1', role: 'share', minor: 1200 },
    ]
    const packed = lines.map((l) => `${l.role[0]}${l.minor}:${[...l.participant_id].length}:${l.participant_id}`).join('')
    expect(unpackLines(packed)).toEqual(lines)
    expect(unpackLines('')).toEqual([])
  })

  it('home, person and single-expense reads agree with the full group', async () => {
    const { call, groupId, ids, detail } = await groupOf(['Maya', 'Sam'])
    const [you, maya, sam] = ids as [string, string, string]
    const g = `/api/groups/${groupId}`
    const add = async (body: Record<string, unknown>) => (await call('POST', `${g}/expenses`, {
      description: 'x', date: '2026-10-01', originalMinor: 1001, payers: [{ participantId: you, minor: 1001 }], split: { type: 'equal', participantIds: ids }, ...body,
    })).json.id as string
    const agree = async () => {
      const full = await detail()
      const home = (await call('GET', '/api/home')).json.groups[0]
      expect(home.yourNetMinor).toBe(full.nets.find((n: any) => n.participantId === you).netMinor)
      const newest = full.expenses[0]
      expect(home.latest).toEqual(newest ? { description: newest.description, date: newest.date } : null)
      const preview = (await call('GET', '/api/me/deletion-preview')).json
      expect(preview.balances[0]?.netMinor ?? 0).toBe(home.yourNetMinor)
      for (const other of [maya, sam]) {
        const edge = full.payments.find((p: any) => [p.fromId, p.toId].includes(you) && [p.fromId, p.toId].includes(other))
        expect((await call('GET', `/api/people/${other}`)).json.lines[0].minor).toBe(edge?.minor ?? 0)
      }
      for (const expense of full.expenses) {
        const one = (await call('GET', `${g}/expenses/${expense.id}`)).json.expense
        const sorted = (e: any) => ({ ...e, payers: [...e.payers].sort((a, b) => a.participantId.localeCompare(b.participantId)), shares: [...e.shares].sort((a, b) => a.participantId.localeCompare(b.participantId)) })
        expect(sorted(one)).toEqual(sorted(expense))
      }
      return home.yourNetMinor as number
    }
    expect(await agree()).toBe(0)
    await add({})
    await add({ kind: 'reimbursement', originalMinor: 300, payers: [{ participantId: you, minor: 300 }] })
    await add({ kind: 'reimbursement', date: '2026-10-05', payers: [{ participantId: maya, minor: 600 }, { participantId: sam, minor: 401 }] })
    const gone = await add({ date: '2026-10-09', description: 'gone' })
    await call('DELETE', `${g}/expenses/${gone}?version=1`)
    await call('POST', `${g}/settlements`, { fromId: maya, toId: you, minor: 250 })
    await call('POST', `${g}/settlements`, { fromId: you, toId: sam, minor: 70 })
    const undone = (await call('POST', `${g}/settlements`, { fromId: sam, toId: you, minor: 999 })).json.id
    await call('DELETE', `${g}/settlements/${undone}`)
    expect(await agree()).not.toBe(0)
    await call('PATCH', g, { simplify: false, confirm: true })
    await agree()

    expect((await call('GET', `${g}/expenses/${gone}`)).json.expense.deleted).toBe(true)
    const other = (await call('POST', '/api/groups', { name: 'Other', timezone: 'UTC' })).json.group.id
    expect((await call('GET', `/api/groups/${other}/expenses/${gone}`)).status).toBe(404)
    expect((await call('POST', `/api/groups/${other}/expenses/${gone}/restore`)).status).toBe(404)
  })
})
