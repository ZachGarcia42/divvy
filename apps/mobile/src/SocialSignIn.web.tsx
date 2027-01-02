// Web build: Sign in with Apple (Apple JS popup) and Sign in with Google (Google Identity Services button), each with a
// nonce: the provider gets sha256(raw) as hex and POST /api/auth/<provider> gets raw with platform 'web'.
import { Ionicons } from '@expo/vector-icons'
import { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { appleWebConfig, appleWebError, appleWebName, nonceFromBytes, providerBody, providerErrorMessage, visibleButtons, type AppleWebConfig, type Providers } from './flows/providers'
import { APPLE_JS_SRC, loadScript } from './flows/script'
import { sha256Hex, SIGN_IN_WIDTH } from './flows/web'

const GIS_SRC = 'https://accounts.google.com/gsi/client'
// Literal reads: Expo only inlines EXPO_PUBLIC_* when accessed by name.
const WEB_CLIENT_ID = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID?.trim() || ''
const APPLE_WEB = appleWebConfig({
  EXPO_PUBLIC_APPLE_WEB_SERVICES_ID: process.env.EXPO_PUBLIC_APPLE_WEB_SERVICES_ID,
  EXPO_PUBLIC_APPLE_WEB_REDIRECT_URI: process.env.EXPO_PUBLIC_APPLE_WEB_REDIRECT_URI,
})

type Gis = {
  accounts: { id: {
    initialize(options: Record<string, unknown>): void
    renderButton(parent: unknown, options: Record<string, unknown>): void
    cancel(): void
  } }
}
type AppleSignInResponse = { authorization?: { id_token?: string }; user?: { name?: { firstName?: string; lastName?: string } } }
type AppleJs = { auth: { init(options: Record<string, unknown>): void; signIn(): Promise<AppleSignInResponse> } }
const browser = globalThis as unknown as {
  crypto: { getRandomValues(bytes: Uint8Array): Uint8Array; subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } }
  google?: Gis
  AppleID?: AppleJs
}

async function loadGis(): Promise<Gis> {
  if (!browser.google?.accounts?.id) await loadScript(GIS_SRC)
  if (!browser.google) throw new Error('GIS missing')
  return browser.google
}
async function loadAppleJs(): Promise<AppleJs> {
  if (!browser.AppleID?.auth) await loadScript(APPLE_JS_SRC)
  if (!browser.AppleID?.auth) throw new Error('Apple JS missing')
  return browser.AppleID
}
const freshNonce = async () => {
  const raw = nonceFromBytes(browser.crypto.getRandomValues(new Uint8Array(32)))
  return { raw, hashed: await sha256Hex(raw, browser.crypto.subtle) }
}
type AppleReady = { js: AppleJs; raw: string }
/** Loads Apple JS and sets it up with a fresh nonce. */
async function prepareApple({ clientId, redirectURI }: AppleWebConfig): Promise<AppleReady> {
  const [js, { raw, hashed }] = await Promise.all([loadAppleJs(), freshNonce()])
  js.auth.init({ clientId, scope: 'name email', redirectURI, usePopup: true, nonce: hashed })
  return { js, raw }
}

