import { describe, expect, it } from 'vitest'
import { composite, contrastRatio, grade } from './contrast'
import { DARK, LIGHT, type Tokens } from './tokens'

type Pair = { fg: keyof Tokens | string; bg: keyof Tokens | string; min: number; large?: boolean; label: string }

function pairs(tokens: Tokens): Pair[] {
  return [
    { fg: tokens.inkPrimary, bg: tokens.bgVoid, min: 4.5, label: 'primary on canvas' },
    { fg: tokens.inkPrimary, bg: tokens.bgSurface, min: 4.5, label: 'primary on surface' },
    { fg: tokens.inkPrimary, bg: tokens.bgElevated, min: 4.5, label: 'primary on elevated' },
    { fg: tokens.inkSecondary, bg: tokens.bgVoid, min: 4.5, label: 'secondary on canvas' },
    { fg: tokens.inkSecondary, bg: tokens.bgSurface, min: 4.5, label: 'secondary on surface' },
    { fg: tokens.inkTertiary, bg: tokens.bgSurface, min: 4.5, label: 'tertiary on surface' },
    { fg: tokens.inkTertiary, bg: tokens.bgVoid, min: 4.5, label: 'tertiary on canvas' },
    { fg: tokens.tealGlow, bg: tokens.bgSurface, min: 4.5, label: 'accent on surface' },
    { fg: tokens.tealGlow, bg: tokens.bgVoid, min: 4.5, label: 'accent on canvas' },
    { fg: tokens.inkOnTeal, bg: tokens.name === 'light' ? '#2DD4BF' : tokens.tealGlow, min: 4.5, label: 'CTA label on teal' },
    { fg: tokens.owedGreen, bg: tokens.bgSurface, min: 4.5, label: 'owed on surface' },
    { fg: tokens.oweCoral, bg: tokens.bgSurface, min: 4.5, label: 'owe on surface' },
    { fg: tokens.amberWarn, bg: tokens.bgSurface, min: 4.5, label: 'amber on surface' },
    { fg: tokens.heroInk, bg: tokens.bgHeroTeal, min: 4.5, label: 'hero ink on hero' },
    { fg: tokens.heroMuted, bg: tokens.bgHeroTeal, min: 4.5, label: 'hero muted on hero' },
    { fg: tokens.heroOwe, bg: tokens.bgHeroTeal, min: 4.5, label: 'hero owe on hero' },
    { fg: tokens.heroOwed, bg: tokens.bgHeroTeal, min: 4.5, label: 'hero owed on hero' },
    { fg: tokens.heroOwe, bg: '#09292A', min: 4.5, label: 'hero owe on #09292A' },
    { fg: tokens.heroOwed, bg: '#09292A', min: 4.5, label: 'hero owed on #09292A' },
    { fg: tokens.inkSecondary, bg: tokens.bgVoid, min: 4.5, label: 'sign-in tagline on canvas' },
  ]
}

function pillHex(fg: string, over: string) {
  const { r, g, b } = composite(fg, over)
  return `#${[r, g, b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`
}

describe('theme contrast', () => {
  for (const tokens of [DARK, LIGHT]) {
    it(`${tokens.name} text and icons meet WCAG AA`, () => {
      const fails: string[] = []
      for (const pair of pairs(tokens)) {
        const ratio = contrastRatio(String(pair.fg), String(pair.bg))
        if (ratio + 1e-9 < pair.min) fails.push(`${pair.label}: ${ratio.toFixed(2)}:1`)
      }
      const owePill = pillHex(tokens.heroOweBg, tokens.bgHeroTeal)
      const owedPill = pillHex(tokens.heroOwedBg, tokens.bgHeroTeal)
      const oweOnPill = contrastRatio(tokens.heroOwe, owePill)
      const owedOnPill = contrastRatio(tokens.heroOwed, owedPill)
      if (oweOnPill + 1e-9 < 4.5) fails.push(`hero owe on owe pill: ${oweOnPill.toFixed(2)}:1`)
      if (owedOnPill + 1e-9 < 4.5) fails.push(`hero owed on owed pill: ${owedOnPill.toFixed(2)}:1`)
      for (const [bg, fg] of tokens.avatar) {
        const ratio = contrastRatio(fg, bg)
        if (ratio + 1e-9 < 4.5) fails.push(`avatar ${fg} on ${bg}: ${ratio.toFixed(2)}:1`)
      }
      expect(fails, fails.join('\n')).toEqual([])
    })
  }

  it('reports a known AAA pair from the spec', () => {
    expect(contrastRatio(DARK.inkPrimary, DARK.bgVoid)).toBeGreaterThan(18)
    expect(grade(contrastRatio(DARK.inkOnTeal, DARK.tealGlow))).toBe('AAA')
  })
})
