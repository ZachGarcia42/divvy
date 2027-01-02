// Obsidian + Luminous Teal tokens from the approved redesign spec, plus a Light variant that also meets WCAG AA.

export type ThemeName = 'dark' | 'light'

export type Tokens = {
  name: ThemeName
  bgVoid: string
  bgSurface: string
  bgElevated: string
  bgHeroTeal: string
  bgHeroEnd: string
  borderSubtle: string
  borderGlow: string
  inkPrimary: string
  inkSecondary: string
  inkTertiary: string
  tealGlow: string
  tealDeep: string
  inkOnTeal: string
  owedGreen: string
  owedBg: string
  oweCoral: string
  oweBg: string
  amberWarn: string
  amberBg: string
  overlay: string
  dock: string
  ctaEnd: string
  danger: string
  dangerBg: string
  onDanger: string
  heroInk: string
  heroMuted: string
  heroOwe: string
  heroOwed: string
  heroOweBg: string
  heroOwedBg: string
  placeholder: string
  focus: string
  avatar: readonly (readonly [string, string])[]
}

export const DARK: Tokens = {
  name: 'dark',
  bgVoid: '#060B0E',
  bgSurface: '#0D151A',
  bgElevated: '#132028',
  bgHeroTeal: '#09292A',
  bgHeroEnd: '#0A1B20',
  borderSubtle: 'rgba(154, 179, 176, 0.14)',
  borderGlow: 'rgba(45, 212, 191, 0.32)',
  inkPrimary: '#F0F7F6',
  inkSecondary: '#9AB3B0',
  inkTertiary: '#6F8B88',
  tealGlow: '#2DD4BF',
  tealDeep: '#0F766E',
  inkOnTeal: '#041A18',
  owedGreen: '#34D399',
  owedBg: 'rgba(52, 211, 153, 0.12)',
  oweCoral: '#FB7185',
  oweBg: 'rgba(251, 113, 133, 0.13)',
  amberWarn: '#FBBF24',
  amberBg: 'rgba(251, 191, 36, 0.12)',
  overlay: 'rgba(6, 11, 14, 0.72)',
  dock: 'rgba(13, 21, 26, 0.92)',
  ctaEnd: '#14B8A6',
  danger: '#FB7185',
  dangerBg: 'rgba(251, 113, 133, 0.13)',
  onDanger: '#1B070B',
  heroInk: '#F0F7F6',
  heroMuted: '#9AB3B0',
  heroOwe: '#FB7185',
  heroOwed: '#34D399',
  heroOweBg: 'rgba(251, 113, 133, 0.10)',
  heroOwedBg: 'rgba(52, 211, 153, 0.10)',
  placeholder: 'rgba(240, 247, 246, 0.38)',
  focus: '#2DD4BF',
  avatar: [
    ['#134E4A', '#5EEAD4'],
    ['#78350F', '#FCD34D'],
    ['#312E81', '#C7D2FE'],
    ['#9F1239', '#FECDD3'],
    ['#1E3A8A', '#BFDBFE'],
  ],
}

export const LIGHT: Tokens = {
  name: 'light',
  bgVoid: '#F3F7F6',
  bgSurface: '#FFFFFF',
  bgElevated: '#E7EEEC',
  bgHeroTeal: '#0C3332',
  bgHeroEnd: '#0A2426',
  borderSubtle: 'rgba(15, 40, 38, 0.14)',
  borderGlow: 'rgba(15, 118, 110, 0.38)',
  inkPrimary: '#0B1614',
  inkSecondary: '#3A524F',
  inkTertiary: '#4A6562',
  tealGlow: '#0F766E',
  tealDeep: '#0B5C56',
  inkOnTeal: '#041A18',
  owedGreen: '#047857',
  owedBg: 'rgba(4, 120, 87, 0.12)',
  oweCoral: '#BE123C',
  oweBg: 'rgba(190, 18, 60, 0.10)',
  amberWarn: '#92400E',
  amberBg: 'rgba(146, 64, 14, 0.10)',
  overlay: 'rgba(11, 22, 20, 0.45)',
  dock: 'rgba(255, 255, 255, 0.92)',
  ctaEnd: '#14B8A6',
  danger: '#BE123C',
  dangerBg: 'rgba(190, 18, 60, 0.10)',
  onDanger: '#FFFFFF',
  heroInk: '#F0F7F6',
  heroMuted: '#C5D9D6',
  heroOwe: '#FB7185',
  heroOwed: '#34D399',
  heroOweBg: 'rgba(251, 113, 133, 0.10)',
  heroOwedBg: 'rgba(52, 211, 153, 0.10)',
  placeholder: 'rgba(11, 22, 20, 0.42)',
  focus: '#0F766E',
  avatar: [
    ['#D9EFE9', '#0F766E'],
    ['#FDE8D4', '#8F5206'],
    ['#E4E1FB', '#4B3FA8'],
    ['#FBE1E5', '#B4323F'],
    ['#E1EEFB', '#245A9C'],
  ],
}

export const THEME_KEY = 'divvy.theme'

export function tokensFor(name: ThemeName): Tokens {
  return name === 'light' ? LIGHT : DARK
}

/** Map spec tokens onto the short names the existing screens already use. */
export function uiFrom(tokens: Tokens) {
  return {
    bg: tokens.bgVoid,
    card: tokens.bgSurface,
    elevated: tokens.bgElevated,
    line: tokens.borderSubtle,
    glow: tokens.borderGlow,
    teal: tokens.tealGlow,
    tealD: tokens.tealDeep,
    mint: tokens.borderGlow,
    soft: tokens.bgElevated,
    ink: tokens.inkPrimary,
    body: tokens.inkSecondary,
    muted: tokens.inkSecondary,
    hint: tokens.inkTertiary,
    red: tokens.oweCoral,
    redS: tokens.oweBg,
    oweBg: tokens.oweBg,
    owedBg: tokens.owedBg,
    amber: tokens.amberWarn,
    amberS: tokens.amberBg,
    aqua: tokens.tealGlow,
    ok: tokens.owedGreen,
    bad: tokens.oweCoral,
    onTeal: tokens.inkOnTeal,
    hero: tokens.bgHeroTeal,
    heroInk: tokens.heroInk,
    heroMuted: tokens.heroMuted,
    heroOwe: tokens.heroOwe,
    heroOwed: tokens.heroOwed,
    heroOweBg: tokens.heroOweBg,
    heroOwedBg: tokens.heroOwedBg,
    cta: tokens.name === 'light' ? '#2DD4BF' : tokens.tealGlow,
    placeholder: tokens.placeholder,
    dock: tokens.dock,
    overlay: tokens.overlay,
    danger: tokens.danger,
    dangerBg: tokens.dangerBg,
    onDanger: tokens.onDanger,
    focus: tokens.focus,
    avatar: tokens.avatar,
    name: tokens.name,
  }
}

export type Ui = ReturnType<typeof uiFrom>
