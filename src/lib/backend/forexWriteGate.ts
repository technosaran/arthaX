import { isProductionOrPreviewEnv } from "@/utils/crypto";

export interface ForexWriteGateStatus {
  enabled: boolean;
  code?: "FOREX_WRITES_DISABLED";
  reason?: string;
}

const DEFAULT_DISABLED_REASON =
  "Forex write operations are disabled in production/preview until migration 20261231000002 (service_role-only RPC hardening) is applied, verified, and FOREX_WRITES_ENABLED=true is explicitly enabled.";

/**
 * Evaluates whether Forex mutation routes (POST, PATCH, DELETE) are allowed.
 * Fails closed in production and preview environments unless FOREX_WRITES_ENABLED=true
 * is explicitly configured after verifying production migration 20261231000002.
 */
export function getForexWriteGateStatus(): ForexWriteGateStatus {
  const explicitFlag = (process.env.FOREX_WRITES_ENABLED || "").trim().toLowerCase();
  if (explicitFlag === "false") {
    return {
      enabled: false,
      code: "FOREX_WRITES_DISABLED",
      reason: DEFAULT_DISABLED_REASON,
    };
  }

  if (isProductionOrPreviewEnv() && explicitFlag !== "true") {
    return {
      enabled: false,
      code: "FOREX_WRITES_DISABLED",
      reason: DEFAULT_DISABLED_REASON,
    };
  }

  return { enabled: true };
}
