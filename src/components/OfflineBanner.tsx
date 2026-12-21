"use client";

import React, { useEffect, useState } from "react";
import { WifiOff, RefreshCw, X } from "lucide-react";

export default function OfflineBanner() {
  const [isOffline, setIsOffline] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncStatus = () => {
      const offline = !window.navigator.onLine;
      setIsOffline(offline);
      if (offline) setDismissed(false);
    };
    syncStatus();
    window.addEventListener("offline", syncStatus);
    window.addEventListener("online", syncStatus);
    return () => {
      window.removeEventListener("offline", syncStatus);
      window.removeEventListener("online", syncStatus);
    };
  }, []);

  if (!isOffline || dismissed) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="mx-3.5 sm:mx-5 mt-2 px-4 py-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 text-amber-200 flex items-center justify-between gap-3 text-xs"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <WifiOff size={15} className="text-amber-400 shrink-0" />
        <span className="truncate">
          <strong>Offline / Degraded Mode:</strong> Live market quotes and DB sync are paused. Cached calculations remain visible.
        </span>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 font-semibold flex items-center gap-1 cursor-pointer"
        >
          <RefreshCw size={11} />
          Retry
        </button>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Dismiss offline banner"
          className="p-1 rounded-lg text-amber-300/70 hover:text-amber-200 cursor-pointer"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
