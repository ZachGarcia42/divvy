import { formatMoney } from '@divvy/domain'
import { useEffect, useRef, useState } from 'react'
import { Text, type StyleProp, type TextStyle } from 'react-native'
import { useTheme } from '../theme/ThemeProvider'

/** Count a money amount up (or down) over 460ms. Snaps immediately when reduce-motion is on. */
export function useCountUp(target: number, durationMs = 460): number {
  const { reducedMotion } = useTheme()
  const [display, setDisplay] = useState(target)
  const prev = useRef(target)

  useEffect(() => {
    if (reducedMotion) {
      prev.current = target
      setDisplay(target)
      return
    }
    const startVal = prev.current
    const diff = target - startVal
    if (diff === 0) {
      setDisplay(target)
      return
    }
    const start = Date.now()
    let frame = 0
    const tick = () => {
      const t = Math.min(1, (Date.now() - start) / durationMs)
      const eased = 1 - (1 - t) ** 3
      setDisplay(Math.round(startVal + diff * eased))
      if (t < 1) frame = requestAnimationFrame(tick)
      else prev.current = target
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [target, reducedMotion, durationMs])

  return display
}

export function CountMoney({ minor, currency = 'USD', signed = false, style, testID, accessibilityLabel }: {
  minor: number
  currency?: string
  signed?: boolean
  style?: StyleProp<TextStyle>
  testID?: string
  accessibilityLabel?: string
}) {
  const shown = useCountUp(minor)
  const text = signed
    ? `${shown > 0 ? '+' : shown < 0 ? '-' : ''}${formatMoney(Math.abs(shown), currency)}`
    : formatMoney(Math.abs(shown), currency)
  return <Text style={style} testID={testID} accessibilityLabel={accessibilityLabel}>{text}</Text>
}
