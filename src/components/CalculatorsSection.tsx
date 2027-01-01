"use client";

import React, { useState, useMemo } from "react";
import { Calculator, Plus, Trash2 } from "lucide-react";
import { formatINRClean } from "@/utils/money";
import { PageHeader } from "@/components/ui/PageHeader";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import {
  calculateCagr,
  calculateEmi,
  calculateFdMaturity,
  calculateInflationFutureCost,
  calculateLumpsum,
  calculateRetirementNeeds,
  calculateSip,
  calculateSwpWithInflation,
  calculateXirr,
  type CashFlowEntry,
} from "@/utils/financialCalculators";

type CalcKind =
  | "sip"
  | "lumpsum"
  | "xirr"
  | "cagr"
  | "emi"
  | "inflation"
  | "future_cost"
  | "retirement"
  | "swp"
  | "fd";

const CALC_OPTIONS: Array<{ id: CalcKind; label: string; desc: string }> = [
  { id: "sip", label: "SIP", desc: "Monthly SIP wealth projection" },
  { id: "lumpsum", label: "Lumpsum", desc: "One-time investment compounding" },
  { id: "xirr", label: "XIRR", desc: "Annualized return on irregular cashflows" },
  { id: "cagr", label: "CAGR", desc: "Compound annual growth rate" },
  { id: "emi", label: "EMI", desc: "Loan monthly EMI & total interest" },
  { id: "inflation", label: "Inflation", desc: "Purchasing power erosion over time" },
  { id: "future_cost", label: "Future Cost", desc: "Goal cost adjusted for inflation" },
  { id: "retirement", label: "Retirement", desc: "Corpus & SIP required for retirement" },
  { id: "swp", label: "SWP + Inflation", desc: "Systematic withdrawal sustainability" },
  { id: "fd", label: "FD", desc: "Fixed deposit maturity & effective yield" },
];

