import crypto from "crypto";
import { logger } from "@/utils/logger";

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

export interface KiteApiResponse<T = Record<string, unknown>> {
  status?: string;
  message?: string;
  error_type?: string;
  data?: T;
}

export async function parseKiteJson<T = Record<string, unknown>>(
  res: Response,
  label: string
): Promise<KiteApiResponse<T>> {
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
