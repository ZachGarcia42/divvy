import { describe, expect, it } from 'vitest'
import { groupOf } from './testkit.ts'

describe('POST /api/settle-all', () => {
  it('records every line in one go and leaves the database usable', async () => {
    const { call, groupId, ids, detail } = await groupOf(['Maya'])
    const [you, maya] = ids as [string, string]
    await call('POST', `/api/groups/${groupId}/expenses`, {
      description: 'Dinner', originalMinor: 2000, payers: [{ participantId: you, minor: 2000 }], split: { type: 'equal', participantIds: ids },
    })
    const line = { groupId, fromId: maya, toId: you, minor: 1000 }
    const settled = await call('POST', '/api/settle-all', { otherParticipantId: maya, lines: [line] })
    expect(settled.status).toBe(200)
    const after = await detail()
    expect(after.settlements).toMatchObject([{ fromId: maya, toId: you, minor: 1000, date: '2026-10-27' }])
    expect(after.payments).toEqual([])
    expect((await call('GET', '/api/home')).status).toBe(200)
  }, 10_000)

  it('refuses a malformed or oversized list with 400', async () => {
    const { call, groupId, ids, detail } = await groupOf(['Maya'])
    const [you, maya] = ids as [string, string]
    const line = { groupId, fromId: maya, toId: you, minor: 100 }
    for (const body of [null, {}, { otherParticipantId: maya, lines: [] }, { otherParticipantId: maya, lines: 'x' }, { otherParticipantId: maya, lines: [null] }, { otherParticipantId: maya, lines: Array(101).fill(line) }]) {
      const res = await call('POST', '/api/settle-all', body)
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('BAD_SETTLEMENT')
    }
    expect((await detail()).settlements).toEqual([])
  })
})
