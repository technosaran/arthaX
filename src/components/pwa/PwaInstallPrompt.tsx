"use client";

import { useState, useEffect, useCallback, useId, useSyncExternalStore } from "react";
import { Download, X, Share, PlusSquare, MonitorSmartphone } from "lucide-react";
import Logo from "@/components/Logo";
import {
  clearDeferredInstallPrompt,
  getDeferredInstallPrompt,
  isIosSafariBrowser,
  isPwaBannerDismissed,
  isStandalonePwa,
  persistPwaBannerDismissed,
} from "@/utils/pwaInstall";

const subscribeNoop = () => () => {};

export default function PwaInstallPrompt() {
  const isStandalone = useSyncExternalStore(subscribeNoop, isStandalonePwa, () => false);
  const isIos = useSyncExternalStore(subscribeNoop, isIosSafariBrowser, () => false);

  const [showBanner, setShowBanner] = useState(false);
  const [showUpdateBanner, setShowUpdateBanner] = useState(false);
  const [showInstallModal, setShowInstallModal] = useState(false);
  const [installedViaEvent, setInstalledViaEvent] = useState(false);
  const installModalTitleId = useId();

  useEffect(() => {
    if (!showInstallModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowInstallModal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showInstallModal]);

  const isInstalled = isStandalone || installedViaEvent;

  useEffect(() => {
    if (typeof window === "undefined" || isStandalone) return;

    // Explicit user-triggered install prompt from Settings or navigation menu
    const handleExplicitOpen = async () => {
      const promptEvent = getDeferredInstallPrompt();
      if (promptEvent) {
        try {
          await promptEvent.prompt();
          const choiceResult = await promptEvent.userChoice;
          clearDeferredInstallPrompt();
          if (choiceResult?.outcome === "accepted") {
            setShowBanner(false);
            setShowInstallModal(false);
            setInstalledViaEvent(true);
            window.dispatchEvent(new CustomEvent("arthax:pwa-installed"));
          }
        } catch {
          clearDeferredInstallPrompt();
          setShowInstallModal(true);
        }
      } else {
        setShowInstallModal(true);
      }
    };

    const handleInstallable = () => {
      // Never resurface the passive popup once the user has dismissed/canceled it
      if (!isPwaBannerDismissed()) {
        setShowBanner(true);
      }
    };

    const handleInstalled = () => {
      setShowBanner(false);
      setShowInstallModal(false);
      setInstalledViaEvent(true);
    };

    const handleUpdateAvailable = () => {
      setShowUpdateBanner(true);
    };

    window.addEventListener("arthax:open-pwa-install", handleExplicitOpen);
    window.addEventListener("arthax:pwa-installable", handleInstallable);
    window.addEventListener("arthax:pwa-installed", handleInstalled);
    window.addEventListener("arthax:pwa-update-available", handleUpdateAvailable);

    let initialTimer: ReturnType<typeof setTimeout> | null = null;

    if (!isPwaBannerDismissed()) {
      if (isIos) {
        // Give the user 4 seconds to view the page before surfacing install suggestion
        initialTimer = setTimeout(() => {
          if (!isPwaBannerDismissed()) {
            setShowBanner(true);
          }
        }, 4000);
      } else if (getDeferredInstallPrompt()) {
        initialTimer = setTimeout(() => {
          if (!isPwaBannerDismissed()) {
            setShowBanner(true);
          }
        }, 0);
      }
    }

    return () => {
      if (initialTimer) clearTimeout(initialTimer);
      window.removeEventListener("arthax:open-pwa-install", handleExplicitOpen);
      window.removeEventListener("arthax:pwa-installable", handleInstallable);
      window.removeEventListener("arthax:pwa-installed", handleInstalled);
      window.removeEventListener("arthax:pwa-update-available", handleUpdateAvailable);
    };
  }, [isStandalone, isIos]);

  const handleInstallClick = useCallback(async () => {
    if (isIos) {
      setShowInstallModal(true);
      return;
    }

    const promptEvent = getDeferredInstallPrompt();
    if (!promptEvent) {
      setShowInstallModal(true);
      return;
    }

    try {
      await promptEvent.prompt();
      const choiceResult = await promptEvent.userChoice;
      clearDeferredInstallPrompt();
      setShowBanner(false);
      if (choiceResult?.outcome === "accepted") {
        setInstalledViaEvent(true);
        window.dispatchEvent(new CustomEvent("arthax:pwa-installed"));
      } else {
        // User canceled native install prompt; do not show the auto-popup again
        persistPwaBannerDismissed();
      }
    } catch {
      clearDeferredInstallPrompt();
      setShowBanner(false);
      setShowInstallModal(true);
    }
  }, [isIos]);

  const handleDismiss = useCallback(() => {
    setShowBanner(false);
    setShowInstallModal(false);
    persistPwaBannerDismissed();
  }, []);

  if ((isInstalled || (!showBanner && !showInstallModal)) && !showUpdateBanner) {
    return null;
  }

  return (
    <>
      {/* 1. Mobile PWA Install Floating Toast/Banner */}
      {!isInstalled && showBanner && !showInstallModal && (
        <aside
          aria-label="Install ArthaX Mobile App"
          className="above-mobile-dock fixed left-3 right-3 md:left-auto md:right-6 md:w-96 z-50 rounded-2xl border p-4 shadow-xl animate-in slide-in-from-bottom duration-300 transition-[transform,opacity] select-none"
          style={{
            backgroundColor: "var(--app-card-elevated)",
            borderColor: "var(--app-border)",
            color: "var(--app-fg)",
          }}
        >
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center flex-shrink-0">
              <Logo size={24} showText={false} />
            </div>

            <div className="flex-1 min-w-0 pr-1">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-bold text-[var(--app-fg)] tracking-tight">arthaX App</span>
              </div>
              <p className="text-[11px] text-[var(--app-muted)] mt-0.5 line-clamp-2 leading-relaxed">
                Install to Home Screen for fullscreen view and quick access.
              </p>
            </div>

            <button
              type="button"
              onClick={handleDismiss}
              className="w-9 h-9 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] flex items-center justify-center cursor-pointer transition-colors -mr-1 -mt-1"
              aria-label="Dismiss banner"
            >
              <X aria-hidden="true" size={14} />
            </button>
          </div>

          <div className="flex items-center gap-2 mt-3 pt-2.5 border-t border-[var(--app-border-subtle)]">
            <button
              type="button"
              onClick={handleDismiss}
              className="min-h-10 px-3 py-1.5 rounded-xl text-xs font-medium text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer transition-colors"
            >
              Not now
            </button>
            <button
              type="button"
              onClick={handleInstallClick}
              className="min-h-10 flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-fg)] cursor-pointer transition-all active:scale-95"
            >
              <Download aria-hidden="true" size={13} />
              <span>{isIos ? "Add to Home Screen" : "Install App"}</span>
            </button>
          </div>
        </aside>
      )}

      {/* 2. Manual Step-by-Step Install Instructions Modal (iOS Safari or browser fallback) */}
      {showInstallModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={installModalTitleId}
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-xs animate-in fade-in duration-200"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowInstallModal(false);
          }}
        >
          <div
            className="w-full max-w-sm rounded-3xl border p-5 shadow-2xl relative select-none animate-in slide-in-from-bottom duration-200"
            style={{
              backgroundColor: "var(--app-card-elevated)",
              borderColor: "var(--app-border)",
              color: "var(--app-fg)",
            }}
          >
            <button
              type="button"
              onClick={() => setShowInstallModal(false)}
              className="absolute top-3 right-3 w-9 h-9 rounded-full border border-[var(--app-border)] flex items-center justify-center text-[var(--app-fg)] hover:bg-[var(--app-card-hover)] cursor-pointer"
              aria-label="Close dialog"
            >
              <X aria-hidden="true" size={14} />
            </button>

            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center">
                <Logo size={28} showText={false} />
              </div>
              <div>
                <h3 id={installModalTitleId} className="text-base font-bold tracking-tight">
                  {isIos ? "Install ArthaX on iOS" : "Install ArthaX Web App"}
                </h3>
                <p className="text-xs text-[var(--app-muted)]">
                  {isIos ? "Add to Home Screen in 2 steps" : "Install from your browser in 2 steps"}
                </p>
              </div>
            </div>

            {isIos ? (
              <div className="space-y-3 my-4">
                <div className="flex items-start gap-3 p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                  <div className="w-7 h-7 rounded-lg bg-sky-500/15 text-sky-400 flex items-center justify-center flex-shrink-0 mt-0.5">
                    <Share size={15} />
                  </div>
                  <div>
                    <div className="text-xs font-bold">1. Tap the Share button</div>
                    <div className="text-[11px] text-[var(--app-muted)] mt-0.5">
                      Found at the bottom toolbar of Safari on iPhone (or top right on iPad).
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-3 p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                  <div className="w-7 h-7 rounded-lg bg-emerald-500/15 text-emerald-400 flex items-center justify-center flex-shrink-0 mt-0.5">
                    <PlusSquare size={15} />
                  </div>
                  <div>
                    <div className="text-xs font-bold">2. Tap &quot;Add to Home Screen&quot;</div>
                    <div className="text-[11px] text-[var(--app-muted)] mt-0.5">
                      Scroll down the share sheet and select the Add to Home Screen option.
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-3 my-4">
                <div className="flex items-start gap-3 p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                  <div className="w-7 h-7 rounded-lg bg-sky-500/15 text-sky-400 flex items-center justify-center flex-shrink-0 mt-0.5">
                    <MonitorSmartphone size={15} />
                  </div>
                  <div>
                    <div className="text-xs font-bold">1. Open browser install menu</div>
                    <div className="text-[11px] text-[var(--app-muted)] mt-0.5">
                      Click the install icon in the address bar or open your browser&apos;s menu (&#8942;).
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-3 p-3 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
                  <div className="w-7 h-7 rounded-lg bg-emerald-500/15 text-emerald-400 flex items-center justify-center flex-shrink-0 mt-0.5">
                    <Download size={15} />
                  </div>
                  <div>
                    <div className="text-xs font-bold">2. Select &quot;Install ArthaX&quot;</div>
                    <div className="text-[11px] text-[var(--app-muted)] mt-0.5">
                      Choose Install app or Add to Home Screen to launch ArthaX in standalone mode.
                    </div>
                  </div>
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowInstallModal(false)}
              className="w-full min-h-11 py-2.5 rounded-xl text-xs font-bold bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-fg)] cursor-pointer transition-all active:scale-95"
            >
              Got it, let&apos;s go
            </button>
          </div>
        </div>
      )}

      {showUpdateBanner && (
        <div
          role="status"
          aria-live="polite"
          className="above-mobile-dock fixed right-4 z-50 max-w-sm w-[calc(100vw-2rem)] rounded-2xl border p-3.5 shadow-2xl flex items-center justify-between gap-3 animate-in fade-in slide-in-from-bottom-4 duration-200 backdrop-blur-xl"
          style={{
            backgroundColor: "var(--app-card-elevated)",
            borderColor: "var(--app-border)",
            color: "var(--app-fg)",
          }}
        >
          <div className="min-w-0">
            <div className="text-xs font-bold">New ArthaX Update Ready</div>
            <div className="text-[11px] text-[var(--app-muted)] mt-0.5">
              Reload cleanly to activate the latest build and precision fixes.
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowUpdateBanner(false)}
              className="px-2 py-1.5 rounded-lg text-[11px] font-medium text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer"
            >
              Later
            </button>
            <button
              type="button"
              onClick={() => {
                setShowUpdateBanner(false);
                window.dispatchEvent(new CustomEvent("arthax:apply-pwa-update"));
              }}
              className="min-h-9 px-3 py-1.5 rounded-xl text-xs font-bold bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-fg)] cursor-pointer active:scale-95"
            >
              Update Now
            </button>
          </div>
        </div>
      )}
    </>
  );
}
