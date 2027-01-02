import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { providerErrorMessage } from './providers'
import { APPLE_JS_SRC, createScriptLoader, SCRIPT_TIMEOUT_MS } from './script'

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }))
vi.mock('expo-crypto', () => ({}))

const err = (code: string, status?: number) => Object.assign(new Error('x'), { code, status })

type Tag = { src: string; async: boolean; addEventListener(type: string, fn: () => void): void; remove(): void; fire(type: string): void }
/** Just enough of a document: the script tags in <head>, and a way to finish each one. */
function fakeDocument() {
  const tags: Tag[] = []
  const added: Tag[] = []
  const doc = {
    createElement: () => {
      const listeners: Record<string, (() => void)[]> = {}
      const tag: Tag = {
        src: '', async: false,
        addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn) },
        remove: () => { const at = tags.indexOf(tag); if (at >= 0) tags.splice(at, 1) },
        fire: (type) => { for (const fn of listeners[type] ?? []) fn() },
      }
      return tag
    },
    head: { appendChild: (tag: Tag) => { tags.push(tag); added.push(tag) } },
    querySelector: (selector: string) => tags.find((tag) => selector.includes(tag.src)) ?? null,
  }
  return { doc, tags, added }
}

describe('sign-in errors that retrying cannot fix', () => {
  it('explains an email another account uses', () => {
    for (const provider of ['google', 'apple'] as const) {
      expect(providerErrorMessage(provider, err('EMAIL_IN_USE', 409))).toBe('An account already uses this email. Sign in the way you did before.')
    }
  })
  it('says the account is suspended', () => {
    for (const provider of ['google', 'apple'] as const) {
      expect(providerErrorMessage(provider, err('SUSPENDED', 403))).toBe('This account is suspended.')
    }
  })
})

describe('loading a provider script', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('adds one tag for callers that ask together', async () => {
    const { doc, tags } = fakeDocument()
    const load = createScriptLoader(() => doc)
    const both = Promise.all([load('https://a.test/x.js'), load('https://a.test/x.js')])
    expect(tags).toHaveLength(1)
    expect(tags[0]).toMatchObject({ src: 'https://a.test/x.js', async: true })
    tags[0]!.fire('load')
    await both
    expect(tags).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('removes a failed tag, so the next try fetches again', async () => {
    const { doc, tags, added } = fakeDocument()
    const load = createScriptLoader(() => doc)
    const first = load('https://a.test/x.js')
    tags[0]!.fire('error')
    await expect(first).rejects.toMatchObject({ code: 'NETWORK' })
    expect(tags).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    const second = load('https://a.test/x.js')
    expect(added).toHaveLength(2)
    tags[0]!.fire('load')
    await second
  })

  it('gives up on a tag that never answers, and ignores its late events', async () => {
    const { doc, tags, added } = fakeDocument()
    const load = createScriptLoader(() => doc)
    const first = expect(load('https://a.test/x.js')).rejects.toMatchObject({ code: 'NETWORK' })
    await vi.advanceTimersByTimeAsync(SCRIPT_TIMEOUT_MS)
    await first
    expect(tags).toHaveLength(0)
    const second = load('https://a.test/x.js')
    added[0]!.fire('error')
    expect(tags).toEqual([added[1]])
    const joined = load('https://a.test/x.js')
    expect(added).toHaveLength(2)
    added[1]!.fire('load')
    await Promise.all([second, joined])
  })
})

describe('Apple confirmation for account deletion on web', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers() })

  it('can be tried again after the script failed or stalled', async () => {
    vi.useFakeTimers()
    vi.stubEnv('EXPO_PUBLIC_APPLE_WEB_SERVICES_ID', 'app.divvy.test')
    vi.stubEnv('EXPO_PUBLIC_APPLE_WEB_REDIRECT_URI', 'https://divvy.test/app/auth/apple')
    const { doc, tags, added } = fakeDocument()
    vi.stubGlobal('document', doc)
    vi.stubGlobal('AppleID', undefined)
    const { appleDeletionCode } = await import('./deletion')

    const failed = expect(appleDeletionCode()).rejects.toMatchObject({ code: 'NETWORK' })
    expect(tags[0]!.src).toBe(APPLE_JS_SRC)
    tags[0]!.fire('error')
    await failed

    const stalled = expect(appleDeletionCode()).rejects.toMatchObject({ code: 'NETWORK' })
    await vi.advanceTimersByTimeAsync(SCRIPT_TIMEOUT_MS)
    await stalled

    const third = appleDeletionCode()
    expect(added).toHaveLength(3)
    vi.stubGlobal('AppleID', { auth: { init() {}, signIn: async () => ({ authorization: { code: 'abc' } }) } })
    tags[0]!.fire('load')
    await expect(third).resolves.toEqual({ code: 'abc', platform: 'web' })
  })
})
