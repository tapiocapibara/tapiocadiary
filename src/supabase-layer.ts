import { isSupabaseConfigured, supabase } from './cloud/supabaseClient';
import { DiarySyncEngine } from './cloud/syncEngine';
import { CloudSyncUI } from './cloud/ui';
import type { DiaryHostBridge } from './cloud/types';

const engine = new DiarySyncEngine();
const ui = new CloudSyncUI(engine);

let authInitialized = false;
let registeredHost: DiaryHostBridge | null = null;
let migrationPromptedFor = new Set<string>();

async function handleSignedIn(userId: string, email: string | null): Promise<void> {
  await engine.activateUser(userId, email);
  registeredHost?.refreshSettingsPanel();

  if (!registeredHost?.isAppReady()) {
    window.setTimeout(() => void handleSignedIn(userId, email), 250);
    return;
  }

  const migrated = await engine.isUserMigrated(userId);
  if (!migrated && !migrationPromptedFor.has(userId)) {
    migrationPromptedFor.add(userId);
    await ui.openMigrationPrompt(userId, false);
  } else {
    await engine.pullAll();
  }
}

function initAuthListener(): void {
  if (authInitialized || !supabase || !isSupabaseConfigured) return;
  authInitialized = true;

  supabase.auth
    .getSession()
    .then(({ error }) => {
      if (error) {
        engine.setAuthError(error.message || 'Could not restore authentication session.');
      }
    })
    .catch((err) => {
      engine.setAuthError(err instanceof Error ? err.message : 'Could not restore authentication session.');
    });

  supabase.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') {
      engine.setAuthError(null);
      ui.openAuthModal('recovery');
      return;
    }
    if (event === 'SIGNED_OUT' || !session?.user) {
      migrationPromptedFor.clear();
      engine.deactivateUser();
      registeredHost?.refreshSettingsPanel();
      return;
    }
    if (
      event === 'INITIAL_SESSION' ||
      event === 'SIGNED_IN' ||
      event === 'TOKEN_REFRESHED'
    ) {
      engine.setAuthError(null);
      if (event === 'TOKEN_REFRESHED') {
        void engine.flushQueue();
      } else {
        void handleSignedIn(session.user.id, session.user.email || null);
      }
    }
  });
}

// Delegated clicks for Account & Cloud Sync actions rendered inside the Settings drawer
document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null;
  const btn = target?.closest?.('[data-cs-act]') as HTMLElement | null;
  if (!btn) return;
  e.preventDefault();
  const act = btn.dataset.csAct;
  if (act === 'login') {
    ui.openAuthModal('login');
  } else if (act === 'register') {
    ui.openAuthModal('register');
  } else if (act === 'sync') {
    void engine.pullAll();
  } else if (act === 'migrate') {
    const uid = engine.getStatus().userId;
    if (uid) void ui.openMigrationPrompt(uid, true);
  } else if (act === 'logout') {
    void ui.confirmAndLogout();
  }
});

window.CloudSync = {
  registerHost(host: DiaryHostBridge) {
    registeredHost = host;
    engine.registerHost(host);
    ui.setHost(host);
    initAuthListener();
  },
  onPostSaved: (p) => engine.onPostSaved(p),
  onPostsBatchSaved: (arr) => engine.onPostsBatchSaved(arr),
  onPostDeleted: (id) => engine.onPostDeleted(id),
  onMetaSaved: (key) => engine.onMetaSaved(key),
  renderAccountSectionHtml: () => ui.renderAccountSectionHtml(),
  openAuthModal: (mode = 'login') => ui.openAuthModal(mode),
  openSyncSheet: () => ui.openSyncDetailsModal(),
  syncNow: () => engine.pullAll(),
  logout: () => ui.confirmAndLogout(),
  getStatus: () => engine.getStatus(),
};

window.dispatchEvent(new CustomEvent('cloudsync:ready'));
