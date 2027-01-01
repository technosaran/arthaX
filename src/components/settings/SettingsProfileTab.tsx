"use client";

import React from "react";
import Image from "next/image";
import {
  Check,
  CheckCircle2,
  Copy,
  User,
  ShieldCheck,
  Trash2,
  Mail,
  KeyRound,
  CreditCard,
  Calendar,
  Smartphone,
  Lock,
  Plus,
  Eye,
  EyeOff,
  Landmark,
  Zap,
} from "lucide-react";
import { getLocalDateString } from "@/utils/monthUtils";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Input";
import { EmptyState } from "@/components/ui/EmptyState";
import BankLogo from "@/components/BankLogo";
import { SettingsPwaCard } from "@/components/settings/SettingsPwaCard";

export interface BankingIdentitySummary {
  hasPan: boolean;
  panMasked: string | null;
  hasDob: boolean;
  dobMasked: string | null;
  hasPhone: boolean;
  phoneMasked: string | null;
  hasAccountNumber?: boolean;
  accountNumberMasked?: string | null;
}

export interface StoredBankPasswordItem {
  id?: string;
  bank: string;
  hintPattern?: string;
  configured: boolean;
  formatHint?: string;
  updatedAt?: string;
}

interface SettingsProfileTabProps {
  isGoogleUser: boolean;
  googleAvatarUrl: string | null;
  avatarError: boolean;
  setFailedAvatarUrl: (url: string | null) => void;
  greetingName: string;
  initials: string;
  validProfileName: string | null;
  user: {
    id?: string;
    email?: string | null;
    user_metadata?: Record<string, string | undefined>;
  } | null;
  profile: { name?: string | null } | null;
  copiedAccountId: boolean;
  handleCopyAccountId: () => void;
  handleNameInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handleNameKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  handleNameBlur: () => void;
  saveStatus: "idle" | "saving" | "saved" | "error";
  handleSaveName: (customName?: string) => void;
  bankingIdentity?: BankingIdentitySummary;
  panInput: string;
  setPanInput: (v: string) => void;
  dobInput: string;
  setDobInput: (v: string) => void;
  phoneInput: string;
  setPhoneInput: (v: string) => void;
  accountNumberInput: string;
  setAccountNumberInput: (v: string) => void;
  storedBankPasswords: StoredBankPasswordItem[];
  handleDeleteCustomBankPassword: (bank: string, hintPattern?: string) => void;
  newBankName: string;
  setNewBankName: (v: string) => void;
  showNewBankPassword: boolean;
  setShowNewBankPassword: (v: boolean) => void;
  newBankPassword: string;
  setNewBankPassword: (v: string) => void;
  savingBankPassword: boolean;
  handleSaveCustomBankPassword: () => void;
  savingIdentity: boolean;
  handleSaveBankingIdentity: () => void;
  isPwaInstalled: boolean;
  installingPwa: boolean;
  isIosPwa: boolean;
  canPromptNativePwa: boolean;
  handleInstallPwaFromSettings: () => void;
}

