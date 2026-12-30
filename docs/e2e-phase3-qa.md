# QA: Phase 3 — membership, rotation, invites

## What this PR covers

Design phase 3. Adding someone to an encrypted group leaves them waiting until a member seals the current group key to them. Removing a member requires the remover's client to create the next epoch and seal it only to remaining members. Re-added members receive only the current epoch.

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
3. After they join, they see no envelope until a member posts `/api/groups/:id/e2e/envelopes` for the current epoch.
4. Remove them without a rotation payload: 409 `ROTATION_REQUIRED`.
5. Remove them with epoch = current + 1 and envelopes only for remaining members.
6. A write with the old epoch returns 409 `STALE_EPOCH`.
7. Re-add them and share only the new epoch. They must not receive an epoch-1 envelope.

Repeat the join and unlock path on iOS, Android and web.

## Leak checks

Invite mail, preview JSON, activity and notifications must not contain the encrypted group name.

## Rollback

Turn the flag off. Plaintext membership stays unchanged. Do not delete envelopes or old epochs.

## Still open

- Migration of existing groups
- Recurring expenses and device-side export
- Account-deletion rotation by a remaining member's client
