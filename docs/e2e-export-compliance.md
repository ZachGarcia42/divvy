# Export compliance and France notes (not filed)

This note prepares the paperwork. It does not change app config, store metadata, or `usesNonExemptEncryption`. Nothing here has been filed.

## What ships

Divvy adds client-side encryption with standard primitives: X25519, Ed25519, XChaCha20-Poly1305, HKDF-SHA256, and Argon2id. Passkeys use the platform WebAuthn PRF. The server stores wrapped blobs and ciphertext only for newly encrypted groups.

## Apple

Build 9 and the current `apps/mobile/app.json` still declare `ITSAppUsesNonExemptEncryption` / `usesNonExemptEncryption` as false. Bundled standard cryptography that is not provided only by Apple's OS is likely to need an updated export answer before a store build that includes this code.

Do not change that declaration in this work. Before the first store build with encryption enabled:

1. Re-read Apple's export compliance questionnaire for the build that actually includes `@divvy/crypto`.
2. If the app is distributed in France, prepare the French encryption declaration. Do not upload it until the owner says to file.
3. Keep the iOS minimum at 15.1.

## United States

A cautious path is mass-market self-classification as 5D992.c, with the annual self-classification report if that classification is used. This is a note for the owner, not a filing.

## France

France stays in scope. ANSSI controls supply of cryptology unless an exemption applies. The exemption list was not re-verified in this change. Prepare the declaration packet, including:

- product name Divvy
- that encryption is end-to-end for group content
- algorithms listed above
- that the server cannot read newly encrypted group content
- distribution in France if the owner confirms the app is offered there

Do not file.

## Google Play

Play Data safety can treat end-to-end data the developer cannot read as not collected. Update the form only when a store build ships with the flag on. Passkeys used to unlock encryption should be mentioned in the privacy policy at that time. The live privacy page is unchanged in this PR.

## Web risk

Encrypted groups work on the web app served by the same server. The owner accepted that the server could ship tampered JavaScript. A separately hosted static web client is optional later hardening and is not built here.

## Flag

`E2E_ENCRYPTION` stays off by default and off in production. Store builds and declarations wait for the owner's go.
