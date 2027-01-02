"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";

export type SidebarSectionKey =
  | "Overview"
  | "Cash Flow"
  | "Investments"
  | "Planning & Tax"
  | "Workspace";

export interface SidebarModuleMeta {
  id: string;
  label: string;
  section: SidebarSectionKey;
  description: string;
  defaultVisible: boolean;
  alwaysVisible?: boolean;
}

export const SIDEBAR_MODULES: SidebarModuleMeta[] = [
  // Overview
  {
    id: "dashboard",
    label: "Dashboard",
    section: "Overview",
    description: "Unified net worth, portfolio allocation, and recent cashflow overview.",
    defaultVisible: true,
    alwaysVisible: true,
  },
  {
    id: "accounts",
    label: "Accounts",
    section: "Overview",
    description: "Bank accounts, credit cards, wallets, and internal transfers.",
    defaultVisible: true,
    alwaysVisible: true,
  },

  // Cash Flow
  {
    id: "income",
    label: "Income",
    section: "Cash Flow",
    description: "Salary, dividends, interest receipts, and recurring income.",
    defaultVisible: true,
    alwaysVisible: true,
  },
  {
    id: "expenses",
    label: "Expenses",
    section: "Cash Flow",
    description: "Categorized household spending, payment methods, and monthly trends.",
    defaultVisible: true,
    alwaysVisible: true,
  },
  {
    id: "budgets",
    label: "Budgets",
    section: "Cash Flow",
    description: "Category spending limits and budget utilization tracking.",
    defaultVisible: true,
  },
  {
    id: "money-insights",
    label: "Money Insights",
    section: "Cash Flow",
    description: "Multi-period cashflow, recurring vs one-off, and lifetime analytics.",
    defaultVisible: true,
  },
  {
    id: "ledger",
    label: "Ledger",
    section: "Cash Flow",
    description: "Complete transaction ledger and balance history across all accounts.",
    defaultVisible: true,
    alwaysVisible: true,
  },

  // Investments
  {
    id: "stocks",
    label: "Stocks",
    section: "Investments",
    description: "Indian stock holdings, Zerodha Kite sync, and profit & loss tracking.",
    defaultVisible: true,
    alwaysVisible: true,
  },
  {
    id: "mutual-funds",
    label: "Mutual Funds",
    section: "Investments",
    description: "Mutual fund holdings, annual returns, and SIP investments.",
    defaultVisible: true,
    alwaysVisible: true,
  },
  {
    id: "bonds",
    label: "Bonds & FDs",
    section: "Investments",
    description: "Bonds, bank fixed deposits, maturity dates, and interest payouts.",
    defaultVisible: true,
  },
  {
    id: "gold-silver",
    label: "Gold & Silver",
    section: "Investments",
    description: "Sovereign gold bonds, digital gold, and physical gold & silver.",
    defaultVisible: false,
  },
  {
    id: "wealth-vault",
    label: "Real Estate & EPF",
    section: "Investments",
    description: "Real estate properties, EPF/PPF/NPS accounts, and insurance policies.",
    defaultVisible: true,
  },
  {
    id: "fno",
    label: "Futures & Options",
    section: "Investments",
    description: "Futures and options positions, margin used, and profit & loss.",
    defaultVisible: false,
  },
  {
    id: "forex",
    label: "Currency",
    section: "Investments",
    description: "Live exchange rates, currency positions, and multi-currency exposure.",
    defaultVisible: false,
  },

  // Planning & Tax
  {
    id: "goals",
    label: "Goals",
    section: "Planning & Tax",
    description: "Target savings amounts, monthly plans, and timelines for financial goals.",
    defaultVisible: true,
  },
  {
    id: "loans",
    label: "Loans",
    section: "Planning & Tax",
    description: "Loan balances, EMI schedules, payoff timelines, and interest savings.",
    defaultVisible: true,
  },
  {
    id: "family",
    label: "Family",
    section: "Planning & Tax",
    description: "Coordinate shared family wealth, member portfolios, and transfers.",
    defaultVisible: true,
  },
  {
    id: "tax",
    label: "Tax Overview",
    section: "Planning & Tax",
    description: "Estimate capital gains, tax regimes, deductions, and tax rules.",
    defaultVisible: true,
  },
  {
    id: "tax-harvesting",
    label: "Tax Savings",
    section: "Planning & Tax",
    description: "Find tax-saving opportunities across stocks and mutual funds.",
    defaultVisible: false,
  },

  // Workspace
  {
    id: "settings",
    label: "Settings",
    section: "Workspace",
    description: "Workspace profile, navigation tabs, integrations, and security.",
    defaultVisible: true,
    alwaysVisible: true,
  },
];

