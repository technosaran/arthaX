import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import yaml from "node:module";
import {
  PRODUCTION_SUPABASE_PROJECT_REF,
  PRODUCTION_SUPABASE_URL,
  STAGING_SUPABASE_PROJECT_REF,
  STAGING_SUPABASE_URL,
  assertNonProductionTarget,
  extractSupabaseProjectRef,
  inspectSupabaseKeyClaims,
  resolveArthaxEnv,
  validateEnvironmentIsolation,
} from "@/utils/envIsolation";
import {
  validateMobileSupabaseConfig,
} from "../mobile/src/api/envGuard";
import {
  validateRestoreDestination,
} from "../scripts/validateRestoreTarget.mjs";

void yaml;

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.dummy-sig`;
}

const STAGING_ANON_JWT = makeJwt({ role: "anon", ref: STAGING_SUPABASE_PROJECT_REF });
const STAGING_SERVICE_JWT = makeJwt({ role: "service_role", ref: STAGING_SUPABASE_PROJECT_REF });
const PROD_ANON_JWT = makeJwt({ role: "anon", ref: PRODUCTION_SUPABASE_PROJECT_REF });
const PROD_SERVICE_JWT = makeJwt({ role: "service_role", ref: PRODUCTION_SUPABASE_PROJECT_REF });

describe("Environment & Supabase Project Isolation", () => {
  describe("1. Development, Test, Staging, and Production Resolution", () => {
    it("allows local development connecting to staging with matching credentials", () => {
      const res = validateEnvironmentIsolation({
        context: "server",
        requireSupabaseConfig: true,
        env: {
          NODE_ENV: "development",
          ARTHAX_ENV: "development",
          NEXT_PUBLIC_ARTHAX_ENV: "development",
          NEXT_PUBLIC_APP_URL: "http://localhost:3000",
          NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
          NEXT_PUBLIC_SUPABASE_ANON_KEY: STAGING_ANON_JWT,
          SUPABASE_SERVICE_ROLE_KEY: STAGING_SERVICE_JWT,
        },
      });
      expect(res.arthaxEnv).toBe("development");
      expect(res.projectRef).toBe(STAGING_SUPABASE_PROJECT_REF);
    });

    it("allows isolated test database connections while blocking production", () => {
      const res = validateEnvironmentIsolation({
        context: "server",
        requireSupabaseConfig: true,
        env: {
          NODE_ENV: "test",
          ARTHAX_ENV: "test",
          E2E_TEST_MODE: "1",
          NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:4199",
          NEXT_PUBLIC_SUPABASE_ANON_KEY: "e2e-anon-key-placeholder",
          SUPABASE_SERVICE_ROLE_KEY: "e2e-service-role-key-placeholder",
        },
      });
      expect(res.arthaxEnv).toBe("test");
      expect(res.projectRef).toBeNull();
    });

    it("allows explicit production only when deliberate ARTHAX_ENV/VERCEL_ENV and production project match", () => {
      const res = validateEnvironmentIsolation({
        context: "server",
        requireSupabaseConfig: true,
        env: {
          NODE_ENV: "production",
          ARTHAX_ENV: "production",
          VERCEL_ENV: "production",
          NEXT_PUBLIC_SUPABASE_URL: PRODUCTION_SUPABASE_URL,
          NEXT_PUBLIC_SUPABASE_ANON_KEY: PROD_ANON_JWT,
          SUPABASE_SERVICE_ROLE_KEY: PROD_SERVICE_JWT,
        },
      });
      expect(res.arthaxEnv).toBe("production");
      expect(res.projectRef).toBe(PRODUCTION_SUPABASE_PROJECT_REF);
    });
  });

  describe("2. Production Safety Guard & Ambiguity Rejection", () => {
    it("rejects production Supabase URL in development mode", () => {
      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "development",
            ARTHAX_ENV: "development",
            NEXT_PUBLIC_SUPABASE_URL: PRODUCTION_SUPABASE_URL,
            NEXT_PUBLIC_SUPABASE_ANON_KEY: PROD_ANON_JWT,
          },
        })
      ).toThrow(/Production Supabase project .* is strictly forbidden in development mode/i);
    });

    it("rejects production Supabase URL in test mode (Vitest / Playwright / Jest)", () => {
      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "test",
            NEXT_PUBLIC_SUPABASE_URL: PRODUCTION_SUPABASE_URL,
          },
        })
      ).toThrow(/Production Supabase project .* is strictly forbidden in test mode/i);

      expect(() =>
        assertNonProductionTarget(PRODUCTION_SUPABASE_URL, "Test Target")
      ).toThrow(/Refusing Test Target targeting production/);
    });

    it("rejects production domain NEXT_PUBLIC_APP_URL in development", () => {
      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "development",
            ARTHAX_ENV: "development",
            NEXT_PUBLIC_APP_URL: "https://arthax.vercel.app",
            NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
          },
        })
      ).toThrow(/NEXT_PUBLIC_APP_URL must not point to production domain/i);
    });

    it("rejects invalid, conflicting, or ambiguous environment identifiers", () => {
      expect(() => resolveArthaxEnv({ ARTHAX_ENV: "prod-like" })).toThrow(/Invalid ARTHAX_ENV/);
      expect(() =>
        resolveArthaxEnv({ ARTHAX_ENV: "development", NEXT_PUBLIC_ARTHAX_ENV: "production" })
      ).toThrow(/conflicts with NEXT_PUBLIC_ARTHAX_ENV/);
      expect(() =>
        resolveArthaxEnv({ VERCEL_ENV: "production", ARTHAX_ENV: "staging" })
      ).toThrow(/VERCEL_ENV=production conflicts/);
      expect(() =>
        resolveArthaxEnv({ NODE_ENV: "test", ARTHAX_ENV: "production" })
      ).toThrow(/Refusing ARTHAX_ENV=production inside a test runtime/);
      expect(() =>
        resolveArthaxEnv({ NODE_ENV: "production" })
      ).toThrow(/Ambiguous production runtime/);
    });

    it("rejects missing Supabase URL when required and rejects wrong project refs per mode", () => {
      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          requireSupabaseConfig: true,
          env: { NODE_ENV: "development", ARTHAX_ENV: "development" },
        })
      ).toThrow(/Missing NEXT_PUBLIC_SUPABASE_URL/);

      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "development",
            ARTHAX_ENV: "development",
            NEXT_PUBLIC_SUPABASE_URL: "https://unexpectedotherref.supabase.co",
          },
        })
      ).toThrow(/must target staging/i);

      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "production",
            ARTHAX_ENV: "production",
            NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
          },
        })
      ).toThrow(/Staging Supabase project .* must not be used in production/i);

      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "production",
            ARTHAX_ENV: "staging",
            NEXT_PUBLIC_SUPABASE_URL: PRODUCTION_SUPABASE_URL,
          },
        })
      ).toThrow(/strictly forbidden in staging mode/i);
    });
  });

  describe("3. Credential Mismatch & Browser Bundle Exposure Prevention", () => {
    it("rejects staging URL paired with production JWT key or production STAGING_SUPABASE_URL", () => {
      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "development",
            ARTHAX_ENV: "development",
            NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
            NEXT_PUBLIC_SUPABASE_ANON_KEY: STAGING_ANON_JWT,
            SUPABASE_SERVICE_ROLE_KEY: PROD_SERVICE_JWT,
          },
        })
      ).toThrow(/forbidden in development mode/i);

      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "development",
            ARTHAX_ENV: "development",
            NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
            STAGING_SUPABASE_URL: PRODUCTION_SUPABASE_URL,
          },
        })
      ).toThrow(/STAGING_SUPABASE_URL must never point to production/i);

      expect(() =>
        validateEnvironmentIsolation({
          context: "server",
          env: {
            NODE_ENV: "development",
            ARTHAX_ENV: "development",
            NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
            STAGING_SUPABASE_URL: STAGING_SUPABASE_URL,
            STAGING_SUPABASE_ANON_KEY: PROD_ANON_JWT,
          },
        })
      ).toThrow(/STAGING_SUPABASE_ANON_KEY belongs to production/i);
    });

    it("rejects service_role JWT or sb_secret_ keys inside NEXT_PUBLIC_* or client bundles", () => {
      expect(() =>
        validateEnvironmentIsolation({
          context: "client",
          env: {
            NODE_ENV: "development",
            NEXT_PUBLIC_ARTHAX_ENV: "development",
            NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
            NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: STAGING_SERVICE_JWT,
          },
        })
      ).toThrow(/service_role \/ sb_secret key detected/i);

      expect(() =>
        validateEnvironmentIsolation({
          context: "client",
          env: {
            NODE_ENV: "development",
            NEXT_PUBLIC_ARTHAX_ENV: "development",
            NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
            NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_secret_leaked_key",
          },
        })
      ).toThrow(/service_role \/ sb_secret key detected/i);

      expect(() =>
        validateEnvironmentIsolation({
          context: "client",
          env: {
            NODE_ENV: "development",
            NEXT_PUBLIC_ARTHAX_ENV: "development",
            NEXT_PUBLIC_SUPABASE_URL: STAGING_SUPABASE_URL,
            STAGING_SUPABASE_ANON_KEY: STAGING_ANON_JWT,
          },
        })
      ).toThrow(/Staging credentials must never be exposed in client bundles/i);
    });

    it("verifies client components and mobile sources do not read server secrets or hardcode prod ref", () => {
      const root = process.cwd();
      const collect = (dir: string, acc: string[] = []): string[] => {
        if (!fs.existsSync(dir)) return acc;
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) collect(full, acc);
          else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith(".d.ts")) acc.push(full);
        }
        return acc;
      };

      const uiFiles = collect(path.join(root, "src/components"));
      for (const file of uiFiles) {
        const src = fs.readFileSync(file, "utf8");
        expect(src).not.toMatch(/process\.env\.SUPABASE_SERVICE_ROLE_KEY/);
        expect(src).not.toMatch(/process\.env\.STAGING_SUPABASE_/);
        expect(src).not.toMatch(/process\.env\.ENCRYPTION_MASTER_KEY/);
        expect(src).not.toContain(PRODUCTION_SUPABASE_PROJECT_REF);
      }

      const mobileFiles = collect(path.join(root, "mobile/src"));
      for (const file of mobileFiles) {
        const rel = path.relative(root, file).replace(/\\/g, "/");
        if (rel === "mobile/src/api/envGuard.ts") continue;
        const src = fs.readFileSync(file, "utf8");
        expect(src).not.toMatch(/SUPABASE_SERVICE_ROLE_KEY/);
        expect(src).not.toContain(PRODUCTION_SUPABASE_PROJECT_REF);
      }
    });

    it("enforces mobile Supabase config isolation", () => {
      expect(() =>
        validateMobileSupabaseConfig({
          supabaseUrl: PRODUCTION_SUPABASE_URL,
          supabaseAnonKey: PROD_ANON_JWT,
          env: { NODE_ENV: "development" },
          isDevFlag: true,
        })
      ).toThrow(/forbidden in development mode/i);

      expect(() =>
        validateMobileSupabaseConfig({
          supabaseUrl: STAGING_SUPABASE_URL,
          supabaseAnonKey: STAGING_SERVICE_JWT,
          env: { EXPO_PUBLIC_ARTHAX_ENV: "staging" },
          isDevFlag: false,
        })
      ).toThrow(/service_role \/ sb_secret key/i);

      expect(() =>
        validateMobileSupabaseConfig({
          supabaseUrl: STAGING_SUPABASE_URL,
          supabaseAnonKey: STAGING_ANON_JWT,
          env: { EXPO_PUBLIC_ARTHAX_ENV: "production" },
          isDevFlag: false,
        })
      ).toThrow(/Staging Supabase project .* must not be used in mobile production/i);

      expect(
        validateMobileSupabaseConfig({
          supabaseUrl: STAGING_SUPABASE_URL,
          supabaseAnonKey: STAGING_ANON_JWT,
          apiBaseUrl: "http://127.0.0.1:3000",
          env: { EXPO_PUBLIC_ARTHAX_ENV: "development" },
          isDevFlag: true,
        })
      ).toBe("development");
    });

    it("extracts project refs and JWT claims accurately without exposing keys", () => {
      expect(extractSupabaseProjectRef(PRODUCTION_SUPABASE_URL)).toBe(PRODUCTION_SUPABASE_PROJECT_REF);
      expect(extractSupabaseProjectRef(STAGING_SUPABASE_URL)).toBe(STAGING_SUPABASE_PROJECT_REF);
      expect(extractSupabaseProjectRef("http://127.0.0.1:54321")).toBeNull();
      expect(inspectSupabaseKeyClaims(PROD_SERVICE_JWT)).toEqual({
        kind: "jwt",
        role: "service_role",
        ref: PRODUCTION_SUPABASE_PROJECT_REF,
      });
    });
  });

  describe("4. CI/CD Migration Workflow & Backup Restore Destination Protection", () => {
    it("enforces staging deployment & verification before production in supabase_migrations.yml", () => {
      const wfPath = path.join(process.cwd(), ".github/workflows/supabase_migrations.yml");
      const wf = fs.readFileSync(wfPath, "utf8");

      expect(wf).toContain("verify-migrations-pglite:");
      expect(wf).toContain("deploy-staging:");
      expect(wf).toContain("environment: staging");
      expect(wf).toContain("scripts/verifyStagingIsolation.ts");
      expect(wf).toContain("environment: production");
      expect(wf).toMatch(/needs:\s*\n\s*-\s*verify-migrations-pglite\s*\n\s*-\s*deploy-staging/);
      expect(wf).toContain("github.event_name != 'pull_request'");
      expect(wf).toContain(`"$SUPABASE_PROJECT_ID" != "${PRODUCTION_SUPABASE_PROJECT_REF}"`);
      expect(wf).toContain(`"$STAGING_REF" = "${PRODUCTION_SUPABASE_PROJECT_REF}"`);
    });

    it("enforces strict restore destination guards across ephemeral, staging, and production targets", () => {
      expect(
        validateRestoreDestination({ targetEnv: "ephemeral", pgHost: "127.0.0.1" })
      ).toEqual({ targetEnv: "ephemeral", host: "127.0.0.1", projectRef: null });

      expect(() =>
        validateRestoreDestination({
          targetEnv: "ephemeral",
          pgHost: `db.${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`,
        })
      ).toThrow(/Refusing ephemeral restore against hosted database host/);

      expect(() =>
        validateRestoreDestination({
          targetEnv: "staging",
          pgHost: `db.${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co`,
          confirmStagingRestore: "YES",
        })
      ).toThrow(/Refusing staging restore targeting production project/);

      expect(() =>
        validateRestoreDestination({
          targetEnv: "staging",
          projectRef: STAGING_SUPABASE_PROJECT_REF,
          confirmStagingRestore: "NO",
        })
      ).toThrow(/CONFIRM_STAGING_RESTORE=YES/);

      expect(
        validateRestoreDestination({
          targetEnv: "staging",
          projectRef: STAGING_SUPABASE_PROJECT_REF,
          confirmStagingRestore: "YES",
        })
      ).toEqual({
        targetEnv: "staging",
        host: "",
        projectRef: STAGING_SUPABASE_PROJECT_REF,
      });

      expect(() =>
        validateRestoreDestination({
          targetEnv: "production",
          projectRef: PRODUCTION_SUPABASE_PROJECT_REF,
          confirmProductionRestore: "YES",
          productionApprovalRef: "",
        })
      ).toThrow(/PRODUCTION_RESTORE_APPROVAL_ID/);

      expect(() =>
        validateRestoreDestination({
          targetEnv: "production",
          projectRef: STAGING_SUPABASE_PROJECT_REF,
          confirmProductionRestore: "YES",
          productionApprovalRef: "INC-2026-001",
        })
      ).toThrow(/cannot target staging project/);

      const verifyRestoreSh = fs.readFileSync(
        path.join(process.cwd(), "scripts/verifyBackupRestore.sh"),
        "utf8"
      );
      expect(verifyRestoreSh).toContain("validateRestoreTarget.mjs");
      expect(verifyRestoreSh).toContain("--target-env ephemeral");
    });
  });
});
