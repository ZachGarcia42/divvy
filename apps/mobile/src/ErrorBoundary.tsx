import { Component, type ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { liveUi } from './theme/live'
import { registerThemeBinder } from './theme/ThemeProvider'

const U = liveUi()

type Props = { children: ReactNode; onError?: (error: unknown) => void; onSignOut?: () => void }
type State = { error: unknown }

/**
 * Last line of defence for the signed-in app. A render error used to be fatal in release builds (the app closed, and
 * because it reopens the last group at launch it closed again on every start). Now it shows a screen with a way out:
 * Try again re-renders from the Groups list (the host clears the remembered group in onError), Sign out leaves the session.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }
  static getDerivedStateFromError(error: unknown): State { return { error: error ?? new Error('Unknown error') } }
  componentDidCatch(error: unknown) {
    try { this.props.onError?.(error) } catch { /* never let the boundary itself throw */ }
  }
  render() {
    if (!this.state.error) return this.props.children
    const s = makeS()
    return (
      <View style={s.wrap} testID="crash-screen">
        <Text style={s.h} accessibilityRole="header">Something went wrong</Text>
        <Text style={s.p}>Divvy hit a problem showing this screen. Your groups and balances are safe on the server.</Text>
        <Pressable style={s.btn} onPress={() => this.setState({ error: null })} accessibilityRole="button" testID="crash-retry"><Text style={s.btnText}>Back to Groups</Text></Pressable>
        {this.props.onSignOut && <Pressable style={[s.btn, s.ghost]} onPress={this.props.onSignOut} accessibilityRole="button" testID="crash-signout"><Text style={[s.btnText, { color: U.teal }]}>Sign out</Text></Pressable>}
      </View>
    )
  }
}

function makeS() {
  return StyleSheet.create({
    wrap: { flex: 1, padding: 24, justifyContent: 'center', backgroundColor: U.bg },
    h: { fontSize: 22, fontWeight: '800', color: U.ink, marginBottom: 8 },
    p: { fontSize: 15, color: U.muted, marginBottom: 20 },
    btn: { backgroundColor: U.cta, borderRadius: 16, minHeight: 52, paddingVertical: 14, alignItems: 'center', justifyContent: 'center', marginTop: 10 },
    ghost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: U.teal },
    btnText: { color: U.onTeal, fontWeight: '800', fontSize: 16 },
  })
}
registerThemeBinder(() => undefined)
