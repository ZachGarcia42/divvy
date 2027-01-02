import { describe, expect, it } from 'vitest'
import { joinedFeedback, middleEllipsis } from './composer'

describe('group card helpers', () => {
  it('truncates long links in the middle', () => {
    const url = 'https://divvy.mooo.com/invite/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
    const short = middleEllipsis(url, 36)
    expect(short).toHaveLength(36)
    expect(short.startsWith('https://divvy')).toBe(true)
    expect(short.endsWith('456789')).toBe(true)
    expect(short).toContain('…')
    expect(middleEllipsis('short', 36)).toBe('short')
  })
})

describe('joining a group', () => {
  it('shows a lasting "You’re in" banner to a new member only', () => {
    expect(joinedFeedback('Ski trip', false)).toEqual({ toast: 'You’re in Ski trip', banner: 'You’re in Ski trip' })
    expect(joinedFeedback('Ski trip', true)).toEqual({ toast: 'You’re already in Ski trip.', banner: null })
  })
})
