import { ImageResponse } from "next/og";
import { getBaseUrl } from "@/config/seo";

export const alt = "arthaX | Personal Finance & Wealth Tracker";
export const size = {
  width: 1200,
  height: 630,
};
export const contentType = "image/png";

export default async function Image() {
  return new ImageResponse(
    (
      <div
        style={{
          height: "100%",
          width: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          backgroundColor: "#07080c",
          padding: "60px 80px",
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          position: "relative",
        }}
      >
        {/* Subtle Ambient Glow Effect */}
        <div
          style={{
            position: "absolute",
            top: "-100px",
            right: "-100px",
            width: "500px",
            height: "500px",
            borderRadius: "50%",
            backgroundColor: "rgba(16, 185, 129, 0.12)",
            filter: "blur(90px)",
          }}
        />
        <div
          style={{
            position: "absolute",
            bottom: "-100px",
            left: "-100px",
            width: "400px",
            height: "400px",
            borderRadius: "50%",
            backgroundColor: "rgba(56, 189, 248, 0.08)",
            filter: "blur(90px)",
          }}
        />

        {/* Top Header: Logo + Badge */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            width: "100%",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "16px" }}>
            <svg width="54" height="54" viewBox="0 0 100 100" fill="none">
              <defs>
                <linearGradient id="ogBg" x1="0" y1="0" x2="100" y2="100" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#0F141D" />
                  <stop offset="50%" stopColor="#080C12" />
                  <stop offset="100%" stopColor="#020407" />
                </linearGradient>
                <linearGradient id="ogEmerald" x1="18" y1="18" x2="82" y2="82" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#00F5A0" />
                  <stop offset="30%" stopColor="#10B981" />
                  <stop offset="100%" stopColor="#047857" />
                </linearGradient>
                <linearGradient id="ogCyan" x1="18" y1="28" x2="82" y2="76" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#38BDF8" />
                  <stop offset="100%" stopColor="#0369A1" />
                </linearGradient>
                <linearGradient id="ogFore" x1="82" y1="24" x2="22" y2="78" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#FFFFFF" />
                  <stop offset="35%" stopColor="#6EE7B7" />
                  <stop offset="100%" stopColor="#047857" />
                </linearGradient>
              </defs>
              <rect x="2" y="2" width="96" height="96" rx="24" fill="url(#ogBg)" stroke="#10B981" strokeOpacity="0.45" strokeWidth="2" />
              <path d="M22 30 L78 74" stroke="url(#ogCyan)" strokeWidth="10" strokeLinecap="round" />
              <path d="M22 74 L47.5 18.5 C48.8 16 51.2 16 52.5 18.5 L78 74" stroke="url(#ogEmerald)" strokeWidth="10.5" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M78 30 L50 52 L22 74" stroke="url(#ogFore)" strokeWidth="10" strokeLinecap="round" />
              <rect x="32.75" y="49.75" width="34.5" height="4.5" rx="2.25" fill="#FFFFFF" opacity="0.95" />
              <circle cx="50" cy="52" r="3" fill="#00F5A0" />
              <circle cx="50" cy="52" r="1.5" fill="#FFFFFF" />
              <circle cx="50" cy="18" r="3.2" fill="#00F5A0" />
              <circle cx="50" cy="18" r="1.5" fill="#FFFFFF" />
            </svg>
            <div style={{ display: "flex", flexDirection: "column" }}>
              <span
                style={{
                  fontSize: "30px",
                  fontWeight: 900,
                  letterSpacing: "-0.04em",
                  color: "#f8fafc",
                }}
              >
                artha<span style={{ color: "#10b981" }}>X</span>
              </span>
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  letterSpacing: "0.15em",
                  color: "rgba(248, 250, 252, 0.5)",
                  textTransform: "uppercase",
                }}
              >
                Personal Finance &amp; Wealth Tracker
              </span>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              padding: "8px 16px",
              borderRadius: "8px",
              backgroundColor: "rgba(16, 185, 129, 0.1)",
              border: "1px solid rgba(16, 185, 129, 0.3)",
              color: "#34d399",
              fontSize: "13px",
              fontWeight: 600,
            }}
          >
            <div
              style={{
                width: "8px",
                height: "8px",
                borderRadius: "50%",
                backgroundColor: "#10b981",
              }}
            />
            <span>Personal Finance</span>
          </div>
        </div>

        {/* Center Content: Headline & Pillars */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "20px",
            maxWidth: "960px",
          }}
        >
          <h1
            style={{
              fontSize: "52px",
              fontWeight: 800,
              lineHeight: 1.15,
              letterSpacing: "-0.03em",
              color: "#ffffff",
              margin: 0,
            }}
          >
            Multi-Asset Wealth & Expense Tracker
          </h1>
          <p
            style={{
              fontSize: "22px",
              lineHeight: 1.45,
              color: "rgba(248, 250, 252, 0.7)",
              margin: 0,
            }}
          >
            Track Equities, AMFI Mutual Funds, SGB Bonds, Physical Bullion, F&O, and bank accounts in one unified ledger.
          </p>
        </div>

        {/* Bottom Feature Badges & Domain Footer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            width: "100%",
            paddingTop: "24px",
            borderTop: "1px solid rgba(255, 255, 255, 0.08)",
          }}
        >
          <div style={{ display: "flex", gap: "12px" }}>
            {["Zerodha Auto-Sync", "AMFI Live NAV", "Gold & Silver Bullion", "AES-256 & RLS"].map(
              (pill) => (
                <div
                  key={pill}
                  style={{
                    padding: "6px 14px",
                    borderRadius: "8px",
                    backgroundColor: "rgba(255, 255, 255, 0.05)",
                    border: "1px solid rgba(255, 255, 255, 0.1)",
                    color: "rgba(248, 250, 252, 0.85)",
                    fontSize: "13px",
                    fontWeight: 500,
                  }}
                >
                  {pill}
                </div>
              )
            )}
          </div>

          <span
            style={{
              fontSize: "16px",
              fontFamily: "monospace",
              color: "rgba(248, 250, 252, 0.6)",
              fontWeight: 600,
            }}
          >
            {new URL(getBaseUrl()).host}
          </span>
        </div>
      </div>
    ),
    {
      ...size,
    }
  );
}
