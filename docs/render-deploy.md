# Deploying NetJana on Render

`render.yaml` describes four resources: `netjana-app` (API, UI and scrape worker in one process),
`netjana-go-pusher`, `netjana-litellm` (private) and `netjana-redis`. It holds no secrets.

## Order

1. Create the `netjana_system` role in Postgres first (see `docs/rls-rollout.md`, "The system role").
2. In the Render dashboard, create a workspace for NetJana, then **New > Blueprint** and pick this repository.
3. Fill every `sync: false` value when prompted. Database URLs use the Supabase **session** pooler
   (port 5432): user `postgres.<project-ref>` for `DATABASE_URL`, `netjana_system.<project-ref>` for
   `SYSTEM_DATABASE_URL`. `VITE_CLERK_PUBLISHABLE_KEY` is read at build time, so changing it needs a rebuild.
4. After the first deploy, check `/health`, then `/metrics` (401 without `METRICS_BEARER_TOKEN`, 200 with it).

## Known limits

- The scrape worker runs inside `netjana-app` because screenshots sit on that service's disk
  (`data/screenshots`). A Render disk attaches to one service. Split the worker out after screenshots
  move to object storage.
- A service with a disk deploys without zero downtime.
- Render does not apply compose's `read_only` root filesystem. The image runs as `pwuser`; if writes to
  `/app/data` fail on first deploy, check the disk mount's ownership.
- Instance sizes in `render.yaml` are estimates, not measurements.
