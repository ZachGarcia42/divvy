import { E2E_CLIENT_VERSION, E2E_MIN_CLIENT } from '@divvy/crypto'

export type E2eConfig = { e2e: boolean; e2eMinClient: string; e2eRpId: string | null }

export function parseE2eConfig(body: unknown): E2eConfig {
  const value = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  return {
    e2e: value.e2e === true,
    e2eMinClient: typeof value.e2eMinClient === 'string' ? value.e2eMinClient : E2E_MIN_CLIENT,
    e2eRpId: typeof value.e2eRpId === 'string' ? value.e2eRpId : null,
  }
}

export function clientNeedsUpdate(clientVersion: string, minimum: string) {
  const parse = (value: string) => value.split('.').map((part) => Number(part) || 0)
  const a = parse(clientVersion)
  const b = parse(minimum)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff < 0
  }
  return false
}

export function encryptedGroupNeedsUpdate(group: { encryptionState?: string | null }, clientVersion = E2E_CLIENT_VERSION, minimum = E2E_MIN_CLIENT) {
  return group.encryptionState === 'encrypted' && clientNeedsUpdate(clientVersion, minimum)
}

export const UPDATE_PROMPT = 'This group is encrypted. Update Divvy to open it.'

export { E2E_CLIENT_VERSION }
