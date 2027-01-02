import { addMoney, mulMoney, roundMoney, subMoney } from "@/utils/money";

export type LedgerDirection = "OUTFLOW" | "INFLOW" | "CORPORATE";

export interface TradeAmountInput {
  type?: string | null;
  quantity?: number | string | null;
  price?: number | string | null;
  amount?: number | string | null;
  charges?: number | string | null;
}

export interface TradeAmountBreakdown {
  direction: LedgerDirection;
  grossAmount: number;
  charges: number;
  netAmount: number;
}

const OUTFLOW_TYPES = new Set([
  "BUY",
  "PURCHASE",
  "SIP",
  "RIGHTS",
  "ALLOTMENT",
  "MERGER_IN",
  "SWITCH_IN",
  "DIVIDEND_REINVEST",
  "DRIP",
]);

const INFLOW_TYPES = new Set([
  "SELL",
  "REDEEM",
  "REDEMPTION",
  "SWP",
  "BUYBACK",
  "MERGER_OUT",
  "SWITCH_OUT",
  "DIVIDEND",
  "COUPON_PAYOUT",
  "INTEREST",
]);

const CORPORATE_TYPES = new Set(["BONUS", "SPLIT", "DEMERGER"]);

export function getLedgerDirection(rawType?: string | null): LedgerDirection {
  const t = String(rawType || "BUY").trim().toUpperCase();
  if (CORPORATE_TYPES.has(t)) return "CORPORATE";
  if (INFLOW_TYPES.has(t)) return "INFLOW";
  if (OUTFLOW_TYPES.has(t)) return "OUTFLOW";
  return "OUTFLOW";
}

/**
 * Computes consistent gross, charges, and net cash-impact amounts for investment ledger entries.
 * - Outflows (BUY/SIP/RIGHTS): netAmount = grossAmount + charges
 * - Inflows (SELL/REDEEM/BUYBACK/DIVIDEND): netAmount = max(0, grossAmount - charges)
 * - Corporate non-cash actions (BONUS/SPLIT/DEMERGER): netAmount = grossAmount
 */
export function computeTradeAmounts(input: TradeAmountInput): TradeAmountBreakdown {
  const qty = Math.max(0, Number(input.quantity) || 0);
  const price = Math.max(0, Number(input.price) || 0);
  const charges = Math.max(0, roundMoney(input.charges ?? 0));
  const rawGross = mulMoney(qty, price);
  const storedAmount = Math.max(0, roundMoney(input.amount ?? 0));
  const grossAmount = rawGross > 0 ? rawGross : storedAmount;
  const direction = getLedgerDirection(input.type);

  let netAmount = grossAmount;
  if (direction === "OUTFLOW") {
    netAmount = addMoney(grossAmount, charges);
  } else if (direction === "INFLOW") {
    netAmount = Math.max(0, subMoney(grossAmount, charges));
  }

  return {
    direction,
    grossAmount,
    charges,
    netAmount,
  };
}

export function formatInvestmentSourceLabel(
  source?: string | null,
  notes?: string | null
): string {
  const raw = String(source || "").trim().toUpperCase();
  if (raw === "ZERODHA_CONTRACT_NOTE") return "Zerodha Note";
  if (raw === "ZERODHA_DEMAT_SOT") return "Zerodha SoT";
  if (raw === "ZERODHA_API" || raw === "ZERODHA_KITE") return "Zerodha Kite";
  if (raw === "ZERODHA_TRADEBOOK" || raw === "BROKER_CSV") return "Broker CSV";
  if (raw === "CAMS_CAS" || raw === "KFINTECH_CAS" || raw === "NSDL_CAS" || raw === "CDSL_CAS" || raw === "CAS_STATEMENT") {
    return "CAS Statement";
  }
  if (raw === "MANUAL") return "Manual";

  const noteUpper = String(notes || "").toUpperCase();
  if (noteUpper.includes("ZERODHA CONTRACT NOTE")) return "Zerodha Note";
  if (noteUpper.includes("ZERODHA")) return "Zerodha";
  if (noteUpper.includes("CAS")) return "CAS Statement";
  if (raw) {
    return raw
      .toLowerCase()
      .replace(/_/g, " ")
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }
  return "Manual";
}

export interface TxTypeStyleMeta {
  label: string;
  badgeClass: string;
  amountClass: string;
}

export function getInvestmentTxTypeMeta(rawType?: string | null): TxTypeStyleMeta {
  const t = String(rawType || "BUY").trim().toUpperCase();
  if (t === "BUY" || t === "SIP" || t === "PURCHASE" || t === "RIGHTS" || t === "ALLOTMENT" || t === "SWITCH_IN" || t === "MERGER_IN") {
    return {
      label: t.replace(/_/g, " "),
      badgeClass: "bg-emerald-500/10 text-emerald-400 border border-emerald-500/30",
      amountClass: "text-emerald-400",
    };
  }
  if (t === "SELL" || t === "REDEEM" || t === "REDEMPTION" || t === "SWP" || t === "BUYBACK" || t === "SWITCH_OUT" || t === "MERGER_OUT") {
    return {
      label: t.replace(/_/g, " "),
      badgeClass: "bg-rose-500/10 text-rose-400 border border-rose-500/30",
      amountClass: "text-sky-400",
    };
  }
  if (t === "DIVIDEND" || t === "DIVIDEND_REINVEST" || t === "COUPON_PAYOUT" || t === "INTEREST") {
    return {
      label: t.replace(/_/g, " "),
      badgeClass: "bg-amber-500/10 text-amber-400 border border-amber-500/30",
      amountClass: "text-amber-400",
    };
  }
  return {
    label: t.replace(/_/g, " "),
    badgeClass: "bg-indigo-500/10 text-indigo-400 border border-indigo-500/30",
    amountClass: "text-[var(--app-fg)]",
  };
}

export interface AssetClassMeta {
  label: string;
  badgeClass: string;
}

export function getAssetClassMeta(assetClass?: string | null): AssetClassMeta {
  const ac = String(assetClass || "STOCK").trim().toUpperCase();
  switch (ac) {
    case "STOCK":
      return {
        label: "Stock",
        badgeClass: "bg-sky-500/10 text-sky-400 border border-sky-500/30",
      };
    case "MUTUAL_FUND":
      return {
        label: "Mutual Fund",
        badgeClass: "bg-emerald-500/10 text-emerald-400 border border-emerald-500/30",
      };
    case "BOND":
      return {
        label: "Bond",
        badgeClass: "bg-amber-500/10 text-amber-400 border border-amber-500/30",
      };
    case "BULLION":
      return {
        label: "Bullion",
        badgeClass: "bg-yellow-500/10 text-yellow-400 border border-yellow-500/30",
      };
    case "CRYPTO":
      return {
        label: "Crypto",
        badgeClass: "bg-purple-500/10 text-purple-400 border border-purple-500/30",
      };
    case "FNO":
      return {
        label: "F&O",
        badgeClass: "bg-orange-500/10 text-orange-400 border border-orange-500/30",
      };
    default:
      return {
        label: ac.replace(/_/g, " "),
        badgeClass: "bg-[var(--app-card-elevated)] text-[var(--app-muted)] border border-[var(--app-border)]",
      };
  }
}
