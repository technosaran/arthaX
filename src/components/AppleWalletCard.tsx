"use client";

import React, { useState } from "react";
import { formatINRFlex } from "@/utils/money";
import { computeCreditCardMetrics, formatShortCycleDate } from "@/utils/creditCardMetrics";
import { Banknote, Loader2, Trash2, TrendingUp, Plus, Minus, Pencil, CalendarClock, Award } from "lucide-react";
import BankLogo from "@/components/BankLogo";

export interface AccountData {
  id: string;
  name: string;
  type: string;
  balance: number;
  last_four?: string;
  classification?: "asset" | "liability";
  credit_limit?: number | null;
  billing_cycle_day?: number | null;
  payment_due_day?: number | null;
  reward_points?: number | null;
  created_at?: string;
}

export type CardThemeId =
  | "liquid-cash"
  | "sbi-sapphire"
  | "hdfc-cobalt"
  | "icici-ruby"
  | "axis-plum"
  | "kotak-ruby"
  | "indian-bank"
  | "pnb-maroon"
  | "bob-vermilion"
  | "canara-azure"
  | "union-cobalt"
  | "boi-crimson"
  | "idbi-emerald"
  | "indusind-garnet"
  | "yes-royal"
  | "idfc-burgundy"
  | "federal-navy"
  | "aubank-plum"
  | "stanchart-sapphire"
  | "hsbc-obsidian"
  | "dbs-carbon"
  | "citi-cobalt"
  | "onecard-metal"
  | "slice-violet"
  | "demat-cyan"
  | "credit-matte"
  | "amex-gold"
  | "titanium-slate";

export type CardNetworkType = "visa" | "mastercard" | "rupay" | "cash" | "amex" | "demat";

export interface AppleWalletCardTheme {
  id: CardThemeId;
  name: string;
  bgGradient: string;
  ambientGlow: string;
  borderColor: string;
  chipVariant: "gold" | "silver" | "titanium";
  network: CardNetworkType;
  accentColor: string;
  badgeText: string;
  subLabel: string;
}

