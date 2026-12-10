"use client";

import React, { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useTheme } from "@/context/ThemeContext";
import { useToast } from "@/context/ToastContext";
import Logo from "@/components/Logo";
import { siteConfig } from "@/config/seo";
import {
  Loader2,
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
  const { showToast } = useToast();

  const [mode, setMode] = useState<"signin" | "signup" | "forgot">("signin");

  // Form states
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [safeNextPath, setSafeNextPath] = useState<string>("/");
  const redirectTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const err =
      params.get("error_description") ||
      params.get("error") ||
      hashParams.get("error_description") ||
      hashParams.get("error");
    if (err) {
      if (err === "auth_callback_failed") {
        setErrorMessage("Google authentication failed or was cancelled. Please try again.");
      } else if (err === "missing_config") {
        setErrorMessage("Authentication configuration error: Supabase URL or keys are missing.");
      } else {
        setErrorMessage(`Authentication error: ${err}`);
      }
    }
    const rawNext = params.get("next");
    if (
      rawNext &&
      /^\/(?![/\\])[^\r\n]*$/.test(rawNext) &&
      rawNext !== "/login" &&
      !rawNext.startsWith("/login?") &&
      !rawNext.startsWith("/login#")
    ) {
      setSafeNextPath(rawNext);
    }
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
    if (lower.includes("password should be at least 6 characters")) {
      return "Your password must be at least 6 characters long.";
    }
    if (lower.includes("email not confirmed")) {
      return "Your account was created. Please sign in with your email and password.";
    }
    if (lower.includes("unable to validate email address") || lower.includes("invalid email")) {
      return "Please enter a valid email address.";
    }
    return msg;
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const supabase = createClient();
    const cleanEmail = email.trim().toLowerCase();

    // 1. FORGOT PASSWORD MODE
    if (mode === "forgot") {
      if (!cleanEmail) {
        const msg = "Please enter your registered email address.";
        setErrorMessage(msg);
        showToast("Email Required", msg, "warning");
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
          showToast("Password Reset Failed", formatted, "error");
        } else {
          const successText = "Password reset instructions have been dispatched to your email address.";
          setSuccessMessage(successText);
          showToast("Reset Link Dispatched", successText, "success");
        }
      } catch (err: unknown) {
        const errText = err instanceof Error ? err.message : "Failed to initiate password reset.";
        setErrorMessage(errText);
        showToast("Reset Error", errText, "error");
      } finally {
        setLoading(false);
      }
      return;
    }

    // 2. SIGN UP MODE
    if (mode === "signup") {
      if (!fullName.trim()) {
        const msg = "Please enter your full name.";
        setErrorMessage(msg);
        showToast("Name Required", msg, "warning");
        return;
      }
      if (password.length < 6) {
        const msg = "Password must be at least 6 characters long.";
        setErrorMessage(msg);
        showToast("Password Too Short", msg, "warning");
        return;
      }
      if (password !== confirmPassword) {
        const msg = "Passwords do not match. Please re-enter.";
        setErrorMessage(msg);
        showToast("Passwords Mismatch", msg, "warning");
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
          showToast("Sign Up Failed", formatted, "error");
          setLoading(false);
          return;
        }

        if (data.session) {
          const welcomeMsg = "Account created successfully! Setting up your workspace...";
          setSuccessMessage(welcomeMsg);
          showToast("Account Created", welcomeMsg, "success");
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
            const registeredMsg = "Account registered successfully! Please sign in with your credentials.";
            setSuccessMessage(registeredMsg);
            showToast("Registration Complete", registeredMsg, "success");
            setMode("signin");
            setLoading(false);
          } else {
            const welcomeMsg = "Welcome to arthaX! Loading your dashboard...";
            setSuccessMessage(welcomeMsg);
            showToast("Welcome to arthaX", welcomeMsg, "success");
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
        showToast("Signup Error", errText, "error");
        setLoading(false);
      }
      return;
    }

    // 3. SIGN IN MODE
    setLoading(true);
    try {
      const { error } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });

      if (error) {
        const formatted = formatAuthError(error.message);
        setErrorMessage(formatted);
        showToast("Sign In Failed", formatted, "error");
        setLoading(false);
      } else {
        const successText = "Identity verified. Navigating to personal dashboard...";
        setSuccessMessage(successText);
        showToast("Welcome Back!", successText, "success");
        redirectTimersRef.current.push(
          setTimeout(() => {
            router.push(safeNextPath);
          }, 300)
        );
      }
    } catch (err: unknown) {
      const errText = err instanceof Error ? err.message : "An unexpected error occurred during login.";
      setErrorMessage(errText);
      showToast("Sign In Error", errText, "error");
      setLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setErrorMessage(null);
    setLoading(true);
    showToast("Connecting to Google", "Redirecting to Google secure authentication...", "info");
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
          scopes: "email profile openid https://www.googleapis.com/auth/gmail.readonly",
          queryParams: {
            access_type: "offline",
            prompt: "consent",
          },
        },
      });

      if (error) {
        const formatted = formatAuthError(error.message);
        setErrorMessage(formatted);
        showToast("Google Auth Failed", formatted, "error");
        setLoading(false);
      }
    } catch (err: unknown) {
      const errText = err instanceof Error ? err.message : "Failed to initiate Google authentication.";
      setErrorMessage(errText);
      showToast("Google Auth Error", errText, "error");
      setLoading(false);
    }
  };

  if (authLoading) {
    return (
      <div
        className="min-h-screen w-full flex flex-col items-center justify-center p-4 space-y-4"
        style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
      >
        <Logo size={48} showText={false} />
        <div className="flex items-center gap-2.5 text-xs font-mono opacity-60">
          <Loader2 size={16} className="animate-spin text-emerald-400" />
          <span>Signing you in...</span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen w-full flex items-center justify-center relative overflow-x-hidden px-4 pb-6 pt-16 sm:p-6 lg:p-10 select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Background ambient lighting effects */}
      <div className="absolute top-0 left-1/4 w-96 h-96 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none -translate-y-1/2" />
      <div className="absolute bottom-0 right-1/4 w-96 h-96 bg-blue-500/5 rounded-full blur-3xl pointer-events-none translate-y-1/2" />

      {/* Floating Theme Switcher */}
      <div className="absolute top-4 right-4 z-20">
        <button
          type="button"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          className="p-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)] transition-all cursor-pointer shadow-xs active:scale-95 fintech-focus"
          title={theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode"}
          aria-label="Toggle visual theme"
        >
          {theme === "dark" ? (
            <Moon size={16} className="text-sky-400" />
          ) : (
            <Sun size={16} className="text-amber-500" />
          )}
        </button>
      </div>

      {/* Main Dual-Panel Container */}
      <div className="w-full max-w-5xl grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-center relative z-10">
        
        {/* Left Column: Brand & Security Showcase */}
        <div className="hidden lg:flex lg:col-span-6 flex-col justify-between space-y-8 pr-4">
          <div className="space-y-6">
            {/* Header Brand */}
            <Link href="/" className="flex items-center gap-3 w-fit group focus:outline-none">
              <Logo size={42} showText={true} />
            </Link>

            {/* Headline */}
            <div className="space-y-3">
              <h1 className="text-3xl xl:text-4xl font-extrabold tracking-tight leading-tight">
                Intelligent Personal Finance & Wealth Management
              </h1>
              <p className="text-sm opacity-70 leading-relaxed font-normal">
                Manage accounts, track liquidity, automate bookkeeping, and monitor cashflow with complete sovereign privacy.
              </p>
            </div>

            {/* Core Pillars */}
            <div className="space-y-3 pt-2">
              <Card className="flex items-start gap-3.5 p-3.5">
                <div className="p-2 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 flex-shrink-0 mt-0.5">
                  <ShieldCheck size={18} />
                </div>
                <div>
                  <h2 className="text-xs font-bold">100% Private & Protected</h2>
                  <p className="text-[11px] opacity-70 leading-relaxed mt-0.5">
                    Your financial data is strictly yours. Every account, transaction, and budget is encrypted and protected by Row-Level Security.
                  </p>
                </div>
              </Card>

              <Card className="flex items-start gap-3.5 p-3.5">
                <div className="p-2 rounded-xl bg-sky-500/10 text-sky-400 border border-sky-500/20 flex-shrink-0 mt-0.5">
                  <Zap size={18} />
                </div>
                <div>
                  <h2 className="text-xs font-bold">Fast & Responsive</h2>
                  <p className="text-[11px] opacity-70 leading-relaxed mt-0.5">
                    Sub-millisecond local cache transitions with instant updates synchronized seamlessly across all devices.
                  </p>
                </div>
              </Card>

              <Card className="flex items-start gap-3.5 p-3.5">
                <div className="p-2 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/20 flex-shrink-0 mt-0.5">
                  <TrendingUp size={18} />
                </div>
                <div>
                  <h2 className="text-xs font-bold">Unified Ledger & Analytics</h2>
                  <p className="text-[11px] opacity-70 leading-relaxed mt-0.5">
                    Portfolio net worth calculation, liquid balances, category budgets, and detailed exportable statements.
                  </p>
                </div>
              </Card>
            </div>
          </div>

          {/* Interactive Live Status Indicator */}
          <div className="flex items-center justify-between text-[11px] font-mono opacity-60 pt-4 border-t border-[var(--app-border-subtle)]">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-400" />
              <span>Encrypted & Private</span>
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
              <Link href="/" className="group focus:outline-none">
                <Logo size={42} showText={true} />
              </Link>
              <p className="text-xs opacity-70 max-w-xs font-medium">
                Intelligent Personal Finance & Wealth Management
              </p>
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
                  setSuccessMessage(null);
                }}
              />
            ) : (
              <div className="flex items-center justify-between pb-1 border-b border-[var(--app-border-subtle)]">
                <div className="flex items-center gap-2">
                  <div className="p-1.5 rounded-lg bg-amber-500/10 text-amber-400 border border-amber-500/20">
                    <KeyRound size={16} />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold">Password Recovery</h3>
                    <p className="text-[11px] opacity-70">Enter your email to receive recovery instructions</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setMode("signin");
                    setErrorMessage(null);
                    setSuccessMessage(null);
                  }}
                  className="text-xs font-bold text-emerald-400 hover:underline cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Error Banner */}
            {errorMessage && (
              <div className="flex items-start gap-2.5 p-3.5 text-xs border border-rose-500/30 rounded-2xl bg-rose-950/20 text-rose-400 animate-in fade-in">
                <AlertCircle size={16} className="flex-shrink-0 mt-0.5 text-rose-400" />
                <span className="leading-relaxed font-medium">{errorMessage}</span>
              </div>
            )}

            {/* Success Banner */}
            {successMessage && (
              <div className="flex items-start gap-2.5 p-3.5 text-xs border border-emerald-500/30 rounded-2xl bg-emerald-950/20 text-emerald-400 animate-in fade-in">
                <CheckCircle2 size={16} className="flex-shrink-0 mt-0.5 text-emerald-400" />
                <span className="leading-relaxed font-medium">{successMessage}</span>
              </div>
            )}

            {/* Authentication Form */}
            <form onSubmit={handleAuthSubmit} className="space-y-3">
              {/* Full Name Field (Sign Up Only) */}
              {mode === "signup" && (
                <Input
                  label="Full Name"
                  name="name"
                  autoComplete="name"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Enter your full name"
                  leftIcon={<User size={13} className="text-emerald-400" />}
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
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Enter your email address"
                leftIcon={<Mail size={13} className="text-emerald-400" />}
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
                          setSuccessMessage(null);
                        }}
                        className="text-[11px] font-semibold text-emerald-400 hover:underline cursor-pointer opacity-80 hover:opacity-100"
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
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    leftIcon={<Lock size={13} className="text-emerald-400" />}
                    rightIcon={
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="text-[var(--app-muted)] hover:text-[var(--app-fg)] transition-colors cursor-pointer"
                        title={showPassword ? "Hide password" : "Show password"}
                      >
                        {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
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
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="••••••••"
                    leftIcon={<Lock size={13} className="text-emerald-400" />}
                    rightIcon={
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                        className="text-[var(--app-muted)] hover:text-[var(--app-fg)] transition-colors cursor-pointer"
                        title={showConfirmPassword ? "Hide password" : "Show password"}
                      >
                        {showConfirmPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    }
                    required
                  />

                  {/* Password validation cues */}
                  {password.length > 0 && (
                    <div className="flex items-center gap-3 pt-1 text-[11px] font-mono">
                      <span
                        className={`inline-flex items-center gap-1.5 ${
                          password.length >= 6 ? "text-emerald-400" : "text-amber-400"
                        }`}
                      >
                        {password.length >= 6 ? (
                          <Check size={12} className="text-emerald-400" />
                        ) : (
                          <Circle size={10} className="opacity-50" />
                        )}
                        6+ characters
                      </span>
                      {confirmPassword.length > 0 && (
                        <span
                          className={`inline-flex items-center gap-1.5 ${
                            password === confirmPassword
                              ? "text-emerald-400"
                              : "text-rose-400"
                          }`}
                        >
                          {password === confirmPassword ? (
                            <Check size={12} className="text-emerald-400" />
                          ) : (
                            <XIcon size={12} className="text-rose-400" />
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
                  <div className="relative flex justify-center text-[10px] uppercase font-mono tracking-widest">
                    <span
                      className="px-3 opacity-60 bg-[var(--app-card)]"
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
                    <svg className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24">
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
            <div className="pt-2 text-center text-xs opacity-70">
              {mode === "signin" ? (
                <p>
                  Don&apos;t have a personal account yet?{" "}
                  <button
                    type="button"
                    onClick={() => {
                      setMode("signup");
                      setErrorMessage(null);
                      setSuccessMessage(null);
                    }}
                    className="font-bold text-emerald-400 hover:underline cursor-pointer"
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
                      setSuccessMessage(null);
                    }}
                    className="font-bold text-emerald-400 hover:underline cursor-pointer"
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
                    setSuccessMessage(null);
                  }}
                  className="font-bold text-emerald-400 hover:underline cursor-pointer"
                >
                  Return to Sign In
                </button>
              )}
            </div>

            {/* Privacy & Tenant Isolation Assurance */}
            <div
              className="pt-4 border-t border-[var(--app-border-subtle)] flex flex-col items-center justify-center gap-2 text-[11px] opacity-60 text-center"
            >
              <div className="flex items-center gap-1.5">
                <ShieldCheck size={14} className="text-emerald-400 flex-shrink-0" />
                <span>Private & Secure • Protected Sessions</span>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[10px] opacity-80">
                <Link href="/" className="hover:underline hover:text-emerald-400 transition-colors">
                  Home
                </Link>
                <span>•</span>
                <Link href="/privacy" className="hover:underline hover:text-emerald-400 transition-colors">
                  Privacy Policy
                </Link>
                <span>•</span>
                <Link href="/terms" className="hover:underline hover:text-emerald-400 transition-colors">
                  Terms of Service
                </Link>
                <span>•</span>
                <a href={`mailto:${siteConfig.links.supportEmail}`} className="hover:underline hover:text-emerald-400 transition-colors">
                  Support
                </a>
              </div>
              <div className="text-[10px] opacity-60">
                © {new Date().getFullYear()} arthaX. All rights reserved.
              </div>
            </div>
          </Card>
        </div>

      </div>
    </div>
  );
}
