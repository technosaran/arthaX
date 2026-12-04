export interface StockQuote {
  symbol: string;
  exchange: "NSE" | "BSE";
  companyName: string;
  currentPrice: number;
  previousClose: number;
  change: number;
  changePercent: number;
  dayHigh?: number;
  dayLow?: number;
  fiftyTwoWeekHigh?: number;
  fiftyTwoWeekLow?: number;
  volume?: number;
  currency: "INR";
  lastUpdated: string;
  isStale?: boolean;
}

export interface IndianMarketStatus {
  isOpen: boolean;
  phase: "LIVE" | "PRE_MARKET" | "POST_MARKET" | "CLOSED_WEEKEND" | "CLOSED";
  message: string;
  istTime: string;
}

/**
 * Returns the current NSE/BSE trading session status in IST.
 */
export function getIndianMarketStatus(): IndianMarketStatus {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const istOffset = 5.5 * 3600000;
  const istDate = new Date(utc + istOffset);

  const dayOfWeek = istDate.getDay(); // 0 = Sun, 6 = Sat
  const hours = istDate.getHours();
  const minutes = istDate.getMinutes();
  const timeInMinutes = hours * 60 + minutes;

  const istTimeString = istDate.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  if (dayOfWeek === 0 || dayOfWeek === 6) {
    return {
      isOpen: false,
      phase: "CLOSED_WEEKEND",
      message: "Market Closed (Weekend). Opens Monday 9:15 AM IST.",
      istTime: istTimeString,
    };
  }

  // Monday - Friday market hours: 9:00 AM = 540, 9:15 AM = 555, 3:30 PM = 930, 4:00 PM = 960
  if (timeInMinutes >= 540 && timeInMinutes < 555) {
    return {
      isOpen: false,
      phase: "PRE_MARKET",
      message: "Pre-Market Session (9:00 AM - 9:15 AM IST).",
      istTime: istTimeString,
    };
  } else if (timeInMinutes >= 555 && timeInMinutes <= 930) {
    return {
      isOpen: true,
      phase: "LIVE",
      message: "Market Open (Live trading 9:15 AM - 3:30 PM IST).",
      istTime: istTimeString,
    };
  } else if (timeInMinutes > 930 && timeInMinutes <= 960) {
    return {
      isOpen: false,
      phase: "POST_MARKET",
      message: "Post-Market Closing Session (3:30 PM - 4:00 PM IST).",
      istTime: istTimeString,
    };
  }

  return {
    isOpen: false,
    phase: "CLOSED",
    message: "Market Closed. Next session at 9:15 AM IST.",
    istTime: istTimeString,
  };
}

/**
 * Fetches an NSE/BSE equity quote from Yahoo Finance with a 4s abort timeout.
 */
export async function fetchStockQuote(
  symbol: string,
  exchange: "NSE" | "BSE" = "NSE"
): Promise<StockQuote | null> {
  const cleanSymbol = symbol.trim().toUpperCase().replace(/\.(NS|BO)$/, "");
  const suffix = exchange === "BSE" ? ".BO" : ".NS";
  const ticker = `${cleanSymbol}${suffix}`;

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    ticker
  )}?interval=1d&range=1d`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      console.warn(`[Stock Quote] Provider responded with HTTP ${res.status} for ${ticker}`);
      return null;
    }

    const json = await res.json();
    const meta = json?.chart?.result?.[0]?.meta;

    if (!meta || typeof meta.regularMarketPrice !== "number") {
      console.warn(`[Stock Quote] No price metadata found for ${ticker}`);
      return null;
    }

    const price = meta.regularMarketPrice;
    const prevClose =
      typeof meta.chartPreviousClose === "number"
        ? meta.chartPreviousClose
        : typeof meta.previousClose === "number"
        ? meta.previousClose
        : price;

    const change = +(price - prevClose).toFixed(2);
    const changePercent = prevClose !== 0 ? +(((price - prevClose) / prevClose) * 100).toFixed(2) : 0;

    return {
      symbol: cleanSymbol,
      exchange,
      companyName: meta.shortName || meta.longName || cleanSymbol,
      currentPrice: price,
      previousClose: prevClose,
      change,
      changePercent,
      dayHigh: meta.regularMarketDayHigh || price,
      dayLow: meta.regularMarketDayLow || price,
      fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh || price,
      fiftyTwoWeekLow: meta.fiftyTwoWeekLow || price,
      volume: meta.regularMarketVolume,
      currency: "INR",
      lastUpdated: new Date().toISOString(),
    };
  } catch (err) {
    console.warn(`[Stock Quote] Error fetching quote for ${ticker}:`, err);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