export function getAppleWalletTheme(name: string, type: string): AppleWalletCardTheme {
  const clean = (name || "").trim().toLowerCase();
  const cleanType = (type || "").trim().toLowerCase();

  // Check if network is explicitly indicated in name or type
  let overrideNetwork: CardNetworkType | null = null;
  if (clean.includes("rupay") || cleanType.includes("rupay")) overrideNetwork = "rupay";
  else if (clean.includes("mastercard") || clean.includes("master") || cleanType.includes("mastercard")) overrideNetwork = "mastercard";
  else if (clean.includes("visa") || cleanType.includes("visa")) overrideNetwork = "visa";
  else if (clean.includes("amex") || clean.includes("american express") || cleanType.includes("amex")) overrideNetwork = "amex";

  // Helper to attach network override
  const withNetwork = (theme: AppleWalletCardTheme): AppleWalletCardTheme => {
    if (overrideNetwork && theme.network !== "cash" && theme.network !== "demat") {
      return { ...theme, network: overrideNetwork };
    }
    return theme;
  };

  // 1. Cash in Hand / Liquid Cash
  if (
    clean.includes("cash") ||
    cleanType.includes("liquid") ||
    clean.includes("in hand")
  ) {
    return {
      id: "liquid-cash",
      name: "Liquid Cash Holding",
      bgGradient: "linear-gradient(145deg, #051910 0%, #0d2e20 48%, #04140d 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(16, 185, 129, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(16, 185, 129, 0.35)",
      chipVariant: "gold",
      network: "cash",
      accentColor: "#10b981",
      badgeText: "LIQUID CASH",
      subLabel: "PHYSICAL CURRENCY",
    };
  }

  // 2. SBI (State Bank of India)
  if (clean.includes("sbi") || clean.includes("state bank")) {
    return withNetwork({
      id: "sbi-sapphire",
      name: "SBI Midnight Sapphire",
      bgGradient: "linear-gradient(145deg, #07172e 0%, #0d2953 48%, #051325 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(59, 130, 246, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(59, 130, 246, 0.32)",
      chipVariant: "silver",
      network: "rupay",
      accentColor: "#3b82f6",
      badgeText: "DEBIT CARD",
      subLabel: "SAVINGS ACCOUNT",
    });
  }

  // 3. HDFC Bank
  if (clean.includes("hdfc")) {
    return withNetwork({
      id: "hdfc-cobalt",
      name: "HDFC Royal Cobalt",
      bgGradient: "linear-gradient(145deg, #081734 0%, #102d60 48%, #061127 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(79, 140, 255, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(99, 102, 241, 0.32)",
      chipVariant: "gold",
      network: "visa",
      accentColor: "#4f46e5",
      badgeText: "DEBIT CARD",
      subLabel: "PREFERRED SAVINGS",
    });
  }

  // 4. ICICI Bank
  if (clean.includes("icici")) {
    return withNetwork({
      id: "icici-ruby",
      name: "ICICI Crimson Ruby",
      bgGradient: "linear-gradient(145deg, #240c16 0%, #3d1424 48%, #1a070f 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(244, 63, 94, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(244, 63, 94, 0.32)",
      chipVariant: "gold",
      network: "visa",
      accentColor: "#f43f5e",
      badgeText: "DEBIT CARD",
      subLabel: "SAVINGS ACCOUNT",
    });
  }

  // 5. Axis Bank
  if (clean.includes("axis")) {
    return withNetwork({
      id: "axis-plum",
      name: "Axis Plum Obsidian",
      bgGradient: "linear-gradient(145deg, #24091b 0%, #3b0e2c 48%, #170411 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(236, 72, 153, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(236, 72, 153, 0.32)",
      chipVariant: "gold",
      network: "mastercard",
      accentColor: "#ec4899",
      badgeText: "DEBIT CARD",
      subLabel: "BURGUNDY SAVINGS",
    });
  }

  // 6. Kotak Mahindra Bank
  if (clean.includes("kotak")) {
    return withNetwork({
      id: "kotak-ruby",
      name: "Kotak Crimson",
      bgGradient: "linear-gradient(145deg, #260c12 0%, #3e141d 48%, #1a060b 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(239, 68, 68, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(239, 68, 68, 0.32)",
      chipVariant: "silver",
      network: "visa",
      accentColor: "#ef4444",
      badgeText: "DEBIT CARD",
      subLabel: "811 SAVINGS",
    });
  }

  // 6b. Indian Bank
  if (!clean.includes("south indian") && (clean.includes("indian bank") || clean.includes("indianbank") || clean.includes("indbank"))) {
    return withNetwork({
      id: "indian-bank",
      name: "Indian Bank Royal Navy",
      bgGradient: "linear-gradient(145deg, #0a1b44 0%, #183883 50%, #071330 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(254, 177, 53, 0.26) 0%, transparent 62%)",
      borderColor: "rgba(254, 177, 53, 0.32)",
      chipVariant: "gold",
      network: "rupay",
      accentColor: "#FEB135",
      badgeText: "DEBIT CARD",
      subLabel: "SAVINGS ACCOUNT",
    });
  }

  // 6c. Punjab National Bank
  if (/\b(pnb|punjab\s*national)\b/i.test(clean)) {
    return withNetwork({
      id: "pnb-maroon",
      name: "PNB Imperial Maroon",
      bgGradient: "linear-gradient(145deg, #3a050b 0%, #6d0b16 50%, #240307 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(255, 194, 14, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(255, 194, 14, 0.34)",
      chipVariant: "gold",
      network: "rupay",
      accentColor: "#FFC20E",
      badgeText: "DEBIT CARD",
      subLabel: "SAVINGS ACCOUNT",
    });
  }

  // 6d. Bank of Baroda
  if (/\b(bob|baroda)\b/i.test(clean)) {
    return withNetwork({
      id: "bob-vermilion",
      name: "Baroda Sun Vermilion",
      bgGradient: "linear-gradient(145deg, #3b1305 0%, #7a280b 50%, #240a02 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(242, 101, 34, 0.32) 0%, transparent 62%)",
      borderColor: "rgba(242, 101, 34, 0.38)",
      chipVariant: "gold",
      network: "visa",
      accentColor: "#F26522",
      badgeText: "DEBIT CARD",
      subLabel: "BARODA ADVANTAGE",
    });
  }

  // 6e. Canara Bank
  if (/\bcanara\b/i.test(clean)) {
    return withNetwork({
      id: "canara-azure",
      name: "Canara Royal Azure",
      bgGradient: "linear-gradient(145deg, #06213e 0%, #0b417a 50%, #041528 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(255, 204, 0, 0.26) 0%, transparent 62%)",
      borderColor: "rgba(56, 189, 248, 0.34)",
      chipVariant: "gold",
      network: "rupay",
      accentColor: "#FFCC00",
      badgeText: "DEBIT CARD",
      subLabel: "SAVINGS ACCOUNT",
    });
  }

  // 6f. Union Bank of India
  if (/\bunion\b/i.test(clean)) {
    return withNetwork({
      id: "union-cobalt",
      name: "Union Cobalt",
      bgGradient: "linear-gradient(145deg, #081c3a 0%, #0e3875 50%, #051126 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(237, 28, 36, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(59, 130, 246, 0.34)",
      chipVariant: "silver",
      network: "rupay",
      accentColor: "#3b82f6",
      badgeText: "DEBIT CARD",
      subLabel: "SAVINGS ACCOUNT",
    });
  }

  // 6g. Bank of India
  if (/\b(boi|bank\s*of\s*india)\b/i.test(clean) && !/\bcentral\b/i.test(clean)) {
    return withNetwork({
      id: "boi-crimson",
      name: "BOI Star Crimson",
      bgGradient: "linear-gradient(145deg, #2d070a 0%, #5e0e14 50%, #1c0406 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(255, 184, 28, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(239, 68, 68, 0.34)",
      chipVariant: "gold",
      network: "rupay",
      accentColor: "#FFB81C",
      badgeText: "DEBIT CARD",
      subLabel: "STAR SAVINGS",
    });
  }

  // 6h. IDBI Bank
  if (/\bidbi\b/i.test(clean)) {
    return withNetwork({
      id: "idbi-emerald",
      name: "IDBI Deep Emerald",
      bgGradient: "linear-gradient(145deg, #042214 0%, #074428 50%, #02150c 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(255, 194, 14, 0.26) 0%, transparent 62%)",
      borderColor: "rgba(16, 185, 129, 0.34)",
      chipVariant: "gold",
      network: "visa",
      accentColor: "#FFC20E",
      badgeText: "DEBIT CARD",
      subLabel: "PREFERRED BANKING",
    });
  }

  // 6i. IndusInd Bank
  if (/\bindusind\b/i.test(clean)) {
    return withNetwork({
      id: "indusind-garnet",
      name: "IndusInd Garnet",
      bgGradient: "linear-gradient(145deg, #280608 0%, #520d11 50%, #1a0305 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(229, 168, 35, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(229, 168, 35, 0.34)",
      chipVariant: "gold",
      network: "mastercard",
      accentColor: "#E5A823",
      badgeText: "DEBIT CARD",
      subLabel: "PIONEER BANKING",
    });
  }

  // 6j. Yes Bank
  if (/\byes\s*bank\b/i.test(clean) || clean === "yes") {
    return withNetwork({
      id: "yes-royal",
      name: "Yes Royal Blue",
      bgGradient: "linear-gradient(145deg, #061436 0%, #0b3082 50%, #040c22 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(237, 28, 36, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(59, 130, 246, 0.35)",
      chipVariant: "silver",
      network: "mastercard",
      accentColor: "#3b82f6",
      badgeText: "DEBIT CARD",
      subLabel: "YES FIRST",
    });
  }

  // 6k. IDFC FIRST Bank
  if (/\bidfc\b/i.test(clean)) {
    return withNetwork({
      id: "idfc-burgundy",
      name: "IDFC FIRST Burgundy",
      bgGradient: "linear-gradient(145deg, #2b0710 0%, #5d1122 50%, #1b040a 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(243, 168, 59, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(244, 63, 94, 0.34)",
      chipVariant: "gold",
      network: "visa",
      accentColor: "#F3A83B",
      badgeText: "DEBIT CARD",
      subLabel: "FIRST WEALTH",
    });
  }

  // 6l. Federal Bank
  if (/\bfederal\b/i.test(clean)) {
    return withNetwork({
      id: "federal-navy",
      name: "Federal Navy",
      bgGradient: "linear-gradient(145deg, #04182e 0%, #003b70 50%, #020e1c 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(255, 184, 28, 0.26) 0%, transparent 62%)",
      borderColor: "rgba(255, 184, 28, 0.32)",
      chipVariant: "gold",
      network: "visa",
      accentColor: "#FFB81C",
      badgeText: "DEBIT CARD",
      subLabel: "FEDDY SAVINGS",
    });
  }

  // 6m. AU Small Finance Bank
  if (/\b(au\s*bank|au\s*small|aubank)\b/i.test(clean)) {
    return withNetwork({
      id: "aubank-plum",
      name: "AU Royale Plum",
      bgGradient: "linear-gradient(145deg, #210e2b 0%, #4a1e5e 50%, #14081b 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(230, 126, 34, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(230, 126, 34, 0.34)",
      chipVariant: "gold",
      network: "visa",
      accentColor: "#E67E22",
      badgeText: "DEBIT CARD",
      subLabel: "ROYALE SAVINGS",
    });
  }

  // 6n. Standard Chartered / HSBC / DBS / Citi
  if (/\b(standard\s*chartered|stanchart)\b/i.test(clean)) {
    return withNetwork({
      id: "stanchart-sapphire",
      name: "Standard Chartered Sapphire",
      bgGradient: "linear-gradient(145deg, #041d36 0%, #004d8c 50%, #021121 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(0, 154, 68, 0.3) 0%, transparent 62%)",
      borderColor: "rgba(16, 185, 129, 0.34)",
      chipVariant: "silver",
      network: "visa",
      accentColor: "#009A44",
      badgeText: "PRIORITY",
      subLabel: "PRIORITY BANKING",
    });
  }
  if (/\bhsbc\b/i.test(clean)) {
    return withNetwork({
      id: "hsbc-obsidian",
      name: "HSBC Premier Obsidian",
      bgGradient: "linear-gradient(145deg, #17171a 0%, #2a1215 50%, #0c0c0e 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(219, 0, 17, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(219, 0, 17, 0.36)",
      chipVariant: "titanium",
      network: "mastercard",
      accentColor: "#DB0011",
      badgeText: "PREMIER",
      subLabel: "GLOBAL BANKING",
    });
  }
  if (/\bdbs\b/i.test(clean)) {
    return withNetwork({
      id: "dbs-carbon",
      name: "DBS Carbon Black",
      bgGradient: "linear-gradient(145deg, #111113 0%, #261012 50%, #09090a 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(255, 51, 51, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(255, 51, 51, 0.34)",
      chipVariant: "titanium",
      network: "visa",
      accentColor: "#FF3333",
      badgeText: "DIGIBANK",
      subLabel: "TREASURES",
    });
  }
  if (/\b(citi|citibank)\b/i.test(clean)) {
    return withNetwork({
      id: "citi-cobalt",
      name: "Citi Cobalt",
      bgGradient: "linear-gradient(145deg, #041933 0%, #003b70 50%, #020e1e 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(237, 28, 36, 0.26) 0%, transparent 62%)",
      borderColor: "rgba(59, 130, 246, 0.34)",
      chipVariant: "silver",
      network: "mastercard",
      accentColor: "#3b82f6",
      badgeText: "CITI CARD",
      subLabel: "GLOBAL ACCOUNT",
    });
  }

  // 6o. OneCard / Slice
  if (/\b(onecard|one\s*card)\b/i.test(clean)) {
    return withNetwork({
      id: "onecard-metal",
      name: "OneCard Metal",
      bgGradient: "linear-gradient(145deg, #141417 0%, #27272d 50%, #0a0a0c 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(56, 189, 248, 0.25) 0%, transparent 62%)",
      borderColor: "rgba(255, 255, 255, 0.28)",
      chipVariant: "titanium",
      network: "visa",
      accentColor: "#38bdf8",
      badgeText: "METAL CREDIT",
      subLabel: "ONECARD",
    });
  }
  if (/\bslice\b/i.test(clean)) {
    return withNetwork({
      id: "slice-violet",
      name: "slice Violet",
      bgGradient: "linear-gradient(145deg, #1f0a45 0%, #43188f 50%, #13052b 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(167, 139, 250, 0.32) 0%, transparent 62%)",
      borderColor: "rgba(167, 139, 250, 0.38)",
      chipVariant: "silver",
      network: "rupay",
      accentColor: "#a78bfa",
      badgeText: "CREDIT / UPI",
      subLabel: "SLICE ACCOUNT",
    });
  }

  // 7. Trading & Demat (Zerodha, Groww, Angel One, Upstox)
  if (
    clean.includes("zerodha") ||
    clean.includes("groww") ||
    clean.includes("kite") ||
    clean.includes("upstox") ||
    clean.includes("angel") ||
    cleanType.includes("trading") ||
    cleanType.includes("demat") ||
    cleanType.includes("investment")
  ) {
    return {
      id: "demat-cyan",
      name: "Brokerage Obsidian",
      bgGradient: "linear-gradient(145deg, #071524 0%, #0c2339 48%, #05101a 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(6, 182, 212, 0.32) 0%, transparent 62%)",
      borderColor: "rgba(6, 182, 212, 0.35)",
      chipVariant: "titanium",
      network: "demat",
      accentColor: "#06b6d4",
      badgeText: "INVESTMENT • DEMAT",
      subLabel: "TRADING & ASSETS",
    };
  }

  // 8. Amex / American Express
  if (clean.includes("amex") || clean.includes("american express")) {
    return {
      id: "amex-gold",
      name: "Amex Centurion Platinum",
      bgGradient: "linear-gradient(145deg, #251f14 0%, #3a3220 48%, #19150d 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(245, 158, 11, 0.28) 0%, transparent 62%)",
      borderColor: "rgba(245, 158, 11, 0.35)",
      chipVariant: "gold",
      network: "amex",
      accentColor: "#f59e0b",
      badgeText: "CHARGE CARD",
      subLabel: "CENTURION ACCESS",
    };
  }

  // 9. Credit Card (Generic)
  if (cleanType.includes("credit")) {
    return withNetwork({
      id: "credit-matte",
      name: "Matte Black Credit",
      bgGradient: "linear-gradient(145deg, #121316 0%, #1e2026 48%, #0a0b0d 100%)",
      ambientGlow: "radial-gradient(circle at 82% 18%, rgba(255, 255, 255, 0.16) 0%, transparent 62%)",
      borderColor: "rgba(255, 255, 255, 0.25)",
      chipVariant: "gold",
      network: "mastercard",
      accentColor: "#f59e0b",
      badgeText: "CREDIT CARD",
      subLabel: "PLATINUM REWARDS",
    });
  }

  // 10. Default Slate Titanium Space Card
  return withNetwork({
    id: "titanium-slate",
    name: "Slate Titanium Card",
    bgGradient: "linear-gradient(145deg, #141518 0%, #20232a 48%, #0e0f11 100%)",
    ambientGlow: "radial-gradient(circle at 82% 18%, rgba(255, 255, 255, 0.14) 0%, transparent 62%)",
    borderColor: "rgba(255, 255, 255, 0.22)",
    chipVariant: "titanium",
    network: "visa",
    accentColor: "#ffffff",
    badgeText: `DEBIT • ${cleanType ? cleanType.toUpperCase() : "ACCOUNT"}`,
    subLabel: type || "SAVINGS ACCOUNT",
  });
}

