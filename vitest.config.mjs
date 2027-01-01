import { defineConfig, configDefaults } from "vitest/config";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    testTimeout: 15000,
    env: {
      NODE_ENV: "test",
      ARTHAX_ENV: "test",
      NEXT_PUBLIC_ARTHAX_ENV: "test",
      VERCEL_ENV: "",
    },
    setupFiles: ["./tests/vitest.setup.ts"],
    exclude: [...configDefaults.exclude, "tests/e2e/**", "playwright.config.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
