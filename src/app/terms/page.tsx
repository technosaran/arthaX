import React from "react";
import type { Metadata } from "next";
import { CheckCircle2, Mail } from "lucide-react";
import { PublicFooter, PublicHeader } from "@/components/PublicChrome";
import { Card } from "@/components/ui/Card";
import { siteConfig } from "@/config/seo";

export const metadata: Metadata = {
  title: "Terms of Service",
  description: "Terms of service and acceptable usage guidelines for the arthaX platform.",
  alternates: {
    canonical: "/terms",
  },
  openGraph: {
    title: "Terms of Service | arthaX",
    description: "Terms of service and acceptable usage guidelines for the arthaX platform.",
    url: "/terms",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Terms of Service | arthaX",
    description: "Terms of service and acceptable usage guidelines for the arthaX platform.",
  },
};

export default function TermsPage() {
  return (
    <div
      className="min-h-dvh w-full flex flex-col justify-between select-text"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PublicHeader currentPath="/terms" />

      <main className="flex-1 w-full px-4 sm:px-8 py-8 lg:py-12">
        <div className="max-w-4xl mx-auto w-full space-y-8">
          {/* Title */}
          <div className="space-y-2">
            <h1 className="text-3xl font-extrabold tracking-tight">Terms of Service</h1>
            <p className="text-xs font-mono text-[var(--app-fg-muted)]">Last updated: December 15, 2026</p>
          </div>

          {/* Detailed Content */}
          <Card className="p-6 sm:p-8 space-y-6 text-sm leading-relaxed">
            <section className="space-y-2">
              <h2 className="text-base font-bold flex items-center gap-2">
                <CheckCircle2 aria-hidden="true" size={16} className="text-emerald-700 dark:text-emerald-400" />
                1. Agreement to Terms
              </h2>
              <p className="text-[var(--app-fg-muted)]">
                By accessing or using arthaX (&ldquo;the Application&rdquo;), you agree to be bound by these Terms of Service. If you disagree with any part of these terms, you must discontinue use of the service.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-bold">2. Personal Use, Limits &amp; Financial Information</h2>
              <p className="text-[var(--app-fg-muted)]">
                arthaX is provided free for personal, non-commercial wealth tracking, cashflow management, and budgeting within standard hosting and API rate limits. arthaX is provided on an &ldquo;as-is&rdquo; basis without SLA guarantees and does not provide investment advice, brokerage services, tax filing, or financial consulting. You retain full ownership of your records and may export your data to CSV or JSON at any time.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-bold">3. Account Security</h2>
              <p className="text-[var(--app-fg-muted)]">
                You are responsible for maintaining the confidentiality of your credentials and OAuth authentication sessions. You agree to notify us immediately of any unauthorized access to your account.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-bold">4. Intellectual Property &amp; Brand</h2>
              <p className="text-[var(--app-fg-muted)]">
                The arthaX name, trademarks, logos, and user interface designs are the intellectual property of the operator. All rights not expressly granted are reserved.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-bold">5. Contact Information</h2>
              <p className="text-[var(--app-fg-muted)]">
                For any questions regarding these Terms, please contact us at:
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
