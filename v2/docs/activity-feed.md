# Command Center activity feed (v2)

v2 serves the same version-1 activity contract as v1's `GET /api/activity`
(see `docs/activity-feed.md` at the repo root), directly from Convex. The full contract is
[`CONTRACT.md` §6.8](../CONTRACT.md).

## Point the directory at v2

Change two settings in Command Center and nothing else:

| Setting | v1 | v2 |
|---|---|---|
| Base URL | the v1 dashboard origin | the v2 Convex site URL, e.g. `https://<deployment>.convex.site` |
| Path (`ACTIVITY_FW_GATEWAY_PATH`) | `/api/activity` | `/activity/v1` |

The token (`ACTIVITY_FW_GATEWAY_TOKEN` in the directory) can stay the same value. The response
shape, limits and `Cache-Control: no-store` do not change. One difference: each item's `url` is now
an absolute link to the v2 People page (`<SITE_URL>/people`) instead of v1's relative `/workers`.

## Configure the v2 deployment

Set three environment variables on the Convex deployment the dashboard uses:

```sh
npx convex env set ACTIVITY_FEED_TOKEN '<secret-manager-value, at least 32 random characters>'
npx convex env set ACTIVITY_FEED_MEMBER_EMAIL 'feed-admin@example.com'
npx convex env set SITE_URL 'https://<v2 dashboard origin>'    # also used in alert emails
npx convex env list                                              # all three names must be listed
```

`ACTIVITY_FEED_MEMBER_EMAIL` binds the token to an existing v2 account (Settings > Accounts). That
account must be an active **admin** that does not need to change its password. Both variables and
the account are checked again on every request, so any of these turns the feed off at once:
removing or rotating the token, disabling or demoting the account, or resetting its password (the
feed resumes after that account sets a new one).

Responses:

| Status | Meaning |
|---|---|
| 200 | the feed |
| 401 `UNAUTHORIZED` | no `Authorization: Bearer` header, or the wrong token |
| 403 `FORBIDDEN` | the bound account is disabled or not an admin |
| 403 `PASSWORD_CHANGE_REQUIRED` | the bound account must change its password |
| 503 `NOT_CONFIGURED` | a variable is missing, the token is shorter than 32 characters, or no account has that email |

Never put the token in a `VITE_*` variable, a kiosk credential, or the repo.

## What it lists

Only two actions on workers, from the audit log of the last 30 days:

- editing a worker (name, employee ID or department) → `updated worker record`
- deactivating a worker → `deactivated worker`

Everything else is left out on purpose: adding or reactivating workers, face enrollment, biometric
purges, corrections, closeouts, kiosks and accounts. Items carry only the worker's name and the
name (or email) of who did it. Face templates, consent, attendance, punches, credentials, employee
IDs, departments, and audit reasons or details are never included.

## Example (synthetic)

```json
{
  "version": 1,
  "asOf": "2026-12-09T18:00:00.000Z",
  "hasMore": false,
  "items": [{
    "id": "j57synthetic",
    "occurredAt": "2026-12-09T17:00:00.000Z",
    "actor": "Sample Operator",
    "action": "deactivated worker",
    "subject": "Sample Worker",
    "outcome": "succeeded",
    "url": "https://gate.example.com/people"
  }]
}
```
