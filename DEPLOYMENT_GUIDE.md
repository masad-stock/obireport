# ObiReport deployment: Supabase backend

## Short answer

The Supabase migration is underway, but this repository is not ready for a production deployment yet. Supabase is already used by the in-progress code for Postgres, Auth, and Storage, but the application still has an Express server in `obireport/server.ts`. Supabase does not run that Node/Express server as a project service.

The least disruptive route that avoids Railway is:

```text
Browser ──┐
          ├── Node host (Express API + built Vite app)
Supabase ─┘   Auth + Postgres + Storage
```

Deploy the existing Node application to a Node-capable host (for example, Render or Fly.io) and use Supabase for its backend services. Since Express serves the built Vite files in production, one Node web service can host both the frontend and API. If the requirement is that the entire application run only on Supabase, the Express API and its background processing must first be ported to Supabase Edge Functions and a suitable asynchronous worker design.

## Current readiness

| Area | Current state |
|---|---|
| Vite frontend build | Not verified after the latest migration edits. The project requires Node.js 24 or newer because its PDF extraction dependency (`unpdf`) requires Node 24. |
| TypeScript validation | `npm --prefix obireport run lint` passes. |
| Supabase integration | Supabase Auth, Postgres, and Storage paths are implemented, including profile synchronization and server-only service-role access. They have not been verified end-to-end against a Supabase project. |
| Database schema | `obireport/supabase-schema.sql` now includes the profile trigger, RLS policies, payment reconciliation, credit reservation, and document-job RPCs. It has not been executed or tested against a Supabase project; treat it as unverified. |
| API runtime | The Express API is still required. It must run on a Node host; Supabase by itself will not start `server.ts`. |
| Document processing | Jobs are claimed from Postgres by a worker that starts with the Express server, polls every five seconds, and retries stale/failed jobs. Restart, retry, and multi-instance behavior still need staging verification. |
| Payments | Callback signature, amount/currency, payment lookup, and idempotent reconciliation checks are implemented. Do not enable live payments until tested with SimulinkPay sandbox callbacks. |

## What remains before production

The application is **not production-ready yet**. The code migration is in place, but the critical behavior has not been exercised against a real staging Supabase project or the intended Node host. Complete these items in order; do not connect live users or live payments until the release gates pass.

### Release blockers

1. **Restore and validate from a clean install.** Use Node 24 or newer, run `npm ci` from `obireport`, then run `npm run lint`, `npm run build`, the included test, and the standalone runtime-validation plan. The checked-in standalone plan has not completed. The local machine's default Node 20.17.0 is unsupported; an interrupted install also means the local `node_modules` may need to be removed and restored before trusting further results.
2. **Prove the schema and permissions.** Review `obireport/supabase-schema.sql`; apply it to a disposable Supabase project and verify both a fresh database and the intended upgrade path for an already-initialized database. Check table constraints, indexes, triggers, RPC execution grants, RLS, and private Storage bucket policies using both authenticated and unauthenticated sessions. Confirm a user cannot read or modify another user's records or files. Prepare and test a rollback/restore approach before applying changes to production.
3. **Run Auth and profile flows in staging.** Test signup, email confirmation, login/logout, password reset, and OAuth if enabled. Verify the Auth trigger and API profile synchronization create exactly one profile under retries/races and do not overwrite a user's chosen display name.
4. **Exercise the complete document lifecycle.** Test allowed and rejected file types/sizes; private upload, read, and deletion; and cleanup if extraction or database insertion fails. Verify atomic credit reservation, successful completion, failure/refund, retries, restart recovery, and duplicate/concurrent worker claims. Test long-running jobs against the stale-job timeout so a still-running job cannot be processed twice. Confirm these behaviors on the actual Node host, including during deployment restarts.
5. **Prove payment fulfillment using sandbox only.** Test valid success, failure, and pending events, plus duplicate/retried callbacks, unknown payments, invalid signatures, and amount/currency mismatches. Verify the correct payment is updated and credits are granted exactly once. Keep live payment credentials disabled until these cases pass.
6. **Deploy and smoke-test staging.** Configure secrets in the host, build with the public Vite Supabase variables, deploy to the intended Node service, and verify HTTPS, Auth redirects, `/api/health`, API routes, PDF export, and the SimulinkPay sandbox webhook. Confirm service-role and payment secrets are server-only.
7. **Finish operational readiness.** Verify production database backups and a restore procedure; central logs and actionable alerts for API, worker, payment, and database failures; graceful shutdown/restart behavior; and a way to roll back an application release and database change. Confirm upload limits, abuse/rate controls, and privacy/data-retention expectations match the service's launch needs.

### Definition of done

Production is ready only when the clean-install build/type-check/runtime checks pass on Node 24+, schema and access-control checks pass in staging, all Auth/document/payment cases above pass, and the deployed staging service survives restart and restore/rollback drills. Until then, treat production deployment as blocked.

## Deployment steps

Do these only after the blockers above are fixed and the SQL has been reviewed against the current application code.

### 1. Create and configure the Supabase project

