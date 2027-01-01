"use client";

import React, { useState, useEffect, useRef } from "react";
import { Lock, ShieldCheck } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { readAppLockConfig, verifyAppLockPin } from "@/utils/appLock";
import { Button } from "@/components/ui/Button";

export default function AppLockGuard() {
  const { user, signOut } = useAuth();
  const [locked, setLocked] = useState(false);
  const [pin, setPin] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const hiddenAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (!user?.id || typeof document === "undefined") return;

    const handleManualLock = () => {
      if (readAppLockConfig(user.id)?.enabled) {
        setLocked(true);
        setPin("");
        setErrorMsg(null);
      }
    };

    const handleVisibility = () => {
      const cfg = readAppLockConfig(user.id);
      if (!cfg?.enabled) return;
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
      } else if (document.visibilityState === "visible" && hiddenAtRef.current) {
        const elapsedMs = Date.now() - hiddenAtRef.current;
        hiddenAtRef.current = null;
        if (elapsedMs >= cfg.autoLockMinutes * 60_000) {
          setLocked(true);
          setPin("");
          setErrorMsg(null);
        }
      }
    };

    window.addEventListener("arthax:lock-app", handleManualLock);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("arthax:lock-app", handleManualLock);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [user?.id]);

  if (!locked || !user?.id) return null;

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{4}$/.test(pin)) {
      setErrorMsg("Enter your 4-digit PIN.");
      return;
    }
    const ok = await verifyAppLockPin(user.id, pin);
    if (ok) {
      setLocked(false);
      setPin("");
      setErrorMsg(null);
    } else {
      setErrorMsg("Incorrect PIN. Try again.");
      setPin("");
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="App Locked"
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/85 backdrop-blur-xl"
    >
      <form
        onSubmit={(e) => void handleUnlock(e)}
        className="w-full max-w-sm rounded-3xl border border-[var(--app-border)] p-6 space-y-5 shadow-2xl text-center"
        style={{ backgroundColor: "var(--app-card-elevated)", color: "var(--app-fg)" }}
      >
        <div className="w-12 h-12 rounded-2xl mx-auto bg-emerald-500/15 border border-emerald-500/30 text-emerald-500 flex items-center justify-center">
          <Lock size={22} />
        </div>
        <div className="space-y-1">
          <h2 className="text-lg font-extrabold tracking-tight">arthaX Locked</h2>
          <p className="text-xs text-[var(--app-muted)]">
            Enter your 4-digit App Lock PIN to resume your session.
          </p>
        </div>

        <input
          type="password"
          inputMode="numeric"
          maxLength={4}
          autoFocus
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
          placeholder="••••"
          aria-label="4-digit PIN"
          className="w-full text-center tracking-[0.6em] text-2xl font-mono font-bold py-3 px-4 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] focus:outline-none focus:ring-2 focus:ring-emerald-500"
        />

        {errorMsg && <div className="text-xs font-semibold text-rose-500">{errorMsg}</div>}

        <div className="space-y-2">
          <Button type="submit" variant="primary" className="w-full" icon={<ShieldCheck size={15} />}>
            Unlock Workspace
          </Button>
          <button
            type="button"
            onClick={() => void signOut()}
            className="text-xs text-[var(--app-muted)] hover:text-rose-400 cursor-pointer"
          >
            Sign out instead
          </button>
        </div>
      </form>
    </div>
  );
}