export function SocialSignIn({ providers, next, onSignIn, onError }: {
  providers: Providers
  next: string | null
  onSignIn: (provider: 'google' | 'apple', body: Record<string, unknown>) => Promise<void>
  onError: (message: string | null) => void
}) {
  const shown = visibleButtons(providers, { os: 'web', appleAvailable: !!APPLE_WEB, googleConfigured: !!WEB_CLIENT_ID })
  const host = useRef<any>(null)
  const [busy, setBusy] = useState<'google' | 'apple' | null>(null)
  const [round, setRound] = useState(0)
  const latest = useRef({ next, onSignIn, onError })
  latest.current = { next, onSignIn, onError }

  // Apple: init ahead of the tap with a fresh nonce, so the click calls signIn() synchronously and the popup isn't blocked.
  const apple = useRef<AppleReady | null>(null)
  const appleLoading = useRef<Promise<AppleReady> | null>(null)
  const [appleRound, setAppleRound] = useState(0)
  useEffect(() => {
    if (!shown.apple || !APPLE_WEB) return
    apple.current = null
    const loading = prepareApple(APPLE_WEB)
    appleLoading.current = loading
    loading.then((ready) => {
      if (appleLoading.current !== loading) return
      appleLoading.current = null
      apple.current = ready
    }, (reason) => {
      if (appleLoading.current !== loading) return
      appleLoading.current = null
      latest.current.onError(providerErrorMessage('apple', reason))
    })
    return () => { appleLoading.current = null }
  }, [shown.apple, appleRound])

  const signInWithApple = () => {
    const ready = apple.current
    if (busy || !APPLE_WEB) return
    apple.current = null // each nonce is used once
    const pending = ready?.js.auth.signIn()
    // Not ready: Apple JS is still loading, or it failed to load and this tap tries again.
    const loading = ready ? null : appleLoading.current ?? prepareApple(APPLE_WEB)
    appleLoading.current = null
    const { next: target, onSignIn: send, onError: report } = latest.current
    setBusy('apple')
    report(null)
    void (async () => {
      let attempt = ready
      try {
        attempt ??= await loading!
        const response = await (pending ?? attempt.js.auth.signIn()).catch((reason) => { throw appleWebError(reason) })
        const token = response?.authorization?.id_token
        if (!token) throw Object.assign(new Error('No token'), { code: 'BAD_TOKEN' })
        await send('apple', providerBody('apple', token, target, appleWebName(response.user), { nonce: attempt.raw, platform: 'web' }))
      } catch (reason) {
        // A popup opened after waiting for the script can be refused; the next tap opens it directly.
        const waited = !ready && (reason as { code?: string } | null)?.code === 'POPUP_BLOCKED'
        report(waited ? 'Sign in with Apple is ready now. Tap it again.' : providerErrorMessage('apple', reason))
      } finally {
        setBusy(null)
        if (attempt) setAppleRound((value) => value + 1)
      }
    })()
  }

  const [googleFailed, setGoogleFailed] = useState(false)
  const retryGoogle = () => {
    setGoogleFailed(false)
    latest.current.onError(null)
    setRound((value) => value + 1)
  }
  useEffect(() => {
    if (!shown.google) return
    let live = true
    // A fresh nonce for every render of the button; the API takes each ID token once.
    Promise.all([loadGis(), freshNonce()]).then(([gis, { raw, hashed }]) => {
      if (!live || !host.current) return
      gis.accounts.id.initialize({
        client_id: WEB_CLIENT_ID,
        // GIS has only a top-level nonce option; GIS itself builds the FedCM navigator.credentials.get call, so
        // Chrome's "nonce should be in params" console warning comes from Google's library, not this code.
        nonce: hashed,
        ux_mode: 'popup',
        auto_select: false,
        itp_support: true,
        // Button only (no One Tap prompt is ever shown, so use_fedcm_for_prompt is irrelevant and left unset).
        use_fedcm_for_button: true,
        callback: async (response: { credential?: string }) => {
          const { next: target, onSignIn: send, onError: report } = latest.current
          if (!response.credential) return
          setBusy('google')
          report(null)
          try {
            await send('google', providerBody('google', response.credential, target, undefined, { nonce: raw, platform: 'web' }))
          } catch (reason) {
            report(providerErrorMessage('google', reason))
          } finally {
            if (live) { setBusy(null); setRound((value) => value + 1) }
          }
        },
      })
      gis.accounts.id.renderButton(host.current, { type: 'standard', theme: 'outline', size: 'large', text: 'signin_with', shape: 'rectangular', width: Math.max(200, Math.min(SIGN_IN_WIDTH, Math.floor((host.current as unknown as { getBoundingClientRect?: () => { width: number } }).getBoundingClientRect?.().width || SIGN_IN_WIDTH))) })
    }).catch((reason) => { if (live) { setGoogleFailed(true); latest.current.onError(providerErrorMessage('google', reason)) } })
    return () => { live = false; browser.google?.accounts?.id?.cancel() }
  }, [shown.google, round])

  if (!shown.google && !shown.apple) return null
  return (
    <View style={styles.stack} testID="social-sign-in">
      {shown.apple && (
        <Pressable style={[styles.apple, !!busy && styles.disabled]} disabled={!!busy} onPress={signInWithApple} testID="sign-in-apple"
          accessibilityRole="button" accessibilityLabel="Sign in with Apple" accessibilityState={{ disabled: !!busy, busy: busy === 'apple' }}>
          <Ionicons name="logo-apple" size={20} color="#fff" />
          <Text style={styles.appleText}>{busy === 'apple' ? 'Signing in…' : 'Sign in with Apple'}</Text>
        </Pressable>
      )}
      {shown.google && <View ref={host} style={[styles.google, googleFailed && styles.hidden]} testID="sign-in-google" accessibilityLabel="Sign in with Google" />}
      {shown.google && googleFailed && (
        <Pressable style={styles.retry} disabled={!!busy} onPress={retryGoogle} testID="sign-in-google-retry" accessibilityRole="button" accessibilityState={{ disabled: !!busy }}>
          <Text style={styles.retryText}>Try loading Google again</Text>
        </Pressable>
      )}
      {busy === 'google' && <Text style={styles.busy}>Signing in…</Text>}
    </View>
  )
}

const styles = StyleSheet.create({
  stack: { gap: 10, alignItems: 'center' },
  apple: { minHeight: 44, height: 44, width: '100%', maxWidth: SIGN_IN_WIDTH, alignSelf: 'center', flexDirection: 'row', gap: 8, borderRadius: 4, backgroundColor: '#000', alignItems: 'center', justifyContent: 'center' },
  appleText: { fontSize: 16, fontWeight: '600', color: '#fff' },
  disabled: { opacity: 0.5 },
  google: { minHeight: 44, width: '100%', maxWidth: SIGN_IN_WIDTH, alignSelf: 'center', alignItems: 'center' },
  hidden: { display: 'none' },
  retry: { minHeight: 44, width: '100%', maxWidth: SIGN_IN_WIDTH, alignSelf: 'center', borderRadius: 4, borderWidth: 1, borderColor: '#c9d3cd', backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  retryText: { fontSize: 15, fontWeight: '600', color: '#14221c' },
  busy: { fontSize: 14, color: '#4b5a53' },
})
