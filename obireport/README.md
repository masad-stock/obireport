# ObiReport

ObiReport is a pay-per-report academic document verification workspace. It uses React/Vite,
Express, Supabase Auth/Postgres/Storage, Supabase-backed document jobs, Dablues Reports,
and a SimulinkPay M-Pesa gateway.

## Requirements

- Node.js 24 or newer
- Supabase project
- A Dablues Reports API key for document verification
- One optional M-Pesa payment provider

## Local setup

```powershell
cd "C:\My Web Sites\OBIREPORT\obireport"
npm ci
Copy-Item .env.example .env.local
npm run dev
```

Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in the Vite environment. Set server-only
Supabase and provider secrets as described in `.env.example`. Dablues Reports is the required
document-analysis provider; it reads `DABLUES_REPORTS_API_KEY` only on the server. Verification
is unavailable until this key is configured. Restart the server after configuring it. Use
`npx tsx src/examples/dabluesReports.ts <client-reference> <file-path>` for a standalone
submission example.

## Database setup

Create a development Supabase project and apply `supabase-schema.sql` before running the app.
Create the private `documents` Storage bucket through the SQL migration and verify RLS as an
authenticated test user.

Before production:

1. Test a fresh database and an existing-database upgrade path.
2. Test profile synchronization under retries and duplicate events.
3. Verify authenticated users cannot read or mutate another user's records/files.
4. Rehearse database backup and restoration.

## Validation

```powershell
npm run lint
npm test
npm run build
```

The test suite covers the Dablues Reports API client, supported document formats, and Kenyan
M-Pesa phone normalization. Add
staging integration tests before live launch for Auth, RLS, upload/worker cleanup, payment
callbacks, PDF export, and account deletion.

## Worker model

The Express process starts a restart-safe polling worker. Workers claim documents atomically
through Supabase RPCs, mark jobs as processing, retry recoverable failures, and refund one credit
after the configured attempt limit.

For production reliability:

- Run one or more long-lived Node instances on a Node 24+ host.
- Configure `/api/health` as the service health check.
- Configure central logs and alerts for worker, webhook, database, and provider failures.
- If using an external processor, protect `/api/admin/process-pending` with `CRON_SECRET`.

## Payments

The payment endpoint creates a pending purchase, sends an STK push, and reconciles the verified
gateway callback. Never enable live credentials until the sandbox callback matrix passes:

- Customers can choose a preset bundle or a custom whole-number quantity from 1 to 1,000 credits.
  Custom quantities cost KES 150 per credit; preset bundles retain their volume discounts.
- succeeded callback
- failed callback
- duplicate callback
- unknown transaction/reference
- invalid signature
- amount/currency mismatch
- pending timeout

Set the webhook to `https://<production-domain>/api/payments/callback`.

## Supabase Auth redirects

Configure:

- Site URL: `https://<production-domain>/`
- Callback: `https://<production-domain>/auth/callback`
- Password reset: `https://<production-domain>/reset-password`
