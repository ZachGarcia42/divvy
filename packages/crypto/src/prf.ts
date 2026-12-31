import { PRF_SALT } from './constants.ts'
import { base64UrlToBytes, utf8 } from './bytes.ts'

export const PRF_SALT_BYTES = utf8(PRF_SALT)

export type PrfEval = {
  first: Uint8Array | number[]
}

/** Browser WebAuthn requires the PRF salt as bytes. */
export function prfCreateExtensions() {
  return {
    prf: {
      eval: { first: PRF_SALT_BYTES } satisfies PrfEval,
    },
  }
}

/** react-native-passkey decodes the salt as a byte array on the native bridge. */
export function prfNativeExtensions() {
  return {
    prf: {
      eval: { first: Array.from(PRF_SALT_BYTES) },
    },
  }
}

/** Options that every Divvy PRF call must send. userVerification is always required so the output stays stable. */
export function prfGetOptions(challenge: string, rpId: string, allowCredentialIds: string[] = [], salt: Uint8Array | number[] = PRF_SALT_BYTES) {
  return {
    challenge,
    rpId,
    userVerification: 'required' as const,
    timeout: 60_000,
    allowCredentials: allowCredentialIds.map((id) => ({ type: 'public-key' as const, id })),
    extensions: {
      prf: {
        eval: { first: salt } satisfies PrfEval,
      },
    },
  }
}

export function readPrfOutput(results: unknown): Uint8Array | null {
  if (!results || typeof results !== 'object') return null
  const first = (results as { first?: unknown }).first
  if (typeof first === 'string') {
    const bytes = base64UrlToBytes(first)
    return bytes.length === 32 ? bytes : null
  }
  if (first instanceof ArrayBuffer) {
    const bytes = new Uint8Array(first)
    return bytes.length === 32 ? bytes : null
  }
  if (first instanceof Uint8Array) return first.length === 32 ? first : null
  if (Array.isArray(first) && first.every((byte) => Number.isInteger(byte))) {
    const bytes = Uint8Array.from(first as number[])
    return bytes.length === 32 ? bytes : null
  }
  return null
}

export function clientSupportsPrfHint(os: string, osVersion: string | null): boolean {
  if (os === 'web') return true
  if (os === 'ios') {
    if (!osVersion) return false
    const [major, minor] = osVersion.split('.').map((part) => Number(part))
    if (!major) return false
    if (major > 18) return true
    if (major < 18) return false
    return (minor ?? 0) >= 4
  }
  if (os === 'android') return true
  return false
}
