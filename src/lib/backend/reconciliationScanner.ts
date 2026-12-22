import { createHash } from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";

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
}

function makeFingerprint(parts: Array<string | number>): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 40);
}

export async function scanUserReconciliationIssues(userId: string): Promise<DetectedReconciliationIssue[]> {
  const issues: DetectedReconciliationIssue[] = [];

  const [stmtRes, invStmtRes, stocksRes, stockTxRes, mfRes, expRes, transfersRes, accountsRes] =
    await Promise.all([
      supabaseAdmin
        .from("bank_statements")
        .select("id, bank_name, file_name, reconciliation_status, reconciliation_error, created_at")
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
        .select("symbol, type, quantity, split_ratio, transaction_date, created_at")
        .eq("user_id", userId)
        .order("transaction_date", { ascending: true })
        .limit(2000),
      supabaseAdmin
        .from("mutual_fund_holdings")
        .select("id, scheme_name, units, current_nav, avg_nav, invested_amount, updated_at")
        .eq("user_id", userId)
        .limit(500),
      supabaseAdmin
        .from("expenses")
        .select("id, title, amount, expense_date, category, account_id")
        .eq("user_id", userId)
        .order("expense_date", { ascending: false })
        .limit(500),
      supabaseAdmin
        .from("transfers")
        .select("id, from_account_id, to_account_id, amount, transfer_date")
        .eq("user_id", userId)
        .order("transfer_date", { ascending: false })
        .limit(200),
      supabaseAdmin
        .from("accounts")
        .select("id, name, balance, updated_at")
        .eq("user_id", userId)
        .limit(100),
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
      });
    }
  }

  // 3. Per-holding missing market prices, cost basis, & ledger quantity parity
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
  for (const tx of sortedStockTxs) {
    const sym = String(tx.symbol || "").trim().toUpperCase();
    if (!sym) continue;
    const tType = String(tx.type || "").toUpperCase();
    if (
      tType === "DIVIDEND" ||
      tType === "COUPON_PAYOUT" ||
      tType === "INTEREST" ||
      tType === "TAX" ||
      tType === "FEE" ||
      tType === "DEMERGER"
    ) {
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
        });
      }
    }
  }

  const DAY_MS = 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  for (const m of mfRes.data || []) {
    const units = Number(m.units || 0);
    if (units <= 0) continue;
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
        });
      }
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
      });
    }
  }

  return issues;
}

export async function syncUserReconciliationIssues(userId: string): Promise<{ detectedCount: number; autoResolvedCount: number }> {
  const detected = await scanUserReconciliationIssues(userId);
  const nowIso = new Date().toISOString();

  for (const issue of detected) {
    const { error: upsertErr } = await supabaseAdmin
      .from("reconciliation_issues")
      .upsert(
        {
          user_id: userId,
          ...issue,
          updated_at: nowIso,
        },
        { onConflict: "user_id,issue_fingerprint", ignoreDuplicates: true }
      );
    if (upsertErr && !isMissingRelationError(upsertErr)) {
      logger.warn("Reconciliation issue upsert failed", "ReconciliationScanner", {
        userId,
        fingerprint: issue.issue_fingerprint,
        error: upsertErr.message,
      });
    }
  }

  let autoResolvedCount = 0;
  try {
    const { data: existingOpen } = await supabaseAdmin
      .from("reconciliation_issues")
      .select("id, issue_fingerprint")
      .eq("user_id", userId)
      .eq("status", "OPEN");

    const activeFingerprints = new Set(detected.map((d) => d.issue_fingerprint));
    const staleOpenIds = (existingOpen || [])
      .filter((row) => row.issue_fingerprint && !activeFingerprints.has(row.issue_fingerprint))
      .map((row) => row.id);

    if (staleOpenIds.length > 0) {
      const { error: resolveErr } = await supabaseAdmin
        .from("reconciliation_issues")
        .update({
          status: "RESOLVED",
          resolution_note: "Auto-resolved: source data now reconciles.",
          resolved_at: nowIso,
          updated_at: nowIso,
        })
        .eq("user_id", userId)
        .in("id", staleOpenIds);
      if (!resolveErr) {
        autoResolvedCount = staleOpenIds.length;
      }
    }
  } catch (err) {
    logger.warn("Reconciliation auto-resolve scan skipped", "ReconciliationScanner", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return { detectedCount: detected.length, autoResolvedCount };
}
