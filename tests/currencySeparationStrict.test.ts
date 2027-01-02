import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

describe("Strict Currency Separation & Donut Pluralization", () => {
  const dashboardPath = path.resolve(__dirname, "../src/components/DashboardSection.tsx");
  const dashboard = fs.readFileSync(dashboardPath, "utf-8");
  const donutPath = path.resolve(__dirname, "../src/components/charts/InteractiveDonutChart.tsx");
  const donut = fs.readFileSync(donutPath, "utf-8");

  it("does not include crypto references in DashboardSection", () => {
    expect(dashboard).not.toMatch(/USD Crypto/);
    expect(dashboard).not.toMatch(/cryptoHoldings/);
  });

  it("properly pluralizes 'Class' to 'Classes' rather than 'Classs'", () => {
    expect(donut).not.toMatch(/unitLabel\s*:\s*`\$\{unitLabel\}s`/);
    expect(donut).toMatch(/unitLabel\s*===\s*["']Class["']\s*\?\s*["']Classes["']/);
  });
});
