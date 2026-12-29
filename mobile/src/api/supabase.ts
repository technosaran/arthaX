import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@supabase/supabase-js';
import Constants from 'expo-constants';
import { validateMobileSupabaseConfig } from './envGuard';

const extra = (Constants.expoConfig?.extra as Record<string, string> | undefined) || {};

export const SUPABASE_URL: string =
  process.env.EXPO_PUBLIC_SUPABASE_URL ||
  extra.supabaseUrl ||
  (process.env.NODE_ENV === 'test' || process.env.VITEST ? 'https://example.supabase.co' : '');

export const SUPABASE_ANON_KEY: string =
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ||
  extra.supabaseAnonKey ||
  (process.env.NODE_ENV === 'test' || process.env.VITEST ? 'test-anon-key-placeholder' : '');

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  throw new Error(
    '[Supabase Mobile Config] Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_ANON_KEY environment configuration.'
  );
}

validateMobileSupabaseConfig({
  supabaseUrl: SUPABASE_URL,
  supabaseAnonKey: SUPABASE_ANON_KEY,
});

type SecureStoreModule = {
  getItemAsync: (key: string) => Promise<string | null>;
  setItemAsync: (key: string, value: string) => Promise<void>;
  deleteItemAsync: (key: string) => Promise<void>;
};

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
}

function getSecureStore(): SecureStoreModule | null {
  try {
    // Load expo-secure-store as the required production/device storage engine
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-secure-store') as Partial<SecureStoreModule>;
    if (
      mod &&
      typeof mod.getItemAsync === 'function' &&
      typeof mod.setItemAsync === 'function' &&
      typeof mod.deleteItemAsync === 'function'
    ) {
      return mod as SecureStoreModule;
    }
  } catch (err) {
    if (!isTestRuntime()) {
      throw new Error(
        `[Supabase Mobile Auth] expo-secure-store is required outside test runtimes: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
  if (!isTestRuntime()) {
    throw new Error('[Supabase Mobile Auth] expo-secure-store is required outside test runtimes.');
  }
  return null;
}

const SECURE_CHUNK_SIZE = 1800;
const CHUNK_META_SUFFIX = '__chunks';

const authStorageAdapter = {
  async getItem(key: string): Promise<string | null> {
    const ss = getSecureStore();
    if (ss) {
      const meta = await ss.getItemAsync(`${key}${CHUNK_META_SUFFIX}`);
      if (meta !== null) {
        const count = Number(meta);
        if (!Number.isInteger(count) || count <= 0) {
          return null;
        }
        const parts = await Promise.all(
          Array.from({ length: count }, (_, idx) => ss.getItemAsync(`${key}__chunk_${idx}`))
        );
        return parts.every((p) => typeof p === 'string') ? parts.join('') : null;
      }
      const direct = await ss.getItemAsync(key);
      if (direct !== null) return direct;
      // Migrate legacy plaintext AsyncStorage session into hardware SecureStore on first read
      const legacy = await AsyncStorage.getItem(key);
      if (legacy !== null) {
        await authStorageAdapter.setItem(key, legacy);
        await AsyncStorage.removeItem(key);
      }
      return legacy;
    }
    return AsyncStorage.getItem(key);
  },

  async setItem(key: string, value: string): Promise<void> {
    const ss = getSecureStore();
    if (ss) {
      const prevMeta = await ss.getItemAsync(`${key}${CHUNK_META_SUFFIX}`);
      const prevCount = Number(prevMeta || '0');
      const validPrevCount = Number.isInteger(prevCount) && prevCount > 0 ? prevCount : 0;

      if (value.length <= SECURE_CHUNK_SIZE) {
        await ss.setItemAsync(key, value);
        await Promise.all([
          ss.deleteItemAsync(`${key}${CHUNK_META_SUFFIX}`),
          ...Array.from({ length: validPrevCount }, (_, idx) =>
            ss.deleteItemAsync(`${key}__chunk_${idx}`)
          ),
        ]);
      } else {
        const chunks: string[] = [];
        for (let i = 0; i < value.length; i += SECURE_CHUNK_SIZE) {
          chunks.push(value.slice(i, i + SECURE_CHUNK_SIZE));
        }
        await Promise.all([
          ...chunks.map((chunk, idx) => ss.setItemAsync(`${key}__chunk_${idx}`, chunk)),
          ss.setItemAsync(`${key}${CHUNK_META_SUFFIX}`, String(chunks.length)),
          ss.deleteItemAsync(key),
          ...(validPrevCount > chunks.length
            ? Array.from({ length: validPrevCount - chunks.length }, (_, offset) =>
                ss.deleteItemAsync(`${key}__chunk_${chunks.length + offset}`)
              )
            : []),
        ]);
      }
      await AsyncStorage.removeItem(key).catch(() => {});
      return;
    }
    await AsyncStorage.setItem(key, value);
  },

  async removeItem(key: string): Promise<void> {
    const ss = getSecureStore();
    if (ss) {
      const meta = await ss.getItemAsync(`${key}${CHUNK_META_SUFFIX}`);
      const count = Number(meta || '0');
      await Promise.all([
        ss.deleteItemAsync(key),
        ss.deleteItemAsync(`${key}${CHUNK_META_SUFFIX}`),
        ...(Number.isInteger(count) && count > 0
          ? Array.from({ length: count }, (_, idx) => ss.deleteItemAsync(`${key}__chunk_${idx}`))
          : []),
      ]);
    }
    await AsyncStorage.removeItem(key).catch(() => {});
  },
};

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storage: authStorageAdapter,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
    flowType: 'pkce',
  },
});
