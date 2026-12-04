export interface MutualFundSearchResult {
  schemeCode: string;
  schemeName: string;
  fundHouse: string;
  category: string;
  assetClass: "Equity" | "Debt" | "Hybrid" | "Commodity" | "Other";
  planType: "Direct" | "Regular";
  isDirectCoin: boolean;
  isPopular?: boolean;
}

/**
 * Infers canonical mutual fund category and asset class from scheme name/category.
 */
export function inferCategoryAndAsset(name: string, rawCategory?: string): {
  category: string;
  assetClass: "Equity" | "Debt" | "Hybrid" | "Commodity" | "Other";
} {
  const text = `${name} ${rawCategory || ""}`.toLowerCase();

  if (text.includes("elss") || text.includes("tax saver")) {
    return { category: "ELSS (Tax Saver)", assetClass: "Equity" };
  }
  if (text.includes("flexi cap") || text.includes("flexicap")) {
    return { category: "Flexi Cap", assetClass: "Equity" };
  }
  if (text.includes("small cap") || text.includes("smallcap")) {
    return { category: "Small Cap", assetClass: "Equity" };
  }
  if (text.includes("mid cap") || text.includes("midcap")) {
    return { category: "Mid Cap", assetClass: "Equity" };
  }
  if (text.includes("large & mid") || text.includes("large and mid")) {
    return { category: "Large & Mid Cap", assetClass: "Equity" };
  }
  if (text.includes("large cap") || text.includes("bluechip") || text.includes("top 100") || text.includes("frontline")) {
    return { category: "Large Cap", assetClass: "Equity" };
  }
  if (text.includes("nifty") || text.includes("sensex") || text.includes("index")) {
    return { category: "Index Fund", assetClass: "Equity" };
  }
  if (text.includes("contra") || text.includes("value fund")) {
    return { category: "Value & Contra", assetClass: "Equity" };
  }
  if (text.includes("balanced advantage") || text.includes("dynamic asset") || text.includes("hybrid") || text.includes("multi asset") || text.includes("arbitrage")) {
    return { category: "Hybrid / Balanced", assetClass: "Hybrid" };
  }
  if (text.includes("gold") || text.includes("silver") || text.includes("commodity")) {
    return { category: "Commodities", assetClass: "Commodity" };
  }
  if (text.includes("liquid") || text.includes("overnight") || text.includes("money market") || text.includes("ultra short") || text.includes("corporate bond") || text.includes("gilt") || text.includes("debt")) {
    return { category: "Debt & Liquid", assetClass: "Debt" };
  }
  if (text.includes("nasdaq") || text.includes("us equity") || text.includes("international") || text.includes("global")) {
    return { category: "International FoF", assetClass: "Equity" };
  }

  return { category: "Equity (Other)", assetClass: "Equity" };
}

/**
 * Infers AMC / fund house name from a mutual fund scheme title.
 */
export function inferFundHouse(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("parag parikh") || lower.includes("ppfas")) return "PPFAS Mutual Fund";
  if (lower.includes("quant")) return "Quant Mutual Fund";
  if (lower.includes("nippon")) return "Nippon India Mutual Fund";
  if (lower.includes("hdfc")) return "HDFC Mutual Fund";
  if (lower.includes("sbi")) return "SBI Mutual Fund";
  if (lower.includes("icici")) return "ICICI Prudential Mutual Fund";
  if (lower.includes("mirae")) return "Mirae Asset Mutual Fund";
  if (lower.includes("motilal")) return "Motilal Oswal Mutual Fund";
  if (lower.includes("kotak")) return "Kotak Mahindra Mutual Fund";
  if (lower.includes("axis")) return "Axis Mutual Fund";
  if (lower.includes("tata")) return "Tata Mutual Fund";
  if (lower.includes("uti")) return "UTI Mutual Fund";
  if (lower.includes("bandhan") || lower.includes("idfc")) return "Bandhan Mutual Fund";
  if (lower.includes("dsp")) return "DSP Mutual Fund";
  if (lower.includes("edelweiss")) return "Edelweiss Mutual Fund";
  if (lower.includes("invesco")) return "Invesco Mutual Fund";
  if (lower.includes("canara robeco")) return "Canara Robeco Mutual Fund";
  if (lower.includes("franklin")) return "Franklin Templeton Mutual Fund";
  if (lower.includes("pgim")) return "PGIM India Mutual Fund";
  if (lower.includes("sundaram")) return "Sundaram Mutual Fund";
  if (lower.includes("groww") || lower.includes("indiabulls")) return "Groww Mutual Fund";
  if (lower.includes("zerodha")) return "Zerodha Fund House";

  const parts = name.split(" - ")[0].split(" ");
  return parts.slice(0, 2).join(" ") + " MF";
}