/**
 * Laser-Etched EMV Microchip Component
 */
function EMVChip({ variant = "gold" }: { variant?: "gold" | "silver" | "titanium" }) {
  const isGold = variant === "gold";
  const isSilver = variant === "silver";

  return (
    <div
      className={`relative w-10 sm:w-11 h-7 sm:h-8 rounded-[6px] overflow-hidden select-none flex items-center justify-center ${
        isGold
          ? "bg-gradient-to-br from-[#f5df9e] via-[#cfa54c] to-[#926c21] border border-[#fceeaf]/70"
          : isSilver
          ? "bg-gradient-to-br from-[#f2f4f8] via-[#cfd5e0] to-[#8d97a6] border border-white/70"
          : "bg-gradient-to-br from-[#3b3e47] via-[#24262b] to-[#121316] border border-white/30"
      }`}
      style={{
        boxShadow:
          "inset 0 1px 2px rgba(255,255,255,0.4), inset 0 -1px 2px rgba(0,0,0,0.4), 0 2px 4px rgba(0,0,0,0.5)",
      }}
    >
      <svg
        viewBox="0 0 44 32"
        className="w-full h-full opacity-80"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        {/* Outer border groove */}
        <rect
          x="1.5"
          y="1.5"
          width="41"
          height="29"
          rx="4"
          stroke={isGold ? "#6b4a13" : isSilver ? "#4a5160" : "#000000"}
          strokeWidth="0.8"
          strokeOpacity="0.7"
        />
        {/* Center contact pad */}
        <rect
          x="14"
          y="8"
          width="16"
          height="16"
          rx="2.5"
          stroke={isGold ? "#6b4a13" : isSilver ? "#4a5160" : "#000000"}
          strokeWidth="0.8"
          strokeOpacity="0.7"
        />
        {/* Horizontal channels */}
        <line
          x1="1.5"
          y1="16"
          x2="14"
          y2="16"
          stroke={isGold ? "#6b4a13" : isSilver ? "#4a5160" : "#000000"}
          strokeWidth="0.8"
          strokeOpacity="0.7"
        />
        <line
          x1="30"
          y1="16"
          x2="42.5"
          y2="16"
          stroke={isGold ? "#6b4a13" : isSilver ? "#4a5160" : "#000000"}
          strokeWidth="0.8"
          strokeOpacity="0.7"
        />
        {/* Vertical channels */}
        <line
          x1="22"
          y1="1.5"
          x2="22"
          y2="8"
          stroke={isGold ? "#6b4a13" : isSilver ? "#4a5160" : "#000000"}
          strokeWidth="0.8"
          strokeOpacity="0.7"
        />
        <line
          x1="22"
          y1="24"
          x2="22"
          y2="30.5"
          stroke={isGold ? "#6b4a13" : isSilver ? "#4a5160" : "#000000"}
          strokeWidth="0.8"
          strokeOpacity="0.7"
        />
        {/* Diagonal notch */}
        <path
          d="M17 11L27 21"
          stroke={isGold ? "#6b4a13" : isSilver ? "#4a5160" : "#000000"}
          strokeWidth="0.6"
          strokeOpacity="0.5"
        />
      </svg>
    </div>
  );
}

