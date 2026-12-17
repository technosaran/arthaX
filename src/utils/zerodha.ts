import crypto from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { getAutoLoginCredentials, performZerodhaAutoLogin } from "@/utils/zerodhaAutoLogin";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { addMoney, roundMoney } from "@/utils/money";
import { encryptSensitiveData, decryptSensitiveData } from "@/utils/crypto";

export interface ZerodhaProfile {
  client_id: string;
  user_name: string;
  user_type?: string;
  email?: string;
  broker?: string;
  exchanges?: string[];
  products?: string[];
  order_types?: string[];
}

export interface ZerodhaIntegrationRecord {
  id: string;
  user_id: string;
  api_key: string;
  api_secret: string;
  access_token: string | null;
  public_token: string | null;
  request_token: string | null;
  token_generated_at: string | null;
  user_profile: ZerodhaProfile | null;
  last_sync_at: string | null;
  last_sync_status: string | null;
  last_sync_error: string | null;
  last_sync_summary: {
    stocks_synced: number;
    fno_synced: number;
    mf_synced: number;
    wallet_balance?: number;
  } | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Checks if a token was generated today after 6:00 AM IST (when Zerodha daily sessions reset).
 */
export function isTokenValidToday(tokenGeneratedAt: string | null): boolean {
  if (!tokenGeneratedAt) return false;

  const tokenDate = new Date(tokenGeneratedAt);
  const now = new Date();

  // Convert to IST (UTC + 5:30)
  const istOffset = 5.5 * 60 * 60 * 1000;
  const tokenIst = new Date(tokenDate.getTime() + istOffset);
  const nowIst = new Date(now.getTime() + istOffset);

  // Check if same day
  const isSameDay =
    tokenIst.getUTCFullYear() === nowIst.getUTCFullYear() &&
    tokenIst.getUTCMonth() === nowIst.getUTCMonth() &&
    tokenIst.getUTCDate() === nowIst.getUTCDate();

  // Zerodha session reset time is 6:00 AM IST
  if (isSameDay) {
    // If token generated today, check if now passed 6 AM but token was before 6 AM
    if (nowIst.getUTCHours() >= 6 && tokenIst.getUTCHours() < 6) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Fetch integration status for a given user.
 */
export async function getZerodhaIntegration(userId: string): Promise<{
  configured: boolean;
  connected: boolean;
  integration: ZerodhaIntegrationRecord | null;
  isTokenExpired: boolean;
}> {
  try {
    const { data } = await supabaseAdmin
      .from("zerodha_integrations")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();

    let record = data;
    const envApiKey = process.env.ZERODHA_API_KEY;
    const envApiSecret = process.env.ZERODHA_API_SECRET;
    const rawAuthorized = (process.env.ZERODHA_AUTHORIZED_USER_ID || "").trim();
    const authorizedUserIds = rawAuthorized
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    const isAuthorizedOwner =
      (authorizedUserIds.length > 0 && authorizedUserIds.includes(userId)) ||
      (process.env.NODE_ENV !== "production" && userId === "default_user");

    if (!record && envApiKey && envApiSecret && isAuthorizedOwner) {
      const encryptedSecret = encryptSensitiveData(envApiSecret, "broker-credentials");
      const { data: upserted } = await supabaseAdmin
        .from("zerodha_integrations")
        .upsert(
          {
            user_id: userId,
            api_key: envApiKey,
            api_secret: encryptedSecret,
          },
          { onConflict: "user_id" }
        )
        .select("*")
        .maybeSingle();
      if (upserted) {
        record = upserted;
      }
    }

    if (!record) {
      return {
        configured: Boolean(isAuthorizedOwner && envApiKey && envApiSecret),
        connected: false,
        integration: null,
        isTokenExpired: true,
      };
    }

    // Decrypt credentials transparently with fallback support
    const decryptedRecord: ZerodhaIntegrationRecord = {
      ...record,
      api_secret: decryptSensitiveData(record.api_secret, "broker-credentials") || "",
      access_token: decryptSensitiveData(record.access_token, "broker-credentials"),
      public_token: decryptSensitiveData(record.public_token, "broker-credentials"),
      request_token: decryptSensitiveData(record.request_token, "broker-credentials"),
    };

    const tokenValid = isTokenValidToday(decryptedRecord.token_generated_at);
    const hasAccessToken = Boolean(decryptedRecord.access_token);

    return {
      configured: Boolean(decryptedRecord.api_key && decryptedRecord.api_secret),
      connected: hasAccessToken && tokenValid,
      integration: decryptedRecord,
      isTokenExpired: !tokenValid,
    };
  } catch (err) {
    logger.error("Failed to get Zerodha integration", "Zerodha", err);
    return {
      configured: false,
      connected: false,
      integration: null,
      isTokenExpired: true,
    };
  }
}

interface KiteApiResponse<T = Record<string, unknown>> {
  status?: string;
  message?: string;
  error_type?: string;
  data?: T;
}

async function parseKiteJson<T = Record<string, unknown>>(res: Response, label: string): Promise<KiteApiResponse<T>> {
  if (typeof res.text === "function") {
    const text = await res.text().catch(() => "");
    if (!text) {
      if (!res.ok) {
        throw new Error(`${label} failed with HTTP ${res.status}`);
      }
      return {};
    }
    try {
      return JSON.parse(text) as KiteApiResponse<T>;
    } catch {
      throw new Error(`${label} returned invalid non-JSON response (HTTP ${res.status})`);
    }
  }
  if (typeof res.json === "function") {
    try {
      return (await res.json()) as KiteApiResponse<T>;
    } catch {
      throw new Error(`${label} returned invalid non-JSON response (HTTP ${res.status})`);
    }
  }
  throw new Error(`${label} failed with HTTP ${res.status}`);
}

async function fetchKiteGet<T = Record<string, unknown>>(
  url: string,
  apiKey: string,
  accessToken: string,
  label: string
): Promise<KiteApiResponse<T>> {
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      headers: {
        "X-Kite-Version": "3",
        Authorization: `token ${apiKey}:${accessToken}`,
      },
      signal: AbortSignal.timeout(12_000),
    });

    if ((res.status === 429 || res.status >= 500) && attempt === 0) {
      const retryAfter = Number(res.headers?.get?.("retry-after") || "0");
      if (!isTest) {
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(2000, retryAfter * 1000) : 350;
        await new Promise((r) => setTimeout(r, delayMs));
      }
      continue;
    }

    const json = await parseKiteJson<T>(res, label);
    if (!res.ok || json.status === "error") {
      const err = new Error(json.message || `${label} failed (HTTP ${res.status})`);
      (err as Error & { errorType?: string; status?: number }).errorType = json.error_type;
      (err as Error & { errorType?: string; status?: number }).status = res.status;
      throw err;
    }
    return json;
  }
  throw new Error(`${label} failed after retry`);
}

