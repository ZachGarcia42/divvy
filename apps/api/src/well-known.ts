/** Public domain-association files for passkeys. Served on explicit routes because dotfile paths are refused. */

export const APPLE_TEAM_ID = '5E845TX3E6'
export const APPLE_BUNDLE_ID = 'app.divvy.ledger'
export const ANDROID_PACKAGE = 'app.divvy.ledger'

export function appleAppSiteAssociation() {
  return {
    webcredentials: {
      apps: [`${APPLE_TEAM_ID}.${APPLE_BUNDLE_ID}`],
    },
  }
}

/** SHA-256 cert fingerprints come from ANDROID_SHA256_CERTS (comma-separated). None are stored in the repo. */
export function androidAssetLinks(env: Record<string, string | undefined> = process.env) {
  const fingerprints = (env.ANDROID_SHA256_CERTS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  return [
    {
      relation: ['delegate_permission/common.get_login_creds'],
      target: {
        namespace: 'android_app',
        package_name: ANDROID_PACKAGE,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ]
}
