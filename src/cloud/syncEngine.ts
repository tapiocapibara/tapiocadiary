import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import {
  deleteQueueItem,
  downloadMediaBlob,
  getQueueAll,
  getSyncMeta,
  putQueueItem,
  setSyncMeta,
  uploadMediaBlob,
} from './mediaStore';
import { getDeviceId, isSupabaseConfigured, supabase } from './supabaseClient';
import type {
  ConflictStrategy,
  DiaryHostBridge,
  LocalDraft,
  LocalHighlight,
  LocalMediaItem,
  LocalPost,
  LocalPreset,
  LocalProfile,
  LocalWallpaper,
  MigrationSummary,
  QueueEntity,
  RemoteMediaDescriptor,
  SyncQueueItem,
  SyncStatus,
} from './types';

interface RemotePostRow {
  user_id: string;
  id: string;
  ts: number;
  text: string;
  mood: string;
  mc: string;
  tid: string | null;
  ord: number | null;
  media: RemoteMediaDescriptor[];
  client_ts: number;
  device_id: string | null;
  deleted_at: string | null;
  updated_at: string;
}

interface RemoteProfileRow {
  user_id: string;
  name: string;
  bio: string;
  avatar: RemoteMediaDescriptor | null;
  banner: RemoteMediaDescriptor | null;
  device_id: string | null;
  updated_at: string;
}

interface RemoteHighlightRow {
  user_id: string;
  id: string;
  title: string;
  cover: RemoteMediaDescriptor | null;
  items: RemoteMediaDescriptor[];
  sort_order: number;
  device_id: string | null;
  deleted_at: string | null;
  updated_at: string;
}

interface RemoteDraftRow {
  user_id: string;
  id: string;
  ts: number;
  text: string;
  mood: string;
  mc: string;
  media: RemoteMediaDescriptor[];
  extras: Array<{ text: string; media: RemoteMediaDescriptor[] }>;
  device_id: string | null;
  deleted_at: string | null;
  updated_at: string;
}

interface RemoteSettingsRow {
  user_id: string;
  theme: 'light' | 'dark';
  accent: string;
  lang: 'en' | 'th';
  mn: Record<string, string>;
  mcol: Record<string, string>;
  mi: Record<string, RemoteMediaDescriptor>;
  wallpaper: {
    media: RemoteMediaDescriptor;
    zoom: number;
    opacity: number;
    x: number;
    y: number;
  } | null;
  cust_active: string | null;
  device_id: string | null;
  updated_at: string;
}

interface RemotePresetRow {
  user_id: string;
  id: string;
  name: string;
  created: number;
  updated: number;
  data: {
    theme: 'light' | 'dark';
    accent: string;
    mcol: Record<string, string>;
    mn: Record<string, string>;
    mi: Record<string, RemoteMediaDescriptor>;
    wallpaper: {
      media: RemoteMediaDescriptor;
      zoom: number;
      opacity: number;
      x: number;
      y: number;
    } | null;
  };
  device_id: string | null;
  deleted_at: string | null;
  updated_at: string;
}

const META_SETTINGS_KEYS = new Set([
  'theme',
  'accent',
  'lang',
  'mn',
  'mcol',
  'mi',
  'wallpaper',
  'custActive',
]);

export class DiarySyncEngine {
  private host: DiaryHostBridge | null = null;
  private userId: string | null = null;
  private email: string | null = null;
  private channel: RealtimeChannel | null = null;
  private flushing = false;
  private pulling = false;
  private flushTimer: number | null = null;
  private settingsDebounce: number | null = null;
  private listeners = new Set<(s: SyncStatus) => void>();
  private deviceId = getDeviceId();
  private knownHlIds = new Set<string>();
  private knownDraftIds = new Set<string>();
  private knownPresetIds = new Set<string>();
  private status: SyncStatus = {
    state: isSupabaseConfigured ? 'signed_out' : 'unconfigured',
    pendingCount: 0,
    lastSyncedAt: null,
    errorMessage: null,
    authError: null,
    email: null,
    userId: null,
    progress: null,
  };

  constructor() {
    window.addEventListener('online', () => {
      if (this.userId) {
        this.scheduleFlush(100);
        void this.pullAll();
      }
    });
    window.addEventListener('offline', () => {
      if (this.userId) {
        this.setStatus({ state: 'offline', errorMessage: null });
      }
    });
  }

  public registerHost(host: DiaryHostBridge): void {
    this.host = host;
  }

  public subscribe(fn: (s: SyncStatus) => void): () => void {
    this.listeners.add(fn);
    fn(this.getStatus());
    return () => this.listeners.delete(fn);
  }

  public getStatus(): SyncStatus {
    return { ...this.status };
  }

  private setStatus(patch: Partial<SyncStatus>): void {
    this.status = { ...this.status, ...patch };
    const snap = this.getStatus();
    this.listeners.forEach((fn) => fn(snap));
  }

  private async refreshPendingCount(): Promise<number> {
    if (!this.userId) {
      this.setStatus({ pendingCount: 0 });
      return 0;
    }
    const items = await getQueueAll(this.userId);
    this.setStatus({ pendingCount: items.length });
    return items.length;
  }

