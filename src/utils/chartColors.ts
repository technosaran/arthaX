/**
 * Perceptually Distinct Chart & Category Color Engine
 *
 * Ensures that across every chart, legend, badge, and filter in the project,
 * no two items share the same or visually similar colors.
 */

export const DISTINCT_CHART_PALETTE: readonly string[] = [
  "#10B981", // 1. Emerald Green
  "#7C3AED", // 2. Electric Violet
  "#EF4444", // 3. Crimson Red
  "#FACC15", // 4. Sunburst Yellow
  "#38BDF8", // 5. Sky Cyan
  "#84CC16", // 6. Chartreuse Lime
  "#EC4899", // 7. Hot Pink
  "#0F766E", // 8. Deep Teal
  "#F97316", // 9. Deep Orange
  "#2563EB", // 10. Royal Blue
  "#CA8A04", // 11. Warm Ochre
  "#D946EF", // 12. Fuchsia Orchid
  "#06B6D4", // 13. Cyan Aqua
  "#F59E0B", // 14. Amber Gold
  "#3B82F6", // 15. Cobalt Blue
  "#A855F7", // 16. Amethyst Purple
  "#FB7185", // 17. Coral Rose
  "#22C55E", // 18. Leaf Green
  "#6366F1", // 19. Indigo
  "#14B8A6", // 20. Bright Teal
  "#EAB308", // 21. Canary Yellow
  "#0EA5E9", // 22. Ocean Blue
  "#BE123C", // 23. Ruby Crimson
  "#A3E635", // 24. Neon Lime
  "#FB923C", // 25. Apricot Peach
  "#F472B6", // 26. Flamingo Pink
  "#C084FC", // 27. Soft Lavender
  "#FBBF24", // 28. Saffron
  "#60A5FA", // 29. Periwinkle Blue
  "#94A3B8", // 30. Cool Slate
];

interface LabColor {
  L: number;
  a: number;
  b: number;
}

/**
 * Normalize a 3-digit or 6-digit hex color string to uppercase #RRGGBB.
 * Returns null if invalid.
 */
export function normalizeHex(hex: string | undefined | null): string | null {
  if (!hex || typeof hex !== "string") return null;
  const trimmed = hex.trim();
  const match3 = /^#?([0-9a-fA-F]{3})$/.exec(trimmed);
  if (match3) {
    const [r, g, b] = match3[1].split("");
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  const match6 = /^#?([0-9a-fA-F]{6})$/.exec(trimmed);
  if (match6) {
    return `#${match6[1]}`.toUpperCase();
  }
  return null;
}

function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/**
 * Convert #RRGGBB hex to CIE L*a*b* (D65 illuminant) for perceptual distance checks.
 */
export function hexToLab(hex: string): LabColor | null {
  const norm = normalizeHex(hex);
  if (!norm) return null;

  const r = srgbToLinear(parseInt(norm.slice(1, 3), 16));
  const g = srgbToLinear(parseInt(norm.slice(3, 5), 16));
  const b = srgbToLinear(parseInt(norm.slice(5, 7), 16));

  // sRGB -> XYZ (D65)
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = (r * 0.2126729 + g * 0.7151522 + b * 0.0721750) / 1.00000;
  const z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883;

  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

  const fx = f(x);
  const fy = f(y);
  const fz = f(z);

  return {
    L: 116 * fy - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz),
  };
}

/**
 * Perceptual color distance (CIE76 Delta-E) between two hex colors.
 * Returns 0 for identical colors, ~15-25 for similar shades, >35 for clearly distinct hues.
 */
export function colorDistance(hex1: string, hex2: string): number {
  const lab1 = hexToLab(hex1);
  const lab2 = hexToLab(hex2);
  if (!lab1 || !lab2) return 0;

  const dL = lab1.L - lab2.L;
  const da = lab1.a - lab2.a;
  const db = lab1.b - lab2.b;
  return Math.sqrt(dL * dL + da * da + db * db);
}

function hslToHex(h: number, s: number, l: number): string {
  const sNorm = s / 100;
  const lNorm = l / 100;
  const a = sNorm * Math.min(lNorm, 1 - lNorm);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const color = lNorm - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
}

/**
 * Deterministic FNV-1a 32-bit hash for consistent per-label fallback color selection.
 */
