import type { Metadata } from "next";
import { ShieldCheck, Lock, EyeOff, UserCheck, Mail } from "lucide-react";
import { PublicFooter, PublicHeader } from "@/components/PublicChrome";
import { Card } from "@/components/ui/Card";
import { siteConfig } from "@/config/seo";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "Privacy policy, encryption, and personal data protection principles for arthaX.",
  alternates: {
    canonical: "/privacy",
  },
  openGraph: {
    title: "Privacy Policy | arthaX",
    description: "Privacy policy, encryption, and personal data protection principles for arthaX.",
    url: "/privacy",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Privacy Policy | arthaX",
    description: "Privacy policy, encryption, and personal data protection principles for arthaX.",
  },
};

export default function PrivacyPolicyPage() {
  return (
    <div
      className="min-h-dvh w-full flex flex-col justify-between select-text"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PublicHeader currentPath="/privacy" />

      <main className="flex-1 w-full px-4 sm:px-8 py-8 lg:py-12">
        <div className="max-w-4xl mx-auto w-full space-y-8">
          {/* Title */}
          <div className="space-y-2">
            <h1 className="text-3xl font-extrabold tracking-tight">Privacy Policy</h1>
            <p className="text-xs font-mono text-[var(--app-fg-muted)]">Last updated: December 15, 2026</p>
          </div>

          {/* Core Principles */}
          <section aria-label="Core Privacy Principles">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <Card className="p-4 space-y-2">
                <div aria-hidden="true" className="p-2 w-fit rounded-xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
                  <ShieldCheck size={20} />
                </div>
                <h2 className="text-sm font-bold">Account-Isolated Access</h2>
                <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                  Database records are isolated per user by PostgreSQL Row-Level Security (RLS). Sensitive tokens, broker secrets, and banking identity keys are encrypted at rest with server-managed AES-256-GCM.
                </p>
              </Card>

              <Card className="p-4 space-y-2">
                <div aria-hidden="true" className="p-2 w-fit rounded-xl bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20">
                  <EyeOff size={20} />
                </div>
                <h2 className="text-sm font-bold">No Data Selling or Ads</h2>
                <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                  We never sell, rent, monetize, or trade your personal or financial data to advertising brokers, marketers, or external entities.
                </p>
              </Card>

              <Card className="p-4 space-y-2">
                <div aria-hidden="true" className="p-2 w-fit rounded-xl bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
                  <Lock size={20} />
                </div>
                <h2 className="text-sm font-bold">Encrypted in Transit &amp; Rest</h2>
                <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                  Traffic is encrypted via HTTPS/TLS, database storage is encrypted at rest, and sensitive vault credentials use application-level AES-256-GCM.
                </p>
              </Card>
            </div>
          </section>

          {/* Detailed Sections */}
          <Card className="p-6 sm:p-8 space-y-6 text-sm leading-relaxed">
            <section className="space-y-2">
              <h2 className="text-base font-bold flex items-center gap-2">
                <UserCheck aria-hidden="true" size={18} className="text-emerald-700 dark:text-emerald-400" />
                1. Information We Collect
              </h2>
              <p className="text-[var(--app-fg-muted)]">
                <strong className="text-[var(--app-fg)]">arthaX</strong> collects only the minimal data required to deliver personal finance tracking:
              </p>
              <ul className="list-disc pl-5 space-y-1 text-[var(--app-fg-muted)] text-xs sm:text-sm">
                <li><strong className="text-[var(--app-fg)]">Account Credentials:</strong> Email address, full name, and encrypted authentication tokens.</li>
                <li><strong className="text-[var(--app-fg)]">Financial Ledger Entries:</strong> Account titles, categories, transaction records, amounts, budgets, and timestamps entered or imported by you.</li>
                <li><strong className="text-[var(--app-fg)]">Google User Data:</strong> When signing in with Google OAuth, we request only <code className="px-1 py-0.5 rounded bg-[var(--app-card-subtle)] font-mono text-[11px]">email</code>, <code className="px-1 py-0.5 rounded bg-[var(--app-card-subtle)] font-mono text-[11px]">profile</code>, and <code className="px-1 py-0.5 rounded bg-[var(--app-card-subtle)] font-mono text-[11px]">openid</code> to create and identify your session. If you explicitly opt in from Settings to optional Gmail Statement Discovery (<code className="px-1 py-0.5 rounded bg-[var(--app-card-subtle)] font-mono text-[11px]">gmail.readonly</code>), read-only access is used strictly to read transaction alert emails and parse investment statements you synchronize. We never access Google Drive, Contacts, or personal non-financial emails.</li>
              </ul>
            </section>

            <section className="space-y-3">
              <h2 className="text-base font-bold">2. How We Use Google User Data &amp; Limited Use Disclosure</h2>
              <p className="text-[var(--app-fg-muted)]">
                Google OAuth authentication and API data is exclusively used to:
              </p>
              <ul className="list-disc pl-5 space-y-1 text-[var(--app-fg-muted)] text-xs sm:text-sm">
                <li>Authenticate your identity securely without requiring a separate password.</li>
                <li>Personalize your profile display name and avatar in arthaX.</li>
                <li>Protect against unauthorized access through Google&apos;s multi-factor authentication infrastructure.</li>
                <li>
                  <strong className="text-[var(--app-fg)]">Optional E-Statement Parsing (gmail.readonly):</strong> If you explicitly opt-in to connect Gmail synchronization in Settings, read-only access is used to identify and extract financial transaction receipts (such as mutual fund CAS statements, broker contract notes, and transaction alert emails) directly into your private ledger. arthaX does not read personal messages, compose, delete, or modify any emails.
                </li>
              </ul>

              <div className="p-4 rounded-xl border border-sky-500/20 bg-sky-500/5 space-y-2 mt-3">
                <p className="text-xs sm:text-sm font-semibold text-sky-700 dark:text-sky-400">
                  Google API Services User Data Policy Compliance
                </p>
                <p className="text-[var(--app-fg)] text-xs sm:text-sm leading-relaxed">
                  arthaX&apos;s use and transfer to any other app of information received from Google APIs will adhere to the{" "}
                  <a
                    href="https://developers.google.com/terms/api-services-user-data-policy"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-emerald-700 dark:text-emerald-400 underline font-medium hover:text-emerald-600 dark:hover:text-emerald-300 inline-flex items-center min-h-10"
                  >
                    Google API Services User Data Policy
                  </a>
                  , including the Limited Use requirements.
                </p>
                <ul className="list-disc pl-5 space-y-1 text-xs text-[var(--app-fg-muted)]">
                  <li>Google user data is never transferred to advertising brokers or data resellers.</li>
                  <li>Google user data is never used to serve targeted advertisements.</li>
                  <li>Google user data is never used to train generalized artificial intelligence or machine learning models.</li>
                  <li>Human access to user data is strictly prohibited unless explicitly authorized by the user for technical resolution.</li>
                </ul>
              </div>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-bold">3. Infrastructure Subprocessors, Encryption &amp; Security</h2>
              <p className="text-[var(--app-fg-muted)]">
                Your workspace runs on cloud subprocessors that process data solely to operate arthaX features you use:
              </p>
              <ul className="list-disc pl-5 space-y-1 text-xs sm:text-sm text-[var(--app-fg-muted)]">
                <li><strong className="text-[var(--app-fg)]">Supabase &amp; Vercel:</strong> Primary PostgreSQL storage governed by <code className="px-1.5 py-0.5 rounded bg-[var(--app-card-subtle)] font-mono text-xs">auth.uid()</code> Row-Level Security (RLS) and web application hosting.</li>
                <li><strong className="text-[var(--app-fg)]">Vercel Python (Calculation &amp; Parser Engine):</strong> Server-side PDF/statement parsing and portfolio analytics over authenticated internal service requests.</li>
                <li><strong className="text-[var(--app-fg)]">Sentry:</strong> Production error monitoring with PII redaction for reliability diagnostics (no advertising trackers).</li>
                <li><strong className="text-[var(--app-fg)]">Optional Connected Services:</strong> Google (OAuth / Gmail when connected in Settings), Zerodha Kite, Binance, Telegram, Resend (email digests), and Gemini AI (optional statement enrichment/classification) are invoked only when you configure or trigger them.</li>
              </ul>
              <p className="text-[var(--app-fg-muted)] text-xs sm:text-sm pt-1">
                Sensitive fields—including stored Google OAuth tokens, Zerodha and Binance API secrets, banking identity details (PAN/DOB/phone/account number), and statement decryption passwords—are encrypted at rest with server-managed AES-256-GCM before database storage.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-bold">4. Data Ownership, Retention &amp; Deletion Rights</h2>
              <p className="text-[var(--app-fg-muted)]">
                You retain ownership of your data at all times. You may export your ledger, accounts, and portfolio holdings to CSV or JSON at any time from Settings, wipe your workspace data from Settings &rarr; Danger Zone, or request full account deletion by contacting us. Deleted database records and OAuth tokens are purged immediately from active storage; automated infrastructure backups and diagnostic logs expire according to provider retention schedules.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-bold flex items-center gap-2">
                <Mail aria-hidden="true" size={16} className="text-emerald-700 dark:text-emerald-400" />
                5. Contact &amp; Inquiries
              </h2>
              <p className="text-[var(--app-fg-muted)]">
                If you have any questions about this Privacy Policy or how your data is handled, please reach out to:
              </p>
              <a
                href={`mailto:${siteConfig.links.supportEmail}`}
                className="inline-flex items-center gap-1.5 min-h-10 font-mono text-xs text-emerald-700 dark:text-emerald-400 hover:underline break-all"
              >
                <Mail aria-hidden="true" size={13} />
                <span>{siteConfig.links.supportEmail}</span>
              </a>
            </section>
          </Card>
        </div>
      </main>

      <PublicFooter />
    </div>
  );
}
