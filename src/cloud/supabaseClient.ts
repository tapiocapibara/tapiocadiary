import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const DEVICE_KEY = 'its-me-device-id';

function isValidSupabaseUrl(raw: string): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    if (
      u.protocol === 'http:' &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const rawUrl = String(import.meta.env.VITE_SUPABASE_URL || '').trim();
const rawAnonKey = String(import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

// Guard against accidentally placing a service_role JWT or invalid URL in client config
function looksLikeServiceRoleKey(key: string): boolean {
  const parts = key.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    return payload?.role === 'service_role';
  } catch {
    return false;
  }
}

export const isSupabaseConfigured =
  isValidSupabaseUrl(rawUrl) &&
  rawAnonKey.length > 20 &&
  !looksLikeServiceRoleKey(rawAnonKey);

export const configWarning: string | null = looksLikeServiceRoleKey(rawAnonKey)
  ? 'Refused to initialize Supabase with a service_role key in client code. Use the public anon/publishable key.'
  : null;

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(rawUrl, rawAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        storageKey: 'its-me-supabase-auth',
      },
      realtime: {
        params: {
          eventsPerSecond: 10,
        },
      },
    })
  : null;

export const MEDIA_BUCKET = 'diary-media';

let cachedDeviceId = '';
export function getDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;
  try {
    const existing = localStorage.getItem(DEVICE_KEY);
    if (existing && existing.length >= 8) {
      cachedDeviceId = existing;
      return existing;
    }
  } catch {
    // ignore storage errors
  }
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  cachedDeviceId = id;
  try {
    localStorage.setItem(DEVICE_KEY, id);
  } catch {
    // ignore storage errors
  }
  return id;
}