const TOGGLEABLE_IDS = new Set(
  SIDEBAR_MODULES.filter((m) => !m.alwaysVisible).map((m) => m.id)
);

export const DEFAULT_HIDDEN_SIDEBAR_TABS: readonly string[] = SIDEBAR_MODULES.filter(
  (m) => !m.defaultVisible && !m.alwaysVisible
).map((m) => m.id);

const DEFAULT_HIDDEN_SERIALIZED = JSON.stringify(DEFAULT_HIDDEN_SIDEBAR_TABS);
const STORAGE_KEY_PREFIX = "arthax_sidebar_hidden_tabs";
export const SIDEBAR_PREFS_EVENT = "arthax:sidebar-prefs-changed";

function getStorageKey(userId?: string): string {
  return userId ? `${STORAGE_KEY_PREFIX}_${userId}` : STORAGE_KEY_PREFIX;
}

export function sanitizeHiddenSidebarTabs(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [...DEFAULT_HIDDEN_SIDEBAR_TABS];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    if (!TOGGLEABLE_IDS.has(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function readHiddenSidebarTabsSerialized(userId?: string): string {
  if (typeof window === "undefined") {
    return DEFAULT_HIDDEN_SERIALIZED;
  }
  try {
    const key = getStorageKey(userId);
    const raw = window.localStorage.getItem(key);
    if (raw === null && userId) {
      const legacy = window.localStorage.getItem(STORAGE_KEY_PREFIX);
      if (legacy !== null) {
        return JSON.stringify(sanitizeHiddenSidebarTabs(JSON.parse(legacy)));
      }
    }
    if (raw === null) {
      return DEFAULT_HIDDEN_SERIALIZED;
    }
    return JSON.stringify(sanitizeHiddenSidebarTabs(JSON.parse(raw)));
  } catch {
    return DEFAULT_HIDDEN_SERIALIZED;
  }
}

export function readHiddenSidebarTabs(userId?: string): string[] {
  try {
    return sanitizeHiddenSidebarTabs(JSON.parse(readHiddenSidebarTabsSerialized(userId)));
  } catch {
    return [...DEFAULT_HIDDEN_SIDEBAR_TABS];
  }
}

export function writeHiddenSidebarTabs(hiddenTabs: string[], userId?: string): string[] {
  const sanitized = sanitizeHiddenSidebarTabs(hiddenTabs);
  if (typeof window !== "undefined") {
    try {
      const serialized = JSON.stringify(sanitized);
      window.localStorage.setItem(getStorageKey(userId), serialized);
      if (userId) {
        window.localStorage.setItem(STORAGE_KEY_PREFIX, serialized);
      }
      window.dispatchEvent(new CustomEvent(SIDEBAR_PREFS_EVENT));
    } catch {
      // Ignore storage quota errors
    }
  }
  return sanitized;
}

export function isSidebarTabVisible(tabId: string, hiddenTabs: ReadonlySet<string> | readonly string[]): boolean {
  const meta = SIDEBAR_MODULES.find((m) => m.id === tabId);
  if (meta?.alwaysVisible) return true;
  if (Array.isArray(hiddenTabs)) {
    return !hiddenTabs.includes(tabId);
  }
  return !(hiddenTabs as ReadonlySet<string>).has(tabId);
}

export function useHiddenSidebarTabs(userId?: string): {
  hiddenTabs: string[];
  hiddenTabSet: Set<string>;
  isTabVisible: (tabId: string) => boolean;
} {
  const subscribe = useCallback((onStoreChange: () => void) => {
    if (typeof window === "undefined") return () => {};
    const handleEvent = () => onStoreChange();
    window.addEventListener(SIDEBAR_PREFS_EVENT, handleEvent);
    window.addEventListener("storage", handleEvent);
    return () => {
      window.removeEventListener(SIDEBAR_PREFS_EVENT, handleEvent);
      window.removeEventListener("storage", handleEvent);
    };
  }, []);

  const serialized = useSyncExternalStore(
    subscribe,
    () => readHiddenSidebarTabsSerialized(userId),
    () => DEFAULT_HIDDEN_SERIALIZED
  );

  const hiddenTabs = useMemo<string[]>(() => {
    try {
      return sanitizeHiddenSidebarTabs(JSON.parse(serialized));
    } catch {
      return [...DEFAULT_HIDDEN_SIDEBAR_TABS];
    }
  }, [serialized]);

  const hiddenTabSet = useMemo(() => new Set(hiddenTabs), [hiddenTabs]);

  const isTabVisible = useCallback(
    (tabId: string) => isSidebarTabVisible(tabId, hiddenTabSet),
    [hiddenTabSet]
  );

  return { hiddenTabs, hiddenTabSet, isTabVisible };
}
