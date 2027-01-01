import Link from "next/link";
import {
  ShieldCheck,
  Lock,
  EyeOff,
  TrendingUp,
  ArrowRight,
  Database,
  RefreshCw,
  PieChart,
  FileText,
  Mail,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
} from "lucide-react";
import { PublicFooter, PublicHeader } from "@/components/PublicChrome";
import { Card } from "@/components/ui/Card";

export default function PublicLandingView() {
  return (
    <div
      className="min-h-dvh w-full flex flex-col justify-between selection:bg-[var(--app-accent-subtle)] selection:text-[var(--app-fg)]"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* 1. Header & Navigation */}
      <PublicHeader currentPath="/" />

      {/* 2. Main Content */}
      <main className="flex-1 max-w-6xl mx-auto w-full px-4 sm:px-8 py-12 sm:py-20 space-y-20">
        {/* Hero Section */}
        <section className="text-center space-y-6 max-w-3xl mx-auto pt-4 sm:pt-8">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-md text-xs font-mono font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 shadow-xs">
            <ShieldCheck aria-hidden="true" size={13} />
            <span>Personal Wealth &amp; Portfolio Tracker</span>
          </div>

          <h1 className="text-3xl sm:text-5xl lg:text-6xl font-extrabold tracking-tight leading-[1.15]">
            Multi-Asset Wealth &amp; Expense Ledger
          </h1>

          <p className="text-sm sm:text-base md:text-lg text-[var(--app-fg-muted)] leading-relaxed">
            <strong>arthaX</strong> tracks bank accounts, expenses, and investments across Indian Equities, AMFI Mutual Funds, Fixed Income Bonds, Gold/Silver Bullion, and F&amp;O derivatives, protected with HTTPS/TLS in transit, AES-256-GCM credential encryption, and PostgreSQL Row-Level Security.
          </p>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
            <Link
              href="/login"
              className="w-full sm:w-auto min-h-11 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-semibold text-sm px-5 py-3 shadow-sm transition-colors"
            >
              <span>Access Your Portfolio</span>
              <ChevronRight aria-hidden="true" size={16} />
            </Link>
            <Link
              href="/demo"
              className="w-full sm:w-auto min-h-11 inline-flex items-center justify-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-semibold text-sm px-5 py-3 transition-colors"
            >
              <span>Try Live Demo</span>
              <ArrowRight aria-hidden="true" size={16} />
            </Link>
            <a
              href="#transparency"
              className="w-full sm:w-auto min-h-11 inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:border-emerald-500/40 font-medium text-sm px-5 py-3 transition-colors"
            >
              <ShieldCheck aria-hidden="true" size={16} className="text-emerald-700 dark:text-emerald-400" />
              <span>Google Data Transparency</span>
            </a>
          </div>

          {/* Trust Badges */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-8 border-t border-[var(--app-border-subtle)] text-xs font-mono text-[var(--app-fg-muted)]">
            <div className="flex items-center justify-center gap-1.5">
              <CheckCircle2 aria-hidden="true" size={14} className="text-emerald-700 dark:text-emerald-400" />
              <span>Free for Personal Use</span>
            </div>
            <div className="flex items-center justify-center gap-1.5">
              <CheckCircle2 aria-hidden="true" size={14} className="text-emerald-700 dark:text-emerald-400" />
              <span>AES-256 Credential Vault</span>
            </div>
            <div className="flex items-center justify-center gap-1.5">
              <CheckCircle2 aria-hidden="true" size={14} className="text-emerald-700 dark:text-emerald-400" />
              <span>No Ads or Data Selling</span>
            </div>
            <div className="flex items-center justify-center gap-1.5">
              <CheckCircle2 aria-hidden="true" size={14} className="text-emerald-700 dark:text-emerald-400" />
              <span>Row-Level Security</span>
            </div>
          </div>
        </section>

        {/* Features Section */}
        <section id="features" className="space-y-8 scroll-mt-24">
          <div className="text-center space-y-2 max-w-xl mx-auto">
            <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
              Core Features
            </h2>
            <p className="text-xs sm:text-sm text-[var(--app-fg-muted)]">
              Track bank accounts, expenses, and multi-asset portfolios in one unified ledger.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <Card className="p-6 space-y-3 card-hover-dynamic">
              <div aria-hidden="true" className="p-2.5 w-fit rounded-xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
                <TrendingUp size={22} />
              </div>
              <h3 className="text-base font-bold">Multi-Asset Tracking</h3>
              <p className="text-xs sm:text-sm text-[var(--app-fg-muted)] leading-relaxed">
                Live valuation for Indian Equities (NSE/BSE), AMFI Mutual Funds, Fixed Income Sovereign Gold Bonds (SGB), Bullion, and F&amp;O positions.
              </p>
            </Card>

            <Card className="p-6 space-y-3 card-hover-dynamic">
              <div aria-hidden="true" className="p-2.5 w-fit rounded-xl bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20">
                <RefreshCw size={22} />
              </div>
              <h3 className="text-base font-bold">Broker &amp; Exchange Auto-Sync</h3>
              <p className="text-xs sm:text-sm text-[var(--app-fg-muted)] leading-relaxed">
                Connect your Zerodha Kite account for automated holdings synchronization, executed trade journals, and real-time P&amp;L intelligence.
              </p>
            </Card>

            <Card className="p-6 space-y-3 card-hover-dynamic">
              <div aria-hidden="true" className="p-2.5 w-fit rounded-xl bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
                <PieChart size={22} />
              </div>
              <h3 className="text-base font-bold">Family Cashflow &amp; Budgets</h3>
              <p className="text-xs sm:text-sm text-[var(--app-fg-muted)] leading-relaxed">
                Manage accounts across family members, tag transactions, monitor monthly budgets, track tax harvesting liabilities, and review unified balance sheets.
              </p>
            </Card>

            <Card className="p-6 space-y-3 card-hover-dynamic">
              <div aria-hidden="true" className="p-2.5 w-fit rounded-xl bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
                <FileText size={22} />
              </div>
              <h3 className="text-base font-bold">Email Statement Auto-Parser</h3>
              <p className="text-xs sm:text-sm text-[var(--app-fg-muted)] leading-relaxed">
                Automatically discover and parse bank e-statements, broker contract notes, and mutual fund CAS statements directly from Gmail.
              </p>
            </Card>

            <Card className="p-6 space-y-3 card-hover-dynamic">
              <div aria-hidden="true" className="p-2.5 w-fit rounded-xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
                <Lock size={22} />
              </div>
              <h3 className="text-base font-bold">PostgreSQL Row-Level Security</h3>
              <p className="text-xs sm:text-sm text-[var(--app-fg-muted)] leading-relaxed">
                Database records are isolated per account with Supabase PostgreSQL RLS (auth.uid()). Sensitive credentials, tokens, and identity keys are encrypted at rest with AES-256-GCM.
              </p>
            </Card>

            <Card className="p-6 space-y-3 card-hover-dynamic">
              <div aria-hidden="true" className="p-2.5 w-fit rounded-xl bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/20">
                <EyeOff size={22} />
              </div>
              <h3 className="text-base font-bold">No Ads or Data Selling</h3>
              <p className="text-xs sm:text-sm text-[var(--app-fg-muted)] leading-relaxed">
                We never display ads or sell your financial data. Data is processed only by core infrastructure and user-connected integrations (Supabase, Vercel, Render, Sentry, and optional Google or broker APIs).
              </p>
            </Card>
          </div>
        </section>

        {/* Google Data Transparency & Limited Use Section */}
        <section id="transparency" className="space-y-6 scroll-mt-24">
          <div className="text-center space-y-2 max-w-xl mx-auto">
            <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-mono font-medium bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20">
              <ShieldCheck aria-hidden="true" size={14} />
              <span>Google API Compliance</span>
            </div>
            <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
              Google Data &amp; OAuth Transparency
            </h2>
            <p className="text-xs sm:text-sm text-[var(--app-fg-muted)]">
              How arthaX accesses, handles, and protects information requested through Google OAuth services.
            </p>
          </div>

          <Card className="p-6 sm:p-8 space-y-6 border-emerald-500/30 bg-emerald-500/[0.02]">
            <div className="space-y-4">
              <h3 className="text-lg font-bold flex items-center gap-2">
                <Mail aria-hidden="true" size={20} className="text-emerald-700 dark:text-emerald-400" />
                <span>Purpose of Requested Google OAuth Scopes</span>
              </h3>
              <p className="text-xs sm:text-sm text-[var(--app-fg-muted)] leading-relaxed">
                <strong className="text-[var(--app-fg)]">arthaX</strong> requests access only to the minimal necessary Google scopes required to deliver secure authentication and optional financial statement extraction:
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
                <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2">
                  <div className="flex items-center gap-2 font-mono text-xs text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 aria-hidden="true" size={16} />
                    <span>Basic Authentication (email, profile, openid)</span>
                  </div>
                  <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                    Used exclusively to verify your identity, create your private workspace, and authenticate sessions securely without requiring or storing passwords on our servers.
                  </p>
                </div>

                <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2">
                  <div className="flex items-center gap-2 font-mono text-xs text-sky-700 dark:text-sky-400">
                    <CheckCircle2 aria-hidden="true" size={16} />
                    <span>Optional Financial E-Statement Sync (gmail.readonly)</span>
                  </div>
                  <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                    If you explicitly connect Gmail sync in Settings, read-only access is used strictly on-demand to identify financial transaction receipts (mutual fund CAS statements, broker notes). arthaX never reads personal messages, composes, or deletes emails.
                  </p>
                </div>
              </div>
            </div>

            {/* Canonical Limited Use Disclosure */}
            <div className="p-5 rounded-xl border border-sky-500/20 bg-sky-500/5 space-y-3">
              <h4 className="text-xs font-bold font-mono uppercase tracking-wider text-sky-700 dark:text-sky-400">
                Google API Services User Data Policy: Limited Use Disclosure
              </h4>
              <p className="text-xs sm:text-sm font-medium leading-relaxed text-[var(--app-fg)]">
                arthaX&apos;s use and transfer to any other app of information received from Google APIs will adhere to{" "}
                <a
                  href="https://developers.google.com/terms/api-services-user-data-policy"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-emerald-700 dark:text-emerald-400 hover:underline inline-flex items-center gap-0.5 min-h-10"
                >
                  <span>Google API Services User Data Policy</span>
                  <ExternalLink aria-hidden="true" size={12} />
                </a>
                , including the Limited Use requirements.
              </p>
              <ul className="list-disc pl-5 space-y-1 text-xs text-[var(--app-fg-muted)]">
                <li>Google user data is never used to serve advertisements.</li>
                <li>Google user data is never transferred to external third parties or data brokers.</li>
                <li>Google user data is never used for training generalized machine learning or AI models.</li>
                <li>Human access to user data is strictly prohibited, except with your explicit prior consent for technical support.</li>
              </ul>
            </div>

            {/* Quick Links */}
            <div className="flex flex-wrap items-center gap-4 pt-2 text-xs font-medium">
              <Link href="/privacy" prefetch={false} className="min-h-10 text-emerald-700 dark:text-emerald-400 hover:underline inline-flex items-center gap-1">
                <span>Read Full Privacy Policy</span>
                <ArrowRight aria-hidden="true" size={13} />
              </Link>
              <span aria-hidden="true" className="text-[var(--app-fg-subtle)]">•</span>
              <Link href="/terms" prefetch={false} className="min-h-10 text-emerald-700 dark:text-emerald-400 hover:underline inline-flex items-center gap-1">
                <span>View Terms of Service</span>
                <ArrowRight aria-hidden="true" size={13} />
              </Link>
            </div>
          </Card>
        </section>

        {/* Security & Data Ownership Section */}
        <section id="security" className="space-y-8 scroll-mt-24">
          <div className="text-center space-y-2 max-w-xl mx-auto">
            <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
              Data Ownership &amp; Deletion
            </h2>
            <p className="text-xs sm:text-sm text-[var(--app-fg-muted)]">
              You control your data at all times. Export or permanently delete your account with one click.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <Card className="p-6 space-y-2">
              <Database aria-hidden="true" size={20} className="text-emerald-700 dark:text-emerald-400" />
              <h3 className="text-sm font-bold">Complete Portability</h3>
              <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                Export all historical transactions, holdings, and portfolio analytics to standard CSV and JSON formats anytime.
              </p>
            </Card>

            <Card className="p-6 space-y-2">
              <ShieldCheck aria-hidden="true" size={20} className="text-sky-700 dark:text-sky-400" />
              <h3 className="text-sm font-bold">Right to Erasure</h3>
              <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                Wipe your workspace in Settings or request account deletion to purge database entries and stored OAuth tokens, subject to standard provider backup retention windows.
              </p>
            </Card>

            <Card className="p-6 space-y-2">
              <Lock aria-hidden="true" size={20} className="text-amber-700 dark:text-amber-400" />
              <h3 className="text-sm font-bold">No Advertising Trackers</h3>
              <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                No ad networks, marketing pixels, or behavioral session recorders are deployed on arthaX. Reliability error telemetry (Sentry) operates with PII redaction.
              </p>
            </Card>
          </div>
        </section>

        {/* Call to Action */}
        <section className="text-center p-8 sm:p-12 rounded-3xl border border-[var(--app-border)] bg-[var(--app-card-elevated)] space-y-5 shadow-lg">
          <h2 className="text-2xl sm:text-4xl font-extrabold tracking-tight">
            Ready to Take Control of Your Wealth?
          </h2>
          <p className="text-xs sm:text-sm text-[var(--app-fg-muted)] max-w-lg mx-auto leading-relaxed">
            Join arthaX today. Free for personal use within standard tier limits, with full CSV and JSON export available anytime.
          </p>
          <div className="pt-2">
            <Link
              href="/login"
              prefetch={false}
              className="min-h-11 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-semibold text-sm sm:text-base px-6 py-3 shadow-md transition-colors"
            >
              <span>Get Started Now</span>
              <ArrowRight aria-hidden="true" size={16} />
            </Link>
          </div>
        </section>
      </main>

      {/* 3. Footer */}
      <PublicFooter />
    </div>
  );
}
