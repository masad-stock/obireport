# ObiReport Production & Staging Deployment Guide

This guide covers end-to-end deployment, configuration, verification, and operational readiness for **ObiReport** (React/Vite SPA + Express API/worker + Supabase Auth/Postgres/Storage + Turnitin/Gemini + SimulinkPay M-Pesa).

> **Important:** Deploy to **staging first**. Do **not** connect live users or enable live SimulinkPay credentials until every staging verification gate in [Section 7](#7-staging-verification-checklist) passes.

---

## 1. Architecture Overview

```text
Browser (HTTPS)
   │
   ├──▶ Node.js 24+ Web Service (obireport/server.ts)
   │       ├── Serves built Vite SPA (obireport/dist/)
   │       ├── Serves REST API (/api/*) & SimulinkPay webhook (/api/payments/callback)
   │       └── Runs restart-safe polling worker (claims jobs every 5s via Postgres RPCs)
   │
   └──▶ Supabase Project
           ├── Supabase Auth (Email/Password, Google OAuth, Password Recovery)
           ├── Postgres + RLS + SECURITY DEFINER RPCs (users, documents, payments)
           └── Private Storage Bucket (`documents`)
```

**Why a Node.js 24+ host is required:**
- Express (`obireport/server.ts`) serves the `/api/*` endpoints, HMAC-verified payment webhooks, PDF export (`pdfkit`), and the built Vite frontend (`obireport/dist/`).
- `@supabase/supabase-js` requires native WebSocket support (Node 22+), and `unpdf` / Vite 8 require **Node.js 24+**.
- `.nvmrc` and `.node-version` (`24`) and `"engines": { "node": ">=24.0.0" }` are configured in the repo.
- Supabase itself does **not** host the Express server; deploy the Node service on a long-lived Node host (Render, Fly.io, Railway, or a VM/container) and connect it to Supabase.

---

## 2. Prerequisites & Accounts

1. **Node.js 24+** on your deployment host (and locally for pre-deploy checks).
2. **Supabase account & two projects** (recommended):
   - `obireport-staging` (for staging & webhook/RLS testing)
   - `obireport-production` (for live traffic)
3. **Analysis provider**:
   - **Gemini API key** (`GEMINI_API_KEY`) for the default Forensic AI & Stylometry engine, **and/or**
   - **Turnitin Core API** credentials (`TURNITIN_API_URL`, `TURNITIN_API_KEY`).
4. **SimulinkPay merchant account**:
   - Sandbox credentials for staging testing.
   - Live credentials only after the sandbox callback matrix passes.
5. **Resend account** (optional, for payment receipt emails via `RESEND_API_KEY`).
6. **Custom domain with HTTPS** (e.g., `staging.obireport.app` and `obireport.app`).

---

## 3. Pre-Deployment Local Validation (Node 24+)

Run a clean install and verify TypeScript, unit/security tests, and the production build before deploying:

```powershell
node -v   # Must be v24.0.0 or higher
cd "C:\My Web Sites\OBIREPORT\obireport"
npm ci
npm run lint
npm test
npm run build
```

Expected results:
- `npm run lint` (`tsc --noEmit`) exits `0`
- `npm test` passes all unit/security tests (`extraction.test.ts`, `simulinkpay.test.ts`, `pdfExport.test.ts`, `security.test.ts`)
- `npm run build` outputs `obireport/dist/index.html` and `obireport/dist/assets/*`

---

## 4. Supabase Project Setup (Staging, then Production)

Repeat these steps cleanly for **staging** first, then **production**.

### 4.1 Create the Project & Apply Schema
1. In the Supabase Dashboard, create a new project and store the database password in a password manager.
2. Open **SQL Editor → New Query**.
3. Paste the full contents of [`obireport/supabase-schema.sql`](obireport/supabase-schema.sql) and run it.
4. Verify that the migration succeeded without errors:
   - Tables exist in `public`: `users`, `documents`, `payments`
   - Indexes exist: `idx_payments_reference`, `idx_documents_user_created`, `idx_documents_status_created`, `idx_payments_user_created`, `idx_payments_status`, `idx_payments_gateway_reference`
   - Trigger `auth_user_profile_sync` exists on `auth.users`
   - Triggers `users_set_updated_at`, `documents_set_updated_at`, `payments_set_updated_at` exist
   - Private Storage bucket `documents` exists (`public = false`, 50 MB limit, MIME allowlist: `application/pdf`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`, `text/plain`)

### 4.2 Verify RLS & Function Grants
Run this sanity check in the Supabase SQL Editor:

```sql
-- 1. Confirm RLS is enabled on all public tables
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('users', 'documents', 'payments');

-- 2. Confirm private bucket configuration
SELECT id, public, file_size_limit, allowed_mime_types
FROM storage.buckets
WHERE id = 'documents';

-- 3. Confirm sensitive RPCs are NOT executable by anon/authenticated
SELECT routine_name, grantee, privilege_type
FROM information_schema.routine_privileges
WHERE routine_schema = 'public'
  AND routine_name IN (
    'add_credits',
    'reserve_credit_and_start_processing',
    'claim_pending_documents',
    'handle_document_job_failure',
    'complete_document_job',
    'reconcile_payment_webhook'
  );
```

Expected:
- `rowsecurity = true` on `users`, `documents`, `payments`.
- `storage.buckets.public = false`.
- Only `service_role` (and owner/postgres) has `EXECUTE` on those RPCs—never `anon` or `authenticated`.

### 4.3 Configure Supabase Authentication & Redirects
1. Go to **Authentication → URL Configuration**:
   - **Site URL:** `https://<your-domain>/`
   - **Redirect URLs:** add both:
     - `https://<your-domain>/auth/callback`
     - `https://<your-domain>/reset-password`
   - (For local dev, also keep `http://localhost:3000/auth/callback` and `http://localhost:3000/reset-password` in staging only.)
2. Go to **Authentication → Providers**:
   - **Email:** enable email/password sign-in and email confirmation.
   - **Google (optional):** enable Google OAuth, configure Google Cloud OAuth Client ID/Secret, and add Supabase's callback URL (`https://<project-ref>.supabase.co/auth/v1/callback`) to Google Cloud Console Authorized Redirect URIs.
3. Go to **Authentication → Emails (SMTP)**:
   - Configure a custom SMTP provider (e.g., Resend SMTP, Postmark, or SES) for confirmation and password-reset emails. Supabase's built-in emailer has very low rate limits and is unsuitable for production.
   - *Note:* `RESEND_API_KEY` in the Express server is only used for M-Pesa payment receipt emails; it does **not** send Supabase Auth emails.

### 4.4 Enable Database Backups
1. Enable **Daily Backups** / **Point-in-Time Recovery (PITR)** in Supabase Project Settings → Database → Backups (production).
2. Rehearse a restore into a temporary project before launch (see [Section 8](#8-backup-restore--rollback-procedures)).

---

## 5. Environment Variables Reference

Configure these on your Node hosting provider. **Never** prefix server secrets with `VITE_`, and never commit `.env.local` or `.env`.

| Variable | Required | Build-Time (`VITE_`) or Runtime | Description & Notes |
|---|---|---|---|
| `NODE_ENV` | Yes | Runtime | Set to `production` |
| `PORT` | Yes (host-set) | Runtime | Port Express binds to (default `3000`; Render/Railway/Fly set automatically) |
| `TRUST_PROXY` | Recommended | Runtime | Set to `1` behind a single reverse proxy (Render/Fly/Railway/Nginx). Set `false` only if directly exposed without a proxy. |
| `SUPABASE_URL` | Yes | Runtime | From Supabase Dashboard → Settings → API |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Runtime | **Secret.** Server-only; bypasses RLS. Never expose to frontend. |
| `SUPABASE_STORAGE_BUCKET` | No | Runtime | Defaults to `documents` |
| `VITE_SUPABASE_URL` | Yes | **Build-Time** | Same project URL, embedded into the Vite client bundle |
| `VITE_SUPABASE_ANON_KEY` | Yes | **Build-Time** | Public anon key, embedded into the Vite client bundle (protected by RLS) |
| `APP_URL` | Yes | Runtime | Exact HTTPS origin, e.g. `https://obireport.app` (no trailing slash) |
| `GEMINI_API_KEY` | If using Forensic AI | Runtime | **Secret.** Required when Turnitin is not configured |
| `GEMINI_MODEL` | No | Runtime | Defaults to `gemini-2.5-flash` |
| `TURNITIN_API_URL` | Optional | Runtime | Must be `https://...` (e.g. `https://api.turnitin.com`) |
| `TURNITIN_API_KEY` | Optional | Runtime | **Secret.** Set together with `TURNITIN_API_URL` to use Turnitin Core API |
| `SIMULINKPAY_API_TOKEN` | If enabling M-Pesa | Runtime | **Secret.** Use sandbox token in staging; live token in production |
| `SIMULINKPAY_RECEIVING_ACCOUNT_ID` | If enabling M-Pesa | Runtime | Numeric SimulinkPay receiving account ID |
| `SIMULINKPAY_WEBHOOK_SECRET` | If enabling M-Pesa | Runtime | **Secret.** Used to verify `X-SimulinkPay-Signature` HMAC-SHA256 |
| `RESEND_API_KEY` | Optional | Runtime | **Secret.** Sends M-Pesa payment receipt emails |
| `EMAIL_FROM` | Optional | Runtime | Verified sender, e.g. `ObiReport <noreply@obireport.app>` |
| `CRON_SECRET` | Optional | Runtime | **Secret.** Long random secret (`openssl rand -hex 32`) protecting `POST /api/admin/process-pending` |

> **Build-time note:** `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are baked into `obireport/dist/` during `npm run build`. Ensure your host provides `VITE_*` variables during the **build** phase, not only at runtime.

---

## 6. Deploying to a Node 24+ Host

Choose one long-lived Node service (single instance initially, or multiple instances—the Postgres `FOR UPDATE SKIP LOCKED` worker claim is multi-instance safe).

### Option A: Render
1. Connect your Git repository and create a **Web Service**:
   - **Root Directory:** `obireport`
   - **Runtime:** `Node` (ensure Node `24` via `.nvmrc` / `.node-version` or `NODE_VERSION=24`)
   - **Build Command:** `npm ci && npm run build`
   - **Start Command:** `npm run start`
   - **Health Check Path:** `/api/health`
2. Add all environment variables from Section 5 (both `VITE_*` and server secrets are available during Render builds).
3. Enable **Auto-Deploy** from your release branch (`main` for production, `staging` for staging).

### Option B: Railway
The repository includes [`railway.json`](railway.json) and root [`package.json`](package.json):
- `railway.json` sets `startCommand: "cd obireport && npm run start"`, `healthcheckPath: "/api/health"`, `healthcheckTimeout: 100`.
- Ensure the Railway service uses **Node 24+** (via `.nvmrc`/`.node-version` or `NIXPACKS_NODE_VERSION=24`), runs `cd obireport && npm ci && npm run build` during build, and sets `NODE_ENV=production`.
- Use **1+ always-on replica** (do **not** enable scale-to-zero / serverless sleep, or the background document worker will pause).

### Option C: Fly.io / Docker (VPS or Container Host)
If deploying via Docker, use `node:24-slim`:

```dockerfile
FROM node:24-slim AS base
WORKDIR /app/obireport

COPY obireport/package*.json ./
RUN npm ci

COPY obireport/ ./
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ENV VITE_SUPABASE_URL=$VITE_SUPABASE_URL
ENV VITE_SUPABASE_ANON_KEY=$VITE_SUPABASE_ANON_KEY
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
CMD ["npm", "run", "start"]
```

Ensure at least 1 machine stays running (`min_machines_running = 1` on Fly.io) so the document polling worker runs continuously.

---

## 7. Provider Webhooks & Callback Configuration

Set these in external dashboards once your HTTPS URL is live:

- **SimulinkPay Webhook URL:** `https://<your-domain>/api/payments/callback`
  - Subscribe to: `payment.succeeded`, `payment.failed`, `payment.pending`
  - Copy the signing secret into `SIMULINKPAY_WEBHOOK_SECRET`
- **Health Check URL:** `https://<your-domain>/api/health`
- **Supabase Site URL:** `https://<your-domain>/`
- **Supabase Redirect URLs:**
  - `https://<your-domain>/auth/callback`
  - `https://<your-domain>/reset-password`

---

## 8. Staging Verification Checklist

Run every check below on your **staging** deployment before promoting to production.

### 8.1 Smoke & Security Headers Check
```bash
# 1. Health & config endpoints
curl -i https://<staging-domain>/api/health
curl -s https://<staging-domain>/api/config

# 2. Unknown API path returns JSON 404 (not SPA HTML)
curl -i https://<staging-domain>/api/does-not-exist

# 3. Unauthenticated protected route returns 401
curl -i https://<staging-domain>/api/auth/me

# 4. Cron endpoint rejects missing/wrong secret with 401
curl -i -X POST https://<staging-domain>/api/admin/process-pending
```
Verify response headers include:
- `Strict-Transport-Security`
- `Content-Security-Policy`
- `X-Frame-Options: DENY`
- `X-Content-Type-Options: nosniff`
- `Cache-Control: no-store` on `/api/*`
- **No** `X-Powered-By` header

### 8.2 Authentication, Profile & RLS Isolation
1. **Signup & confirmation:** Register via `/register`, confirm email via link, verify redirect to `/auth/callback` → `/dashboard`, and verify **one** row in `public.users`.
2. **Display name preservation:** Update Full Name in **Settings**, sign out, sign back in (especially via Google OAuth if enabled), and verify the custom display name was **not** overwritten.
3. **Password reset:** Request reset via `/forgot-password`, open email link to `/reset-password`, set a new password, confirm redirect to `/login`, and sign in with the new password.
4. **Cross-user isolation (two test accounts A & B):**
   - Verify User B gets `404` on `GET /api/documents/<user-a-doc-id>`, `POST /api/documents/<user-a-doc-id>/process`, `GET /api/documents/<user-a-doc-id>/export`, and `DELETE /api/documents/<user-a-doc-id>`.
   - Verify direct Supabase client queries with User B's JWT cannot select User A's rows in `users`, `documents`, `payments`, or download User A's files from the `documents` bucket.

### 8.3 Document Upload, Worker & PDF Export
1. **Rejected files:** Attempt uploading an `.exe` or a `.html` file renamed to `.pdf` → returns `400`. Attempt `>50 MB` file → returns `413`.
2. **Valid upload + processing:** Upload a `.pdf`, `.docx`, and `.txt` with `autoProcess=true` → returns `202`, reserves 1 credit atomically, transitions `pending` (`creditReserved: true`) → `processing` → `completed`.
3. **Worker retry & refund:** Temporarily misconfigure `GEMINI_API_KEY` (or simulate failure) in staging and verify after 3 attempts the document marks `failed` and refunds 1 credit.
4. **Restart recovery:** Restart the Node service mid-processing; verify the server shuts down cleanly and recovers/re-claims stale jobs after timeout without double-charging.
5. **PDF export:** Download `/api/documents/:id/export` and confirm a valid PDF opens with accurate scores, sections, and flagged passages.
6. **Account deletion:** In **Settings**, click **Delete account** → confirm `public.users`, `public.documents`, `public.payments`, Storage objects under `<user-id>/`, and `auth.users` are all removed, and the session is signed out.

### 8.4 SimulinkPay Sandbox Callback Matrix
Keep **sandbox** credentials active until **every** case passes:

| Test Case | Expected Result |
|---|---|
| Valid `payment.succeeded` webhook | `200`, payment status → `completed`, credits added **once**, receipt email sent (if Resend configured) |
| Duplicate `payment.succeeded` webhook | `200`, `alreadyProcessed`, credits **not** added a second time |
| Valid `payment.failed` webhook | `200`, payment status → `failed`, `0` credits added |
| Unknown `reference` / transaction ID | `404` |
| Invalid or missing `X-SimulinkPay-Signature` | `401` |
| Amount or currency mismatch | `400`, payment unchanged |
| Delayed/missed webhook + UI polling | `POST /api/payments/reconcile-pending` polls SimulinkPay `GET /payments/:id` and reconciles payment & credits once |

---

## 9. Backup, Restore & Rollback Procedures

### 9.1 Rehearsing Backup & Restore (Pre-Launch)
1. Trigger or download a backup from Supabase **Database → Backups**.
2. Restore it to a separate disposable Supabase project.
3. Verify `public.users`, `public.documents`, `public.payments`, `auth.users`, and Storage objects match expected counts, and verify the staging app boots cleanly against the restored project.

### 9.2 Application Rollback
- On Render/Railway/Fly.io, keep the previous deployment artifact/image ready so you can trigger an instant rollback from the host dashboard if `/api/health` or error rates spike after a release.
- Always make `supabase-schema.sql` changes additive and backward-compatible with the currently running server before deploying code changes.

---

## 10. Monitoring, Logging & Alerts

Before accepting live users, configure alerts on your hosting provider and Supabase for:
1. **Health check failures:** alert if `GET /api/health` returns non-200 for > 1 minute.
2. **HTTP 5xx spikes:** alert on elevated `500`/`502`/`503` responses on `/api/documents/*` and `/api/payments/*`.
3. **Worker & provider errors:** alert on log entries matching `Document worker cycle failed`, `Analysis failed for document`, or `Webhook processing failed`.
4. **Supabase usage & DB health:** monitor Postgres CPU/connections, Storage quota, and Auth email bounce/rate-limit metrics in the Supabase Dashboard.
5. **External cron backup (optional):** if you want an external scheduler to trigger `POST /api/admin/process-pending` in addition to the built-in 5-second worker, pass header `Authorization: Bearer <CRON_SECRET>`.

---

## 11. Go-Live Cutover Checklist

- [ ] Node.js `24+` runtime confirmed on production host (`node -v` / build logs).
- [ ] `obireport/supabase-schema.sql` applied and RLS/Storage/RPC grants verified in production Supabase.
- [ ] Production Supabase Auth Site URL, `/auth/callback`, `/reset-password`, custom SMTP, and Google OAuth configured.
- [ ] Production environment variables (`SUPABASE_*`, `VITE_SUPABASE_*`, `APP_URL`, `GEMINI_API_KEY` or `TURNITIN_*`, `RESEND_API_KEY`, `CRON_SECRET`, `TRUST_PROXY=1`) set cleanly with **no** test/sandbox secrets mixed in.
- [ ] SimulinkPay sandbox callback matrix passed on staging; switch to live SimulinkPay credentials and point live webhook to `https://<production-domain>/api/payments/callback`.
- [ ] Automated Supabase backups enabled and restore procedure verified.
- [ ] Post-deploy smoke test run on production (`/api/health`, login, 1 test upload, 1 live KES 150 M-Pesa check, PDF export).
