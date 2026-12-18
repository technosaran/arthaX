import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const DIRECT_SUPABASE_COMPONENT_ALLOWLIST = new Set([
  "src/components/AccountAdjustModal.tsx",
  "src/components/AccountsSection.tsx",
  "src/components/BondsSection.tsx",
  "src/components/BudgetsSection.tsx",
  "src/components/CommandPalette.tsx",
  "src/components/DashboardSection.tsx",
  "src/components/EmailAlertsCard.tsx",
  "src/components/EmailStatementStatusBanner.tsx",
  "src/components/ExpensesSection.tsx",
  "src/components/FamilySection.tsx",
  "src/components/FnoSection.tsx",
  "src/components/GoalsSection.tsx",
  "src/components/GoldSilverSection.tsx",
  "src/components/IncomeSection.tsx",
  "src/components/LedgerSection.tsx",
  "src/components/McpIntegrationCard.tsx",
  "src/components/MutualFundsSection.tsx",
  "src/components/SettingsSection.tsx",
  "src/components/StocksSection.tsx",
  "src/components/TopNav.tsx",
]);

function collectTsFiles(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectTsFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Architecture Dependency Boundaries & Cycle Guard", () => {
  it("enforces zero circular imports and zero upward layer violations in src/", () => {
    const srcRoot = path.resolve(process.cwd(), "src");
    const files = collectTsFiles(srcRoot);
    const byRel = new Set(files.map((f) => path.relative(process.cwd(), f).replace(/\\/g, "/")));

    const resolveImport = (fromFile: string, spec: string): string | null => {
      let base: string;
      if (spec.startsWith("@/")) {
        base = path.join(srcRoot, spec.slice(2));
      } else if (spec.startsWith(".")) {
        base = path.resolve(path.dirname(fromFile), spec);
      } else {
        return null;
      }
      for (const cand of [
        `${base}.ts`,
        `${base}.tsx`,
        path.join(base, "index.ts"),
        path.join(base, "index.tsx"),
        base,
      ]) {
        const rel = path.relative(process.cwd(), cand).replace(/\\/g, "/");
        if (byRel.has(rel)) return rel;
      }
      return null;
    };

    const edges = new Map<string, string[]>();
    const violations: string[] = [];
    const directSupabaseComponents: string[] = [];

    for (const file of files) {
      const fromRel = path.relative(process.cwd(), file).replace(/\\/g, "/");
      const content = fs.readFileSync(file, "utf8");
      const importRe = /(?:import|from)\s+['"]([^'"]+)['"]/g;
      const targets: string[] = [];
      let match: RegExpExecArray | null;
      while ((match = importRe.exec(content))) {
        const toRel = resolveImport(file, match[1]);
        if (!toRel) continue;
        targets.push(toRel);

        if ((fromRel.startsWith("src/lib/") || fromRel.startsWith("src/utils/")) && toRel.startsWith("src/components/")) {
          violations.push(`${fromRel} -> ${toRel} (domain/util cannot import UI component)`);
        }
        if ((fromRel.startsWith("src/lib/") || fromRel.startsWith("src/utils/")) && toRel.startsWith("src/app/")) {
          violations.push(`${fromRel} -> ${toRel} (domain/util cannot import App Router route)`);
        }
        if (fromRel.startsWith("src/components/") && (toRel.startsWith("src/lib/backend/") || toRel.startsWith("src/app/api/"))) {
          violations.push(`${fromRel} -> ${toRel} (UI component cannot import server backend module)`);
        }
        if (fromRel.startsWith("src/components/") && toRel === "src/utils/supabase/client.ts") {
          directSupabaseComponents.push(fromRel);
        }
      }
      edges.set(fromRel, Array.from(new Set(targets)));
    }

    const state = new Map<string, number>();
    const stack: string[] = [];
    const cycles: string[] = [];
    const dfs = (u: string) => {
      state.set(u, 1);
      stack.push(u);
      for (const v of edges.get(u) || []) {
        if (state.get(v) === 1) {
          const idx = stack.indexOf(v);
          cycles.push(stack.slice(idx).concat(v).join(" -> "));
        } else if (!state.get(v)) {
          dfs(v);
        }
      }
      stack.pop();
      state.set(u, 2);
    };
    for (const u of edges.keys()) {
      if (!state.get(u)) dfs(u);
    }

    expect(cycles).toEqual([]);
    expect(violations).toEqual([]);

    const unapprovedDirectSupabase = Array.from(new Set(directSupabaseComponents)).filter(
      (p) => !DIRECT_SUPABASE_COMPONENT_ALLOWLIST.has(p)
    );
    expect(unapprovedDirectSupabase).toEqual([]);
  });
});
