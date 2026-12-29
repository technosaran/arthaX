import { createClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { assertNonProductionTarget, validateEnvironmentIsolation } from "@/utils/envIsolation";
import { isMissingColumnError, setAccountCreditMetaFallback } from "@/lib/backend/accountCreditMeta";
import { buildTagsWithSemantics } from "@/utils/transactionSemantics";
import { computePrevMonth, getCurrentMonthYear, getLocalDateString } from "@/utils/monthUtils";
import assert from "node:assert/strict";

const BASE_URL = (process.env.QA_BASE_URL || "http://127.0.0.1:3005").replace(/\/+$/, "");

function buildHdfcSampleCsv(dateA: string, dateB: string): string {
  // Format accepted by calculation_engine generic_csv/hdfc parsers with valid running closing balances
  return [
    "Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance",
    `${dateA},UPI-SWIGGY INDIA-SWIGGY@OKICICI-123456789012,123456789012,${dateA},500.00,,49500.00`,
    `${dateB},NEFT CR-SALARY PAYROLL-998877665544,998877665544,${dateB},,25000.00,74500.00`,
  ].join("\n");
}

function getDueDaySoonIST(): number {
  const istToday = getLocalDateString(new Date(), "Asia/Kolkata");
  const [y, m, d] = istToday.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 3));
  return dt.getUTCDate();
}

async function cleanupQaUser(userId: string): Promise<void> {
  console.log(`[QA Cleanup] Removing QA test user ${userId} and all scoped data...`);
  const tables = [
    "expenses",
    "income",
    "transfers",
    "budgets",
    "family_goals",
    "family_members",
    "stock_transactions",
    "stock_holdings",
    "mutual_fund_transactions",
    "mutual_fund_holdings",
    "bond_transactions",
    "bond_holdings",
    "bullion_transactions",
    "bullion_holdings",
    "crypto_holdings",
    "fno_positions",
    "loans",
    "fixed_deposits",
    "vehicles",
    "financial_life_events",
    "investment_journal_entries",
    "financial_document_vault",
    "insurance_policies",
    "real_estate_properties",
    "retirement_accounts",
    "reconciliation_issues",
    "statement_attachment_jobs",
    "in_app_notifications",
    "notification_preferences",
    "ai_copilot_threads",
    "workspace_wipe_operations",
    "user_classification_rules",
    "canonical_transactions",
    "bank_statements",
    "accounts",
  ];
  for (const tbl of tables) {
    try {
      await supabaseAdmin.from(tbl).delete().eq("user_id", userId);
    } catch {
      // Optional table guard
    }
  }
  await supabaseAdmin.from("user_settings").delete().eq("id", userId);
  await supabaseAdmin.auth.admin.deleteUser(userId);
  console.log(`[QA Cleanup] Done removing user ${userId}.`);
}

async function runApi<T = Record<string, unknown>>(
  path: string,
  token: string,
  init?: RequestInit
): Promise<{ status: number; json: { success?: boolean; data?: T; error?: unknown } }> {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init?.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: unknown };
  return { status: res.status, json };
}

