import { defineConfig, devices } from '@playwright/test';

// End-to-end service journey tests against an isolated, stateful in-process
// Supabase/PostgREST/RPC test double. See docs/E2E_TESTING.md.
const APP_PORT = Number(process.env.E2E_APP_PORT || 3200);
const BACKEND_PORT = Number(process.env.E2E_BACKEND_PORT || 3201);
const backend = `http://127.0.0.1:${BACKEND_PORT}`;
const baseURL = `http://localhost:${APP_PORT}`;

export default defineConfig({
  testDir: './tests/e2e',
  outputDir: './test-results/e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI
    ? [['list'], ['html', { outputFolder: 'playwright-report-e2e', open: 'never' }]]
    : 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'desktop-journeys',
      testMatch: /service-journeys\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'customer-mobile',
      testMatch: /responsive\.spec\.ts/,
      grep: /@mobile/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 } },
    },
    {
      name: 'staff-kitchen-tablet',
      testMatch: /responsive\.spec\.ts/,
      grep: /@tablet/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 768, height: 1024 } },
    },
  ],
  webServer: [
    {
      command: 'node tests/e2e/backend.mjs',
      url: `${backend}/health`,
      env: { PORT: String(BACKEND_PORT) },
      stderr: 'pipe',
      reuseExistingServer: false,
    },
    {
      command: `npm run build && npm start -- -p ${APP_PORT}`,
      url: `${baseURL}/login`,
      timeout: 300_000,
      reuseExistingServer: false,
      // Explicitly override any local .env files so real projects/credentials are never used.
      env: {
        NEXT_PUBLIC_APP_URL: baseURL,
        NEXT_PUBLIC_SUPABASE_URL: backend,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'e2e-anon-key-do-not-use-in-prod',
        SUPABASE_SERVICE_ROLE_KEY: 'e2e-service-role-key-do-not-use-in-prod',
        SESSION_SIGNING_SECRET: 'e2e-deterministic-session-signing-secret-32chars',
        ENCRYPTION_KEY: '1'.repeat(64),
        RAZORPAY_KEY_ID: 'rzp_test_e2e_stub',
        RAZORPAY_KEY_SECRET: 'e2e_razorpay_secret_stub',
        RAZORPAY_WEBHOOK_SECRET: 'e2e_razorpay_webhook_secret_stub',
        RATE_LIMIT_ALLOW_IN_MEMORY: 'true',
        E2E_BACKEND_URL: backend,
      },
    },
  ],
});
