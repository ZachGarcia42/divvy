# QA: Phase 5 — notifications, recurring expenses, export, compliance notes

## What this PR covers

Design phase 5 slice requested for this stack: generic notifications were already written for new encrypted groups; this PR stops the server from posting recurring expenses for encrypted groups, stores recurrence templates as ciphertext, keeps CSV export off the server for encrypted groups, and adds export-compliance notes without filing them.

## Branch and flag

| Item | Value |
| --- | --- |
| Design phase | 5 |
| Branch | `cursor/e2e-phase5-notify-export-eccc` |
| Feature flag | `E2E_ENCRYPTION` |
| Where set | Server environment variable |
| Default | Off |
| Production | Always off when `NODE_ENV=production` |
| Scope | Global. Not per user or per group. |

## How to enable locally

```bash
E2E_ENCRYPTION=1 npm run dev
```

## Flag off

Create a repeating expense on the Vite web app or API. The server tick still posts it. CSV export still returns plaintext rows.

## Flag on

1. Create an encrypted group.
2. Create a recurrence with ciphertext. The stored description is empty and the amount is 0.
3. Run or wait for the recurrence tick. No plaintext expense appears.
4. `GET /api/groups/:id/export.csv` returns an error telling the member to export from the app.
5. Search does not return encrypted expense descriptions.
6. Notifications for the encrypted group stay generic.

Check iOS, Android and web for the update prompt and unlock path from earlier phases.

## Leak checks

Recurrence rows, tick output, CSV errors, notifications and logs must not contain the recurrence description or amount.

## Compliance

Read `docs/e2e-export-compliance.md`. Confirm `usesNonExemptEncryption` is still false and no store build number changed.

## Rollback

Turn the flag off. Plaintext recurrences keep ticking. Do not delete retained plaintext or ciphertext.

## Still open

- Real-device QA
- Client UI for posting a due encrypted recurrence when a member opens the group
- Filing export or France declarations
- Android signing fingerprints on the host
- Separately hosted web client