/**
 * Minimalist Contactless / NFC Tap-to-Pay Symbol
 */
function ContactlessWave({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={`w-4.5 h-4.5 ${className}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    >
      <path d="M7 16.5a4.5 4.5 0 0 1 0-9" opacity="0.45" />
      <path d="M10.5 19a8 8 0 0 1 0-14" opacity="0.75" />
      <path d="M14 21.5a11.5 11.5 0 0 1 0-19" opacity="0.95" />
    </svg>
  );
}

/**
 * Card Network Logos: RuPay, Visa, Mastercard, Cash
 */
function RuPayLogo() {
  return (
    <div className="flex items-center gap-1 select-none">
      <span className="font-sans font-black tracking-tight text-xs sm:text-[13px] text-white drop-shadow-sm">
        RuPay
      </span>
      <div className="flex -space-x-0.5 items-center">
        <svg viewBox="0 0 16 16" className="w-3.5 h-3.5 drop-shadow-sm" fill="none">
          <path d="M4 2L9 8L4 14H7L12 8L7 2H4Z" fill="#00A551" />
          <path d="M8 2L13 8L8 14H11L16 8L11 2H8Z" fill="#F37021" />
        </svg>
      </div>
    </div>
  );
}

function VisaLogo() {
  return (
    <span className="font-sans font-black italic tracking-tighter text-sm sm:text-base text-white select-none drop-shadow-sm">
      VISA
    </span>
  );
}

function MastercardLogo() {
  return (
    <div className="flex items-center -space-x-2 select-none drop-shadow-sm">
      <div className="w-4 h-4 rounded-full bg-[#EB001B] shadow-sm" />
      <div className="w-4 h-4 rounded-full bg-[#F79E1B]/95 shadow-sm mix-blend-screen" />
    </div>
  );
}

function AmexLogo() {
  return (
    <div className="px-1.5 py-0.5 rounded bg-[#002663] border border-white/20 select-none shadow-sm">
      <span className="font-sans font-black tracking-wider text-[9px] text-white">
        AMEX
      </span>
    </div>
  );
}

function CashBadge() {
  return (
    <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/20 backdrop-blur-md select-none">
      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
      <span className="text-[9px] font-mono font-bold tracking-wider text-emerald-300 uppercase">
        LIQUID CASH
      </span>
    </div>
  );
}

function DematBadge() {
  return (
    <div className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-cyan-500/10 border border-cyan-500/25 backdrop-blur-md select-none">
      <span className="w-1.5 h-1.5 rounded-full bg-cyan-400" />
      <span className="text-[9px] font-mono font-bold tracking-widest text-cyan-300 uppercase">
        CDSL • NSE • BSE
      </span>
    </div>
  );
}

export interface AppleWalletCardProps {
  account: AccountData;
  isCash?: boolean;
  isDemat?: boolean;
  isZerodha?: boolean;
  onEditCash?: (acc: AccountData) => void;
  onEditCard?: (acc: AccountData) => void;
  onAdjust?: (acc: AccountData, mode: "deposit" | "withdraw" | "adjust") => void;
  onDelete?: (id: string) => void;
  isDeleting?: boolean;
  formatCurrency?: (val: number) => string;
  className?: string;
  isStacked?: boolean;
  stackIndex?: number;
  isActiveInStack?: boolean;
  onSelectInStack?: () => void;
  isSelected?: boolean;
  onSelect?: (acc: AccountData) => void;
}

export default function AppleWalletCard({
  account,
  isCash = false,
  isDemat = false,
  isZerodha = false,
  onEditCash,
  onEditCard,
  onAdjust,
  onDelete,
  isDeleting = false,
  formatCurrency,
  className = "",
  isStacked = false,
  stackIndex = 0,
  isActiveInStack = false,
  onSelectInStack,
  isSelected = false,
  onSelect,
}: AppleWalletCardProps) {
  const [isHovered, setIsHovered] = useState(false);
  const theme = getAppleWalletTheme(account.name, account.type);

  const computedIsDemat =
    isDemat ||
    theme.network === "demat" ||
    theme.id === "demat-cyan" ||
    account.name.toLowerCase().includes("zerodha") ||
    account.type.toLowerCase().includes("investment") ||
    account.type.toLowerCase().includes("trading") ||
    account.type.toLowerCase().includes("demat");

  const computedIsZerodha =
    isZerodha ||
    account.name.toLowerCase().includes("zerodha") ||
    account.name.toLowerCase().includes("kite");

  const ccMetrics = computeCreditCardMetrics(account);
  const showCcTelemetry =
    ccMetrics.isCreditCard &&
    (ccMetrics.creditLimit !== null || ccMetrics.nextDueDate !== null || ccMetrics.nextStatementDate !== null || ccMetrics.rewardPoints !== null);

  const formatINR = (val: number) => (formatCurrency ? formatCurrency(val) : formatINRFlex(val));

  // Capitalize bank name nicely for Apple Wallet feel with proper acronym preservation
  const acronyms = new Set([
    "sbi",
    "hdfc",
    "icici",
    "axis",
    "kotak",
    "pnb",
    "bob",
    "boi",
    "rbl",
    "idbi",
    "idfc",
    "hsbc",
    "dbs",
    "amex",
    "sc",
    "au",
    "upi",
    "ppf",
    "epf",
    "nps",
    "fd",
    "rd",
    "nre",
    "nro",
  ]);

  const displayName = account.name
    .split(" ")
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      if (acronyms.has(lower)) {
        return lower === "kotak" ? "Kotak" : lower === "axis" ? "Axis" : lower.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!isStacked && !onSelect) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (isStacked) {
        onSelectInStack?.();
      } else {
        onSelect?.(account);
      }
    }
  };

  return (
    <div
      onClick={isStacked ? onSelectInStack : onSelect ? () => onSelect(account) : undefined}
      onKeyDown={isStacked || onSelect ? handleKeyDown : undefined}
      role={isStacked || onSelect ? "button" : undefined}
      tabIndex={isStacked || onSelect ? 0 : undefined}
      aria-pressed={isStacked || onSelect ? isSelected : undefined}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className={`group relative aspect-[1.586/1] w-full rounded-[22px] sm:rounded-[24px] p-5 sm:p-6 flex flex-col justify-between overflow-hidden transition-all duration-300 ease-out select-none ${
        isStacked || onSelect
          ? "cursor-pointer"
          : "hover:-translate-y-1.5 hover:shadow-2xl"
      } ${
        isSelected
          ? "ring-2 ring-emerald-500 ring-offset-2 ring-offset-[var(--app-bg)] -translate-y-0.5"
          : ""
      } ${className}`}
      style={{
        background: theme.bgGradient,
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: theme.borderColor,
        boxShadow: isHovered
          ? `
            inset 0 1px 1px 0 rgba(255, 255, 255, 0.45),
            inset 0 -1px 1px 0 rgba(0, 0, 0, 0.5),
            inset 0 0 0 1px rgba(255, 255, 255, 0.12),
            0 24px 44px -12px rgba(0, 0, 0, 0.85),
            0 8px 18px -4px rgba(0, 0, 0, 0.5)
          `
          : `
            inset 0 1px 1px 0 rgba(255, 255, 255, 0.35),
            inset 0 -1px 1px 0 rgba(0, 0, 0, 0.5),
            inset 0 0 0 1px rgba(255, 255, 255, 0.08),
            0 16px 36px -12px rgba(0, 0, 0, 0.75),
            0 4px 14px -3px rgba(0, 0, 0, 0.4)
          `,
        ...(isStacked && {
          transform: isActiveInStack
            ? "translateY(0px) scale(1)"
            : `translateY(${stackIndex * -64}px) scale(${1 - stackIndex * 0.025})`,
          zIndex: isActiveInStack ? 30 : 20 - stackIndex,
        }),
      }}
    >
      {/* 1. Ambient Dynamic Radial Glow */}
      <div
        className="absolute inset-0 pointer-events-none transition-opacity duration-500"
        style={{
          background: theme.ambientGlow,
          opacity: isHovered ? 1 : 0.85,
        }}
      />

      {/* 2. Apple Satin Metallic Specular Sheen (Glides on hover) */}
      <div className="absolute inset-0 bg-gradient-to-tr from-white/[0.03] via-white/[0.06] to-transparent pointer-events-none" />
      <div
        className="absolute -inset-full bg-gradient-to-tr from-transparent via-white/[0.08] to-transparent transform -rotate-45 pointer-events-none transition-transform duration-1000 ease-out"
        style={{
          transform: isHovered
            ? "rotate(-45deg) translate(80%, 80%)"
            : "rotate(-45deg) translate(-80%, -80%)",
        }}
      />

      {/* 3. Micro Texture Mesh */}
      <div
        className="absolute inset-0 opacity-[0.03] pointer-events-none"
        style={{
          backgroundImage: "radial-gradient(#ffffff 1px, transparent 1px)",
          backgroundSize: "14px 14px",
        }}
      />

      {/* 3b. Subtle Embossed Bank Watermark */}
      <div
        aria-hidden="true"
        className="absolute -right-3 -bottom-3 opacity-[0.07] pointer-events-none select-none rotate-[-12deg]"
      >
        <BankLogo name={isCash ? "cash" : account.name} size={116} className="rounded-2xl" />
      </div>

      {/* 4. Top Header Row: Logo, Branding & Frosted Action Pills */}
      <div className="relative z-10 flex items-start justify-between gap-2 min-w-0">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          {isCash ? (
            <div className="w-10 h-10 rounded-xl overflow-hidden shadow-md ring-1 ring-emerald-500/35 flex-shrink-0 flex items-center justify-center bg-[#064E3B]">
              <BankLogo name="cash" size={40} className="!rounded-none" />
            </div>
          ) : (
            <div className="w-10 h-10 rounded-xl shadow-md flex items-center justify-center flex-shrink-0 overflow-hidden ring-1 ring-white/25 bg-white/10">
              <BankLogo name={account.name} size={40} className="!rounded-none" />
            </div>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[9px] sm:text-[10px] font-mono tracking-[0.16em] uppercase font-semibold text-white/55 truncate">
                {isCash
                  ? "CASH IN HAND"
                  : computedIsDemat
                  ? "INVESTMENT • DEMAT & TRADING"
                  : ccMetrics.isCreditCard
                  ? "CREDIT • CREDIT CARD"
                  : account.classification === "liability"
                  ? `LIABILITY • ${account.type}`
                  : `DEBIT • ${account.type}`}
              </span>
            </div>
            <div
              className="text-base sm:text-lg font-bold tracking-tight text-white capitalize mt-0.5 truncate drop-shadow-[0_1px_2px_rgba(0,0,0,0.6)]"
              title={displayName}
            >
              {displayName}
            </div>
          </div>
        </div>

        {/* Top Right Controls: Quick Adjust + / -, Contactless Wave, Edit, Delete */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {(isCash || (Boolean(onAdjust) && !computedIsDemat)) && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (onAdjust) onAdjust(account, "withdraw");
                  else onEditCash?.(account);
                }}
                title="Decrease / Deduct / Withdraw (-)"
                aria-label={`Decrease amount on ${displayName}`}
                className="w-7 h-7 rounded-full bg-white/10 hover:bg-rose-500/25 active:scale-90 text-white/90 hover:text-rose-300 backdrop-blur-md border border-white/15 hover:border-rose-500/30 flex items-center justify-center transition-all shadow-sm cursor-pointer"
              >
                <Minus size={13} strokeWidth={2.5} />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (onAdjust) onAdjust(account, "deposit");
                  else onEditCash?.(account);
                }}
                title="Increase / Deposit (+)"
                aria-label={`Increase amount on ${displayName}`}
                className="w-7 h-7 rounded-full bg-white/10 hover:bg-emerald-500/25 active:scale-90 text-white/90 hover:text-emerald-300 backdrop-blur-md border border-white/15 hover:border-emerald-500/30 flex items-center justify-center transition-all shadow-sm cursor-pointer"
              >
                <Plus size={13} strokeWidth={2.5} />
              </button>
            </div>
          )}

          {!isCash && !computedIsDemat && <ContactlessWave className="text-white/60 drop-shadow-sm" />}

          {onEditCard && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onEditCard(account);
              }}
              title={`Edit ${account.name} details`}
              aria-label={`Edit ${account.name}`}
              className="w-7 h-7 rounded-full bg-white/10 hover:bg-amber-500/25 active:scale-90 text-white/60 hover:text-amber-200 border border-white/10 hover:border-amber-400/30 backdrop-blur-md flex items-center justify-center transition-all opacity-75 group-hover:opacity-100 shadow-sm cursor-pointer"
            >
              <Pencil size={12} />
            </button>
          )}

          {!isCash && !computedIsZerodha && onDelete && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDelete(account.id);
              }}
              disabled={isDeleting}
              title={`Remove ${account.name}`}
              aria-label={`Remove ${account.name}`}
              className="w-7 h-7 rounded-full bg-white/10 hover:bg-red-500/25 active:scale-90 text-white/50 hover:text-red-300 border border-white/10 hover:border-red-500/30 backdrop-blur-md flex items-center justify-center transition-all opacity-70 group-hover:opacity-100 shadow-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isDeleting ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
            </button>
          )}
        </div>
      </div>

      {/* 5. Middle Section: Authentic EMV Chip & Masked Card Digits */}
      <div className="relative z-10 my-auto pt-3">
        <div className="flex items-center justify-between">
          {isCash ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
              <Banknote size={15} />
              <span className="text-[9px] font-mono tracking-widest font-bold uppercase">PHYSICAL CURRENCY</span>
            </div>
          ) : computedIsDemat ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 shadow-sm">
              <TrendingUp size={14} className="text-cyan-400" />
              <span className="text-[9px] font-mono tracking-widest font-bold uppercase">BROKERAGE DEMAT</span>
            </div>
          ) : (
            <EMVChip variant={theme.chipVariant} />
          )}

          <span className="text-[9px] font-mono tracking-[0.24em] uppercase text-white/40 font-medium">
            {isCash
              ? "LIQUID TENDER"
              : computedIsDemat
              ? "CENTRAL DEPOSITORY • CDSL"
              : "SECURE CONTACTLESS"}
          </span>
        </div>

        {/* Card Number Mask / Demat ID */}
        <div className="font-mono text-xs sm:text-sm tracking-[0.22em] font-medium text-white/85 select-all drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)] mt-2">
          {isCash ? (
            <span>••••  ••••  LIQUID  CASH</span>
          ) : computedIsDemat ? (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[10px] tracking-wider font-semibold text-cyan-300/80 bg-cyan-500/10 px-1.5 py-0.5 rounded border border-cyan-500/20 font-mono">
                CLIENT ID
              </span>
              <span className="font-mono font-bold tracking-widest text-white">
                {account.last_four || "UNLINKED"}
              </span>
              <span className="text-[10px] font-mono tracking-wider text-white/40">
                • CDSL DEMAT
              </span>
            </div>
          ) : (
            <span>••••  ••••  ••••  {account.last_four || "••••"}</span>
          )}
        </div>

        {/* Credit Card Utilization, Due Date & Reward Points Strip */}
        {showCcTelemetry && (
          <div className="mt-2 space-y-1.5 tracking-normal">
            {ccMetrics.creditLimit !== null && ccMetrics.utilizationPercent !== null && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px] font-mono text-white/75">
                  <span>
                    Utilization{" "}
                    <strong
                      className={
                        ccMetrics.utilizationLevel === "high"
                          ? "text-rose-300"
                          : ccMetrics.utilizationLevel === "moderate"
                          ? "text-amber-300"
                          : "text-emerald-300"
                      }
                    >
                      {ccMetrics.utilizationPercent.toFixed(1)}%
                    </strong>
                  </span>
                  <span className="text-white/55">
                    Limit {formatINR(ccMetrics.creditLimit)}
                  </span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-white/15 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      ccMetrics.utilizationLevel === "high"
                        ? "bg-rose-400"
                        : ccMetrics.utilizationLevel === "moderate"
                        ? "bg-amber-400"
                        : "bg-emerald-400"
                    }`}
                    style={{ width: `${Math.min(100, Math.max(0, ccMetrics.utilizationPercent))}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex items-center gap-1.5 flex-wrap text-[9px] font-mono">
              {ccMetrics.nextDueDate && (
                <span
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border ${
                    ccMetrics.dueStatus === "due-today"
                      ? "bg-rose-500/25 border-rose-400/40 text-rose-200"
                      : ccMetrics.dueStatus === "due-soon"
                      ? "bg-amber-500/20 border-amber-400/40 text-amber-200"
                      : "bg-white/10 border-white/15 text-white/80"
                  }`}
                >
                  <CalendarClock size={9} />
                  {ccMetrics.daysUntilDue === 0
                    ? "Due Today"
                    : `Due ${formatShortCycleDate(ccMetrics.nextDueDate)} (${ccMetrics.daysUntilDue}d)`}
                </span>
              )}
              {ccMetrics.nextStatementDate && !ccMetrics.nextDueDate && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border bg-white/10 border-white/15 text-white/75">
                  Stmt {formatShortCycleDate(ccMetrics.nextStatementDate)}
                </span>
              )}
              {ccMetrics.rewardPoints !== null && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border bg-white/10 border-white/15 text-amber-200">
                  <Award size={9} />
                  {ccMetrics.rewardPoints.toLocaleString("en-IN")} pts
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 6. Bottom Row: Card Balance & Card Network Insignia */}
      <div className="relative z-10 flex items-end justify-between pt-2 border-t border-white/10">
        <div>
          <span className="text-[9px] uppercase font-mono tracking-[0.18em] text-white/50 block font-semibold">
            {computedIsDemat
              ? "TRADING MARGIN BALANCE"
              : ccMetrics.isCreditCard
              ? "OUTSTANDING DUES"
              : "AVAILABLE BALANCE"}
          </span>
          <span className="text-lg sm:text-2xl font-bold font-mono tracking-tight text-white drop-shadow-[0_2px_4px_rgba(0,0,0,0.6)]">
            {formatINR(account.balance)}
          </span>
        </div>

        <div className="flex flex-col items-end gap-1.5">
          {/* Authentic Network Badge */}
          {theme.network === "cash" ? (
            <CashBadge />
          ) : theme.network === "demat" ? (
            <DematBadge />
          ) : theme.network === "rupay" ? (
            <RuPayLogo />
          ) : theme.network === "mastercard" ? (
            <MastercardLogo />
          ) : theme.network === "amex" ? (
            <AmexLogo />
          ) : (
            <VisaLogo />
          )}
        </div>
      </div>
    </div>
  );
}