  // ---- Session lifecycle ----
  public async activateUser(userId: string, email: string | null): Promise<void> {
    if (!supabase) return;
    const switched = this.userId !== userId;
    if (switched) {
      this.teardownRealtime();
    }
    this.userId = userId;
    this.email = email;

    const lastSynced = (await getSyncMeta<number>(`lastSync:${userId}`)) || null;
    this.knownHlIds = new Set((await getSyncMeta<string[]>(`hlIds:${userId}`)) || []);
    this.knownDraftIds = new Set((await getSyncMeta<string[]>(`draftIds:${userId}`)) || []);
    this.knownPresetIds = new Set((await getSyncMeta<string[]>(`presetIds:${userId}`)) || []);

    const pending = await getQueueAll(userId);
    this.setStatus({
      userId,
      email,
      pendingCount: pending.length,
      lastSyncedAt: lastSynced,
      errorMessage: null,
      authError: null,
      state: navigator.onLine ? 'synced' : 'offline',
    });

    this.setupRealtime(userId);
  }

  public setAuthError(message: string | null): void {
    this.setStatus({
      authError: message,
      ...(message && !this.userId ? { state: 'error' as const } : {}),
    });
  }

  public deactivateUser(): void {
    this.teardownRealtime();
    if (this.flushTimer) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.settingsDebounce) {
      window.clearTimeout(this.settingsDebounce);
      this.settingsDebounce = null;
    }
    this.userId = null;
    this.email = null;
    this.setStatus({
      state: isSupabaseConfigured ? 'signed_out' : 'unconfigured',
      userId: null,
      email: null,
      pendingCount: 0,
      errorMessage: null,
      authError: null,
      progress: null,
    });
  }

  public isUserMigrated(userId: string): Promise<boolean> {
    return getSyncMeta<boolean>(`migrated:${userId}`).then((v) => Boolean(v));
  }

  public async markUserMigrated(userId: string): Promise<void> {
    await setSyncMeta(`migrated:${userId}`, true);
  }

  // ---- Local write hooks (never called for inbound remote updates) ----
  public onPostSaved(p: LocalPost): void {
    if (!this.userId || !supabase) return;
    void this.enqueue('post', 'upsert', p.id, p.updatedAt || Date.now());
  }

  public onPostsBatchSaved(arr: LocalPost[]): void {
    if (!this.userId || !supabase || !arr.length) return;
    const now = Date.now();
    void Promise.all(arr.map((p) => this.enqueue('post', 'upsert', p.id, p.updatedAt || now)));
  }

  public onPostDeleted(id: string): void {
    if (!this.userId || !supabase) return;
    void this.enqueue('post', 'delete', id, Date.now());
  }

  public onMetaSaved(key: string): void {
    if (!this.userId || !supabase) return;
    const now = Date.now();
    if (key === 'profile') {
      void this.enqueue('profile', 'upsert', undefined, now);
    } else if (key === 'hl') {
      void this.enqueue('highlights', 'upsert', undefined, now);
    } else if (key === 'drafts') {
      void this.enqueue('drafts', 'upsert', undefined, now);
    } else if (key === 'custPresets') {
      void this.enqueue('presets', 'upsert', undefined, now);
    } else if (META_SETTINGS_KEYS.has(key)) {
      if (this.settingsDebounce) window.clearTimeout(this.settingsDebounce);
      this.settingsDebounce = window.setTimeout(() => {
        this.settingsDebounce = null;
        void this.enqueue('settings', 'upsert', undefined, Date.now());
      }, 450);
    }
  }

  private async enqueue(
    entity: QueueEntity,
    action: 'upsert' | 'delete',
    entityId?: string,
    clientTs: number = Date.now()
  ): Promise<void> {
    if (!this.userId) return;
    const opKey = entityId ? `${this.userId}:${entity}:${entityId}` : `${this.userId}:${entity}`;
    const item: SyncQueueItem = {
      opKey,
      userId: this.userId,
      entity,
      action,
      entityId,
      clientTs,
      attempts: 0,
    };
    await putQueueItem(item);
    await this.refreshPendingCount();
    if (navigator.onLine) {
      this.scheduleFlush(250);
    } else {
      this.setStatus({ state: 'offline' });
    }
  }

  private scheduleFlush(ms = 300): void {
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flushQueue();
    }, ms);
  }

  // ---- Media serialization helpers ----
  private async serializeMediaList(
    sb: SupabaseClient,
    userId: string,
    media: LocalMediaItem[]
  ): Promise<RemoteMediaDescriptor[]> {
    const out: RemoteMediaDescriptor[] = [];
    for (const m of media || []) {
      if (!m || !(m.blob instanceof Blob)) continue;
      const desc = await uploadMediaBlob(sb, userId, m.blob, 'media', m.type);
      out.push(desc);
    }
    return out;
  }

  private async deserializeMediaList(
    sb: SupabaseClient,
    userId: string,
    list: RemoteMediaDescriptor[] | null | undefined
  ): Promise<LocalMediaItem[]> {
    const out: LocalMediaItem[] = [];
    for (const desc of list || []) {
      if (!desc || !desc.path) continue;
      const blob = await downloadMediaBlob(sb, userId, desc);
      if (!blob) continue;
      const type =
        desc.type === 'image' || desc.type === 'video' || desc.type === 'audio'
          ? desc.type
          : blob.type.startsWith('video/')
          ? 'video'
          : blob.type.startsWith('audio/')
          ? 'audio'
          : 'image';
      out.push({ type, blob });
    }
    return out;
  }

  // ---- Push individual entities ----
  private async pushPost(sb: SupabaseClient, userId: string, p: LocalPost, clientTs: number): Promise<void> {
    const media = await this.serializeMediaList(sb, userId, p.media || []);
    const row = {
      user_id: userId,
      id: p.id,
      ts: Math.round(Number(p.ts) || Date.now()),
      text: String(p.text || ''),
      mood: String(p.mood || ''),
      mc: String(p.mc || ''),
      tid: p.tid || null,
      ord: typeof p.ord === 'number' ? p.ord : null,
      media,
      client_ts: Math.round(clientTs || Date.now()),
      device_id: this.deviceId,
      deleted_at: null,
    };
    const { error } = await sb.from('posts').upsert(row, { onConflict: 'user_id,id' });
    if (error) throw new Error(error.message);
  }

  private async pushPostDelete(sb: SupabaseClient, userId: string, id: string): Promise<void> {
    const { error } = await sb.from('posts').upsert(
      {
        user_id: userId,
        id,
        ts: 0,
        text: '',
        mood: '',
        mc: '',
        media: [],
        client_ts: Date.now(),
        device_id: this.deviceId,
        deleted_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,id' }
    );
    if (error) throw new Error(error.message);
    await setSyncMeta(`tomb:${userId}:${id}`, Date.now());
  }

  private async pushProfile(sb: SupabaseClient, userId: string, prof: LocalProfile): Promise<void> {
    const avatar =
      prof.avatar instanceof Blob
        ? await uploadMediaBlob(sb, userId, prof.avatar, 'profile')
        : null;
    const banner =
      prof.banner instanceof Blob
        ? await uploadMediaBlob(sb, userId, prof.banner, 'profile')
        : null;
    const { error } = await sb.from('profiles').upsert(
      {
        user_id: userId,
        name: String(prof.name || 'Me'),
        bio: String(prof.bio || 'My private diary.'),
        avatar,
        banner,
        device_id: this.deviceId,
      },
      { onConflict: 'user_id' }
    );
    if (error) throw new Error(error.message);
  }

  private async pushHighlights(sb: SupabaseClient, userId: string, hl: LocalHighlight[]): Promise<void> {
    const curIds = new Set<string>();
    for (let i = 0; i < hl.length; i++) {
      const h = hl[i];
      if (!h || !h.id) continue;
      curIds.add(h.id);
      const cover =
        h.cover instanceof Blob ? await uploadMediaBlob(sb, userId, h.cover, 'highlights') : null;
      const items: RemoteMediaDescriptor[] = [];
      for (const blob of h.items || []) {
        if (blob instanceof Blob) {
          items.push(await uploadMediaBlob(sb, userId, blob, 'highlights'));
        }
      }
      const { error } = await sb.from('highlights').upsert(
        {
          user_id: userId,
          id: h.id,
          title: String(h.title || ''),
          cover,
          items,
          sort_order: i,
          device_id: this.deviceId,
          deleted_at: null,
        },
        { onConflict: 'user_id,id' }
      );
      if (error) throw new Error(error.message);
    }

    // Soft-delete highlights removed locally
    for (const oldId of this.knownHlIds) {
      if (!curIds.has(oldId)) {
        await sb
          .from('highlights')
          .update({ deleted_at: new Date().toISOString(), device_id: this.deviceId })
          .eq('user_id', userId)
          .eq('id', oldId);
      }
    }
    this.knownHlIds = curIds;
    await setSyncMeta(`hlIds:${userId}`, [...curIds]);
  }

  private async pushDrafts(sb: SupabaseClient, userId: string, drafts: LocalDraft[]): Promise<void> {
    const curIds = new Set<string>();
    for (const d of drafts) {
      if (!d || !d.id) continue;
      curIds.add(d.id);
      const media = await this.serializeMediaList(sb, userId, d.media || []);
      const extras: Array<{ text: string; media: RemoteMediaDescriptor[] }> = [];
      for (const ex of d.extras || []) {
        extras.push({
          text: String(ex.text || ''),
          media: await this.serializeMediaList(sb, userId, ex.media || []),
        });
      }
      const { error } = await sb.from('drafts').upsert(
        {
          user_id: userId,
          id: d.id,
          ts: Math.round(Number(d.ts) || Date.now()),
          text: String(d.text || ''),
          mood: String(d.mood || 'neutral'),
          mc: String(d.mc || ''),
          media,
          extras,
          device_id: this.deviceId,
          deleted_at: null,
        },
        { onConflict: 'user_id,id' }
      );
      if (error) throw new Error(error.message);
    }

    for (const oldId of this.knownDraftIds) {
      if (!curIds.has(oldId)) {
        await sb
          .from('drafts')
          .update({ deleted_at: new Date().toISOString(), device_id: this.deviceId })
          .eq('user_id', userId)
          .eq('id', oldId);
      }
    }
    this.knownDraftIds = curIds;
    await setSyncMeta(`draftIds:${userId}`, [...curIds]);
  }

  private async pushSettings(sb: SupabaseClient, userId: string): Promise<void> {
    if (!this.host) return;
    const snap = this.host.getStateSnapshot();
    const miDesc: Record<string, RemoteMediaDescriptor> = {};
    for (const [k, blob] of Object.entries(snap.MI || {})) {
      if (blob instanceof Blob) {
        miDesc[k] = await uploadMediaBlob(sb, userId, blob, 'icons');
      }
    }
    let wpDesc: RemoteSettingsRow['wallpaper'] = null;
    if (snap.WP && snap.WP.blob instanceof Blob) {
      wpDesc = {
        media: await uploadMediaBlob(sb, userId, snap.WP.blob, 'wallpaper'),
        zoom: snap.WP.zoom,
        opacity: snap.WP.opacity,
        x: snap.WP.x,
        y: snap.WP.y,
      };
    }

    const { error } = await sb.from('user_settings').upsert(
      {
        user_id: userId,
        theme: snap.theme === 'dark' ? 'dark' : 'light',
        accent: snap.ACC || '#e07a5f',
        lang: snap.LANG === 'th' ? 'th' : 'en',
        mn: snap.MN || {},
        mcol: snap.MCOL || {},
        mi: miDesc,
        wallpaper: wpDesc,
        cust_active: snap.custActive || null,
        device_id: this.deviceId,
      },
      { onConflict: 'user_id' }
    );
    if (error) throw new Error(error.message);
  }

  private async pushPresets(sb: SupabaseClient, userId: string, presets: LocalPreset[]): Promise<void> {
    const curIds = new Set<string>();
    for (const p of presets) {
      if (!p || !p.id) continue;
      curIds.add(p.id);
      const miDesc: Record<string, RemoteMediaDescriptor> = {};
      for (const [k, blob] of Object.entries(p.data.mi || {})) {
        if (blob instanceof Blob) {
          miDesc[k] = await uploadMediaBlob(sb, userId, blob, 'presets');
        }
      }
      let wpDesc: RemotePresetRow['data']['wallpaper'] = null;
      if (p.data.wallpaper && p.data.wallpaper.blob instanceof Blob) {
        wpDesc = {
          media: await uploadMediaBlob(sb, userId, p.data.wallpaper.blob, 'presets'),
          zoom: p.data.wallpaper.zoom,
          opacity: p.data.wallpaper.opacity,
          x: p.data.wallpaper.x,
          y: p.data.wallpaper.y,
        };
      }
      const { error } = await sb.from('customization_presets').upsert(
        {
          user_id: userId,
          id: p.id,
          name: p.name,
          created: Math.round(p.created || Date.now()),
          updated: Math.round(p.updated || Date.now()),
          data: {
            theme: p.data.theme === 'dark' ? 'dark' : 'light',
            accent: p.data.accent,
            mcol: p.data.mcol || {},
            mn: p.data.mn || {},
            mi: miDesc,
            wallpaper: wpDesc,
          },
          device_id: this.deviceId,
          deleted_at: null,
        },
        { onConflict: 'user_id,id' }
      );
      if (error) throw new Error(error.message);
    }

    for (const oldId of this.knownPresetIds) {
      if (!curIds.has(oldId)) {
        await sb
          .from('customization_presets')
          .update({ deleted_at: new Date().toISOString(), device_id: this.deviceId })
          .eq('user_id', userId)
          .eq('id', oldId);
      }
    }
    this.knownPresetIds = curIds;
    await setSyncMeta(`presetIds:${userId}`, [...curIds]);
  }

  // ---- Flush offline queue ----
  public async flushQueue(): Promise<void> {
    if (!supabase || !this.userId || !this.host || this.flushing) return;
    if (!navigator.onLine) {
      this.setStatus({ state: 'offline' });
      return;
    }

    const userId = this.userId;
    const queue = await getQueueAll(userId);
    if (!queue.length) {
      this.setStatus({ state: 'synced', errorMessage: null });
      return;
    }

    this.flushing = true;
    this.setStatus({ state: 'syncing', errorMessage: null, pendingCount: queue.length });

    let lastErr: string | null = null;
    try {
      const snap = this.host.getStateSnapshot();
      for (const item of queue) {
        if (this.userId !== userId) break; // account switched mid-flush
        try {
          if (item.entity === 'post' && item.entityId) {
            if (item.action === 'delete') {
              await this.pushPostDelete(supabase, userId, item.entityId);
            } else {
              const all = await this.host.rawAllPosts();
              const post = all.find((x) => x.id === item.entityId);
              if (post) {
                await this.pushPost(supabase, userId, post, item.clientTs);
              }
            }
          } else if (item.entity === 'profile') {
            await this.pushProfile(supabase, userId, snap.prof);
          } else if (item.entity === 'highlights') {
            await this.pushHighlights(supabase, userId, snap.hl);
          } else if (item.entity === 'drafts') {
            await this.pushDrafts(supabase, userId, snap.drafts);
          } else if (item.entity === 'settings') {
            await this.pushSettings(supabase, userId);
          } else if (item.entity === 'presets') {
            await this.pushPresets(supabase, userId, snap.custPresets);
          }
          await deleteQueueItem(item.opKey);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastErr = msg;
          await putQueueItem({ ...item, attempts: item.attempts + 1, lastError: msg });
        }
      }

      const remaining = await this.refreshPendingCount();
      if (lastErr) {
        this.setStatus({
          state: navigator.onLine ? 'error' : 'offline',
          errorMessage: lastErr,
          pendingCount: remaining,
        });
      } else {
        const now = Date.now();
        await setSyncMeta(`lastSync:${userId}`, now);
        this.setStatus({
          state: 'synced',
          lastSyncedAt: now,
          errorMessage: null,
          pendingCount: remaining,
        });
      }
    } finally {
      this.flushing = false;
    }
  }

  // ---- Pull remote state & reconcile safely ----
  public async pullAll(): Promise<void> {
    if (!supabase || !this.userId || !this.host || this.pulling) return;
    if (!navigator.onLine) {
      this.setStatus({ state: 'offline' });
      return;
    }

    const userId = this.userId;
    this.pulling = true;
    this.setStatus({ state: 'syncing', errorMessage: null });

    try {
      // Flush pending local changes FIRST so reconnect never clobbers offline writes
      await this.flushQueue();
      const pending = await getQueueAll(userId);
      const pendingPostIds = new Set(
        pending.filter((q) => q.entity === 'post' && q.entityId).map((q) => q.entityId as string)
      );
      const hasPendingEntity = (e: QueueEntity) => pending.some((q) => q.entity === e);

      // 1. Posts
      const { data: postRows, error: postErr } = await supabase
        .from('posts')
        .select('*')
        .eq('user_id', userId);
      if (postErr) throw new Error(postErr.message);

      const upserted: LocalPost[] = [];
      const deletedIds: string[] = [];
      const localPosts = await this.host.rawAllPosts();
      const localMap = new Map(localPosts.map((p) => [p.id, p]));

      for (const row of (postRows || []) as RemotePostRow[]) {
        if (pendingPostIds.has(row.id)) continue; // keep newer pending local edit
        if (row.deleted_at) {
          if (localMap.has(row.id)) {
            await this.host.rawDelPost(row.id);
            deletedIds.push(row.id);
          }
          await setSyncMeta(`tomb:${userId}:${row.id}`, new Date(row.deleted_at).getTime());
          continue;
        }
        const remoteUpdated = new Date(row.updated_at).getTime();
        const prevSyncedAt = (await getSyncMeta<number>(`postUpd:${userId}:${row.id}`)) || 0;
        const local = localMap.get(row.id);
        if (local && prevSyncedAt >= remoteUpdated) continue;

        const media = await this.deserializeMediaList(supabase, userId, row.media);
        const nextPost: LocalPost = {
          id: row.id,
          ts: Number(row.ts),
          text: String(row.text || ''),
          mood: String(row.mood || ''),
          mc: String(row.mc || ''),
          media,
          updatedAt: remoteUpdated,
          ...(row.tid ? { tid: row.tid } : {}),
          ...(typeof row.ord === 'number' ? { ord: row.ord } : {}),
        };
        await this.host.rawPutPost(nextPost);
        await setSyncMeta(`postUpd:${userId}:${row.id}`, remoteUpdated);
        upserted.push(nextPost);
      }

      if (upserted.length || deletedIds.length) {
        this.host.applyRemotePosts(upserted, deletedIds);
      }

      // 2. Profile
      if (!hasPendingEntity('profile')) {
        const { data: profRow } = await supabase
          .from('profiles')
          .select('*')
          .eq('user_id', userId)
          .maybeSingle();
        if (profRow) {
          await this.applyRemoteProfileRow(supabase, userId, profRow as RemoteProfileRow);
        }
      }

      // 3. Highlights
      if (!hasPendingEntity('highlights')) {
        const { data: hlRows } = await supabase
          .from('highlights')
          .select('*')
          .eq('user_id', userId)
          .is('deleted_at', null)
          .order('sort_order', { ascending: true });
        if (hlRows && hlRows.length) {
          const list: LocalHighlight[] = [];
          const ids = new Set<string>();
          for (const r of hlRows as RemoteHighlightRow[]) {
            const cover = await downloadMediaBlob(supabase, userId, r.cover);
            if (!cover) continue;
            const items: Blob[] = [];
            for (const d of r.items || []) {
              const b = await downloadMediaBlob(supabase, userId, d);
              if (b) items.push(b);
            }
            ids.add(r.id);
            list.push({ id: r.id, title: r.title, cover, items });
          }
          this.knownHlIds = ids;
          await setSyncMeta(`hlIds:${userId}`, [...ids]);
          await this.host.rawSetMeta('hl', list);
          this.host.applyRemoteHighlights(list);
        }
      }

      // 4. Drafts
      if (!hasPendingEntity('drafts')) {
        const { data: drRows } = await supabase
          .from('drafts')
          .select('*')
          .eq('user_id', userId)
          .is('deleted_at', null)
          .order('ts', { ascending: false });
        if (drRows) {
          const list: LocalDraft[] = [];
          const ids = new Set<string>();
          for (const r of drRows as RemoteDraftRow[]) {
            const media = await this.deserializeMediaList(supabase, userId, r.media);
            const extras: Array<{ text: string; media: LocalMediaItem[] }> = [];
            for (const ex of r.extras || []) {
              extras.push({
                text: ex.text || '',
                media: await this.deserializeMediaList(supabase, userId, ex.media),
              });
            }
            ids.add(r.id);
            list.push({
              id: r.id,
              ts: Number(r.ts),
              text: r.text || '',
              mood: r.mood || 'neutral',
              mc: r.mc || '',
              media,
              extras,
            });
          }
          if (list.length || this.knownDraftIds.size > 0) {
            this.knownDraftIds = ids;
            await setSyncMeta(`draftIds:${userId}`, [...ids]);
            await this.host.rawSetMeta('drafts', list);
            this.host.applyRemoteDrafts(list);
          }
        }
      }

      // 5. Settings
      if (!hasPendingEntity('settings')) {
        const { data: setRow } = await supabase
          .from('user_settings')
          .select('*')
          .eq('user_id', userId)
          .maybeSingle();
        if (setRow) {
          await this.applyRemoteSettingsRow(supabase, userId, setRow as RemoteSettingsRow);
        }
      }

      // 6. Customization Presets
      if (!hasPendingEntity('presets')) {
        const { data: presRows } = await supabase
          .from('customization_presets')
          .select('*')
          .eq('user_id', userId)
          .is('deleted_at', null);
        if (presRows && presRows.length) {
          const list: LocalPreset[] = [];
          const ids = new Set<string>();
          for (const r of presRows as RemotePresetRow[]) {
            const mi: Record<string, Blob> = {};
            for (const [k, desc] of Object.entries(r.data.mi || {})) {
              const b = await downloadMediaBlob(supabase, userId, desc);
              if (b) mi[k] = b;
            }
            let wallpaper: LocalWallpaper | null = null;
            if (r.data.wallpaper?.media) {
              const wb = await downloadMediaBlob(supabase, userId, r.data.wallpaper.media);
              if (wb) {
                wallpaper = {
                  blob: wb,
                  zoom: r.data.wallpaper.zoom,
                  opacity: r.data.wallpaper.opacity,
                  x: r.data.wallpaper.x,
                  y: r.data.wallpaper.y,
                };
              }
            }
            ids.add(r.id);
            list.push({
              id: r.id,
              name: r.name,
              created: Number(r.created),
              updated: Number(r.updated),
              data: {
                theme: r.data.theme === 'dark' ? 'dark' : 'light',
                accent: r.data.accent,
                mcol: r.data.mcol || {},
                mn: r.data.mn || {},
                mi,
                wallpaper,
              },
            });
          }
          this.knownPresetIds = ids;
          await setSyncMeta(`presetIds:${userId}`, [...ids]);
          await this.host.rawSetMeta('custPresets', list);
          const active = this.host.getStateSnapshot().custActive;
          this.host.applyRemotePresets(list, active);
        }
      }

      const now = Date.now();
      await setSyncMeta(`lastSync:${userId}`, now);
      const rem = await this.refreshPendingCount();
      this.setStatus({
        state: rem > 0 ? 'error' : 'synced',
        lastSyncedAt: now,
        errorMessage: null,
        pendingCount: rem,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus({
        state: navigator.onLine ? 'error' : 'offline',
        errorMessage: msg,
      });
    } finally {
      this.pulling = false;
    }
  }

  private async applyRemoteProfileRow(
    sb: SupabaseClient,
    userId: string,
    row: RemoteProfileRow
  ): Promise<void> {
    if (!this.host) return;
    const avatar = row.avatar ? await downloadMediaBlob(sb, userId, row.avatar) : null;
    const banner = row.banner ? await downloadMediaBlob(sb, userId, row.banner) : null;
    const prof: LocalProfile = {
      name: row.name || 'Me',
      bio: row.bio || 'My private diary.',
      avatar,
      banner,
    };
    await this.host.rawSetMeta('profile', prof);
    this.host.applyRemoteProfile(prof);
  }

  private async applyRemoteSettingsRow(
    sb: SupabaseClient,
    userId: string,
    row: RemoteSettingsRow
  ): Promise<void> {
    if (!this.host) return;
    const mi: Record<string, Blob> = {};
    for (const [k, desc] of Object.entries(row.mi || {})) {
      const b = await downloadMediaBlob(sb, userId, desc);
      if (b) mi[k] = b;
    }
    let wallpaper: LocalWallpaper | null = null;
    if (row.wallpaper?.media) {
      const wb = await downloadMediaBlob(sb, userId, row.wallpaper.media);
      if (wb) {
        wallpaper = {
          blob: wb,
          zoom: row.wallpaper.zoom,
          opacity: row.wallpaper.opacity,
          x: row.wallpaper.x,
          y: row.wallpaper.y,
        };
      }
    }
    await this.host.rawSetMeta('theme', row.theme);
    await this.host.rawSetMeta('accent', row.accent);
    await this.host.rawSetMeta('lang', row.lang);
    await this.host.rawSetMeta('mn', row.mn || {});
    await this.host.rawSetMeta('mcol', row.mcol || {});
    await this.host.rawSetMeta('mi', mi);
    await this.host.rawSetMeta('wallpaper', wallpaper);
    await this.host.rawSetMeta('custActive', row.cust_active || null);

    this.host.applyRemoteSettings({
      theme: row.theme,
      accent: row.accent,
      lang: row.lang,
      mn: row.mn || {},
      mcol: row.mcol || {},
      mi,
      wallpaper,
      custActive: row.cust_active || null,
    });
  }

  // ---- Real-time subscriptions ----
  private setupRealtime(userId: string): void {
    if (!supabase) return;
    this.teardownRealtime();

    const ch = supabase.channel(`diary-sync:${userId}`);

    const ignoreEcho = (row: { device_id?: string | null } | null | undefined) =>
      !row || row.device_id === this.deviceId;

    ch.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'posts', filter: `user_id=eq.${userId}` },
      (payload) => {
        void (async () => {
          if (!supabase || !this.host || this.userId !== userId) return;
          const row = (payload.new || payload.old) as RemotePostRow | undefined;
          if (payload.eventType === 'DELETE') {
            if (!row?.id) return;
            await this.host.rawDelPost(row.id);
            this.host.applyRemotePosts([], [row.id]);
            return;
          }
          if (!row || ignoreEcho(row)) return;

          const pending = await getQueueAll(userId);
          const pendingOp = pending.find((q) => q.entity === 'post' && q.entityId === row.id);
          const remoteTs = new Date(row.updated_at).getTime();
          if (pendingOp) {
            if (pendingOp.clientTs > remoteTs) return; // keep newer local pending edit
            await deleteQueueItem(pendingOp.opKey);
            await this.refreshPendingCount();
          }

          if (row.deleted_at) {
            await this.host.rawDelPost(row.id);
            await setSyncMeta(`tomb:${userId}:${row.id}`, new Date(row.deleted_at).getTime());
            this.host.applyRemotePosts([], [row.id]);
            return;
          }

          const media = await this.deserializeMediaList(supabase, userId, row.media);
          const post: LocalPost = {
            id: row.id,
            ts: Number(row.ts),
            text: String(row.text || ''),
            mood: String(row.mood || ''),
            mc: String(row.mc || ''),
            media,
            updatedAt: remoteTs,
            ...(row.tid ? { tid: row.tid } : {}),
            ...(typeof row.ord === 'number' ? { ord: row.ord } : {}),
          };
          await this.host.rawPutPost(post);
          await setSyncMeta(`postUpd:${userId}:${row.id}`, remoteTs);
          this.host.applyRemotePosts([post], []);
          this.setStatus({ lastSyncedAt: Date.now() });
        })();
      }
    );

    ch.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'profiles', filter: `user_id=eq.${userId}` },
      (payload) => {
        const row = payload.new as RemoteProfileRow | undefined;
        if (!supabase || !row || ignoreEcho(row)) return;
        void this.applyRemoteProfileRow(supabase, userId, row);
      }
    );

    ch.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'user_settings', filter: `user_id=eq.${userId}` },
      (payload) => {
        const row = payload.new as RemoteSettingsRow | undefined;
        if (!supabase || !row || ignoreEcho(row)) return;
        void this.applyRemoteSettingsRow(supabase, userId, row);
      }
    );

    for (const table of ['highlights', 'drafts', 'customization_presets'] as const) {
      ch.on(
        'postgres_changes',
        { event: '*', schema: 'public', table, filter: `user_id=eq.${userId}` },
        (payload) => {
          const row = payload.new as { device_id?: string | null } | undefined;
          if (row && ignoreEcho(row)) return;
          void this.pullAll();
        }
      );
    }

    ch.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        void this.pullAll();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        if (navigator.onLine) {
          this.setStatus({
            state: 'error',
            errorMessage: 'Realtime connection interrupted. Will retry automatically.',
          });
        }
      }
    });

    this.channel = ch;
  }

  private teardownRealtime(): void {
    if (this.channel && supabase) {
      void supabase.removeChannel(this.channel);
    }
    this.channel = null;
  }

  // ---- Safe, Idempotent Local Data Migration ----
  public async inspectMigration(userId: string): Promise<MigrationSummary> {
    if (!this.host) {
      throw new Error('App is still initializing.');
    }
    const snap = this.host.getStateSnapshot();
    const localPosts = await this.host.rawAllPosts();
    const localMedia = localPosts.reduce((sum, p) => sum + (p.media?.length || 0), 0);
    const hasLocalProfileChanges =
      snap.prof.name !== 'Me' ||
      snap.prof.bio !== 'My private diary.' ||
      Boolean(snap.prof.avatar) ||
      Boolean(snap.prof.banner);
    const hasLocalSettingsChanges =
      Object.keys(snap.MI || {}).length > 0 ||
      Object.keys(snap.MN || {}).length > 0 ||
      Object.keys(snap.MCOL || {}).length > 0 ||
      Boolean(snap.WP);

    let cloudPosts = 0;
    let cloudHighlights = 0;
    let cloudDrafts = 0;
    let cloudPresets = 0;
    let conflictPostCount = 0;
    let localOnlyPostCount = localPosts.length;

    if (supabase) {
      const [{ data: rp }, { count: hc }, { count: dc }, { count: pc }] = await Promise.all([
        supabase.from('posts').select('id,text,ts,deleted_at').eq('user_id', userId).is('deleted_at', null),
        supabase.from('highlights').select('*', { count: 'exact', head: true }).eq('user_id', userId).is('deleted_at', null),
        supabase.from('drafts').select('*', { count: 'exact', head: true }).eq('user_id', userId).is('deleted_at', null),
        supabase.from('customization_presets').select('*', { count: 'exact', head: true }).eq('user_id', userId).is('deleted_at', null),
      ]);
      const cloudMap = new Map<string, { id: string; text: string; ts: number }>(
        (rp || []).map((r) => [r.id as string, r as { id: string; text: string; ts: number }])
      );
      cloudPosts = cloudMap.size;
      cloudHighlights = hc || 0;
      cloudDrafts = dc || 0;
      cloudPresets = pc || 0;

      conflictPostCount = 0;
      localOnlyPostCount = 0;
      for (const lp of localPosts) {
        const cp = cloudMap.get(lp.id);
        if (!cp) {
          localOnlyPostCount++;
        } else if (cp.text !== lp.text || Number(cp.ts) !== Number(lp.ts)) {
          conflictPostCount++;
        }
      }
    }

    const hasAnyLocalData =
      localPosts.length > 0 ||
      snap.hl.length > 0 ||
      snap.drafts.length > 0 ||
      snap.custPresets.length > 0 ||
      hasLocalProfileChanges ||
      hasLocalSettingsChanges;

    return {
      localPosts: localPosts.length,
      localMedia,
      localHighlights: snap.hl.length,
      localDrafts: snap.drafts.length,
      localPresets: snap.custPresets.length,
      hasLocalProfileChanges,
      hasLocalSettingsChanges,
      cloudPosts,
      cloudHighlights,
      cloudDrafts,
      cloudPresets,
      conflictPostCount,
      localOnlyPostCount,
      hasAnyLocalData,
    };
  }

  public async runMigration(
    userId: string,
    strategy: ConflictStrategy,
    onProgress?: (done: number, total: number, label: string) => void
  ): Promise<{ uploadedPosts: number; skippedPosts: number }> {
    if (!supabase || !this.host) {
      throw new Error('Supabase is not ready.');
    }
    this.setStatus({ state: 'migrating', errorMessage: null });

    try {
      const snap = this.host.getStateSnapshot();
      const localPosts = await this.host.rawAllPosts();
      const progressKey = `migDone:${userId}`;
      const doneSet = new Set((await getSyncMeta<string[]>(progressKey)) || []);

      const { data: remoteRows } = await supabase
        .from('posts')
        .select('id,ts,updated_at,deleted_at')
        .eq('user_id', userId);
      const remoteMap = new Map<string, { ts: number; updated_at: string; deleted_at: string | null }>(
        (remoteRows || []).map((r) => [r.id as string, r as { ts: number; updated_at: string; deleted_at: string | null }])
      );

      const totalSteps = localPosts.length + 5;
      let done = 0;
      let uploadedPosts = 0;
      let skippedPosts = 0;
      const report = (label: string) => {
        onProgress?.(done, totalSteps, label);
        this.setStatus({ progress: { done, total: totalSteps, label } });
      };

      // 1. Posts (resumable & idempotent — NEVER deletes local data)
      for (const lp of localPosts) {
        if (doneSet.has(lp.id)) {
          skippedPosts++;
          done++;
          report(`Verified ${done}/${localPosts.length} posts`);
          continue;
        }
        const rem = remoteMap.get(lp.id);
        let shouldUpload = true;
        if (rem && !rem.deleted_at) {
          if (strategy === 'cloud') {
            shouldUpload = false;
          } else if (strategy === 'newer') {
            const remMs = new Date(rem.updated_at).getTime();
            const locMs = lp.updatedAt || lp.ts || 0;
            if (remMs > locMs) shouldUpload = false;
          }
        }
        if (shouldUpload) {
          await this.pushPost(supabase, userId, lp, lp.updatedAt || lp.ts || Date.now());
          uploadedPosts++;
        } else {
          skippedPosts++;
        }
        doneSet.add(lp.id);
        await setSyncMeta(progressKey, [...doneSet]);
        done++;
        report(`Uploading posts (${done}/${localPosts.length})`);
      }

      // 2. Profile
      report('Syncing profile…');
      await this.pushProfile(supabase, userId, snap.prof);
      done++;

      // 3. Highlights
      report('Syncing highlights…');
      if (snap.hl.length) await this.pushHighlights(supabase, userId, snap.hl);
      done++;

      // 4. Drafts
      report('Syncing drafts…');
      if (snap.drafts.length) await this.pushDrafts(supabase, userId, snap.drafts);
      done++;

      // 5. Settings
      report('Syncing settings…');
      await this.pushSettings(supabase, userId);
      done++;

      // 6. Presets
      report('Syncing customization presets…');
      if (snap.custPresets.length) await this.pushPresets(supabase, userId, snap.custPresets);
      done++;

      await this.markUserMigrated(userId);
      await this.pullAll();
      this.setStatus({ state: 'synced', progress: null, lastSyncedAt: Date.now() });
      return { uploadedPosts, skippedPosts };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus({ state: 'error', progress: null, errorMessage: msg });
      throw err;
    }
  }
}
