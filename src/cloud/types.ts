export type MediaKind = 'image' | 'video' | 'audio';

export interface LocalMediaItem {
  type: MediaKind;
  blob: Blob;
}

export interface RemoteMediaDescriptor {
  type?: MediaKind;
  path: string;
  mime: string;
  size: number;
  name?: string;
  hash: string;
}

export interface LocalPost {
  id: string;
  ts: number;
  text: string;
  mood: string;
  mc: string;
  tid?: string;
  ord?: number;
  media: LocalMediaItem[];
  updatedAt?: number;
}

export interface LocalProfile {
  name: string;
  bio: string;
  avatar: Blob | null;
  banner: Blob | null;
}

export interface LocalHighlight {
  id: string;
  title: string;
  cover: Blob;
  items: Blob[];
}

export interface LocalDraftExtra {
  text: string;
  media: LocalMediaItem[];
}

export interface LocalDraft {
  id: string;
  ts: number;
  text: string;
  mood: string;
  mc: string;
  media: LocalMediaItem[];
  extras?: LocalDraftExtra[];
}

export interface LocalWallpaper {
  blob: Blob;
  zoom: number;
  opacity: number;
  x: number;
  y: number;
}

export interface LocalPresetData {
  theme: 'light' | 'dark';
  accent: string;
  mcol: Record<string, string>;
  mn: Record<string, string>;
  mi: Record<string, Blob>;
  wallpaper: LocalWallpaper | null;
}

export interface LocalPreset {
  id: string;
  name: string;
  created: number;
  updated: number;
  data: LocalPresetData;
}

export type SyncStateKind =
  | 'unconfigured'
  | 'signed_out'
  | 'synced'
  | 'syncing'
  | 'offline'
  | 'error'
  | 'migrating';

export interface SyncStatus {
  state: SyncStateKind;
  pendingCount: number;
  lastSyncedAt: number | null;
  errorMessage: string | null;
  authError: string | null;
  email: string | null;
  userId: string | null;
  progress?: { done: number; total: number; label: string } | null;
}

export type ConflictStrategy = 'newer' | 'cloud' | 'local';

export interface MigrationSummary {
  localPosts: number;
  localMedia: number;
  localHighlights: number;
  localDrafts: number;
  localPresets: number;
  hasLocalProfileChanges: boolean;
  hasLocalSettingsChanges: boolean;
  cloudPosts: number;
  cloudHighlights: number;
  cloudDrafts: number;
  cloudPresets: number;
  conflictPostCount: number;
  localOnlyPostCount: number;
  hasAnyLocalData: boolean;
}

export type QueueEntity =
  | 'post'
  | 'profile'
  | 'highlights'
  | 'drafts'
  | 'settings'
  | 'presets';

export interface SyncQueueItem {
  opKey: string;
  userId: string;
  entity: QueueEntity;
  action: 'upsert' | 'delete';
  entityId?: string;
  clientTs: number;
  attempts: number;
  lastError?: string;
}

export interface DiaryHostBridge {
  rawPutPost: (p: LocalPost) => Promise<unknown>;
  rawPutManyPosts: (arr: LocalPost[]) => Promise<unknown>;
  rawDelPost: (id: string) => Promise<unknown>;
  rawAllPosts: () => Promise<LocalPost[]>;
  rawGetMeta: (key: string) => Promise<unknown>;
  rawSetMeta: (key: string, val: unknown) => Promise<unknown>;
  getStateSnapshot: () => {
    posts: LocalPost[];
    prof: LocalProfile;
    hl: LocalHighlight[];
    drafts: LocalDraft[];
    MI: Record<string, Blob>;
    MN: Record<string, string>;
    MCOL: Record<string, string>;
    WP: LocalWallpaper | null;
    theme: 'light' | 'dark';
    ACC: string;
    LANG: 'en' | 'th';
    custPresets: LocalPreset[];
    custActive: string | null;
  };
  applyRemotePosts: (upserted: LocalPost[], deletedIds: string[]) => void;
  applyRemoteProfile: (prof: LocalProfile) => void;
  applyRemoteHighlights: (hl: LocalHighlight[]) => void;
  applyRemoteDrafts: (drafts: LocalDraft[]) => void;
  applyRemoteSettings: (settings: {
    theme?: 'light' | 'dark';
    accent?: string;
    lang?: 'en' | 'th';
    mn?: Record<string, string>;
    mcol?: Record<string, string>;
    mi?: Record<string, Blob>;
    wallpaper?: LocalWallpaper | null;
    custActive?: string | null;
  }) => void;
  applyRemotePresets: (presets: LocalPreset[], activeId: string | null) => void;
  refreshSettingsPanel: () => void;
  tr: (en: string, vars?: Record<string, string | number>) => string;
  esc: (s: string) => string;
  isAppReady: () => boolean;
}

declare global {
  interface Window {
    CloudSync?: {
      registerHost: (host: DiaryHostBridge) => void;
      onPostSaved: (p: LocalPost) => void;
      onPostsBatchSaved: (arr: LocalPost[]) => void;
      onPostDeleted: (id: string) => void;
      onMetaSaved: (key: string, val: unknown) => void;
      renderAccountSectionHtml: () => string;
      openAuthModal: (mode?: 'login' | 'register' | 'forgot') => void;
      openSyncSheet: () => void;
      syncNow: () => Promise<void>;
      logout: () => Promise<void>;
      getStatus: () => SyncStatus;
    };
  }
}
