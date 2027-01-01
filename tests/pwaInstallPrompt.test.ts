import fs from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PWA_DISMISSED_AT_KEY,
  PWA_DISMISSED_KEY,
  isPwaBannerDismissed,
  persistPwaBannerDismissed,
  triggerPwaInstallPrompt,
} from "../src/utils/pwaInstall";

function createMockWindow() {
  const storage = new Map<string, string>();
  const dispatched: string[] = [];

  const mockWindow = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, val: string) => {
        storage.set(key, val);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    dispatchEvent: (event: Event) => {
      dispatched.push(event.type);
      return true;
    },
    matchMedia: () => ({ matches: false }),
    navigator: { userAgent: "Mozilla/5.0" },
    deferredPrompt: null as unknown,
  };

  return { mockWindow, storage, dispatched };
}

describe("PWA Install Prompt & Settings Integration", () => {
  beforeEach(() => {
    vi.stubGlobal("CustomEvent", class {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("remembers dismissal permanently once canceled or dismissed", () => {
    const { mockWindow } = createMockWindow();
    vi.stubGlobal("window", mockWindow);

    expect(isPwaBannerDismissed()).toBe(false);
    persistPwaBannerDismissed();
    expect(isPwaBannerDismissed()).toBe(true);
    expect(mockWindow.localStorage.getItem(PWA_DISMISSED_KEY)).toBe("true");
  });

  it("honors legacy dismissal timestamps so previously canceled users are not re-prompted", () => {
    const { mockWindow, storage } = createMockWindow();
    // Simulate an old timestamp (>7 days ago) from prior behavior
    storage.set(PWA_DISMISSED_AT_KEY, String(Date.now() - 30 * 24 * 60 * 60 * 1000));
    vi.stubGlobal("window", mockWindow);

    expect(isPwaBannerDismissed()).toBe(true);
  });

  it("dispatches open-pwa-install instructions event when native deferredPrompt is absent", async () => {
    const { mockWindow, dispatched } = createMockWindow();
    vi.stubGlobal("window", mockWindow);

    const outcome = await triggerPwaInstallPrompt();
    expect(outcome).toBe("instructions");
    expect(dispatched).toContain("arthax:open-pwa-install");
  });

  it("invokes native deferredPrompt when present and emits pwa-installed on acceptance", async () => {
    const { mockWindow, dispatched } = createMockWindow();
    const promptSpy = vi.fn().mockResolvedValue(undefined);
    mockWindow.deferredPrompt = {
      prompt: promptSpy,
      userChoice: Promise.resolve({ outcome: "accepted" }),
    };
    vi.stubGlobal("window", mockWindow);

    const outcome = await triggerPwaInstallPrompt();
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(outcome).toBe("accepted");
    expect(mockWindow.deferredPrompt).toBeNull();
    expect(dispatched).toContain("arthax:pwa-installed");
  });

  it("handles native prompt cancellation cleanly without emitting pwa-installed", async () => {
    const { mockWindow, dispatched } = createMockWindow();
    mockWindow.deferredPrompt = {
      prompt: vi.fn().mockResolvedValue(undefined),
      userChoice: Promise.resolve({ outcome: "dismissed" }),
    };
    vi.stubGlobal("window", mockWindow);

    const outcome = await triggerPwaInstallPrompt();
    expect(outcome).toBe("dismissed");
    expect(mockWindow.deferredPrompt).toBeNull();
    expect(dispatched).not.toContain("arthax:pwa-installed");
  });

  it("guards arthax:pwa-installable listener in PwaInstallPrompt and exposes install in SettingsSection", () => {
    const pwaPromptSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/pwa/PwaInstallPrompt.tsx"),
      "utf8"
    );
    const settingsSrc = `${fs.readFileSync(
      path.resolve(process.cwd(), "src/components/SettingsSection.tsx"),
      "utf8"
    )}\n${fs.readFileSync(
      path.resolve(process.cwd(), "src/components/settings/SettingsProfileTab.tsx"),
      "utf8"
    )}`;
    const settingsPwaCardSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/settings/SettingsPwaCard.tsx"),
      "utf8"
    );
    const topNavSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/TopNav.tsx"),
      "utf8"
    );

    expect(pwaPromptSrc).toContain("if (!isPwaBannerDismissed())");
    expect(pwaPromptSrc).toContain("persistPwaBannerDismissed()");
    expect(pwaPromptSrc).toContain("arthax:open-pwa-install");
    expect(settingsPwaCardSrc).toContain("ArthaX Web App");
    expect(settingsSrc).toContain("SettingsPwaCard");
    expect(settingsSrc).toContain("handleInstallPwaFromSettings");
    expect(topNavSrc).not.toContain("canInstallPwa");
    expect(topNavSrc).not.toContain("triggerPwaInstall");
  });
});
