import { LedgerError } from '@divvy/domain'
import { describe, expect, it } from 'vitest'
import { createMemorySql } from './db.ts'
import { createFxService } from './fx.ts'
import { groupOf } from './testkit.ts'

describe('exchange-rate lookups', () => {
  it('shares concurrent lookups and briefly remembers failures', async () => {
    const sql = await createMemorySql()
    let now = new Date('2026-10-27T12:00:00Z')
    let calls = 0
    let status = 200
    const fetchStub = (async () => {
      calls++
      await new Promise((r) => setTimeout(r, 5))
      return status === 200 ? new Response(JSON.stringify({ date: '2026-10-20', rates: { USD: 1.1 } })) : new Response('{}', { status })
    }) as unknown as typeof fetch
    const fx = createFxService(sql, { fetch: fetchStub, now: () => now })
    const all = await Promise.all(Array.from({ length: 10 }, () => fx.quote('EUR', 'USD', '2026-10-20')))
    expect(all.every((q) => q.rate === '1.1')).toBe(true)
    expect(calls).toBe(1)

    status = 404
    for (let i = 0; i < 5; i++) await expect(fx.quote('KWD', 'USD', '2026-10-20')).rejects.toMatchObject({ code: 'RATE_UNSUPPORTED' })
    expect(calls).toBe(2)
    now = new Date(now.getTime() + 11 * 60_000)
    status = 200
    expect((await fx.quote('KWD', 'USD', '2026-10-20')).rate).toBe('1.1')

    status = 502
    await expect(fx.quote('GBP', 'USD', '2026-10-20')).rejects.toMatchObject({ code: 'RATE_UNAVAILABLE' })
    await expect(fx.quote('GBP', 'USD', '2026-10-20')).rejects.toMatchObject({ code: 'RATE_UNAVAILABLE' })
    expect(calls).toBe(4)
    now = new Date(now.getTime() + 11_000)
    status = 200
    expect((await fx.quote('GBP', 'USD', '2026-10-20')).rate).toBe('1.1')
  })

  it('personal charts ask once per date and ignore a missing rate for expenses you are not in', async () => {
    const asked: string[] = []
    let down = ''
    const { call, groupId, ids } = await groupOf(['Maya', 'Sam'], undefined, {
      currency: 'EUR',
      rateFor: async (_from, _to, date) => {
        asked.push(date)
        if (date === down) throw new LedgerError('RATE_UNAVAILABLE', 'down')
        return '2'
      },
    })
    const [you, maya, sam] = ids as [string, string, string]
    const add = (date: string, payer: string, who: string[]) => call('POST', `/api/groups/${groupId}/expenses`, {
      description: 'x', date, originalMinor: 1000, payers: [{ participantId: payer, minor: 1000 }], split: { type: 'equal', participantIds: who },
    })
    await add('2026-10-01', you, [you, maya])
    await add('2026-10-01', you, [you, maya])
    await add('2026-10-02', maya, [maya, sam])
    const charts = await call('GET', '/api/me/charts')
    expect(charts.json.months).toEqual([{ month: '2026-10', shareMinor: 2000, paidMinor: 4000 }])
    expect(asked.sort()).toEqual(['2026-10-01', '2026-10-02'])

    down = '2026-10-02'
    expect((await call('GET', '/api/me/charts')).json).toEqual(charts.json)
    down = '2026-10-01'
    expect((await call('GET', '/api/me/charts')).status).toBe(503)
  })
})
