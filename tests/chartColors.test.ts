import { describe, it, expect } from "vitest";
import {
  DISTINCT_CHART_PALETTE,
  colorDistance,
  ensureDistinctColors,
  ensureDistinctSegmentColors,
  getCategoryColor,
  buildDistinctColorMap,
} from "../src/utils/chartColors";
import { BUDGET_CATEGORIES } from "../src/utils/budgetUtils";

describe("Chart Colors - Distinct Perceptual Color Engine", () => {
  it("keeps the top 10 curated palette colors strongly separated", () => {
    const top10 = DISTINCT_CHART_PALETTE.slice(0, 10);
    expect(new Set(top10).size).toBe(10);

    for (let i = 0; i < top10.length; i++) {
      for (let j = i + 1; j < top10.length; j++) {
        expect(colorDistance(top10[i], top10[j])).toBeGreaterThanOrEqual(30);
      }
    }
  });

  it("replaces identical fallback colors (e.g. 6 segments all green) with distinct colors", () => {
    const segments = [
      { label: "Salary", value: 200000, color: "#10B981" },
      { label: "Cashback", value: 15000, color: "#10B981" },
      { label: "Refunds", value: 12000, color: "#10B981" },
      { label: "Other", value: 10000, color: "#71717A" },
      { label: "Stipend", value: 8000, color: "#10B981" },
      { label: "Gift", value: 5000, color: "#10B981" },
    ];

    const resolved = ensureDistinctSegmentColors(segments);
    const colors = resolved.map((s) => s.color);
    expect(new Set(colors).size).toBe(6);

    for (let i = 0; i < colors.length; i++) {
      for (let j = i + 1; j < colors.length; j++) {
        expect(colorDistance(colors[i], colors[j])).toBeGreaterThanOrEqual(35);
      }
    }
  });

  it("replaces visually similar shades (e.g. multiple greens or blues) with distinct hues", () => {
    const similarGreens = [
      { label: "A", color: "#10B981" },
      { label: "B", color: "#14B8A6" },
      { label: "C", color: "#059669" },
      { label: "D", color: "#34D399" },
    ];

    const resolved = ensureDistinctColors(similarGreens);
    expect(new Set(resolved).size).toBe(4);
    for (let i = 0; i < resolved.length; i++) {
      for (let j = i + 1; j < resolved.length; j++) {
        expect(colorDistance(resolved[i], resolved[j])).toBeGreaterThanOrEqual(35);
      }
    }
  });

  it("matches category colors case-insensitively and avoids single-color fallback", () => {
    const map = { Salary: "#10B981", Freelance: "#A855F7" };
    expect(getCategoryColor("salary", map)).toBe("#10B981");
    expect(getCategoryColor("FREELANCE", map)).toBe("#A855F7");

    const custom1 = getCategoryColor("Consulting", map);
    const custom2 = getCategoryColor("Royalties", map);
    expect(custom1).toMatch(/^#[0-9A-F]{6}$/);
    expect(custom2).toMatch(/^#[0-9A-F]{6}$/);
    expect(custom1).not.toBe(custom2);
  });

  it("ensures all 31 master budget/expense categories have unique non-duplicate colors", () => {
    const colors = BUDGET_CATEGORIES.map((c) => c.color);
    expect(new Set(colors).size).toBe(BUDGET_CATEGORIES.length);
  });

  it("builds distinct color maps even for 25+ dynamic labels", () => {
    const labels = Array.from({ length: 28 }, (_, i) => `Category ${i + 1}`);
    const map = buildDistinctColorMap(labels);
    const values = Object.values(map);
    expect(values).toHaveLength(28);
    expect(new Set(values).size).toBe(28);
  });
});
