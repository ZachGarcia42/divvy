import { PRF_SALT_BYTES, prfGetOptions, prfNativeExtensions, readPrfOutput } from '@divvy/crypto'
import { passkeyFailure } from './passkey-errors'

/** Native passkeys: react-native-passkey is optional at runtime. If the module or PRF is missing, callers use recovery or QR. */
async function nativePasskey(): Promise<null | {
  create: (options: unknown) => Promise<Record<string, unknown>>
  get: (options: unknown) => Promise<Record<string, unknown>>
}> {
  try {
    const mod = await import('react-native-passkey') as unknown as { Passkey?: { create: (options: unknown) => Promise<Record<string, unknown>>; get: (options: unknown) => Promise<Record<string, unknown>>; isSupported: () => boolean } }
    if (!mod.Passkey?.isSupported?.()) return null
    return {
      create: (options) => mod.Passkey!.create(options),
      get: (options) => mod.Passkey!.get(options),
    }
  } catch {
    return null
  }
}

export async function createPasskey(options: Record<string, unknown>) {
  const native = await nativePasskey()
  if (!native) throw Object.assign(new Error('Passkeys are not available on this device'), { code: 'PRF_UNAVAILABLE' })
  let response: Record<string, unknown>
  try {
    response = await native.create({
      ...options,
      authenticatorSelection: { ...(options.authenticatorSelection as object), userVerification: 'required' },
      extensions: prfNativeExtensions(),
    })
  } catch (reason) {
    throw passkeyFailure(reason)
  }
  const prf = readPrfOutput((response.clientExtensionResults as { prf?: { results?: unknown } } | undefined)?.prf?.results)
  return { response, prf }
}

export async function getPasskey(options: Record<string, unknown>, rpId: string) {
  const native = await nativePasskey()
  if (!native) throw Object.assign(new Error('Passkeys are not available on this device'), { code: 'PRF_UNAVAILABLE' })
  const allow = Array.isArray(options.allowCredentials) ? options.allowCredentials as { id: string }[] : []
  let response: Record<string, unknown>
  try {
    response = await native.get(prfGetOptions(String(options.challenge), rpId, allow.map((row) => row.id), Array.from(PRF_SALT_BYTES)))
  } catch (reason) {
    throw passkeyFailure(reason)
  }
  const prf = readPrfOutput((response.clientExtensionResults as { prf?: { results?: unknown } } | undefined)?.prf?.results)
  return { response, prf }
}
