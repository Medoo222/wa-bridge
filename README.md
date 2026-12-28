# wa-bridge

Baileys 7.3.1 WhatsApp bridge for a single number. Deployed on Render free tier.

## Service

- URL: https://wa-bridge-eqz4.onrender.com
- Endpoints:
  - `GET /health` (public, minimal)
  - `GET /status` (needs `Authorization: Bearer $ADMIN_TOKEN`)
  - `POST /pair` (needs bearer) -> returns `{code}` for "Link with phone number"
  - `POST /restart` (needs bearer)

## Env vars (set in Render)

- `PHONE` — international digits only
- `ADMIN_TOKEN` — bearer token for admin endpoints
- `GITHUB_TOKEN` — token with contents read/write on the auth repo
- `GITHUB_REPO` — private repo holding the session state (e.g. `owner/wa-bridge-auth`), file `auth.json`

## Behaviour

- Never sends unsolicited messages.
- Replies only inside the account's own self-chat ("Message yourself"), as a liveness check.
- Session keys are restored from the private repo at boot and pushed back on every creds update.

## Known limitations

- Render free instances spin down after ~15 min without inbound HTTP; the socket then closes and reconnects on the next request. Messages are queued by WhatsApp, not lost, but replies are delayed while asleep. A 5-minute external ping (UptimeRobot / Cloudflare cron) is the fix.
