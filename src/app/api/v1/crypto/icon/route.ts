import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest, NextResponse } from "next/server";
import {
  getCryptoFallbackColor,
  getCryptoLogoSources,
  normalizeCryptoSymbol,
} from "@/utils/cryptoLogos";
import { rateLimit } from "@/utils/rateLimit";
import { getClientIp } from "@/lib/backend/requestIp";
import { escapeXml } from "@/utils/xlsxExport";

interface CachedIconEntry {
  body: Uint8Array;
  contentType: string;
  expiresAt: number;
}

const ICON_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ICON_MISS_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ICON_CACHE_ENTRIES = 500;
const iconCache = new Map<string, CachedIconEntry>();

function buildFallbackMonogramSvg(symbol: string): Uint8Array {
  const { bg, text } = getCryptoFallbackColor(symbol);
  const label = escapeXml(symbol.slice(0, 3));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="${escapeXml(symbol)}"><rect width="64" height="64" rx="16" fill="${escapeXml(bg)}"/><text x="32" y="33" text-anchor="middle" dominant-baseline="central" fill="${escapeXml(text)}" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="${label.length >= 3 ? 20 : 24}" font-weight="700">${label}</text></svg>`;
  return new TextEncoder().encode(svg);
}

function setCacheEntry(symbol: string, entry: CachedIconEntry): void {
  if (iconCache.size >= MAX_ICON_CACHE_ENTRIES) {
    const oldestKey = iconCache.keys().next().value;
    if (oldestKey) iconCache.delete(oldestKey);
  }
  iconCache.set(symbol, entry);
}

async function resolveCryptoIcon(cleanSymbol: string): Promise<CachedIconEntry> {
  const now = Date.now();
  const cached = iconCache.get(cleanSymbol);
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  const sources = getCryptoLogoSources(cleanSymbol);
  for (const url of sources) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(url, {
        method: "GET",
        signal: controller.signal,
        redirect: "error",
        headers: { Accept: "image/svg+xml,image/png,image/webp,image/*;q=0.8" },
      });
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (res.ok && (ct.startsWith("image/") || url.endsWith(".svg") || url.endsWith(".png"))) {
        const arr = new Uint8Array(await res.arrayBuffer());
        if (arr.byteLength > 0 && arr.byteLength <= 512 * 1024) {
          const contentType = ct.startsWith("image/")
            ? ct.split(";")[0]
            : url.endsWith(".svg")
            ? "image/svg+xml"
            : "image/png";
          const entry: CachedIconEntry = {
            body: arr,
            contentType,
            expiresAt: now + ICON_CACHE_TTL_MS,
          };
          setCacheEntry(cleanSymbol, entry);
          return entry;
        }
      }
    } catch {
      // Try next CDN source
    } finally {
      clearTimeout(timer);
    }
  }

  const fallbackEntry: CachedIconEntry = {
    body: buildFallbackMonogramSvg(cleanSymbol),
    contentType: "image/svg+xml",
    expiresAt: now + ICON_MISS_TTL_MS,
  };
  setCacheEntry(cleanSymbol, fallbackEntry);
  return fallbackEntry;
}

const SVG_SANDBOX_CSP = "default-src 'none'; sandbox";

function buildIconHeaders(contentType: string): Record<string, string> {
  const isSvg = contentType.includes("svg");
  return {
    "Content-Type": isSvg ? "image/svg+xml; charset=utf-8" : contentType,
    "Cache-Control": "public, max-age=86400, stale-while-revalidate=604800",
    "X-Content-Type-Options": "nosniff",
    ...(isSvg ? { "Content-Security-Policy": SVG_SANDBOX_CSP } : {}),
  };
}

async function handleGET(req: NextRequest) {
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`crypto_icon:${clientIp}`, 120, 60);
  if (!rl.success) {
    return NextResponse.json(
      { success: false, error: "Too many requests. Please slow down." },
      { status: 429 }
    );
  }

  const rawSymbol = req.nextUrl.searchParams.get("symbol") || "";
  const trimmedSymbol = rawSymbol.trim();
  if (!/^[A-Za-z0-9._-]{1,24}$/.test(trimmedSymbol) || trimmedSymbol.includes("..")) {
    return new NextResponse(Buffer.from(buildFallbackMonogramSvg("CRY")), {
      status: 200,
      headers: buildIconHeaders("image/svg+xml"),
    });
  }

  const { cleanSymbol } = normalizeCryptoSymbol(trimmedSymbol);
  const entry = await resolveCryptoIcon(cleanSymbol);

  return new NextResponse(Buffer.from(entry.body), {
    status: 200,
    headers: buildIconHeaders(entry.contentType),
  });
}

export const GET = createApiRoute({
  auth: "none",
  rateLimit: false,
  handler: async ({ req }) => handleGET(req),
});
