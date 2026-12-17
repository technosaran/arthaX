"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { createClient } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";

export type ThemeMode = "light" | "dark";

interface ThemeContextType {
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => Promise<void>;
  loading: boolean;
}

const ThemeContext = createContext<ThemeContextType>({
  theme: "dark",
  setTheme: async () => {},
  loading: true,
});

function applyThemeToDOM(t: ThemeMode, suppressTransition: boolean) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const currentTheme = root.getAttribute("data-theme");
  if (currentTheme === t && root.classList.contains(t)) {
    return;
  }

  if (suppressTransition) {
    root.classList.add("theme-switching");
  }
  root.setAttribute("data-theme", t);
  root.style.colorScheme = t === "light" ? "light" : "dark";
  if (t === "light") {
    root.classList.remove("dark");
    root.classList.add("light");
  } else {
    root.classList.remove("light");
    root.classList.add("dark");
  }

  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.setAttribute("content", t === "light" ? "#f8fafc" : "#07080c");
  }

  if (suppressTransition) {
    requestAnimationFrame(() => {
      root.classList.remove("theme-switching");
    });
  }
}

function readLocalStorageTheme(): ThemeMode {
  if (typeof window === "undefined") return "dark";
  try {
    const saved = window.localStorage.getItem("arthax_theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {}
  return "dark";
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const { user, profile, loading: authLoading, updateProfileLocally } = useAuth();
  const subscribeNoop = useCallback(() => () => {}, []);
  const initialLocalTheme = useSyncExternalStore(subscribeNoop, readLocalStorageTheme, (): ThemeMode => "dark");
  const [manualTheme, setManualTheme] = useState<ThemeMode | null>(null);
  const [trackedProfileTheme, setTrackedProfileTheme] = useState<string | undefined>(profile?.theme);
  const theme: ThemeMode =
    manualTheme ??
    (profile?.theme === "light" || profile?.theme === "dark" ? profile.theme : initialLocalTheme);

  if (profile?.theme !== trackedProfileTheme) {
    setTrackedProfileTheme(profile?.theme);
    if (profile?.theme === "light" || profile?.theme === "dark") {
      setManualTheme(profile.theme);
    }
  }

  useEffect(() => {
    applyThemeToDOM(theme, false);
    if (profile?.theme === "light" || profile?.theme === "dark") {
      try {
        localStorage.setItem("arthax_theme", profile.theme);
      } catch {}
    }
  }, [theme, profile?.theme]);

  const setTheme = useCallback(
    async (newTheme: ThemeMode) => {
      setManualTheme(newTheme);
      applyThemeToDOM(newTheme, true);
      try {
        localStorage.setItem("arthax_theme", newTheme);
      } catch {}
      updateProfileLocally({ theme: newTheme });

      if (user) {
        try {
          const supabase = createClient();
          await supabase.from("user_settings").upsert({
            id: user.id,
            theme: newTheme,
            updated_at: new Date().toISOString(),
          });
        } catch (err) {
          console.warn("Failed to save theme to Supabase:", err);
        }
      }
    },
    [user, updateProfileLocally]
  );

  const contextValue = useMemo(
    () => ({ theme, setTheme, loading: authLoading }),
    [theme, setTheme, authLoading]
  );

  return (
    <ThemeContext.Provider value={contextValue}>
      {children}
    </ThemeContext.Provider>
  );
}

export const useTheme = () => useContext(ThemeContext);
