/**
 * Wealth Vault (Real Estate, Insurance, Retirement), Vehicles, and Passive Income Tools for arthaX MCP Server
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { addMoney, roundMoney, subMoney, sumMoney } from "../../utils/money";
import { getLocalDateString } from "../../utils/monthUtils";
import { isMissingRelationError } from "../../utils/supabaseErrors";
import { safeInvalidateCaches, validateUuid, verifyOwnedAccount } from "./helpers";

export type WealthKind = "real_estate" | "insurance" | "retirement";

export interface ManageWealthVaultParams {
  action: "list" | "create" | "update" | "delete";
  kind?: WealthKind;
  id?: string;
  // real_estate
  name?: string;
  propertyType?: "RESIDENTIAL" | "COMMERCIAL" | "LAND" | "REIT_PHYSICAL" | "OTHER";
  purchaseCost?: number;
  currentValuation?: number;
  outstandingLoan?: number;
  linkedLoanAccountId?: string | null;
  monthlyRentalIncome?: number;
  monthlyMaintenanceExpense?: number;
  annualPropertyTax?: number;
  purchaseDate?: string | null;
  notes?: string | null;
  // insurance
  policyName?: string;
  provider?: string;
  policyType?: "LIFE" | "TERM" | "HEALTH" | "CRITICAL_ILLNESS" | "MOTOR" | "HOME" | "OTHER";
  policyNumberMasked?: string | null;
  coverageAmount?: number;
  premiumAmount?: number;
  premiumFrequency?: "MONTHLY" | "QUARTERLY" | "HALF_YEARLY" | "ANNUAL" | "SINGLE";
  renewalDate?: string | null;
  isActive?: boolean;
  // retirement
  accountName?: string;
  schemeType?: "EPF" | "PPF" | "NPS" | "VPF" | "SUPERANNUATION" | "OTHER";
  currentBalance?: number;
  monthlyContribution?: number;
  expectedReturnPct?: number;
  maturityDate?: string | null;
  // shared nominee
  nomineeName?: string | null;
  nomineeRelation?: string | null;
  nomineeSharePct?: number | null;
}

export async function handleManageWealthVault(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageWealthVaultParams
) {
  if (params.action === "list") {
    const [propRes, insRes, retRes] = await Promise.all([
      db.from("real_estate_properties").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
      db.from("insurance_policies").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
      db.from("retirement_accounts").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
    ]);
    if (propRes.error || insRes.error || retRes.error) {
      throw new Error("Failed to load wealth vault records.");
    }

    const properties = propRes.data || [];
    const policies = insRes.data || [];
    const retirementAccounts = retRes.data || [];

    const totalPropertyValuation = sumMoney(properties.map((p) => roundMoney(Number(p.current_valuation) || 0)));
    const totalPropertyLoans = sumMoney(properties.map((p) => roundMoney(Number(p.outstanding_loan) || 0)));
    const totalRetirementCorpus = sumMoney(retirementAccounts.map((r) => roundMoney(Number(r.current_balance) || 0)));
    const lifeCover = sumMoney(
      policies
        .filter((p) => p.is_active && ["LIFE", "TERM"].includes(String(p.policy_type).toUpperCase()))
        .map((p) => roundMoney(Number(p.coverage_amount) || 0))
    );
    const healthCover = sumMoney(
      policies
        .filter((p) => p.is_active && ["HEALTH", "CRITICAL_ILLNESS"].includes(String(p.policy_type).toUpperCase()))
        .map((p) => roundMoney(Number(p.coverage_amount) || 0))
    );

    return {
      properties,
      policies,
      retirementAccounts,
      summary: {
        totalPropertyValuation,
        totalPropertyLoans,
        netRealEstateEquity: subMoney(totalPropertyValuation, totalPropertyLoans),
        totalRetirementCorpus,
        lifeCover,
        healthCover,
      },
    };
  }

  if (!params.kind) throw new Error("kind ('real_estate' | 'insurance' | 'retirement') is required.");

  if (params.action === "create") {
    if (params.kind === "real_estate") {
      if (!params.name?.trim()) throw new Error("Property name is required.");
      if (params.linkedLoanAccountId) await verifyOwnedAccount(db, userId, params.linkedLoanAccountId, "linkedLoanAccountId");
      const { data, error } = await db
        .from("real_estate_properties")
        .insert({
          user_id: userId,
          name: params.name.trim(),
          property_type: params.propertyType || "RESIDENTIAL",
          purchase_cost: params.purchaseCost ?? 0,
          current_valuation: params.currentValuation ?? params.purchaseCost ?? 0,
          outstanding_loan: params.outstandingLoan ?? 0,
          linked_loan_account_id: params.linkedLoanAccountId ?? null,
          monthly_rental_income: params.monthlyRentalIncome ?? 0,
          monthly_maintenance_expense: params.monthlyMaintenanceExpense ?? 0,
          annual_property_tax: params.annualPropertyTax ?? 0,
          purchase_date: params.purchaseDate ?? null,
          nominee_name: params.nomineeName ?? null,
          nominee_relation: params.nomineeRelation ?? null,
          notes: params.notes ?? null,
        })
        .select("*")
        .single();
      if (error) throw new Error(`Failed to create property: ${error.message}`);
      await safeInvalidateCaches(userId, ["ANALYTICS", "PORTFOLIO"]);
      return { success: true, item: data };
    }

    if (params.kind === "insurance") {
      if (!params.policyName?.trim()) throw new Error("policyName is required.");
      const { data, error } = await db
        .from("insurance_policies")
        .insert({
          user_id: userId,
          policy_name: params.policyName.trim(),
          provider: params.provider?.trim() || "",
          policy_type: params.policyType || "LIFE",
          policy_number_masked: params.policyNumberMasked ?? null,
          coverage_amount: params.coverageAmount ?? 0,
          premium_amount: params.premiumAmount ?? 0,
          premium_frequency: params.premiumFrequency || "ANNUAL",
          renewal_date: params.renewalDate ?? null,
          nominee_name: params.nomineeName ?? null,
          nominee_relation: params.nomineeRelation ?? null,
          nominee_share_pct: params.nomineeSharePct ?? null,
          is_active: params.isActive ?? true,
        })
        .select("*")
        .single();
      if (error) throw new Error(`Failed to create insurance policy: ${error.message}`);
      await safeInvalidateCaches(userId, ["TAX", "ANALYTICS", "PORTFOLIO"]);
      return { success: true, item: data };
    }

    // retirement
    if (!params.accountName?.trim()) throw new Error("accountName is required.");
    const { data, error } = await db
      .from("retirement_accounts")
      .insert({
        user_id: userId,
        account_name: params.accountName.trim(),
        scheme_type: params.schemeType || "EPF",
        current_balance: params.currentBalance ?? 0,
        monthly_contribution: params.monthlyContribution ?? 0,
        expected_return_pct: params.expectedReturnPct ?? 8.25,
        maturity_date: params.maturityDate ?? null,
        nominee_name: params.nomineeName ?? null,
        nominee_relation: params.nomineeRelation ?? null,
        nominee_share_pct: params.nomineeSharePct ?? null,
      })
      .select("*")
      .single();
    if (error) throw new Error(`Failed to create retirement account: ${error.message}`);
    await safeInvalidateCaches(userId, ["ANALYTICS", "PORTFOLIO"]);
    return { success: true, item: data };
  }

  const itemId = validateUuid(params.id, "wealth item id");
  const tableMap = {
    real_estate: "real_estate_properties",
    insurance: "insurance_policies",
    retirement: "retirement_accounts",
  } as const;
  const table = tableMap[params.kind];

  if (params.action === "delete") {
    const { data, error } = await db.from(table).delete().eq("id", itemId).eq("user_id", userId).select("id").maybeSingle();
    if (error) throw new Error(`Failed to delete wealth record: ${error.message}`);
    if (!data) throw new Error("Wealth record not found or unauthorized.");
    await safeInvalidateCaches(userId, params.kind === "insurance" ? ["TAX", "ANALYTICS", "PORTFOLIO"] : ["ANALYTICS", "PORTFOLIO"]);
    return { success: true, deleted: true, id: itemId };
  }

  // update
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (params.kind === "real_estate") {
    if (params.linkedLoanAccountId) await verifyOwnedAccount(db, userId, params.linkedLoanAccountId, "linkedLoanAccountId");
    if (params.name !== undefined) patch.name = params.name.trim();
    if (params.propertyType !== undefined) patch.property_type = params.propertyType;
    if (params.purchaseCost !== undefined) patch.purchase_cost = params.purchaseCost;
    if (params.currentValuation !== undefined) patch.current_valuation = params.currentValuation;
    if (params.outstandingLoan !== undefined) patch.outstanding_loan = params.outstandingLoan;
    if (params.linkedLoanAccountId !== undefined) patch.linked_loan_account_id = params.linkedLoanAccountId;
    if (params.monthlyRentalIncome !== undefined) patch.monthly_rental_income = params.monthlyRentalIncome;
    if (params.monthlyMaintenanceExpense !== undefined) patch.monthly_maintenance_expense = params.monthlyMaintenanceExpense;
    if (params.annualPropertyTax !== undefined) patch.annual_property_tax = params.annualPropertyTax;
    if (params.purchaseDate !== undefined) patch.purchase_date = params.purchaseDate;
    if (params.notes !== undefined) patch.notes = params.notes;
  } else if (params.kind === "insurance") {
    if (params.policyName !== undefined) patch.policy_name = params.policyName.trim();
    if (params.provider !== undefined) patch.provider = params.provider.trim();
    if (params.policyType !== undefined) patch.policy_type = params.policyType;
    if (params.policyNumberMasked !== undefined) patch.policy_number_masked = params.policyNumberMasked;
    if (params.coverageAmount !== undefined) patch.coverage_amount = params.coverageAmount;
    if (params.premiumAmount !== undefined) patch.premium_amount = params.premiumAmount;
    if (params.premiumFrequency !== undefined) patch.premium_frequency = params.premiumFrequency;
    if (params.renewalDate !== undefined) patch.renewal_date = params.renewalDate;
    if (params.isActive !== undefined) patch.is_active = params.isActive;
  } else {
    if (params.accountName !== undefined) patch.account_name = params.accountName.trim();
    if (params.schemeType !== undefined) patch.scheme_type = params.schemeType;
    if (params.currentBalance !== undefined) patch.current_balance = params.currentBalance;
    if (params.monthlyContribution !== undefined) patch.monthly_contribution = params.monthlyContribution;
    if (params.expectedReturnPct !== undefined) patch.expected_return_pct = params.expectedReturnPct;
    if (params.maturityDate !== undefined) patch.maturity_date = params.maturityDate;
  }
  if (params.nomineeName !== undefined) patch.nominee_name = params.nomineeName;
  if (params.nomineeRelation !== undefined) patch.nominee_relation = params.nomineeRelation;
  if (params.nomineeSharePct !== undefined && params.kind !== "real_estate") patch.nominee_share_pct = params.nomineeSharePct;

  const { data, error } = await db
    .from(table)
    .update(patch as never)
    .eq("id", itemId)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();

  if (error) throw new Error(`Failed to update wealth record: ${error.message}`);
  if (!data) throw new Error("Wealth record not found or unauthorized.");
  await safeInvalidateCaches(userId, params.kind === "insurance" ? ["TAX", "ANALYTICS", "PORTFOLIO"] : ["ANALYTICS", "PORTFOLIO"]);
  return { success: true, item: data };
}

export interface ManageVehiclesParams {
  action: "list" | "create" | "update" | "delete";
  id?: string;
  name?: string;
  vehicleType?: "CAR" | "TWO_WHEELER" | "EV" | "OTHER";
  registrationMasked?: string | null;
  purchaseCost?: number;
  currentEstimatedValue?: number;
  annualDepreciationPct?: number;
  purchaseDate?: string | null;
  linkedLoanId?: string | null;
  linkedInsuranceId?: string | null;
  notes?: string | null;
}

function enrichVehicle(v: Record<string, unknown>) {
  const purchaseCost = Number(v.purchase_cost) || 0;
  const currentEst = Number(v.current_estimated_value) || 0;
  const depRate = (Number(v.annual_depreciation_pct) || 15) / 100;
  let yearsOwned = 0;
  if (typeof v.purchase_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.purchase_date)) {
    const startMs = Date.parse(v.purchase_date);
    if (Number.isFinite(startMs) && Date.now() > startMs) {
      yearsOwned = (Date.now() - startMs) / (365.25 * 86_400_000);
    }
  }
  const modeledValue =
    yearsOwned > 0 ? roundMoney(purchaseCost * Math.pow(Math.max(0, 1 - depRate), yearsOwned)) : roundMoney(purchaseCost);
  return {
    ...v,
    years_owned: Math.round(yearsOwned * 10) / 10,
    modeled_depreciated_value: modeledValue,
    effective_valuation: currentEst > 0 ? roundMoney(currentEst) : modeledValue,
  };
}

export async function handleManageVehicles(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageVehiclesParams
) {
  if (params.action === "list") {
    const { data, error } = await db
      .from("vehicles")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (error) throw new Error(`Failed to fetch vehicles: ${error.message}`);

    const vehicles = (data || []).map((v) => enrichVehicle(v as Record<string, unknown>));
    return {
      vehicles,
      summary: {
        totalValuation: sumMoney(vehicles.map((v) => roundMoney(v.effective_valuation || 0))),
        count: vehicles.length,
      },
    };
  }

  if (params.action === "create") {
    if (!params.name?.trim()) throw new Error("Vehicle name is required.");
    const { data, error } = await db
      .from("vehicles")
      .insert({
        user_id: userId,
        name: params.name.trim(),
        vehicle_type: params.vehicleType || "CAR",
        registration_masked: params.registrationMasked ?? null,
        purchase_cost: params.purchaseCost ?? 0,
        current_estimated_value: params.currentEstimatedValue ?? params.purchaseCost ?? 0,
        annual_depreciation_pct: params.annualDepreciationPct ?? 15,
        purchase_date: params.purchaseDate ?? null,
        linked_loan_id: params.linkedLoanId ?? null,
        linked_insurance_id: params.linkedInsuranceId ?? null,
        notes: params.notes ?? null,
      })
      .select("*")
      .single();
    if (error) throw new Error(`Failed to create vehicle: ${error.message}`);
    await safeInvalidateCaches(userId, ["ANALYTICS", "PORTFOLIO"]);
    return { success: true, vehicle: enrichVehicle(data as Record<string, unknown>) };
  }

  const vehicleId = validateUuid(params.id, "vehicle id");
  if (params.action === "delete") {
    const { data, error } = await db.from("vehicles").delete().eq("id", vehicleId).eq("user_id", userId).select("id").maybeSingle();
    if (error) throw new Error(`Failed to delete vehicle: ${error.message}`);
    if (!data) throw new Error("Vehicle not found or unauthorized.");
    await safeInvalidateCaches(userId, ["ANALYTICS", "PORTFOLIO"]);
    return { success: true, deleted: true, id: vehicleId };
  }

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (params.name !== undefined) patch.name = params.name.trim();
  if (params.vehicleType !== undefined) patch.vehicle_type = params.vehicleType;
  if (params.registrationMasked !== undefined) patch.registration_masked = params.registrationMasked;
  if (params.purchaseCost !== undefined) patch.purchase_cost = params.purchaseCost;
  if (params.currentEstimatedValue !== undefined) patch.current_estimated_value = params.currentEstimatedValue;
  if (params.annualDepreciationPct !== undefined) patch.annual_depreciation_pct = params.annualDepreciationPct;
  if (params.purchaseDate !== undefined) patch.purchase_date = params.purchaseDate;
  if (params.linkedLoanId !== undefined) patch.linked_loan_id = params.linkedLoanId;
  if (params.linkedInsuranceId !== undefined) patch.linked_insurance_id = params.linkedInsuranceId;
  if (params.notes !== undefined) patch.notes = params.notes;

  const { data, error } = await db
    .from("vehicles")
    .update(patch as never)
    .eq("id", vehicleId)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();

  if (error) throw new Error(`Failed to update vehicle: ${error.message}`);
  if (!data) throw new Error("Vehicle not found or unauthorized.");
  await safeInvalidateCaches(userId, ["ANALYTICS", "PORTFOLIO"]);
  return { success: true, vehicle: enrichVehicle(data as Record<string, unknown>) };
}

export async function handleGetPassiveIncomeSummary(
  db: SupabaseClient<Database>,
  userId: string
) {
  const [incomeRes, stockTxRes, mfTxRes, bondsRes, bondTxRes, propRes, fdRes] = await Promise.all([
    db.from("income").select("id, title, amount, category, received_date").eq("user_id", userId).order("received_date", { ascending: false }).limit(500),
    db.from("stock_transactions").select("id, symbol, type, amount, quantity, price, transaction_date, notes").eq("user_id", userId).limit(500),
    db.from("mutual_fund_transactions").select("id, scheme_name, type, amount, transaction_date, notes").eq("user_id", userId).limit(500),
    db.from("bond_holdings").select("id, quantity, face_value, avg_buy_price, current_price, coupon_rate").eq("user_id", userId),
    db.from("bond_transactions").select("id, isin, type, amount, transaction_date").eq("user_id", userId).limit(500),
    db.from("real_estate_properties").select("id, name, monthly_rental_income, monthly_maintenance_expense, annual_property_tax").eq("user_id", userId),
    db.from("fixed_deposits").select("id, principal_amount, interest_rate_pct, status").eq("user_id", userId),
  ]);

  const optErr = [incomeRes.error, stockTxRes.error, mfTxRes.error, bondsRes.error, bondTxRes.error, propRes.error, fdRes.error].find(
    (err) => err && !isMissingRelationError(err)
  );
  if (optErr) throw new Error(`Failed to aggregate passive income: ${optErr.message}`);

  const today = getLocalDateString(new Date(), "Asia/Kolkata");
  let confirmedDividends = 0;
  let declaredDividends = 0;
  let confirmedInterestAndCoupons = 0;
  let confirmedRental = 0;

  for (const row of incomeRes.data || []) {
    const cat = String(row.category || "").toLowerCase();
    const title = String(row.title || "").toLowerCase();
    const amt = Math.max(0, roundMoney(Number(row.amount) || 0));
    if (amt <= 0) continue;
    if (/\b(dividend|div)\b/.test(cat) || /\b(dividend)\b/.test(title)) confirmedDividends = addMoney(confirmedDividends, amt);
    else if (/\b(interest|coupon|fd|rd)\b/.test(cat) || /\b(interest|coupon)\b/.test(title)) confirmedInterestAndCoupons = addMoney(confirmedInterestAndCoupons, amt);
    else if (/\b(rent|rental)\b/.test(cat) || /\b(rent|rental)\b/.test(title)) confirmedRental = addMoney(confirmedRental, amt);
  }

  for (const st of stockTxRes.data || []) {
    const r = st as Record<string, unknown>;
    if (String(r.type || "").toUpperCase() === "DIVIDEND") {
      const amt = Math.max(0, roundMoney(Number(r.amount || 0) || (Number(r.quantity) || 0) * (Number(r.price) || 0)));
      const txDate = String(r.transaction_date || "").slice(0, 10);
      if ((txDate && txDate > today) || /\bdeclared\b/i.test(String(r.notes || ""))) declaredDividends = addMoney(declaredDividends, amt);
      else confirmedDividends = addMoney(confirmedDividends, amt);
    }
  }

  for (const mf of mfTxRes.data || []) {
    const r = mf as Record<string, unknown>;
    const t = String(r.type || "").toUpperCase();
    if (t.includes("DIVIDEND") || t === "DRIP") {
      const amt = Math.max(0, roundMoney(Number(r.amount || 0)));
      const txDate = String(r.transaction_date || "").slice(0, 10);
      if ((txDate && txDate > today) || /\bdeclared\b/i.test(String(r.notes || ""))) declaredDividends = addMoney(declaredDividends, amt);
      else confirmedDividends = addMoney(confirmedDividends, amt);
    }
  }

  for (const bt of bondTxRes.data || []) {
    const t = String(bt.type || "").toUpperCase();
    if (t === "COUPON_PAYOUT" || t === "INTEREST") {
      confirmedInterestAndCoupons = addMoney(confirmedInterestAndCoupons, Math.max(0, roundMoney(Number(bt.amount) || 0)));
    }
  }

  let expectedAnnualBondCoupons = 0;
  for (const b of bondsRes.data || []) {
    const qty = Number(b.quantity ?? 1) || 1;
    const face = Number(b.face_value ?? b.avg_buy_price ?? b.current_price ?? 0) || 0;
    const rate = Number(b.coupon_rate ?? 0) || 0;
    if (qty > 0 && face > 0 && rate > 0) expectedAnnualBondCoupons = addMoney(expectedAnnualBondCoupons, roundMoney((qty * face * rate) / 100));
  }

  let expectedAnnualFdInterest = 0;
  for (const fd of fdRes.data || []) {
    if (String(fd.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
    const p = Number(fd.principal_amount) || 0;
    const r = Number(fd.interest_rate_pct) || 0;
    if (p > 0 && r > 0) expectedAnnualFdInterest = addMoney(expectedAnnualFdInterest, roundMoney((p * r) / 100));
  }

  const expectedAnnualGrossRental = sumMoney(
    (propRes.data || []).map((p) => roundMoney((Number(p.monthly_rental_income) || 0) * 12))
  );

  const totalConfirmedReceived = sumMoney([confirmedDividends, confirmedInterestAndCoupons, confirmedRental]);
  const totalExpectedAnnual = addMoney(addMoney(expectedAnnualBondCoupons, expectedAnnualFdInterest), expectedAnnualGrossRental);

  return {
    currency: "INR",
    confirmedReceived: {
      dividends: confirmedDividends,
      interestAndCoupons: confirmedInterestAndCoupons,
      rentalIncome: confirmedRental,
      total: totalConfirmedReceived,
    },
    declaredUpcomingDividends: declaredDividends,
    expectedAnnualRunRate: {
      bondCouponsAnnual: expectedAnnualBondCoupons,
      fdInterestAnnual: expectedAnnualFdInterest,
      grossRentalAnnual: expectedAnnualGrossRental,
      totalAnnual: totalExpectedAnnual,
      estimatedMonthlyAverage: roundMoney(totalExpectedAnnual / 12),
    },
  };
}
