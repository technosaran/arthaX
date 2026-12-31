import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("Gitleaks Config & Tracked-File Secret Scan Regression", () => {
  it("keeps Gitleaks enabled with narrow exact-match synthetic test fixture allowlists only", () => {
    const gitleaksToml = fs.readFileSync(path.resolve(process.cwd(), ".gitleaks.toml"), "utf8");

    // Must extend default rules and never disable Gitleaks or broadly skip src/tests/calculation_engine
    expect(gitleaksToml).toContain("useDefault = true");
    expect(gitleaksToml).not.toMatch(/\bsrc\//);
    expect(gitleaksToml).not.toMatch(/\btests\//);
    expect(gitleaksToml).not.toMatch(/\bcalculation_engine\//);

    // Narrow exact-match synthetic fixtures for 0dce91c8dba1c4570ea7887a9a188e20731dd4e2 & a8587d614895f53040ada0288f56545c2c7051c6
    expect(gitleaksToml).toContain("test-internal-key-evolution-2027");
    expect(gitleaksToml).toContain("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(gitleaksToml).toContain("test-delegation-secret-32chars-valid");
  });

  it("keeps CI tracked-file secret scan active and passes across all git-tracked files", () => {
    const ciYml = fs.readFileSync(path.resolve(process.cwd(), ".github/workflows/ci.yml"), "utf8");
    expect(ciYml).toContain("Run Gitleaks Secret & History Scan");
    expect(ciYml).toContain("Run Secret Scan on Tracked Files");

    const trackedFiles = execFileSync("git", ["ls-files"], { encoding: "utf8" })
      .split(/\r?\n/)
      .filter(Boolean);

    const skipFiles = new Set([".env.example", "package-lock.json", "mobile/package-lock.json"]);
    const allowlistedSubstrings = [
      "https://mock-redis.upstash.io",
      "https://example.upstash.io",
      "https://prod.upstash.io",
      "YOUR_SUPABASE_SERVICE_ROLE_KEY",
      "e2e-service-role-key-for-playwright",
      "e2e-service-role-key-placeholder",
      "service-role-key-that-must-not-decrypt-in-prod",
      "service-role-key-that-must-never-be-used",
      "supabase-service-role-key-never-used-as-oauth-secret",
      "super-secret-db-service-role-key",
      "eyJhbGciOiJIUzI1NiJ9.payloadpayload.sig123",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1IjoiMSJ9.abcdef",
      "eyJhbGciOiJIUzI1NiJ9.corrupted.signature",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.abc123xyz",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.db-super-key",
      "test-service-role-key-for-unit-tests-only",
      "test-encryption-master-key-must-be-at-least-32-chars",
      "super-secret-cron-token",
      "cron-secret-value-long-enough",
      "secure-cron-secret-",
      "cron-health-secret-",
      "super-strong-cron-secret-value-",
      "your-cron-secret",
      "dedicated-cron-secret-",
      "e2e-master-encryption-key-min-32-chars",
      "master-key-that-should-not-be-reused",
    ];
    const patterns: Record<string, RegExp> = {
      private_key: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
      google_api_key: /\bAIza[0-9A-Za-z_-]{35}\b/,
      stripe_live_key: /\bsk_live_[0-9a-zA-Z]{24,}\b/,
      github_token: /\bgh[pousr]_[0-9A-Za-z]{36,}\b/,
      supabase_pat: /\bsbp_[0-9a-f]{40}\b/,
      supabase_secret_key: /\bsb_secret_[0-9A-Za-z_-]{20,}\b/,
      jwt_token: /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/,
      aws_access_key: /\bAKIA[0-9A-Z]{16}\b/,
      slack_token: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
      telegram_bot_token: /\b[0-9]{8,11}:AA[A-Za-z0-9_-]{33}\b/,
      resend_api_key: /\bre_[0-9A-Za-z]{20,}\b/,
    };

    const hits: Array<{ file: string; line: number; rule: string }> = [];
    for (const rel of trackedFiles) {
      if (skipFiles.has(rel)) continue;
      if (!fs.existsSync(rel) || fs.statSync(rel).isDirectory()) continue;
      const text = fs.readFileSync(rel, "utf8");
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (allowlistedSubstrings.some((s) => line.includes(s))) continue;
        for (const [rule, rx] of Object.entries(patterns)) {
          if (rx.test(line)) {
            hits.push({ file: rel, line: i + 1, rule });
          }
        }
      }
    }

    expect(hits).toEqual([]);
  });
});
