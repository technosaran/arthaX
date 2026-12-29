import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { User, Session } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as WebBrowser from 'expo-web-browser';
import { supabase } from '../api/supabase';

// Complete WebBrowser auth session on redirect
WebBrowser.maybeCompleteAuthSession();

interface AuthContextType {
  user: User | null;
  session: Session | null;
  isLoading: boolean;
  isDemoUser: boolean;
  sessionExpiredNotice: string | null;
  clearSessionExpiredNotice: () => void;
  refreshSession: () => Promise<{ recovered: boolean; error?: string }>;
  signInWithEmail: (email: string, pass: string) => Promise<{ error?: string }>;
  signUpWithEmail: (email: string, pass: string, name?: string) => Promise<{ error?: string }>;
  signInWithGoogle: () => Promise<{ error?: string }>;
  enterDemoMode: () => void;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  session: null,
  isLoading: true,
  isDemoUser: false,
  sessionExpiredNotice: null,
  clearSessionExpiredNotice: () => {},
  refreshSession: async () => ({ recovered: false }),
  signInWithEmail: async () => ({}),
  signUpWithEmail: async () => ({}),
  signInWithGoogle: async () => ({}),
  enterDemoMode: () => {},
  signOut: async () => {},
});

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isDemoUser, setIsDemoUser] = useState(false);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState<string | null>(null);
  const manualSignOutRef = useRef(false);
  const hadActiveUserRef = useRef(false);

  useEffect(() => {
    // Check demo mode state first
    AsyncStorage.getItem('@arthax_demo_mode')
      .then((isDemo) => {
        if (isDemo === 'true') {
          setIsDemoUser(true);
        }
      })
      .catch(() => {});

    // Check active Supabase session
    supabase.auth
      .getSession()
      .then(({ data: { session: initialSession }, error }) => {
        if (error) {
          setSessionExpiredNotice('Unable to restore previous session. Please sign in again.');
        }
        setSession(initialSession);
        setUser(initialSession?.user ?? null);
        hadActiveUserRef.current = Boolean(initialSession?.user);
        setIsLoading(false);
      })
      .catch(() => {
        setIsLoading(false);
      });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, nextSession) => {
      setSession(nextSession);
      setUser(nextSession?.user ?? null);
      if (nextSession?.user) {
        hadActiveUserRef.current = true;
        manualSignOutRef.current = false;
        setSessionExpiredNotice(null);
        setIsDemoUser(false);
        AsyncStorage.removeItem('@arthax_demo_mode').catch(() => {});
      } else if (event === 'SIGNED_OUT') {
        if (hadActiveUserRef.current && !manualSignOutRef.current) {
          setSessionExpiredNotice('Your session expired. Sign in again to resume live sync.');
        }
        hadActiveUserRef.current = false;
        manualSignOutRef.current = false;
      }
      setIsLoading(false);
    });

    // Manage Supabase token auto-refresh across React Native foreground/background transitions
    const authApi = supabase.auth as unknown as {
      startAutoRefresh?: () => void;
      stopAutoRefresh?: () => void;
    };
    if (typeof authApi.startAutoRefresh === 'function') {
      authApi.startAutoRefresh();
    }
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        if (typeof authApi.startAutoRefresh === 'function') {
          authApi.startAutoRefresh();
        }
        supabase.auth.getSession().then(({ data: { session: activeSession }, error }) => {
          if (error) {
            setSessionExpiredNotice('Session refresh failed. Please re-authenticate.');
            return;
          }
          if (activeSession) {
            setSession(activeSession);
            setUser(activeSession.user);
            setSessionExpiredNotice(null);
          }
        }).catch(() => {});
      } else if (typeof authApi.stopAutoRefresh === 'function') {
        authApi.stopAutoRefresh();
      }
    });

    return () => {
      subscription.unsubscribe();
      appStateSub.remove();
      if (typeof authApi.stopAutoRefresh === 'function') {
        authApi.stopAutoRefresh();
      }
    };
  }, []);

  const clearSessionExpiredNotice = useCallback(() => {
    setSessionExpiredNotice(null);
  }, []);

  const refreshSession = useCallback(async (): Promise<{ recovered: boolean; error?: string }> => {
    try {
      const { data, error } = await supabase.auth.refreshSession();
      if (error || !data?.session) {
        const msg = error?.message || 'Session expired. Please sign in again.';
        setSessionExpiredNotice(msg);
        return { recovered: false, error: msg };
      }
      setSession(data.session);
      setUser(data.session.user ?? null);
      hadActiveUserRef.current = Boolean(data.session.user);
      setSessionExpiredNotice(null);
      return { recovered: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to refresh session.';
      setSessionExpiredNotice(msg);
      return { recovered: false, error: msg };
    }
  }, []);

  const signInWithEmail = useCallback(async (email: string, pass: string) => {
    setIsLoading(true);
    const { error } = await supabase.auth.signInWithPassword({
      email,
      password: pass,
    });
    setIsLoading(false);
    if (error) return { error: error.message };
    setSessionExpiredNotice(null);
    setIsDemoUser(false);
    await AsyncStorage.removeItem('@arthax_demo_mode');
    return {};
  }, []);

  const signUpWithEmail = useCallback(async (email: string, pass: string, name?: string) => {
    setIsLoading(true);
    const { error } = await supabase.auth.signUp({
      email,
      password: pass,
      options: {
        data: { full_name: name || email.split('@')[0] },
      },
    });
    setIsLoading(false);
    if (error) return { error: error.message };
    return {};
  }, []);

  const signInWithGoogle = useCallback(async () => {
    try {
      setIsLoading(true);
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: 'arthax://auth/callback',
          skipBrowserRedirect: true,
          scopes: 'email profile openid',
        },
      });

      if (error) {
        setIsLoading(false);
        return { error: error.message };
      }

      if (data?.url) {
        const result = await WebBrowser.openAuthSessionAsync(data.url, 'arthax://auth/callback');
        if (result.type === 'success' && result.url) {
          const urlObj = new URL(result.url);
          const hashParams = new URLSearchParams(urlObj.hash.replace(/^#/, ''));
          const queryParams = new URLSearchParams(urlObj.search);

          const oauthErr =
            hashParams.get('error_description') ||
            hashParams.get('error') ||
            queryParams.get('error_description') ||
            queryParams.get('error');
          if (oauthErr) {
            setIsLoading(false);
            return { error: oauthErr };
          }

          const code = queryParams.get('code');
          const accessToken = hashParams.get('access_token') || queryParams.get('access_token');
          const refreshToken = hashParams.get('refresh_token') || queryParams.get('refresh_token');

          if (code) {
            const { error: exchangeErr } = await supabase.auth.exchangeCodeForSession(code);
            if (exchangeErr) {
              setIsLoading(false);
              return { error: exchangeErr.message };
            }
            setSessionExpiredNotice(null);
            setIsDemoUser(false);
            await AsyncStorage.removeItem('@arthax_demo_mode').catch(() => {});
          } else if (accessToken && refreshToken) {
            const { error: setSessionErr } = await supabase.auth.setSession({
              access_token: accessToken,
              refresh_token: refreshToken,
            });
            if (setSessionErr) {
              setIsLoading(false);
              return { error: setSessionErr.message };
            }
            setSessionExpiredNotice(null);
            setIsDemoUser(false);
            await AsyncStorage.removeItem('@arthax_demo_mode').catch(() => {});
          }
        }
      }
      setIsLoading(false);
      return {};
    } catch (err: any) {
      setIsLoading(false);
      return { error: err.message || 'Google sign-in was interrupted.' };
    }
  }, []);

  const enterDemoMode = useCallback(() => {
    setSessionExpiredNotice(null);
    setIsDemoUser(true);
    AsyncStorage.setItem('@arthax_demo_mode', 'true');
  }, []);

  const signOut = useCallback(async () => {
    manualSignOutRef.current = true;
    setSessionExpiredNotice(null);
    await AsyncStorage.removeItem('@arthax_demo_mode');
    setIsDemoUser(false);
    await supabase.auth.signOut();
  }, []);

  const contextValue = useMemo<AuthContextType>(
    () => ({
      user,
      session,
      isLoading,
      isDemoUser,
      sessionExpiredNotice,
      clearSessionExpiredNotice,
      refreshSession,
      signInWithEmail,
      signUpWithEmail,
      signInWithGoogle,
      enterDemoMode,
      signOut,
    }),
    [
      user,
      session,
      isLoading,
      isDemoUser,
      sessionExpiredNotice,
      clearSessionExpiredNotice,
      refreshSession,
      signInWithEmail,
      signUpWithEmail,
      signInWithGoogle,
      enterDemoMode,
      signOut,
    ]
  );

  return (
    <AuthContext.Provider value={contextValue}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
