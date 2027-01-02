import { describe, expect, it } from 'vitest'
import { groupOf } from './testkit.ts'

describe('malformed request bodies', () => {
  it('are refused with 400 and keep the existing error codes', async () => {
    const { call, groupId, ids, detail } = await groupOf(['Maya'])
    const [you, maya] = ids as [string, string]
    const group = `/api/groups/${groupId}`
    const expense = { description: 'Dinner', date: '2026-10-20', originalMinor: 1000, payers: [{ participantId: you, minor: 1000 }], split: { type: 'equal', participantIds: [you, maya] } }
    const settlement = { fromId: maya, toId: you, minor: 100 }
    const id = (await call('POST', `${group}/expenses`, expense)).json.id as string

    const cases: [string, string, unknown, string][] = []
    for (const [method, path] of [
      ['POST', '/api/groups'], ['PATCH', group], ['POST', `${group}/people`], ['POST', `${group}/categories`],
      ['PATCH', `${group}/categories/cat_general`], ['POST', `${group}/expenses`], ['PATCH', `${group}/expenses/${id}`],
      ['POST', `${group}/expenses/${id}/move`], ['POST', `${group}/expenses/${id}/images`], ['POST', `${group}/settlements`],
      ['POST', `${group}/settlements/x/move`], ['POST', `${group}/nudges`], ['POST', '/api/claims/x'],
      ['POST', '/api/participants/link'], ['POST', '/api/reports'],
    ] as const) {
      for (const body of [null, [], 5, 'text']) cases.push([method, path, body, 'BAD_REQUEST'])
    }
    for (const payers of [{}, 'x', 5, [null], ['x'], [{}], [{ participantId: 5, minor: 1000 }]]) {
      cases.push(['POST', `${group}/expenses`, { ...expense, payers }, 'BAD_SPLIT'])
      cases.push(['PATCH', `${group}/expenses/${id}`, { version: 1, payers }, 'BAD_SPLIT'])
    }
    for (const date of [['2026-10-20'], 20261020, {}]) {
      cases.push(['POST', `${group}/expenses`, { ...expense, date }, 'BAD_DATE'])
      cases.push(['PATCH', `${group}/expenses/${id}`, { version: 1, date }, 'BAD_DATE'])
      cases.push(['POST', `${group}/settlements`, { ...settlement, date }, 'BAD_DATE'])
    }
    for (const note of [5, ['a'], {}]) cases.push(['POST', `${group}/settlements`, { ...settlement, note }, 'BAD_SETTLEMENT'])
    cases.push(['POST', '/api/groups', { name: 'No zone' }, 'BAD_TIMEZONE'])
    for (const timezone of [null, ['UTC'], 5, {}]) {
      cases.push(['POST', '/api/groups', { name: 'Odd', timezone }, 'BAD_TIMEZONE'])
      cases.push(['PATCH', group, { timezone }, 'BAD_TIMEZONE'])
    }
    for (const value of ['maybe', 'false', 1, null]) {
      cases.push(['PATCH', group, { simplify: value }, 'BAD_REQUEST'])
      cases.push(['PATCH', group, { muted: value }, 'BAD_REQUEST'])
    }
    cases.push(
      ['POST', `${group}/defaults`, null, 'BAD_SPLIT'],
      ['POST', `${group}/comments`, [], 'BAD_COMMENT'],
      ['POST', '/api/blocks', null, 'BAD_BLOCK'],
      ['POST', '/api/auth/magic-link', null, 'BAD_EMAIL'],
      ['POST', '/api/groups', { name: 'Odd', currency: 5 }, 'BAD_CURRENCY'],
      ['POST', `${group}/expenses`, { ...expense, originalCurrency: 5 }, 'BAD_CURRENCY'],
    )
    const wrong: string[] = []
    for (const [method, path, body, code] of cases) {
      const res = await call(method, path, body)
      if (res.status !== 400 || res.json?.error?.code !== code) wrong.push(`${method} ${path} ${JSON.stringify(body)} -> ${res.status} ${res.json?.error?.code}`)
    }
    expect(wrong).toEqual([])

    for (const at of ['2026-02-30T10:00:00.000000Z', '0000-01-01T00:00:00.000000Z', '2026-10-20T24:00:00.000000Z']) {
      const res = await call('GET', `/api/feed?cursor=${encodeURIComponent(`${at}|x`)}`)
      expect([res.status, res.json?.error?.code], at).toEqual([400, 'BAD_CURSOR'])
    }
    expect((await call('GET', `/api/feed?cursor=${encodeURIComponent('2028-02-29T23:59:59.999999Z|x')}`)).status).toBe(200)

    // Well-formed bodies, optional nulls and routes that ignore the body behave as before.
    expect((await detail()).expenses).toHaveLength(1)
    expect((await call('POST', `${group}/expenses`, { ...expense, date: null, payers: [{ participantId: you }] })).status).toBe(200)
    expect((await call('POST', `${group}/settlements`, { ...settlement, date: null, note: null })).status).toBe(200)
    expect((await call('PATCH', group, { timezone: 'Europe/Lisbon', muted: true, simplify: false, confirm: true })).status).toBe(200)
    expect((await call('POST', `${group}/archive`, null)).status).toBe(200)
    expect((await call('DELETE', `${group}/expenses/${id}`, null)).json.error.code).toBe('STALE')
  })
})
