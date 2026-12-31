# QA: Phase 1 — crypto core, key storage, passkey PRF, recovery

## What this PR covers

Design phase 1 (plus the phase 0 spike pieces that passkeys need): shared crypto, wrapped identity keys, passkey PRF unlock, required recovery code, QR device-link fallback storage, key directory, well-known association files, feature flag, recovery rate limit, and the minimum client version advertised to apps.

This PR does **not** encrypt groups yet. New groups stay plaintext.

## Branch and flag

| Item | Value |
| --- | --- |
| Design phase | 1 |
| Branch | `cursor/e2e-phase1-crypto-keys-eccc` |
| Base | `vc15` plus `ios.supportsTablet: false` |
| Feature flag | `E2E_ENCRYPTION` |
| Where set | Server environment variable. Values `1`, `true`, or `on` turn it on. |
| Default | Off |
| Production | Always off when `NODE_ENV=production`, even if the env var is set |
| Scope | Global server flag. It is not per user or per group. |
| Client version header | `x-divvy-client: 1.1.0` |
| Minimum client | `1.1.0` (`/api/config.e2eMinClient`) |

`NODE_ENV` unset still allows the tester sign-in path.

## How to enable locally

```bash
# flag off (default)
npm run dev

# flag on
E2E_ENCRYPTION=1 npm run dev
```

Leave `NODE_ENV` unset. Do not set production env or live secrets.

Scratch domain (do not point a scratch build at the live host):

| Variable | Where | What it does |
| --- | --- | --- |
| `E2E_RP_ID` | API env | Passkey RP ID. Defaults to the `WEB_ORIGIN` hostname. |
| `E2E_ORIGINS` | API env | Extra WebAuthn origins, comma-separated, added to `WEB_ORIGIN`. |
| `E2E_AASA_APPS` | API env | Apple app ids for AASA, comma-separated `TEAM.bundle`. |
| `E2E_ANDROID_PACKAGE` | API env | Android package in assetlinks. Defaults to `app.divvy.ledger`. |
| `ANDROID_SHA256_CERTS` | API env | Comma-separated SHA-256 cert fingerprints. Include the debug or PR-build signing cert as well as upload and Play signing certs. |
| `EXPO_PUBLIC_API_URL` | app build env | Scratch API URL. |
| `EXPO_PUBLIC_E2E_RP_ID` | app build env | Sets iOS `associatedDomains` to `webcredentials:<rp id>`. |
| `E2E_RECOVERY_RATE_LIMIT` | API env | Scratch only. Raises the recovery fetch limit above 5 per 15 minutes. Ignored when `NODE_ENV=production`. |

EAS profile `e2e-scratch` builds a debuggable Android APK and an iOS build. Its checked-in env points at `https://e2e-scratch.invalid`, never `https://divvy.mooo.com`. Override those two public variables when building. Do not run the build from this change.

Optional: `ANDROID_SHA256_CERTS` is a comma-separated list. None are stored in the repo. Until this is set, assetlinks is served with an empty fingerprint list.

## Crypto parameters

- PRF salt: `divvy e2e identity wrap v1`
- Every PRF create/get uses `userVerification: 'required'`
- PRF output → HKDF-SHA256 (`divvy e2e wrap key v1`) → wrapping key
- Recovery code: 24 Crockford base32 characters = 120 bits
- Recovery Argon2id: opslimit `t=2`, memlimit `m=19456` KiB, parallelism `p=1`, 32-byte output, then HKDF
- Optional passphrase Argon2id: opslimit `t=3`, memlimit `m=65536` KiB (64 MiB), parallelism `p=1`. The recovery code stays required.

## Flag off

1. Sign in with the sample apartment or a tester email.
2. Create a group, add an expense, attach a receipt.
3. Confirm `/api/config` has `e2e: false`.
4. Confirm `/api/e2e/status` is 404.
5. Confirm there is no encryption setup or unlock screen.
6. Confirm iOS is still iPhone-only (`supportsTablet: false`).

## Flag on

### iOS 18.4+
1. Sign in. After the name prompt, set up encryption.
2. Approve the passkey with Face ID. Confirm `userVerification` is required.
3. Save the recovery code. Setup must refuse to finish until the code is typed back. A registration that omits the recovery wrap returns `RECOVERY_REQUIRED` and leaves no passkey, identity key, or wrap row. Typing `O` for `0` or `I`/`L` for `1` still unlocks.
4. In Chrome, passkey setup must store a passkey. Cancelling the prompt shows that setup was cancelled and does not continue. A wrong recovery code says `That recovery code isn’t right`.
5. Account shows passkeys, can add or remove one, and warns when only one unlock method is left. `DELETE /api/e2e/passkey/:id` removes that passkey.
4. Kill and reopen the app. Unlock with the passkey.
5. Sign out, sign in, unlock again.

### iOS 15.1–18.3
1. Passkey PRF is unavailable. Setup still requires saving a recovery code.
2. Unlock with the recovery code.
3. On a second device that already has the key, start QR/device linking and confirm the server stores only a sealed blob.

### Android
1. Repeat setup, recovery confirmation, and unlock.
2. If PRF is missing, use the recovery code.

### Web (`/app`)
1. Repeat setup and unlock in the browser. The accepted risk is that this JS is served by the API host.
2. Confirm the recovery code is required.

## Leak checks

- Database `e2e_key_wraps.wrapped_blob` is not the raw private key or the recovery code.
- Recovery GET is limited to 5 tries per user per 15 minutes, then 429.
- Another signed-in user cannot fetch someone else's recovery blob.
- Account deletion removes passkeys, wraps, identity public keys, and device-link rows.
- API logs must not contain recovery codes or private keys.

## Association files

- `GET /.well-known/apple-app-site-association` returns `webcredentials.apps = ["5E845TX3E6.app.divvy.ledger"]`
- `GET /.well-known/assetlinks.json` returns package `app.divvy.ledger`
- Other `/.well-known/*` paths stay 404

## Performance targets

p95 over 5 runs on a scratch server: passkey unlock after the prompt 2 s; recovery unlock 3 s on a Pixel and 5 s on the oldest supported phone; cold start with a cached key 3.0 s. These are targets, not measured in this PR.

## Rollback

Turn `E2E_ENCRYPTION` off (or leave it unset) and restart the API. Existing plaintext groups are unchanged. Key tables stay in place and unused. No plaintext is deleted.

## Still open after this PR

- Encrypted groups, photos, comments, activity
- Membership rotation and stale-epoch rejection
- Client-side migration of existing groups
- Recurring expenses, CSV/search/charts, notification copy
- Real-device PRF confirmation
- Store export-compliance filing (documented later, not filed)
- Android cert fingerprints on the live host
