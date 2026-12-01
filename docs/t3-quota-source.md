# T3 Code quota source

## Overview

TokenTracker can expose the **Kimi coding-plan quota** it already reads over an
opt-in HTTP endpoint, in the schema [T3 Code](https://t3.chat) expects from a
custom quota source. The surface is read-only, disabled by default, and gated by
a bearer token, so an unconfigured or misconfigured server never leaks an
account's quota.

The endpoint reports the same three windows the limits page renders for Kimi
(weekly / 5-hour / total) and refuses to serve anything stale:

- The provider must be configured and carry no error.
- A reading older than three minutes, or a window whose reset time has already
  passed, is treated as no data — the endpoint returns `503` rather than replay
  a last-good value as if it were current. T3 Code's v1 schema has no stale
  flag, so misreporting is worse than an explicit error.

## Endpoint

```
GET /functions/tokentracker-t3-quota
Authorization: Bearer <TOKENTRACKER_T3_QUOTA_TOKEN>
```

| Condition | Response |
|---|---|
| `TOKENTRACKER_T3_QUOTA_TOKEN` not set | `404 Quota source is disabled` |
| Method is not `GET` | `405 Method Not Allowed` |
| Missing or wrong bearer token | `401 Unauthorized` |
| No fresh Kimi quota available | `503 Fresh Kimi quota unavailable` |
| Fresh quota | `200` with the payload below |

Successful payload:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "kimi",
      "label": "Kimi Coding (Token Tracker)",
      "providerInstanceId": "my-machine",
      "windows": [
        { "id": "weekly", "kind": "weekly", "label": "Weekly", "usedPercent": 42, "resetsAt": "2026-12-04T09:00:00.000Z" },
        { "id": "5h", "kind": "session", "label": "5-hour", "usedPercent": 10, "resetsAt": "2026-12-01T14:00:00.000Z" }
      ]
    }
  ]
}
```

`providerInstanceId` is omitted when `TOKENTRACKER_T3_QUOTA_INSTANCE` is unset;
`resetsAt` is omitted for a window the API reports without a reset time.

## Enable

Set a bearer token of at least 32 characters with no whitespace. Shorter or
whitespace-bearing values are ignored, so a placeholder never becomes a weak
secret. Restart the server after changing the environment.

```bash
export TOKENTRACKER_T3_QUOTA_TOKEN="$(openssl rand -hex 32)"
# Optional: a stable id so T3 Code can tell two machines apart
export TOKENTRACKER_T3_QUOTA_INSTANCE="my-machine"
npx tokentracker-cli serve --port 7680 --no-open --no-sync
```

On Windows (PowerShell):

```powershell
$env:TOKENTRACKER_T3_QUOTA_TOKEN = -join ((1..32) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) })
$env:TOKENTRACKER_T3_QUOTA_INSTANCE = "my-machine"
npx tokentracker-cli serve --port 7680 --no-open --no-sync
```

## Add to T3 Code

1. Open T3 Code → Settings → Integrations → **Add HTTP source**.
2. URL: `http://127.0.0.1:7680/functions/tokentracker-t3-quota`.
3. Header: `Authorization: Bearer <TOKENTRACKER_T3_QUOTA_TOKEN>`.
4. Save and refresh the quota panel.

## Security notes

- The token is compared by SHA-256 digest with a constant-time comparison; the
  raw value is never stored, logged, or echoed back.
- Only Kimi is fetched for this endpoint — every other provider probe is
  suppressed, so an external request never touches unrelated credentials.
- Keep the token in the local environment only. Never commit it, paste it into
  the dashboard, or expose the local server beyond the loopback interface.
