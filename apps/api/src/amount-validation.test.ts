import { describe, expect, it } from 'vitest'
import { MAX_SPLIT_ROWS } from '@divvy/domain'
import { groupOf } from './testkit.ts'

async function setup() {
  const ctx = await groupOf(['Maya'], undefined, { rateFor: async () => '0.00006' })
  const [you, maya] = ctx.ids as [string, string]
  const path = `/api/groups/${ctx.groupId}/expenses`
  const split = { type: 'equal', participantIds: [you, maya] }
  const body = (extra: object = {}) => ({ description: 'Snack', date: '2026-10-20', originalMinor: 1000, payers: [{ participantId: you, minor: 1000 }], split, ...extra })
  const add = (extra: object = {}) => ctx.call('POST', path, body(extra))
  const read = async (id: string) => (await ctx.call('GET', `${path}/${id}`)).json.expense
  const edit = async (id: string, patch: object) => ctx.call('PATCH', `${path}/${id}`, { version: (await read(id)).version, ...patch })
  const refused = async (res: Promise<{ status: number; json: any }>, code: string, label = '') => {
    const { status, json } = await res
    expect(status, `${label} ${JSON.stringify(json)}`).toBe(400)
    expect(json.error.code, label).toBe(code)
    return json.error.message as string
  }
  return { ...ctx, you, maya, split, add, read, edit, refused }
}

describe('expense amounts', () => {
  it('refuses zero rates, bad agreed amounts and conversions that come to zero', async () => {
    const { you, maya, add, read, edit, refused, detail } = await setup()
    for (const rate of ['00', '00.0', `${'0'.repeat(500)}1`]) await refused(add({ originalCurrency: 'EUR', rate }), 'BAD_RATE', rate.slice(0, 8))

    for (const originalCurrency of ['USD', 'EUR']) {
      for (const settlementMinor of [0, -100, 10.5, '500', null, 3_000_000_000]) {
        await refused(add({ originalCurrency, rate: '1.1', settlementMinor }), 'BAD_AMOUNT', `${originalCurrency} ${settlementMinor}`)
      }
    }

    // 50.00 IDR at 0.00006 is $0.003, which rounds to nothing.
    const tiny = { originalCurrency: 'IDR', originalMinor: 5000 }
    expect(await refused(add(tiny), 'BAD_AMOUNT')).toContain('$0.00')
    const exact = { type: 'exact', amounts: [{ participantId: you, minor: 2500 }, { participantId: maya, minor: 2500 }] }
    expect(await refused(add({ ...tiny, split: exact }), 'BAD_AMOUNT')).toContain('$0.00')
    const items = (minor: number) => [{ label: 'Tea', minor, participantIds: [you, maya] }]
    expect(await refused(add({ ...tiny, split: undefined, items: items(5000) }), 'BAD_AMOUNT')).toContain('$0.00')
    expect((await detail()).expenses).toHaveLength(0)

    // The placeholder amount sent beside real items may convert to nothing.
    const itemized = await add({ originalCurrency: 'IDR', originalMinor: 1, split: undefined, items: items(1_000_000) })
    expect(itemized.status).toBe(200)
    expect((await read(itemized.json.id)).settlementMinor).toBe(60)

    const agreed = await add({ ...tiny, settlementMinor: 25 })
    expect(agreed.status).toBe(200)
    expect(await read(agreed.json.id)).toMatchObject({ settlementMinor: 25, overridden: true })

    const id = itemized.json.id as string
    await refused(edit(id, { settlementMinor: 0 }), 'BAD_AMOUNT')
    expect(await refused(edit(id, { originalMinor: 5000 }), 'BAD_AMOUNT')).toContain('$0.00')
    expect((await read(id)).settlementMinor).toBe(60)
  })

  it('still edits an older zero-value expense while its amount stays the same', async () => {
    const { sql, add, read, edit, refused } = await setup()
    const legacy = async (rate: string, overridden: boolean) => {
      const id = (await add({ originalCurrency: 'IDR', originalMinor: 1_000_000 })).json.id as string
      await sql.query(`update expenses set original_minor = 5000, settlement_minor = 0, rate = $2, overridden = $3 where id = $1`, [id, rate, overridden])
      await sql.query(`update expense_lines set minor = 0 where expense_id = $1`, [id])
      return id
    }
    const rounded = await legacy('0.00006', false)
    expect((await edit(rounded, { description: 'Renamed' })).status).toBe(200)
    expect(await read(rounded)).toMatchObject({ description: 'Renamed', settlementMinor: 0 })
    await refused(edit(rounded, { originalMinor: 4000 }), 'BAD_AMOUNT')
    expect((await edit(rounded, { originalMinor: 1_000_000 })).status).toBe(200)
    expect((await read(rounded)).settlementMinor).toBe(60)

    const zeroRate = await legacy('00', false)
    expect((await edit(zeroRate, { description: 'Renamed' })).status).toBe(200)
    await refused(edit(zeroRate, { rate: '000' }), 'BAD_RATE')

    const overridden = await legacy('0.5', true)
    expect((await edit(overridden, { description: 'Renamed' })).status).toBe(200)
    expect((await edit(overridden, { description: 'Again', settlementMinor: 0 })).status).toBe(200)
    expect(await read(overridden)).toMatchObject({ description: 'Again', settlementMinor: 0, overridden: true })
  })
})

describe('split and item inputs', () => {
  it('stores only known split keys and refuses oversized or malformed input', async () => {
    const { you, maya, add, read, refused } = await setup()
    const amounts = [{ participantId: you, minor: 600 }, { participantId: maya, minor: 400 }]
    const saved = await add({ split: { type: 'exact', amounts: amounts.map((row) => ({ ...row, junk: 'A'.repeat(5000) })) } })
    expect(saved.status).toBe(200)
    expect((await read(saved.json.id)).splitInputs).toEqual({ amounts })

    const crowd = Array.from({ length: MAX_SPLIT_ROWS + 1 }, (_, i) => `p${i}`)
    expect(await refused(add({ split: { type: 'equal', participantIds: crowd } }), 'BAD_SPLIT')).toContain(`at most ${MAX_SPLIT_ROWS} people`)

    const item = { label: 'Tea', minor: 1000, participantIds: [you, maya] }
    for (const items of ['abc', [null], [{ ...item, label: 7 }], [{ ...item, label: 'A'.repeat(5000) }], [{ ...item, participantIds: 'ab' }], Array.from({ length: 101 }, () => item)]) {
      await refused(add({ split: undefined, items }), 'BAD_SPLIT', JSON.stringify(items).slice(0, 40))
    }
  })
})
