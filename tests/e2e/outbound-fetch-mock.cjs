"use strict";

/**
 * Outbound third-party HTTP interceptor active ONLY inside the isolated
 * Playwright E2E Next.js server process when E2E_TEST_MODE=1.
 * All localhost/127.0.0.1 traffic (Next.js, mock Supabase, mock Python, mock Redis)
 * passes straight through untouched.
 */
if (process.env.E2E_TEST_MODE === "1" && typeof globalThis.fetch === "function" && !globalThis.__arthaxE2EFetchPatched) {
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.__arthaxE2EFetchPatched = true;

  const jsonResponse = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  globalThis.fetch = async function patchedE2EFetch(input, init) {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input && typeof input.url === "string"
            ? input.url
            : "";

    if (!rawUrl) {
      return originalFetch(input, init);
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return originalFetch(input, init);
    }

    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
      return originalFetch(input, init);
    }
    if (
      host.includes("fvpfzbuoizzjwgekuhot") ||
      host.includes("vpqsjvnfiilxxqpnfbqb") ||
      host === "arthax.vercel.app" ||
      host === "arthax.technosaran.me"
    ) {
      throw new Error(`[E2E Isolation] Outbound fetch to live Supabase/Production host is forbidden in E2E tests: ${host}`);
    }

    const pathname = parsed.pathname;

    // 1. Zerodha Kite Connect API
    if (host === "api.kite.trade") {
      if (pathname === "/portfolio/holdings") {
        return jsonResponse({
          status: "success",
          data: [
            {
              tradingsymbol: "TCS",
              exchange: "NSE",
              isin: "INE467B01029",
              quantity: 10,
              t1_quantity: 0,
              average_price: 3500,
              last_price: 3920,
              close_price: 3880,
              pnl: 4200,
            },
            {
              tradingsymbol: "HDFCBANK",
              exchange: "NSE",
              isin: "INE040A01034",
              quantity: 25,
              t1_quantity: 0,
              average_price: 1580,
              last_price: 1720,
              close_price: 1700,
              pnl: 3500,
            },
          ],
        });
      }
      if (pathname === "/portfolio/positions") {
        return jsonResponse({ status: "success", data: { net: [], day: [] } });
      }
      if (pathname === "/mf/holdings") {
        return jsonResponse({
          status: "success",
          data: [
            {
              folio: "E2E-FOLIO-001",
              fund: "Axis ELSS Tax Saver Direct Growth",
              tradingsymbol: "INF846K01EW2",
              isin: "INF846K01EW2",
              quantity: 120,
              average_price: 75,
              last_price: 94.5,
              pnl: 2340,
            },
          ],
        });
      }
      if (pathname === "/user/margins") {
        return jsonResponse({
          status: "success",
          data: {
            equity: {
              enabled: true,
              net: 32500.5,
              available: { live_balance: 32500.5, cash: 32500.5, collateral: 0 },
            },
          },
        });
      }
      if (pathname === "/session/token") {
        return jsonResponse({
          status: "success",
          data: {
            access_token: "e2e_kite_access_token",
            public_token: "e2e_kite_public_token",
            user_id: "E2E001",
            user_name: "E2E Trader",
            email: "trader@arthax.test",
            broker: "ZERODHA",
          },
        });
      }
      return jsonResponse({ status: "success", data: {} });
    }

    // 2. Yahoo Finance Stock Quotes & FX
    if (host === "query1.finance.yahoo.com" || host === "query2.finance.yahoo.com") {
      const symbolMatch = decodeURIComponent(pathname).match(/\/chart\/([^/]+)$/);
      const ticker = symbolMatch ? symbolMatch[1].toUpperCase() : "UNKNOWN";
      const priceMap = {
        "USDINR=X": { price: 84.5, prev: 84.4, name: "USD/INR" },
        "TCS.NS": { price: 3920.0, prev: 3880.0, name: "Tata Consultancy Services" },
        "HDFCBANK.NS": { price: 1720.0, prev: 1700.0, name: "HDFC Bank Ltd" },
        "INFY.NS": { price: 1620.0, prev: 1600.0, name: "Infosys Ltd" },
        "RELIANCE.NS": { price: 2950.0, prev: 2910.0, name: "Reliance Industries Ltd" },
      };
      const entry = priceMap[ticker] || { price: 1250.0, prev: 1225.0, name: ticker };
      return jsonResponse({
        chart: {
          result: [
            {
              meta: {
                currency: ticker === "USDINR=X" ? "INR" : "INR",
                symbol: ticker,
                shortName: entry.name,
                longName: entry.name,
                regularMarketPrice: entry.price,
                chartPreviousClose: entry.prev,
                previousClose: entry.prev,
                regularMarketChangePercent: Number((((entry.price - entry.prev) / entry.prev) * 100).toFixed(2)),
                regularMarketDayHigh: entry.price * 1.01,
                regularMarketDayLow: entry.price * 0.99,
                fiftyTwoWeekHigh: entry.price * 1.15,
                fiftyTwoWeekLow: entry.price * 0.85,
                regularMarketVolume: 1250000,
              },
            },
          ],
          error: null,
        },
      });
    }

    // 3. AMFI / MFAPI Mutual Fund Search & NAV
    if (host === "api.mfapi.in") {
      if (pathname === "/mf/search") {
        return jsonResponse([
          { schemeCode: 120503, schemeName: "Axis ELSS Tax Saver Fund - Direct Plan - Growth" },
        ]);
      }
      const schemeMatch = pathname.match(/\/mf\/(\d+)$/);
      const code = schemeMatch ? schemeMatch[1] : "120503";
      return jsonResponse({
        meta: {
          fund_house: "Axis Mutual Fund",
          scheme_type: "Open Ended Schemes",
          scheme_category: "Equity Scheme - ELSS",
          scheme_code: Number(code),
          scheme_name: "Axis ELSS Tax Saver Fund - Direct Plan - Growth",
          isin_growth: "INF846K01EW2",
          isin_div_reinvestment: null,
        },
        data: [
          { date: "15-12-2026", nav: "94.5000" },
          { date: "14-12-2026", nav: "93.8000" },
        ],
        status: "SUCCESS",
      });
    }

    // 4. FX & Bullion Providers
    if (host === "open.er-api.com" || host === "api.exchangerate-api.com" || host === "api.frankfurter.app") {
      return jsonResponse({ result: "success", base_code: "USD", rates: { INR: 84.5 } });
    }
    if (host === "api.metals.dev" || host === "www.goldapi.io") {
      return jsonResponse({
        status: "success",
        metals: { gold: 2650, silver: 31 },
        price_gram_24k: 7850,
        price_gram_22k: 7200,
      });
    }

    // 5. Binance API
    if (host === "api.binance.com") {
      if (pathname.includes("/ticker/price")) {
        return jsonResponse([
          { symbol: "BTCUSDT", price: "92000.00" },
          { symbol: "ETHUSDT", price: "3400.00" },
        ]);
      }
      return jsonResponse({
        balances: [{ asset: "BTC", free: "0.025", locked: "0.0" }],
      });
    }

    // 6. Sentry & Telemetry sinks
    if (host.endsWith("ingest.sentry.io") || host.endsWith("ingest.us.sentry.io")) {
      return jsonResponse({ id: "e2e-sentry-ok" }, 200);
    }

    // 7. Google OAuth / Gmail stubs
    if (host === "gmail.googleapis.com") {
      return jsonResponse({ messages: [], resultSizeEstimate: 0 });
    }
    if (host === "oauth2.googleapis.com") {
      return jsonResponse({ access_token: "e2e_google_access_token", expires_in: 3600, token_type: "Bearer" });
    }

    // Default fail-closed for unexpected outbound network calls in isolated E2E runs
    return jsonResponse({ error: `Blocked external E2E fetch to ${host}${pathname}` }, 502);
  };
}
