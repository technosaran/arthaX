"use client";

import React, { createContext, useContext, useEffect, useState } from "react";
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

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [theme, setThemeState] = useState<ThemeMode>("dark");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const saved = localStorage.getItem("arthax_theme");
    if (saved === "light" || saved === "dark") {
      setThemeState(saved);
    }
  }, []);

  // Apply theme to DOM atomically without mid-transition contrast flicker
  const applyThemeToDOM = (t: ThemeMode) => {
    const root = document.documentElement;
    root.classList.add("theme-switching");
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

    // Flush styles synchronously, then re-enable transitions on the next animation frame
    void root.offsetHeight;
    requestAnimationFrame(() => {
      root.classList.remove("theme-switching");
    });
  };

  useEffect(() => {
    applyThemeToDOM(theme);
  }, [theme]);

  // Fetch theme directly from Supabase database when user logs in
  useEffect(() => {
    if (!user) {
      setLoading(false);
      return;
    }

    const supabase = createClient();

    const fetchTheme = async () => {
      try {
        const { data } = await supabase
          .from("user_settings")
          .select("theme")
          .eq("id", user.id)
          .maybeSingle();

        if (data?.theme && (data.theme === "light" || data.theme === "dark")) {
          setThemeState(data.theme);
          applyThemeToDOM(data.theme);
          localStorage.setItem("arthax_theme", data.theme);
        } else if (data?.theme === "ultra") {
          // Normalize legacy ultra theme to dark
          setThemeState("dark");
          applyThemeToDOM("dark");
          localStorage.setItem("arthax_theme", "dark");
          supabase.from("user_settings").update({ theme: "dark" }).eq("id", user.id).then();
        }
      } catch (err) {
        console.warn("Failed to load user theme from Supabase:", err);
      } finally {
        setLoading(false);
      }
    };

    fetchTheme();

    // Cross-device Realtime channel for user theme
    const channel = supabase
      .channel(`realtime-theme-${user.id}`)
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "user_settings",
          filter: `id=eq.${user.id}`,
        },
        (payload: any) => {
          const newTheme = payload.new?.theme;
          if (newTheme && (newTheme === "light" || newTheme === "dark")) {
            setThemeState(newTheme);
            applyThemeToDOM(newTheme);
            localStorage.setItem("arthax_theme", newTheme);
          } else if (newTheme === "ultra") {
            setThemeState("dark");
            applyThemeToDOM("dark");
            localStorage.setItem("arthax_theme", "dark");
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [user]);

  // Save theme directly to Supabase database (broadcasts to all other devices)
  const setTheme = async (newTheme: ThemeMode) => {
    setThemeState(newTheme);
    applyThemeToDOM(newTheme);
    localStorage.setItem("arthax_theme", newTheme);

    if (user) {
      try {
        const supabase = createClient();
        await supabase
          .from("user_settings")
          .upsert({
            id: user.id,
            theme: newTheme,
            updated_at: new Date().toISOString(),
          });
      } catch (err) {
        console.warn("Failed to save theme to Supabase:", err);
      }
    }
  };

  return (
    <ThemeContext.Provider value={{ theme, setTheme, loading }}>
      {children}
    </ThemeContext.Provider>
  );
}

export const useTheme = () => useContext(ThemeContext);