export function SettingsProfileTab({
  isGoogleUser,
  googleAvatarUrl,
  avatarError,
  setFailedAvatarUrl,
  greetingName,
  initials,
  validProfileName,
  user,
  profile,
  copiedAccountId,
  handleCopyAccountId,
  handleNameInputChange,
  handleNameKeyDown,
  handleNameBlur,
  saveStatus,
  handleSaveName,
  bankingIdentity,
  panInput,
  setPanInput,
  dobInput,
  setDobInput,
  phoneInput,
  setPhoneInput,
  accountNumberInput,
  setAccountNumberInput,
  storedBankPasswords,
  handleDeleteCustomBankPassword,
  newBankName,
  setNewBankName,
  showNewBankPassword,
  setShowNewBankPassword,
  newBankPassword,
  setNewBankPassword,
  savingBankPassword,
  handleSaveCustomBankPassword,
  savingIdentity,
  handleSaveBankingIdentity,
  isPwaInstalled,
  installingPwa,
  isIosPwa,
  canPromptNativePwa,
  handleInstallPwaFromSettings,
}: SettingsProfileTabProps) {
  const hasAnySaved = Boolean(
    bankingIdentity &&
      (bankingIdentity.hasPan ||
        bankingIdentity.hasDob ||
        bankingIdentity.hasPhone ||
        bankingIdentity.hasAccountNumber)
  );
  const hasAnyInput = Boolean(
    panInput.trim() || dobInput.trim() || phoneInput.trim() || accountNumberInput.trim()
  );
  const isPanValid = panInput.length === 10 ? /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panInput.trim()) : null;

  return (
    <div className="space-y-6 animate-in fade-in duration-200">
      <Card className="p-6 sm:p-7 space-y-6">
        <div className="flex items-center justify-between pb-4 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-sky-500/10 text-sky-400 border border-sky-500/20 flex items-center justify-center flex-shrink-0">
              <User size={16} />
            </div>
            <div>
              <h2 className="text-sm font-bold tracking-tight">Profile &amp; Greeting Identity</h2>
              <p className="text-xs text-[var(--app-fg-muted)]">Personal name header and report signature</p>
            </div>
          </div>

          {isGoogleUser && (
            <Badge variant="sky" dot>
              Google Account
            </Badge>
          )}
        </div>

        {/* Visual Identity Row */}
        <div className="p-4 sm:p-5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            {googleAvatarUrl && !avatarError ? (
              <Image
                src={googleAvatarUrl}
                alt={greetingName || "User"}
                width={56}
                height={56}
                unoptimized
                className="w-14 h-14 rounded-2xl object-cover ring-2 ring-emerald-500/30 flex-shrink-0 shadow-sm"
                referrerPolicy="no-referrer"
                onError={() => setFailedAvatarUrl(googleAvatarUrl)}
              />
            ) : (
              <div className="w-14 h-14 rounded-2xl border border-[var(--app-border)] flex items-center justify-center font-extrabold text-lg flex-shrink-0 bg-emerald-500/10 text-emerald-400">
                {initials}
              </div>
            )}

            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold text-sm tracking-tight truncate">
                  {greetingName.trim() ||
                    validProfileName ||
                    user?.user_metadata?.full_name ||
                    user?.user_metadata?.name ||
                    "arthaX User"}
                </span>
                <CheckCircle2 size={14} className="text-emerald-400 flex-shrink-0" />
              </div>
              <p className="text-xs font-mono text-[var(--app-fg-muted)] truncate">
                {user?.email || "Personal Workspace"}
              </p>
            </div>
          </div>

          {/* Account ID with Copy Button */}
          <div className="flex items-center gap-2 self-start sm:self-center">
            <span className="text-[11px] font-mono text-[var(--app-fg-subtle)] uppercase tracking-wider">Account ID:</span>
            <button
              type="button"
              onClick={handleCopyAccountId}
              className="min-h-10 inline-flex items-center gap-1.5 px-3 text-[11px] font-mono rounded-lg border hover:border-emerald-500/40 hover:bg-emerald-500/10 transition-colors cursor-pointer"
              style={{
                borderColor: "var(--app-border)",
                backgroundColor: "var(--app-card)",
                color: "var(--app-fg)",
              }}
              title="Click to copy Account ID"
            >
              <span>{user?.id ? `${user.id.substring(0, 8)}...` : "local_account"}</span>
              {copiedAccountId ? (
                <Check size={12} className="text-emerald-700 dark:text-emerald-400" />
              ) : (
                <Copy size={12} className="text-[var(--app-fg-muted)]" />
              )}
            </button>
          </div>
        </div>

        {/* Display Name Input Form */}
        <div className="space-y-3 pt-2">
          <div>
            <label className="text-xs font-bold uppercase tracking-wider block text-[var(--app-fg-muted)] font-mono">
              Greeting Name
            </label>
            <p className="text-xs text-[var(--app-fg-muted)] mt-0.5">
              Controls your personalized dashboard greeting and report signatory name.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
            <div className="relative flex-1">
              <Input
                type="text"
                name="displayName"
                aria-label="Display name"
                value={greetingName}
                onChange={handleNameInputChange}
                onKeyDown={handleNameKeyDown}
                onBlur={handleNameBlur}
                placeholder="Enter your display name"
              />
            </div>

            <Button
              type="button"
              variant="primary"
              size="md"
              loading={saveStatus === "saving"}
              disabled={!greetingName.trim()}
              onClick={() => handleSaveName()}
              icon={saveStatus === "saved" ? <Check size={13} className="text-emerald-400" /> : undefined}
              className="min-w-[120px]"
            >
              {saveStatus === "saved" ? "Saved" : "Save Name"}
            </Button>
          </div>
        </div>
      </Card>

      {/* Basic Personal & Banking Details Card */}
      <Card className="p-6 sm:p-7 space-y-6 relative border border-[var(--app-border-subtle)] bg-[var(--app-card)] shadow-xs">
        <div className="flex items-start sm:items-center justify-between pb-4 border-b border-[var(--app-border-subtle)] flex-wrap gap-3 relative">
          <div className="flex items-center gap-3.5">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-500 border border-emerald-500/25 flex items-center justify-center flex-shrink-0">
              <Landmark size={18} />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm sm:text-base font-bold tracking-tight text-[var(--app-fg)]">
                  Personal &amp; Banking Identity Vault
                </h2>
              </div>
              <p className="text-xs text-[var(--app-fg-muted)] mt-0.5">
                AES-256 encrypted identity details for tax reconciliation and e-statement decryption
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[var(--app-bg)] border border-[var(--app-border-subtle)] text-[11px] font-mono text-[var(--app-fg-muted)]">
              <Lock size={11} className="text-emerald-700 dark:text-emerald-400" />
              <span>AES-256 GCM</span>
            </div>
            {hasAnySaved ? (
              <Badge variant="emerald" dot size="sm">
                Vault Active &amp; Synced
              </Badge>
            ) : (
              <Badge variant="neutral" size="sm">
                Setup Required
              </Badge>
            )}
          </div>
        </div>

        {/* Current Active Credentials Display */}
        <div className="space-y-2 relative">
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--app-fg)]">
            <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--app-fg-muted)]">
              Current Vault Status
            </span>
            <span className="text-[11px] text-[var(--app-fg-subtle)] font-normal">
              {hasAnySaved ? "Active credentials are encrypted and ready" : "No credentials saved yet"}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
            {/* PAN Card Status */}
            <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/80 flex flex-col justify-between gap-2.5 transition-all hover:border-[var(--app-border)]">
              <div className="flex items-center justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-6 h-6 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 flex items-center justify-center">
                    <CreditCard size={13} />
                  </div>
                  <span className="text-[11px] font-medium text-[var(--app-fg-muted)]">PAN Number</span>
                </div>
                {bankingIdentity?.hasPan ? (
                  <Badge variant="emerald" size="sm">Encrypted</Badge>
                ) : (
                  <Badge variant="neutral" size="sm">Not Configured</Badge>
                )}
              </div>
              <div className="flex items-baseline justify-between mt-1">
                <span className="font-mono text-xs sm:text-sm font-semibold tracking-wider text-[var(--app-fg)]">
                  {bankingIdentity?.panMasked || "••••••••••"}
                </span>
                <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono">10 chars</span>
              </div>
            </div>

            {/* DOB Status */}
            <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/80 flex flex-col justify-between gap-2.5 transition-all hover:border-[var(--app-border)]">
              <div className="flex items-center justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-6 h-6 rounded-lg bg-teal-500/10 text-teal-700 dark:text-teal-400 border border-teal-500/20 flex items-center justify-center">
                    <Calendar size={13} />
                  </div>
                  <span className="text-[11px] font-medium text-[var(--app-fg-muted)]">Date of Birth (DOB)</span>
                </div>
                {bankingIdentity?.hasDob ? (
                  <Badge variant="emerald" size="sm">Configured</Badge>
                ) : (
                  <Badge variant="neutral" size="sm">Not Configured</Badge>
                )}
              </div>
              <div className="flex items-baseline justify-between mt-1">
                <span className="font-mono text-xs sm:text-sm font-semibold tracking-wider text-[var(--app-fg)]">
                  {bankingIdentity?.dobMasked || "••••-••-••"}
                </span>
                <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono">YYYY-MM-DD</span>
              </div>
            </div>

            {/* Mobile Status */}
            <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/80 flex flex-col justify-between gap-2.5 transition-all hover:border-[var(--app-border)]">
              <div className="flex items-center justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-6 h-6 rounded-lg bg-cyan-500/10 text-cyan-700 dark:text-cyan-400 border border-cyan-500/20 flex items-center justify-center">
                    <Smartphone size={13} />
                  </div>
                  <span className="text-[11px] font-medium text-[var(--app-fg-muted)]">Registered Mobile</span>
                </div>
                {bankingIdentity?.hasPhone ? (
                  <Badge variant="emerald" size="sm">Linked</Badge>
                ) : (
                  <Badge variant="neutral" size="sm">Not Configured</Badge>
                )}
              </div>
              <div className="flex items-baseline justify-between mt-1">
                <span className="font-mono text-xs sm:text-sm font-semibold tracking-wider text-[var(--app-fg)]">
                  {bankingIdentity?.phoneMasked ? `+91 ${bankingIdentity.phoneMasked}` : "••••••••••"}
                </span>
                <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono">10 digits</span>
              </div>
            </div>

            {/* Account Number Status */}
            <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/80 flex flex-col justify-between gap-2.5 transition-all hover:border-[var(--app-border)]">
              <div className="flex items-center justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-6 h-6 rounded-lg bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20 flex items-center justify-center">
                    <Landmark size={13} />
                  </div>
                  <span className="text-[11px] font-medium text-[var(--app-fg-muted)]">Account Number</span>
                </div>
                {bankingIdentity?.hasAccountNumber ? (
                  <Badge variant="emerald" size="sm">Encrypted</Badge>
                ) : (
                  <Badge variant="neutral" size="sm">Not Configured</Badge>
                )}
              </div>
              <div className="flex items-baseline justify-between mt-1">
                <span className="font-mono text-xs sm:text-sm font-semibold tracking-wider text-[var(--app-fg)]">
                  {bankingIdentity?.accountNumberMasked || "••••••••••••"}
                </span>
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--app-fg-muted)] font-mono">
                  <BankLogo name="Indian Bank" size={13} />
                  <span>Indian Bank</span>
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Automated Bank Statement Decryption Showcase */}
        <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/40 space-y-3 relative">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--app-fg)]">
              <Zap size={14} className="text-amber-700 dark:text-amber-400" />
              <span>Automatic Statement Decryption</span>
            </div>
            <span className="text-[11px] text-[var(--app-fg-muted)] font-mono">In-Memory Matching</span>
          </div>

          <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
            ArthaX automatically compiles standard decryption passwords on-the-fly in memory when parsing PDF e-statements from supported banks and monthly investment CAS statements (NSDL/CDSL e-CAS, CAMS, KFintech). Saving your PAN below unlocks e-CAS PDFs automatically and filters out mismatched family PANs during Gmail sync.
          </p>

          {/* Supported Bank Badges */}
          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2 pt-1">
            {[
              { id: "sbi", name: "SBI", formula: "PAN/Mobile + DOB" },
              { id: "indian_bank", name: "Indian Bank", formula: "Account Number" },
              { id: "hdfc", name: "HDFC", formula: "PAN / Cust ID" },
              { id: "icici", name: "ICICI", formula: "Name + DOB" },
              { id: "axis", name: "Axis", formula: "Name + Mobile" },
              { id: "kotak", name: "Kotak", formula: "CRN or DOB" },
              { id: "pnb", name: "PNB", formula: "Auto-Derived" },
            ].map((b) => (
              <div
                key={b.id}
                className="flex flex-col items-center p-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card)]/80 text-center gap-1.5 hover:border-[var(--app-border)] transition-colors"
                title={`${b.name}: ${b.formula}`}
              >
                <div className="w-7 h-7 flex items-center justify-center">
                  <BankLogo name={b.id} size={20} />
                </div>
                <span className="font-semibold text-[11px] text-[var(--app-fg)]">{b.name}</span>
                <span className="text-[11px] font-mono text-[var(--app-fg-subtle)] truncate max-w-full">{b.formula}</span>
              </div>
            ))}
          </div>

          {/* Stored Bank Decryption Passwords */}
          <div className="pt-3 border-t border-[var(--app-border-subtle)] space-y-2.5">
            <div className="flex items-center justify-between text-xs font-semibold text-[var(--app-fg)]">
              <div className="flex flex-wrap items-center gap-2">
                <KeyRound size={13} className="text-emerald-700 dark:text-emerald-400" />
                <span>Saved Bank Statement Passwords</span>
              </div>
              <span className="text-[11px] font-mono text-[var(--app-fg-muted)]">
                {storedBankPasswords.length} custom key(s)
              </span>
            </div>

            {storedBankPasswords.length === 0 ? (
              <EmptyState
                compact
                headingLevel="h3"
                icon={<KeyRound size={20} />}
                title="No Custom Statement Passwords Saved"
                description="Add custom encrypted bank or CAS PDF passwords below for automatic decryption."
              />
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                {storedBankPasswords.map((sp) => (
                  <div
                    key={`${sp.bank}-${sp.hintPattern || "BANK_PASSWORD"}`}
                    className="p-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card)] flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="w-6 h-6 rounded border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex items-center justify-center p-0.5 flex-shrink-0">
                        <BankLogo name={sp.bank} size={15} />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-[var(--app-fg)] truncate">
                          {sp.bank.replace(/_/g, " ")}
                          {sp.hintPattern === "ACCOUNT_NUMBER" ? " (Account #)" : ""}
                        </div>
                        <div className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono flex items-center gap-1">
                          <Check size={10} /> Saved &amp; Encrypted
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteCustomBankPassword(sp.bank, sp.hintPattern)}
                      className="w-10 h-10 flex items-center justify-center text-[var(--app-fg-muted)] hover:text-rose-700 dark:hover:text-rose-400 rounded-lg transition-colors cursor-pointer fintech-focus"
                      title={`Delete saved key for ${sp.bank}`}
                      aria-label={`Delete saved key for ${sp.bank}`}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Add Custom Bank Password Form */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
              <select
                aria-label="Select bank or CAS provider"
                value={newBankName}
                onChange={(e) => setNewBankName(e.target.value)}
                className="text-xs bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-1 focus:ring-emerald-500/50 cursor-pointer min-w-[140px]"
              >
                <option value="INDIAN_BANK">Indian Bank</option>
                <option value="SBI">State Bank of India (SBI)</option>
                <option value="HDFC">HDFC Bank</option>
                <option value="ICICI">ICICI Bank</option>
                <option value="AXIS">Axis Bank</option>
                <option value="KOTAK">Kotak Mahindra Bank</option>
                <option value="PNB">Punjab National Bank</option>
                <option value="CANARA">Canara Bank</option>
                <option value="BOB">Bank of Baroda</option>
                <option value="UNION">Union Bank of India</option>
                <option value="NSDL_ECAS">NSDL e-CAS</option>
                <option value="CDSL_ECAS">CDSL e-CAS</option>
                <option value="CAMS_CAS">CAMS CAS</option>
                <option value="KFINTECH_CAS">KFintech CAS</option>
                <option value="OTHER">Other Bank / CAS</option>
              </select>

              <div className="relative flex-1">
                <input
                  type={showNewBankPassword ? "text" : "password"}
                  aria-label="Statement PDF password"
                  value={newBankPassword}
                  onChange={(e) => setNewBankPassword(e.target.value)}
                  placeholder={`Enter ${newBankName.replace(/_/g, " ")} password`}
                  className="w-full min-h-10 text-xs font-mono px-3 pr-11 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] text-[var(--app-fg)] placeholder:text-[var(--app-muted)] placeholder:font-sans focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
                />
                <button
                  type="button"
                  onClick={() => setShowNewBankPassword(!showNewBankPassword)}
                  className="absolute inset-y-0 right-0 w-10 flex items-center justify-center text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] cursor-pointer rounded-r-lg fintech-focus"
                  title={showNewBankPassword ? "Hide password" : "Show password"}
                  aria-label={showNewBankPassword ? "Hide password" : "Show password"}
                  aria-pressed={showNewBankPassword}
                >
                  {showNewBankPassword ? <EyeOff aria-hidden="true" size={14} /> : <Eye aria-hidden="true" size={14} />}
                </button>
              </div>

              <Button
                variant="secondary"
                size="sm"
                loading={savingBankPassword}
                disabled={savingBankPassword || !newBankPassword.trim()}
                onClick={handleSaveCustomBankPassword}
                icon={savingBankPassword ? undefined : <Plus size={12} />}
                className="whitespace-nowrap text-xs shadow-xs"
              >
                Save Password
              </Button>
            </div>
          </div>
        </div>

        {/* Form Section */}
        <div className="space-y-3 pt-2 border-t border-[var(--app-border-subtle)] relative">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-xs font-bold uppercase tracking-wider font-mono text-[var(--app-fg)]">
                {hasAnySaved ? "Update Identity Keys" : "Configure Identity Keys"}
              </h3>
              <p className="text-[11px] text-[var(--app-fg-muted)] mt-0.5">
                Leave fields blank to keep their existing saved values. Only populated fields will be updated.
              </p>
            </div>
            {hasAnyInput && (
              <button
                type="button"
                onClick={() => {
                  setPanInput("");
                  setDobInput("");
                  setPhoneInput("");
                  setAccountNumberInput("");
                }}
                className="min-h-10 px-2 text-[11px] text-[var(--app-fg-muted)] hover:text-rose-700 dark:hover:text-rose-400 transition-colors cursor-pointer rounded-lg fintech-focus"
              >
                Clear inputs
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3.5">
            <div>
              <Input
                label={
                  <div className="flex items-center justify-between">
                    <span>PAN Number</span>
                    {panInput.length === 10 ? (
                      isPanValid ? (
                        <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono font-normal flex items-center gap-0.5">
                          <Check size={11} /> Valid PAN
                        </span>
                      ) : (
                        <span className="text-[11px] text-amber-800 dark:text-amber-400 font-mono font-normal">
                          Format: 5L-4N-1L
                        </span>
                      )
                    ) : panInput.length > 0 ? (
                      <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono font-normal">
                        {panInput.length}/10
                      </span>
                    ) : null}
                  </div>
                }
                type="text"
                leftIcon={<CreditCard size={14} />}
                placeholder={bankingIdentity?.panMasked ? `Saved: ${bankingIdentity.panMasked}` : "e.g. ABCDE1234F"}
                value={panInput}
                maxLength={10}
                onChange={(e) => setPanInput(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
                className="font-mono text-xs uppercase tracking-wider"
                helperText="10-character alphanumeric PAN"
              />
            </div>

            <div>
              <Input
                label="Date of Birth (DOB)"
                type="date"
                leftIcon={<Calendar size={14} />}
                value={dobInput}
                max={getLocalDateString(new Date(), "Asia/Kolkata")}
                onChange={(e) => setDobInput(e.target.value)}
                className="font-mono text-xs"
                helperText={bankingIdentity?.dobMasked ? `Saved: ${bankingIdentity.dobMasked}` : "Used for SBI & ICICI decryption"}
              />
            </div>

            <div>
              <Input
                label={
                  <div className="flex items-center justify-between">
                    <span>Registered Mobile</span>
                    {phoneInput.length === 10 ? (
                      <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono font-normal flex items-center gap-0.5">
                        <Check size={11} /> 10 digits
                      </span>
                    ) : phoneInput.length > 0 ? (
                      <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono font-normal">
                        {phoneInput.length}/10
                      </span>
                    ) : null}
                  </div>
                }
                type="tel"
                leftIcon={<Smartphone size={14} />}
                placeholder={bankingIdentity?.phoneMasked ? `Saved: ${bankingIdentity.phoneMasked}` : "10-digit number"}
                value={phoneInput}
                maxLength={10}
                onChange={(e) => setPhoneInput(e.target.value.replace(/\D/g, ""))}
                className="font-mono text-xs tracking-wider"
                helperText="Primary mobile linked with bank"
              />
            </div>

            <div>
              <Input
                label={
                  <div className="flex items-center justify-between">
                    <span>Account Number</span>
                    {accountNumberInput.length >= 9 ? (
                      <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono font-normal flex items-center gap-0.5">
                        <Check size={11} /> Valid Digits
                      </span>
                    ) : accountNumberInput.length > 0 ? (
                      <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono font-normal">
                        {accountNumberInput.length} digits
                      </span>
                    ) : null}
                  </div>
                }
                type="text"
                leftIcon={<BankLogo name="Indian Bank" size={14} />}
                placeholder={bankingIdentity?.accountNumberMasked ? `Saved: ${bankingIdentity.accountNumberMasked}` : "e.g. 11-16 digits"}
                value={accountNumberInput}
                maxLength={25}
                onChange={(e) => setAccountNumberInput(e.target.value.replace(/[^0-9]/g, ""))}
                className="font-mono text-xs tracking-wider"
                helperText="Used for Indian Bank statement"
              />
            </div>
          </div>
        </div>

        {/* Action Bar */}
        <div className="flex items-center justify-between flex-wrap gap-3 pt-3 border-t border-[var(--app-border-subtle)] relative">
          <div className="flex items-center gap-2 text-xs text-[var(--app-fg-muted)] max-w-md">
            <ShieldCheck size={15} className="text-emerald-700 dark:text-emerald-400 flex-shrink-0" />
            <span className="leading-tight text-[11px]">
              Protected by AES-256-GCM server-side encryption at rest. Your keys are never exposed in logs or client responses.
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="md"
              loading={savingIdentity}
              disabled={
                savingIdentity ||
                (!panInput.trim() && !dobInput.trim() && !phoneInput.trim() && !accountNumberInput.trim())
              }
              onClick={handleSaveBankingIdentity}
              icon={savingIdentity ? undefined : <Lock size={13} />}
              className="min-w-[170px] shadow-sm font-semibold"
            >
              {savingIdentity ? "Encrypting & Storing..." : hasAnySaved ? "Update Identity Keys" : "Save & Encrypt Keys"}
            </Button>
          </div>
        </div>
      </Card>

      {/* Comprehensive Account Profile Details & Status Card */}
      <Card className="p-6 sm:p-7 space-y-5">
        <div className="flex items-center justify-between pb-3 border-b border-[var(--app-border-subtle)] flex-wrap gap-2">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 flex items-center justify-center flex-shrink-0">
              <ShieldCheck size={16} />
            </div>
            <div>
              <h2 className="text-sm font-bold tracking-tight">Account Profile Details</h2>
              <p className="text-xs text-[var(--app-fg-muted)]">Verified credentials and active authentication session</p>
            </div>
          </div>

          <Badge variant="emerald" dot>
            Active Session
          </Badge>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-fg-muted)] flex items-center gap-1.5">
                <Mail size={11} />
                <span>Primary Email</span>
              </span>
              <Badge variant="emerald" size="sm">Verified</Badge>
            </div>
            {user?.email ? (
              <a
                href={`mailto:${user.email}`}
                className="block text-xs font-semibold font-mono truncate text-[var(--app-fg)] hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors"
              >
                {user.email}
              </a>
            ) : (
              <div className="text-xs font-semibold font-mono truncate text-[var(--app-fg)]">
                Local Guest Mode
              </div>
            )}
          </div>

          <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1">
            <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-fg-muted)] flex items-center gap-1.5">
              <User size={11} />
              <span>Auth Identity Name</span>
            </span>
            <div className="text-xs font-semibold truncate text-[var(--app-fg)]">
              {user?.user_metadata?.full_name || user?.user_metadata?.name || profile?.name || "arthaX User"}
            </div>
          </div>

          <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1">
            <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-fg-muted)] flex items-center gap-1.5">
              <KeyRound size={11} />
              <span>Authentication Provider</span>
            </span>
            <div className="text-xs font-semibold truncate text-[var(--app-fg)] flex items-center gap-1.5">
              {isGoogleUser ? (
                <>
                  <span className="text-sky-700 dark:text-sky-400">Google OAuth (SSO)</span>
                  <CheckCircle2 size={12} className="text-emerald-700 dark:text-emerald-400" />
                </>
              ) : (
                <span>Email &amp; Secure Password</span>
              )}
            </div>
          </div>

          <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1">
            <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-fg-muted)]">
              Account UUID
            </span>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-mono text-[var(--app-fg-muted)] truncate select-all">
                {user?.id || "-"}
              </span>
              <button
                type="button"
                onClick={handleCopyAccountId}
                className="w-10 h-10 flex items-center justify-center rounded-lg hover:bg-[var(--app-card-hover)] text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-colors cursor-pointer fintech-focus"
                title="Copy full UUID"
                aria-label="Copy full account UUID"
              >
                {copiedAccountId ? <Check size={14} className="text-emerald-700 dark:text-emerald-400" /> : <Copy size={14} />}
              </button>
            </div>
          </div>
        </div>
      </Card>

      <SettingsPwaCard
        isPwaInstalled={isPwaInstalled}
        installingPwa={installingPwa}
        isIosPwa={isIosPwa}
        canPromptNativePwa={canPromptNativePwa}
        onInstall={handleInstallPwaFromSettings}
      />
    </div>
  );
}
