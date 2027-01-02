import AsyncStorage from '@react-native-async-storage/async-storage'
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { AccessibilityInfo, Platform } from 'react-native'
import { THEME_KEY, tokensFor, uiFrom, type ThemeName, type Tokens, type Ui } from './tokens'

type ThemeValue = {
  name: ThemeName
  tokens: Tokens
  ui: Ui
  reducedMotion: boolean
  setTheme: (name: ThemeName) => void
}

const ThemeContext = createContext<ThemeValue | null>(null)

const binders = new Set<(tokens: Tokens) => void>()

export function registerThemeBinder(bind: (tokens: Tokens) => void) {
  binders.add(bind)
  bind(tokensFor('dark'))
  return () => { binders.delete(bind) }
}

function applyBinders(tokens: Tokens) {
  for (const bind of binders) bind(tokens)
}

function readPrefersReducedMotion() {
  if (Platform.OS !== 'web') return false
  const media = (globalThis as unknown as { matchMedia?: (q: string) => { matches: boolean } }).matchMedia
  return !!media?.('(prefers-reduced-motion: reduce)').matches
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [name, setName] = useState<ThemeName>('dark')
  const [reducedMotion, setReducedMotion] = useState(readPrefersReducedMotion)
  const tokens = tokensFor(name)
  applyBinders(tokens)

  useEffect(() => {
    AsyncStorage.getItem(THEME_KEY).then((saved) => {
      if (saved === 'light' || saved === 'dark') setName(saved)
    }).catch(() => undefined)
  }, [])

  useEffect(() => {
    let live = true
    AccessibilityInfo.isReduceMotionEnabled().then((on) => { if (live) setReducedMotion(on || readPrefersReducedMotion()) }).catch(() => undefined)
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (on) => setReducedMotion(on || readPrefersReducedMotion()))
    const media = Platform.OS === 'web'
      ? (globalThis as unknown as { matchMedia?: (q: string) => { matches: boolean; addEventListener?: (t: string, f: () => void) => void; removeEventListener?: (t: string, f: () => void) => void } }).matchMedia?.('(prefers-reduced-motion: reduce)')
      : undefined
    const onMedia = () => setReducedMotion(!!media?.matches)
    media?.addEventListener?.('change', onMedia)
    return () => {
      live = false
      sub.remove()
      media?.removeEventListener?.('change', onMedia)
    }
  }, [])

  const setTheme = useCallback((next: ThemeName) => {
    setName(next)
    AsyncStorage.setItem(THEME_KEY, next).catch(() => undefined)
  }, [])

  const value = useMemo<ThemeValue>(() => ({
    name, tokens, ui: uiFrom(tokens), reducedMotion, setTheme,
  }), [name, tokens, reducedMotion, setTheme])

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeValue {
  const value = useContext(ThemeContext)
  if (!value) {
    const tokens = tokensFor('dark')
    return { name: 'dark', tokens, ui: uiFrom(tokens), reducedMotion: false, setTheme: () => undefined }
  }
  return value
}
