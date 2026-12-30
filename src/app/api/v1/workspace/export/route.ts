import { NextResponse } from "next/server";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiSuccess, apiError, safeServerErrorMessage } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";
import { getLocalDateString } from "@/utils/monthUtils";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { buildXlsxWorkbook, type XlsxSheetSpec } from "@/utils/xlsxExport";

function sanitizeCsvField(val: unknown): string {
  if (val === null || val === undefined) return '""';
  let str = String(val);
  // Mitigate CSV Formula Injection (CWE-1236):
  // Disarm executable formula triggers: =, +, -, @, tab, or carriage return (even with leading whitespace)
  if (/^\s*[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export const maxDuration = 60;

const ALLOWED_EXPORT_FORMATS = new Set(["json", "csv", "xlsx"]);
const ALLOWED_EXPORT_ENTITIES = new Set([
  "all",
  "expenses",
  "income",
  "accounts",
  "canonical_transactions",
  "transactions",
  "portfolio",
  "wealth",
]);

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 10, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    const format = (query.get("format") || "json").toLowerCase().trim();
    const entity = (query.get("entity") || "all").toLowerCase().trim();

    if (!ALLOWED_EXPORT_FORMATS.has(format)) {
      return apiError("Invalid export format. Supported values: json, csv, xlsx.", "BAD_REQUEST", 400, undefined, req);
    }
    if (!ALLOWED_EXPORT_ENTITIES.has(entity)) {
      return apiError("Invalid export entity.", "BAD_REQUEST", 400, undefined, req);
    }
    const safeFilenameEntity = entity.replace(/[^a-z0-9_-]/g, "_");

    try {
      // 1. Fetch user data scoped strictly to authenticated userId with safe memory ceiling
      const EXPORT_ROW_CAP = 25000;
      const safeExportTable = async (
        fn: () => PromiseLike<{ data?: Record<string, unknown>[] | null; error?: { code?: string | null; message?: string | null } | null }>
      ): Promise<{ data: Record<string, unknown>[]; error: { code?: string | null; message?: string | null } | null }> => {
        try {
          const res = await fn();
          if (!res) return { data: [], error: null };
          if (res.error && isMissingRelationError(res.error)) return { data: [], error: null };
          return { data: Array.isArray(res.data) ? res.data : [], error: res.error || null };
        } catch {
          return { data: [], error: null };
        }
      };

      const [
        accountsRes,
        expensesRes,
        incomeRes,
        transfersRes,
        statementsRes,
        canonicalRes,
        auditRes,
        stocksRes,
        mfRes,
        bondsRes,
        bullionRes,
        cryptoRes,
        fnoRes,
        realEstateRes,
        insuranceRes,
        retirementRes,
        reconciliationRes,
        recurringRes,
        journalRes,
        lifeEventsRes,
        documentsRes,
        budgetsRes,
        userSettingsRes,
        familyMembersRes,
        familyGoalsRes,
        familyRespRes,
        familyVaultRes,
        stockTxRes,
        mfTxRes,
        bondTxRes,
        bullionTxRes,
        cryptoTradesRes,
        fnoTradesRes,
        fnoExecutionsRes,
        invStatementsRes,
        snapshotsRes,
        rulesRes,
        recExecRes,
        calcAuditRes,
        revisionsRes,
        gmailStatusRes,
        zerodhaStatusRes,
        binanceStatusRes,
        loansRes,
        fixedDepositsRes,
        vehiclesRes,
        notificationsRes,
        notifPrefsRes,
        aiThreadsRes,
        aiMessagesRes,
        forexPositionsRes,
        forexTradesRes,
      ] = await Promise.all([
        supabaseAdmin.from("accounts").select("*").eq("user_id", userId!),
        supabaseAdmin.from("expenses").select("*").eq("user_id", userId!).order("expense_date", { ascending: false }).limit(EXPORT_ROW_CAP),
        supabaseAdmin.from("income").select("*").eq("user_id", userId!).order("received_date", { ascending: false }).limit(EXPORT_ROW_CAP),
        supabaseAdmin.from("transfers").select("*").eq("user_id", userId!).order("transfer_date", { ascending: false }).limit(EXPORT_ROW_CAP),
        supabaseAdmin.from("bank_statements").select("*").eq("user_id", userId!).order("period_end", { ascending: false }).limit(1000),
        supabaseAdmin.from("canonical_transactions").select("*").eq("user_id", userId!).order("transaction_date", { ascending: false }).limit(EXPORT_ROW_CAP),
        supabaseAdmin.from("financial_audit_logs").select("*").eq("user_id", userId!).order("created_at", { ascending: false }).limit(200),
        supabaseAdmin.from("stock_holdings").select("*").eq("user_id", userId!).limit(5000),
        supabaseAdmin.from("mutual_fund_holdings").select("*").eq("user_id", userId!).limit(5000),
        supabaseAdmin.from("bond_holdings").select("*").eq("user_id", userId!).limit(5000),
        supabaseAdmin.from("bullion_holdings").select("*").eq("user_id", userId!).limit(5000),
        supabaseAdmin.from("crypto_holdings").select("*").eq("user_id", userId!).limit(5000),
        supabaseAdmin.from("fno_positions").select("*").eq("user_id", userId!).limit(5000),
        supabaseAdmin.from("real_estate_properties").select("*").eq("user_id", userId!).limit(1000),
        supabaseAdmin.from("insurance_policies").select("*").eq("user_id", userId!).limit(1000),
        supabaseAdmin.from("retirement_accounts").select("*").eq("user_id", userId!).limit(1000),
        supabaseAdmin.from("reconciliation_issues").select("*").eq("user_id", userId!).limit(2000),
        supabaseAdmin.from("recurring_rules").select("*").eq("user_id", userId!).limit(1000),
        supabaseAdmin.from("investment_journal_entries").select("*").eq("user_id", userId!).limit(2000),
        supabaseAdmin.from("financial_life_events").select("*").eq("user_id", userId!).limit(1000),
        supabaseAdmin.from("financial_document_vault").select("*").eq("user_id", userId!).limit(2000),
        safeExportTable(() => supabaseAdmin.from("budgets").select("*").eq("user_id", userId!).limit(2000)),
        safeExportTable(() => supabaseAdmin.from("user_settings").select("id, tax_rule_overrides, telegram_username, telegram_linked_at, updated_at").eq("id", userId!).limit(10)),
        safeExportTable(() => supabaseAdmin.from("family_members").select("*").eq("user_id", userId!).limit(500)),
        safeExportTable(() => supabaseAdmin.from("family_goals").select("*").eq("user_id", userId!).limit(500)),
        safeExportTable(() => supabaseAdmin.from("family_responsibilities").select("*").eq("user_id", userId!).limit(500)),
        safeExportTable(() => supabaseAdmin.from("family_emergency_vault").select("*").eq("user_id", userId!).limit(500)),
        safeExportTable(() => supabaseAdmin.from("stock_transactions").select("*").eq("user_id", userId!).limit(10000)),
        safeExportTable(() => supabaseAdmin.from("mutual_fund_transactions").select("*").eq("user_id", userId!).limit(10000)),
        safeExportTable(() => supabaseAdmin.from("bond_transactions").select("*").eq("user_id", userId!).limit(5000)),
        safeExportTable(() => supabaseAdmin.from("bullion_transactions").select("*").eq("user_id", userId!).limit(5000)),
        safeExportTable(() => supabaseAdmin.from("crypto_trades").select("*").eq("user_id", userId!).limit(10000)),
        safeExportTable(() => supabaseAdmin.from("fno_trades").select("*").eq("user_id", userId!).limit(10000)),
        safeExportTable(() => supabaseAdmin.from("fno_executions").select("*").eq("user_id", userId!).limit(10000)),
        safeExportTable(() => supabaseAdmin.from("investment_statements").select("*").eq("user_id", userId!).limit(1000)),
        safeExportTable(() => supabaseAdmin.from("net_worth_snapshots").select("*").eq("user_id", userId!).limit(2000)),
        safeExportTable(() => supabaseAdmin.from("user_classification_rules").select("*").eq("user_id", userId!).limit(1000)),
        safeExportTable(() => supabaseAdmin.from("recurring_rule_executions").select("*").eq("user_id", userId!).limit(5000)),
        safeExportTable(() => supabaseAdmin.from("calculation_audit_logs").select("*").eq("user_id", userId!).limit(1000)),
        safeExportTable(() => supabaseAdmin.from("transaction_revisions").select("*").eq("user_id", userId!).limit(10000)),
        safeExportTable(() => supabaseAdmin.from("gmail_integrations").select("id, email_address, sync_status, last_sync_at, created_at").eq("user_id", userId!).limit(20)),
        safeExportTable(() => supabaseAdmin.from("zerodha_integrations").select("id, is_active, last_sync_status, last_sync_at, created_at").eq("user_id", userId!).limit(20)),
        safeExportTable(() => supabaseAdmin.from("binance_integrations").select("id, is_active, auto_sync, last_synced_at, created_at").eq("user_id", userId!).limit(20)),
        safeExportTable(() => supabaseAdmin.from("loans").select("*").eq("user_id", userId!).limit(500)),
        safeExportTable(() => supabaseAdmin.from("fixed_deposits").select("*").eq("user_id", userId!).limit(500)),
        safeExportTable(() => supabaseAdmin.from("vehicles").select("*").eq("user_id", userId!).limit(500)),
        safeExportTable(() => supabaseAdmin.from("in_app_notifications").select("*").eq("user_id", userId!).limit(500)),
        safeExportTable(() => supabaseAdmin.from("notification_preferences").select("*").eq("user_id", userId!).limit(10)),
        safeExportTable(() => supabaseAdmin.from("ai_copilot_threads").select("*").eq("user_id", userId!).limit(200)),
        safeExportTable(() => supabaseAdmin.from("ai_copilot_messages").select("*").eq("user_id", userId!).limit(2000)),
        safeExportTable(() => supabaseAdmin.from("forex_positions").select("*").eq("user_id", userId!).limit(5000)),
        safeExportTable(() => supabaseAdmin.from("forex_trades").select("*").eq("user_id", userId!).limit(10000)),
      ]);

      const requiredError =
        accountsRes.error ||
        expensesRes.error ||
        incomeRes.error ||
        transfersRes.error ||
        statementsRes.error ||
        canonicalRes.error ||
        auditRes.error;
      const optionalErrors = [
        stocksRes.error,
        mfRes.error,
        bondsRes.error,
        bullionRes.error,
        cryptoRes.error,
        fnoRes.error,
        realEstateRes.error,
        insuranceRes.error,
        retirementRes.error,
        reconciliationRes.error,
        recurringRes.error,
        journalRes.error,
        lifeEventsRes.error,
        documentsRes.error,
      ].find((err) => err && !isMissingRelationError(err));
      const queryError = requiredError || optionalErrors;
      if (queryError) {
        logger.error("Workspace export query failed", "WorkspaceExportAPI", queryError);
        return apiError(
          safeServerErrorMessage(queryError, "Failed to export workspace data."),
          "DATABASE_ERROR",
          500,
          undefined,
          req
        );
      }

      const capChecks: Array<[string, number, number]> = [
        ["expenses", (expensesRes.data || []).length, EXPORT_ROW_CAP],
        ["income", (incomeRes.data || []).length, EXPORT_ROW_CAP],
        ["transfers", (transfersRes.data || []).length, EXPORT_ROW_CAP],
        ["canonical_transactions", (canonicalRes.data || []).length, EXPORT_ROW_CAP],
        ["bank_statements", (statementsRes.data || []).length, 1000],
        ["financial_audit_logs", (auditRes.data || []).length, 200],
        ["stock_transactions", stockTxRes.data.length, 10000],
        ["mutual_fund_transactions", mfTxRes.data.length, 10000],
        ["transaction_revisions", revisionsRes.data.length, 10000],
      ];
      const truncatedEntities = capChecks.filter(([, len, cap]) => len >= cap).map(([name]) => name);

      // Enrich financial_document_vault records with short-lived signed URLs when storage is configured
      const rawVaultDocs = (documentsRes.data || []) as Array<Record<string, unknown>>;
      const vaultStorage = (supabaseAdmin as unknown as {
        storage?: { from: (b: string) => { createSignedUrl?: (path: string, exp: number) => Promise<{ data?: { signedUrl?: string } }> } };
      }).storage;
      const docsWithSignedUrls = await Promise.all(
        rawVaultDocs.map(async (doc) => {
          const path = typeof doc.storage_path === "string" ? doc.storage_path : "";
          if (path && vaultStorage && typeof vaultStorage.from === "function") {
            const bucketHandle = vaultStorage.from("financial-vault");
            if (typeof bucketHandle?.createSignedUrl === "function") {
              try {
                const { data: signed } = await bucketHandle.createSignedUrl(path, 3600);
                if (signed?.signedUrl) {
                  return { ...doc, signed_download_url: signed.signedUrl, signed_url_expires_in_seconds: 3600 };
                }
              } catch {
                // Non-blocking if bucket unavailable
              }
            }
          }
          return doc;
        })
      );

      const exportBundle = {
        metadata: {
          user_id: userId,
          exported_at: new Date().toISOString(),
          version: "2.1.0",
          platform: "ArthaX Personal Finance",
          truncated_entities: truncatedEntities,
          is_partial_due_to_row_cap: truncatedEntities.length > 0,
        },
        accounts: accountsRes.data || [],
        budgets: budgetsRes.data,
        user_settings: userSettingsRes.data,
        expenses: expensesRes.data || [],
        income: incomeRes.data || [],
        transfers: transfersRes.data || [],
        bank_statements: statementsRes.data || [],
        investment_statements: invStatementsRes.data,
        canonical_transactions: canonicalRes.data || [],
        net_worth_snapshots: snapshotsRes.data,
        user_classification_rules: rulesRes.data,
        family: {
          members: familyMembersRes.data,
          goals: familyGoalsRes.data,
          responsibilities: familyRespRes.data,
          emergency_vault: familyVaultRes.data,
        },
        portfolio: {
          stocks: stocksRes.data || [],
          stock_transactions: stockTxRes.data,
          mutual_funds: mfRes.data || [],
          mutual_fund_transactions: mfTxRes.data,
          bonds: bondsRes.data || [],
          bond_transactions: bondTxRes.data,
          bullion: bullionRes.data || [],
          bullion_transactions: bullionTxRes.data,
          crypto: cryptoRes.data || [],
          crypto_trades: cryptoTradesRes.data,
          fno_positions: fnoRes.data || [],
          fno_trades: fnoTradesRes.data,
          fno_executions: fnoExecutionsRes.data,
          forex_positions: forexPositionsRes.data,
          forex_trades: forexTradesRes.data,
        },
        wealth_vault: {
          real_estate_properties: realEstateRes.data || [],
          insurance_policies: insuranceRes.data || [],
          retirement_accounts: retirementRes.data || [],
          loans: loansRes.data || [],
          fixed_deposits: fixedDepositsRes.data || [],
          vehicles: vehiclesRes.data || [],
          financial_life_events: lifeEventsRes.data || [],
          financial_document_vault: docsWithSignedUrls,
        },
        notifications: {
          items: notificationsRes.data || [],
          preferences: notifPrefsRes.data || [],
        },
        ai_copilot: {
          threads: aiThreadsRes.data || [],
          messages: aiMessagesRes.data || [],
        },
        integrations: {
          gmail: gmailStatusRes.data,
          zerodha: zerodhaStatusRes.data,
          binance: binanceStatusRes.data,
        },
        investment_journal: journalRes.data || [],
        reconciliation_issues: reconciliationRes.data || [],
        recurring_rules: recurringRes.data || [],
        recurring_rule_executions: recExecRes.data,
        calculation_audit_logs: calcAuditRes.data,
        transaction_revisions: revisionsRes.data,
        audit_trail: auditRes.data || [],
      };

      if (format === "csv") {
        let csvContent = "\uFEFF"; // UTF-8 BOM for Microsoft Excel compatibility
        const nowStr = getLocalDateString(new Date(), "Asia/Kolkata");

        if (entity === "expenses" || entity === "all") {
          csvContent += "=== EXPENSES ===\n";
          csvContent += "ID,Date,Title,Category,Amount,Account_ID,Merchant,Notes\n";
          for (const e of exportBundle.expenses) {
            csvContent += `${sanitizeCsvField(e.id)},${sanitizeCsvField(e.expense_date)},${sanitizeCsvField(e.title)},${sanitizeCsvField(e.category)},${sanitizeCsvField(e.amount)},${sanitizeCsvField(e.account_id)},${sanitizeCsvField(e.merchant_name ?? e.merchant)},${sanitizeCsvField(e.notes)}\n`;
          }
        }

        if (entity === "income" || entity === "all") {
          csvContent += "\n=== INCOME ===\n";
          csvContent += "ID,Date,Title,Category,Amount,Account_ID,Notes\n";
          for (const i of exportBundle.income) {
            csvContent += `${sanitizeCsvField(i.id)},${sanitizeCsvField(i.received_date)},${sanitizeCsvField(i.title)},${sanitizeCsvField(i.category)},${sanitizeCsvField(i.amount)},${sanitizeCsvField(i.account_id)},${sanitizeCsvField(i.notes)}\n`;
          }
        }

        if (entity === "accounts" || entity === "all") {
          csvContent += "\n=== ACCOUNTS ===\n";
          csvContent += "ID,Name,Type,Classification,Balance,Last_Four,Active\n";
          for (const a of exportBundle.accounts) {
            csvContent += `${sanitizeCsvField(a.id)},${sanitizeCsvField(a.name)},${sanitizeCsvField(a.type)},${sanitizeCsvField(a.classification)},${sanitizeCsvField(a.balance)},${sanitizeCsvField(a.last_four)},${sanitizeCsvField(a.is_active)}\n`;
          }
        }

        if (entity === "canonical_transactions" || entity === "transactions" || entity === "all") {
          csvContent += "\n=== CANONICAL TRANSACTIONS ===\n";
          csvContent += "ID,Date,Direction,Amount,Currency,Category,Channel,Narration,Merchant,Reference\n";
          for (const t of exportBundle.canonical_transactions) {
            csvContent += `${sanitizeCsvField(t.id)},${sanitizeCsvField(t.transaction_date)},${sanitizeCsvField(t.direction)},${sanitizeCsvField(t.amount)},${sanitizeCsvField(t.currency)},${sanitizeCsvField(t.category)},${sanitizeCsvField(t.channel)},${sanitizeCsvField(t.original_narration)},${sanitizeCsvField(t.merchant_name)},${sanitizeCsvField(t.transaction_reference)}\n`;
          }
        }

        if (entity === "portfolio" || entity === "all") {
          csvContent += "\n=== PORTFOLIO HOLDINGS ===\n";
          csvContent += "Asset_Class,Identifier,Quantity_Or_Units,Avg_Buy_Price,Current_Price_Or_NAV,Status_Or_Source\n";
          for (const s of exportBundle.portfolio.stocks) {
            csvContent += `${sanitizeCsvField("STOCK")},${sanitizeCsvField(s.symbol ?? s.company_name)},${sanitizeCsvField(s.quantity)},${sanitizeCsvField(s.avg_buy_price ?? s.avg_price)},${sanitizeCsvField(s.current_price ?? s.ltp)},${sanitizeCsvField(s.source ?? s.exchange)}\n`;
          }
          for (const mf of exportBundle.portfolio.mutual_funds) {
            csvContent += `${sanitizeCsvField("MUTUAL_FUND")},${sanitizeCsvField(mf.scheme_name ?? mf.isin)},${sanitizeCsvField(mf.units)},${sanitizeCsvField(mf.avg_nav)},${sanitizeCsvField(mf.current_nav)},${sanitizeCsvField(mf.folio_number)}\n`;
          }
          for (const b of exportBundle.portfolio.bonds) {
            csvContent += `${sanitizeCsvField("BOND")},${sanitizeCsvField(b.name ?? b.bond_name ?? b.isin)},${sanitizeCsvField(b.quantity ?? b.units)},${sanitizeCsvField(b.avg_buy_price ?? b.issue_price ?? b.buy_price)},${sanitizeCsvField(b.current_price ?? b.face_value)},${sanitizeCsvField(b.bond_type)}\n`;
          }
          for (const g of exportBundle.portfolio.bullion) {
            const bullionIdentifier = g.metal
              ? (g.name ? `${g.metal} (${g.name})` : g.metal)
              : (g.metal_type ?? g.title);
            const rawQty = Number(g.quantity);
            const bullionWeight =
              g.weight_grams != null && Number.isFinite(rawQty) && rawQty > 1
                ? +(Number(g.weight_grams) * rawQty).toFixed(4)
                : g.weight_grams;
            csvContent += `${sanitizeCsvField("BULLION")},${sanitizeCsvField(bullionIdentifier)},${sanitizeCsvField(bullionWeight)},${sanitizeCsvField(g.buy_price_per_gram ?? g.purchase_price_per_gram ?? g.total_buy_price ?? g.total_cost)},${sanitizeCsvField(g.purity)},${sanitizeCsvField(g.storage_location ?? g.storage_type)}\n`;
          }
          for (const c of exportBundle.portfolio.crypto) {
            csvContent += `${sanitizeCsvField("CRYPTO")},${sanitizeCsvField(c.asset)},${sanitizeCsvField(c.total_quantity ?? c.quantity ?? c.total_balance)},${sanitizeCsvField(c.avg_buy_price_usd)},${sanitizeCsvField(c.current_price_usd)},${sanitizeCsvField(c.source ?? c.name ?? "BINANCE")}\n`;
          }
          for (const f of exportBundle.portfolio.fno_positions) {
            csvContent += `${sanitizeCsvField("FNO")},${sanitizeCsvField(f.symbol)},${sanitizeCsvField(f.quantity)},${sanitizeCsvField(f.avg_price ?? f.entry_price)},${sanitizeCsvField(f.ltp ?? f.exit_price)},${sanitizeCsvField(f.status)}\n`;
          }
        }

        if (entity === "wealth" || entity === "all") {
          csvContent += "\n=== WEALTH VAULT (REAL ESTATE, INSURANCE, RETIREMENT) ===\n";
          csvContent += "Module,Name,Type_Or_Scheme,Valuation_Or_Coverage_Or_Balance,Loan_Or_Premium,Notes_Or_Renewal\n";
          for (const p of exportBundle.wealth_vault.real_estate_properties) {
            csvContent += `${sanitizeCsvField("REAL_ESTATE")},${sanitizeCsvField(p.name)},${sanitizeCsvField(p.property_type)},${sanitizeCsvField(p.current_valuation)},${sanitizeCsvField(p.outstanding_loan)},${sanitizeCsvField(p.notes)}\n`;
          }
          for (const ins of exportBundle.wealth_vault.insurance_policies) {
            csvContent += `${sanitizeCsvField("INSURANCE")},${sanitizeCsvField(ins.policy_name)},${sanitizeCsvField(ins.policy_type)},${sanitizeCsvField(ins.coverage_amount)},${sanitizeCsvField(ins.premium_amount)},${sanitizeCsvField(ins.renewal_date)}\n`;
          }
          for (const ret of exportBundle.wealth_vault.retirement_accounts) {
            csvContent += `${sanitizeCsvField("RETIREMENT")},${sanitizeCsvField(ret.account_name)},${sanitizeCsvField(ret.scheme_type)},${sanitizeCsvField(ret.current_balance)},${sanitizeCsvField(ret.monthly_contribution)},${sanitizeCsvField(ret.maturity_date)}\n`;
          }
        }

        return new NextResponse(csvContent, {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="arthax_export_${safeFilenameEntity}_${nowStr}.csv"`,
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (format === "xlsx") {
        const nowStr = getLocalDateString(new Date(), "Asia/Kolkata");
        const sheets: XlsxSheetSpec[] = [];
        if (entity === "accounts" || entity === "all") {
          sheets.push({
            name: "Accounts",
            columns: ["Name", "Type", "Classification", "Balance", "Credit Limit"],
            rows: exportBundle.accounts.map((a: Record<string, unknown>) => [
              String(a.name || ""),
              String(a.type || ""),
              String(a.classification || ""),
              Number(a.balance || 0),
              a.credit_limit != null ? Number(a.credit_limit) : null,
            ]),
          });
        }
        if (entity === "expenses" || entity === "all") {
          sheets.push({
            name: "Expenses",
            columns: ["Date", "Title", "Category", "Amount", "Merchant", "Notes"],
            rows: exportBundle.expenses.map((e: Record<string, unknown>) => [
              String(e.expense_date || ""),
              String(e.title || ""),
              String(e.category || ""),
              Number(e.amount || 0),
              String(e.merchant_name || ""),
              String(e.notes || ""),
            ]),
          });
        }
        if (entity === "income" || entity === "all") {
          sheets.push({
            name: "Income",
            columns: ["Date", "Title", "Category", "Amount", "Notes"],
            rows: exportBundle.income.map((i: Record<string, unknown>) => [
              String(i.received_date || ""),
              String(i.title || ""),
              String(i.category || ""),
              Number(i.amount || 0),
              String(i.notes || ""),
            ]),
          });
        }
        if (entity === "portfolio" || entity === "all") {
          sheets.push({
            name: "Stocks",
            columns: ["Symbol", "Exchange", "Qty", "Avg Buy Price", "Current Price"],
            rows: exportBundle.portfolio.stocks.map((s: Record<string, unknown>) => [
              String(s.symbol || ""),
              String(s.exchange || ""),
              Number(s.quantity || 0),
              Number(s.avg_buy_price || 0),
              Number(s.current_price || 0),
            ]),
          });
          sheets.push({
            name: "MutualFunds",
            columns: ["Scheme", "Code", "Category", "Units", "Avg NAV", "Current NAV"],
            rows: exportBundle.portfolio.mutual_funds.map((m: Record<string, unknown>) => [
              String(m.scheme_name || ""),
              String(m.scheme_code || ""),
              String(m.category || ""),
              Number(m.units || 0),
              Number(m.avg_nav || 0),
              Number(m.current_nav || 0),
            ]),
          });
        }
        if (entity === "wealth" || entity === "all") {
          sheets.push({
            name: "Loans_And_FDs",
            columns: ["Kind", "Name", "Institution", "Principal_Or_Outstanding", "Rate_Pct", "Maturity_Or_Due"],
            rows: [
              ...exportBundle.wealth_vault.loans.map((l: Record<string, unknown>) => [
                "LOAN",
                String(l.name || ""),
                String(l.lender || ""),
                Number(l.outstanding_principal || 0),
                Number(l.annual_interest_rate || 0),
                String(l.maturity_date || ""),
              ]),
              ...exportBundle.wealth_vault.fixed_deposits.map((f: Record<string, unknown>) => [
                "FIXED_DEPOSIT",
                String(f.deposit_name || f.bank_name || ""),
                String(f.bank_name || ""),
                Number(f.principal_amount || 0),
                Number(f.interest_rate_pct || 0),
                String(f.maturity_date || ""),
              ]),
            ],
          });
        }

        const workbookBytes = buildXlsxWorkbook(sheets);
        return new NextResponse(Buffer.from(workbookBytes), {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "Content-Disposition": `attachment; filename="arthax_export_${safeFilenameEntity}_${nowStr}.xlsx"`,
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      logger.info("Workspace export generated", "WorkspaceExportAPI", {
        userId,
        format,
        entity,
        isPartial: truncatedEntities.length > 0,
      });

      // JSON format
      return apiSuccess(exportBundle, undefined, 200, req);
    } catch (err: unknown) {
      logger.error("Workspace export failed", "WorkspaceExportAPI", {
        error: err instanceof Error ? err.message : String(err),
      });
      return apiError("Failed to export workspace data.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
  },
});