export default function CalculatorsSection() {
  const [activeCalc, setActiveCalc] = useState<CalcKind>("sip");

  // SIP / Lumpsum
  const [sipMonthly, setSipMonthly] = useState("25000");
  const [lumpPrincipal, setLumpPrincipal] = useState("500000");
  const [ratePct, setRatePct] = useState("12");
  const [years, setYears] = useState("10");

  // CAGR
  const [cagrStart, setCagrStart] = useState("100000");
  const [cagrEnd, setCagrEnd] = useState("250000");
  const [cagrYears, setCagrYears] = useState("5");

  // EMI
  const [emiPrincipal, setEmiPrincipal] = useState("5000000");
  const [emiRate, setEmiRate] = useState("8.5");
  const [emiYears, setEmiYears] = useState("20");

  // Inflation & Future Cost
  const [infAmount, setInfAmount] = useState("1000000");
  const [infRate, setInfRate] = useState("7");
  const [infYears, setInfYears] = useState("10");

  // Retirement
  const [retAgeNow, setRetAgeNow] = useState("30");
  const [retAgeTarget, setRetAgeTarget] = useState("55");
  const [retLifeExp, setRetLifeExp] = useState("85");
  const [retExpense, setRetExpense] = useState("60000");
  const [retPreReturn, setRetPreReturn] = useState("12");
  const [retPostReturn, setRetPostReturn] = useState("8");
  const [retInf, setRetInf] = useState("6");

  // SWP
  const [swpCorpus, setSwpCorpus] = useState("10000000");
  const [swpDraw, setSwpDraw] = useState("50000");
  const [swpReturn, setSwpReturn] = useState("9");
  const [swpInf, setSwpInf] = useState("6");
  const [swpYears, setSwpYears] = useState("25");

  // FD
  const [fdPrincipal, setFdPrincipal] = useState("500000");
  const [fdRate, setFdRate] = useState("7.25");
  const [fdYears, setFdYears] = useState("5");
  const [fdComp, setFdComp] = useState<"1" | "2" | "4" | "12">("4");

  // XIRR
  const [xirrFlows, setXirrFlows] = useState<CashFlowEntry[]>([
    { date: "2024-01-01", amount: -100000 },
    { date: "2025-01-01", amount: -100000 },
    { date: "2026-01-01", amount: 248000 },
  ]);

  const sipRes = useMemo(() => calculateSip(Number(sipMonthly), Number(ratePct), Number(years)), [sipMonthly, ratePct, years]);
  const lumpRes = useMemo(() => calculateLumpsum(Number(lumpPrincipal), Number(ratePct), Number(years)), [lumpPrincipal, ratePct, years]);
  const cagrRes = useMemo(() => calculateCagr(Number(cagrStart), Number(cagrEnd), Number(cagrYears)), [cagrStart, cagrEnd, cagrYears]);
  const emiRes = useMemo(() => calculateEmi(Number(emiPrincipal), Number(emiRate), Number(emiYears) * 12), [emiPrincipal, emiRate, emiYears]);
  const infRes = useMemo(() => calculateInflationFutureCost(Number(infAmount), Number(infRate), Number(infYears)), [infAmount, infRate, infYears]);
  const futureSipNeeded = useMemo(() => {
    const r = (Number(ratePct) || 12) / 100 / 12;
    const n = Math.max(1, (Number(infYears) || 1) * 12);
    if (r === 0) return Math.round(infRes.futureCost / n);
    return Math.round(infRes.futureCost / (((Math.pow(1 + r, n) - 1) / r) * (1 + r)));
  }, [infRes.futureCost, infYears, ratePct]);
  const retRes = useMemo(
    () =>
      calculateRetirementNeeds({
        currentAge: Number(retAgeNow) || 30,
        retirementAge: Number(retAgeTarget) || 55,
        lifeExpectancy: Number(retLifeExp) || 85,
        currentMonthlyExpense: Number(retExpense) || 60000,
        inflationPct: Number(retInf) || 6,
        preRetirementReturnPct: Number(retPreReturn) || 12,
        postRetirementReturnPct: Number(retPostReturn) || 8,
      }),
    [retAgeNow, retAgeTarget, retLifeExp, retExpense, retInf, retPreReturn, retPostReturn]
  );
  const swpRes = useMemo(
    () =>
      calculateSwpWithInflation(
        Number(swpCorpus),
        Number(swpDraw),
        Number(swpReturn),
        Number(swpInf),
        Number(swpYears)
      ),
    [swpCorpus, swpDraw, swpReturn, swpInf, swpYears]
  );
  const fdRes = useMemo(
    () =>
      calculateFdMaturity(
        Number(fdPrincipal),
        Number(fdRate),
        Number(fdYears),
        Number(fdComp) as 1 | 2 | 4 | 12
      ),
    [fdPrincipal, fdRate, fdYears, fdComp]
  );
  const xirrVal = useMemo(() => calculateXirr(xirrFlows), [xirrFlows]);

  const activeMeta = CALC_OPTIONS.find((c) => c.id === activeCalc)!;

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PageHeader
        title="Financial Calculators"
        description="10 interactive planning calculators for SIP, Lumpsum, XIRR, CAGR, EMI, Inflation, Retirement, SWP, and FDs."
        icon={<Calculator size={24} className="text-[var(--app-accent)]" />}
      />

      <div className="max-w-7xl space-y-6">
        {/* Calculator Selector Pills */}
        <div className="flex flex-wrap gap-2">
          {CALC_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setActiveCalc(opt.id)}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold border transition-all cursor-pointer ${
                activeCalc === opt.id
                  ? "bg-[var(--app-accent)] text-[var(--app-accent-fg)] border-transparent shadow-xs"
                  : "bg-[var(--app-card)] text-[var(--app-fg)] border-[var(--app-border)] hover:bg-[var(--app-card-hover)]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div
          className="rounded-2xl p-5 sm:p-7 border border-[var(--app-border)] grid grid-cols-1 lg:grid-cols-12 gap-6"
          style={{ backgroundColor: "var(--app-card)" }}
        >
          {/* Left: Inputs */}
          <div className="lg:col-span-6 space-y-4">
            <div>
              <h2 className="text-base font-bold">{activeMeta.label} Calculator</h2>
              <p className="text-xs text-[var(--app-muted)] mt-0.5">{activeMeta.desc}</p>
            </div>

            {activeCalc === "sip" && (
              <div className="space-y-3">
                <Input label="Monthly SIP (₹)" type="number" min={100} value={sipMonthly} onChange={(e) => setSipMonthly(e.target.value)} />
                <Input label="Expected Return (% p.a.)" type="number" step="0.5" min={0} value={ratePct} onChange={(e) => setRatePct(e.target.value)} />
                <Input label="Duration (Years)" type="number" min={1} max={50} value={years} onChange={(e) => setYears(e.target.value)} />
              </div>
            )}

            {activeCalc === "lumpsum" && (
              <div className="space-y-3">
                <Input label="Initial Investment (₹)" type="number" min={100} value={lumpPrincipal} onChange={(e) => setLumpPrincipal(e.target.value)} />
                <Input label="Expected Return (% p.a.)" type="number" step="0.5" min={0} value={ratePct} onChange={(e) => setRatePct(e.target.value)} />
                <Input label="Duration (Years)" type="number" min={1} max={50} value={years} onChange={(e) => setYears(e.target.value)} />
              </div>
            )}

            {activeCalc === "cagr" && (
              <div className="space-y-3">
                <Input label="Initial Value (₹)" type="number" min={1} value={cagrStart} onChange={(e) => setCagrStart(e.target.value)} />
                <Input label="Final Value (₹)" type="number" min={1} value={cagrEnd} onChange={(e) => setCagrEnd(e.target.value)} />
                <Input label="Duration (Years)" type="number" step="0.5" min={0.5} value={cagrYears} onChange={(e) => setCagrYears(e.target.value)} />
              </div>
            )}

            {activeCalc === "emi" && (
              <div className="space-y-3">
                <Input label="Loan Amount (₹)" type="number" min={1000} value={emiPrincipal} onChange={(e) => setEmiPrincipal(e.target.value)} />
                <Input label="Interest Rate (% p.a.)" type="number" step="0.1" min={0} value={emiRate} onChange={(e) => setEmiRate(e.target.value)} />
                <Input label="Tenure (Years)" type="number" min={1} max={40} value={emiYears} onChange={(e) => setEmiYears(e.target.value)} />
              </div>
            )}

            {(activeCalc === "inflation" || activeCalc === "future_cost") && (
              <div className="space-y-3">
                <Input label="Today's Cost (₹)" type="number" min={100} value={infAmount} onChange={(e) => setInfAmount(e.target.value)} />
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { label: "7% General", val: "7" },
                    { label: "10% Education", val: "10" },
                    { label: "12% Real Estate", val: "12" },
                    { label: "14% Medical", val: "14" },
                  ].map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setInfRate(p.val)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold border border-[var(--app-border)] bg-[var(--app-card-subtle)] hover:bg-[var(--app-card-hover)] cursor-pointer"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <Input label="Inflation Rate (% p.a.)" type="number" step="0.5" min={0} value={infRate} onChange={(e) => setInfRate(e.target.value)} />
                <Input label="Years from Now" type="number" min={1} max={50} value={infYears} onChange={(e) => setInfYears(e.target.value)} />
                {activeCalc === "future_cost" && (
                  <Input label="Expected Investment Return (% p.a.)" type="number" step="0.5" min={0} value={ratePct} onChange={(e) => setRatePct(e.target.value)} />
                )}
              </div>
            )}

            {activeCalc === "retirement" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input label="Current Age" type="number" min={18} max={80} value={retAgeNow} onChange={(e) => setRetAgeNow(e.target.value)} />
                <Input label="Retirement Age" type="number" min={25} max={85} value={retAgeTarget} onChange={(e) => setRetAgeTarget(e.target.value)} />
                <Input label="Life Expectancy" type="number" min={50} max={105} value={retLifeExp} onChange={(e) => setRetLifeExp(e.target.value)} />
                <Input label="Monthly Expense Today (₹)" type="number" min={1000} value={retExpense} onChange={(e) => setRetExpense(e.target.value)} />
                <Input label="Pre-Ret Return (%)" type="number" step="0.5" value={retPreReturn} onChange={(e) => setRetPreReturn(e.target.value)} />
                <Input label="Post-Ret Return (%)" type="number" step="0.5" value={retPostReturn} onChange={(e) => setRetPostReturn(e.target.value)} />
                <Input label="Inflation (% p.a.)" type="number" step="0.5" value={retInf} onChange={(e) => setRetInf(e.target.value)} />
              </div>
            )}

            {activeCalc === "swp" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input label="Initial Corpus (₹)" type="number" min={1000} value={swpCorpus} onChange={(e) => setSwpCorpus(e.target.value)} />
                <Input label="Initial Monthly Withdrawal (₹)" type="number" min={500} value={swpDraw} onChange={(e) => setSwpDraw(e.target.value)} />
                <Input label="Expected Return (% p.a.)" type="number" step="0.5" value={swpReturn} onChange={(e) => setSwpReturn(e.target.value)} />
                <Input label="Annual Withdrawal Inflation (%)" type="number" step="0.5" value={swpInf} onChange={(e) => setSwpInf(e.target.value)} />
                <Input label="Horizon (Years)" type="number" min={1} max={60} value={swpYears} onChange={(e) => setSwpYears(e.target.value)} />
              </div>
            )}

            {activeCalc === "fd" && (
              <div className="space-y-3">
                <Input label="Deposit Principal (₹)" type="number" min={500} value={fdPrincipal} onChange={(e) => setFdPrincipal(e.target.value)} />
                <Input label="Annual Interest Rate (%)" type="number" step="0.1" value={fdRate} onChange={(e) => setFdRate(e.target.value)} />
                <Input label="Tenure (Years)" type="number" step="0.5" min={0.5} value={fdYears} onChange={(e) => setFdYears(e.target.value)} />
                <Select
                  label="Compounding Frequency"
                  value={fdComp}
                  onChange={(e) => setFdComp(e.target.value as "1" | "2" | "4" | "12")}
                  options={[
                    { value: "4", label: "Quarterly (Standard Bank FD)" },
                    { value: "12", label: "Monthly" },
                    { value: "2", label: "Half-Yearly" },
                    { value: "1", label: "Annually" },
                  ]}
                />
              </div>
            )}

            {activeCalc === "xirr" && (
              <div className="space-y-2.5">
                <p className="text-[11px] text-[var(--app-muted)]">
                  Enter negative amounts for investments/outflows and positive amounts for redemptions or current value.
                </p>
                {xirrFlows.map((row, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                    <div className="col-span-5">
                      <Input
                        type="date"
                        value={row.date}
                        onChange={(e) =>
                          setXirrFlows((prev) =>
                            prev.map((f, i) => (i === idx ? { ...f, date: e.target.value } : f))
                          )
                        }
                      />
                    </div>
                    <div className="col-span-5">
                      <Input
                        type="number"
                        value={row.amount}
                        onChange={(e) =>
                          setXirrFlows((prev) =>
                            prev.map((f, i) =>
                              i === idx ? { ...f, amount: Number(e.target.value) || 0 } : f
                            )
                          )
                        }
                      />
                    </div>
                    <div className="col-span-2 flex justify-end">
                      {xirrFlows.length > 2 && (
                        <button
                          type="button"
                          onClick={() => setXirrFlows((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-2 rounded-lg text-[var(--app-muted)] hover:text-rose-500 cursor-pointer"
                          aria-label="Remove cashflow row"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                <Button
                  size="xs"
                  variant="outline"
                  icon={<Plus size={12} />}
                  onClick={() =>
                    setXirrFlows((prev) => [...prev, { date: "2027-01-01", amount: 50000 }])
                  }
                >
                  Add Cashflow
                </Button>
              </div>
            )}
          </div>

          {/* Right: Output Cards */}
          <div className="lg:col-span-6 p-5 rounded-2xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] flex flex-col justify-center space-y-4">
            {(activeCalc === "sip" || activeCalc === "lumpsum") && (() => {
              const r = activeCalc === "sip" ? sipRes : lumpRes;
              return (
                <>
                  <div>
                    <div className="text-xs font-mono uppercase text-[var(--app-muted)]">Projected Corpus</div>
                    <div className="text-3xl sm:text-4xl font-extrabold font-mono text-emerald-500 mt-1">
                      {formatINRClean(r.totalValue)}
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-xs pt-2 border-t border-[var(--app-border-subtle)]">
                    <div>
                      <div className="text-[var(--app-muted)]">Total Invested</div>
                      <div className="text-base font-bold font-mono mt-0.5">{formatINRClean(r.invested)}</div>
                    </div>
                    <div>
                      <div className="text-[var(--app-muted)]">Estimated Gains</div>
                      <div className="text-base font-bold font-mono text-sky-500 mt-0.5">
                        +{formatINRClean(r.estimatedReturns)}
                      </div>
                    </div>
                  </div>
                </>
              );
            })()}

            {activeCalc === "cagr" && (
              <>
                <div>
                  <div className="text-xs font-mono uppercase text-[var(--app-muted)]">Annualized CAGR</div>
                  <div className="text-4xl font-extrabold font-mono text-emerald-500 mt-1">
                    {cagrRes.cagrPct.toFixed(2)}%
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs pt-2 border-t border-[var(--app-border-subtle)]">
                  <div>
                    <div className="text-[var(--app-muted)]">Absolute Gain</div>
                    <div className="text-base font-bold font-mono mt-0.5">{formatINRClean(cagrRes.absoluteGain)}</div>
                  </div>
                  <div>
                    <div className="text-[var(--app-muted)]">Wealth Multiple</div>
                    <div className="text-base font-bold font-mono text-sky-500 mt-0.5">{cagrRes.multiple.toFixed(2)}x</div>
                  </div>
                </div>
              </>
            )}

            {activeCalc === "emi" && (
              <>
                <div>
                  <div className="text-xs font-mono uppercase text-[var(--app-muted)]">Monthly EMI</div>
                  <div className="text-4xl font-extrabold font-mono text-amber-500 mt-1">
                    {formatINRClean(emiRes.monthlyEmi)}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs pt-2 border-t border-[var(--app-border-subtle)]">
                  <div>
                    <div className="text-[var(--app-muted)]">Total Interest</div>
                    <div className="text-base font-bold font-mono text-rose-500 mt-0.5">{formatINRClean(emiRes.totalInterest)}</div>
                  </div>
                  <div>
                    <div className="text-[var(--app-muted)]">Total Repayment</div>
                    <div className="text-base font-bold font-mono mt-0.5">{formatINRClean(emiRes.totalPayment)}</div>
                  </div>
                </div>
              </>
            )}

            {(activeCalc === "inflation" || activeCalc === "future_cost") && (
              <>
                <div>
                  <div className="text-xs font-mono uppercase text-[var(--app-muted)]">Future Cost in {infYears} Years</div>
                  <div className="text-4xl font-extrabold font-mono text-amber-500 mt-1">
                    {formatINRClean(infRes.futureCost)}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs pt-2 border-t border-[var(--app-border-subtle)]">
                  <div>
                    <div className="text-[var(--app-muted)]">
                      {activeCalc === "future_cost" ? "Required Monthly SIP" : "Purchasing Power Today"}
                    </div>
                    <div className="text-base font-bold font-mono text-emerald-500 mt-0.5">
                      {activeCalc === "future_cost"
                        ? `${formatINRClean(futureSipNeeded)}/mo`
                        : formatINRClean(infRes.purchasingPowerToday)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--app-muted)]">Inflation Erosion</div>
                    <div className="text-base font-bold font-mono text-rose-500 mt-0.5">
                      +{formatINRClean(infRes.inflationImpact)}
                    </div>
                  </div>
                </div>
              </>
            )}

            {activeCalc === "retirement" && (
              <>
                <div>
                  <div className="text-xs font-mono uppercase text-[var(--app-muted)]">
                    Required Corpus at Age {retAgeTarget}
                  </div>
                  <div className="text-3xl sm:text-4xl font-extrabold font-mono text-emerald-500 mt-1">
                    {formatINRClean(retRes.requiredCorpus)}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs pt-2 border-t border-[var(--app-border-subtle)]">
                  <div>
                    <div className="text-[var(--app-muted)]">Monthly SIP Needed</div>
                    <div className="text-base font-bold font-mono text-sky-500 mt-0.5">
                      {formatINRClean(retRes.requiredMonthlySip)}/mo
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--app-muted)]">Monthly Expense @ Ret</div>
                    <div className="text-base font-bold font-mono mt-0.5">
                      {formatINRClean(retRes.monthlyExpenseAtRetirement)}/mo
                    </div>
                  </div>
                </div>
              </>
            )}

            {activeCalc === "swp" && (
              <>
                <div className="flex items-center justify-between">
                  <div className="text-xs font-mono uppercase text-[var(--app-muted)]">
                    Final Corpus After {swpYears}Y
                  </div>
                  <Badge size="xs" variant={swpRes.depletedYear ? "danger" : "success"}>
                    {swpRes.depletedYear ? `Depletes in Year ${swpRes.depletedYear}` : "Sustainable"}
                  </Badge>
                </div>
                <div className="text-3xl sm:text-4xl font-extrabold font-mono text-emerald-500">
                  {formatINRClean(swpRes.finalCorpus)}
                </div>
                <div className="text-xs pt-2 border-t border-[var(--app-border-subtle)]">
                  <span className="text-[var(--app-muted)]">Total Inflation-Adjusted Withdrawn: </span>
                  <strong className="font-mono">{formatINRClean(swpRes.totalWithdrawn)}</strong>
                </div>
              </>
            )}

            {activeCalc === "fd" && (
              <>
                <div>
                  <div className="text-xs font-mono uppercase text-[var(--app-muted)]">Maturity Amount</div>
                  <div className="text-4xl font-extrabold font-mono text-emerald-500 mt-1">
                    {formatINRClean(fdRes.maturityAmount)}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs pt-2 border-t border-[var(--app-border-subtle)]">
                  <div>
                    <div className="text-[var(--app-muted)]">Interest Earned</div>
                    <div className="text-base font-bold font-mono text-sky-500 mt-0.5">
                      +{formatINRClean(fdRes.interestEarned)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[var(--app-muted)]">Effective Annual Yield</div>
                    <div className="text-base font-bold font-mono mt-0.5">
                      {fdRes.effectiveYieldPct.toFixed(2)}%
                    </div>
                  </div>
                </div>
              </>
            )}

            {activeCalc === "xirr" && (
              <div>
                <div className="text-xs font-mono uppercase text-[var(--app-muted)]">Annualized XIRR</div>
                <div className="text-4xl font-extrabold font-mono text-emerald-500 mt-1">
                  {xirrVal !== null ? `${xirrVal.toFixed(2)}%` : "Need + & − flows"}
                </div>
                <p className="text-xs text-[var(--app-muted)] mt-2">
                  Solved using Newton-Raphson across {xirrFlows.length} cashflow dates.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