1. Create a Supabase project and save its database password securely.
2. Apply the corrected schema and migrations to a development project first.
3. Confirm that the `users`, `documents`, and `payments` tables, indexes, functions, triggers, and RLS policies are correct.
4. Create a **private** Storage bucket named `documents`. Keep uploads private and verify the owner-folder policies using real user sessions.
5. In **Authentication → URL Configuration**, set the production Site URL and allow the deployed app's `/auth/callback` and `/reset-password` redirect URLs.
6. Configure Google OAuth in Supabase and the Google provider console if Google sign-in is enabled.
7. Configure Supabase Auth email confirmation and password recovery email delivery. The app's own `RESEND_API_KEY` is for server-generated emails; it is not a replacement for configuring Supabase Auth's email provider.

### 2. Deploy the application to a Node host

Create one web service from the repository with:

- **Root directory:** `obireport`
- **Runtime:** Node.js `24` or newer
- **Install command:** `npm ci`
- **Build command:** `npm run build`
- **Start command:** `npm run start`
- **Health check:** `/api/health`

The service must support a long-running Node process and set the `PORT` environment variable. The Express server serves `dist/` in production and handles `/api/*` on the same origin. Ensure the provider sets `NODE_ENV=production`.

### 3. Set environment variables

Set these on the Node service. Use the Supabase project's API settings to obtain the URL and keys.

| Variable | Required | Notes |
|---|---:|---|
| `SUPABASE_URL` | Yes | Server-side Supabase project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Server-only secret; never use a `VITE_` prefix or expose it to the browser. |
| `SUPABASE_STORAGE_BUCKET` | No | Defaults to `documents`. |
| `VITE_SUPABASE_URL` | Yes | Vite build-time project URL. |
| `VITE_SUPABASE_ANON_KEY` | Yes | Vite build-time anon key; this is public and protected by RLS. |
| `APP_URL` | Yes | Public production app URL, used in email links. |
| `CRON_SECRET` | Optional | Long random secret only if an external scheduler will call `/api/admin/process-pending`; the built-in worker starts with the server. |
| `GEMINI_API_KEY` | If using Gemini | Needed when Turnitin is not configured. |
| `TURNITIN_API_URL`, `TURNITIN_API_KEY` | Optional | Set both to enable the Turnitin integration. |
| `SIMULINKPAY_API_TOKEN`, `SIMULINKPAY_RECEIVING_ACCOUNT_ID`, `SIMULINKPAY_WEBHOOK_SECRET` | If enabling payments | Start with sandbox credentials. |
| `RESEND_API_KEY`, `EMAIL_FROM` | If sending payment receipts | Supabase Auth confirmation and password-reset email delivery must be configured separately in Supabase. |

The `VITE_` variables are embedded at build time, so add them to the host's build environment as well as runtime configuration if the provider separates those environments. Never put the service-role key, provider secrets, or payment credentials in frontend variables. Keep local `.env` files out of source control.

### 4. Configure provider callbacks

- **SimulinkPay webhook:** `https://<app-domain>/api/payments/callback`
- **Health check:** `https://<app-domain>/api/health`
- **Supabase Auth redirects:** `https://<app-domain>/auth/callback` and `https://<app-domain>/reset-password`

Use the exact HTTPS production origin in Supabase Auth configuration and `APP_URL`.

### 5. Verify in staging before production

- [ ] A clean dependency install, production build, TypeScript validation, included test, and standalone runtime plan pass under Node 24 or newer.
- [ ] Schema applies to a fresh staging project and the intended existing-project upgrade path; restore/rollback is rehearsed.
- [ ] Email signup, confirmation, login, Google OAuth (if enabled), password recovery, and logout work.
- [ ] Each authenticated user gets exactly one profile row and can only access their own rows and files; unauthenticated access is denied.
- [ ] Upload, download, deletion, file limits, and cleanup after failed uploads work with a private Storage bucket.
- [ ] Document analysis reaches a terminal state; worker retries, restart recovery, concurrent claims, and credit refunds are correct.
- [ ] SimulinkPay sandbox callbacks are signature-checked, idempotent, update the correct payment, and grant credits once.
- [ ] PDF export and all `/api/*` routes work from the deployed app origin.
- [ ] Secrets are server-only; backups/restores, alerts/logging, graceful restarts, and rollback are verified.

## Supabase-only deployment alternative

The current Node application cannot be deployed to Supabase unchanged. A Supabase-only runtime would require a separate migration:

1. Port the Express API routes and webhook handler to Supabase Edge Functions.
2. Use verified user JWTs and database RLS consistently for all data access.
3. Move document extraction, AI/Turnitin calls, and PDF generation to supported function or worker execution paths.
4. Implement restart-safe asynchronous processing and retries; do not rely on an Edge Function request staying alive for a long-running analysis.
5. Deploy the Vite frontend to a static frontend host, unless a Supabase-hosted frontend option is deliberately chosen and validated for SPA routing.

This is a larger architectural change than the Node-hosted option above. Supabase remains the database, auth, and storage provider in either path.
