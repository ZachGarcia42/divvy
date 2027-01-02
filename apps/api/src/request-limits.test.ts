import { describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { createMemorySql } from './db.ts'
import { AUTH_BODY_MAX, BODY_MAX, createHitWindow } from './limits.ts'
import { normalizeEmail } from './repo.ts'

const accepts = (email: string) => { try { normalizeEmail(email); return true } catch { return false } }

describe('email validation', () => {
  it('accepts exactly what the old pattern accepted', () => {
    const old = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    const alphabet = ['a', '.', '@', ' ']
    let samples = ['']
    for (let length = 1; length <= 6; length++) {
      samples = samples.flatMap((s) => alphabet.map((ch) => s + ch))
      for (const s of samples) if (accepts(s) !== old.test(s.trim())) expect.fail(`mismatch on ${JSON.stringify(s)}`)
    }
  })

  it('refuses oversized addresses quickly', () => {
    expect(accepts(`${'a'.repeat(242)}@example.com`)).toBe(true)
    expect(accepts(`${'a'.repeat(243)}@example.com`)).toBe(false)
    const started = performance.now()
    expect(accepts(`a@${'.'.repeat(40_000)}@`)).toBe(false)
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('rate limit window', () => {
  it('stores nothing for refused requests and stays bounded', () => {
    const window = createHitWindow(1000, 100)
    expect(window.take(['email:a', 'ip:1'], 1, 0).ok).toBe(true)
    for (let i = 0; i < 50; i++) expect(window.take([`email:${i}`, 'ip:1'], 1, 1).ok).toBe(false)
    expect(window.size).toBe(2)
    for (let i = 0; i < 500; i++) window.take([`ip:${i + 2}`], 1, 2)
    expect(window.size).toBeLessThanOrEqual(100)
    expect(window.take(['ip:501'], 1, 3).ok).toBe(false)
    expect(window.take(['ip:501'], 1, 1002).ok).toBe(true)
  })
})

describe('request body limit', () => {
  it('answers 413 before parsing, and leaves photos to their own limit', async () => {
    const { app } = createApp(await createMemorySql(), { dev: true, rateFor: async () => '1' })
    const post = (path: string, bytes: number, method = 'POST') =>
      app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pad: 'x'.repeat(bytes) }) })
    const auth = await post('/api/auth/magic-link', AUTH_BODY_MAX)
    expect(auth.status).toBe(413)
    expect(await auth.json()).toMatchObject({ error: { code: 'BODY_TOO_LARGE' } })
    expect((await post('/api/groups', BODY_MAX)).status).toBe(413)
    expect((await post('/api/groups', AUTH_BODY_MAX)).status).toBe(401)
    const photo = await post('/api/groups/g/expenses/e/photo', 5 * 1024 * 1024, 'PUT')
    expect(await photo.json()).toMatchObject({ error: { code: 'PHOTO_TOO_LARGE' } })
  })
})
