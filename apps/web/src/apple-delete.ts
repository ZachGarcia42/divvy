const APPLE_SRC = 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js'
const CLIENT_ID = (import.meta as unknown as { env: Record<string, string | undefined> }).env.VITE_APPLE_WEB_SERVICES_ID?.trim()
  || 'app.divvy.ledger.web'
const REDIRECT = (import.meta as unknown as { env: Record<string, string | undefined> }).env.VITE_APPLE_WEB_REDIRECT_URI?.trim()
  || `${location.origin}/app/auth/apple`

type AppleJs = { auth: { init(options: Record<string, unknown>): void; signIn(): Promise<{ authorization?: { code?: string } }> } }

async function loadApple(): Promise<AppleJs> {
  const existing = (window as unknown as { AppleID?: AppleJs }).AppleID
  if (existing?.auth) return existing
  await new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = APPLE_SRC
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('Couldn’t load Sign in with Apple'))
    document.head.appendChild(script)
  })
  const loaded = (window as unknown as { AppleID?: AppleJs }).AppleID
  if (!loaded?.auth) throw new Error('Couldn’t load Sign in with Apple')
  return loaded
}

export function appleDeleteCancelled(reason: unknown) {
  const error = (reason as { error?: string } | null)?.error
  return error === 'popup_closed_by_user' || error === 'user_cancelled_authorize'
}

/** Fresh Apple authorization code so the server can revoke the Sign in with Apple token. */
export async function appleDeletionCode(): Promise<string> {
  const js = await loadApple()
  const raw = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw)))
  const hashed = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
  js.auth.init({ clientId: CLIENT_ID, scope: 'email', redirectURI: REDIRECT, usePopup: true, nonce: hashed })
  const response = await js.auth.signIn()
  const code = response?.authorization?.code
  if (!code) throw new Error('Apple didn’t return a confirmation code')
  return code
}
