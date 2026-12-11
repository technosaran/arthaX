/**
 * Centralized SEO Configuration & Schema.org Structured Data Generator for arthaX
 */

export function getBaseUrl(): string {
  const envUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (envUrl) {
    return envUrl.endsWith("/") ? envUrl.slice(0, -1) : envUrl;
  }
  return "https://arthax.vercel.app";
}

export const siteConfig = {
  name: "arthaX",
  title: "arthaX | Personal Wealth & Portfolio Tracker",
  titleTemplate: "%s | arthaX",
  description:
    "Personal wealth, expense, and multi-asset portfolio tracker covering Equities, AMFI Mutual Funds, Fixed Income Bonds, Gold & Silver Bullion, F&O, Zerodha Kite auto-sync, budgets, and family ledger.",
  url: getBaseUrl(),
  author: "arthaX",
  creator: "arthaX",
  publisher: "arthaX",
  themeColor: "#07080c",
  keywords: [
    "personal finance",
    "portfolio tracker",
    "net worth tracker",
    "Zerodha Kite sync",
    "AMFI mutual funds",
    "Indian stock market",
    "fixed income bonds",
    "SGB sovereign gold bonds",
    "bullion gold silver tracker",
    "F&O derivatives",
    "family ledger",
    "cashflow management",
    "expense tracker",
    "arthaX",
  ],
  links: {
    terms: "/terms",
    privacy: "/privacy",
    login: "/login",
    supportEmail: "support@arthax.app",
  },
};

/**
 * Generates Schema.org compliant JSON-LD for WebApplication / FinancialProduct
 */
export function generateStructuredData(): Record<string, unknown> {
  const baseUrl = getBaseUrl();

  return {
    "@context": "https://schema.org",
    "@type": "WebApplication",
    name: siteConfig.name,
    alternateName: "arthaX Wealth Management",
    url: baseUrl,
    description: siteConfig.description,
    applicationCategory: "FinanceApplication",
    operatingSystem: "All",
    browserRequirements: "Requires JavaScript. Requires modern HTML5 browser.",
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "INR",
    },
    creator: {
      "@type": "Organization",
      name: siteConfig.author,
      url: baseUrl,
    },
    featureList: [
      "Equities Real-Time Portfolio Tracking & Zerodha Kite Automated Sync",
      "AMFI Mutual Funds Scheme NAV Tracking & Capital Gains Accounting",
      "Fixed Income, Sovereign Gold Bonds (SGB) & Corporate Bonds Yields",
      "Physical Bullion (24K/22K Gold & 999 Silver) Live Market Rates",
      "Futures & Options (F&O) Greeks & Exposure Ledger",
      "Multi-Bank Accounts & Liquid Cash Runway Analytics",
      "Dynamic Budgets, Expense Tracking & Family Ledger",
      "PostgreSQL Row-Level Security (RLS) & AES-256 Authenticated Encryption",
    ],
  };
}
