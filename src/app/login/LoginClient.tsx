"use client";

import React, { useState, useEffect, useRef, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useTheme } from "@/context/ThemeContext";
import Logo from "@/components/Logo";
import { siteConfig } from "@/config/seo";
import {
  Mail,
  Lock,
  User,
  UserPlus,
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  ShieldCheck,
  Zap,
  TrendingUp,
  ArrowRight,
  KeyRound,
  Check,
  X as XIcon,
  Circle,
  Sun,
  Moon,
} from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { SegmentedControl } from "@/components/ui/SegmentedControl";

export default function LoginClient() {
  const router = useRouter();
  const { user, loading: authLoading } = useAuth();
  const { theme, setTheme } = useTheme();
  const hydrated = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );

  const [mode, setMode] = useState<"signin" | "signup" | "forgot">("signin");

  // Form states
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [loading, setLoading] = useState(false);
  const [manualErrorMessage, setErrorMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    fullName?: string;
    email?: string;
    password?: string;
    confirmPassword?: string;
  }>({});
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const clientSearchAndHash = useSyncExternalStore(
    () => () => {},
    () => `${window.location.search}:::${window.location.hash}`,
    () => ":::"
  );
  const [rawSearch, rawHash] = clientSearchAndHash.split(":::");
  const urlAuthError = (() => {
    if (!rawSearch && !rawHash) return null;
    const params = new URLSearchParams(rawSearch);
    const hashParams = new URLSearchParams((rawHash || "").replace(/^#/, ""));
    const err =
      params.get("error_description") ||
      params.get("error") ||
      hashParams.get("error_description") ||
      hashParams.get("error");
    if (!err) return null;
    if (err === "auth_callback_failed") {
      return "Google authentication failed or was cancelled. Please try again.";
    }
    if (err === "missing_config") {
      return "Authentication configuration error: Supabase URL or keys are missing.";
    }
    return `Authentication error: ${err}`;
  })();
  const errorMessage = manualErrorMessage ?? urlAuthError;
  const safeNextPath = (() => {
    const rawNext = new URLSearchParams(rawSearch).get("next");
    if (
      rawNext &&
      /^\/(?![/\\])[^\r\n]*$/.test(rawNext) &&
      rawNext !== "/login" &&
      !rawNext.startsWith("/login?") &&
      !rawNext.startsWith("/login#")
    ) {
      return rawNext;
    }
    return "/";
  })();

  const redirectTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const errorBannerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (errorMessage && errorBannerRef.current) {
      errorBannerRef.current.focus();
    }
  }, [errorMessage]);

  useEffect(() => {
    return () => {
      redirectTimersRef.current.forEach((t) => clearTimeout(t));
      redirectTimersRef.current = [];
    };
  }, []);

  // Auto-redirect if user already has an active session
  useEffect(() => {
    if (!authLoading && user) {
      router.replace(safeNextPath);
    }
  }, [user, authLoading, router, safeNextPath]);

  // Clean error translation for user-friendly UX
  const formatAuthError = (msg: string) => {
    const lower = msg.toLowerCase();
    if (lower.includes("invalid login credentials")) {
      return "Incorrect email or password. Please verify your credentials and try again.";
    }
    if (lower.includes("user already registered") || lower.includes("already registered")) {
      return "An account with this email already exists. Please switch to Sign In.";
    }
    if (
      lower.includes("password should be at least 6 characters") ||
      lower.includes("password should be at least 8 characters")
    ) {
      return "Your password must be at least 8 characters long.";
    }
    if (lower.includes("email not confirmed")) {
      return "Please confirm your email address using the verification link sent to your inbox before signing in.";
    }
    if (lower.includes("unable to validate email address") || lower.includes("invalid email")) {
      return "Please enter a valid email address.";
    }
    return msg;
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setFieldErrors({});
    setSuccessMessage(null);

    const supabase = createClient();
    const cleanEmail = email.trim().toLowerCase();
    const isValidEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

    // 1. FORGOT PASSWORD MODE
    if (mode === "forgot") {
      if (!cleanEmail) {
        const msg = "Please enter your registered email address.";
        setFieldErrors({ email: msg });
        setErrorMessage(msg);
        return;
      }
      if (!isValidEmail(cleanEmail)) {
        const msg = "Please enter a valid email address.";
        setFieldErrors({ email: msg });
        setErrorMessage(msg);
        return;
      }
      setLoading(true);
      try {
        const origin = window.location.origin;
        const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
          redirectTo: `${origin}/auth/callback?next=/settings`,
        });
        if (error) {
          const formatted = formatAuthError(error.message);
          setErrorMessage(formatted);
        } else {
          const successText = "Password reset instructions have been dispatched to your email address.";
          setSuccessMessage(successText);
        }
      } catch (err: unknown) {
        const errText = err instanceof Error ? err.message : "Failed to initiate password reset.";
        setErrorMessage(errText);
      } finally {
        setLoading(false);
      }
      return;
    }

    // 2. SIGN UP MODE
    if (mode === "signup") {
      if (!fullName.trim()) {
        const msg = "Please enter your full name.";
        setFieldErrors({ fullName: msg });
        setErrorMessage(msg);
        return;
      }
      if (!cleanEmail || !isValidEmail(cleanEmail)) {
        const msg = "Please enter a valid email address.";
        setFieldErrors({ email: msg });
        setErrorMessage(msg);
        return;
      }
      if (password.length < 8) {
        const msg = "Password must be at least 8 characters long.";
        setFieldErrors({ password: msg });
        setErrorMessage(msg);
        return;
      }
      if (password !== confirmPassword) {
        const msg = "Passwords do not match. Please re-enter.";
        setFieldErrors({ confirmPassword: msg });
        setErrorMessage(msg);
        return;
      }

      setLoading(true);
      try {
        const { data, error } = await supabase.auth.signUp({
          email: cleanEmail,
          password,
          options: {
            data: {
              full_name: fullName.trim(),
            },
          },
        });

        if (error) {
          const formatted = formatAuthError(error.message);
          setErrorMessage(formatted);
          setLoading(false);
          return;
        }

        if (data.session) {
          const welcomeMsg = "Account created successfully! Setting up your workspace...";
          setSuccessMessage(welcomeMsg);
          redirectTimersRef.current.push(
            setTimeout(() => {
              router.push(safeNextPath);
            }, 400)
          );
        } else {
          const { error: signInError } = await supabase.auth.signInWithPassword({
            email: cleanEmail,
            password,
          });

          if (signInError) {
            const isUnconfirmed = signInError.message.toLowerCase().includes("email not confirmed");
            const registeredMsg = isUnconfirmed
              ? "Account created! Please check your email inbox and click the verification link before signing in."
              : "Account registered successfully! Please sign in with your credentials.";
            setSuccessMessage(registeredMsg);
            setMode("signin");
            setLoading(false);
          } else {
            const welcomeMsg = "Welcome to arthaX! Loading your dashboard...";
            setSuccessMessage(welcomeMsg);
            redirectTimersRef.current.push(
              setTimeout(() => {
                router.push(safeNextPath);
              }, 400)
            );
          }
        }
      } catch (err: unknown) {
        const errText = err instanceof Error ? err.message : "An unexpected error occurred during signup.";
        setErrorMessage(errText);
        setLoading(false);
      }
      return;
    }

    // 3. SIGN IN MODE
    if (!cleanEmail) {
      const msg = "Please enter your email address.";
      setFieldErrors({ email: msg });
      setErrorMessage(msg);
      return;
    }
    if (!isValidEmail(cleanEmail)) {
      const msg = "Please enter a valid email address.";
      setFieldErrors({ email: msg });
      setErrorMessage(msg);
      return;
    }
    if (!password) {
      const msg = "Please enter your password.";
      setFieldErrors({ password: msg });
      setErrorMessage(msg);
      return;
    }

    setLoading(true);
    try {
      const { error } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });

      if (error) {
        const formatted = formatAuthError(error.message);
        if (formatted.toLowerCase().includes("email or password")) {
          setFieldErrors({ password: "Verify your email or password." });
        }
        setErrorMessage(formatted);
        setLoading(false);
      } else {
        const successText = "Identity verified. Navigating to personal dashboard...";
        setSuccessMessage(successText);
        redirectTimersRef.current.push(
          setTimeout(() => {
            router.push(safeNextPath);
          }, 300)
        );
      }
    } catch (err: unknown) {
      const errText = err instanceof Error ? err.message : "An unexpected error occurred during login.";
      setErrorMessage(errText);
      setLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setErrorMessage(null);
    setFieldErrors({});
    setLoading(true);
    try {
      const supabase = createClient();
      const origin = typeof window !== "undefined" ? window.location.origin : "";
      const redirectTo =
        safeNextPath !== "/"
          ? `${origin}/auth/callback?next=${encodeURIComponent(safeNextPath)}`
          : `${origin}/auth/callback`;
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo,
          scopes: "email profile openid",
        },
      });

      if (error) {
        const formatted = formatAuthError(error.message);
        setErrorMessage(formatted);
        setLoading(false);
      }
    } catch (err: unknown) {
      const errText = err instanceof Error ? err.message : "Failed to initiate Google authentication.";
      setErrorMessage(errText);
      setLoading(false);
    }
  };

  return (
    <div
      className="min-h-dvh w-full flex items-center justify-center relative overflow-x-hidden px-4 pb-6 pt-16 sm:p-6 lg:p-10 select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Background ambient lighting effects */}
      <div aria-hidden="true" className="absolute top-0 left-1/4 w-96 h-96 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none -translate-y-1/2" />
      <div aria-hidden="true" className="absolute bottom-0 right-1/4 w-96 h-96 bg-blue-500/5 rounded-full blur-3xl pointer-events-none translate-y-1/2" />

      {/* Floating Theme Switcher */}
      <header className="absolute top-4 right-4 z-20">
        <button
          type="button"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          className="w-11 h-11 flex items-center justify-center rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)] transition-all cursor-pointer shadow-xs active:scale-95 fintech-focus"
          title={theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
          aria-label={theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
          aria-pressed={theme === "light"}
        >
          {theme === "dark" ? (
            <Moon size={16} aria-hidden="true" className="text-sky-400" />
          ) : (
            <Sun size={16} aria-hidden="true" className="text-amber-500" />
          )}
        </button>
      </header>

      {/* Main Dual-Panel Container */}
      <main className="w-full max-w-5xl grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-center relative z-10">
        
        {/* Left Column: Brand & Security Showcase */}
        <div className="hidden lg:flex lg:col-span-6 flex-col justify-between space-y-8 pr-4">
          <div className="space-y-6">
            {/* Header Brand */}
            <Link href="/" prefetch={false} aria-label="arthaX Home" className="flex items-center gap-3 w-fit group rounded-xl fintech-focus">
              <Logo size={42} showText={true} />
            </Link>

            {/* Headline */}
            <div className="space-y-3">
              <h1 className="text-3xl xl:text-4xl font-extrabold tracking-tight leading-tight">
                Intelligent Personal Finance & Wealth Management
              </h1>
              <p className="text-sm text-[var(--app-fg-muted)] leading-relaxed font-normal">
                Manage accounts, track liquidity, automate bookkeeping, and monitor cashflow in an account-isolated workspace.
              </p>
            </div>

            {/* Core Pillars */}
            <div className="space-y-3 pt-2">
              <Card className="flex items-start gap-3.5 p-3.5">
                <div aria-hidden="true" className="p-2 rounded-xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 flex-shrink-0 mt-0.5">
                  <ShieldCheck size={18} />
                </div>
                <div>
                  <h2 className="text-xs font-bold">Private &amp; Protected</h2>
                  <p className="text-[11px] text-[var(--app-fg-muted)] leading-relaxed mt-0.5">
                    Database records are isolated per user by PostgreSQL Row-Level Security, with TLS in transit and AES-256-GCM encryption for stored credentials and tokens.
                  </p>
                </div>
              </Card>

              <Card className="flex items-start gap-3.5 p-3.5">
                <div aria-hidden="true" className="p-2 rounded-xl bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20 flex-shrink-0 mt-0.5">
                  <Zap size={18} />
                </div>
                <div>
                  <h2 className="text-xs font-bold">Fast &amp; Responsive</h2>
                  <p className="text-[11px] text-[var(--app-fg-muted)] leading-relaxed mt-0.5">
                    Fast local cache with live updates synchronized across your devices.
                  </p>
                </div>
              </Card>

              <Card className="flex items-start gap-3.5 p-3.5">
                <div aria-hidden="true" className="p-2 rounded-xl bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20 flex-shrink-0 mt-0.5">
                  <TrendingUp size={18} />
                </div>
                <div>
                  <h2 className="text-xs font-bold">Unified Ledger & Analytics</h2>
                  <p className="text-[11px] text-[var(--app-fg-muted)] leading-relaxed mt-0.5">
                    Portfolio net worth calculation, liquid balances, category budgets, and detailed exportable statements.
                  </p>
                </div>
              </Card>
            </div>
          </div>

          {/* Interactive Live Status Indicator */}
          <div className="flex items-center justify-between text-[11px] font-mono text-[var(--app-fg-muted)] pt-4 border-t border-[var(--app-border-subtle)]">
            <div className="flex items-center gap-2">
              <span aria-hidden="true" className="w-2 h-2 rounded-full bg-emerald-500" />
              <span>Encrypted &amp; Private</span>
            </div>
            <span>arthaX</span>
          </div>
        </div>

        {/* Right Column: Authentication Card */}
        <div className="w-full lg:col-span-6 flex justify-center">
          <Card
            className="w-full max-w-md p-5 sm:p-7 md:p-9 shadow-2xl backdrop-blur-2xl space-y-6"
          >
            {/* Mobile Header Brand */}
            <div className="flex lg:hidden flex-col items-center text-center space-y-2 pb-2">
              <Link href="/" prefetch={false} aria-label="arthaX Home" className="group rounded-xl fintech-focus py-1">
                <Logo size={42} showText={true} />
              </Link>
              <h1 className="text-base font-bold tracking-tight text-[var(--app-fg)] max-w-xs">
                Intelligent Personal Finance &amp; Wealth Management
              </h1>
            </div>

            {/* Mode Switcher Tabs */}
            {mode !== "forgot" ? (
              <SegmentedControl
                options={[
                  { value: "signin", label: "Sign In" },
                  { value: "signup", label: "Create Account" },
                ]}
                value={mode}
                onChange={(val) => {
                  setMode(val as "signin" | "signup");
                  setErrorMessage(null);
                  setFieldErrors({});
                  setSuccessMessage(null);
                }}
              />
            ) : (
              <div className="flex items-center justify-between pb-1 border-b border-[var(--app-border-subtle)]">
                <div className="flex items-center gap-2">
                  <div aria-hidden="true" className="p-1.5 rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
                    <KeyRound size={16} />
                  </div>
                  <div>
                    <h2 className="text-sm font-bold">Password Recovery</h2>
                    <p className="text-[11px] text-[var(--app-fg-muted)]">Enter your email to receive recovery instructions</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setMode("signin");
                    setErrorMessage(null);
                    setFieldErrors({});
                    setSuccessMessage(null);
                  }}
                  className="min-h-10 px-2.5 text-xs font-bold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer rounded-lg fintech-focus"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Persistent Error Banner */}
            {errorMessage && (
              <div
                ref={errorBannerRef}
                tabIndex={-1}
                role="alert"
                aria-live="assertive"
                className="flex items-start gap-2.5 p-3.5 text-xs border border-rose-500/30 rounded-2xl bg-rose-500/10 text-rose-700 dark:text-rose-400 outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                <AlertCircle aria-hidden="true" size={16} className="flex-shrink-0 mt-0.5" />
                <span className="leading-relaxed font-medium">{errorMessage}</span>
              </div>
            )}

            {/* Success Banner */}
            {successMessage && (
              <div role="status" className="flex items-start gap-2.5 p-3.5 text-xs border border-emerald-500/30 rounded-2xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 aria-hidden="true" size={16} className="flex-shrink-0 mt-0.5" />
                <span className="leading-relaxed font-medium">{successMessage}</span>
              </div>
            )}

            {/* Authentication Form */}
            <form
              method="post"
              data-hydrated={hydrated ? "true" : "false"}
              onSubmit={handleAuthSubmit}
              className="space-y-3"
              noValidate
            >
              {/* Full Name Field (Sign Up Only) */}
              {mode === "signup" && (
                <Input
                  label="Full Name"
                  name="name"
                  autoComplete="name"
                  value={fullName}
                  onChange={(e) => {
                    setFullName(e.target.value);
                    if (fieldErrors.fullName) setFieldErrors((prev) => ({ ...prev, fullName: undefined }));
                  }}
                  error={fieldErrors.fullName}
                  placeholder="Enter your full name"
                  leftIcon={<User size={13} className="text-emerald-700 dark:text-emerald-400" />}
                  required
                />
              )}

              {/* Email Field */}
              <Input
                label="Email Address"
                type="email"
                name="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
                }}
                error={fieldErrors.email}
                placeholder="Enter your email address"
                leftIcon={<Mail size={13} className="text-emerald-700 dark:text-emerald-400" />}
                required
              />

              {/* Password Field (Sign In & Sign Up) */}
              {mode !== "forgot" && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="login-password"
                      className="block text-[11px] sm:text-xs font-semibold tracking-tight text-[var(--app-fg)] select-none"
                    >
                      Password
                    </label>
                    {mode === "signin" && (
                      <button
                        type="button"
                        onClick={() => {
                          setMode("forgot");
                          setErrorMessage(null);
                          setFieldErrors({});
                          setSuccessMessage(null);
                        }}
                        className="min-h-10 inline-flex items-center px-2 -my-2 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer rounded-md fintech-focus"
                      >
                        Forgot password?
                      </button>
                    )}
                  </div>
                  <Input
                    id="login-password"
                    type={showPassword ? "text" : "password"}
                    name="password"
                    autoComplete={mode === "signin" ? "current-password" : "new-password"}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (fieldErrors.password) setFieldErrors((prev) => ({ ...prev, password: undefined }));
                    }}
                    error={fieldErrors.password}
                    placeholder="Enter your password"
                    leftIcon={<Lock size={13} className="text-emerald-700 dark:text-emerald-400" />}
                    rightIcon={
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="w-10 h-10 flex items-center justify-center rounded-lg text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-colors cursor-pointer fintech-focus"
                        title={showPassword ? "Hide password" : "Show password"}
                        aria-label={showPassword ? "Hide password" : "Show password"}
                        aria-pressed={showPassword}
                      >
                        {showPassword ? <EyeOff aria-hidden="true" size={16} /> : <Eye aria-hidden="true" size={16} />}
                      </button>
                    }
                    required
                  />
                </div>
              )}

              {/* Confirm Password Field (Sign Up Only) */}
              {mode === "signup" && (
                <div className="space-y-1">
                  <Input
                    label="Confirm Password"
                    type={showConfirmPassword ? "text" : "password"}
                    name="confirmPassword"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      if (fieldErrors.confirmPassword) setFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                    }}
                    error={fieldErrors.confirmPassword}
                    placeholder="Re-enter your password"
                    leftIcon={<Lock size={13} className="text-emerald-700 dark:text-emerald-400" />}
                    rightIcon={
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                        className="w-10 h-10 flex items-center justify-center rounded-lg text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-colors cursor-pointer fintech-focus"
                        title={showConfirmPassword ? "Hide password" : "Show password"}
                        aria-label={showConfirmPassword ? "Hide confirm password" : "Show confirm password"}
                        aria-pressed={showConfirmPassword}
                      >
                        {showConfirmPassword ? <EyeOff aria-hidden="true" size={16} /> : <Eye aria-hidden="true" size={16} />}
                      </button>
                    }
                    required
                  />

                  {/* Password validation cues */}
                  {password.length > 0 && (
                    <div className="flex items-center gap-3 pt-1 text-[11px] font-mono">
                      <span
                        className={`inline-flex items-center gap-1.5 ${
                          password.length >= 8 ? "text-emerald-700 dark:text-emerald-400" : "text-amber-800 dark:text-amber-400"
                        }`}
                      >
                        {password.length >= 8 ? (
                          <Check aria-hidden="true" size={12} />
                        ) : (
                          <Circle aria-hidden="true" size={10} />
                        )}
                        8+ characters
                      </span>
                      {confirmPassword.length > 0 && (
                        <span
                          className={`inline-flex items-center gap-1.5 ${
                            password === confirmPassword
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-rose-700 dark:text-rose-400"
                          }`}
                        >
                          {password === confirmPassword ? (
                            <Check aria-hidden="true" size={12} />
                          ) : (
                            <XIcon aria-hidden="true" size={12} />
                          )}
                          {password === confirmPassword ? "match" : "mismatch"}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Action Submit Button */}
              <Button
                type="submit"
                variant="primary"
                size="lg"
                loading={loading}
                disabled={!hydrated}
                className="w-full mt-2"
                icon={
                  mode === "signin" ? (
                    <ArrowRight size={14} />
                  ) : mode === "signup" ? (
                    <UserPlus size={14} />
                  ) : (
                    <ArrowRight size={14} />
                  )
                }
              >
                {mode === "signin"
                  ? "Sign In"
                  : mode === "signup"
                  ? "Create Account"
                  : "Send Recovery Instructions"}
              </Button>
            </form>

            {/* Social Authentication Divider */}
            {mode !== "forgot" && (
              <div className="space-y-4">
                <div className="relative my-2">
                  <div className="absolute inset-0 flex items-center">
                    <div
                      className="w-full border-t border-[var(--app-border-subtle)]"
                    />
                  </div>
                  <div className="relative flex justify-center text-[11px] uppercase font-mono tracking-widest">
                    <span
                      className="px-3 text-[var(--app-fg-muted)] bg-[var(--app-card)]"
                    >
                      or continue with
                    </span>
                  </div>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="md"
                  onClick={handleGoogleSignIn}
                  disabled={loading}
                  className="w-full"
                  icon={
                    <svg aria-hidden="true" focusable="false" className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24">
                      <path
                        fill="#4285F4"
                        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                      />
                      <path
                        fill="#34A853"
                        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                      />
                      <path
                        fill="#EA4335"
                        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                      />
                    </svg>
                  }
                >
                  Continue with Google
                </Button>
              </div>
            )}

            {/* Mode Switcher Alternative Footer Link */}
            <div className="pt-2 text-center text-xs text-[var(--app-fg-muted)]">
              {mode === "signin" ? (
                <p>
                  Don&apos;t have a personal account yet?{" "}
                  <button
                    type="button"
                    onClick={() => {
                      setMode("signup");
                      setErrorMessage(null);
                      setFieldErrors({});
                      setSuccessMessage(null);
                    }}
                    className="min-h-10 inline-flex items-center px-1.5 font-bold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer rounded-md fintech-focus"
                  >
                    Create one now
                  </button>
                </p>
              ) : mode === "signup" ? (
                <p>
                  Already have an account?{" "}
                  <button
                    type="button"
                    onClick={() => {
                      setMode("signin");
                      setErrorMessage(null);
                      setFieldErrors({});
                      setSuccessMessage(null);
                    }}
                    className="min-h-10 inline-flex items-center px-1.5 font-bold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer rounded-md fintech-focus"
                  >
                    Sign In
                  </button>
                </p>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setMode("signin");
                    setErrorMessage(null);
                    setFieldErrors({});
                    setSuccessMessage(null);
                  }}
                  className="min-h-10 inline-flex items-center px-2 font-bold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer rounded-md fintech-focus"
                >
                  Return to Sign In
                </button>
              )}
            </div>

            {/* Privacy & Tenant Isolation Assurance */}
            <footer
              className="pt-4 border-t border-[var(--app-border-subtle)] flex flex-col items-center justify-center gap-2 text-[11px] text-[var(--app-fg-muted)] text-center"
            >
              <div className="flex items-center gap-1.5">
                <ShieldCheck aria-hidden="true" size={14} className="text-emerald-700 dark:text-emerald-400 flex-shrink-0" />
                <span>Private &amp; Secure • Protected Sessions</span>
              </div>
              <nav aria-label="Legal and support links" className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[11px]">
                <Link href="/" prefetch={false} className="min-h-10 inline-flex items-center px-2 hover:underline hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors rounded-md fintech-focus">
                  Home
                </Link>
                <span aria-hidden="true">•</span>
                <Link href="/privacy" prefetch={false} className="min-h-10 inline-flex items-center px-2 hover:underline hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors rounded-md fintech-focus">
                  Privacy Policy
                </Link>
                <span aria-hidden="true">•</span>
                <Link href="/terms" prefetch={false} className="min-h-10 inline-flex items-center px-2 hover:underline hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors rounded-md fintech-focus">
                  Terms of Service
                </Link>
                <span aria-hidden="true">•</span>
                <a href={`mailto:${siteConfig.links.supportEmail}`} className="min-h-10 inline-flex items-center px-2 hover:underline hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors rounded-md fintech-focus">
                  Support
                </a>
              </nav>
              <div className="text-[11px] text-[var(--app-fg-muted)]">
                © {new Date().getFullYear()} arthaX. All rights reserved.
              </div>
            </footer>
          </Card>
        </div>

      </main>
    </div>
  );
}
