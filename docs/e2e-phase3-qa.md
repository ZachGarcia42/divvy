# QA: Phase 3 — membership, rotation, invites

## What this PR covers

Design phase 3. Adding someone to an encrypted group leaves them waiting until a member seals the group keys to them. Removing a member requires the remover's client to create the next epoch and seal it only to remaining members. Re-added members receive every epoch, including keys from while they were out, so their balances match everyone else's. Account deletion marks affected encrypted groups `rotation_pending` until a remaining member rotates.

## Branch and flag

| Item | Value |
| --- | --- |
| Design phase | 3 |
| Branch | `cursor/e2e-phase3-membership-eccc` |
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

Remove a named person from a plaintext group. No rotation body is required. Invite emails still include the group name.

## Flag on

1. Create an encrypted group and invite a second signed-in user.
2. Confirm the invite email and public preview say `a Divvy group`, not the real name.
3. After they join, they see no envelope until a member posts `/api/groups/:id/e2e/envelopes`. Any online member's app does this automatically for pending members who have published keys. The group payload lists those user ids in `pendingWraps`.
3b. After rotation, reopening the group decrypts the name and older expenses with the key for the epoch that wrote them.
4. Remove them without a rotation payload: 409 `ROTATION_REQUIRED`.
5. Remove them with epoch = current + 1 and envelopes only for remaining members. If the payload seals the new key to the removed member, the server returns 400 `BAD_WRAP`, the membership stays active, and the epoch stays at 1.
5b. After an encrypted settlement, removal with a valid rotation succeeds. The server does not recompute balances from placeholder settlement amounts.
6. A write with the old epoch returns 409 `STALE_EPOCH`.
7. Re-add them and seal every epoch to them, including epoch 1 and the epoch created while they were out. Their envelope list must include each epoch.
8. Delete a member's account. The group becomes `rotation_pending`. A write returns 409 `ROTATION_REQUIRED`. The remaining member opens the group and posts `/api/groups/:id/e2e/rotate` for the next epoch. The flag clears.

Repeat the join and unlock path on iOS, Android and web.

## Leak checks

Invite mail, preview JSON, activity and notifications must not contain the encrypted group name.

## Performance targets

p95 over 5 runs on scratch: rotation for 50 members 5 s.

## Rollback

Turn the flag off. Plaintext membership stays unchanged. Do not delete envelopes or old epochs.

## Still open

- Migration of existing groups
- Recurring expenses and device-side export
- Account-deletion rotation by a remaining member's client
