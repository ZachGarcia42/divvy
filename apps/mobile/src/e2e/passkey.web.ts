import { PRF_SALT_BYTES, prfGetOptions, readPrfOutput } from '@divvy/crypto'
import { passkeyFailure } from './passkey-errors'
import { credentialIdBytes, credentialsToBytes } from './webauthn-bytes'

type Cred = {
  toJSON: () => Record<string, unknown>
  getClientExtensionResults: () => { prf?: { results?: unknown } }
}

function credentials() {
  const nav = (globalThis as unknown as { navigator?: { credentials?: { create: (options: unknown) => Promise<Cred | null>; get: (options: unknown) => Promise<Cred | null> } } }).navigator
  if (!nav?.credentials) throw Object.assign(new Error('Passkeys are not available in this browser'), { code: 'PRF_UNAVAILABLE' })
  return nav.credentials
}

export async function createPasskey(options: Record<string, unknown>) {
  const publicKey = {
    ...options,
    challenge: credentialIdBytes(String(options.challenge)),
    user: {
      ...(options.user as object),
      id: credentialIdBytes(String((options.user as { id: string }).id)),
    },
    excludeCredentials: credentialsToBytes(options.excludeCredentials),
    authenticatorSelection: { ...(options.authenticatorSelection as object), userVerification: 'required' },
    extensions: { prf: { eval: { first: PRF_SALT_BYTES } } },
  }
  let cred: Cred | null
  try {
    cred = await credentials().create({ publicKey })
  } catch (reason) {
    throw passkeyFailure(reason)
  }
  if (!cred) throw Object.assign(new Error('Passkey setup was cancelled'), { code: 'PASSKEY_CANCELLED' })
  return { response: cred.toJSON(), prf: readPrfOutput(cred.getClientExtensionResults().prf?.results) }
}

export async function getPasskey(options: Record<string, unknown>, rpId: string) {
  const allow = Array.isArray(options.allowCredentials) ? options.allowCredentials as { id: string }[] : []
  const publicKey = {
    ...prfGetOptions(String(options.challenge), rpId, allow.map((row) => row.id), PRF_SALT_BYTES),
    challenge: credentialIdBytes(String(options.challenge)),
    allowCredentials: credentialsToBytes(allow),
  }
  let cred: Cred | null
  try {
    cred = await credentials().get({ publicKey })
  } catch (reason) {
    throw passkeyFailure(reason)
  }
  if (!cred) throw Object.assign(new Error('Passkey unlock was cancelled'), { code: 'PASSKEY_CANCELLED' })
  return { response: cred.toJSON(), prf: readPrfOutput(cred.getClientExtensionResults().prf?.results) }
}

export { passkeyFailure } from './passkey-errors'
