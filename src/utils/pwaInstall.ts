export const PWA_DISMISSED_KEY = "arthax_pwa_dismissed";
export const PWA_DISMISSED_AT_KEY = "arthax_pwa_dismissed_at";

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void> | void;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform?: string }>;
}

interface PwaWindow extends Window {
  deferredPrompt?: BeforeInstallPromptEvent | null;
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (window.navigator as { standalone?: boolean }).standalone === true ||
    document.referrer.includes("android-app://")
  );
}

export function isIosSafariBrowser(): boolean {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent.toLowerCase();
  const isIosDevice = /iphone|ipad|ipod/.test(ua);
  return isIosDevice && ua.includes("safari") && !ua.includes("crios") && !ua.includes("fxios");
}

/**
 * Returns true once the user has dismissed or canceled the PWA install popup.
 * Checks both the current permanent flag and the legacy timestamp key so prior
 * dismissals remain honored.
 */
export function isPwaBannerDismissed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return Boolean(
      window.localStorage.getItem(PWA_DISMISSED_KEY) ||
        window.localStorage.getItem(PWA_DISMISSED_AT_KEY)
    );
  } catch {
    return false;
  }
}

export function persistPwaBannerDismissed(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PWA_DISMISSED_KEY, "true");
    window.localStorage.setItem(PWA_DISMISSED_AT_KEY, Date.now().toString());
  } catch {
    // Ignore storage quota or private-browsing errors
  }
}

export function getDeferredInstallPrompt(): BeforeInstallPromptEvent | null {
  if (typeof window === "undefined") return null;
  return (window as PwaWindow).deferredPrompt ?? null;
}

export function clearDeferredInstallPrompt(): void {
  if (typeof window === "undefined") return;
  (window as PwaWindow).deferredPrompt = null;
}

export type PwaInstallOutcome = "accepted" | "dismissed" | "instructions";

/**
 * Triggers the native browser PWA install prompt when available, or emits
 * `arthax:open-pwa-install` to display manual install instructions.
 */
export async function triggerPwaInstallPrompt(): Promise<PwaInstallOutcome> {
  if (typeof window === "undefined") return "instructions";
  const promptEvent = getDeferredInstallPrompt();
  if (!promptEvent) {
    window.dispatchEvent(new CustomEvent("arthax:open-pwa-install"));
    return "instructions";
  }

  try {
    await promptEvent.prompt();
    const choiceResult = await promptEvent.userChoice;
    clearDeferredInstallPrompt();

    if (choiceResult?.outcome === "accepted") {
      window.dispatchEvent(new CustomEvent("arthax:pwa-installed"));
      return "accepted";
    }
    return "dismissed";
  } catch {
    clearDeferredInstallPrompt();
    window.dispatchEvent(new CustomEvent("arthax:open-pwa-install"));
    return "instructions";
  }
}