/**
 * Exchange request_token for an access_token with Kite Connect API.
 */
export async function exchangeRequestToken(
  apiKey: string,
  apiSecret: string,
  requestToken: string
): Promise<{
  success: boolean;
  accessToken?: string;
  publicToken?: string;
  profile?: ZerodhaProfile;
  error?: string;
}> {
  try {
    // Checksum formula: SHA-256(api_key + request_token + api_secret)
    const rawString = `${apiKey}${requestToken}${apiSecret}`;
    const checksum = crypto.createHash("sha256").update(rawString).digest("hex");

    const params = new URLSearchParams();
    params.append("api_key", apiKey);
    params.append("request_token", requestToken);
    params.append("checksum", checksum);

    const response = await fetch("https://api.kite.trade/session/token", {
      method: "POST",
      headers: {
        "X-Kite-Version": "3",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
      signal: AbortSignal.timeout(12_000),
    });

    const json = await parseKiteJson<{
      access_token: string;
      public_token?: string;
      user_id: string;
      user_name?: string;
      user_type?: string;
      email?: string;
      broker?: string;
      exchanges?: string[];
      products?: string[];
      order_types?: string[];
    }>(response, "Zerodha token exchange");

    if (!response.ok || json.status === "error" || !json.data) {
      return {
        success: false,
        error: json.message || "Failed to exchange request token with Zerodha",
      };
    }

    const data = json.data;
    return {
      success: true,
      accessToken: data.access_token,
      publicToken: data.public_token,
      profile: {
        client_id: data.user_id,
        user_name: data.user_name || "",
        user_type: data.user_type || "",
        email: data.email || "",
        broker: data.broker || "ZERODHA",
        exchanges: data.exchanges || [],
        products: data.products || [],
        order_types: data.order_types || [],
      },
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Network error while connecting to Zerodha Kite API";
    logger.error("Error exchanging request token", "ZerodhaAPI", err);
    return {
      success: false,
      error: msg,
    };
  }
}

export interface KiteStockHolding {
  tradingsymbol?: string;
  exchange?: string;
  isin?: string;
  quantity?: number;
  t1_quantity?: number;
  average_price?: number;
  last_price?: number;
  close_price?: number;
  pnl?: number;
}

export interface KiteFnoPosition {
  tradingsymbol?: string;
  exchange?: string;
  product?: string;
  quantity?: number;
  overnight_quantity?: number;
  buy_quantity?: number;
  sell_quantity?: number;
  buy_price?: number;
  sell_price?: number;
  average_price?: number;
  last_price?: number;
  close_price?: number;
  pnl?: number;
  unrealised?: number;
  realised?: number;
  m2m?: number;
  lot_size?: number;
  multiplier?: number;
  expiry?: string;
  margin?: number;
  required_margin?: number;
  spot_price?: number;
  underlying_price?: number;
  iv?: number;
  greeks?: Record<string, unknown>;
}

export interface KiteMfHolding {
  tradingsymbol?: string;
  folio?: string;
  fund?: string;
  quantity?: number;
  average_price?: number;
  last_price?: number;
}

/**
 * Fetch Stock Holdings from Kite Connect.
 */
export async function fetchKiteHoldings(apiKey: string, accessToken: string) {
  const json = await fetchKiteGet<KiteStockHolding[]>(
    "https://api.kite.trade/portfolio/holdings",
    apiKey,
    accessToken,
    "Failed to fetch stock holdings from Zerodha"
  );
  return json.data || [];
}

/**
 * Fetch F&O Positions from Kite Connect.
 */
export async function fetchKitePositions(apiKey: string, accessToken: string) {
  const json = await fetchKiteGet<{ net: KiteFnoPosition[]; day: KiteFnoPosition[] }>(
    "https://api.kite.trade/portfolio/positions",
    apiKey,
    accessToken,
    "Failed to fetch F&O positions from Zerodha"
  );
  return json.data || { net: [], day: [] };
}

/**
 * Fetch Mutual Fund Holdings from Kite Connect (Coin DEMAT).
 */
export async function fetchKiteMfHoldings(apiKey: string, accessToken: string) {
  try {
    const json = await fetchKiteGet<KiteMfHolding[]>(
      "https://api.kite.trade/mf/holdings",
      apiKey,
      accessToken,
      "Failed to fetch mutual fund holdings from Zerodha"
    );
    return json.data || [];
  } catch (err: unknown) {
    const typed = err as { errorType?: string };
    if (typed?.errorType === "GeneralException") {
      return [];
    }
    throw err;
  }
}

export interface ZerodhaMarginSegment {
  enabled?: boolean;
  net?: number;
  available?: {
    live_balance?: number;
    cash?: number;
    collateral?: number;
    opening_balance?: number;
    intraday_payin?: number;
  };
}

export interface ZerodhaMarginsPayload {
  equity?: ZerodhaMarginSegment;
  commodity?: ZerodhaMarginSegment;
}

function extractCashOnlyMargin(segment?: ZerodhaMarginSegment | null): number {
  if (!segment) return 0;
  const avail = segment.available;
  if (typeof avail?.live_balance === "number" && Number.isFinite(avail.live_balance)) {
    return roundMoney(avail.live_balance);
  }
  if (typeof avail?.cash === "number" && Number.isFinite(avail.cash)) {
    return roundMoney(avail.cash);
  }
  if (typeof segment.net === "number" && Number.isFinite(segment.net)) {
    // Subtract pledged collateral so securities already counted in holdings are never double-counted as cash
    const collateral =
      typeof avail?.collateral === "number" && Number.isFinite(avail.collateral)
        ? Math.max(0, avail.collateral)
        : 0;
    return roundMoney(segment.net - collateral);
  }
  return 0;
}

/**
 * Computes cash-only Zerodha broker margin balance across equity and commodity segments,
 * excluding pledged collateral to avoid double-counting held stocks/mutual funds in net worth.
 */
export function computeZerodhaCashMarginBalance(margins?: ZerodhaMarginsPayload | null): number {
  if (!margins) return 0;
  return addMoney(extractCashOnlyMargin(margins.equity), extractCashOnlyMargin(margins.commodity));
}

/**
 * Fetch Cash Balance / Margins (Zerodha Wallet) from Kite Connect.
 */
export async function fetchKiteMargins(apiKey: string, accessToken: string): Promise<ZerodhaMarginsPayload | null> {
  try {
    const json = await fetchKiteGet<ZerodhaMarginsPayload>(
      "https://api.kite.trade/user/margins",
      apiKey,
      accessToken,
      "Zerodha margins"
    );
    return json.data || null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn("Zerodha margins notice", "ZerodhaMargins", { error: msg });
    return null;
  }
}

/**
 * Parse an F&O trading symbol into underlying, type, strike, and expiry.
 * Examples:
 *  - "NIFTY26NOV24000CE" -> symbol: "NIFTY", type: "CE", strike: 24000, expiry: "2026-11-26"
 *  - "BANKNIFTY26NOVFUT" -> symbol: "BANKNIFTY", type: "FUT", strike: null
 */
const MONTH_MAP: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

function resolveMonthlyExpiryIso(yyStr: string, mmmStr: string): string | null {
  const yy = Number(yyStr);
  const monthIdx = MONTH_MAP[mmmStr.toUpperCase()];
  if (!Number.isFinite(yy) || monthIdx === undefined) return null;
  const fullYear = 2000 + yy;
  // Last Thursday of the target month (standard NSE monthly expiry)
  const lastDay = new Date(Date.UTC(fullYear, monthIdx + 1, 0));
  const dayOfWeek = lastDay.getUTCDay();
  const diffToThursday = (dayOfWeek - 4 + 7) % 7;
  lastDay.setUTCDate(lastDay.getUTCDate() - diffToThursday);
  return lastDay.toISOString().split("T")[0];
}

export function parseFnoSymbol(tradingsymbol: string): {
  symbol: string;
  instrument_type: "CE" | "PE" | "FUT";
  strike_price: number | null;
  expiry_date: string;
} {
  const clean = tradingsymbol.trim().toUpperCase();

  // Default fallback values
  let symbol = "DERIVATIVE";
  let instrument_type: "CE" | "PE" | "FUT" = "FUT";
  let strike_price: number | null = null;
  const today = new Date().toISOString().split("T")[0];
  let expiry_date = today;

  if (clean.endsWith("FUT")) {
    instrument_type = "FUT";
    const futExpiryMatch = clean.match(/(\d{2})([A-Z]{3})FUT$/);
    if (futExpiryMatch) {
      expiry_date = resolveMonthlyExpiryIso(futExpiryMatch[1], futExpiryMatch[2]) || today;
    }
    symbol = clean.replace(/(\d{2}[A-Z]{3})?FUT$/, "");
  } else if (clean.endsWith("CE") || clean.endsWith("PE")) {
    instrument_type = clean.endsWith("CE") ? "CE" : "PE";
    const match = clean.match(/^([A-Z]+)(\d{2}[A-Z]{3}|\d{5})?(\d+)(CE|PE)$/);
    if (match) {
      symbol = match[1];
      strike_price = parseFloat(match[3]) || null;
      if (match[2] && /^(\d{2})([A-Z]{3})$/.test(match[2])) {
        const expParts = match[2].match(/^(\d{2})([A-Z]{3})$/)!;
        expiry_date = resolveMonthlyExpiryIso(expParts[1], expParts[2]) || today;
      }
    } else {
      // Basic split
      const rest = clean.slice(0, -2);
      const strikeMatch = rest.match(/\d+$/);
      if (strikeMatch) {
        strike_price = parseFloat(strikeMatch[0]);
        symbol = rest.slice(0, -strikeMatch[0].length).replace(/\d{2}[A-Z]{3}$/, "");
      }
    }
  }

  if (!symbol) symbol = clean.slice(0, 10);

  return {
    symbol: symbol || "NIFTY",
    instrument_type,
    strike_price,
    expiry_date,
  };
}

/**
 * Helper to identify whether a Kite portfolio holding is a Bond, G-Sec, SDL, or SGB.
 */
export function isBondInstrument(symbol: string, isin?: string): boolean {
  const sym = (symbol || "").toUpperCase().trim();
  const isinCode = (isin || "").toUpperCase().trim();

  // 1. Central Government Securities & T-Bills by ISIN
  if (isinCode.startsWith("IN00")) return true;

  // 2. State Development Loans (SDLs) by state ISIN prefixes (non-equity)
  if (/^IN(1[0-9]|2[0-9]|3[0-9]|0[1-9])/.test(isinCode) && !isinCode.startsWith("INE") && !isinCode.startsWith("INF")) {
    return true;
  }

  // 3. Sovereign Gold Bonds (SGB)
  if (sym.startsWith("SGB") || sym.includes("-SG") || sym.includes("-GB")) {
    return true;
  }

  // 4. Central G-Secs or T-Bills by symbol
  if (
    sym.endsWith("-GS") ||
    sym.endsWith("-TB") ||
    sym.includes("GS20") ||
    /^\d{2,3}GS\d{2,4}/.test(sym) ||
    /^\d{2,3}D\d{4,6}/.test(sym)
  ) {
    return true;
  }

  // 5. State Development Loans by symbol
  if (sym.includes("SDL") || sym.endsWith("-SD")) {
    return true;
  }

  // 6. Corporate Bonds & NCD Series on NSE/BSE (Debt segment)
  if (
    /-N[0-9A-Z]$/.test(sym) ||
    /-N[0-9A-Z]{2}$/.test(sym) ||
    sym.includes("NCD") ||
    sym.includes("BOND") ||
    sym.includes("-NC") ||
    sym.includes("-ND") ||
    sym.includes("-NF") ||
    sym.includes("-NG") ||
    sym.includes("-NH")
  ) {
    return true;
  }

  return false;
}

/**
 * Full Sync Orchestrator for all 4 Sections:
 * 1. Stocks -> stock_holdings
 * 2. Bonds & Fixed Income -> bond_holdings
 * 3. F&O -> fno_positions
 * 4. Mutual Funds -> mutual_fund_holdings
 */
export async function syncAllZerodhaSections(userId: string): Promise<{
  success: boolean;
  stocksSynced: number;
  bondsSynced: number;
  fnoSynced: number;
  mfSynced: number;
  walletBalance?: number;
  error?: string;
}> {
  try {
    const { configured, connected, integration, isTokenExpired } =
      await getZerodhaIntegration(userId);

    if (!configured || !integration) {
      return {
        success: false,
        stocksSynced: 0,
        bondsSynced: 0,
        fnoSynced: 0,
        mfSynced: 0,
        error: "Zerodha integration is not configured. Please provide your API Key and Secret.",
      };
    }

    let activeApiKey = integration.api_key;
    let activeAccessToken = integration.access_token;
    let didAutoLogin = false;

    const persistAutoLoginFailure = async (errorMsg: string) => {
      try {
        await supabaseAdmin
          .from("zerodha_integrations")
          .update({
            last_sync_at: new Date().toISOString(),
            last_sync_status: "FAILED",
            last_sync_error: errorMsg,
            updated_at: new Date().toISOString(),
          })
          .eq("user_id", userId);
      } catch {
        // Non-blocking error status persistence
      }
    };

    const renewSessionViaAutoLogin = async () => {
      const autoCreds = getAutoLoginCredentials(integration, userId);
      if (!autoCreds) {
        return {
          ok: false as const,
          error:
            "Zerodha session expired or not authenticated. Please log in with Zerodha today or configure auto-login in environment variables.",
        };
      }

      logger.info("Attempting automated TOTP auto-login", "ZerodhaSync");
      const loginRes = await performZerodhaAutoLogin(autoCreds);

      if (loginRes.success && loginRes.accessToken) {
        activeAccessToken = loginRes.accessToken;
        activeApiKey = autoCreds.apiKey;
        didAutoLogin = true;

        await supabaseAdmin
          .from("zerodha_integrations")
          .update({
            access_token: encryptSensitiveData(loginRes.accessToken, "broker-credentials"),
            public_token: encryptSensitiveData(loginRes.publicToken || null, "broker-credentials"),
            request_token: encryptSensitiveData(loginRes.requestToken || null, "broker-credentials"),
            token_generated_at: new Date().toISOString(),
            user_profile: loginRes.profile || integration.user_profile,
            updated_at: new Date().toISOString(),
          })
          .eq("user_id", userId);
        logger.info("Automated TOTP login successful! Daily session renewed.", "ZerodhaSync");
        return { ok: true as const };
      }

      logger.warn("Auto-login failed", "ZerodhaSync", { error: loginRes.error });
      return {
        ok: false as const,
        error: `Zerodha session expired. Auto-login failed (${loginRes.error || "Unknown"}). Please click 'Login with Kite' in Settings.`,
      };
    };

    // Check if session needs renewal (daily 6:00 AM IST reset)
    if (!connected || !activeAccessToken || isTokenExpired) {
      const renewed = await renewSessionViaAutoLogin();
      if (!renewed.ok) {
        await persistAutoLoginFailure(renewed.error);
        return {
          success: false,
          stocksSynced: 0,
          bondsSynced: 0,
          fnoSynced: 0,
          mfSynced: 0,
          error: renewed.error,
        };
      }
    }

    const fetchAllKiteData = async (key: string, token: string) => {
      // Pace to max 3 concurrent Kite requests/sec, then fetch margins
      const [h, p, mf] = await Promise.allSettled([
        fetchKiteHoldings(key, token),
        fetchKitePositions(key, token),
        fetchKiteMfHoldings(key, token),
      ]);
      let m: PromiseSettledResult<Awaited<ReturnType<typeof fetchKiteMargins>>>;
      try {
        m = { status: "fulfilled", value: await fetchKiteMargins(key, token) };
      } catch (err) {
        m = { status: "rejected", reason: err };
      }
      return [h, p, mf, m] as const;
    };

    // 1. Fetch data from Kite API for holdings, positions, mutual funds, and cash margins
    let [holdingsRes, positionsRes, mfHoldingsRes, marginsRes] = await fetchAllKiteData(
      activeApiKey,
      activeAccessToken!
    );

    // If any portfolio endpoint rejected with a token/session error and we haven't already
    // attempted auto-login in this sync call, perform a single guarded token refresh and retry once.
    const rejectedReasons = [holdingsRes, positionsRes, mfHoldingsRes]
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));

    const hasTokenRejection = rejectedReasons.some((msg) =>
      /token|session|api_key|unauthorized|forbidden|invalid/i.test(msg)
    );

    if (hasTokenRejection && !didAutoLogin) {
      const renewed = await renewSessionViaAutoLogin();
      if (renewed.ok && activeAccessToken) {
        [holdingsRes, positionsRes, mfHoldingsRes, marginsRes] = await fetchAllKiteData(
          activeApiKey,
          activeAccessToken
        );
      }
    }

    // If all portfolio endpoints still failed, persist failure and return error
    if (
      holdingsRes.status === "rejected" &&
      positionsRes.status === "rejected" &&
      mfHoldingsRes.status === "rejected"
    ) {
      const firstError = (holdingsRes.reason as Error)?.message || "Failed to fetch portfolio data from Zerodha Kite API";
      logger.error("All portfolio endpoints failed", "ZerodhaSync", holdingsRes.reason);
      await persistAutoLoginFailure(firstError);
      return {
        success: false,
        stocksSynced: 0,
        bondsSynced: 0,
        fnoSynced: 0,
        mfSynced: 0,
        error: firstError,
      };
    }

    // Compute cash-only wallet/margin balance ONLY when marginsRes succeeded (excludes pledged collateral)
    let walletBalance = 0;
    let marginsFetched = false;
    if (marginsRes.status === "fulfilled" && marginsRes.value) {
      walletBalance = computeZerodhaCashMarginBalance(marginsRes.value);
      marginsFetched = true;
    }

    // 2. Ensure or update Zerodha account in `accounts` table with fresh wallet cash balance
    let zerodhaAccountId: string | null = null;
    try {
      const { data: existingAccounts } = await supabaseAdmin
        .from("accounts")
        .select("id, balance")
        .eq("user_id", userId)
        .or("name.ilike.%Zerodha%,name.ilike.%Kite%")
        .order("created_at", { ascending: true })
        .limit(1);
      const existingAccount = Array.isArray(existingAccounts) ? existingAccounts[0] : existingAccounts;

      if (existingAccount) {
        zerodhaAccountId = existingAccount.id;
        if (marginsFetched) {
          const { error: updateErr } = await supabaseAdmin
            .from("accounts")
            .update({
              balance: walletBalance,
            })
            .eq("id", existingAccount.id)
            .eq("user_id", userId);

          if (updateErr) {
            logger.error("Failed to update Zerodha account balance", "ZerodhaSync", updateErr);
          } else {
            logger.info(`Updated Zerodha account (${existingAccount.id}) balance`, "ZerodhaSync");
          }
        } else {
          logger.warn("Margin fetch failed; preserving existing Zerodha account balance", "ZerodhaSync");
        }
      } else {
        const { data: newAccount, error: insertErr } = await supabaseAdmin
          .from("accounts")
          .insert({
            user_id: userId,
            name: "Zerodha Trading & Demat",
            type: "INVESTMENT",
            balance: walletBalance,
            currency: "INR",
            last_four: null,
          })
          .select("id")
          .maybeSingle();

        if (insertErr) {
          logger.error("Failed to insert Zerodha account", "ZerodhaSync", insertErr);
        } else if (newAccount) {
          zerodhaAccountId = newAccount.id;
        }
      }
    } catch (accErr) {
      logger.warn("Account lookup skipped", "ZerodhaSync", undefined, accErr);
    }

    let stocksSynced = 0;
    let bondsSynced = 0;
    let fnoSynced = 0;
    let mfSynced = 0;
    const syncErrors: string[] = [];

    if (holdingsRes.status === "rejected") {
      syncErrors.push(`holdings: ${(holdingsRes.reason as Error)?.message || "fetch failed"}`);
    }
    if (positionsRes.status === "rejected") {
      syncErrors.push(`positions: ${(positionsRes.reason as Error)?.message || "fetch failed"}`);
    }
    if (mfHoldingsRes.status === "rejected") {
      syncErrors.push(`mf_holdings: ${(mfHoldingsRes.reason as Error)?.message || "fetch failed"}`);
    }

    // Fetch existing Zerodha bond holdings to preserve custom user-entered properties (e.g. platform, coupon rate)
    const { data: existingBonds } = await supabaseAdmin
      .from("bond_holdings")
      .select("id, isin, demat_account, platform, name, issuer_name, coupon_rate, coupon_frequency, maturity_date, face_value, bond_type, credit_rating")
      .eq("user_id", userId);

    interface ExistingZerodhaBondRow {
      id: string;
      isin: string;
      demat_account?: string | null;
      platform?: string | null;
      name?: string | null;
      issuer_name?: string | null;
      coupon_rate?: number | null;
      coupon_frequency?: string | null;
      maturity_date?: string | null;
      face_value?: number | null;
      bond_type?: string | null;
      credit_rating?: string | null;
    }

    const existingBondMap = new Map(
      ((existingBonds || []) as ExistingZerodhaBondRow[])
        .filter((b) => !b.demat_account || b.demat_account === "ZERODHA")
        .map((b) => [b.isin.toUpperCase(), b])
    );

    // --- Section 1: Stocks & Bonds Demat Holdings Sync ---
    if (holdingsRes.status === "fulfilled" && Array.isArray(holdingsRes.value)) {
      const activeSymbols = new Set<string>();
      const activeBondIsins = new Set<string>();
      const nowIso = new Date().toISOString();
      const bondsToUpsert: Array<Record<string, unknown>> = [];
      const stocksToUpsert: Array<Record<string, unknown>> = [];

      for (const h of holdingsRes.value) {
        const totalQty = (h.quantity || 0) + (h.t1_quantity || 0);
        if (totalQty <= 0) continue;

        const exchange = (h.exchange || "NSE").toUpperCase() === "BSE" ? "BSE" : "NSE";
        const symbol = (h.tradingsymbol || "").toUpperCase();
        const isin = (h.isin || "").toUpperCase();

        if (isBondInstrument(symbol, isin)) {
          const resolvedIsin = isin || `BOND_${symbol}`;
          activeBondIsins.add(resolvedIsin);
          const existingBond = existingBondMap.get(isin);
          let bondType: "CORPORATE" | "GOVERNMENT" | "STATE_DEVELOPMENT" | "SGB" | "TAX_FREE" | "OTHER" = "CORPORATE";
          let issuerName = symbol.split("-")[0] || symbol;
          let creditRating = "CRISIL AAA";

          if (isin.startsWith("IN00") || symbol.endsWith("-GS") || symbol.endsWith("-TB") || symbol.includes("GS20")) {
            bondType = "GOVERNMENT";
            issuerName = "Government of India / RBI";
            creditRating = "SOVEREIGN";
          } else if (symbol.startsWith("SGB") || symbol.includes("-SG") || symbol.includes("-GB")) {
            bondType = "SGB";
            issuerName = "Reserve Bank of India";
            creditRating = "SOVEREIGN";
          } else if (isin.startsWith("IN31") || isin.startsWith("IN29")) {
            bondType = "STATE_DEVELOPMENT";
            issuerName = "State Government";
            creditRating = "SOVEREIGN";
          }

          const faceValue = existingBond?.face_value ? Number(existingBond.face_value) : (isin.startsWith("IN00") ? 100 : 1000);
          const avgBuyPrice = h.average_price || faceValue;
          const currentPrice = h.last_price || h.close_price || avgBuyPrice;

          bondsToUpsert.push({
            user_id: userId,
            isin: resolvedIsin,
            name: existingBond?.name || h.tradingsymbol || symbol,
            issuer_name: existingBond?.issuer_name || issuerName,
            bond_type: existingBond?.bond_type || bondType,
            platform: existingBond?.platform || "ZERODHA",
            demat_account_id: zerodhaAccountId,
            demat_broker: "ZERODHA",
            demat_account: "ZERODHA",
            source: "zerodha_api",
            last_synced_at: nowIso,
            face_value: faceValue,
            quantity: totalQty,
            avg_buy_price: Math.round(avgBuyPrice * 100) / 100,
            invested_amount: Math.round(totalQty * avgBuyPrice * 100) / 100,
            current_price: Math.round(currentPrice * 100) / 100,
            coupon_rate: existingBond?.coupon_rate ?? 7.5,
            coupon_frequency: existingBond?.coupon_frequency || "ANNUAL",
            maturity_date: existingBond?.maturity_date || "2033-01-01",
            credit_rating: existingBond?.credit_rating || creditRating,
            notes: `Confirmed in Zerodha Demat (CDSL). ISIN: ${isin || "N/A"}`,
            updated_at: nowIso,
          });
        } else {
          activeSymbols.add(`${symbol}:${exchange}`);
          stocksToUpsert.push({
            user_id: userId,
            symbol,
            exchange,
            isin: isin || null,
            demat_account: "ZERODHA",
            source: "zerodha_api",
            last_synced_at: nowIso,
            company_name: h.tradingsymbol || symbol,
            sector: "Other",
            quantity: totalQty,
            avg_buy_price: h.average_price || 0,
            account_id: zerodhaAccountId,
            currency: "INR",
            notes: `Synced from Zerodha Kite. ISIN: ${h.isin || "N/A"}`,
            updated_at: nowIso,
          });
        }
      }

      const [bondsUpsertRes, stocksUpsertRes] = await Promise.all([
        bondsToUpsert.length > 0
          ? supabaseAdmin.from("bond_holdings").upsert(bondsToUpsert, { onConflict: "user_id,isin,demat_account" })
          : Promise.resolve({ error: null }),
        stocksToUpsert.length > 0
          ? supabaseAdmin.from("stock_holdings").upsert(stocksToUpsert, { onConflict: "user_id,symbol,exchange,demat_account" })
          : Promise.resolve({ error: null }),
      ]);
      if (bondsUpsertRes?.error) {
        syncErrors.push(`bond_holdings upsert: ${bondsUpsertRes.error.message}`);
      } else {
        bondsSynced = bondsToUpsert.length;
        // Cleanup exited Zerodha bonds when snapshot succeeded, preserving manual/other-platform bonds
        try {
          const { data: oldBonds } = await supabaseAdmin
            .from("bond_holdings")
            .select("id, isin, source, demat_account")
            .eq("user_id", userId);
          const deleteBondIds = ((oldBonds || []) as Array<{
            id: string;
            isin?: string | null;
            source?: string | null;
            demat_account?: string | null;
          }>)
            .filter((b) => {
              const isZerodhaBond =
                b.source === "zerodha_api" && (!b.demat_account || b.demat_account === "ZERODHA");
              return isZerodhaBond && !activeBondIsins.has(String(b.isin || "").toUpperCase());
            })
            .map((b) => b.id)
            .filter(Boolean);
          if (deleteBondIds.length > 0) {
            await supabaseAdmin
              .from("bond_holdings")
              .delete()
              .eq("user_id", userId)
              .in("id", deleteBondIds);
          }
        } catch (bondCleanupErr) {
          logger.warn("Old bond holdings cleanup notice", "ZerodhaSync", undefined, bondCleanupErr);
        }
      }

      if (stocksUpsertRes?.error) {
        syncErrors.push(`stock_holdings upsert: ${stocksUpsertRes.error.message}`);
      } else {
        stocksSynced = stocksToUpsert.length;
        // Cleanup previously synced Zerodha stocks ONLY if stocks upsert succeeded
        try {
          const { data: oldHoldings } = await supabaseAdmin
            .from("stock_holdings")
            .select("id, symbol, exchange, source, demat_account, notes")
            .eq("user_id", userId)
            .or("source.eq.zerodha_api,notes.ilike.%Synced from Zerodha Kite%");

          const deleteIds = ((oldHoldings || []) as Array<{
            id: string;
            symbol?: string | null;
            exchange?: string | null;
            source?: string | null;
            demat_account?: string | null;
          }>)
            .filter((o) => {
              const isZerodhaOwned =
                o.source === "zerodha_api" ||
                (!o.source && (!o.demat_account || o.demat_account === "ZERODHA"));
              return isZerodhaOwned && !activeSymbols.has(`${String(o.symbol || "").toUpperCase()}:${String(o.exchange || "NSE").toUpperCase()}`);
            })
            .map((d) => d.id);
          if (deleteIds.length > 0) {
            await supabaseAdmin
              .from("stock_holdings")
              .delete()
              .eq("user_id", userId)
              .in("id", deleteIds);
          }
        } catch (cleanupErr) {
          logger.warn("Old stock holdings cleanup notice", "ZerodhaSync", undefined, cleanupErr);
        }
      }
    }

    // --- Section 2: F&O Positions Sync ---
    if (positionsRes.status === "fulfilled") {
      const netPositions = positionsRes.value?.net || [];
      const nowIso = new Date().toISOString();
      const equityMarginUsed =
        marginsRes.status === "fulfilled" && marginsRes.value
          ? (() => {
              const eqSeg = marginsRes.value.equity as
                | { utilised?: { debits?: number; exposure?: number; span?: number; option_premium?: number } }
                | undefined;
              const u = eqSeg?.utilised;
              if (!u) return null;
              const spanExp =
                (typeof u.span === "number" && Number.isFinite(u.span) ? Math.max(0, u.span) : 0) +
                (typeof u.exposure === "number" && Number.isFinite(u.exposure) ? Math.max(0, u.exposure) : 0);
              if (spanExp > 0) return roundMoney(spanExp);
              if (typeof u.debits === "number" && Number.isFinite(u.debits) && u.debits > 0) {
                return roundMoney(u.debits);
              }
              return null;
            })()
          : null;

      // Count open non-long-option margin-bearing Kite positions so we only assign segment margin directly if unambiguous (1 position)
      const marginBearingCount = netPositions.filter((p: { quantity?: number; tradingsymbol?: string }) => {
        const q = Number(p.quantity || 0);
        if (q === 0) return false;
        const parsedTmp = parseFnoSymbol(p.tradingsymbol || "");
        return parsedTmp.instrument_type === "FUT" || q < 0;
      }).length;

      const fnoRowsToInsert: Array<Record<string, unknown>> = [];
      const fnoBaseRowsToInsert: Array<Record<string, unknown>> = [];

      for (const p of netPositions) {
        const qty = p.quantity || 0;
        if (qty === 0 && !p.m2m) continue;

        const parsed = parseFnoSymbol(p.tradingsymbol || "");
        const lotSize = Number(p.lot_size) > 0 ? Number(p.lot_size) : 25;
        const expiryDate =
          typeof p.expiry === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.expiry)
            ? p.expiry
            : parsed.expiry_date;
        const avgPrice =
          typeof p.average_price === "number" && p.average_price > 0
            ? p.average_price
            : qty >= 0
              ? p.buy_price || 0
              : p.sell_price || 0;
        const side = qty >= 0 ? "BUY" : "SELL";
        const absQty = Math.abs(qty) || Math.abs(Number(p.buy_quantity || p.sell_quantity || 0)) || lotSize;
        const isClosed = qty === 0;
        const isLongOption = parsed.instrument_type !== "FUT" && side === "BUY";

        // Broker-reported position margin (if Kite provides margin/required_margin on position, or segment SPAN+exposure when single margin-bearing position)
        const rawPosMargin =
          typeof p.margin === "number" && Number.isFinite(p.margin) && p.margin >= 0
            ? roundMoney(p.margin)
            : typeof p.required_margin === "number" && Number.isFinite(p.required_margin) && p.required_margin >= 0
              ? roundMoney(p.required_margin)
              : !isClosed && !isLongOption && marginBearingCount === 1 && equityMarginUsed !== null
                ? equityMarginUsed
                : null;

        const marginSource =
          rawPosMargin !== null
            ? "BROKER_REPORTED"
            : isLongOption
              ? "PREMIUM_PAID"
              : "UNAVAILABLE";

        const underlyingSpot =
          typeof p.spot_price === "number" && Number.isFinite(p.spot_price) && p.spot_price > 0
            ? p.spot_price
            : typeof p.underlying_price === "number" && Number.isFinite(p.underlying_price) && p.underlying_price > 0
              ? p.underlying_price
              : null;

        const impliedVol =
          typeof p.iv === "number" && Number.isFinite(p.iv) && p.iv >= 0
            ? p.iv > 1 ? p.iv / 100 : p.iv
            : null;

        const brokerGreeks =
          p.greeks && typeof p.greeks === "object"
            ? { ...p.greeks, source: "ZERODHA_KITE" }
            : null;

        const baseRow: Record<string, unknown> = {
          user_id: userId,
          symbol: parsed.symbol,
          instrument_type: parsed.instrument_type,
          strike_price: parsed.strike_price,
          expiry_date: expiryDate,
          side,
          product: p.product && ["NRML", "MIS", "CNC"].includes(p.product) ? p.product : "NRML",
          lot_size: lotSize,
          lots: Math.max(0.01, +(absQty / lotSize).toFixed(2)),
          quantity: absQty,
          avg_price: avgPrice,
          ltp: typeof p.last_price === "number" && Number.isFinite(p.last_price) ? p.last_price : null,
          status: isClosed ? "CLOSED" : "OPEN",
          strategy_name: "Zerodha Live Sync",
          account_id: zerodhaAccountId,
          notes: `Zerodha Contract: ${p.tradingsymbol} | MTM: ₹${p.m2m || 0}`,
          updated_at: nowIso,
        };

        fnoBaseRowsToInsert.push(baseRow);
        fnoRowsToInsert.push({
          ...baseRow,
          broker_margin: rawPosMargin,
          margin_source: marginSource,
          underlying_spot: underlyingSpot,
          implied_volatility: impliedVol,
          broker_greeks: brokerGreeks,
          realized_pnl: isClosed ? roundMoney(Number(p.realised ?? p.m2m ?? 0)) : roundMoney(Number(p.realised ?? 0)),
          original_quantity: absQty,
          closed_quantity: isClosed ? absQty : 0,
          broker_contract_symbol: p.tradingsymbol || null,
          external_position_key: `${p.exchange || "NFO"}:${p.tradingsymbol || parsed.symbol}:${p.product || "NRML"}`,
        });
      }

      if (fnoRowsToInsert.length === 0) {
        const { error: fnoDelErr } = await supabaseAdmin
          .from("fno_positions")
          .delete()
          .eq("user_id", userId)
          .eq("strategy_name", "Zerodha Live Sync");
        if (fnoDelErr) {
          syncErrors.push(`fno_positions delete: ${fnoDelErr.message}`);
        }
      } else {
        // Fetch existing synced IDs before inserting so we never wipe live positions if insert fails
        let oldFnoIds: string[] = [];
        try {
          const selRes = await supabaseAdmin
            .from("fno_positions")
            .select("id, strategy_name")
            .eq("user_id", userId);
          if (Array.isArray(selRes?.data)) {
            oldFnoIds = (selRes.data as Array<{ id: string; strategy_name?: string | null }>)
              .filter((row) => !row.strategy_name || row.strategy_name === "Zerodha Live Sync")
              .map((row) => row.id)
              .filter(Boolean);
          }
        } catch {
          oldFnoIds = [];
        }

        let fnoInsertRes = await supabaseAdmin.from("fno_positions").insert(fnoRowsToInsert);
        if (
          fnoInsertRes.error &&
          (fnoInsertRes.error.code === "42703" ||
            fnoInsertRes.error.code === "PGRST204" ||
            String(fnoInsertRes.error.message || "").toLowerCase().includes("column"))
        ) {
          fnoInsertRes = await supabaseAdmin.from("fno_positions").insert(fnoBaseRowsToInsert);
        }

        if (fnoInsertRes.error) {
          syncErrors.push(`fno_positions insert: ${fnoInsertRes.error.message}`);
        } else {
          fnoSynced = fnoRowsToInsert.length;
          if (oldFnoIds.length > 0) {
            await supabaseAdmin
              .from("fno_positions")
              .delete()
              .eq("user_id", userId)
              .in("id", oldFnoIds);
          }
        }
      }
    }

    // --- Section 3: Mutual Funds Sync ---
    if (mfHoldingsRes.status === "fulfilled" && Array.isArray(mfHoldingsRes.value)) {
      const activeFunds = new Set<string>();
      const todayIso = new Date().toISOString().split("T")[0];
      const nowIso = new Date().toISOString();
      const mfRowsToUpsert: Array<Record<string, unknown>> = [];

      for (const mf of mfHoldingsRes.value) {
        const units = mf.quantity || 0;
        if (units <= 0) continue;

        const schemeCode = mf.tradingsymbol || mf.folio || "MF_SCHEME";
        const folioNumber = mf.folio || "COIN_DEMAT";
        const avgNav = mf.average_price || 0;
        const mfIsin = typeof mf.tradingsymbol === "string" && mf.tradingsymbol.toUpperCase().startsWith("INF")
          ? mf.tradingsymbol.toUpperCase()
          : null;
        activeFunds.add(`${schemeCode}:${folioNumber}`);

        mfRowsToUpsert.push({
          user_id: userId,
          scheme_code: schemeCode,
          scheme_name: mf.fund || mf.tradingsymbol,
          fund_house: "Zerodha Coin",
          category: "Equity",
          plan_type: "Direct",
          dividend_option: "Growth",
          folio_number: folioNumber,
          isin: mfIsin,
          source: "zerodha_api",
          last_synced_at: nowIso,
          units,
          avg_nav: avgNav,
          invested_amount: Math.round(units * avgNav * 100) / 100,
          current_nav: mf.last_price || avgNav,
          nav_date: todayIso,
          account_id: zerodhaAccountId,
          notes: `Synced from Zerodha Coin DEMAT. Tradingsymbol: ${mf.tradingsymbol}`,
          updated_at: nowIso,
        });
      }

      let mfUpsertSucceeded = true;
      if (mfRowsToUpsert.length > 0) {
        const { error: mfUpsertErr } = await supabaseAdmin
          .from("mutual_fund_holdings")
          .upsert(mfRowsToUpsert, { onConflict: "user_id,folio_number,scheme_code" });
        if (mfUpsertErr) {
          mfUpsertSucceeded = false;
          syncErrors.push(`mutual_fund_holdings upsert: ${mfUpsertErr.message}`);
        } else {
          mfSynced = mfRowsToUpsert.length;
        }
      }

      if (mfUpsertSucceeded) {
        // Cleanup previously synced Coin holdings when snapshot succeeded (even if 0 active funds remain)
        try {
          const { data: oldMfs } = await supabaseAdmin
            .from("mutual_fund_holdings")
            .select("id, scheme_code, folio_number, source, notes")
            .eq("user_id", userId)
            .or("source.eq.zerodha_api,notes.ilike.%Synced from Zerodha Coin DEMAT%");

          const deleteMfIds = ((oldMfs || []) as Array<{
            id: string;
            scheme_code?: string | null;
            folio_number?: string | null;
            source?: string | null;
          }>)
            .filter((o) => (!o.source || o.source === "zerodha_api") && !activeFunds.has(`${o.scheme_code}:${o.folio_number}`))
            .map((d) => d.id);
          if (deleteMfIds.length > 0) {
            await supabaseAdmin
              .from("mutual_fund_holdings")
              .delete()
              .eq("user_id", userId)
              .in("id", deleteMfIds);
          }
        } catch (cleanupErr) {
          logger.warn("Old mutual fund holdings cleanup notice", "ZerodhaSync", undefined, cleanupErr);
        }
      }
    }

    // 3. Update Integration status
    const summary = {
      stocks_synced: stocksSynced,
      bonds_synced: bondsSynced,
      fno_synced: fnoSynced,
      mf_synced: mfSynced,
      wallet_balance: walletBalance,
    };
    const finalStatus = syncErrors.length > 0 ? "PARTIAL" : "SUCCESS";
    await supabaseAdmin
      .from("zerodha_integrations")
      .update({
        last_sync_at: new Date().toISOString(),
        last_sync_status: finalStatus,
        last_sync_error: syncErrors.length > 0 ? syncErrors.join("; ") : null,
        last_sync_summary: summary,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", userId);

    // Invalidate versioned and legacy Redis caches so Analytics, Stocks, and Accounts update immediately
    try {
      await invalidateUserCaches(userId, [
        "ACCOUNTS",
        "STOCKS",
        "BONDS",
        "MUTUAL_FUNDS",
        "PORTFOLIO",
        "ANALYTICS",
        "TAX",
      ]);
    } catch (cacheErr) {
      logger.warn("Cache invalidation skipped", "ZerodhaSync", undefined, cacheErr);
    }

    return {
      success: syncErrors.length === 0,
      stocksSynced,
      bondsSynced,
      fnoSynced,
      mfSynced,
      walletBalance,
      ...(syncErrors.length > 0 ? { error: syncErrors.join("; ") } : {}),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Unknown error during sync";
    logger.error("[Zerodha Sync] Failed to sync:", "ZerodhaSync", err);
    await supabaseAdmin
      .from("zerodha_integrations")
      .update({
        last_sync_at: new Date().toISOString(),
        last_sync_status: "FAILED",
        last_sync_error: msg,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", userId);

    return {
      success: false,
      stocksSynced: 0,
      bondsSynced: 0,
      fnoSynced: 0,
      mfSynced: 0,
      error: msg || "Failed to sync Zerodha portfolio",
    };
  }
}
