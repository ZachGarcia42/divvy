// The bottom sheet used for create group, switch group and add expense. The grab pill drags the panel:
//  - compact (content height) sheets that are `resizable` grow to a tall snap point when dragged up, shrink back when
//    dragged down, and close only when dragged down past a third of their height or flicked down fast;
//  - fixed-height sheets close by the same rule, and otherwise snap back.
// The sheet slides in on its own while the scrim fades, so the dimmed layer never travels up with the panel (a stock
// `animationType="slide"` Modal slides everything, scrim included, which shows as a dark band above the panel).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Animated, Dimensions, Easing, Modal, PanResponder, Platform, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import { basePaddingBottom, useBottomInset, useKeyboardLift } from './insets'
import { dismissTarget, dragOffset, dragOutcome, releaseVelocity, type DragSample, type SheetSnap } from './flows/sheet'

const web = Platform.OS === 'web'
const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
/** When the pointer event happened (DOM timeStamp, same origin as performance.now), not when this handler got to run: a busy main thread can hold events back. */
const stamp = (event: { nativeEvent?: { timestamp?: number; timeStamp?: number } } | undefined): number => {
  const t = event?.nativeEvent?.timestamp ?? event?.nativeEvent?.timeStamp
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : clock()
}
const noSelect = (web ? { userSelect: 'none', WebkitUserSelect: 'none', touchAction: 'none', cursor: 'grab' } : null) as object | null

export function BottomSheet({ onClose, onRequestClose, panelStyle, pillColor, resizable = false, fixedHeight = false, testID, children }: {
  onClose: () => void
  /** Android hardware Back. Defaults to onClose. Add-expense passes a peel that closes Discard confirm first. */
  onRequestClose?: () => void
  panelStyle: StyleProp<ViewStyle>; pillColor: string; resizable?: boolean; fixedHeight?: boolean; testID?: string; children: ReactNode
}) {
  const handleBack = onRequestClose ?? onClose
  const [snap, setSnap] = useState<SheetSnap>(fixedHeight ? 'tall' : 'compact')
  const enter = useRef(new Animated.Value(Dimensions.get('window').height)).current
  const fade = useRef(new Animated.Value(0)).current
  const drag = useRef(new Animated.Value(0)).current
  const live = useRef({ snap, onClose, lift: 0 })
  const panelHeight = useRef(0) // measured panel height; the dismiss distance is a third of it
  const samples = useRef<DragSample[]>([]) // recent pointer positions with performance.now times, for the web flick speed
  const native = !web
  const inset = useBottomInset()
  const lift = useKeyboardLift() // the keyboard's height: the sheet sits above it (see insets.ts)
  live.current = { snap, onClose, lift }

  useEffect(() => {
    const run = Animated.parallel([
      Animated.timing(enter, { toValue: 0, duration: 260, easing: Easing.out(Easing.cubic), useNativeDriver: native }),
      Animated.timing(fade, { toValue: 1, duration: 220, useNativeDriver: native }),
    ])
    run.start()
    return () => run.stop()
  }, [enter, fade, native])

  const mounted = useRef(true)
  const closing = useRef(false) // a dismiss animation is running: nothing may start another one on `drag`
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; drag.stopAnimation() } }, [drag])
  // Snap back to rest. Any animation already running on `drag` is stopped first, so two never fight over the same value.
  const back = () => { if (closing.current) return; drag.stopAnimation(); Animated.spring(drag, { toValue: 0, useNativeDriver: native, bounciness: 4 }).start() }
  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (event) => {
      samples.current = [{ t: stamp(event), y: 0 }]
      if (!closing.current) drag.stopAnimation() // grabbing the sheet mid-snap: the finger takes over from where it is
    },
    onPanResponderMove: (event, g) => {
      if (closing.current) return
      samples.current.push({ t: stamp(event), y: g.dy }); if (samples.current.length > 24) samples.current.shift()
      drag.setValue(dragOffset(g.dy, live.current.snap, resizable && !fixedHeight))
    },
    onPanResponderRelease: (event, g) => {
      if (closing.current) return
      // react-native-web's g.vy is just the last move's delta over the gap before it (and ~0 for a one-move flick); use a window.
      const vy = web ? releaseVelocity(samples.current, stamp(event)) : g.vy
      const outcome = dragOutcome({ dy: g.dy, vy, snap: live.current.snap, resizable: resizable && !fixedHeight, height: panelHeight.current || undefined })
      const tap = Math.abs(g.dx) < 6 && Math.abs(g.dy) < 6
      if (tap && resizable && !fixedHeight) { setSnap((s) => (s === 'tall' ? 'compact' : 'tall')); back(); return }
      if (outcome === 'expand') setSnap('tall')
      if (outcome === 'collapse') setSnap('compact')
      if (outcome === 'dismiss') {
        // One animation: slide off the bottom, then ask to close (the owner unmounts the sheet, so nothing else moves it).
        // If the owner keeps it (a "discard?" prompt) it is still mounted a moment later and springs back once.
        if (closing.current) return
        closing.current = true
        drag.stopAnimation()
        Animated.timing(drag, { toValue: dismissTarget(g.dy, panelHeight.current, live.current.lift), duration: 160, easing: Easing.out(Easing.quad), useNativeDriver: native }).start(({ finished }) => {
          if (!finished) { closing.current = false; return }
          live.current.onClose()
          setTimeout(() => { closing.current = false; if (mounted.current) back() }, 250)
        })
        return
      }
      back()
    },
    onPanResponderTerminate: back,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [resizable, fixedHeight, drag, native])

  return (
    <Modal transparent animationType="none" visible onRequestClose={handleBack} statusBarTranslucent navigationBarTranslucent>
      <View style={styles.root}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.scrim, { opacity: fade }]} pointerEvents="none" />
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" tabIndex={-1} />
        <View style={[styles.wrap, lift ? { paddingBottom: lift } : null]} pointerEvents="box-none">
          <Animated.View
            style={[panelStyle, !fixedHeight && snap === 'tall' && styles.tall, lift ? styles.aboveKeyboard : null, inset ? { paddingBottom: basePaddingBottom(panelStyle) + inset } : null, { transform: [{ translateY: Animated.add(enter, drag) }] }]}
            testID={testID}
            onLayout={(e) => { panelHeight.current = e.nativeEvent.layout.height }}
          >
            <View
              {...pan.panHandlers}
              style={[styles.pillHit, noSelect, web ? ({ order: -3 } as object) : null]}
              accessible
              accessibilityRole="button"
              accessibilityLabel={resizable && !fixedHeight ? 'Panel handle. Drag to resize or close' : 'Panel handle. Drag down to close'}
              testID="sheet-pill"
              {...(web ? ({ tabIndex: -1 } as object) : null)}
            >
              <View style={[styles.pill, { backgroundColor: pillColor }]} />
            </View>
            {children}
          </Animated.View>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scrim: { backgroundColor: 'rgba(6, 11, 14, 0.72)' },
  wrap: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, justifyContent: 'flex-end', pointerEvents: 'box-none' } as object,
  tall: { height: '92%' },
  aboveKeyboard: { maxHeight: '100%' },
  pillHit: { alignSelf: 'stretch', height: 24, marginTop: -8, alignItems: 'center', justifyContent: 'center' },
  pill: { width: 40, height: 5, borderRadius: 3 },
})
