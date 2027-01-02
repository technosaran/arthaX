import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import ts from "typescript";

const DIRECT_SUPABASE_COMPONENT_ALLOWLIST = new Set([
  "src/components/AccountsSection.tsx",
  "src/components/BankFixedDepositsPanel.tsx",
  "src/components/BondsSection.tsx",
  "src/components/BudgetsSection.tsx",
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

const DIRECT_SUPABASE_QUERY_ALLOWLIST = new Set<string>([]);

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

/**
 * Extracts static ES imports, re-exports (`export * from` / `export { ... } from`),
 * dynamic `import("...")`, and CommonJS `require("...")` using the real TypeScript Compiler AST.
 */
export function extractAstModuleSpecifiers(filePath: string, sourceText: string): string[] {
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const specifiers: string[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const arg0 = node.arguments[0];
        if (ts.isStringLiteralLike(arg0)) specifiers.push(arg0.text);
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length >= 1
      ) {
        const arg0 = node.arguments[0];
        if (ts.isStringLiteralLike(arg0)) specifiers.push(arg0.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return specifiers;
}

export function detectGraphCycles(edges: Map<string, string[]>): string[] {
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
  return cycles;
}

describe("Architecture Dependency Boundaries & Compiler-AST Cycle Guard", () => {
  it("enforces zero circular imports (static, dynamic import(), require(), re-exports) and zero upward layer violations in src/", () => {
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
      const specifiers = extractAstModuleSpecifiers(file, content);
      const targets: string[] = [];

      for (const spec of specifiers) {
        const toRel = resolveImport(file, spec);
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
        if (fromRel.startsWith("src/utils/gmail/") && toRel === "src/utils/gmail.ts") {
          violations.push(`${fromRel} -> ${toRel} (extracted gmail submodule cannot depend back on facade)`);
        }
        if (fromRel.startsWith("src/lib/backend/telegram/") && toRel === "src/app/api/webhooks/telegram/route.ts") {
          violations.push(`${fromRel} -> ${toRel} (extracted telegram handler cannot import webhook route)`);
        }
        if (fromRel.startsWith("src/components/") && toRel === "src/utils/supabase/client.ts") {
          directSupabaseComponents.push(fromRel);
        }
      }
      edges.set(fromRel, Array.from(new Set(targets)));
    }

    const cycles = detectGraphCycles(edges);
    expect(cycles).toEqual([]);
    expect(violations).toEqual([]);

    const unapprovedDirectSupabase = Array.from(new Set(directSupabaseComponents)).filter(
      (p) => !DIRECT_SUPABASE_COMPONENT_ALLOWLIST.has(p)
    );
    expect(unapprovedDirectSupabase).toEqual([]);

    const unapprovedDirectSupabaseQueries = Array.from(new Set(directSupabaseComponents)).filter((p) => {
      if (DIRECT_SUPABASE_QUERY_ALLOWLIST.has(p)) return false;
      const src = fs.readFileSync(path.resolve(process.cwd(), p), "utf8");
      return /(?<!Array)\.from\(|\.rpc\(/.test(src);
    });
    expect(unapprovedDirectSupabaseQueries).toEqual([]);
  });

  it("detects dynamic import(), CommonJS require(), and re-export cycles via TypeScript AST", () => {
    const specsA = extractAstModuleSpecifiers(
      "a.ts",
      `export { foo } from "./b";
       async function load() { return await import("./c"); }
       const d = require("./d");
       // commented: import("./ignored")`
    );
    expect(specsA).toEqual(["./b", "./c", "./d"]);

    const syntheticCycles = detectGraphCycles(
      new Map([
        ["src/utils/a.ts", ["src/utils/b.ts"]],
        ["src/utils/b.ts", ["src/utils/a.ts"]],
      ])
    );
    expect(syntheticCycles).toHaveLength(1);
    expect(syntheticCycles[0]).toContain("src/utils/a.ts -> src/utils/b.ts -> src/utils/a.ts");
  });

  it("enforces module size ceilings on extracted Gmail, Telegram, and Settings submodules", () => {
    const subDirs = [
      "src/utils/gmail",
      "src/lib/backend/telegram",
      "src/components/settings",
    ];
    const oversized: string[] = [];
    for (const dir of subDirs) {
      const absDir = path.resolve(process.cwd(), dir);
      if (!fs.existsSync(absDir)) continue;
      for (const file of collectTsFiles(absDir)) {
        const lineCount = fs.readFileSync(file, "utf8").split(/\r?\n/).length;
        if (lineCount > 850) {
          oversized.push(`${path.relative(process.cwd(), file).replace(/\\/g, "/")} (${lineCount} lines)`);
        }
      }
    }
    expect(oversized).toEqual([]);
  });
});
