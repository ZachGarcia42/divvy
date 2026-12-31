/** Public domain-association files for passkeys. Served on explicit routes because dotfile paths are refused. */

const DEFAULT_APPLE_APPS = ['5E845TX3E6.app.divvy.ledger']
const DEFAULT_ANDROID_PACKAGE = 'app.divvy.ledger'

function csv(value: string | undefined) {
  return (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
}

/** Apple app ids (`TEAM.bundle`) from E2E_AASA_APPS, comma-separated. */
export function appleAppSiteAssociation(env: Record<string, string | undefined> = process.env) {
  const apps = csv(env.E2E_AASA_APPS)
  return {
    webcredentials: {
      apps: apps.length ? apps : DEFAULT_APPLE_APPS,
    },
  }
}

/**
 * SHA-256 cert fingerprints from ANDROID_SHA256_CERTS (comma-separated).
 * Include the debug or PR-build signing cert as well as the upload and Play signing certs.
 * None are stored in the repo.
 */
export function androidAssetLinks(env: Record<string, string | undefined> = process.env) {
  const fingerprints = csv(env.ANDROID_SHA256_CERTS)
  const packageName = env.E2E_ANDROID_PACKAGE?.trim() || DEFAULT_ANDROID_PACKAGE
  return [
    {
      relation: ['delegate_permission/common.get_login_creds'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ]
}

/** Passkey RP ID: E2E_RP_ID, else the WEB_ORIGIN hostname. */
export function passkeyRpId(env: Record<string, string | undefined>, webOrigin: string, override?: string) {
  if (override?.trim()) return override.trim()
  if (env.E2E_RP_ID?.trim()) return env.E2E_RP_ID.trim()
  return new URL(webOrigin).hostname
}

/** WebAuthn origins: WEB_ORIGIN plus E2E_ORIGINS, plus local dev origins. */
export function passkeyOrigins(env: Record<string, string | undefined>, webOrigin: string) {
  const extra = csv(env.E2E_ORIGINS)
  return [...new Set([webOrigin, ...extra, 'http://localhost:8787', 'http://localhost:5173', 'http://localhost:8081'])]
}
