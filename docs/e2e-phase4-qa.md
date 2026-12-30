# QA: Phase 4 — migration of existing groups

## What this PR covers

Design phase 4. A member who has set up encryption can open a plaintext group and migrate it from the app or the website. The server keeps the plaintext copy. Dual-read returns both the retained plaintext and the ciphertext records. Groups nobody reopens stay plaintext. Nothing is deleted.

## Branch and flag

| Item | Value |
| --- | --- |
| Design phase | 4 |
| Branch | `cursor/e2e-phase4-migration-eccc` |
| Feature flag | `E2E_ENCRYPTION` |
| Where set | Server environment variable |
| Default | Off |
| Production | Always off when `NODE_ENV=production` |
| Scope | Global. Migration is per group, started by a member. |

## How to enable locally

```bash
E2E_ENCRYPTION=1 npm run dev
```

Do not run this against live data.

## Flag off

Open an existing group. It stays plaintext. `POST .../e2e/migrate/start` returns 404.

## Flag on

1. Create a plaintext group and add an expense while the flag is off, then turn the flag on. Or create the group with an old client.
2. Unlock encryption and open the group.
3. Start migration, upload ciphertext, and commit.
4. Confirm the database still has the original group name and expense description.
5. Confirm the API returns `dualRead: true` plus ciphertext records.
6. Leave a second group unopened. It stays plaintext.
7. Start migration as one member, then try as another: the second start returns 409 `MIGRATING` while the lock is held.

Repeat on iOS, Android and web.

## Leak checks

New writes after migration must use the current epoch. The retained plaintext is intentional and must not be deleted by this PR.

## Performance targets

p95 over 5 runs on scratch: migrating the largest group 60 s; open of that group after migration follows the phase 2 budget.

## Rollback

Turn the flag off. Plaintext copies are still in the database. Do not drop ciphertext or plaintext.

## Still open

- Recurring expenses and device export
- Optional later deletion of retained plaintext, which needs a separate owner decision
