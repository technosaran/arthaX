import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  devIndicators: false,
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  typescript: {
    tsconfigPath: "tsconfig.build.json",
  },
  compiler: {
    removeConsole: process.env.NODE_ENV === "production" ? { exclude: ["error", "warn"] } : false,
  },
  rewrites: async () => {
    const isDev = process.env.NODE_ENV === "development";
    if (!isDev) {
      return [];
    }

    // Local development rewrites to Python FastAPI service and interactive API docs
    return [
      {
        source: "/api/py/:path*",
        destination: "http://127.0.0.1:8000/api/py/:path*",
      },
      {
        source: "/docs",
        destination: "http://127.0.0.1:8000/api/py/docs",
      },
      {
        source: "/openapi.json",
        destination: "http://127.0.0.1:8000/api/py/openapi.json",
      },
    ];
  },
  experimental: {
    optimizePackageImports: ["lucide-react", "@tanstack/react-query"],
  },
  headers: async () => {
    const isProd = process.env.NODE_ENV === "production";
    const baseSecurityHeaders = [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-XSS-Protection", value: "1; mode=block" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      {
        key: "Permissions-Policy",
        value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), screen-wake-lock=()",
      },
      { key: "X-DNS-Prefetch-Control", value: "on" },
      { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
      { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
      ...(isProd
        ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" }]
        : []),
    ];

    const publicCrossOriginHeaders = [
      ...baseSecurityHeaders.filter((h) => h.key !== "Cross-Origin-Resource-Policy"),
      { key: "Cross-Origin-Resource-Policy", value: "cross-origin" },
    ];

    return [
      {
        source: "/(.*)",
        headers: baseSecurityHeaders,
      },
      {
        source: "/api/:path*",
        headers: [
          ...baseSecurityHeaders,
          ...(isProd
            ? [
                {
                  key: "Content-Security-Policy",
                  value: "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
                },
              ]
            : []),
        ],
      },
      {
        source: "/:path*\\.(html|svg|webmanifest)",
        headers: [
          ...baseSecurityHeaders,
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
          },
        ],
      },
      {
        source: "/:path*\\.(txt|png|jpg|jpeg|gif|webp|ico)",
        headers: publicCrossOriginHeaders,
      },
      {
        source: "/manifest.webmanifest",
        headers: [
          ...publicCrossOriginHeaders,
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
          },
        ],
      },
      {
        source: "/sw.js",
        headers: [
          ...baseSecurityHeaders,
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'self'; script-src 'self'; connect-src 'self' https://*.supabase.co; frame-ancestors 'none'; base-uri 'self'",
          },
        ],
      },
      {
        source: "/:path*\\.svg",
        headers: [
          ...publicCrossOriginHeaders,
          {
            key: "Content-Security-Policy",
            value: "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox",
          },
        ],
      },
    ];
  },
  images: {
    formats: ["image/avif", "image/webp"],
    remotePatterns: [
      { protocol: "https", hostname: "*.googleusercontent.com" },
      { protocol: "https", hostname: "lh3.googleusercontent.com" },
      { protocol: "https", hostname: "unavatar.io" },
      { protocol: "https", hostname: "img.logo.dev" },
      { protocol: "https", hostname: "*.gravatar.com" },
    ],
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG || "arthax",
  project: process.env.SENTRY_PROJECT || "arthax",
  sourcemaps: {
    deleteSourcemapsAfterUpload: true,
  },
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
    excludeReplayShadowDom: true,
    excludeReplayIframe: true,
  },

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,
});