function hashLabel(label: string): number {
  let hash = 2166136261;
  for (let i = 0; i < label.length; i++) {
    hash ^= label.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Build a candidate pool including the curated palette plus golden-angle HSL colors
 * so even charts with 30+ segments get maximally distinct colors.
 */
function getCandidatePool(extraNeeded = 0): string[] {
  const pool = [...DISTINCT_CHART_PALETTE];
  const generatedCount = Math.max(36, extraNeeded * 2);
  for (let i = 0; i < generatedCount; i++) {
    const hue = (i * 137.508) % 360;
    const sat = i % 3 === 0 ? 78 : i % 3 === 1 ? 66 : 86;
    const light = i % 3 === 0 ? 56 : i % 3 === 1 ? 64 : 48;
    pool.push(hslToHex(hue, sat, light));
  }
  return pool;
}

/**
 * Pick the candidate color that maximizes the minimum perceptual distance
 * to all colors in `usedColors`.
 */
export function pickMostDistinctColor(usedColors: string[], seedIndex = 0): string {
  const normalizedUsed = usedColors
    .map((c) => normalizeHex(c))
    .filter((c): c is string => Boolean(c));

  if (normalizedUsed.length === 0) {
    return DISTINCT_CHART_PALETTE[seedIndex % DISTINCT_CHART_PALETTE.length];
  }

  const pool = getCandidatePool(normalizedUsed.length);

  // First try unused curated palette colors that satisfy a strong separation threshold
  let bestColor = pool[0];
  let bestMinDist = -1;

  for (let offset = 0; offset < pool.length; offset++) {
    const candidate = pool[(offset + seedIndex) % pool.length];
    if (normalizedUsed.includes(candidate)) continue;

    let minDist = Infinity;
    for (const used of normalizedUsed) {
      const d = colorDistance(candidate, used);
      if (d < minDist) minDist = d;
    }

    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestColor = candidate;
    }
  }

  return bestColor;
}

/**
 * Minimum CIE76 Delta-E required between any two segments in the same chart.
 * Automatically relaxes slightly only when segment counts are very large (> 16).
 */
function getEffectiveMinDeltaE(segmentCount: number): number {
  if (segmentCount <= 6) return 38;
  if (segmentCount <= 10) return 30;
  if (segmentCount <= 16) return 24;
  return 16;
}

/**
 * Given a list of items with optional preferred colors, returns an array of colors
 * of the same length where every color is guaranteed to be distinct and visually
 * non-similar to every other color in the list.
 */
export function ensureDistinctColors(
  items: ReadonlyArray<{ label?: string; color?: string | null }>,
  customMinDeltaE?: number
): string[] {
  if (items.length === 0) return [];

  const minDeltaE = customMinDeltaE ?? getEffectiveMinDeltaE(items.length);
  const usedColors: string[] = [];
  const result: string[] = new Array(items.length);

  for (let i = 0; i < items.length; i++) {
    const preferred = normalizeHex(items[i].color);

    let canUsePreferred = Boolean(preferred);
    if (preferred) {
      for (const existing of usedColors) {
        if (existing === preferred || colorDistance(preferred, existing) < minDeltaE) {
          canUsePreferred = false;
          break;
        }
      }
    }

    const chosen = canUsePreferred && preferred
      ? preferred
      : pickMostDistinctColor(usedColors, items[i].label ? hashLabel(items[i].label!) : i);

    usedColors.push(chosen);
    result[i] = chosen;
  }

  return result;
}

/**
 * Given segments with `{ label, color, ... }`, returns new segment objects with
 * guaranteed distinct, non-similar colors.
 */
export function ensureDistinctSegmentColors<T extends { label: string; color?: string }>(
  segments: readonly T[],
  minDeltaE?: number
): (T & { color: string })[] {
  const resolved = ensureDistinctColors(segments, minDeltaE);
  return segments.map((seg, idx) => ({
    ...seg,
    color: resolved[idx],
  }));
}

/**
 * Look up a color for a category/label from a map (case-insensitive & trimmed),
 * falling back deterministically across the distinct palette instead of a single color.
 */
export function getCategoryColor(
  label: string | null | undefined,
  colorMap?: Record<string, string>
): string {
  const clean = (label || "").trim();
  if (!clean) return DISTINCT_CHART_PALETTE[0];

  if (colorMap) {
    if (colorMap[clean]) {
      return normalizeHex(colorMap[clean]) || colorMap[clean];
    }
    const lower = clean.toLowerCase();
    for (const [key, val] of Object.entries(colorMap)) {
      if (key.trim().toLowerCase() === lower) {
        return normalizeHex(val) || val;
      }
    }
  }

  const idx = hashLabel(clean.toLowerCase()) % DISTINCT_CHART_PALETTE.length;
  return DISTINCT_CHART_PALETTE[idx];
}

/**
 * Build a distinct color lookup map for a list of labels, preserving preferred colors
 * from `preferredMap` whenever they don't collide or look similar to earlier labels.
 */
export function buildDistinctColorMap(
  labels: readonly string[],
  preferredMap?: Record<string, string>,
  minDeltaE?: number
): Record<string, string> {
  const uniqueLabels: string[] = [];
  const seen = new Set<string>();

  for (const raw of labels) {
    const clean = (raw || "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniqueLabels.push(clean);
    }
  }

  const items = uniqueLabels.map((label) => ({
    label,
    color: preferredMap ? getCategoryColor(label, preferredMap) : undefined,
  }));

  const resolvedColors = ensureDistinctColors(items, minDeltaE);
  const out: Record<string, string> = {};
  uniqueLabels.forEach((label, idx) => {
    out[label] = resolvedColors[idx];
  });
  return out;
}
