# QA: Phase 2 — encrypted new groups

## What this PR covers

Design phase 2. New groups created by a 1.1.0 client are encrypted when the flag is on. Expenses, comments, photos, activity and notifications store ciphertext or generic text. Balances and settle-up suggestions are computed on the device with `@divvy/domain`.

## Branch and flag

| Item | Value |
| --- | --- |
| Design phase | 2 |
| Branch | `cursor/e2e-phase2-encrypted-groups-eccc` |
| Base | Phase 1 branch, ultimately `vc15` plus `supportsTablet: false` |
| Feature flag | `E2E_ENCRYPTION` |
| Where set | Server environment variable |
| Default | Off |
| Production | Always off when `NODE_ENV=production` |
| Scope | Global. Not per user or per group. When on, new groups from client `1.1.0` are encrypted. |

## How to enable locally

```bash
E2E_ENCRYPTION=1 npm run dev
```

Leave `NODE_ENV` unset.

## Flag off

1. Create a group, add an expense, attach a JPEG receipt.
2. Confirm the group name and expense description are readable in the API response.
3. Confirm `/api/config.e2e` is false.

## Flag on

### iOS, Android, web
1. Finish phase 1 setup and unlock.
2. Create a group. The server row name is `Encrypted group`. The app shows the real name after decrypting.
3. Add an expense. Confirm balances and settle-up suggestions appear after the client decrypts.
4. Attach a receipt from the app. The client encrypts it first. A plaintext JPEG upload returns 400 `BAD_CIPHERTEXT`. The stored file must not start with JPEG/PNG/WebP magic bytes.
5. Add a comment in the expense screen. The client chooses the comment id, and reopening the expense shows the decrypted text. The `comments.body` column stays empty.
5b. Add an expense with a split. Reopening the group shows balances that add up, and Settle up records an encrypted payment.
6. Open the group from an old client (`x-divvy-client: 1.0.0` or no header). Expect 426 `UPDATE_REQUIRED` and the message to update Divvy.

## Name-only people

Add a name-only person to an encrypted group. `participants.display_name` for that person is null. The name lives only in the encrypted member record. A planted canary name must not appear in the participants table.

`PATCH /api/groups/:id` with a plaintext `name` or `emoji` returns 400 `BAD_CIPHERTEXT` and leaves `groups.name` as `Encrypted group`. Send `nameCiphertext` instead. A plaintext custom category label is rejected the same way; the label is stored only as an encrypted group record.

With the flag off, `POST /api/groups` that includes `encrypted` returns 404 and inserts no group or membership.

After an encrypted settlement, home, deletion preview, member removal and account deletion succeed. The server does not recompute balances from the zero placeholder amounts.

A non-member who posts an expense, settlement or comment with a stale epoch gets 403 `FORBIDDEN`, not 409 `STALE_EPOCH`.

## Leak checks

Search the database, photo folder, activity, notifications and API error bodies for a unique expense description and amount. They must not appear for an encrypted group.

A write with an epoch older than the group's current epoch returns 409 `STALE_EPOCH`.

## Performance targets

p95 over 5 runs on scratch: open a 1,000-expense 50-member group 2.0 s mobile / 1.5 s web; home with 100 groups 2.0 s; 5 MB photo encrypt+upload or download+decrypt 3 s on Wi-Fi; feed and charts at most 1.5× the current plaintext time; memory growth under 150 MB with no OOM.

Repeat the web cold open with `DIVVY_PERF_URL=https://divvy-scratch.mooo.com npx tsx apps/api/scripts/perf-cold-open.mjs`. The script signs in a fresh tester, seeds the group, opens it 5 times in headless Chrome, and prints the median and p95. For an existing group, also set `DIVVY_PERF_GROUP_ID`, `DIVVY_PERF_TOKEN`, and `DIVVY_PERF_RECOVERY`. It refuses the live host and does not print those values.

## Rollback

Turn the flag off. Existing plaintext groups keep working. Encrypted groups already created stay encrypted in storage; with the flag off, old clients are not asked to open them through the new gate only when the server still sees `encryption_state = encrypted`. Do not delete ciphertext or plaintext.

## Still open

- Membership add/remove and key rotation
- Migration of existing groups
- Recurring expenses, CSV from the device, notification rewrite
- Real-device QA
