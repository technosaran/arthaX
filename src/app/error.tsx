"use client";

import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, RotateCcw } from "lucide-react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const router = useRouter();
  useEffect(() => {
    console.error("[ArthaX] Unhandled route error:", error?.digest || error?.message || "Unknown error");
  }, [error]);

  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-[var(--app-bg,#070b14)] text-[var(--app-fg,#e2e8f0)]">
      <div className="max-w-md w-full rounded-2xl border border-rose-500/30 bg-[var(--app-card,#0f172a)] p-6 text-center space-y-4 shadow-xl">
        <div className="w-12 h-12 rounded-2xl bg-rose-500/10 text-rose-400 flex items-center justify-center mx-auto">
          <AlertTriangle size={24} />
        </div>
        <h2 className="text-base font-bold">Something went wrong loading this view</h2>
        <p className="text-xs text-[var(--app-muted,#94a3b8)]">
          Your financial data remains safe. Retry loading this screen or refresh the application.
        </p>
        <div className="flex items-center justify-center gap-3 pt-1">
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-500 text-slate-950 text-xs font-bold hover:bg-emerald-400 transition-colors cursor-pointer"
          >
            <RotateCcw size={14} />
            Try again
          </button>
          <button
            type="button"
            onClick={() => router.push("/")}
            className="px-4 py-2 rounded-xl border border-slate-700 text-xs font-semibold hover:bg-slate-800/60 transition-colors cursor-pointer"
          >
            Return home
          </button>
        </div>
      </div>
    </div>
  );
}
