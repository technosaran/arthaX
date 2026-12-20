"use client";

import { useEffect } from "react";

export default function ServiceWorkerRegister() {
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }

    if (process.env.NODE_ENV !== "production") {
      void navigator.serviceWorker.getRegistrations().then((registrations) => {
        registrations.forEach((registration) => {
          void registration.unregister();
        });
      });
      if ("caches" in window) {
        void caches.keys().then((keys) => {
          keys
            .filter((key) => key.startsWith("arthax-pwa-"))
            .forEach((key) => {
              void caches.delete(key);
            });
        });
      }
      return;
    }

    let waitingWorker: ServiceWorker | null = null;
    let refreshing = false;

    const notifyUpdateReady = (worker: ServiceWorker | null) => {
      if (!worker) return;
      waitingWorker = worker;
      window.dispatchEvent(new CustomEvent("arthax:pwa-update-available"));
    };

    const handleControllerChange = () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    };

    const handleApplyUpdate = () => {
      if (waitingWorker) {
        waitingWorker.postMessage({ type: "SKIP_WAITING" });
      }
    };

    const handleLoad = () => {
      navigator.serviceWorker
        .register("/sw.js")
        .then((registration) => {
          if (registration.waiting && navigator.serviceWorker.controller) {
            notifyUpdateReady(registration.waiting);
          }

          registration.addEventListener("updatefound", () => {
            const installingWorker = registration.installing;
            if (!installingWorker) return;
            installingWorker.addEventListener("statechange", () => {
              if (
                installingWorker.state === "installed" &&
                navigator.serviceWorker.controller
              ) {
                notifyUpdateReady(installingWorker);
              }
            });
          });
        })
        .catch((error) => {
          if (process.env.NODE_ENV === "development") {
            console.log("[PWA] Service Worker registration note:", error);
          }
        });
    };

    if (document.readyState === "complete") {
      handleLoad();
    } else {
      window.addEventListener("load", handleLoad);
    }
    window.addEventListener("arthax:apply-pwa-update", handleApplyUpdate);
    navigator.serviceWorker.addEventListener("controllerchange", handleControllerChange);

    type PwaWindow = Window & { deferredPrompt?: Event | null };

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      (window as PwaWindow).deferredPrompt = e;
      window.dispatchEvent(new CustomEvent("arthax:pwa-installable"));
    };

    const handleAppInstalled = () => {
      (window as PwaWindow).deferredPrompt = null;
      window.dispatchEvent(new CustomEvent("arthax:pwa-installed"));
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);

    return () => {
      window.removeEventListener("load", handleLoad);
      window.removeEventListener("arthax:apply-pwa-update", handleApplyUpdate);
      navigator.serviceWorker.removeEventListener("controllerchange", handleControllerChange);
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, []);

  return null;
}
