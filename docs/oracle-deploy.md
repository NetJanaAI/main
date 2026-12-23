# Deploying NetJana on one Oracle Always Free VM

`docker-compose.oracle.yml` runs Caddy (HTTPS), the app, the scrape worker, go-pusher, LiteLLM and Redis on one VM.
The database stays on Supabase. It holds no secrets; secrets live in a `.env` file on the VM.

## One-time setup

1. **Create the VM.** Oracle Cloud > Compute > Create instance: shape `VM.Standard.A1.Flex`
   (up to 4 OCPU / 24 GB is free), Ubuntu 22.04 (aarch64), a public IP. If it says "out of host capacity", retry later or in another availability domain.
   Reserve the public IP so it does not change.
2. **Open ports 80 and 443 in both layers.** The VCN Security List (or NSG) needs ingress for 80 and 443,
   and the VM's own iptables must allow them too. Either one alone leaves the site unreachable.
3. **Install Docker.** `curl -fsSL https://get.docker.com | sh`, then add your user to the `docker` group.
4. **Point a domain at the VM.** Add an `A` record for `NETJANA_DOMAIN` to the VM's public IP. Caddy fetches the certificate itself.
5. **Create the `netjana_system` role** in Postgres first (`docs/rls-rollout.md`, "The system role").
6. **Clone the repo and create `.env`** next to the compose file (never commit it):

| Variable | Notes |
|---|---|
| `NETJANA_DOMAIN` | e.g. `app.example.com` |
| `DATABASE_URL` | Supabase **session** pooler (port 5432), user `postgres.<project-ref>` |
| `SYSTEM_DATABASE_URL` | same host, user `netjana_system.<project-ref>` |
| `METRICS_BEARER_TOKEN`, `HMAC_SECRET`, `API_KEY_SECRET`, `NETJANA_PULL_API_KEY`, `LITELLM_MASTER_KEY`, `CREDENTIAL_ENCRYPTION_KEY` | new random values |
| `VITE_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Clerk dashboard |
| `CLERK_WEBHOOK_SECRET` | Clerk dashboard > Webhooks: endpoint `https://<NETJANA_DOMAIN>/api/webhooks/clerk`, events `user.created`, `organization.created`, `user.deleted` |
| `PG_SSL_CA_CERT` | Supabase > Database settings > SSL certificate. Paste the whole PEM inside double quotes. Do not turn verification off |
| `ALLOWED_INGEST_IPS` | required; `127.0.0.1` if nothing posts to `/api/ingest` |
| `GOOGLE_API_KEY` | Google AI Studio |
| `NETJANA_HMAC_SECRET`, `CONVOSPAN_WEBHOOK_URL`, `CONVOSPAN_API_KEY` | must match the ConvoSpan side |
| `ALLOWED_ORIGINS` | `https://<NETJANA_DOMAIN>` |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | optional; search terms from Google in setup, see `docs/CONNECTIONS.md` |
| `SENTRY_DSN`, `SLACK_WEBHOOK_URL`, `PAGERDUTY_ROUTING_KEY` | optional |

## Run and update

```sh
docker compose -f docker-compose.oracle.yml --env-file .env up -d --build
docker compose -f docker-compose.oracle.yml ps
docker compose -f docker-compose.oracle.yml logs --tail 100 app
```

To update: `git pull`, then run the `up -d --build` line again.

## Checks

- `https://<NETJANA_DOMAIN>/health` returns 200.
- `/metrics` returns 401 without the token and 200 with it.
- App logs show no `netjana_system` login error.

## Not verified yet

- An actual build on aarch64. All six base images (Playwright, LiteLLM, Caddy, Redis, Go, Alpine) publish arm64 manifests (checked 2026-12-07), but nothing has been built on an ARM host yet.
- Memory use of the scraper under real load.
- Whether `pwuser` can write to the named volume on first start.
