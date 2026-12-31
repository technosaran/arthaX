import { describe, it, expect } from "vitest";
import { mapPythonChargesToCamel } from "@/lib/backend/fnoMapper";
import { callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

const pyCharges = async (
  instrument_type: string,
  side: string,
  quantity: number,
  price: number,
  opts?: { tradeDate?: string; isExercise?: boolean }
) => {
  const raw = await callPythonAfceFn<Record<string, unknown>>("fno_charges", {
    instrument_type,
    side,
    quantity,
    price,
    trade_date: opts?.tradeDate,
    is_exercise: opts?.isExercise ?? false,
  });
  return {
    ...mapPythonChargesToCamel(raw),
    sttScheduleVersion: String((await callPythonAfceFn<Record<string, unknown>>("fno_stt_schedule", { trade_date: opts?.tradeDate })).version),
  };
};

describe("Zerodha Kite F&O Derivatives & Portfolio Logic (Python AFCE)", () => {
  it("calculates standard Zerodha brokerage capped at flat ₹20 per order via Python AFCE", async () => {
    const smallOrder = await pyCharges("CE", "BUY", 25, 150);
    expect(smallOrder.brokerage).toBeLessThanOrEqual(20);
    expect(smallOrder.brokerage).toBe(1.13);

    const largeOrder = await pyCharges("CE", "BUY", 250, 400);
    expect(largeOrder.brokerage).toBe(20);
  });

  it("applies date-effective statutory STT rates and prioritizes broker contract-note actuals via Python AFCE", async () => {
    const optionBuy = await pyCharges("CE", "BUY", 50, 200);
    expect(optionBuy.stt).toBe(0);

    const optionSellDefault = await pyCharges("CE", "SELL", 50, 200);
    expect(optionSellDefault.stt).toBe(15);
    expect(optionSellDefault.sttScheduleVersion).toBe("FINANCE_ACT_2026");

    const futSellDefault = await pyCharges("FUT", "SELL", 25, 24000);
    expect(futSellDefault.stt).toBe(300);
    expect(futSellDefault.sttScheduleVersion).toBe("FINANCE_ACT_2026");

    expect((await pyCharges("CE", "SELL", 50, 200, { tradeDate: "2025-06-15" })).stt).toBe(10);
    expect((await pyCharges("FUT", "SELL", 25, 24000, { tradeDate: "2025-06-15" })).stt).toBe(120);
    const midSched = await callPythonAfceFn<{ version: string }>("fno_stt_schedule", { trade_date: "2025-06-15" });
    expect(midSched.version).toBe("FINANCE_ACT_2_2024");

    expect((await pyCharges("CE", "SELL", 50, 200, { tradeDate: "2024-06-01" })).stt).toBe(6.25);
    expect((await pyCharges("FUT", "SELL", 25, 24000, { tradeDate: "2024-06-01" })).stt).toBe(75);
    expect((await pyCharges("CE", "SELL", 50, 200, { tradeDate: "2024-06-01", isExercise: true })).stt).toBe(12.5);

    const actualRaw = await callPythonAfceFn<Record<string, unknown>>("fno_contract_charges", {
      instrument_type: "FUT",
      side: "SELL",
      quantity: 25,
      price: 24000,
      trade_date: "2026-12-18",
      contract_charges: { brokerage: 20, stt: 295, exchange_charges: 11.4, sebi_charges: 0.6, stamp_duty: 0, gst: 5.76 },
    });
    const actual = mapPythonChargesToCamel(actualRaw);
    expect(actual.chargeSource).toBe("BROKER_CONTRACT_NOTE");
    expect(actual.stt).toBe(295);
    expect(actual.totalCharges).toBe(332.76);
  });

  it("calculates Realized P&L for Long (BUY) Call Option square-off via Python AFCE", async () => {
    const qty = 50;
    const entryPrice = 120;
    const exitPrice = 185;
    const rawPnL = (exitPrice - entryPrice) * qty;
    expect(rawPnL).toBe(3250);

    const exitCharges = await pyCharges("CE", "SELL", qty, exitPrice);
    const netPnL = +(rawPnL - exitCharges.totalCharges).toFixed(2);
    expect(netPnL).toBeLessThan(rawPnL);
    expect(netPnL).toBeGreaterThan(3200);
  });

  it("calculates Realized P&L for Short (SELL) Option writing square-off via Python AFCE", async () => {
    const qty = 50;
    const entryPrice = 160;
    const exitPrice = 40;
    const rawPnL = (entryPrice - exitPrice) * qty;
    expect(rawPnL).toBe(6000);

    const exitCharges = await pyCharges("PE", "BUY", qty, exitPrice);
    const netPnL = +(rawPnL - exitCharges.totalCharges).toFixed(2);
    expect(netPnL).toBeLessThan(rawPnL);
    expect(netPnL).toBeGreaterThan(5950);
  });

  it("calculates Points to Breakeven based on total statutory charges", () => {
    const qty = 50;
    const totalCharges = 42.5;
    const pointsToBreakeven = +(totalCharges / qty).toFixed(2);
    expect(pointsToBreakeven).toBe(0.85);
  });
});
