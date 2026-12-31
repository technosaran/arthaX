#!/usr/bin/env node
/**
 * Mobile Unit & Security Contract Test Runner (zero external test-runner deps).
 * Compiles mobile/src/*.ts modules into an isolated OS temp directory via mobile's
 * TypeScript compiler and runs Node's built-in test assertions.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, '..');
const require = createRequire(path.join(mobileRoot, 'package.json'));
const ts = require('typescript');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arthax-mobile-tests-'));

function compileTargets(relPaths) {
  const srcRoot = path.join(mobileRoot, 'src');
  for (const rel of relPaths) {
    const fullPath = path.join(mobileRoot, rel);
    const relFromSrc = path.relative(srcRoot, fullPath).replace(/\.tsx?$/, '.js');
    const outPath = path.join(outDir, relFromSrc);
    const source = fs.readFileSync(fullPath, 'utf8');
    const result = ts.transpileModule(source, {
      fileName: fullPath,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
        jsx: ts.JsxEmit.ReactJSX,
      },
      reportDiagnostics: true,
    });
    if (result.diagnostics && result.diagnostics.length > 0) {
      const formatted = result.diagnostics
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
        .join('\n');
      throw new Error(`TypeScript transpile error in ${rel}:\n${formatted}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, result.outputText, 'utf8');
  }
}

function loadCompiled(relJs) {
  return require(path.join(outDir, relJs));
}

try {
  compileTargets([
    'src/api/envGuard.ts',
    'src/api/webApiClientCore.ts',
    'src/engine/money.ts',
    'src/engine/afceCore.ts',
    'src/types/index.ts',
  ]);

  const envGuard = loadCompiled('api/envGuard.js');
  const webApiCore = loadCompiled('api/webApiClientCore.js');
  const money = loadCompiled('engine/money.js');
  const afceCore = loadCompiled('engine/afceCore.js');

  let passed = 0;
  async function runCase(name, fn) {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  }

  await runCase('envGuard rejects service_role keys, staging in prod, prod in dev, and HTTP remote APIs', () => {
    assert.throws(
      () =>
        envGuard.validateMobileSupabaseConfig({
          supabaseUrl: 'https://vpqsjvnfiilxxqpnfbqb.supabase.co',
          supabaseAnonKey: 'sb_secret_' + 'not_allowed_in_mobile',
          env: { EXPO_PUBLIC_ARTHAX_ENV: 'staging', NODE_ENV: 'development' },
        }),
      /service_role/i
    );

    assert.throws(
      () =>
        envGuard.validateMobileSupabaseConfig({
          supabaseUrl: 'https://fvpfzbuoizzjwgekuhot.supabase.co',
          supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsInJlZiI6ImZ2cGZ6YnVvaXp6andnZWt1aG90In0.sig',
          env: { EXPO_PUBLIC_ARTHAX_ENV: 'development', NODE_ENV: 'development' },
        }),
      /forbidden in development/i
    );

    assert.throws(
      () =>
        envGuard.validateMobileSupabaseConfig({
          supabaseUrl: 'https://vpqsjvnfiilxxqpnfbqb.supabase.co',
          supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsInJlZiI6InZwcXNqdm5maWlseHhxcG5mYnFiIn0.sig',
          env: { EXPO_PUBLIC_ARTHAX_ENV: 'production', NODE_ENV: 'production' },
        }),
      /must not be used in mobile production/i
    );

    assert.throws(
      () => envGuard.validateMobileApiUrl('http://api.example.com', { EXPO_PUBLIC_ARTHAX_ENV: 'production' }),
      /HTTPS/i
    );
  });

  await runCase('webApiClientCore covers analytics, paginated tx, notifications, reconciliation, security, and forecast BFF parity', async () => {
    const calls = [];
    const client = webApiCore.createWebApiClient({
      baseUrl: 'https://arthax.vercel.app',
      getAccessToken: async () => 'jwt-mobile-test',
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init?.method || 'GET', headers: init?.headers || {} });
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { ok: true } }),
        };
      },
    });

    await client.fetchAnalyticsSummary('2026-12');
    await client.fetchPaginatedTransactions({ type: 'all', limit: 100, cursor: 'c1' });
    await client.fetchReconciliationIssues();
    await client.updateReconciliationIssue('iss-1', 'RESOLVE');
    await client.fetchInAppNotifications();
    await client.updateInAppNotification({ markAllRead: true });
    await client.fetchSecurityStatus();
    await client.revokeOtherSessions();
    await client.fetchWealthForecast({ current_net_worth: 500000, monthly_surplus: 25000, horizon_years: 10 });
    await client.fetchForexPositions(true);
    await client.fetchForexRates(['USD/INR', 'EUR/USD']);

    assert.equal(calls.length, 11);
    assert.match(calls[0].url, /\/api\/v1\/analytics\?month=2026-12$/);
    assert.match(calls[1].url, /\/api\/v1\/transactions\?type=all&limit=100&cursor=c1$/);
    assert.equal(calls[3].method, 'POST');
    assert.match(calls[3].headers['X-Idempotency-Key'], /^mobile-recon-resolve-/);
    assert.equal(calls[5].method, 'PATCH');
    assert.match(calls[7].url, /\/api\/v1\/security\/sessions\/revoke$/);
    assert.match(calls[8].url, /\/api\/v1\/calculations\/wealth-forecast$/);
    assert.match(calls[9].url, /\/api\/v1\/forex\/positions\?refresh=true$/);
    assert.match(calls[10].url, /\/api\/v1\/forex\/rates\?pairs=USD%2FINR%2CEUR%2FUSD$/);
  });

  await runCase('money & afceCore enforce integer-paise precision and net worth liability/overdraft math', () => {
    assert.equal(money.addMoney(0.1, 0.2), 0.3);
    assert.equal(money.fromCents(money.toCents('1.005')), 1.01);
    assert.equal(money.fromCents(money.toCents('-1.005')), -1.01);

    const nw = afceCore.calculateNetWorth(
      [
        {
          id: 'a1',
          user_id: 'u1',
          name: 'HDFC',
          institution: 'HDFC',
          type: 'SAVINGS',
          current_balance: 100000,
          currency: 'INR',
          is_active: true,
          updated_at: '2026-12-29',
        },
        {
          id: 'c1',
          user_id: 'u1',
          name: 'Card',
          institution: 'Axis',
          type: 'CREDIT_CARD',
          current_balance: 25000,
          currency: 'INR',
          is_active: true,
          updated_at: '2026-12-29',
        },
      ],
      [],
      [],
      [],
      []
    );
    assert.equal(nw.totalAssets, 100000);
    assert.equal(nw.totalLiabilities, 25000);
    assert.equal(nw.netWorth, 75000);
  });

  await runCase('supabase.ts & AuthContext.tsx preserve SecureStore fail-closed & AppState session recovery contracts', () => {
    const supabaseSrc = fs.readFileSync(path.join(mobileRoot, 'src/api/supabase.ts'), 'utf8');
    const authCtxSrc = fs.readFileSync(path.join(mobileRoot, 'src/context/AuthContext.tsx'), 'utf8');
    assert.match(supabaseSrc, /expo-secure-store is required outside test runtimes/);
    assert.match(supabaseSrc, /SECURE_CHUNK_SIZE\s*=\s*1800/);
    assert.match(authCtxSrc, /AppState\.addEventListener\('change'/);
    assert.match(authCtxSrc, /refreshSession/);
    assert.match(authCtxSrc, /sessionExpiredNotice/);
  });

  console.log(`\nMobile test suite passed (${passed}/${passed} test groups).`);
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
