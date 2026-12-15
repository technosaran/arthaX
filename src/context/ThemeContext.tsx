"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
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

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const { user, profile, loading: authLoading, updateProfileLocally } = useAuth();
  const [theme, setThemeState] = useState<ThemeMode>("dark");
  const hasMountedRef = useRef(false);

  // Sync initial theme from localStorage without forcing a layout reflow
  useEffect(() => {
    if (typeof window === "undefined") return;
    const saved = localStorage.getItem("arthax_theme");
    if (saved === "light" || saved === "dark") {
      setThemeState(saved);
      applyThemeToDOM(saved, false);
    }
    hasMountedRef.current = true;
  }, []);

  // Reuse AuthContext's user_settings profile & Realtime channel instead of duplicating DB queries & WebSockets
  useEffect(() => {
    const profileTheme = profile?.theme;
    if (profileTheme === "light" || profileTheme === "dark") {
      setThemeState(profileTheme);
      applyThemeToDOM(profileTheme, hasMountedRef.current);
      try {
        localStorage.setItem("arthax_theme", profileTheme);
      } catch {}
    }
  }, [profile?.theme]);

  const setTheme = useCallback(
    async (newTheme: ThemeMode) => {
      setThemeState(newTheme);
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
