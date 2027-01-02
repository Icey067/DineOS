# End-to-end service journey tests

DineOS runs deterministic Playwright end-to-end tests across customer, kitchen, floor staff, and manager portals using an isolated, stateful in-process Supabase/PostgREST/RPC/Storage test double (`tests/e2e/backend.mjs`).

No Supabase project, production credentials, or live payment gateway is ever used.

## Covered journeys

- **Guest QR → menu/cart → order placement → kitchen transitions → customer tracking**: joins a table via QR token, places a cash order through the real API, advances `PLACED → ACCEPTED → PREPARING → READY` from a separate kitchen session, verifies customer tracking and persisted order history/payments/alerts/receipts.
- **Staff login → table service → payment settlement → receipt & tenant boundaries**: signs in via staff PIN, serves the order, settles cash payment (deterministic stub), checks the upgraded `PAYMENT_RECEIPT` and audit log, and verifies cross-tenant API isolation against a second seeded restaurant.
- **Manager menu/availability changes**: signs in as manager, marks a dish out of stock via `/admin/menu`, verifies persisted `is_available = false` + audit event, confirms the guest menu shows out-of-stock, and asserts direct `POST /api/customer/orders` returns `409`.
- **Customer feedback & complaint alert**: submits a 2-star complaint review on a served order, verifies persisted feedback + `CUSTOMER_FEEDBACK` alert, and confirms manager visibility without cross-tenant leakage.
- **Responsive smoke coverage**: customer mobile (`390×844`) for QR/menu/cart and staff/kitchen tablet (`768×1024`) with horizontal-overflow assertions.

## Run locally

Install Chromium once:

```bash
npx playwright install chromium
```

Run the suite:

```bash
npm run test:e2e
```

This starts `tests/e2e/backend.mjs` on port `3201`, builds the Next.js app with deterministic test environment variables, and starts it on port `3200`. Any existing `.env` / `.env.local` values for Supabase, signing secrets, or Razorpay are explicitly overridden so real systems are never contacted.

> Note: because the `.next` build is compiled against the local stand-in URL, re-run `npm run build` before starting the app for anything else.

## Test fixtures & data reset

`tests/e2e/backend.mjs` seeds two isolated restaurants on startup:

- **Tenant A (`spice-bistro`)**: tables `T1`/`T2`, QR token `spice-t1-qr-token`, two menu items (`Hyderabadi Biryani`, `Paneer Tikka Masala`), and PIN-enabled `MANAGER`, `WAITER`, and `KITCHEN` accounts (PIN: `1234`, hashed with real `scryptSync`).
- **Tenant B (`coastal-kitchen`)**: seeded with an exclusive menu item, order, receipt, and feedback record to verify strict tenant boundaries.

Before every test, `resetBackend()` calls `POST http://127.0.0.1:3201/__e2e/reset` to wipe all mutations and restore the clean initial seed in memory. Tests inspect persisted rows via `GET http://127.0.0.1:3201/__e2e/state`.

## Payment stub

Payment settlement uses the restaurant cash confirmation workflow (`POST /api/staff/orders/[orderId]/confirm-cash` → `rpc_confirm_cash_payment`) plus deterministic placeholder Razorpay env values (`rzp_test_e2e_stub`). No real payment charges or external gateway calls are made.

## Environment variables

All variables are set automatically by `playwright.e2e.config.ts`:

| Variable | Purpose |
|---|---|
| `E2E_APP_PORT` | Optional override for Next.js app port (default `3200`) |
| `E2E_BACKEND_PORT` | Optional override for test backend port (default `3201`) |
| `NEXT_PUBLIC_APP_URL` | Set to `http://localhost:<E2E_APP_PORT>` |
| `NEXT_PUBLIC_SUPABASE_URL` | Set to `http://127.0.0.1:<E2E_BACKEND_PORT>` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Deterministic dummy key |
| `SUPABASE_SERVICE_ROLE_KEY` | Deterministic dummy service role key |
| `SESSION_SIGNING_SECRET` | Deterministic 32+ char test secret |
| `ENCRYPTION_KEY` | Deterministic 64-hex-char test key |
| `RATE_LIMIT_ALLOW_IN_MEMORY` | Set to `true` so single-instance `next start` runs without external Upstash Redis |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | Deterministic test stubs |

## CI behavior

The `e2e` job in `.github/workflows/ci.yml` runs `npm run test:e2e` with `workers: 1`, `retries: 1`, bounded `timeout-minutes: 15`, and uploads `playwright-report-e2e/` and `test-results/e2e/` (traces and screenshots on failure) when the job fails.
