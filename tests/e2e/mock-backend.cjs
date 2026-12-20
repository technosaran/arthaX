/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const http = require("node:http");
const crypto = require("node:crypto");

const DEFAULT_E2E_PORT = 4199;
const DEFAULT_USER_ID = "11111111-1111-4111-8111-111111111111";
const DEFAULT_CASH_ACCOUNT_ID = "00000000-0000-0000-0000-000000000001";
const DEFAULT_JWT_SECRET = "arthax-e2e-test-jwt-secret-key-2026-deterministic";

function generateEs256KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = publicKey.export({ format: "jwk" });
  publicJwk.kid = "arthax-e2e-es256-k1";
  publicJwk.use = "sig";
  publicJwk.alg = "ES256";
  return { publicJwk, privateKey };
}

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function createJwt(payload, keyPair, jwtSecret) {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    iss: "http://127.0.0.1",
    aud: "authenticated",
    role: "authenticated",
    iat: nowSec,
    exp: nowSec + 3600,
    ...payload,
  };

  if (keyPair && keyPair.privateKey) {
    const headerB64 = b64urlJson({ alg: "ES256", typ: "JWT", kid: keyPair.publicJwk.kid });
    const payloadB64 = b64urlJson(fullPayload);
    const sig = crypto.sign(
      "sha256",
      Buffer.from(`${headerB64}.${payloadB64}`, "utf8"),
      { key: keyPair.privateKey, dsaEncoding: "ieee-p1363" }
    );
    return `${headerB64}.${payloadB64}.${sig.toString("base64url")}`;
  }

  const headerB64 = b64urlJson({ alg: "HS256", typ: "JWT" });
  const payloadB64 = b64urlJson(fullPayload);
  const sig = crypto
    .createHmac("sha256", jwtSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest("base64url");
  return `${headerB64}.${payloadB64}.${sig}`;
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function getCurrentMonthIso() {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function getIstDateIso(dayOffset = 0) {
  const now = new Date(Date.now() + dayOffset * 86400 * 1000);
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const d = String(ist.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function createInitialDbState() {
  const curMonth = getCurrentMonthIso();
  const todayIso = getIstDateIso(0);
  const d02 = `${curMonth}-02`;
  const d05 = `${curMonth}-05`;

  return {
    users: new Map(),
    sessions: new Map(),
    redisStore: new Map(),
    idempotencyKeys: new Map(),
    tables: {
      user_settings: [],
      accounts: [],
      income: [],
      expenses: [],
      transfers: [],
      budgets: [],
      bank_statements: [],
      canonical_transactions: [],
      stock_holdings: [],
      stock_transactions: [],
      mutual_fund_holdings: [],
      mutual_fund_transactions: [],
      bond_holdings: [],
      bond_transactions: [],
      bullion_holdings: [],
      bullion_transactions: [],
      crypto_holdings: [],
      crypto_trades: [],
      fno_positions: [],
      fno_executions: [],
      fno_trades: [],
      real_estate_properties: [],
      insurance_policies: [],
      retirement_accounts: [],
      reconciliation_issues: [],
      transaction_revisions: [],
      cron_execution_locks: [],
      family_members: [],
      family_goals: [],
      family_responsibilities: [],
      family_emergency_vault: [],
      recurring_rules: [],
      recurring_rule_executions: [],
      user_classification_rules: [],
      statement_password_hints: [],
      statement_attachment_jobs: [],
      investment_statements: [],
      automation_jobs: [],
      gmail_integrations: [],
      zerodha_integrations: [],
      binance_integrations: [],
      net_worth_snapshots: [],
      financial_audit_logs: [],
      calculation_audit_logs: [],
      oauth_state_nonces: [],
      job_outbox: [],
    },
    meta: { curMonth, todayIso, d02, d05 },
  };
}

function seedUserWorkspace(state, userRecord, options = {}) {
  const userId = userRecord.id;
  const curMonth = getCurrentMonthIso();
  const d02 = `${curMonth}-02`;
  const d05 = `${curMonth}-05`;

  const existingSettings = state.tables.user_settings.find((r) => r.id === userId);
  if (!existingSettings) {
    state.tables.user_settings.push({
      id: userId,
      name: userRecord.user_metadata?.full_name || "ArthaX E2E User",
      theme: "dark",
      telegram_chat_id: null,
      telegram_username: null,
      telegram_link_token: null,
      tax_rule_overrides: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
  }

  // Always guarantee Cash in Hand exists for a new workspace
  if (!state.tables.accounts.some((a) => a.user_id === userId && a.last_four === "CASH")) {
    state.tables.accounts.push({
      id: userId === DEFAULT_USER_ID ? DEFAULT_CASH_ACCOUNT_ID : crypto.randomUUID(),
      user_id: userId,
      name: "Cash in Hand",
      type: "Liquid Cash",
      classification: "asset",
      balance: options.seedSampleData ? 12000 : 0,
      last_four: "CASH",
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
  }

  if (!options.seedSampleData) return;

  const hdfcId = "22222222-2222-4222-8222-222222222221";
  const iciciCardId = "22222222-2222-4222-8222-222222222222";
  const zerodhaAccId = "22222222-2222-4222-8222-222222222223";

  state.tables.accounts.push(
    {
      id: hdfcId,
      user_id: userId,
      name: "HDFC Bank",
      type: "Savings Account",
      classification: "asset",
      balance: 250000,
      last_four: "4821",
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    {
      id: iciciCardId,
      user_id: userId,
      name: "ICICI Sapphiro Credit Card",
      type: "Credit Card",
      classification: "liability",
      balance: 25000,
      last_four: "9104",
      credit_limit: 250000,
      billing_cycle_day: 20,
      payment_due_day: 5,
      reward_points: 4200,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    {
      id: zerodhaAccId,
      user_id: userId,
      name: "Zerodha Trading & Demat",
      type: "INVESTMENT",
      classification: "asset",
      balance: 18500,
      last_four: "E2E001",
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
  );

  // Seed deterministic current-month income & expenses:
  // Total Income = 150,000; Total Expense = 20,000 (12,000 + 8,000); Excluded = 50,000 (must not enter totalExpense)
  // Net Savings = 130,000
  state.tables.income.push({
    id: "33333333-3333-4333-8333-333333333301",
    user_id: userId,
    title: "Monthly Salary Credit",
    amount: 150000,
    category: "Salary",
    frequency: "Monthly",
    account_id: hdfcId,
    received_date: `${curMonth}-01`,
    notes: "Payroll NEFT",
    tags: [],
    created_at: new Date().toISOString(),
  });

  state.tables.expenses.push(
    {
      id: "44444444-4444-4444-8444-444444444401",
      user_id: userId,
      title: "DMart Monthly Groceries",
      amount: 12000,
      category: "Groceries & Essentials",
      account_id: hdfcId,
      expense_date: d02,
      notes: "Household groceries",
      tags: [],
      created_at: new Date().toISOString(),
    },
    {
      id: "44444444-4444-4444-8444-444444444402",
      user_id: userId,
      title: "Swiggy & Dining",
      amount: 8000,
      category: "Food & Dining",
      account_id: iciciCardId,
      expense_date: d05,
      notes: "Dining spend",
      tags: [],
      created_at: new Date().toISOString(),
    },
    {
      id: "44444444-4444-4444-8444-444444444403",
      user_id: userId,
      title: "Refundable Security Deposit",
      amount: 50000,
      category: "Housing & Rent",
      account_id: hdfcId,
      expense_date: d05,
      notes: "Excluded deposit",
      tags: ["ax_exclude_cashflow:1"],
      created_at: new Date().toISOString(),
    }
  );

  state.tables.budgets.push(
    {
      id: "55555555-5555-4555-8555-555555555501",
      user_id: userId,
      category: "Groceries & Essentials",
      amount: 20000,
      period: "monthly",
      month_year: curMonth,
      alert_threshold: 80,
      created_at: new Date().toISOString(),
    },
    {
      id: "55555555-5555-4555-8555-555555555502",
      user_id: userId,
      category: "Food & Dining",
      amount: 10000,
      period: "monthly",
      month_year: curMonth,
      alert_threshold: 80,
      created_at: new Date().toISOString(),
    }
  );

  state.tables.stock_holdings.push({
    id: "66666666-6666-4666-8666-666666666601",
    user_id: userId,
    symbol: "INFY",
    exchange: "NSE",
    isin: "INE009A01021",
    demat_account: "DEFAULT",
    source: "manual",
    company_name: "Infosys Ltd",
    sector: "IT",
    quantity: 10,
    avg_buy_price: 1450,
    account_id: zerodhaAccId,
    currency: "INR",
    notes: "Long term holding",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  state.tables.zerodha_integrations.push({
    id: "77777777-7777-4777-8777-777777777701",
    user_id: userId,
    api_key: "e2e_kite_api_key",
    api_secret: "e2e_kite_api_secret",
    access_token: "e2e_kite_access_token",
    public_token: "e2e_kite_public_token",
    request_token: null,
    token_generated_at: new Date().toISOString(),
    user_profile: {
      client_id: "E2E001",
      user_name: "ArthaX E2E Trader",
      email: userRecord.email,
      broker: "ZERODHA",
    },
    last_sync_at: new Date().toISOString(),
    last_sync_status: "SUCCESS",
    last_sync_error: null,
    last_sync_summary: { stocks_synced: 1, fno_synced: 0, mf_synced: 0, wallet_balance: 18500 },
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  state.tables.net_worth_snapshots.push(
    {
      id: "88888888-8888-4888-8888-888888888801",
      user_id: userId,
      snapshot_date: getIstDateIso(-2),
      total_assets: 290000,
      total_liabilities: 25000,
      net_worth: 265000,
      currency: "INR",
    },
    {
      id: "88888888-8888-4888-8888-888888888802",
      user_id: userId,
      snapshot_date: getIstDateIso(-1),
      total_assets: 294500,
      total_liabilities: 25000,
      net_worth: 269500,
      currency: "INR",
    }
  );
}

function seedPrimaryUser(state) {
  const email = "e2e.primary@arthax.test";
  const userRecord = {
    id: DEFAULT_USER_ID,
    aud: "authenticated",
    role: "authenticated",
    email,
    password: "E2ePassword!2026",
    email_confirmed_at: new Date().toISOString(),
    confirmed_at: new Date().toISOString(),
    phone: "",
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: { full_name: "ArthaX Primary", name: "ArthaX Primary" },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  state.users.set(email, userRecord);
  seedUserWorkspace(state, userRecord, { seedSampleData: true });
}

function parsePostgrestFilterValue(rawVal) {
  if (rawVal === "null") return null;
  if (rawVal === "true") return true;
  if (rawVal === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(rawVal)) return Number(rawVal);
  return rawVal;
}

function evaluatePostgrestCondition(row, col, expr) {
  const raw = String(expr || "");
  if (raw.startsWith("eq.")) {
    const target = parsePostgrestFilterValue(raw.slice(3));
    return row[col] === target || String(row[col] ?? "") === String(target ?? "");
  }
  if (raw.startsWith("neq.")) {
    const target = parsePostgrestFilterValue(raw.slice(4));
    return row[col] !== target && String(row[col] ?? "") !== String(target ?? "");
  }
  if (raw.startsWith("gte.")) {
    const target = raw.slice(4);
    return String(row[col] ?? "") >= target;
  }
  if (raw.startsWith("gt.")) {
    const target = raw.slice(3);
    return String(row[col] ?? "") > target;
  }
  if (raw.startsWith("lte.")) {
    const target = raw.slice(4);
    return String(row[col] ?? "") <= target;
  }
  if (raw.startsWith("lt.")) {
    const target = raw.slice(3);
    return String(row[col] ?? "") < target;
  }
  if (raw.startsWith("is.")) {
    const target = raw.slice(3).toLowerCase();
    if (target === "null") return row[col] === null || row[col] === undefined;
    if (target === "true") return row[col] === true;
    if (target === "false") return row[col] === false;
  }
  if (raw.startsWith("ilike.")) {
    const pattern = raw.slice(6).replace(/%/g, ".*").replace(/_/g, ".");
    return new RegExp(`^${pattern}$`, "i").test(String(row[col] ?? ""));
  }
  if (raw.startsWith("like.")) {
    const pattern = raw.slice(5).replace(/%/g, ".*").replace(/_/g, ".");
    return new RegExp(`^${pattern}$`).test(String(row[col] ?? ""));
  }
  if (raw.startsWith("in.(") && raw.endsWith(")")) {
    const items = raw
      .slice(4, -1)
      .split(",")
      .map((s) => s.trim().replace(/^"|"$/g, ""));
    return items.includes(String(row[col] ?? ""));
  }
  return true;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function evaluateOrGroup(row, orExpr) {
  const inner = orExpr.startsWith("(") && orExpr.endsWith(")") ? orExpr.slice(1, -1) : orExpr;
  const clauses = splitTopLevelCommas(inner);
  return clauses.some((clause) => {
    if (clause.startsWith("and(") && clause.endsWith(")")) {
      const subClauses = splitTopLevelCommas(clause.slice(4, -1));
      return subClauses.every((sub) => {
        const dotIdx = sub.indexOf(".");
        if (dotIdx === -1) return true;
        return evaluatePostgrestCondition(row, sub.slice(0, dotIdx), sub.slice(dotIdx + 1));
      });
    }
    const dotIdx = clause.indexOf(".");
    if (dotIdx === -1) return true;
    return evaluatePostgrestCondition(row, clause.slice(0, dotIdx), clause.slice(dotIdx + 1));
  });
}

function applyPostgrestQuery(rows, searchParams, state) {
  let result = rows.map((r) => ({ ...r }));

  for (const [key, val] of searchParams.entries()) {
    if (["select", "order", "limit", "offset", "on_conflict"].includes(key)) continue;
    if (key === "or") {
      result = result.filter((row) => evaluateOrGroup(row, val));
      continue;
    }
    if (key === "and") {
      const inner = val.startsWith("(") && val.endsWith(")") ? val.slice(1, -1) : val;
      for (const clause of splitTopLevelCommas(inner)) {
        const dotIdx = clause.indexOf(".");
        if (dotIdx !== -1) {
          result = result.filter((row) =>
            evaluatePostgrestCondition(row, clause.slice(0, dotIdx), clause.slice(dotIdx + 1))
          );
        }
      }
      continue;
    }
    result = result.filter((row) => evaluatePostgrestCondition(row, key, val));
  }

  const totalCount = result.length;

  const orderParam = searchParams.get("order");
  if (orderParam) {
    const orders = orderParam.split(",").map((part) => {
      const [col, dir] = part.trim().split(".");
      return { col, desc: dir === "desc" };
    });
    result.sort((a, b) => {
      for (const o of orders) {
        const av = a[o.col];
        const bv = b[o.col];
        if (av === bv) continue;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        const cmp = String(av).localeCompare(String(bv), undefined, { numeric: true });
        if (cmp !== 0) return o.desc ? -cmp : cmp;
      }
      return 0;
    });
  }

  const selectParam = searchParams.get("select") || "*";
  if (selectParam.includes("account:accounts(")) {
    const accMap = new Map(state.tables.accounts.map((a) => [a.id, a]));
    result = result.map((row) => ({
      ...row,
      account: row.account_id ? accMap.get(row.account_id) || null : null,
    }));
  }

  const offset = Number(searchParams.get("offset") || 0);
  if (Number.isFinite(offset) && offset > 0) {
    result = result.slice(offset);
  }
  const limit = searchParams.get("limit");
  if (limit !== null && Number.isFinite(Number(limit))) {
    result = result.slice(0, Math.max(0, Number(limit)));
  }

  return { rows: result, totalCount };
}

function parseStatementCsvTransactions(csvText, fallbackDate) {
  const lines = String(csvText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    return {
      transactions: [],
      openingBalance: 0,
      closingBalance: 0,
      totalCredits: 0,
      totalDebits: 0,
      periodStart: fallbackDate,
      periodEnd: fallbackDate,
    };
  }

  const txs = [];
  let totalCredits = 0;
  let totalDebits = 0;
  let firstClosing = 0;
  let lastClosing = 0;

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim());
    if (cols.length < 6) continue;
    const rawDate = cols[0];
    const isoDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : fallbackDate;
    const narration = cols[1] || "Statement Entry";
    const refNo = cols[2] || `REF-${i}`;
    const withdrawal = parseFloat(cols[4] || "0") || 0;
    const deposit = parseFloat(cols[5] || "0") || 0;
    const closing = parseFloat(cols[6] || "0") || 0;

    if (i === 1) {
      firstClosing = closing;
    }
    lastClosing = closing;

    if (withdrawal > 0) {
      totalDebits = Number((totalDebits + withdrawal).toFixed(2));
      const isSwiggy = narration.toLowerCase().includes("swiggy");
      txs.push({
        amount: withdrawal,
        transaction_date: isoDate,
        value_date: isoDate,
        direction: "DEBIT",
        original_narration: narration,
        normalized_narration: isSwiggy ? "Swiggy Food Order" : narration,
        transaction_reference: refNo,
        merchant_name: isSwiggy ? "Swiggy" : narration,
        channel: narration.toUpperCase().includes("UPI") ? "UPI" : "OTHER",
        category: isSwiggy ? "Food & Dining" : "Other & Contingency",
        transaction_type: "EXPENSE",
        classification_confidence: 0.96,
        is_transfer: false,
        tags: [],
      });
    } else if (deposit > 0) {
      totalCredits = Number((totalCredits + deposit).toFixed(2));
      txs.push({
        amount: deposit,
        transaction_date: isoDate,
        value_date: isoDate,
        direction: "CREDIT",
        original_narration: narration,
        normalized_narration: narration,
        transaction_reference: refNo,
        counterparty_name: narration.toLowerCase().includes("salary") ? "Payroll Deposit" : narration,
        channel: narration.toUpperCase().includes("NEFT") ? "NEFT" : "OTHER",
        category: narration.toLowerCase().includes("salary") ? "Salary" : "Other Income",
        transaction_type: "INCOME",
        classification_confidence: 0.96,
        is_transfer: false,
        tags: [],
      });
    }
  }

  const openingBalance = Number((lastClosing - totalCredits + totalDebits).toFixed(2));
  const dates = txs.map((t) => t.transaction_date).sort();

  return {
    transactions: txs,
    openingBalance: Number.isFinite(openingBalance) ? openingBalance : firstClosing,
    closingBalance: lastClosing,
    totalCredits,
    totalDebits,
    periodStart: dates[0] || fallbackDate,
    periodEnd: dates[dates.length - 1] || fallbackDate,
  };
}

function handleRpcCall(state, rpcName, body) {
  const b = body || {};

  if (rpcName === "fn_claim_idempotency_key") {
    const key = `${b.p_user_id}:${b.p_key}`;
    const existing = state.idempotencyKeys.get(key);
    if (!existing) {
      state.idempotencyKeys.set(key, {
        status: "PROCESSING",
        fingerprint: b.p_fingerprint,
      });
      return { action: "CLAIMED" };
    }
    if (existing.fingerprint !== b.p_fingerprint) {
      return { action: "REJECTED_MISMATCH", message: "Idempotency key payload mismatch" };
    }
    if (existing.status === "COMPLETED") {
      return {
        action: "CACHED_RESPONSE",
        response_status: existing.response_status,
        response_body: existing.response_body,
      };
    }
    return { action: "IN_FLIGHT_CONFLICT", message: "Request already in flight" };
  }

  if (rpcName === "fn_complete_idempotency_key") {
    const key = `${b.p_user_id}:${b.p_key}`;
    const existing = state.idempotencyKeys.get(key) || {};
    state.idempotencyKeys.set(key, {
      ...existing,
      status: "COMPLETED",
      response_status: b.p_response_status,
      response_body: b.p_response_body,
    });
    return { success: true };
  }

  if (rpcName === "fn_release_api_idempotency") {
    state.idempotencyKeys.delete(`${b.p_user_id}:${b.p_key}`);
    return { success: true };
  }

  if (rpcName === "fn_delete_account_atomic") {
    const userId = b.p_user_id;
    const accId = b.p_account_id;
    const accIdx = state.tables.accounts.findIndex((a) => a.id === accId && a.user_id === userId);
    if (accIdx === -1) {
      return { success: false, error: "Account not found" };
    }
    const acc = state.tables.accounts[accIdx];
    let clearedTransfers = 0;
    if (b.p_clear_transfers) {
      const before = state.tables.transfers.length;
      state.tables.transfers = state.tables.transfers.filter(
        (t) => !(t.user_id === userId && (t.from_account_id === accId || t.to_account_id === accId))
      );
      clearedTransfers = before - state.tables.transfers.length;
    }
    const stmtsBefore = state.tables.bank_statements.length;
    state.tables.bank_statements = state.tables.bank_statements.filter(
      (s) => !(s.user_id === userId && s.account_id === accId)
    );
    const clearedStatements = stmtsBefore - state.tables.bank_statements.length;
    state.tables.accounts.splice(accIdx, 1);

    return {
      success: true,
      deleted_account_id: accId,
      account_name: acc.name,
      cleared_transfers: clearedTransfers,
      cleared_statements: clearedStatements,
    };
  }

  if (rpcName === "fn_wipe_user_data") {
    const userId = b.p_user_id;
    for (const [tableName, rows] of Object.entries(state.tables)) {
      if (tableName === "accounts") {
        state.tables.accounts = rows
          .filter((r) => {
            if (r.user_id !== userId) return true;
            return (
              r.id === DEFAULT_CASH_ACCOUNT_ID ||
              r.last_four === "CASH" ||
              String(r.name || "").toLowerCase() === "cash in hand"
            );
          })
          .map((r) =>
            r.user_id === userId
              ? { ...r, balance: 0, updated_at: new Date().toISOString() }
              : r
          );
      } else if (tableName === "user_settings") {
        state.tables.user_settings = rows.map((r) =>
          r.id === userId
            ? {
                ...r,
                telegram_chat_id: null,
                telegram_link_token: null,
                tax_rule_overrides: {},
                updated_at: new Date().toISOString(),
              }
            : r
        );
      } else {
        state.tables[tableName] = rows.filter((r) => r.user_id !== userId);
      }
    }
    return { success: true, status: "success" };
  }

  if (rpcName === "fn_ingest_bank_statement_atomic") {
    const userId = b.p_user_id;
    const dup = state.tables.bank_statements.find(
      (s) => s.user_id === userId && s.file_hash === b.p_file_hash
    );
    if (dup) {
      return { duplicate: true, statement_id: dup.id, success: false };
    }

    let accountId = b.p_account_id;
    if (!accountId && b.p_new_account_name) {
      accountId = crypto.randomUUID();
      state.tables.accounts.push({
        id: accountId,
        user_id: userId,
        name: b.p_new_account_name,
        type: b.p_new_account_type || "Savings Account",
        classification: b.p_new_account_classification || "asset",
        balance: Number(b.p_closing_balance || 0),
        last_four: b.p_new_account_last_four || null,
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    } else if (accountId) {
      const targetAcc = state.tables.accounts.find((a) => a.id === accountId && a.user_id === userId);
      if (targetAcc && Number.isFinite(Number(b.p_closing_balance))) {
        targetAcc.balance = Number(b.p_closing_balance);
        targetAcc.updated_at = new Date().toISOString();
      }
    }

    const stmtId = crypto.randomUUID();
    const stmt = {
      id: stmtId,
      user_id: userId,
      account_id: accountId,
      bank_name: b.p_bank_name,
      statement_source: b.p_statement_source || "MANUAL_UPLOAD",
      file_name: b.p_file_name,
      file_hash: b.p_file_hash,
      period_start: b.p_period_start,
      period_end: b.p_period_end,
      opening_balance: Number(b.p_opening_balance || 0),
      closing_balance: Number(b.p_closing_balance || 0),
      total_credits: Number(b.p_total_credits || 0),
      total_debits: Number(b.p_total_debits || 0),
      transaction_count: Array.isArray(b.p_transactions) ? b.p_transactions.length : 0,
      reconciliation_status: b.p_reconciliation_status || "RECONCILED",
      reconciliation_error: b.p_reconciliation_error || null,
      parser_version: b.p_parser_version || "e2e-v1",
      created_at: new Date().toISOString(),
    };
    state.tables.bank_statements.push(stmt);

    let importedCount = 0;
    let duplicateCount = 0;
    const txs = Array.isArray(b.p_transactions) ? b.p_transactions : [];
    for (const tx of txs) {
      const dedupHash = crypto
        .createHash("sha256")
        .update(`${accountId}:${tx.transaction_date}:${tx.amount}:${tx.direction}:${tx.transaction_reference || tx.normalized_narration}`)
        .digest("hex");

      const exists = state.tables.canonical_transactions.some(
        (c) => c.user_id === userId && c.dedup_hash === dedupHash
      );
      if (exists) {
        duplicateCount += 1;
        continue;
      }

      const canonicalId = crypto.randomUUID();
      state.tables.canonical_transactions.push({
        id: canonicalId,
        user_id: userId,
        account_id: accountId,
        statement_id: stmtId,
        ...tx,
        dedup_hash: dedupHash,
        created_at: new Date().toISOString(),
      });

      if (String(tx.direction).toUpperCase() === "DEBIT") {
        state.tables.expenses.push({
          id: crypto.randomUUID(),
          user_id: userId,
          account_id: accountId,
          source_statement_id: stmtId,
          canonical_transaction_id: canonicalId,
          title: tx.merchant_name || tx.normalized_narration || "Bank Debit",
          amount: Number(tx.amount),
          category: tx.category || b.p_default_expense_category || "Other & Contingency",
          expense_date: tx.transaction_date,
          notes: `${b.p_note_prefix || "Statement import"}: ${tx.original_narration || ""}`,
          tags: ["statement_import", "verified", ...(Array.isArray(tx.tags) ? tx.tags : [])],
          created_at: new Date().toISOString(),
        });
      } else {
        state.tables.income.push({
          id: crypto.randomUUID(),
          user_id: userId,
          account_id: accountId,
          source_statement_id: stmtId,
          canonical_transaction_id: canonicalId,
          title: tx.counterparty_name || tx.normalized_narration || "Bank Credit",
          amount: Number(tx.amount),
          category: tx.category || "Other Income",
          frequency: String(tx.category || "").toLowerCase() === "salary" ? "Monthly" : "One-time",
          received_date: tx.transaction_date,
          notes: `${b.p_note_prefix || "Statement import"}: ${tx.original_narration || ""}`,
          tags: ["statement_import", "verified"],
          created_at: new Date().toISOString(),
        });
      }
      importedCount += 1;
    }

    return {
      success: true,
      duplicate: false,
      blocked: false,
      account_id: accountId,
      statement: stmt,
      statement_id: stmtId,
      imported_count: importedCount,
      duplicate_count: duplicateCount,
      balance_conflict: false,
    };
  }

  if (rpcName === "fn_record_expense_atomic") {
    const id = crypto.randomUUID();
    state.tables.expenses.push({
      id,
      user_id: b.p_user_id,
      account_id: b.p_account_id || null,
      title: b.p_title,
      amount: Number(b.p_amount),
      category: b.p_category,
      expense_date: b.p_expense_date,
      notes: b.p_notes || null,
      tags: Array.isArray(b.p_tags) ? b.p_tags : [],
      created_at: new Date().toISOString(),
    });
    return { success: true, id };
  }

  if (rpcName === "fn_record_income_atomic") {
    const id = crypto.randomUUID();
    state.tables.income.push({
      id,
      user_id: b.p_user_id,
      account_id: b.p_account_id || null,
      title: b.p_title,
      amount: Number(b.p_amount),
      category: b.p_category,
      frequency: b.p_frequency || "Monthly",
      received_date: b.p_received_date,
      notes: b.p_notes || null,
      tags: Array.isArray(b.p_tags) ? b.p_tags : [],
      created_at: new Date().toISOString(),
    });
    return { success: true, id };
  }

  if (rpcName === "fn_record_transfer_atomic") {
    const id = crypto.randomUUID();
    const amount = Number(b.p_amount);
    const fromAcc = state.tables.accounts.find((a) => a.id === b.p_from_account_id && a.user_id === b.p_user_id);
    const toAcc = state.tables.accounts.find((a) => a.id === b.p_to_account_id && a.user_id === b.p_user_id);
    if (fromAcc) fromAcc.balance = Number((Number(fromAcc.balance) - amount).toFixed(2));
    if (toAcc) toAcc.balance = Number((Number(toAcc.balance) + amount).toFixed(2));
    state.tables.transfers.push({
      id,
      user_id: b.p_user_id,
      from_account_id: b.p_from_account_id,
      to_account_id: b.p_to_account_id,
      amount,
      transfer_date: b.p_transfer_date,
      notes: b.p_notes || null,
      created_at: new Date().toISOString(),
    });
    return { success: true, id };
  }

  if (rpcName === "fn_reconcile_internal_transfers") {
    return { success: true, transfers_reconciled: 0, expenses_cleaned: 0, income_cleaned: 0 };
  }

  return { success: true };
}

function runRedisCommand(state, cmdArgs) {
  if (!Array.isArray(cmdArgs) || cmdArgs.length === 0) return { result: null };
  const cmd = String(cmdArgs[0] || "").toUpperCase();
  const key = String(cmdArgs[1] || "");

  if (cmd === "GET") {
    const entry = state.redisStore.get(key);
    if (!entry) return { result: null };
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      state.redisStore.delete(key);
      return { result: null };
    }
    return { result: entry.value };
  }

  if (cmd === "MGET") {
    const keys = cmdArgs.slice(1).map(String);
    return {
      result: keys.map((k) => {
        const entry = state.redisStore.get(k);
        if (!entry || (entry.expiresAt && entry.expiresAt <= Date.now())) return null;
        return entry.value;
      }),
    };
  }

  if (cmd === "SET") {
    const val = cmdArgs[2];
    const hasNx = cmdArgs.some((a) => String(a).toUpperCase() === "NX");
    const exIdx = cmdArgs.findIndex((a) => String(a).toUpperCase() === "EX");
    const exSec = exIdx !== -1 ? Number(cmdArgs[exIdx + 1]) : 0;
    const existing = state.redisStore.get(key);
    if (hasNx && existing && (!existing.expiresAt || existing.expiresAt > Date.now())) {
      return { result: null };
    }
    state.redisStore.set(key, {
      value: typeof val === "string" ? val : JSON.stringify(val),
      expiresAt: exSec > 0 ? Date.now() + exSec * 1000 : null,
    });
    return { result: "OK" };
  }

  if (cmd === "INCR") {
    const existing = state.redisStore.get(key);
    const cur = existing && (!existing.expiresAt || existing.expiresAt > Date.now()) ? Number(existing.value || 0) : 0;
    const next = cur + 1;
    state.redisStore.set(key, {
      value: String(next),
      expiresAt: existing?.expiresAt || null,
    });
    return { result: next };
  }

  if (cmd === "TTL") {
    const existing = state.redisStore.get(key);
    if (!existing) return { result: -2 };
    if (!existing.expiresAt) return { result: -1 };
    return { result: Math.max(1, Math.ceil((existing.expiresAt - Date.now()) / 1000)) };
  }

  if (cmd === "EXPIRE") {
    const existing = state.redisStore.get(key);
    if (!existing) return { result: 0 };
    const sec = Number(cmdArgs[2] || 60);
    existing.expiresAt = Date.now() + sec * 1000;
    return { result: 1 };
  }

  if (cmd === "DEL") {
    let deleted = 0;
    for (const k of cmdArgs.slice(1).map(String)) {
      if (state.redisStore.delete(k)) deleted += 1;
    }
    return { result: deleted };
  }

  if (cmd === "EVAL") {
    // Upstash REST EVAL payload: ["EVAL", script, numkeys, ...keys, ...args]
    const numKeys = Math.max(1, Number(cmdArgs[2]) || 1);
    const rlKey = String(cmdArgs[3] || "");
    const windowSec = Number(cmdArgs[3 + numKeys] || 60);
    const now = Date.now();
    const existing = state.redisStore.get(rlKey);
    let count = 1;
    let expiresAt = now + windowSec * 1000;
    if (existing && (!existing.expiresAt || existing.expiresAt > now)) {
      count = Number(existing.value || 0) + 1;
      expiresAt = existing.expiresAt || expiresAt;
    }
    state.redisStore.set(rlKey, { value: String(count), expiresAt });
    const ttl = Math.max(1, Math.ceil((expiresAt - now) / 1000));
    return { result: [count, ttl] };
  }

  return { result: "OK" };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text };
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Expose-Headers": "Content-Range,X-Total-Count",
    ...extraHeaders,
  });
  res.end(body);
}

function startE2EMockServer(options = {}) {
  const port = options.port || DEFAULT_E2E_PORT;
  const jwtSecret = options.jwtSecret || DEFAULT_JWT_SECRET;
  const keyPair = generateEs256KeyPair();
  const state = createInitialDbState();
  seedPrimaryUser(state);

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    const pathname = url.pathname;

    // ------------------------------------------------------------------
    // Control Endpoint for Playwright tests (reset / inspect / seed)
    // ------------------------------------------------------------------
    if (pathname === "/__e2e/reset" && req.method === "POST") {
      const fresh = createInitialDbState();
      state.users = fresh.users;
      state.sessions = fresh.sessions;
      state.redisStore = fresh.redisStore;
      state.idempotencyKeys = fresh.idempotencyKeys;
      state.tables = fresh.tables;
      seedPrimaryUser(state);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/__e2e/state" && req.method === "GET") {
      return sendJson(res, 200, {
        usersCount: state.users.size,
        accounts: state.tables.accounts,
        statements: state.tables.bank_statements,
        expenses: state.tables.expenses,
        income: state.tables.income,
        stocks: state.tables.stock_holdings,
      });
    }

    // ------------------------------------------------------------------
    // 1. Supabase Auth Mock (/auth/v1/*)
    // ------------------------------------------------------------------
    if (pathname === "/auth/v1/.well-known/jwks.json") {
      return sendJson(res, 200, { keys: [keyPair.publicJwk] });
    }

    if (pathname === "/auth/v1/signup" && req.method === "POST") {
      const body = await readJsonBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      if (!email || !password) {
        return sendJson(res, 400, { error: "invalid_request", error_description: "Email and password required" });
      }
      if (state.users.has(email)) {
        return sendJson(res, 422, { msg: "User already registered", error_description: "User already registered" });
      }

      const userId = crypto.randomUUID();
      const userRecord = {
        id: userId,
        aud: "authenticated",
        role: "authenticated",
        email,
        password,
        email_confirmed_at: new Date().toISOString(),
        confirmed_at: new Date().toISOString(),
        app_metadata: { provider: "email", providers: ["email"] },
        user_metadata: body.data || {},
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      state.users.set(email, userRecord);
      seedUserWorkspace(state, userRecord, { seedSampleData: false });

      const accessToken = createJwt(
        { sub: userId, email, user_metadata: userRecord.user_metadata, app_metadata: userRecord.app_metadata },
        keyPair,
        jwtSecret
      );
      const refreshToken = `e2e_rt_${crypto.randomBytes(16).toString("hex")}`;
      state.sessions.set(refreshToken, userRecord);

      const publicUser = { ...userRecord };
      delete publicUser.password;
      return sendJson(res, 200, {
        access_token: accessToken,
        token_type: "bearer",
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: refreshToken,
        user: publicUser,
      });
    }

    if (pathname === "/auth/v1/token" && req.method === "POST") {
      const grantType = url.searchParams.get("grant_type");
      const body = await readJsonBody(req);

      if (grantType === "password") {
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const userRecord = state.users.get(email);
        if (!userRecord || userRecord.password !== password) {
          return sendJson(res, 400, {
            error: "invalid_grant",
            error_description: "Invalid login credentials",
            msg: "Invalid login credentials",
          });
        }
        const accessToken = createJwt(
          { sub: userRecord.id, email: userRecord.email, user_metadata: userRecord.user_metadata, app_metadata: userRecord.app_metadata },
          keyPair,
          jwtSecret
        );
        const refreshToken = `e2e_rt_${crypto.randomBytes(16).toString("hex")}`;
        state.sessions.set(refreshToken, userRecord);
        const publicUser = { ...userRecord };
        delete publicUser.password;
        return sendJson(res, 200, {
          access_token: accessToken,
          token_type: "bearer",
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: refreshToken,
          user: publicUser,
        });
      }

      if (grantType === "refresh_token") {
        const rt = String(body.refresh_token || "");
        const userRecord = state.sessions.get(rt);
        if (!userRecord) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid refresh token" });
        }
        const accessToken = createJwt(
          { sub: userRecord.id, email: userRecord.email, user_metadata: userRecord.user_metadata, app_metadata: userRecord.app_metadata },
          keyPair,
          jwtSecret
        );
        const publicUser = { ...userRecord };
        delete publicUser.password;
        return sendJson(res, 200, {
          access_token: accessToken,
          token_type: "bearer",
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: rt,
          user: publicUser,
        });
      }

      return sendJson(res, 400, { error: "unsupported_grant_type" });
    }

    if (pathname === "/auth/v1/user" && req.method === "GET") {
      const auth = String(req.headers.authorization || "");
      const token = auth.replace(/^Bearer\s+/i, "").trim();
      const claims = decodeJwtPayload(token);
      if (!claims || !claims.sub) {
        return sendJson(res, 401, { msg: "Invalid JWT" });
      }
      const userRecord = Array.from(state.users.values()).find((u) => u.id === claims.sub);
      if (!userRecord) {
        return sendJson(res, 401, { msg: "User not found" });
      }
      const publicUser = { ...userRecord };
      delete publicUser.password;
      return sendJson(res, 200, publicUser);
    }

    if (pathname === "/auth/v1/logout" && req.method === "POST") {
      return sendJson(res, 204, {});
    }

    if (pathname.startsWith("/auth/v1/admin/users")) {
      const idMatch = pathname.match(/^\/auth\/v1\/admin\/users\/([^/]+)$/);
      if (idMatch && req.method === "GET") {
        const u = Array.from(state.users.values()).find((r) => r.id === idMatch[1]);
        if (!u) return sendJson(res, 404, { msg: "User not found" });
        const publicUser = { ...u };
        delete publicUser.password;
        return sendJson(res, 200, publicUser);
      }
      if (idMatch && req.method === "DELETE") {
        for (const [k, v] of state.users.entries()) {
          if (v.id === idMatch[1]) state.users.delete(k);
        }
        return sendJson(res, 200, {});
      }
    }

    // ------------------------------------------------------------------
    // 2. Supabase PostgREST Mock (/rest/v1/*)
    // ------------------------------------------------------------------
    if (pathname.startsWith("/rest/v1/rpc/")) {
      const rpcName = pathname.slice("/rest/v1/rpc/".length);
      const body = await readJsonBody(req);
      const result = handleRpcCall(state, rpcName, body);
      return sendJson(res, 200, result);
    }

    if (pathname.startsWith("/rest/v1/")) {
      const table = pathname.slice("/rest/v1/".length).split("/")[0];
      if (!Object.prototype.hasOwnProperty.call(state.tables, table)) {
        state.tables[table] = [];
      }
      const rows = state.tables[table];
      const accept = String(req.headers.accept || "");
      const prefer = String(req.headers.prefer || "");

      if (req.method === "GET" || req.method === "HEAD") {
        const { rows: matched, totalCount } = applyPostgrestQuery(rows, url.searchParams, state);
        const contentRange =
          matched.length > 0 ? `0-${matched.length - 1}/${totalCount}` : `*/${totalCount}`;

        if (req.method === "HEAD") {
          res.writeHead(200, {
            "Content-Range": contentRange,
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "Content-Range",
          });
          res.end();
          return;
        }

        if (accept.includes("application/vnd.pgrst.object+json")) {
          if (matched.length === 0) {
            return sendJson(
              res,
              406,
              { code: "PGRST116", details: "The result contains 0 rows", message: "JSON object requested, multiple (or no) rows returned" },
              { "Content-Range": contentRange }
            );
          }
          return sendJson(res, 200, matched[0], { "Content-Range": contentRange });
        }

        return sendJson(res, 200, matched, { "Content-Range": contentRange });
      }

      if (req.method === "POST") {
        const body = await readJsonBody(req);
        const incoming = Array.isArray(body) ? body : [body];
        const inserted = [];
        const onConflict = url.searchParams.get("on_conflict");
        const conflictCols = onConflict ? onConflict.split(",").map((c) => c.trim()) : [];
        const ignoreDuplicates = prefer.includes("resolution=ignore-duplicates");
        const mergeDuplicates = prefer.includes("resolution=merge-duplicates");

        for (const item of incoming) {
          const row = {
            id: item.id || crypto.randomUUID(),
            created_at: item.created_at || new Date().toISOString(),
            ...item,
          };

          if (conflictCols.length > 0) {
            const matchIdx = rows.findIndex((r) =>
              conflictCols.every((c) => String(r[c] ?? "") === String(row[c] ?? ""))
            );
            if (matchIdx !== -1) {
              if (ignoreDuplicates) continue;
              if (mergeDuplicates || prefer.includes("resolution=")) {
                rows[matchIdx] = { ...rows[matchIdx], ...item, updated_at: new Date().toISOString() };
                inserted.push(rows[matchIdx]);
                continue;
              }
            }
          }

          rows.push(row);
          inserted.push(row);
        }

        if (accept.includes("application/vnd.pgrst.object+json")) {
          return sendJson(res, 201, inserted[0] || null);
        }
        return sendJson(res, 201, prefer.includes("return=representation") ? inserted : inserted);
      }

      if (req.method === "PATCH") {
        const body = await readJsonBody(req);
        const { rows: matched } = applyPostgrestQuery(rows, url.searchParams, state);
        const matchedIds = new Set(matched.map((m) => m.id));
        const updated = [];
        for (let i = 0; i < rows.length; i++) {
          if (matchedIds.has(rows[i].id) || matched.includes(rows[i])) {
            rows[i] = { ...rows[i], ...body, updated_at: new Date().toISOString() };
            updated.push(rows[i]);
          }
        }
        if (accept.includes("application/vnd.pgrst.object+json")) {
          return sendJson(res, 200, updated[0] || null);
        }
        return sendJson(res, 200, updated);
      }

      if (req.method === "DELETE") {
        const { rows: matched } = applyPostgrestQuery(rows, url.searchParams, state);
        const matchedIds = new Set(matched.map((m) => m.id));
        state.tables[table] = rows.filter((r) => !matchedIds.has(r.id));
        if (accept.includes("application/vnd.pgrst.object+json")) {
          return sendJson(res, 200, matched[0] || null);
        }
        return sendJson(res, 200, matched);
      }
    }

    // ------------------------------------------------------------------
    // 3. Upstash Redis REST Mock (/redis and /redis/*)
    // ------------------------------------------------------------------
    if (pathname === "/redis" || pathname.startsWith("/redis/")) {
      const body = await readJsonBody(req);
      if (pathname === "/redis/pipeline" && Array.isArray(body)) {
        return sendJson(
          res,
          200,
          body.map((cmd) => runRedisCommand(state, cmd))
        );
      }
      if (Array.isArray(body)) {
        return sendJson(res, 200, runRedisCommand(state, body));
      }
      const segments = pathname.replace(/^\/redis\/?/, "").split("/").filter(Boolean);
      return sendJson(res, 200, runRedisCommand(state, segments));
    }

    // ------------------------------------------------------------------
    // 4. Python Calculation & Statement Parser Mock (/api/py/*)
    // ------------------------------------------------------------------
    if (pathname === "/api/py/health" || pathname === "/api/py/calculations/health") {
      return sendJson(res, 200, {
        status: "healthy",
        ready: true,
        engine_provenance: "python_fastapi_afce",
        _engine: "python_fastapi_afce",
        version: "2.0.0-e2e",
      });
    }

    if (pathname === "/api/py/statements/parse" && req.method === "POST") {
      const body = await readJsonBody(req);
      const rawBuf = Buffer.from(String(body.content_base64 || ""), "base64");
      const rawText = rawBuf.toString("utf8");
      const fileName = String(body.filename || "").toLowerCase();
      if (fileName.endsWith(".pdf") && (fileName.includes("scanned") || rawText.startsWith("%PDF"))) {
        return sendJson(res, 422, {
          detail: {
            message: "Bank statement parsing failed",
            errors: [
              "SCANNED_PDF_OCR_UNAVAILABLE",
              "PDF contains no embedded text and server-side OCR is unavailable.",
            ],
            bank_name: "GENERIC_PDF",
            parsing_success: false,
            validation_passed: false,
            reconciliation_status: "FAILED",
            import_eligible: false,
            ocr_available: false,
          },
        });
      }
      const parsed = parseStatementCsvTransactions(rawText, state.meta.todayIso);

      return sendJson(res, 200, {
        success: true,
        parsing_success: true,
        reconciliation_status: "RECONCILED",
        import_eligible: true,
        result: {
          bank_name: "HDFC Bank",
          parser_version: "e2e-csv-v1",
          parsing_success: true,
          reconciliation_status: "RECONCILED",
          import_eligible: true,
          metadata: {
            account_type: "SAVINGS",
            account_number_masked: "XXXX4821",
            statement_period_start: parsed.periodStart,
            statement_period_end: parsed.periodEnd,
            opening_balance: parsed.openingBalance,
            closing_balance: parsed.closingBalance,
          },
          validation: {
            is_valid: true,
            reconciliation_tier: "RECONCILED",
            ambiguous_rows_count: 0,
            total_credits: parsed.totalCredits,
            total_debits: parsed.totalDebits,
            errors: [],
          },
          transactions: parsed.transactions,
        },
      });
    }

    if (pathname === "/api/py/forecast/runway" && req.method === "POST") {
      const body = await readJsonBody(req);
      const liquidCash = Number(body.liquid_cash || 0);
      const expArr = Array.isArray(body.monthly_expenses) ? body.monthly_expenses : [0];
      const avgBurn = Number(expArr[0] || 0);
      const runwayMonths = avgBurn > 0 ? Number((liquidCash / avgBurn).toFixed(1)) : 999;
      return sendJson(res, 200, {
        success: true,
        runway_months: runwayMonths,
        average_monthly_burn: avgBurn,
        status: avgBurn <= 0 ? "infinite" : runwayMonths >= 6 ? "healthy" : "caution",
        burn_trend: "stable",
        engine_provenance: "python_fastapi_afce",
      });
    }

    if (pathname === "/api/py/analytics/anomalies" && req.method === "POST") {
      return sendJson(res, 200, {
        success: true,
        anomalies_found: 0,
        anomalies: [],
        engine_provenance: "python_fastapi_afce",
      });
    }

    if (pathname.startsWith("/api/py/calculations/tax/regimes") && req.method === "POST") {
      const body = await readJsonBody(req);
      const gross = Number(body.gross_income || 1500000);
      const ded80c = Math.min(150000, Number(body.deductions_80c || 0));
      const ded80d = Number(body.deductions_80d || 0);
      const nps1b = Math.min(50000, Number(body.nps_80ccd_1b || 0));
      const stdNew = 75000;
      const stdOld = 50000;
      const newTaxable = Math.max(0, gross - stdNew);
      const oldTaxable = Math.max(0, gross - stdOld - ded80c - ded80d - nps1b);
      const newTax = Math.round(newTaxable * 0.12);
      const oldTax = Math.round(oldTaxable * 0.18);
      return sendJson(res, 200, {
        success: true,
        assessmentYear: body.assessment_year || "2026-27",
        financialYear: "2025-26",
        recommendedRegime: newTax <= oldTax ? "NEW_REGIME" : "OLD_REGIME",
        savingsAmount: Math.abs(oldTax - newTax),
        newRegime: {
          grossIncome: gross,
          standardDeduction: stdNew,
          corporateNpsDeduction: 0,
          taxableIncome: newTaxable,
          baseIncomeTax: newTax,
          section87aRebate: 0,
          section87aMarginalRelief: 0,
          taxAfterRebate: newTax,
          surcharge: 0,
          cess: Math.round(newTax * 0.04),
          totalTax: Math.round(newTax * 1.04),
        },
        oldRegime: {
          grossIncome: gross,
          standardDeduction: stdOld,
          corporateNpsDeduction: 0,
          totalDeductions: stdOld + ded80c + ded80d + nps1b,
          taxableIncome: oldTaxable,
          baseIncomeTax: oldTax,
          section87aRebate: 0,
          taxAfterRebate: oldTax,
          surcharge: 0,
          cess: Math.round(oldTax * 0.04),
          totalTax: Math.round(oldTax * 1.04),
        },
        engine_provenance: "python_fastapi_afce",
      });
    }

    return sendJson(res, 404, { error: `Unhandled mock route: ${req.method} ${pathname}` });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.E2E_MOCK_PORT || DEFAULT_E2E_PORT);
  startE2EMockServer({ port })
    .then(({ baseUrl }) => {
      console.log(`[E2E Mock Backend] Listening on ${baseUrl}`);
    })
    .catch((err) => {
      console.error("[E2E Mock Backend] Failed to start:", err);
      process.exit(1);
    });
}

module.exports = {
  startE2EMockServer,
  DEFAULT_E2E_PORT,
  DEFAULT_USER_ID,
  DEFAULT_JWT_SECRET,
};
