import { describe, expect, it } from 'vitest'
import { groupOf } from './testkit.ts'

describe('built-in categories', () => {
  it('cannot be renamed or deleted, while a group’s own categories still can', async () => {
    const { call, groupId, detail } = await groupOf([])
    const path = `/api/groups/${groupId}/categories`
    const labelOf = async (id: string) => (await detail()).categories.find((row: { id: string }) => row.id === id)?.label

    const renamed = await call('PATCH', `${path}/cat_rent`, { label: 'Hacked' })
    expect(renamed.status).toBe(400)
    expect(renamed.json.error.code).toBe('BAD_CATEGORY')
    expect(await labelOf('cat_rent')).toBe('Rent')

    const deleted = await call('DELETE', `${path}/cat_rent`)
    expect(deleted.status).toBe(400)
    expect(deleted.json.error).toEqual({ code: 'BAD_CATEGORY', message: 'Built-in categories cannot be deleted' })

    const own = (await call('POST', path, { label: 'Snacks' })).json.id as string
    expect((await call('PATCH', `${path}/${own}`, { label: 'Treats' })).status).toBe(200)
    expect(await labelOf(own)).toBe('Treats')
    expect((await call('DELETE', `${path}/${own}`)).status).toBe(200)
    expect(await labelOf(own)).toBeUndefined()
  })
})
