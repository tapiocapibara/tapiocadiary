import type { SupabaseClient } from '@supabase/supabase-js';
import { MEDIA_BUCKET } from './supabaseClient';
import type { MediaKind, RemoteMediaDescriptor, SyncQueueItem } from './types';

// Separate lightweight IndexedDB so we NEVER mutate the schema/version of the existing 'its-me' database.
const CACHE_DB_NAME = 'its-me-sync-cache';
const CACHE_DB_VER = 1;

let cacheDbPromise: Promise<IDBDatabase> | null = null;

function openCacheDb(): Promise<IDBDatabase> {
  if (cacheDbPromise) return cacheDbPromise;
  cacheDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('blobs')) {
        db.createObjectStore('blobs'); // key: storagePath or hash, value: Blob
      }
      if (!db.objectStoreNames.contains('uploaded')) {
        db.createObjectStore('uploaded'); // key: `${userId}:${hash}`, value: RemoteMediaDescriptor
      }
      if (!db.objectStoreNames.contains('queue')) {
        db.createObjectStore('queue', { keyPath: 'opKey' });
      }
      if (!db.objectStoreNames.contains('state')) {
        db.createObjectStore('state'); // arbitrary sync metadata keys
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return cacheDbPromise;
}

async function cacheRun<T>(
  store: 'blobs' | 'uploaded' | 'queue' | 'state',
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// --- Sync State helpers ---
export const getSyncMeta = async <T = unknown>(key: string): Promise<T | undefined> => {
  try {
    return (await cacheRun<T | undefined>('state', 'readonly', (s) => s.get(key))) as T | undefined;
  } catch {
    return undefined;
  }
};

export const setSyncMeta = async (key: string, val: unknown): Promise<void> => {
  try {
    await cacheRun('state', 'readwrite', (s) => s.put(val, key));
  } catch {
    // ignore cache write errors
  }
};

// --- Offline Queue helpers ---
export const getQueueAll = async (userId?: string): Promise<SyncQueueItem[]> => {
  try {
    const all = (await cacheRun<SyncQueueItem[]>('queue', 'readonly', (s) => s.getAll())) || [];
    return (userId ? all.filter((q) => q.userId === userId) : all).sort(
      (a, b) => a.clientTs - b.clientTs
    );
  } catch {
    return [];
  }
};

export const putQueueItem = async (item: SyncQueueItem): Promise<void> => {
  await cacheRun('queue', 'readwrite', (s) => s.put(item));
};

export const deleteQueueItem = async (opKey: string): Promise<void> => {
  await cacheRun('queue', 'readwrite', (s) => s.delete(opKey));
};

// --- Blob hashing (SHA-256) for deduplication across migrations, retries & edits ---
const blobHashMemo = new WeakMap<Blob, string>();

export async function computeBlobHash(blob: Blob): Promise<string> {
  const cached = blobHashMemo.get(blob);
  if (cached) return cached;

  let hex = '';
  try {
    const buf = await blob.arrayBuffer();
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const digest = await crypto.subtle.digest('SHA-256', buf);
      hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } else {
      // Deterministic FNV-1a fallback if subtle crypto is unavailable
      const bytes = new Uint8Array(buf);
      let h1 = 0x811c9dc5;
      let h2 = 0x01000193;
      const step = Math.max(1, Math.floor(bytes.length / 4096));
      for (let i = 0; i < bytes.length; i += step) {
        h1 ^= bytes[i];
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= bytes[bytes.length - 1 - i];
        h2 = Math.imul(h2, 0x85ebca6b);
      }
      hex =
        (h1 >>> 0).toString(16).padStart(8, '0') +
        (h2 >>> 0).toString(16).padStart(8, '0') +
        bytes.length.toString(16).padStart(8, '0');
    }
  } catch {
    hex = `${blob.size}-${(blob.type || 'bin').replace(/[^a-z0-9]/gi, '')}-${Date.now().toString(36)}`;
  }

  blobHashMemo.set(blob, hex);
  return hex;
}

