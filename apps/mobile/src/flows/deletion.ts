import { Platform } from 'react-native'
import * as Crypto from 'expo-crypto'
import { appleWebConfig, appleWebError, nonceFromBytes } from './providers'
import { sha256Hex } from './web'

export { ACCOUNT_DELETED_TOAST, APPLE_DELETE_CANCELLED, APPLE_DELETE_PROMPT, appleDeletionCancel } from './deletion-copy'

export type DeletionPreview = {
  balances: { groupId: string; groupName: string; currency: string; netMinor: number }[]
  soloGroupCount: number
  appleLinked: boolean
}

type AppleNative = typeof import('expo-apple-authentication')
type AppleSignInResponse = { authorization?: { code?: string; id_token?: string } }
type AppleJs = { auth: { init(options: Record<string, unknown>): void; signIn(): Promise<AppleSignInResponse> } }

const loadAppleNative = (): AppleNative | null => {
  if (Platform.OS !== 'ios') return null
  try { return require('expo-apple-authentication') as AppleNative } catch { return null }
}

const APPLE_SRC = 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js'
const APPLE_WEB = appleWebConfig({
  EXPO_PUBLIC_APPLE_WEB_SERVICES_ID: process.env.EXPO_PUBLIC_APPLE_WEB_SERVICES_ID,
  EXPO_PUBLIC_APPLE_WEB_REDIRECT_URI: process.env.EXPO_PUBLIC_APPLE_WEB_REDIRECT_URI,
})

/** Fresh Sign in with Apple authorization code for account deletion. Throws cancel / errors. */
export async function appleDeletionCode(): Promise<{ code: string; platform: 'ios' | 'web' }> {
  if (Platform.OS === 'ios') {
    const apple = loadAppleNative()
    if (!apple) throw Object.assign(new Error('Apple unavailable'), { code: 'NOT_CONFIGURED' })
    const nonce = nonceFromBytes(Crypto.getRandomBytes(32))
    const hashed = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, nonce, { encoding: Crypto.CryptoEncoding.HEX })
    const credential = await apple.signInAsync({
      requestedScopes: [apple.AppleAuthenticationScope.EMAIL],
      nonce: hashed,
    })
    if (!credential.authorizationCode) throw Object.assign(new Error('No code'), { code: 'BAD_TOKEN' })
    return { code: credential.authorizationCode, platform: 'ios' }
  }
  if (Platform.OS === 'web' && APPLE_WEB) {
    const browser = globalThis as unknown as {
      document: { createElement(tag: string): any; head: { appendChild(node: unknown): void }; querySelector(selector: string): any }
      crypto: { getRandomValues(bytes: Uint8Array): Uint8Array; subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } }
      AppleID?: AppleJs
    }
    if (!browser.AppleID?.auth) {
      await new Promise<void>((resolve, reject) => {
        const existing = browser.document.querySelector(`script[src="${APPLE_SRC}"]`)
        const script = existing ?? browser.document.createElement('script')
        script.addEventListener('load', () => resolve())
        script.addEventListener('error', () => reject(Object.assign(new Error('Script failed'), { code: 'NETWORK' })))
        if (!existing) {
          script.src = APPLE_SRC
          script.async = true
          browser.document.head.appendChild(script)
        }
      })
    }
    const js = browser.AppleID
    if (!js?.auth) throw Object.assign(new Error('Apple JS missing'), { code: 'NOT_CONFIGURED' })
    const raw = nonceFromBytes(browser.crypto.getRandomValues(new Uint8Array(32)))
    const hashed = await sha256Hex(raw, browser.crypto.subtle)
    js.auth.init({ clientId: APPLE_WEB.clientId, scope: 'email', redirectURI: APPLE_WEB.redirectURI, usePopup: true, nonce: hashed })
    try {
      const response = await js.auth.signIn()
      const code = response?.authorization?.code
      if (!code) throw Object.assign(new Error('No code'), { code: 'BAD_TOKEN' })
      return { code, platform: 'web' }
    } catch (reason) {
      throw appleWebError(reason)
    }
  }
  throw Object.assign(new Error('Confirm with Apple on iPhone or the web.'), { code: 'APPLE_CONFIRMATION_REQUIRED' })
}

