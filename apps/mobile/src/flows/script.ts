// Loads the provider scripts (Apple JS, Google Identity Services) on web. Shared by sign-in and account deletion.

export const APPLE_JS_SRC = 'https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js'

/** How long a script may take before it counts as failed. Generous, so a slow connection still gets through. */
export const SCRIPT_TIMEOUT_MS = 30_000

type ScriptTag = { src: string; async: boolean; addEventListener(type: 'load' | 'error', listener: () => void): void; remove(): void }
type ScriptDocument = { createElement(tag: 'script'): ScriptTag; head: { appendChild(node: ScriptTag): unknown } }

/**
 * Returns `load(src)`: adds the script tag and resolves once it has loaded. Callers that ask while it loads share one tag.
 * A tag that fails or takes too long is removed and rejects with code NETWORK, so the next call fetches it afresh.
 */
export function createScriptLoader(documentOf: () => ScriptDocument, timeoutMs = SCRIPT_TIMEOUT_MS) {
  const loading = new Map<string, Promise<void>>()
  return (src: string): Promise<void> => {
    const pending = loading.get(src)
    if (pending) return pending
    const doc = documentOf()
    const script = doc.createElement('script')
    const promise = new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = () => {
        if (settled) return false
        settled = true
        clearTimeout(timer)
        loading.delete(src)
        return true
      }
      const fail = () => {
        if (!settle()) return
        script.remove()
        reject(Object.assign(new Error('Script failed'), { code: 'NETWORK' }))
      }
      const timer = setTimeout(fail, timeoutMs)
      script.addEventListener('load', () => { if (settle()) resolve() })
      script.addEventListener('error', fail)
    })
    loading.set(src, promise)
    script.src = src
    script.async = true
    doc.head.appendChild(script)
    return promise
  }
}

export const loadScript = createScriptLoader(() => (globalThis as unknown as { document: ScriptDocument }).document)
