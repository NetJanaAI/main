# Row-level security rollout

## What the policy does
`initDb` (see `src/lib/db/rlsPolicies.ts`) gives each tenant table one policy, `tenant_isolation`:
rows are visible and writable only when the table's tenant column equals
`app.current_organization_id`. No session setting widens this. Cross-tenant work uses a separate login,
`netjana_system`, which has its own `system_access` policy.
A connection with no tenant context sees nothing. The same SQL is exercised by
`src/lib/__tests__/rls.jest.test.ts` against a real Postgres (PGlite).

## Testing with the real logins
`src/lib/__tests__/appLogin.db.jest.test.ts` runs the app against a real Postgres with the owner,
app and system logins, using the grant statements below. It is skipped unless `RLS_TEST_ADMIN_URL`
points at the superuser of a throwaway server; it drops and recreates the `netjana_rls_test` database
and the three roles, so never point it at a server that holds real data.

## The system role (required before deploying)
Used by `queryAsSystem`, `withSystemTransaction`, the tenant data purge and `go-pusher`, through
`SYSTEM_DATABASE_URL`. Create it as the database owner, then restart the app so `initDb` installs its policy:
```sql
CREATE ROLE netjana_system LOGIN PASSWORD '<from your secret store>' NOSUPERUSER NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO netjana_system;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO netjana_system;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO netjana_system;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO netjana_system;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO netjana_system;
```
Never grant `netjana_system` to the application's tenant role or any other role: a member can switch to it.
On a new database, run `initDb` once before the `GRANT ... ON ALL` lines, or run them again afterwards.
Point `SYSTEM_DATABASE_URL` straight at Postgres; the bundled PgBouncer is configured for one login only.
Production refuses to start without it, and `initDb` fails outside development and test if the role is missing.
In development and test, system work falls back to `DATABASE_URL`.

## Two ways RLS silently does nothing
1. **The app connects as the table owner, a superuser, or a role with `BYPASSRLS`.**
   Owners skip policies unless the table is `FORCE`d; superusers and `BYPASSRLS` roles skip them always.
   Check the role in production:
   ```sql
   SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;
   SELECT relname, relforcerowsecurity FROM pg_class WHERE relname IN ('lead_cards','scrape_results');
   ```
   Supabase's default `postgres` role has `BYPASSRLS`; if `DATABASE_URL` uses it, RLS has never applied.
   Run the app as a dedicated role:
   ```sql
   CREATE ROLE netjana_app LOGIN PASSWORD '<from your secret store>' NOSUPERUSER NOBYPASSRLS;
   GRANT USAGE ON SCHEMA public TO netjana_app;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO netjana_app;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO netjana_app;
   GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO netjana_app;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO netjana_app;
   ```
   Then run `initDb` once as the owner: it adds the `netjana_app` policy on the shared tables only when the role exists.
   Keep the owner role for migrations only (`initDb` needs DDL rights): set `MIGRATION_DATABASE_URL`
   to the owner's connection string and `DATABASE_URL` to `netjana_app`.
2. **The tenant setting did not reach the statement.** `queryWithOrg` and `queryAsSystem` previously issued
   `set_config(..., true)` outside a transaction, so the setting vanished before the real query. They now wrap
   `BEGIN` / `set_config` / query / `COMMIT` on one client (`queryWithOrg` only now) (also required behind pgbouncer transaction pooling).

## Turning on FORCE
`RLS_FORCE=true` makes `initDb` run `FORCE ROW LEVEL SECURITY` (default is `NO FORCE`, so deploying this change
alone does not change what existing code can read). Before enabling it, every query on a tenant table must go
through `queryWithOrg`, `withOrgTransaction` or `queryAsSystem`. Direct `query`/`db.query` calls on tenant tables
(found by grep at the time of writing) are:

| File | Calls |
|---|---|
| src/core/rag/VanishProtocol.ts | 19 |
| src/routes/admin.ts | 5 |
| src/lib/DeadLetterQueue.ts | 4 |
| src/routes/dlq.ts | 3 |
| src/dispatcher.ts | 3 |
| src/routes/leads.ts, enterprise.ts, src/lib/scheduler.ts | 2 each |
| influenceMapWorker, ShareService, campaigns, analytics, ingestAuth, mcp/index, SovereignFirewall, tender-watch/matcher, TenantRAGStore, outreach, entity-resolver | 1 each |

Re-run the grep, convert these (tenant-scoped routes to `queryWithOrg`, cross-tenant workers to `queryAsSystem`),
then enable `RLS_FORCE` in staging first.

## Not covered
`org_registry`, `entity_merge_log` and `canonical_entity_cache` are shared reference data with no tenant column. `org_registry` and `entity_merge_log` carry an `app_shared_access` policy for `netjana_app` only.