function extFromBlob(blob: Blob, fallbackName?: string): string {
  const mime = (blob.type || '').toLowerCase();
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/heic': 'heic',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'audio/webm': 'webm',
    'audio/mp4': 'm4a',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/wav': 'wav',
  };
  if (map[mime]) return map[mime];
  if (fallbackName) {
    const m = /\.([a-z0-9]{1,5})$/i.exec(fallbackName);
    if (m) return m[1].toLowerCase();
  }
  return 'bin';
}

function safeFileName(raw?: string): string | undefined {
  if (!raw) return undefined;
  return raw.replace(/[^\p{L}\p{N}._\- ]/gu, '_').slice(0, 80);
}

export async function uploadMediaBlob(
  sb: SupabaseClient,
  userId: string,
  blob: Blob,
  folder: 'media' | 'profile' | 'highlights' | 'icons' | 'wallpaper' | 'presets',
  kind?: MediaKind
): Promise<RemoteMediaDescriptor> {
  const hash = await computeBlobHash(blob);
  const uploadKey = `${userId}:${hash}`;

  // Reuse descriptor if already confirmed uploaded in this account
  try {
    const existing = await cacheRun<RemoteMediaDescriptor | undefined>(
      'uploaded',
      'readonly',
      (s) => s.get(uploadKey)
    );
    if (existing && existing.path && existing.path.startsWith(`${userId}/`)) {
      return kind ? { ...existing, type: kind } : existing;
    }
  } catch {
    // ignore cache miss
  }

  const origName = blob instanceof File ? safeFileName(blob.name) : undefined;
  const ext = extFromBlob(blob, origName);
  const path = `${userId}/${folder}/${hash}.${ext}`;
  const mime = blob.type || (kind === 'image' ? 'image/jpeg' : kind === 'video' ? 'video/mp4' : kind === 'audio' ? 'audio/webm' : 'application/octet-stream');

  const { error } = await sb.storage.from(MEDIA_BUCKET).upload(path, blob, {
    contentType: mime,
    upsert: false,
    cacheControl: '31536000',
  });

  if (error) {
    const msg = String(error.message || '').toLowerCase();
    const status = (error as { statusCode?: string | number }).statusCode;
    // Duplicate content-addressed object is safe and idempotent
    const isAlreadyExists =
      status === 409 ||
      status === '409' ||
      msg.includes('already exists') ||
      msg.includes('duplicate');
    if (!isAlreadyExists) {
      throw new Error(`Media upload failed: ${error.message}`);
    }
  }

  const desc: RemoteMediaDescriptor = {
    ...(kind ? { type: kind } : {}),
    path,
    mime,
    size: blob.size,
    ...(origName ? { name: origName } : {}),
    hash,
  };

  try {
    await cacheRun('uploaded', 'readwrite', (s) => s.put(desc, uploadKey));
    await cacheRun('blobs', 'readwrite', (s) => s.put(blob, path));
  } catch {
    // non-fatal cache error
  }

  return desc;
}

export async function downloadMediaBlob(
  sb: SupabaseClient,
  userId: string,
  desc: RemoteMediaDescriptor | null | undefined
): Promise<Blob | null> {
  if (!desc || !desc.path) return null;
  // Enforce user-prefix check client-side too (RLS enforces server-side)
  if (!desc.path.startsWith(`${userId}/`)) return null;

  // Check local blob cache first
  try {
    const cached = await cacheRun<Blob | undefined>('blobs', 'readonly', (s) =>
      s.get(desc.path)
    );
    if (cached instanceof Blob) return cached;
  } catch {
    // proceed to download
  }

  const { data, error } = await sb.storage.from(MEDIA_BUCKET).download(desc.path);
  if (error || !data) {
    console.warn('Could not download media object:', desc.path, error?.message);
    return null;
  }

  const blob = data.type ? data : new Blob([data], { type: desc.mime || 'application/octet-stream' });
  try {
    await cacheRun('blobs', 'readwrite', (s) => s.put(blob, desc.path));
    await cacheRun('uploaded', 'readwrite', (s) => s.put(desc, `${userId}:${desc.hash}`));
  } catch {
    // non-fatal
  }

  return blob;
}
