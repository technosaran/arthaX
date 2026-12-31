import { createHash } from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import { addMoney, roundMoney, subMoney } from "@/utils/money";
import { isTransferOrExcludedExpense, isTransferOrExcludedIncome } from "@/utils/expenseFilter";

export interface DetectedReconciliationIssue {
  issue_fingerprint: string;
  issue_type:
    | "DUPLICATE_TRANSACTION"
    | "MISSING_TRANSACTION"
    | "BALANCE_MISMATCH"
    | "UNMATCHED_TRANSFER"
    | "QUANTITY_DISCREPANCY"
    | "COST_BASIS_INCOMPLETE"
    | "MISSING_MARKET_PRICE"
    | "IMPORT_FAILURE"
    | "STALE_DATA";
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  source_module: string;
  title: string;
  description: string;
  affected_records: Array<Record<string, unknown>>;
  suggested_resolution: string;
  confidence_score: number;
  suggested_correction: Record<string, unknown> | null;
  source_document: string | null;
}

function makeFingerprint(parts: Array<string | number>): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 40);
}

export async function scanUserReconciliationIssues(userId: string): Promise<DetectedReconciliationIssue[]> {
  const issues: DetectedReconciliationIssue[] = [];

  const [
    stmtRes,
    invStmtRes,
    stocksRes,
    stockTxRes,
    mfRes,
    mfTxRes,
    bondsRes,
    bondTxRes,
    expRes,
    incRes,
    transfersRes,
    accountsRes,
    canonRes,
    forexRes,
  ] = await Promise.all([
    supabaseAdmin
      .from("bank_statements")
      .select("id, bank_name, file_name, account_id, opening_balance, closing_balance, reconciliation_status, reconciliation_error, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(100),
    supabaseAdmin
      .from("investment_statements")
      .select("id, source_type, file_name, status, import_status, completeness_status, reconciliation_status, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(100),
    supabaseAdmin
      .from("stock_holdings")
      .select("id, symbol, quantity, avg_buy_price, updated_at")
      .eq("user_id", userId)
      .limit(500),
    supabaseAdmin
      .from("stock_transactions")
      .select("symbol, type, quantity, price, amount, split_ratio, transaction_date, created_at")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: true })
      .limit(2000),
    supabaseAdmin
      .from("mutual_fund_holdings")
      .select("id, scheme_code, scheme_name, units, current_nav, avg_nav, invested_amount, updated_at")
      .eq("user_id", userId)
      .limit(500),
    supabaseAdmin
      .from("mutual_fund_transactions")
      .select("scheme_code, scheme_name, type, units, nav, amount, split_ratio, transaction_date, created_at")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: true })
      .limit(2000),
    supabaseAdmin
      .from("bond_holdings")
      .select("id, isin, name, quantity, face_value, updated_at")
      .eq("user_id", userId)
      .limit(500),
    supabaseAdmin
      .from("bond_transactions")
      .select("isin, bond_name, type, quantity, price, amount, transaction_date, created_at")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: true })
      .limit(1000),
    supabaseAdmin
      .from("expenses")
      .select("id, title, amount, expense_date, category, account_id, transaction_type, transfer_id")
      .eq("user_id", userId)
      .order("expense_date", { ascending: false })
      .limit(1000),
    supabaseAdmin
      .from("income")
      .select("id, title, amount, received_date, category, account_id, transaction_type, transfer_id")
      .eq("user_id", userId)
      .order("received_date", { ascending: false })
      .limit(1000),
    supabaseAdmin
      .from("transfers")
      .select("id, from_account_id, to_account_id, amount, transfer_date")
      .eq("user_id", userId)
      .order("transfer_date", { ascending: false })
      .limit(500),
    supabaseAdmin
      .from("accounts")
      .select("id, name, type, classification, balance, updated_at")
      .eq("user_id", userId)
      .limit(100),
    supabaseAdmin
      .from("canonical_transactions")
      .select("id, account_id, direction, amount, transaction_date, is_transfer, original_narration")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: false })
      .limit(1000),
    supabaseAdmin
      .from("forex_positions")
      .select("id, pair, status, units, entry_rate, realized_pnl, quote_currency")
      .eq("user_id", userId)
      .limit(500),
  ]);

  // 1. Bank statement discrepancies or failures
  for (const s of stmtRes.data || []) {
    const recStatus = String(s.reconciliation_status || "").toUpperCase();
    if (s.reconciliation_error || ["DISCREPANCY", "FAILED", "REVIEW_REQUIRED", "BLOCKED"].includes(recStatus)) {
      issues.push({
        issue_fingerprint: makeFingerprint(["bank_stmt", s.id]),
        issue_type: recStatus === "FAILED" ? "IMPORT_FAILURE" : "BALANCE_MISMATCH",
        severity: recStatus === "FAILED" || Boolean(s.reconciliation_error) ? "HIGH" : "MEDIUM",
        source_module: "bank_ingestion",
        title: `${s.bank_name || "Bank"} statement requires review (${s.file_name})`,
        description:
          s.reconciliation_error ||
          (recStatus === "FAILED"
            ? `Statement import failed or could not be reconciled.`
            : `Statement reconciliation status is ${recStatus || "REVIEW_REQUIRED"}.`),
        affected_records: [{ table: "bank_statements", id: s.id, file_name: s.file_name, status: s.reconciliation_status }],
        suggested_resolution: "Review extracted transactions or re-upload the full statement period CSV/PDF.",
        confidence_score: recStatus === "FAILED" ? 0.99 : 0.92,
        suggested_correction: { action: "REUPLOAD_OR_REVIEW_STATEMENT", statementId: s.id },
        source_document: s.file_name || null,
      });
    }
  }

  // 2. Quarantined or failed investment statements
  for (const inv of invStmtRes.data || []) {
    const stStatus = String(inv.import_status || inv.status || "").toUpperCase();
    if (["REVIEW_REQUIRED", "FAILED", "QUARANTINED", "BLOCKED"].includes(stStatus)) {
      issues.push({
        issue_fingerprint: makeFingerprint(["inv_stmt", inv.id]),
        issue_type: stStatus === "FAILED" ? "IMPORT_FAILURE" : "QUANTITY_DISCREPANCY",
        severity: "HIGH",
        source_module: "investment_ingestion",
        title: `Investment statement needs verification (${inv.file_name})`,
        description: `Status is ${stStatus}; manual confirmation required before applying holdings changes.`,
        affected_records: [{ table: "investment_statements", id: inv.id, source_type: inv.source_type, status: stStatus }],
        suggested_resolution: "Inspect parsed CAS/broker rows in the statement review banner and approve or discard.",
        confidence_score: 0.95,
        suggested_correction: { action: "REVIEW_QUARANTINED_STATEMENT", statementId: inv.id },
        source_document: inv.file_name || null,
      });
    }
  }

  // 3. Stock cost basis & ledger quantity parity
  const sortedStockTxs = [...(stockTxRes.data || [])].sort((a, b) =>
    String((a as { transaction_date?: string | null; created_at?: string | null }).transaction_date ||
      (a as { created_at?: string | null }).created_at ||
      ""
    ).localeCompare(
      String(
        (b as { transaction_date?: string | null; created_at?: string | null }).transaction_date ||
          (b as { created_at?: string | null }).created_at ||
          ""
      )
    )
  );
  const stockTxQtyMap = new Map<string, number>();
  const dividendEvents: Array<{ symbol: string; date: string; amount: number; source: string }> = [];

  for (const tx of sortedStockTxs) {
    const sym = String(tx.symbol || "").trim().toUpperCase();
    if (!sym) continue;
    const tType = String(tx.type || "").toUpperCase();
    if (tType === "DIVIDEND") {
      const divAmt = roundMoney(Number((tx as { amount?: number | null }).amount) || Number(tx.quantity || 0) * Number((tx as { price?: number | null }).price || 0));
      if (divAmt > 0 && tx.transaction_date) {
        dividendEvents.push({ symbol: sym, date: String(tx.transaction_date).slice(0, 10), amount: divAmt, source: "stock_transactions" });
      }
      continue;
    }
    if (tType === "COUPON_PAYOUT" || tType === "INTEREST" || tType === "TAX" || tType === "FEE" || tType === "DEMERGER") {
      continue;
    }
    if (tType === "SPLIT") {
      const ratio = Number((tx as { split_ratio?: number | null }).split_ratio ?? 0);
      if (Number.isFinite(ratio) && ratio > 0) {
        stockTxQtyMap.set(sym, (stockTxQtyMap.get(sym) || 0) * ratio);
      }
      continue;
    }
    const q = Number(tx.quantity || 0);
    if (!Number.isFinite(q) || q === 0) continue;
    const delta =
      tType === "SELL" || tType === "MERGER_OUT" || tType === "BUYBACK" || tType === "TRANSFER_OUT"
        ? -Math.abs(q)
        : Math.abs(q);
    stockTxQtyMap.set(sym, (stockTxQtyMap.get(sym) || 0) + delta);
  }

  for (const st of stocksRes.data || []) {
    const qty = Number(st.quantity || 0);
    if (qty <= 0) continue;
    if (!(Number(st.avg_buy_price) > 0)) {
      issues.push({
        issue_fingerprint: makeFingerprint(["stock_cost_basis", st.id]),
        issue_type: "COST_BASIS_INCOMPLETE",
        severity: "MEDIUM",
        source_module: "stocks",
        title: `${st.symbol} is missing average cost basis`,
        description: `Average buy price is ₹0 or missing for ${st.symbol}; capital gains calculations will be incomplete.`,
        affected_records: [{ table: "stock_holdings", id: st.id, symbol: st.symbol }],
        suggested_resolution: "Import historical tradebook or update the holding's acquisition cost.",
        confidence_score: 0.98,
        suggested_correction: { action: "SET_AVG_BUY_PRICE", symbol: st.symbol },
        source_document: "stock_holdings",
      });
    }
    const sym = String(st.symbol || "").trim().toUpperCase();
    if (sym && stockTxQtyMap.has(sym)) {
      const ledgerQty = stockTxQtyMap.get(sym) || 0;
      if (Math.abs(qty - ledgerQty) > 0.0001) {
        issues.push({
          issue_fingerprint: makeFingerprint(["stock_qty_parity", st.id]),
          issue_type: "QUANTITY_DISCREPANCY",
          severity: "HIGH",
          source_module: "stocks",
          title: `${st.symbol} holding quantity (${qty}) differs from ledger (${ledgerQty.toFixed(4)})`,
          description: `Holding snapshot shows ${qty} shares while imported trade ledger nets to ${ledgerQty.toFixed(4)}.`,
          affected_records: [{ table: "stock_holdings", id: st.id, symbol: st.symbol, holdingQty: qty, ledgerQty }],
          suggested_resolution: "Check for missing split, bonus, or broker sell transactions.",
          confidence_score: 0.96,
          suggested_correction: { holdingQty: qty, ledgerQty: Number(ledgerQty.toFixed(4)), delta: Number((qty - ledgerQty).toFixed(4)) },
          source_document: "stock_transactions",
        });
      }
    }
  }

  // 4. Mutual Fund unit parity, NAV, cost basis & IDCW dividend matching
  const mfTxUnitMap = new Map<string, number>();
  const sortedMfTxs = [...(mfTxRes.data || [])].sort((a, b) =>
    String(a.transaction_date || a.created_at || "").localeCompare(String(b.transaction_date || b.created_at || ""))
  );
  for (const mtx of sortedMfTxs) {
    const key = String(mtx.scheme_code || mtx.scheme_name || "").trim().toUpperCase();
    if (!key) continue;
    const tType = String(mtx.type || "").toUpperCase();
    if (tType === "DIVIDEND" || tType === "IDCW_PAYOUT") {
      const amt = roundMoney(Number(mtx.amount) || Number(mtx.units || 0) * Number(mtx.nav || 0));
      if (amt > 0 && mtx.transaction_date) {
        dividendEvents.push({ symbol: String(mtx.scheme_name || key), date: String(mtx.transaction_date).slice(0, 10), amount: amt, source: "mutual_fund_transactions" });
      }
      continue;
    }
    if (tType === "SPLIT") {
      const r = Number(mtx.split_ratio ?? 0);
      if (Number.isFinite(r) && r > 0) mfTxUnitMap.set(key, (mfTxUnitMap.get(key) || 0) * r);
      continue;
    }
    if (tType === "DEMERGER" || tType === "TAX" || tType === "FEE") continue;
    const u = Number(mtx.units || 0);
    if (!Number.isFinite(u) || u === 0) continue;
    const delta =
      tType === "SELL" || tType === "SWITCH_OUT" || tType === "REDEEM" || tType === "REDEMPTION" || tType === "SWP" || tType === "MERGER_OUT"
        ? -Math.abs(u)
        : Math.abs(u);
    mfTxUnitMap.set(key, (mfTxUnitMap.get(key) || 0) + delta);
  }

  const DAY_MS = 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  for (const m of mfRes.data || []) {
    const units = Number(m.units || 0);
    if (units <= 0) continue;
    const codeKey = String(m.scheme_code || "").trim().toUpperCase();
    const nameKey = String(m.scheme_name || "").trim().toUpperCase();
    const matchedKey = mfTxUnitMap.has(codeKey) ? codeKey : mfTxUnitMap.has(nameKey) ? nameKey : null;
    if (matchedKey) {
      const ledgerUnits = mfTxUnitMap.get(matchedKey) || 0;
      if (Math.abs(units - ledgerUnits) > 0.001) {
        issues.push({
          issue_fingerprint: makeFingerprint(["mf_unit_parity", m.id]),
          issue_type: "QUANTITY_DISCREPANCY",
          severity: "HIGH",
          source_module: "mutual_funds",
          title: `${m.scheme_name || "Mutual Fund"} units (${units.toFixed(4)}) differ from CAS ledger (${ledgerUnits.toFixed(4)})`,
          description: `Holding shows ${units.toFixed(4)} units while mutual_fund_transactions nets to ${ledgerUnits.toFixed(4)}.`,
          affected_records: [{ table: "mutual_fund_holdings", id: m.id, holdingUnits: units, ledgerUnits }],
          suggested_resolution: "Re-import your CAMS/KFintech CAS statement or reconcile missing SIP/SWP/switch rows.",
          confidence_score: 0.94,
          suggested_correction: { holdingUnits: units, ledgerUnits: Number(ledgerUnits.toFixed(4)) },
          source_document: "mutual_fund_transactions",
        });
      }
    }
    if (!(Number(m.current_nav) > 0)) {
      issues.push({
        issue_fingerprint: makeFingerprint(["missing_mf_nav_row", m.id]),
        issue_type: "MISSING_MARKET_PRICE",
        severity: "MEDIUM",
        source_module: "mutual_funds",
        title: `${m.scheme_name || "Mutual Fund"} lacks latest NAV`,
        description: "Current NAV is missing; valuation falls back to average NAV or invested cost.",
        affected_records: [{ table: "mutual_fund_holdings", id: m.id, scheme: m.scheme_name }],
        suggested_resolution: "Run Mutual Fund NAV refresh or verify AMFI scheme code.",
        confidence_score: 0.97,
        suggested_correction: { action: "REFRESH_AMFI_NAV", schemeCode: m.scheme_code },
        source_document: "mutual_fund_holdings",
      });
    }
    if (!(Number(m.invested_amount) > 0) && !(Number(m.avg_nav) > 0)) {
      issues.push({
        issue_fingerprint: makeFingerprint(["mf_cost_basis", m.id]),
        issue_type: "COST_BASIS_INCOMPLETE",
        severity: "MEDIUM",
        source_module: "mutual_funds",
        title: `${m.scheme_name || "Mutual Fund"} lacks invested cost basis`,
        description: "Neither invested amount nor average purchase NAV is recorded.",
        affected_records: [{ table: "mutual_fund_holdings", id: m.id, scheme: m.scheme_name }],
        suggested_resolution: "Upload consolidated CAS statement to reconstruct purchase lots.",
        confidence_score: 0.98,
        suggested_correction: { action: "UPLOAD_CAS_FOR_COST_BASIS", holdingId: m.id },
        source_document: "mutual_fund_holdings",
      });
    }
    if (m.updated_at) {
      const ageDays = (nowMs - new Date(String(m.updated_at)).getTime()) / DAY_MS;
      if (Number.isFinite(ageDays) && ageDays > 14) {
        issues.push({
          issue_fingerprint: makeFingerprint(["stale_mf", m.id]),
          issue_type: "STALE_DATA",
          severity: "LOW",
          source_module: "mutual_funds",
          title: `Stale Mutual Fund valuation (${m.scheme_name})`,
          description: `Holding was last updated ${Math.floor(ageDays)} days ago.`,
          affected_records: [{ table: "mutual_fund_holdings", id: m.id, updated_at: m.updated_at }],
          suggested_resolution: "Sync latest AMFI NAVs or re-import CAMS/KFintech CAS.",
          confidence_score: 0.9,
          suggested_correction: null,
          source_document: "mutual_fund_holdings",
        });
      }
    }
  }

  // 5. Bond holding vs transaction quantity parity + coupon payout check
  const bondTxQtyMap = new Map<string, number>();
  for (const btx of bondTxRes.data || []) {
    const isinKey = String(btx.isin || btx.bond_name || "").trim().toUpperCase();
    if (!isinKey) continue;
    const tType = String(btx.type || "").toUpperCase();
    if (tType === "COUPON_PAYOUT" || tType === "INTEREST") {
      const cAmt = roundMoney(Number(btx.amount) || Number(btx.quantity || 0) * Number(btx.price || 0));
      if (cAmt > 0 && btx.transaction_date) {
        dividendEvents.push({ symbol: String(btx.bond_name || isinKey), date: String(btx.transaction_date).slice(0, 10), amount: cAmt, source: "bond_transactions" });
      }
      continue;
    }
    const q = Number(btx.quantity || 0);
    if (!Number.isFinite(q) || q === 0) continue;
    const delta = tType === "SELL" || tType === "MATURITY_REDEMPTION" ? -Math.abs(q) : Math.abs(q);
    bondTxQtyMap.set(isinKey, (bondTxQtyMap.get(isinKey) || 0) + delta);
  }
  for (const bh of bondsRes.data || []) {
    const isinKey = String(bh.isin || bh.name || "").trim().toUpperCase();
    const qty = Number(bh.quantity || 0);
    if (isinKey && bondTxQtyMap.has(isinKey)) {
      const lQty = bondTxQtyMap.get(isinKey) || 0;
      if (Math.abs(qty - lQty) > 0.001) {
        issues.push({
          issue_fingerprint: makeFingerprint(["bond_qty_parity", bh.id]),
          issue_type: "QUANTITY_DISCREPANCY",
          severity: "HIGH",
          source_module: "bonds",
          title: `${bh.name || bh.isin} bond quantity (${qty}) differs from ledger (${lQty})`,
          description: `Bond holding has ${qty} units while bond_transactions nets to ${lQty}.`,
          affected_records: [{ table: "bond_holdings", id: bh.id, holdingQty: qty, ledgerQty: lQty }],
          suggested_resolution: "Verify bond buy/maturity redemption entries.",
          confidence_score: 0.94,
          suggested_correction: { holdingQty: qty, ledgerQty: lQty },
          source_document: "bond_transactions",
        });
      }
    }
  }

  // 6. Dividend / Coupon vs Bank Credit (income or canonical CREDIT) matching
  const creditCandidates = [
    ...(incRes.data || []).map((i) => ({
      amount: roundMoney(Number(i.amount || 0)),
      dateMs: Date.parse(`${String(i.received_date || "").slice(0, 10)}T00:00:00Z`),
    })),
    ...(canonRes.data || [])
      .filter((c) => String(c.direction || "").toUpperCase() === "CREDIT")
      .map((c) => ({
        amount: roundMoney(Number(c.amount || 0)),
        dateMs: Date.parse(`${String(c.transaction_date || "").slice(0, 10)}T00:00:00Z`),
      })),
  ].filter((c) => c.amount > 0 && Number.isFinite(c.dateMs));

  for (const ev of dividendEvents.slice(0, 50)) {
    const evMs = Date.parse(`${ev.date}T00:00:00Z`);
    if (!Number.isFinite(evMs)) continue;
    const matched = creditCandidates.some(
      (c) => Math.abs(c.amount - ev.amount) <= 1.0 && Math.abs(c.dateMs - evMs) <= 7 * DAY_MS
    );
    if (!matched) {
      issues.push({
        issue_fingerprint: makeFingerprint(["div_bank_match", ev.symbol, ev.date, ev.amount.toFixed(2)]),
        issue_type: "MISSING_TRANSACTION",
        severity: "LOW",
        source_module: "dividends",
        title: `Dividend/Coupon for ${ev.symbol} (₹${ev.amount.toFixed(2)}) not matched in bank credits`,
        description: `Recorded ${ev.source} payout on ${ev.date} has no matching bank credit within ±7 days.`,
        affected_records: [{ source: ev.source, symbol: ev.symbol, date: ev.date, amount: ev.amount }],
        suggested_resolution: "Import your bank statement covering this date or mark if reinvested/TDS-adjusted.",
        confidence_score: 0.72,
        suggested_correction: { action: "LINK_OR_IMPORT_BANK_CREDIT", amount: ev.amount, date: ev.date },
        source_document: ev.source,
      });
    }
  }

  // 7. Bank canonical deposit/withdrawal parity vs expenses + income + transfers
  if ((canonRes.data || []).length > 0) {
    let canonDebit = 0;
    let canonCredit = 0;
    for (const ct of canonRes.data || []) {
      if (ct.is_transfer) continue;
      const amt = roundMoney(Number(ct.amount || 0));
      if (String(ct.direction || "").toUpperCase() === "DEBIT") canonDebit = addMoney(canonDebit, amt);
      else if (String(ct.direction || "").toUpperCase() === "CREDIT") canonCredit = addMoney(canonCredit, amt);
    }
    let expSum = 0;
    for (const e of expRes.data || []) {
      if (isTransferOrExcludedExpense(e)) continue;
      expSum = addMoney(expSum, roundMoney(Number(e.amount || 0)));
    }
    let incSum = 0;
    for (const i of incRes.data || []) {
      if (isTransferOrExcludedIncome(i)) continue;
      incSum = addMoney(incSum, roundMoney(Number(i.amount || 0)));
    }
    const debitDelta = Math.abs(subMoney(canonDebit, expSum));
    if (canonDebit > 0 && debitDelta > 100 && (expRes.data || []).length < 1000 && (canonRes.data || []).length < 1000) {
      issues.push({
        issue_fingerprint: makeFingerprint(["canon_exp_flow_parity"]),
        issue_type: "BALANCE_MISMATCH",
        severity: "MEDIUM",
        source_module: "bank_ledger",
        title: `Bank withdrawal total (₹${canonDebit.toLocaleString("en-IN")}) differs from expenses ledger (₹${expSum.toLocaleString("en-IN")})`,
        description: `Non-transfer bank debits differ from tracked expenses by ₹${debitDelta.toLocaleString("en-IN")}.`,
        affected_records: [{ canonicalDebits: canonDebit, ledgerExpenses: expSum, difference: debitDelta }],
        suggested_resolution: "Check uncategorized statement withdrawals or manual duplicate entries.",
        confidence_score: 0.85,
        suggested_correction: { expectedDebits: canonDebit, actualExpenses: expSum, difference: debitDelta },
        source_document: "canonical_transactions",
      });
    }
    const creditDelta = Math.abs(subMoney(canonCredit, incSum));
    if (canonCredit > 0 && creditDelta > 100 && (incRes.data || []).length < 1000 && (canonRes.data || []).length < 1000) {
      issues.push({
        issue_fingerprint: makeFingerprint(["canon_inc_flow_parity"]),
        issue_type: "BALANCE_MISMATCH",
        severity: "MEDIUM",
        source_module: "bank_ledger",
        title: `Bank deposit total (₹${canonCredit.toLocaleString("en-IN")}) differs from income ledger (₹${incSum.toLocaleString("en-IN")})`,
        description: `Non-transfer bank credits differ from tracked income by ₹${creditDelta.toLocaleString("en-IN")}.`,
        affected_records: [{ canonicalCredits: canonCredit, ledgerIncome: incSum, difference: creditDelta }],
        suggested_resolution: "Check unmatched bank deposits, refunds, or missing income rows.",
        confidence_score: 0.85,
        suggested_correction: { expectedCredits: canonCredit, actualIncome: incSum, difference: creditDelta },
        source_document: "canonical_transactions",
      });
    }
  }

  for (const acc of accountsRes.data || []) {
    if (acc.updated_at) {
      const ageDays = (nowMs - new Date(String(acc.updated_at)).getTime()) / DAY_MS;
      if (Number.isFinite(ageDays) && ageDays > 60) {
        issues.push({
          issue_fingerprint: makeFingerprint(["stale_account", acc.id]),
          issue_type: "STALE_DATA",
          severity: "LOW",
          source_module: "accounts",
          title: `Account balance may be stale (${acc.name})`,
          description: `Balance for ${acc.name} has not been verified in ${Math.floor(ageDays)} days.`,
          affected_records: [{ table: "accounts", id: acc.id, updated_at: acc.updated_at }],
          suggested_resolution: "Import a recent statement or confirm current account balance.",
          confidence_score: 0.9,
          suggested_correction: null,
          source_document: "accounts",
        });
      }
    }
  }

  for (const tr of transfersRes.data || []) {
    if (!tr.from_account_id || !tr.to_account_id || tr.from_account_id === tr.to_account_id) {
      issues.push({
        issue_fingerprint: makeFingerprint(["unmatched_transfer", tr.id]),
        issue_type: "UNMATCHED_TRANSFER",
        severity: "MEDIUM",
        source_module: "transfers",
        title: `Transfer requires counterpart reconciliation (₹${Number(tr.amount || 0).toFixed(2)})`,
        description: `Transfer dated ${tr.transfer_date} is missing a valid distinct source/destination account match.`,
        affected_records: [{ table: "transfers", id: tr.id, date: tr.transfer_date, amount: tr.amount }],
        suggested_resolution: "Link the corresponding credit/debit entry or verify account IDs.",
        confidence_score: 0.95,
        suggested_correction: { transferId: tr.id },
        source_document: "transfers",
      });
    }
  }

  const seenExp = new Map<string, Array<{ id: string; title: string; amount: number; date: string; accountId: string }>>();
  for (const e of expRes.data || []) {
    const acct = String((e as { account_id?: string }).account_id || "none");
    const key = `${e.expense_date}|${Number(e.amount).toFixed(2)}|${String(e.title || "").trim().toLowerCase()}|${acct}`;
    const arr = seenExp.get(key) || [];
    arr.push({ id: e.id, title: String(e.title || ""), amount: Number(e.amount), date: String(e.expense_date), accountId: acct });
    seenExp.set(key, arr);
  }
  for (const [k, group] of seenExp.entries()) {
    if (group.length >= 2) {
      issues.push({
        issue_fingerprint: makeFingerprint(["dup_exp", k]),
        issue_type: "DUPLICATE_TRANSACTION",
        severity: "MEDIUM",
        source_module: "expenses",
        title: `Possible duplicate expense: ${group[0].title} (₹${group[0].amount.toFixed(2)})`,
        description: `Found ${group.length} matching entries on ${group[0].date}.`,
        affected_records: group.map((g) => ({ table: "expenses", id: g.id, date: g.date, amount: g.amount })),
        suggested_resolution: "Confirm whether both charges were genuine or delete the duplicate entry.",
        confidence_score: 0.82,
        suggested_correction: { duplicateIds: group.map((g) => g.id) },
        source_document: "expenses",
      });
    }
  }

  // 7. Forex positions integrity (missing entry rate/units or closed trade without realized P&L)
  if (!forexRes.error && Array.isArray(forexRes.data)) {
    for (const fx of forexRes.data as Array<{
      id: string;
      pair?: string;
      status?: string;
      units?: number | null;
      entry_rate?: number | null;
      realized_pnl?: number | null;
    }>) {
      const units = Number(fx.units ?? 0);
      const entryRate = Number(fx.entry_rate ?? 0);
      if (fx.status === "OPEN" && (units <= 0 || entryRate <= 0)) {
        issues.push({
          issue_fingerprint: makeFingerprint(["forex_invalid_open", fx.id]),
          issue_type: "QUANTITY_DISCREPANCY",
          severity: "HIGH",
          source_module: "forex",
          title: `Open Forex position ${fx.pair || ""} has incomplete units or entry rate`,
          description: `Position ${fx.id} is OPEN with units=${units} and entry_rate=${entryRate}.`,
          affected_records: [{ table: "forex_positions", id: fx.id, pair: fx.pair }],
          suggested_resolution: "Update the Forex position entry rate/units or delete the malformed record.",
          confidence_score: 0.96,
          suggested_correction: { positionId: fx.id },
          source_document: "forex_positions",
        });
      } else if (fx.status === "CLOSED" && fx.realized_pnl === null) {
        issues.push({
          issue_fingerprint: makeFingerprint(["forex_closed_no_pnl", fx.id]),
          issue_type: "COST_BASIS_INCOMPLETE",
          severity: "MEDIUM",
          source_module: "forex",
          title: `Closed Forex position ${fx.pair || ""} missing realized P&L`,
          description: `Closed position ${fx.id} has no recorded realized_pnl.`,
          affected_records: [{ table: "forex_positions", id: fx.id, pair: fx.pair }],
          suggested_resolution: "Verify the trade exit rate and realized P&L in the Forex Trade Ledger.",
          confidence_score: 0.9,
          suggested_correction: { positionId: fx.id },
          source_document: "forex_positions",
        });
      }
    }
  }

  return issues;
}

