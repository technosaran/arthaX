"use client";

import { useEffect, useState } from "react";
import { Calculator } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { formatINRFlex as formatINR } from "@/utils/money";
import { readJsonSafe } from "@/utils/apiClient";

interface BondLike {
  name: string;
  quantity: number;
  face_value: number;
  current_price?: number | null;
  avg_buy_price: number;
  coupon_rate: number;
  coupon_frequency?: string;
  last_coupon_date?: string | null;
  maturity_date?: string | null;
}

interface FixedIncomeResponse {
  weighted_average_ytm_pct: number | null;
  weighted_modified_duration_years: number | null;
  total_accrued_interest: number;
  upcoming_calendar: Array<{
    date: string;
    event_type: string;
    instrument: string;
    amount: number;
    days_remaining: number;
  }>;
}

function mapFrequency(freq?: string): number {
  const f = String(freq || "").toUpperCase();
  if (f === "MONTHLY") return 12;
  if (f === "QUARTERLY") return 4;
  if (f === "ANNUAL" || f === "YEARLY") return 1;
  return 2;
}

export default function FixedIncomeAnalyticsCard({ holdings }: { holdings: BondLike[] }) {
  const [data, setData] = useState<FixedIncomeResponse | null>(null);

  useEffect(() => {
    if (holdings.length === 0) return;
    let active = true;
    const run = async () => {
      try {
        const res = await fetch("/api/v1/calculations/fixed-income", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            instruments: holdings.map((b) => ({
              name: b.name,
              instrument_type: "BOND",
              quantity: Number(b.quantity) || 1,
              face_value: Number(b.face_value) || 1000,
              current_price: Number(b.current_price) || Number(b.avg_buy_price) || Number(b.face_value) || 1000,
              coupon_rate: Number(b.coupon_rate) || 0,
              coupon_frequency: mapFrequency(b.coupon_frequency),
              last_coupon_date: b.last_coupon_date || undefined,
              maturity_date: b.maturity_date || undefined,
            })),
          }),
        });
        const json = (await readJsonSafe(res)) as { data?: FixedIncomeResponse } | null;
        if (active && res.ok && json?.data) {
          setData(json.data);
        }
      } catch {
        // Non-fatal
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [holdings]);

  if (holdings.length === 0 || !data) return null;

  return (
    <Card className="p-5 space-y-3">
      <div className="flex items-center gap-2 text-xs font-bold text-[var(--app-fg)]">
        <Calculator size={15} className="text-emerald-500" />
        <span>Fixed-Income YTM, Duration & Accrued Interest</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs font-mono">
        <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
          <div className="text-[var(--app-muted)]">Weighted Avg YTM</div>
          <div className="text-base font-bold">
            {data.weighted_average_ytm_pct !== null ? `${data.weighted_average_ytm_pct.toFixed(2)}%` : "N/A"}
          </div>
        </div>
        <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
          <div className="text-[var(--app-muted)]">Modified Duration</div>
          <div className="text-base font-bold">
            {data.weighted_modified_duration_years !== null
              ? `${data.weighted_modified_duration_years.toFixed(2)} yrs`
              : "N/A"}
          </div>
        </div>
        <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
          <div className="text-[var(--app-muted)]">Accrued Interest</div>
          <div className="text-base font-bold">{formatINR(data.total_accrued_interest || 0)}</div>
        </div>
      </div>
    </Card>
  );
}