async function seedRealisticWorkspace(userId: string) {
  const curMonth = getCurrentMonthYear();
  const prevMonth = computePrevMonth(curMonth, "2020-01");
  const todayIso = getLocalDateString(new Date(), "Asia/Kolkata");
  const d05 = `${curMonth}-05`;
  const d07 = `${curMonth}-07`;
  const d08 = `${curMonth}-08`;
  const d09 = `${curMonth}-09`;
  const d10 = `${curMonth}-10`;
  const prevD12 = `${prevMonth}-12`;

  const { error: settingsErr } = await supabaseAdmin.from("user_settings").upsert({
    id: userId,
    name: "QA Tester",
    theme: "dark",
  });
  if (settingsErr) throw new Error(`user_settings upsert failed: ${settingsErr.message}`);

  // 1. Seed Accounts (Bank + Credit Card + Demat + Cash)
  const { data: insertedAccounts, error: accErr } = await supabaseAdmin
    .from("accounts")
    .insert([
      {
        user_id: userId,
        name: "HDFC Bank",
        type: "Savings Account",
        classification: "asset",
        balance: 185000,
        last_four: "4821",
      },
      {
        user_id: userId,
        name: "ICICI Amazon Pay Credit Card",
        type: "Credit Card",
        classification: "liability",
        balance: 42000,
        last_four: "9104",
      },
      {
        user_id: userId,
        name: "Zerodha Kite",
        type: "Trading / Demat",
        classification: "asset",
        balance: 54000,
        last_four: "ZD1199",
      },
      {
        user_id: userId,
        name: "Cash in Hand",
        type: "Liquid Cash",
        classification: "asset",
        balance: 8500,
        last_four: "CASH",
      },
    ])
    .select();

  if (accErr || !insertedAccounts || insertedAccounts.length < 3) {
    throw new Error(`Failed seeding accounts: ${accErr?.message}`);
  }

  const hdfcAcc = insertedAccounts.find((a) => a.name === "HDFC Bank")!;
  const ccAcc = insertedAccounts.find((a) => a.name.includes("Credit Card"))!;
  const dueSoonDay = getDueDaySoonIST();

  // Save CC limit/due/rewards to DB columns when present, or Redis fallback before SQL migration
  const ccMetaPatch = {
    credit_limit: 200000,
    billing_cycle_day: 20,
    payment_due_day: dueSoonDay,
    reward_points: 6450,
  };
  const { error: ccUpdateErr } = await supabaseAdmin
    .from("accounts")
    .update(ccMetaPatch)
    .eq("id", ccAcc.id);
  if (ccUpdateErr) {
    if (isMissingColumnError(ccUpdateErr)) {
      await setAccountCreditMetaFallback(userId, ccAcc.id, ccMetaPatch);
    } else {
      throw new Error(`Failed updating CC metadata: ${ccUpdateErr.message}`);
    }
  }

  // 2. Seed Income
  const { error: incErr } = await supabaseAdmin.from("income").insert([
    {
      user_id: userId,
      title: "Monthly Salary Credit",
      amount: 145000,
      category: "Salary",
      frequency: "Monthly",
      account_id: hdfcAcc.id,
      received_date: `${curMonth}-01`,
      notes: "Payroll NEFT",
    },
    {
      user_id: userId,
      title: "Amazon Shopping Refund",
      amount: 1000,
      category: "Refund",
      frequency: "One-Time",
      account_id: ccAcc.id,
      received_date: d09,
      notes: "Returned item refund",
    },
    {
      user_id: userId,
      title: "Monthly Salary Credit",
      amount: 145000,
      category: "Salary",
      frequency: "Monthly",
      account_id: hdfcAcc.id,
      received_date: `${prevMonth}-01`,
      notes: "Payroll NEFT",
    },
  ]);
  if (incErr) throw new Error(`income insert failed: ${incErr.message}`);

  // 3. Seed Expenses covering Split, Partial Refund, Excluded, Messy Merchants, Anomalies
  const splitTags = buildTagsWithSemantics([], {
    splits: [
      { category: "Groceries & Essentials", amount: 3500 },
      { category: "Electronics & Gadgets", amount: 1500 },
    ],
  });
  const refundTags = buildTagsWithSemantics([], {
    refundAmount: 1000,
  });
  const excludedTags = buildTagsWithSemantics(["security_deposit"], {
    excludeFromCashflow: true,
  });

  const { error: expErr } = await supabaseAdmin.from("expenses").insert([
    {
      user_id: userId,
      title: "DMart + USB Cables",
      amount: 5000,
      category: "Groceries & Essentials",
      account_id: hdfcAcc.id,
      expense_date: d05,
      notes: "Split grocery + cable purchase",
      tags: splitTags,
    },
    {
      user_id: userId,
      title: "Amazon Shopping",
      amount: 4000,
      category: "Shopping & Lifestyle",
      account_id: ccAcc.id,
      expense_date: d07,
      notes: "Shoes order with ₹1,000 partial return",
      tags: refundTags,
    },
    {
      user_id: userId,
      title: "Rental Security Deposit",
      amount: 50000,
      category: "Housing & Rent",
      account_id: hdfcAcc.id,
      expense_date: d05,
      notes: "Refundable flat deposit (excluded from burn)",
      tags: excludedTags,
    },
    {
      user_id: userId,
      title: "RAZORPAY*SWIGGY",
      amount: 420,
      category: "Food & Dining",
      account_id: ccAcc.id,
      expense_date: d08,
      notes: "Statement import: UPI/SWIGGY@OKICICI",
      tags: ["statement_import"],
    },
    {
      user_id: userId,
      title: "Swiggy Food Delivery",
      amount: 380,
      category: "Food & Dining",
      account_id: hdfcAcc.id,
      expense_date: prevD12,
      notes: "Statement import: UPI/SWIGGY",
      tags: ["statement_import"],
    },
    // Merchant anomaly spike setup (3 small chai orders + 1 spike)
    { user_id: userId, title: "Chai Point", amount: 180, category: "Food & Dining", account_id: hdfcAcc.id, expense_date: `${curMonth}-02`, notes: "Tea & snacks", tags: [] },
    { user_id: userId, title: "Chai Point", amount: 190, category: "Food & Dining", account_id: hdfcAcc.id, expense_date: `${curMonth}-03`, notes: "Tea & snacks", tags: [] },
    { user_id: userId, title: "Chai Point", amount: 170, category: "Food & Dining", account_id: hdfcAcc.id, expense_date: `${curMonth}-04`, notes: "Tea & snacks", tags: [] },
    { user_id: userId, title: "Chai Point", amount: 1850, category: "Food & Dining", account_id: hdfcAcc.id, expense_date: d10, notes: "Office snacks catering", tags: [] },
  ]);
  if (expErr) throw new Error(`expenses insert failed: ${expErr.message}`);

  // 4. Budgets & Goals
  const { error: budErr } = await supabaseAdmin.from("budgets").insert([
    { user_id: userId, category: "Groceries & Essentials", amount: 10000, period: "monthly", month_year: curMonth, alert_threshold: 80 },
    { user_id: userId, category: "Shopping & Lifestyle", amount: 2500, period: "monthly", month_year: curMonth, alert_threshold: 80 },
    { user_id: userId, category: "Food & Dining", amount: 8000, period: "monthly", month_year: curMonth, alert_threshold: 80 },
  ]);
  if (budErr) throw new Error(`budgets insert failed: ${budErr.message}`);

  const { error: goalErr } = await supabaseAdmin.from("family_goals").insert([
    { user_id: userId, title: "Emergency Fund 6M", target_amount: 600000, current_amount: 245000, target_date: "2027-06-30", category: "Emergency", status: "active" },
  ]);
  if (goalErr) throw new Error(`family_goals insert failed: ${goalErr.message}`);

  // 5. Investments (Stocks, Mutual Funds, Bonds, Bullion, Crypto)
  const { error: stkErr } = await supabaseAdmin.from("stock_holdings").insert([
    { user_id: userId, symbol: "TCS", exchange: "NSE", company_name: "Tata Consultancy Services Ltd", sector: "IT", quantity: 15, avg_buy_price: 3650 },
    { user_id: userId, symbol: "HDFCBANK", exchange: "NSE", company_name: "HDFC Bank Ltd", sector: "Banking", quantity: 40, avg_buy_price: 1580 },
  ]);
  if (stkErr) throw new Error(`stock_holdings insert failed: ${stkErr.message}`);

  const { error: mfErr } = await supabaseAdmin.from("mutual_fund_holdings").insert([
    { user_id: userId, scheme_code: "120503", scheme_name: "Axis ELSS Tax Saver Direct Growth", fund_house: "Axis Mutual Fund", category: "Equity", units: 1250, avg_nav: 72.5, current_nav: 94.2, invested_amount: 90625, is_sip_active: true, sip_amount: 5000 },
  ]);
  if (mfErr) throw new Error(`mutual_fund_holdings insert failed: ${mfErr.message}`);

  const { error: bondErr } = await supabaseAdmin.from("bond_holdings").insert([
    { user_id: userId, isin: "INE001A07QA8", name: "HDFC AAA Corporate Bond 2028", issuer_name: "HDFC Ltd", bond_type: "CORPORATE", quantity: 50, avg_buy_price: 1000, invested_amount: 50000, current_price: 1012, coupon_rate: 8.15, maturity_date: "2028-09-30" },
  ]);
  if (bondErr) throw new Error(`bond_holdings insert failed: ${bondErr.message}`);

  const { error: bulErr } = await supabaseAdmin.from("bullion_holdings").insert([
    { user_id: userId, metal: "GOLD", name: "MMTC-PAMP 24K Coin", item_type: "COIN", purity: "24K", purity_percentage: 99.9, weight_grams: 10, quantity: 1, buy_price_per_gram: 7200, total_buy_price: 72000, purchase_date: prevD12 },
  ]);
  if (bulErr) throw new Error(`bullion_holdings insert failed: ${bulErr.message}`);

  const { error: cryErr } = await supabaseAdmin.from("crypto_holdings").insert([
    { user_id: userId, asset: "BTC", name: "Bitcoin", free_amount: 0.025, locked_amount: 0, total_quantity: 0.025, current_price_usd: 92000, total_value_usd: 2300, change_24h: 2.1 },
  ]);
  if (cryErr) throw new Error(`crypto_holdings insert failed: ${cryErr.message}`);

  return { hdfcAccId: hdfcAcc.id, ccAccId: ccAcc.id, curMonth, todayIso };
}