export interface ReconciliationIssueEventInput {
  userId: string;
  issueId: string;
  eventType: "DETECTED" | "REOPENED" | "APPROVED" | "RESOLVED" | "DISMISSED" | "NOTE_ADDED";
  previousStatus?: string | null;
  newStatus?: string | null;
  actorRole?: string;
  note?: string | null;
  metadata?: Record<string, unknown>;
}

export async function recordReconciliationIssueEventsBatch(
  events: ReconciliationIssueEventInput[]
): Promise<void> {
  if (events.length === 0) return;
  try {
    const eventsTable = (supabaseAdmin as unknown as {
      from: (t: string) => {
        insert: (
          rows: Record<string, unknown> | Array<Record<string, unknown>>
        ) => Promise<{ error: { code?: string; message?: string } | null }>;
      };
    }).from("reconciliation_issue_events");
    const rows = events.map((params) => ({
      user_id: params.userId,
      issue_id: params.issueId,
      event_type: params.eventType,
      previous_status: params.previousStatus ?? null,
      new_status: params.newStatus ?? null,
      actor_role: params.actorRole || "system",
      note: params.note ?? null,
      metadata: params.metadata ?? {},
    }));
    const CHUNK_SIZE = 100;
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const { error } = await eventsTable.insert(rows.slice(i, i + CHUNK_SIZE));
      if (error && !isMissingRelationError(error)) {
        logger.warn("Failed recording reconciliation_issue_events", "ReconciliationScanner", { error: error.message });
      }
    }
  } catch {
    // Non-blocking audit append
  }
}

