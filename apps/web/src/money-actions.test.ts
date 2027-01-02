// apps/web has no test script: run `npx vitest run` from apps/web.
import { parseMajor } from '@divvy/domain'
import { describe, expect, it } from 'vitest'
import { SAVED_NOT_REFRESHED, parseItems, submitOnce, type ItemRow } from './money-actions.ts'

function harness(holdOnSuccess = false) {
  const lock = { current: false }
  const state = { busy: false, error: 'old error' as string | null }
  const submit = (task: () => Promise<unknown>) => submitOnce(lock, task, {
    onBusy: (busy) => { state.busy = busy },
    onError: (message) => { state.error = message },
    fallback: 'Could not save',
    holdOnSuccess,
  })
  return { lock, state, submit }
}

function deferred() {
  let calls = 0
  let resolve!: () => void
  let reject!: (reason: unknown) => void
  const task = () => new Promise<void>((res, rej) => { calls += 1; resolve = res; reject = rej })
  return { task, calls: () => calls, resolve: () => resolve(), reject: (reason: unknown) => reject(reason) }
}

describe('submitOnce', () => {
  it('ignores a second submit while the first is in flight and marks it busy', async () => {
    const { lock, state, submit } = harness()
    const job = deferred()
    const first = submit(job.task)
    const second = submit(job.task)
    expect(job.calls()).toBe(1)
    expect(lock.current).toBe(true)
    expect(state).toEqual({ busy: true, error: null })
    job.resolve()
    await Promise.all([first, second])
    expect(lock.current).toBe(false)
    expect(state).toEqual({ busy: false, error: null })

    const again = deferred()
    const third = submit(again.task)
    expect(again.calls()).toBe(1)
    again.resolve()
    await third
  })

  it('stays locked when the write succeeded but the refresh failed', async () => {
    const lock = { current: false }
    let error: string | null = null
    let writes = 0
    const options = { onBusy: () => {}, onError: (message: string | null) => { error = message }, fallback: 'Could not save' }
    const write = async () => { writes += 1 }
    await submitOnce(lock, write, options, async () => {})
    expect(lock.current).toBe(false)
    await submitOnce(lock, write, options, async () => { throw new Error('offline') })
    expect(error).toBe(SAVED_NOT_REFRESHED)
    await submitOnce(lock, write, options, async () => {})
    expect(writes).toBe(2)
    expect(lock.current).toBe(true)
  })

  it('reports a failure and allows a retry', async () => {
    const { lock, state, submit } = harness()
    const job = deferred()
    const first = submit(job.task)
    job.reject(new Error('Sign in'))
    await first
    expect(state).toEqual({ busy: false, error: 'Sign in' })
    expect(lock.current).toBe(false)

    await submit(async () => { throw 'nope' })
    expect(state.error).toBe('Could not save')
    await submit(() => { throw new Error('Each item needs a name') })
    expect(state).toEqual({ busy: false, error: 'Each item needs a name' })

    await submit(async () => undefined)
    expect(state.error).toBeNull()
  })

  it('stays locked after success when asked to, and still unlocks after a failure', async () => {
    const { state, submit } = harness(true)
    await submit(async () => { throw new Error('Try again') })
    expect(state).toEqual({ busy: false, error: 'Try again' })
    let calls = 0
    await submit(async () => { calls += 1 })
    await submit(async () => { calls += 1 })
    expect(calls).toBe(1)
    expect(state).toEqual({ busy: true, error: null })
  })
})

const row = (label: string, amount: string, people = ['a', 'b']): ItemRow => ({ label, amount, people })

describe('parseItems', () => {
  it('parses filled rows and skips fully blank ones', () => {
    expect(parseItems(true, [row(' Pizza ', '20'), row('', ''), row('  ', ' ', []), row('Soda', '3.50', ['a'])], 'USD')).toEqual([
      { label: 'Pizza', minor: 2000, participantIds: ['a', 'b'] },
      { label: 'Soda', minor: 350, participantIds: ['a'] },
    ])
    expect(parseItems(true, [row('Ramen', '900')], 'JPY')).toEqual([{ label: 'Ramen', minor: 900, participantIds: ['a', 'b'] }])
  })

  it('rejects a row with an amount but no name', () => {
    expect(() => parseItems(true, [row('Pizza', '20'), row('', '80')], 'USD')).toThrow('Each item needs a name')
    expect(() => parseItems(true, [row('  ', '80')], 'USD')).toThrow('Each item needs a name')
  })

  it('rejects a row with a name but no amount', () => {
    expect(() => parseItems(true, [row('Pizza', '20'), row('Soda', '')], 'USD')).toThrow('Enter an amount for Soda')
    expect(() => parseItems(true, [row('Soda', '  ')], 'USD')).toThrow('Enter an amount for Soda')
  })

  it('keeps rejecting an empty bill, an unassigned item and a bad amount', () => {
    expect(() => parseItems(true, [row('', '')], 'USD')).toThrow('Add at least one item')
    expect(() => parseItems(true, [row('Pizza', '20', [])], 'USD')).toThrow('Assign each item to the people who had it')
    let message = ''
    try { parseMajor('abc', 'USD') } catch (reason) { message = (reason as Error).message }
    expect(message).not.toBe('')
    expect(() => parseItems(true, [row('Pizza', 'abc')], 'USD')).toThrow(message)
  })

  it('ignores hidden rows when itemizing is off', () => {
    expect(parseItems(false, [row('Pizza', 'abc'), row('', '80'), row('Soda', ''), row('Tea', '4', [])], 'USD')).toEqual([])
    expect(parseItems(false, [row('', '')], 'USD')).toEqual([])
  })
})
