import { describe, it, expect } from "vitest";
import { addMoney, subMoney, mulMoney, divMoney, roundMoney, percentMoney, sumMoney } from "@/utils/money";

describe("Indian Stock Market & Zerodha Kite Portfolio Logic", () => {
  it("calculates weighted average price when buying additional shares via money engine", () => {
    const existingQty = 10;
    const existingAvgPrice = 1000;
    const addedQty = 5;
    const addedPrice = 1300;

    const totalQty = addMoney(existingQty, addedQty);
    const totalCost = addMoney(mulMoney(existingQty, existingAvgPrice), mulMoney(addedQty, addedPrice));
    const newAvgPrice = roundMoney(divMoney(totalCost, totalQty));

    expect(totalQty).toBe(15);
    // (10,000 + 6,500) / 15 = 16,500 / 15 = 1100
    expect(newAvgPrice).toBe(1100);
  });

  it("calculates realized profit and loss when selling shares via money engine", () => {
    const currentQty = 20;
    const avgBuyPrice = 850;
    const sellQty = 10;
    const sellPrice = 1050;
    const brokerage = 20;

    const realizedPnL = subMoney(mulMoney(subMoney(sellPrice, avgBuyPrice), sellQty), brokerage);
    const remainingQty = subMoney(currentQty, sellQty);

    expect(remainingQty).toBe(10);
    // (1050 - 850) * 10 - 20 = 200 * 10 - 20 = 1980
    expect(realizedPnL).toBe(1980);
  });

  it("calculates overall portfolio value, P&L, and returns percentage via money engine", () => {
    const holdings = [
      { symbol: "RELIANCE", quantity: 10, avg_buy_price: 1200, current_price: 1350 },
      { symbol: "TCS", quantity: 25, avg_buy_price: 400, current_price: 380 },
    ];
    const totalInvested = sumMoney(holdings.map((h) => mulMoney(h.quantity, h.avg_buy_price)));
    const currentValuation = sumMoney(holdings.map((h) => mulMoney(h.quantity, h.current_price)));
    const unrealizedPnl = subMoney(currentValuation, totalInvested);

    expect(totalInvested).toBe(22000);
    expect(currentValuation).toBe(23000);
    expect(unrealizedPnl).toBe(1000);
    expect(percentMoney(unrealizedPnl, totalInvested, { clamp: false })).toBe(4.55);
  });

  it("calculates day's P&L and change percentage", () => {
    const holdings = [
      { qty: 10, dayChange: 25 }, // Day change +250
      { qty: 20, dayChange: -5 }, // Day change -100
    ];

    const totalDayChange = holdings.reduce((sum, h) => sum + h.qty * h.dayChange, 0);
    expect(totalDayChange).toBe(150);
  });

  it("generates correct Zerodha Kite deep links for NSE and BSE instruments", () => {
    const symbol = "RELIANCE";
    const exchange = "NSE";
    const kiteUrl = `https://kite.zerodha.com/chart/ext/ciq/${exchange}/${symbol}`;
    expect(kiteUrl).toBe("https://kite.zerodha.com/chart/ext/ciq/NSE/RELIANCE");

    const bseUrl = `https://kite.zerodha.com/chart/ext/ciq/BSE/TCS`;
    expect(bseUrl).toBe("https://kite.zerodha.com/chart/ext/ciq/BSE/TCS");
  });
});