export async function recordReconciliationIssueEvent(
  params: ReconciliationIssueEventInput
): Promise<void> {
  await recordReconciliationIssueEventsBatch([params]);
}

export async function syncUserReconciliationIssues(userId: string): Promise<{ detectedCount: number; autoResolvedCount: number }> {
  const [detectedRaw, existingRes] = await Promise.all([
    scanUserReconciliationIssues(userId),
    supabaseAdmin
      .from("reconciliation_issues")
      .select("id, issue_fingerprint, status")
      .eq("user_id", userId),
  ]);

  // Deduplicate detected issues by fingerprint so batch upsert never hits intra-batch conflicts
  const detectedByFp = new Map<string, DetectedReconciliationIssue>();
  for (const issue of detectedRaw) {
    if (!detectedByFp.has(issue.issue_fingerprint)) {
      detectedByFp.set(issue.issue_fingerprint, issue);
    }
  }
  const detected = Array.from(detectedByFp.values());
  const nowIso = new Date().toISOString();

  const existingByFp = new Map<string, { id: string; status: string }>();
  if (!existingRes.error && Array.isArray(existingRes.data)) {
    for (const row of existingRes.data) {
      if (row.issue_fingerprint) {
        existingByFp.set(String(row.issue_fingerprint), {
          id: String(row.id),
          status: String(row.status || "OPEN"),
        });
      }
    }
  }

  const eventsToRecord: ReconciliationIssueEventInput[] = [];
  const newIssues = detected.filter((d) => !existingByFp.has(d.issue_fingerprint));
  const reopenIssues = detected
    .map((d) => ({ issue: d, existing: existingByFp.get(d.issue_fingerprint) }))
    .filter(
      (entry): entry is { issue: DetectedReconciliationIssue; existing: { id: string; status: string } } =>
        Boolean(entry.existing && (entry.existing.status === "RESOLVED" || entry.existing.status === "DISMISSED"))
    );

  // 1. Batch upsert newly detected issues
  if (newIssues.length > 0) {
    const fullRows = newIssues.map((issue) => ({
      user_id: userId,
      ...issue,
      updated_at: nowIso,
    }));

    let upsertErr: { code?: string; message?: string } | null = null;
    let insertedRows: Array<{ id?: string; issue_fingerprint?: string }> = [];

    const fullRes = await supabaseAdmin
      .from("reconciliation_issues")
      .upsert(fullRows as never, { onConflict: "user_id,issue_fingerprint", ignoreDuplicates: true })
      .select("id, issue_fingerprint");

    if (fullRes.error && /column .* does not exist/i.test(fullRes.error.message || "")) {
      const legacyRows = newIssues.map(({ confidence_score: _c, suggested_correction: _s, source_document: _d, ...legacy }) => ({
        user_id: userId,
        ...legacy,
        updated_at: nowIso,
      }));
      const legacyRes = await supabaseAdmin
        .from("reconciliation_issues")
        .upsert(legacyRows as never, { onConflict: "user_id,issue_fingerprint", ignoreDuplicates: true })
        .select("id, issue_fingerprint");
      upsertErr = legacyRes.error;
      insertedRows = (legacyRes.data as Array<{ id?: string; issue_fingerprint?: string }> | null) || [];
    } else {
      upsertErr = fullRes.error;
      insertedRows = (fullRes.data as Array<{ id?: string; issue_fingerprint?: string }> | null) || [];
    }

    if (upsertErr && !isMissingRelationError(upsertErr)) {
      logger.warn("Reconciliation issue batch upsert failed", "ReconciliationScanner", {
        userId,
        count: newIssues.length,
        error: upsertErr.message,
      });
    } else {
      for (const row of insertedRows) {
        if (!row?.id) continue;
        const matched = row.issue_fingerprint ? detectedByFp.get(String(row.issue_fingerprint)) : undefined;
        eventsToRecord.push({
          userId,
          issueId: String(row.id),
          eventType: "DETECTED",
          previousStatus: null,
          newStatus: "OPEN",
          actorRole: "system",
          metadata: matched
            ? {
                confidence_score: matched.confidence_score,
                source_module: matched.source_module,
              }
            : {},
        });
      }
    }
  }

  // 2. Batch reopen previously RESOLVED/DISMISSED issues that persist
  if (reopenIssues.length > 0) {
    const CHUNK = 100;
    const reopenIds = reopenIssues.map((r) => r.existing.id);
    for (let i = 0; i < reopenIds.length; i += CHUNK) {
      const sliceIds = reopenIds.slice(i, i + CHUNK);
      const sliceSet = new Set(sliceIds);
      const { error: reopenErr } = await supabaseAdmin
        .from("reconciliation_issues")
        .update({
          status: "OPEN",
          resolved_at: null,
          updated_at: nowIso,
        })
        .eq("user_id", userId)
        .in("id", sliceIds);

      if (!reopenErr) {
        for (const r of reopenIssues) {
          if (!sliceSet.has(r.existing.id)) continue;
          eventsToRecord.push({
            userId,
            issueId: r.existing.id,
            eventType: "REOPENED",
            previousStatus: r.existing.status,
            newStatus: "OPEN",
            actorRole: "system",
            note: "Discrepancy detected again on reconciliation scan.",
            metadata: {
              confidence_score: r.issue.confidence_score,
              source_module: r.issue.source_module,
            },
          });
        }
      }
    }
  }

  // 3. Batch auto-resolve OPEN issues that no longer reproduce
  let autoResolvedCount = 0;
  try {
    const staleOpenIds: string[] = [];
    for (const [fp, existing] of existingByFp.entries()) {
      if (existing.status === "OPEN" && !detectedByFp.has(fp)) {
        staleOpenIds.push(existing.id);
      }
    }

    if (staleOpenIds.length > 0) {
      const CHUNK = 100;
      for (let i = 0; i < staleOpenIds.length; i += CHUNK) {
        const sliceIds = staleOpenIds.slice(i, i + CHUNK);
        const { error: resolveErr } = await supabaseAdmin
          .from("reconciliation_issues")
          .update({
            status: "RESOLVED",
            resolution_note: "Auto-resolved: source data now reconciles.",
            resolved_at: nowIso,
            updated_at: nowIso,
          })
          .eq("user_id", userId)
          .in("id", sliceIds);

        if (!resolveErr) {
          autoResolvedCount += sliceIds.length;
          for (const iid of sliceIds) {
            eventsToRecord.push({
              userId,
              issueId: iid,
              eventType: "RESOLVED",
              previousStatus: "OPEN",
              newStatus: "RESOLVED",
              actorRole: "system",
              note: "Auto-resolved: source data now reconciles.",
            });
          }
        }
      }
    }
  } catch (err) {
    logger.warn("Reconciliation auto-resolve scan skipped", "ReconciliationScanner", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  await recordReconciliationIssueEventsBatch(eventsToRecord);

  return { detectedCount: detected.length, autoResolvedCount };
}
