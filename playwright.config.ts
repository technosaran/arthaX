import { defineConfig, devices } from "@playwright/test";

const MOCK_PORT = Number(process.env.E2E_MOCK_PORT || 4199);
const APP_PORT = Number(process.env.E2E_APP_PORT || 3100);

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${APP_PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    viewport: { width: 1280, height: 800 },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: [
    {
      command: "node tests/e2e/mock-backend.cjs",
      url: `http://127.0.0.1:${MOCK_PORT}/__e2e/state`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: {
        E2E_MOCK_PORT: String(MOCK_PORT),
      },
    },
    {
      command: `npx next dev --webpack -p ${APP_PORT} -H 127.0.0.1`,
      url: `http://127.0.0.1:${APP_PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        E2E_TEST_MODE: "1",
        ARTHAX_ENV: "test",
        NEXT_PUBLIC_ARTHAX_ENV: "test",
        NODE_OPTIONS: "--require=./tests/e2e/outbound-fetch-mock.cjs",
        NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "e2e-anon-key-placeholder",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "e2e-anon-key-placeholder",
        SUPABASE_SERVICE_ROLE_KEY: "e2e-service-role-key-for-playwright-min-32-chars",
        UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${MOCK_PORT}/redis`,
        UPSTASH_REDIS_REST_TOKEN: "e2e-redis-token",
        PYTHON_BACKEND_URL: `http://127.0.0.1:${MOCK_PORT}`,
        ENCRYPTION_MASTER_KEY: "e2e-master-encryption-key-min-32-chars!",
        NEXT_PUBLIC_APP_URL: `http://127.0.0.1:${APP_PORT}`,
        NEXT_TELEMETRY_DISABLED: "1",
      },
    },
  ],
});