async function main() {
  validateEnvironmentIsolation({ context: "server", requireSupabaseConfig: true });
  assertNonProductionTarget(process.env.NEXT_PUBLIC_SUPABASE_URL, "QA Supabase URL");
  assertNonProductionTarget(BASE_URL, "QA_BASE_URL");

  const args = process.argv.slice(2);
  const cleanupIdx = args.indexOf("--cleanup-user");
  if (cleanupIdx !== -1 && args[cleanupIdx + 1]) {
    await cleanupQaUser(args[cleanupIdx + 1]);
    return;
  }

  const keepUser = args.includes("--keep-user");
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  if (!supabaseUrl || !anonKey) {
    throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY in environment.");
  }

  const qaEmail = `qa-e2e-${Date.now()}@arthax.test`;
  const qaPassword = `QaTest#${Math.random().toString(36).slice(2, 10)}9Z!`;

  console.log(`[QA Setup] Creating isolated test user ${qaEmail}...`);
  const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
    email: qaEmail,
    password: qaPassword,
    email_confirm: true,
    user_metadata: { name: "QA Tester" },
  });

  if (createErr || !created.user) {
    throw new Error(`Failed creating QA test user: ${createErr?.message}`);
  }
  const userId = created.user.id;

  try {
    const seeded = await seedRealisticWorkspace(userId);
    console.log(`[QA Seed] Populated accounts, multi-month expenses (split/refund/excluded/spike), budgets, goals & 5 asset classes for userId=${userId}`);

    const anonClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: signInData, error: signInErr } = await anonClient.auth.signInWithPassword({
      email: qaEmail,
      password: qaPassword,
    });
    if (signInErr || !signInData.session?.access_token) {
      throw new Error(`QA login failed: ${signInErr?.message}`);
    }
    const token = signInData.session.access_token;

    // Run live API flow assertions if target server is reachable
    const healthProbe = await fetch(`${BASE_URL}/api/health`).catch(() => null);
    if (!healthProbe || !healthProbe.ok) {
      console.warn(`[QA Warning] Live server at ${BASE_URL} not reachable; skipping HTTP API checks.`);
    } else {
      console.log(`[QA Flow] Checking /api/v1/accounts (Credit Card utilization & due date)...`);
      const accRes = await runApi<Array<Record<string, unknown>>>("/api/v1/accounts", token);
      assert.equal(accRes.status, 200);
      assert.equal(accRes.json.success, true);
      const ccRow = accRes.json.data?.find((a) => String(a.id) === seeded.ccAccId);
      assert.ok(ccRow, "Credit Card account missing");
      assert.equal(Number(ccRow.credit_limit), 200000);

      console.log(`[QA Flow] Checking /api/v1/analytics (Split + Refund + Excluded math parity)...`);
      const analyticsRes = await runApi<{
        monthlyCashFlow?: { totalExpense?: number; totalIncome?: number };
        categoryBreakdown?: Array<{ category: string; amount: number }>;
      }>(`/api/v1/analytics?month=${seeded.curMonth}`, token);
      assert.equal(analyticsRes.status, 200);
      const totalExp = Number(analyticsRes.json.data?.monthlyCashFlow?.totalExpense || 0);
      // Expected: DMart split (5000) + Amazon net of refund (3000) + RAZORPAY*SWIGGY (420) + Chai Point (180+190+170+1850 = 2390) = 10810.
      // Excluded Security Deposit (50000) MUST NOT be in totalExpense.
      assert.equal(totalExp, 10810, `Expected net expense 10810, got ${totalExp}`);
      const elec = analyticsRes.json.data?.categoryBreakdown?.find((c) => c.category === "Electronics & Gadgets");
      const shop = analyticsRes.json.data?.categoryBreakdown?.find((c) => c.category === "Shopping & Lifestyle");
      assert.equal(elec?.amount, 1500, "Split allocation to Electronics should be 1500");
      assert.equal(shop?.amount, 3000, "Net Shopping after 1000 refund should be 3000");

      console.log(`[QA Flow] Checking /api/v1/merchants GET & Merge...`);
      const merchGet = await runApi<{ merchants?: Array<{ key: string; displayName: string }> }>("/api/v1/merchants", token);
      assert.equal(merchGet.status, 200);
      assert.ok((merchGet.json.data?.merchants?.length || 0) >= 3);

      console.log(`[QA Flow] Checking /api/v1/notifications/email live alert preview...`);
      const notifRes = await runApi<{
        configured?: boolean;
        preview?: { ccDueCount?: number; budgetAlertCount?: number; anomalyCount?: number };
      }>("/api/v1/notifications/email", token);
      assert.equal(notifRes.status, 200);
      assert.ok((notifRes.json.data?.preview?.ccDueCount || 0) >= 1, "Expected >=1 CC Due alert");
      assert.ok((notifRes.json.data?.preview?.budgetAlertCount || 0) >= 1, "Expected >=1 Budget alert");

      console.log(`[QA Flow] Checking /api/v1/ai/ask Multi-Month RAG response...`);
      const aiRes = await runApi<{ answer?: string; mode?: string }>("/api/v1/ai/ask", token, {
        method: "POST",
        body: JSON.stringify({ question: "How much did I spend on Swiggy and what is my credit card due?" }),
      });
      assert.equal(aiRes.status, 200);
      assert.ok(String(aiRes.json.data?.answer || "").length > 10);

      console.log(`[QA Flow] Checking /api/v1/statements/upload synthetic CSV ingestion...`);
      const csvBody = buildHdfcSampleCsv(seeded.todayIso, seeded.todayIso);
      const fd = new FormData();
      fd.append("file", new Blob([csvBody], { type: "text/csv" }), "hdfc_qa_statement.csv");
      fd.append("account_id", seeded.hdfcAccId);
      const uploadRes = await runApi("/api/v1/statements/upload", token, {
        method: "POST",
        body: fd,
      });
      console.log(`[QA Flow] Statement upload returned HTTP ${uploadRes.status}`);
      assert.ok(uploadRes.status < 500, `Statement upload returned server error ${uploadRes.status}`);
    }

    if (keepUser) {
      console.log("\n=== QA TEST USER READY FOR BROWSER E2E ===");
      console.log(`QA_EMAIL=${qaEmail}`);
      console.log(`QA_PASSWORD=${qaPassword}`);
      console.log(`QA_USER_ID=${userId}`);
      console.log(`To clean up later run: npm run qa:e2e -- --cleanup-user ${userId}\n`);
    } else {
      await cleanupQaUser(userId);
    }
  } catch (err) {
    console.error("[QA Failed]", err);
    if (!keepUser) {
      await cleanupQaUser(userId).catch(() => {});
    } else {
      console.error(`Note: QA user ${userId} kept (--keep-user). Clean up manually with: npm run qa:e2e -- --cleanup-user ${userId}`);
    }
    process.exit(1);
  }
}

void main();
