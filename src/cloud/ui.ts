import { configWarning, isSupabaseConfigured, supabase } from './supabaseClient';
import type { DiarySyncEngine } from './syncEngine';
import type { ConflictStrategy, DiaryHostBridge, MigrationSummary, SyncStatus } from './types';

type AuthMode = 'login' | 'register' | 'forgot' | 'recovery';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function safeEsc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[c] || c;
  });
}

function fmtRelative(ts: number | null, tr: (s: string, v?: Record<string, string | number>) => string): string {
  if (!ts) return tr('Not synced yet');
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 15) return tr('Just now');
  if (diffSec < 60) return tr('{n}s ago', { n: diffSec });
  const min = Math.floor(diffSec / 60);
  if (min < 60) return tr('{n}m ago', { n: min });
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function friendlyAuthError(raw: string): string {
  const m = raw.toLowerCase();
  if (m.includes('invalid login credentials')) return 'Incorrect email or password. Please try again.';
  if (m.includes('email not confirmed')) return 'Please verify your email address using the link we sent before signing in.';
  if (m.includes('user already registered')) return 'An account with this email already exists. Try signing in instead.';
  if (m.includes('password should be at least')) return 'Password must be at least 8 characters long.';
  if (m.includes('rate limit')) return 'Too many attempts. Please wait a moment and try again.';
  if (m.includes('network') || m.includes('fetch')) return 'Network error. Please check your internet connection.';
  return raw;
}

export class CloudSyncUI {
  private engine: DiarySyncEngine;
  private host: DiaryHostBridge | null = null;
  private modalEl: HTMLDivElement | null = null;
  private badgeEl: HTMLButtonElement | null = null;
  private currentStatus: SyncStatus;
  private styleInjected = false;

  constructor(engine: DiarySyncEngine) {
    this.engine = engine;
    this.currentStatus = engine.getStatus();
    this.engine.subscribe((s) => {
      this.currentStatus = s;
      this.updateStatusBadge();
      if (this.host) {
        this.updateAccountCardInPlace();
      }
    });
  }

  public setHost(host: DiaryHostBridge): void {
    this.host = host;
    this.registerThaiStrings();
    this.injectStyles();
    this.mountStatusBadge();
    this.updateStatusBadge();
  }

  private registerThaiStrings(): void {
    const w = window as unknown as { TH?: Record<string, string> };
    if (!w.TH) return;
    const add: Record<string, string> = {
      'Account & Cloud Sync': 'บัญชีและการซิงค์คลาวด์',
      'Cloud sync is not configured yet': 'ยังไม่ได้ตั้งค่าการซิงค์คลาวด์',
      'Your diary works completely offline on this device. To enable accounts and real-time sync across iPad & Samsung, set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY and run /supabase/schema.sql (see SUPABASE_SETUP.md).': 'ไดอารี่ของคุณทำงานแบบออฟไลน์บนอุปกรณ์นี้ได้ครบถ้วน หากต้องการเปิดใช้บัญชีและการซิงค์แบบเรียลไทม์ระหว่าง iPad และ Samsung โปรดตั้งค่า VITE_SUPABASE_URL และ VITE_SUPABASE_ANON_KEY และรัน /supabase/schema.sql (ดู SUPABASE_SETUP.md)',
      'Preview Sign-In Screen': 'ดูตัวอย่างหน้าเข้าสู่ระบบ',
      'Sign in to sync your diary, photos, threads, and settings in real time across iPad, Samsung, and desktop. Your local entries stay safe on this device.': 'เข้าสู่ระบบเพื่อซิงค์ไดอารี่ รูปภาพ เธรด และการตั้งค่าแบบเรียลไทม์ระหว่าง iPad, Samsung และคอมพิวเตอร์ ข้อมูลในเครื่องจะยังคงปลอดภัย',
      'Sign In': 'เข้าสู่ระบบ',
      'Create Account': 'สร้างบัญชี',
      'Create an account': 'สร้างบัญชีใหม่',
      'Already have an account?': 'มีบัญชีอยู่แล้ว?',
      'Back to Sign In': 'กลับไปหน้าเข้าสู่ระบบ',
      'Forgot password?': 'ลืมรหัสผ่าน?',
      'Reset Password': 'รีเซ็ตรหัสผ่าน',
      'Set New Password': 'ตั้งรหัสผ่านใหม่',
      'Send Reset Link': 'ส่งลิงก์รีเซ็ตรหัสผ่าน',
      'Update Password': 'อัปเดตรหัสผ่าน',
      'Email': 'อีเมล',
      'Password': 'รหัสผ่าน',
      'New Password': 'รหัสผ่านใหม่',
      'Confirm Password': 'ยืนยันรหัสผ่าน',
      'At least 8 characters': 'อย่างน้อย 8 ตัวอักษร',
      'Show': 'แสดง',
      'Hide': 'ซ่อน',
      'Log Out': 'ออกจากระบบ',
      'Log Out?': 'ออกจากระบบหรือไม่?',
      'Sync Now': 'ซิงค์ตอนนี้',
      'Upload Local Data': 'อัปโหลดข้อมูลในเครื่อง',
      'Upload / Merge Local Data': 'อัปโหลด / รวมข้อมูลในเครื่อง',
      'Synced': 'ซิงค์แล้ว',
      'Syncing': 'กำลังซิงค์',
      'Syncing…': 'กำลังซิงค์…',
      'Uploading…': 'กำลังอัปโหลด…',
      'Offline': 'ออฟไลน์',
      'Offline · {n}': 'ออฟไลน์ · {n}',
      'Sync issue': 'ปัญหาการซิงค์',
      'Up to date': 'เป็นปัจจุบันแล้ว',
      'Migrating local data…': 'กำลังย้ายข้อมูลในเครื่อง…',
      'Offline — changes queued': 'ออฟไลน์ — รอซิงค์การเปลี่ยนแปลง',
      'Sync error': 'ซิงค์ผิดพลาด',
      'Not synced yet': 'ยังไม่ได้ซิงค์',
      'Just now': 'เมื่อสักครู่',
      '{n}s ago': '{n} วินาทีที่แล้ว',
      '{n}m ago': '{n} นาทีที่แล้ว',
      '{n} change(s) queued to upload': 'มี {n} การเปลี่ยนแปลงรออัปโหลด',
      'Cloud Sync': 'ซิงค์คลาวด์',
      'Status': 'สถานะ',
      'Queued Changes': 'รายการรอซิงค์',
      'Last synced': 'ซิงค์ล่าสุด',
      'Local entries on this device are never deleted when signing out.': 'บันทึกในเครื่องนี้จะไม่ถูกลบเมื่อออกจากระบบ',
      'Logging out keeps all local diary entries safe on this device.': 'การออกจากระบบจะเก็บบันทึกในเครื่องไว้ทั้งหมดอย่างปลอดภัย',
      'Your locally stored diary entries, photos, videos, and backups on this device will NOT be deleted.': 'บันทึก รูปภาพ วิดีโอ และข้อมูลสำรองในอุปกรณ์นี้จะไม่ถูกลบ',
      'You have {n} unsynced change(s) queued. They will stay saved locally and upload next time you sign in.': 'มี {n} การเปลี่ยนแปลงที่ยังไม่ได้ซิงค์ ข้อมูลจะถูกเก็บไว้ในเครื่องและอัปโหลดเมื่อเข้าสู่ระบบครั้งถัดไป',
      'Please enter a valid email address.': 'กรุณากรอกอีเมลให้ถูกต้อง',
      'Password must be at least 8 characters long.': 'รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร',
      'Passwords do not match.': 'รหัสผ่านไม่ตรงกัน',
      'Account created! Please check your email and click the verification link to sign in.': 'สร้างบัญชีแล้ว! กรุณาตรวจสอบอีเมลและคลิกลิงก์ยืนยันก่อนเข้าสู่ระบบ',
      'If an account exists for that email, a password reset link has been sent.': 'หากมีบัญชีที่ใช้อีเมลนี้ ระบบได้ส่งลิงก์รีเซ็ตรหัสผ่านไปแล้ว',
      'Your password has been updated!': 'อัปเดตรหัสผ่านเรียบร้อยแล้ว!',
      'Sync Existing Local Data?': 'ซิงค์ข้อมูลเดิมในเครื่องหรือไม่?',
      'We found existing diary data stored locally on this device. Upload and merge it safely into your cloud account. Your local data will NOT be deleted.': 'พบข้อมูลไดอารี่ที่เก็บไว้ในอุปกรณ์นี้ คุณสามารถอัปโหลดและรวมเข้ากับบัญชีคลาวด์ได้อย่างปลอดภัย ข้อมูลในเครื่องจะไม่ถูกลบ',
      'Local Posts': 'โพสต์ในเครื่อง',
      'Cloud Posts': 'โพสต์บนคลาวด์',
      'Highlights / Drafts': 'ไฮไลต์ / แบบร่าง',
      'Matching ID Conflicts': 'โพสต์ที่ ID ตรงกัน',
      'Keep Newer (Recommended)': 'เก็บเวอร์ชันล่าสุด (แนะนำ)',
      'Merges both devices and keeps the latest version of matching posts.': 'รวมข้อมูลทั้งสองอุปกรณ์และเก็บเวอร์ชันที่ใหม่กว่าเมื่อ ID ตรงกัน',
      'Keep Cloud Version': 'เก็บเวอร์ชันบนคลาวด์',
      'Uploads local-only posts while keeping existing cloud posts on conflicts.': 'อัปโหลดเฉพาะโพสต์ที่ยังไม่มีบนคลาวด์ และคงโพสต์บนคลาวด์เดิมไว้',
      'Keep Local Version': 'เก็บเวอร์ชันในเครื่อง',
      'Overwrites conflicting cloud posts with this device’s version.': 'ใช้เวอร์ชันในอุปกรณ์นี้แทนที่โพสต์บนคลาวด์ที่ขัดแย้งกัน',
      'Skip for Now': 'ข้ามไปก่อน',
      'Upload & Merge': 'อัปโหลดและรวมข้อมูล',
      'Migration complete! {u} uploaded, {s} unchanged/kept. Your local data remains intact.': 'ย้ายข้อมูลเสร็จสมบูรณ์! อัปโหลด {u} รายการ และคงไว้ {s} รายการ ข้อมูลในเครื่องยังคงอยู่ครบถ้วน',
      'media': 'สื่อ',
      'Access your diary across iPad, Samsung, and desktop.': 'เข้าถึงไดอารี่ของคุณได้ทั้งบน iPad, Samsung และคอมพิวเตอร์',
      'Keep your private diary synced securely in the cloud.': 'ซิงค์ไดอารี่ส่วนตัวของคุณอย่างปลอดภัยบนคลาวด์',
      'Enter your email and we’ll send a password reset link.': 'กรอกอีเมลของคุณเพื่อรับลิงก์สำหรับรีเซ็ตรหัสผ่าน',
      'Choose a strong new password for your account.': 'ตั้งรหัสผ่านใหม่ที่รัดกุมสำหรับบัญชีของคุณ',
      'Supabase is not connected yet. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to activate sign-in and sync.': 'ยังไม่ได้เชื่อมต่อ Supabase กรุณาตั้งค่า VITE_SUPABASE_URL และ VITE_SUPABASE_ANON_KEY เพื่อเปิดใช้การเข้าสู่ระบบและการซิงค์',
      'Supabase connected · Not signed in': 'เชื่อมต่อ Supabase แล้ว · ยังไม่ได้เข้าสู่ระบบ',
      'Authentication error': 'เกิดข้อผิดพลาดในการยืนยันตัวตน',
      'Cloud sync error': 'เกิดข้อผิดพลาดในการซิงค์คลาวด์',
      'Retry Sign In': 'ลองเข้าสู่ระบบอีกครั้ง',
      'View details': 'ดูรายละเอียด',
    };
    for (const k in add) {
      if (!Object.prototype.hasOwnProperty.call(w.TH, k)) w.TH[k] = add[k];
    }
  }

  private tr(en: string, vars?: Record<string, string | number>): string {
    return this.host ? this.host.tr(en, vars) : en;
  }

  private injectStyles(): void {
    if (this.styleInjected) return;
    this.styleInjected = true;
    const st = document.createElement('style');
    st.id = 'cs-styles';
    st.textContent = `
      .cs-badge{pointer-events:auto;margin-left:auto;display:inline-flex;align-items:center;gap:.35rem;padding:.24rem .62rem;border-radius:999px;font-size:.72rem;font-weight:600;line-height:1.1;background:var(--card);color:var(--mute);border:1px solid var(--line);box-shadow:0 2px 8px rgba(0,0,0,.18);cursor:pointer;transition:opacity .2s,color .2s,border-color .2s}
      .cs-badge:hover{color:var(--ink);border-color:var(--brand)}
      .cs-badge.hidden{display:none}
      .cs-dot{width:7px;height:7px;border-radius:999px;background:var(--mute);flex:none}
      .cs-badge[data-state="synced"] .cs-dot{background:#10b981}
      .cs-badge[data-state="signed_out"] .cs-dot{background:var(--brand)}
      .cs-badge[data-state="syncing"] .cs-dot,.cs-badge[data-state="migrating"] .cs-dot{background:var(--brand);animation:p 1s infinite}
      .cs-badge[data-state="offline"] .cs-dot{background:#f59e0b}
      .cs-badge[data-state="error"] .cs-dot{background:#ef4444}
      .cs-card{border:1px solid var(--line);border-radius:14px;padding:.75rem;margin-bottom:.75rem;background:rgba(var(--brand-rgb),.04)}
      .cs-ov{position:fixed;inset:0;left:var(--gx,0px);right:var(--gx,0px);z-index:95;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);padding:1rem;overflow-y:auto}
      .cs-dlg{width:100%;max-width:24rem;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:1.25rem;padding:1.25rem;box-shadow:0 16px 40px rgba(0,0,0,.32)}
      .cs-in{width:100%;border:1px solid var(--line);border-radius:.75rem;padding:.58rem .78rem;font-size:.95rem;background:var(--bg);color:var(--ink);box-sizing:border-box}
      .cs-in:focus{outline:2px solid var(--brand);outline-offset:1px;border-color:transparent}
      .cs-pw-wrap{position:relative}
      .cs-pw-wrap .cs-in{padding-right:3.1rem}
      .cs-pw-tgl{position:absolute;right:.45rem;top:50%;transform:translateY(-50%);font-size:.75rem;font-weight:600;color:var(--mute);padding:.25rem .45rem;cursor:pointer}
      .cs-pw-tgl:hover{color:var(--brand)}
      .cs-msg{border-radius:.75rem;padding:.55rem .75rem;font-size:.82rem;line-height:1.35;margin-top:.65rem}
      .cs-msg-err{border:1px solid #ef4444;color:#ef4444;background:rgba(239,68,68,.08)}
      .cs-msg-ok{border:1px solid #10b981;color:#10b981;background:rgba(16,185,129,.08)}
      .cs-prog{height:8px;width:100%;border-radius:999px;background:var(--line);overflow:hidden;margin-top:.5rem}
      .cs-prog>div{height:100%;background:var(--brand);transition:width .2s ease}
      .cs-opt{display:flex;gap:.55rem;align-items:flex-start;border:1px solid var(--line);border-radius:.75rem;padding:.55rem .7rem;cursor:pointer;font-size:.85rem}
      .cs-opt input{margin-top:.2rem;accent-color:var(--brand)}
      .cs-opt:has(input:checked){border-color:var(--brand);background:rgba(var(--brand-rgb),.08)}
      .cs-stats{display:grid;grid-template-columns:1fr 1fr;gap:.5rem;margin:.75rem 0}
      .cs-stat{border:1px solid var(--line);border-radius:.75rem;padding:.55rem .65rem;background:var(--bg)}
      .cs-stat b{display:block;font-size:1.05rem}
      .cs-stat span{display:block;font-size:.72rem;color:var(--mute)}
      body.pv .cs-badge,body.wp-prev .cs-badge{display:none!important}
      #ptop.sopen .cs-badge{opacity:0;pointer-events:none}
    `;
    document.head.appendChild(st);
  }

  private mountStatusBadge(): void {
    if (this.badgeEl) return;
    const container = document.querySelector('#ptop .in');
    if (!container) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'cs-badge';
    btn.className = 'cs-badge hidden';
    btn.setAttribute('aria-live', 'polite');
    btn.innerHTML = '<span class="cs-dot" aria-hidden="true"></span><span class="cs-lbl"></span>';
    btn.addEventListener('click', () => {
      if (this.currentStatus.userId) {
        this.openSyncDetailsModal();
      } else {
        this.openAuthModal('login');
      }
    });
    container.appendChild(btn);
    this.badgeEl = btn;
  }

  private updateStatusBadge(): void {
    if (!this.badgeEl) return;
    const s = this.currentStatus;
    const lbl = this.badgeEl.querySelector('.cs-lbl');
    if (!lbl) return;

    if (s.state === 'unconfigured') {
      this.badgeEl.classList.add('hidden');
      return;
    }
    this.badgeEl.classList.remove('hidden');
    this.badgeEl.dataset.state = s.state;

    if (s.state === 'signed_out') {
      lbl.textContent = this.tr('Sign In');
    } else if (s.state === 'synced') {
      lbl.textContent = s.pendingCount > 0 ? `${s.pendingCount} pending` : this.tr('Synced');
    } else if (s.state === 'syncing') {
      lbl.textContent = this.tr('Syncing…');
    } else if (s.state === 'migrating') {
      lbl.textContent = this.tr('Uploading…');
    } else if (s.state === 'offline') {
      lbl.textContent =
        s.pendingCount > 0
          ? this.tr('Offline · {n}', { n: s.pendingCount })
          : this.tr('Offline');
    } else if (s.state === 'error') {
      lbl.textContent = s.authError && !s.userId ? this.tr('Sign In') : this.tr('Sync issue');
    }
  }

  private updateAccountCardInPlace(): void {
    const slot = document.getElementById('cs-account-slot');
    if (slot) {
      slot.innerHTML = this.renderAccountInnerHtml();
    }
  }

  public renderAccountSectionHtml(): string {
    return `<div id="cs-account-slot" class="mb-4 border-b bl pb-3">${this.renderAccountInnerHtml()}</div>`;
  }

  private renderAccountInnerHtml(): string {
    const s = this.currentStatus;
    const title = `<h3 class="mb-1 text-sm font-semibold">${safeEsc(this.tr('Account & Cloud Sync'))}</h3>`;

    // State 1: Supabase not configured in build environment
    if (s.state === 'unconfigured' || !isSupabaseConfigured) {
      const warn = configWarning
        ? `<div class="cs-msg cs-msg-err" role="alert">${safeEsc(configWarning)}</div>`
        : '';
      return `${title}
        <div class="cs-card" data-cs-state="unconfigured">
          <p class="flex items-center gap-1.5 text-xs font-semibold">
            <span style="display:inline-block;width:7px;height:7px;border-radius:999px;background:#f59e0b"></span>
            <span>${safeEsc(this.tr('Cloud sync is not configured yet'))}</span>
          </p>
          <p class="mute mt-1 text-xs">${safeEsc(this.tr('Your diary works completely offline on this device. To enable accounts and real-time sync across iPad & Samsung, set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY and run /supabase/schema.sql (see SUPABASE_SETUP.md).'))}</p>
          ${warn}
        </div>`;
    }

    // State 2 & 3: Configured — either Authentication Error or Signed Out (ready for real Supabase Auth)
    if (!s.userId) {
      const hasAuthErr = Boolean(s.authError);
      const statusDot = hasAuthErr ? '#ef4444' : '#10b981';
      const statusText = hasAuthErr
        ? this.tr('Authentication error')
        : this.tr('Supabase connected · Not signed in');
      return `${title}
        <div class="cs-card" data-cs-state="${hasAuthErr ? 'auth_error' : 'signed_out'}">
          <p class="flex items-center gap-1.5 text-xs font-semibold">
            <span style="display:inline-block;width:7px;height:7px;border-radius:999px;background:${statusDot}"></span>
            <span>${safeEsc(statusText)}</span>
          </p>
          <p class="mute mt-1 text-xs">${safeEsc(this.tr('Sign in to sync your diary, photos, threads, and settings in real time across iPad, Samsung, and desktop. Your local entries stay safe on this device.'))}</p>
          ${hasAuthErr ? `<div class="cs-msg cs-msg-err" role="alert">${safeEsc(s.authError || '')}</div>` : ''}
          <div class="mt-2.5 flex gap-2">
            <button type="button" class="btn pri flex-1 justify-center" data-cs-act="login">${safeEsc(hasAuthErr ? this.tr('Retry Sign In') : this.tr('Sign In'))}</button>
            <button type="button" class="btn gh flex-1 justify-center" data-cs-act="register">${safeEsc(this.tr('Create Account'))}</button>
          </div>
        </div>`;
    }

    const stateLabel: Record<string, string> = {
      synced: this.tr('Up to date'),
      syncing: this.tr('Syncing…'),
      migrating: this.tr('Migrating local data…'),
      offline: this.tr('Offline — changes queued'),
      error: this.tr('Sync error'),
    };
    const dotColor: Record<string, string> = {
      synced: '#10b981',
      syncing: 'var(--brand)',
      migrating: 'var(--brand)',
      offline: '#f59e0b',
      error: '#ef4444',
    };

    return `${title}
      <div class="cs-card">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="truncate text-sm font-semibold">${safeEsc(s.email || this.tr('Signed in'))}</p>
            <p class="mute mt-0.5 flex items-center gap-1.5 text-xs">
              <span style="display:inline-block;width:7px;height:7px;border-radius:999px;background:${dotColor[s.state] || 'var(--mute)'}"></span>
              <span>${safeEsc(stateLabel[s.state] || s.state)} · ${safeEsc(fmtRelative(s.lastSyncedAt, (k, v) => this.tr(k, v)))}</span>
            </p>
          </div>
        </div>
        ${s.pendingCount > 0 ? `<p class="mute mt-1 text-xs">${safeEsc(this.tr('{n} change(s) queued to upload', { n: s.pendingCount }))}</p>` : ''}
        ${s.errorMessage ? `<div class="cs-msg cs-msg-err">${safeEsc(s.errorMessage)}</div>` : ''}
        <div class="mt-2.5 flex flex-wrap gap-2">
          <button type="button" class="btn gh text-xs" data-cs-act="sync">${safeEsc(this.tr('Sync Now'))}</button>
          <button type="button" class="btn gh text-xs" data-cs-act="migrate">${safeEsc(this.tr('Upload Local Data'))}</button>
          <button type="button" class="btn gh text-xs" data-cs-act="logout" style="color:#ef4444">${safeEsc(this.tr('Log Out'))}</button>
        </div>
      </div>`;
  }

  private closeModal(): void {
    if (this.modalEl) {
      this.modalEl.remove();
      this.modalEl = null;
    }
    document.removeEventListener('keydown', this.onModalEsc, true);
  }

  private onModalEsc = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && this.modalEl) {
      e.stopImmediatePropagation();
      e.preventDefault();
      this.closeModal();
    }
  };

  private openModalShell(content: HTMLElement, closeOnBackdrop = true): void {
    this.closeModal();
    const ov = document.createElement('div');
    ov.className = 'cs-ov';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    const card = document.createElement('div');
    card.className = 'cs-dlg';
    card.appendChild(content);
    ov.appendChild(card);
    if (closeOnBackdrop) {
      ov.addEventListener('click', (e) => {
        if (e.target === ov) this.closeModal();
      });
    }
    document.body.appendChild(ov);
    this.modalEl = ov;
    document.addEventListener('keydown', this.onModalEsc, true);
  }

  public openAuthModal(initialMode: AuthMode = 'login'): void {
    const modeRef: { mode: AuthMode } = { mode: initialMode };

    const render = () => {
      const mode = modeRef.mode;
      const wrap = document.createElement('div');

      const titles: Record<AuthMode, string> = {
        login: this.tr('Sign In'),
        register: this.tr('Create Account'),
        forgot: this.tr('Reset Password'),
        recovery: this.tr('Set New Password'),
      };
      const subtitles: Record<AuthMode, string> = {
        login: this.tr('Access your diary across iPad, Samsung, and desktop.'),
        register: this.tr('Keep your private diary synced securely in the cloud.'),
        forgot: this.tr('Enter your email and we’ll send a password reset link.'),
        recovery: this.tr('Choose a strong new password for your account.'),
      };

      const configuredNote = !isSupabaseConfigured
        ? `<div class="cs-msg cs-msg-err" role="alert">${safeEsc(this.tr('Supabase is not connected yet. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to activate sign-in and sync.'))}</div>`
        : '';

      wrap.innerHTML = `
        <div class="flex items-start justify-between gap-2">
          <div>
            <h2 class="text-lg font-bold">${safeEsc(titles[mode])}</h2>
            <p class="mute mt-0.5 text-xs">${safeEsc(subtitles[mode])}</p>
          </div>
          <button type="button" class="mute px-2 text-2xl leading-none" data-close aria-label="${safeEsc(this.tr('Close'))}">×</button>
        </div>
        ${configuredNote}
        <form data-form class="mt-3 space-y-3" novalidate>
          ${
            mode !== 'recovery'
              ? `<div>
                  <label class="mb-1 block text-xs font-semibold" for="cs-email">${safeEsc(this.tr('Email'))}</label>
                  <input id="cs-email" type="email" autocomplete="email" inputmode="email" required class="cs-in" placeholder="you@example.com">
                </div>`
              : ''
          }
          ${
            mode !== 'forgot'
              ? `<div>
                  <label class="mb-1 block text-xs font-semibold" for="cs-pw">${safeEsc(mode === 'recovery' ? this.tr('New Password') : this.tr('Password'))}</label>
                  <div class="cs-pw-wrap">
                    <input id="cs-pw" type="password" autocomplete="${mode === 'login' ? 'current-password' : 'new-password'}" required class="cs-in" placeholder="${safeEsc(mode === 'login' ? '••••••••' : this.tr('At least 8 characters'))}">
                    <button type="button" class="cs-pw-tgl" data-pwt="cs-pw">${safeEsc(this.tr('Show'))}</button>
                  </div>
                </div>`
              : ''
          }
          ${
            mode === 'register' || mode === 'recovery'
              ? `<div>
                  <label class="mb-1 block text-xs font-semibold" for="cs-pw2">${safeEsc(this.tr('Confirm Password'))}</label>
                  <div class="cs-pw-wrap">
                    <input id="cs-pw2" type="password" autocomplete="new-password" required class="cs-in" placeholder="••••••••">
                    <button type="button" class="cs-pw-tgl" data-pwt="cs-pw2">${safeEsc(this.tr('Show'))}</button>
                  </div>
                </div>`
              : ''
          }
          <div data-msg></div>
          <button type="submit" class="btn pri w-full justify-center py-2.5" ${!isSupabaseConfigured ? 'disabled' : ''}>
            ${safeEsc(
              mode === 'login'
                ? this.tr('Sign In')
                : mode === 'register'
                ? this.tr('Create Account')
                : mode === 'forgot'
                ? this.tr('Send Reset Link')
                : this.tr('Update Password')
            )}
          </button>
        </form>
        <div class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t bl pt-3 text-xs">
          ${
            mode === 'login'
              ? `<button type="button" class="lnk text-xs" data-go="forgot">${safeEsc(this.tr('Forgot password?'))}</button>
                 <button type="button" class="lnk text-xs" data-go="register">${safeEsc(this.tr('Create an account'))}</button>`
              : mode === 'register'
              ? `<span class="mute">${safeEsc(this.tr('Already have an account?'))}</span>
                 <button type="button" class="lnk text-xs" data-go="login">${safeEsc(this.tr('Sign In'))}</button>`
              : `<button type="button" class="lnk text-xs" data-go="login">${safeEsc(this.tr('Back to Sign In'))}</button>`
          }
        </div>
        <p class="mute mt-2 text-center text-[11px]">${safeEsc(this.tr('Local entries on this device are never deleted when signing out.'))}</p>
      `;

      const msgEl = wrap.querySelector('[data-msg]') as HTMLElement;
      const showMsg = (ok: boolean, text: string) => {
        msgEl.className = `cs-msg ${ok ? 'cs-msg-ok' : 'cs-msg-err'}`;
        msgEl.textContent = text;
        msgEl.setAttribute('role', ok ? 'status' : 'alert');
      };

      wrap.querySelector('[data-close]')?.addEventListener('click', () => this.closeModal());
      wrap.querySelectorAll('[data-go]').forEach((b) => {
        b.addEventListener('click', () => {
          modeRef.mode = (b as HTMLElement).dataset.go as AuthMode;
          this.openModalShell(render());
        });
      });
      wrap.querySelectorAll('[data-pwt]').forEach((b) => {
        b.addEventListener('click', () => {
          const id = (b as HTMLElement).dataset.pwt!;
          const inp = wrap.querySelector(`#${id}`) as HTMLInputElement | null;
          if (!inp) return;
          const next = inp.type === 'password' ? 'text' : 'password';
          inp.type = next;
          b.textContent = next === 'text' ? this.tr('Hide') : this.tr('Show');
        });
      });

      const form = wrap.querySelector('[data-form]') as HTMLFormElement;
      const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement;

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!supabase) return;
        const email = ((wrap.querySelector('#cs-email') as HTMLInputElement | null)?.value || '').trim();
        const pw = (wrap.querySelector('#cs-pw') as HTMLInputElement | null)?.value || '';
        const pw2 = (wrap.querySelector('#cs-pw2') as HTMLInputElement | null)?.value || '';

        if (mode !== 'recovery' && !EMAIL_RE.test(email)) {
          showMsg(false, this.tr('Please enter a valid email address.'));
          return;
        }
        if (mode !== 'forgot' && pw.length < (mode === 'login' ? 1 : 8)) {
          showMsg(false, this.tr('Password must be at least 8 characters long.'));
          return;
        }
        if ((mode === 'register' || mode === 'recovery') && pw !== pw2) {
          showMsg(false, this.tr('Passwords do not match.'));
          return;
        }

        submitBtn.disabled = true;
        msgEl.textContent = '';
        msgEl.className = '';

        try {
          if (mode === 'login') {
            const { data, error } = await supabase.auth.signInWithPassword({ email, password: pw });
            if (error) {
              showMsg(false, friendlyAuthError(error.message));
              return;
            }
            if (data.user) {
              this.closeModal();
            }
          } else if (mode === 'register') {
            const redirectTo = window.location.origin + window.location.pathname;
            const { data, error } = await supabase.auth.signUp({
              email,
              password: pw,
              options: { emailRedirectTo: redirectTo },
            });
            if (error) {
              showMsg(false, friendlyAuthError(error.message));
              return;
            }
            if (!data.session) {
              showMsg(
                true,
                this.tr('Account created! Please check your email and click the verification link to sign in.')
              );
              return;
            }
            this.closeModal();
          } else if (mode === 'forgot') {
            const redirectTo = window.location.origin + window.location.pathname;
            const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo });
            if (error) {
              showMsg(false, friendlyAuthError(error.message));
              return;
            }
            showMsg(
              true,
              this.tr('If an account exists for that email, a password reset link has been sent.')
            );
          } else if (mode === 'recovery') {
            const { error } = await supabase.auth.updateUser({ password: pw });
            if (error) {
              showMsg(false, friendlyAuthError(error.message));
              return;
            }
            showMsg(true, this.tr('Your password has been updated!'));
            window.setTimeout(() => this.closeModal(), 1200);
          }
        } finally {
          submitBtn.disabled = !isSupabaseConfigured;
        }
      });

      return wrap;
    };

    this.openModalShell(render());
  }

  public openSyncDetailsModal(): void {
    const s = this.currentStatus;
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <div class="flex items-start justify-between gap-2">
        <div>
          <h2 class="text-lg font-bold">${safeEsc(this.tr('Cloud Sync'))}</h2>
          <p class="mute text-xs">${safeEsc(s.email || '')}</p>
        </div>
        <button type="button" class="mute px-2 text-2xl leading-none" data-close aria-label="${safeEsc(this.tr('Close'))}">×</button>
      </div>
      <div class="cs-stats">
        <div class="cs-stat"><b>${safeEsc(s.state === 'synced' ? this.tr('Synced') : s.state === 'offline' ? this.tr('Offline') : s.state === 'syncing' ? this.tr('Syncing') : s.state === 'error' ? this.tr('Error') : s.state)}</b><span>${safeEsc(this.tr('Status'))}</span></div>
        <div class="cs-stat"><b>${s.pendingCount}</b><span>${safeEsc(this.tr('Queued Changes'))}</span></div>
      </div>
      <p class="mute text-xs">${safeEsc(this.tr('Last synced'))}: ${safeEsc(fmtRelative(s.lastSyncedAt, (k, v) => this.tr(k, v)))}</p>
      ${s.errorMessage ? `<div class="cs-msg cs-msg-err">${safeEsc(s.errorMessage)}</div>` : ''}
      <div class="mt-4 flex flex-col gap-2">
        <button type="button" class="btn pri w-full justify-center" data-sync>${safeEsc(this.tr('Sync Now'))}</button>
        <button type="button" class="btn gh w-full justify-center" data-mig>${safeEsc(this.tr('Upload / Merge Local Data'))}</button>
        <button type="button" class="btn gh w-full justify-center" data-out style="color:#ef4444">${safeEsc(this.tr('Log Out'))}</button>
      </div>
      <p class="mute mt-2 text-center text-[11px]">${safeEsc(this.tr('Logging out keeps all local diary entries safe on this device.'))}</p>
    `;

    wrap.querySelector('[data-close]')?.addEventListener('click', () => this.closeModal());
    wrap.querySelector('[data-sync]')?.addEventListener('click', async () => {
      this.closeModal();
      await this.engine.pullAll();
    });
    wrap.querySelector('[data-mig]')?.addEventListener('click', () => {
      if (s.userId) void this.openMigrationPrompt(s.userId, true);
    });
    wrap.querySelector('[data-out]')?.addEventListener('click', async () => {
      this.closeModal();
      await this.confirmAndLogout();
    });

    this.openModalShell(wrap);
  }

  public async openMigrationPrompt(userId: string, force = false): Promise<void> {
    if (!supabase) return;
    let summary: MigrationSummary;
    try {
      summary = await this.engine.inspectMigration(userId);
    } catch (err) {
      console.error('Migration inspection failed:', err);
      return;
    }

    if (!force && !summary.hasAnyLocalData) {
      await this.engine.markUserMigrated(userId);
      await this.engine.pullAll();
      return;
    }

    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <h2 class="text-lg font-bold">${safeEsc(this.tr('Sync Existing Local Data?'))}</h2>
      <p class="mute mt-1 text-xs">${safeEsc(this.tr('We found existing diary data stored locally on this device. Upload and merge it safely into your cloud account. Your local data will NOT be deleted.'))}</p>
      <div class="cs-stats">
        <div class="cs-stat"><b>${summary.localPosts}</b><span>${safeEsc(this.tr('Local Posts'))}${summary.localMedia ? ` (${summary.localMedia} ${safeEsc(this.tr('media'))})` : ''}</span></div>
        <div class="cs-stat"><b>${summary.cloudPosts}</b><span>${safeEsc(this.tr('Cloud Posts'))}</span></div>
        <div class="cs-stat"><b>${summary.localHighlights} / ${summary.localDrafts}</b><span>${safeEsc(this.tr('Highlights / Drafts'))}</span></div>
        <div class="cs-stat"><b>${summary.conflictPostCount}</b><span>${safeEsc(this.tr('Matching ID Conflicts'))}</span></div>
      </div>
      <div class="space-y-1.5 text-xs">
        <label class="cs-opt"><input type="radio" name="cs-strat" value="newer" checked><span><b>${safeEsc(this.tr('Keep Newer (Recommended)'))}</b><br><span class="mute">${safeEsc(this.tr('Merges both devices and keeps the latest version of matching posts.'))}</span></span></label>
        <label class="cs-opt"><input type="radio" name="cs-strat" value="cloud"><span><b>${safeEsc(this.tr('Keep Cloud Version'))}</b><br><span class="mute">${safeEsc(this.tr('Uploads local-only posts while keeping existing cloud posts on conflicts.'))}</span></span></label>
        <label class="cs-opt"><input type="radio" name="cs-strat" value="local"><span><b>${safeEsc(this.tr('Keep Local Version'))}</b><br><span class="mute">${safeEsc(this.tr('Overwrites conflicting cloud posts with this device’s version.'))}</span></span></label>
      </div>
      <div data-prog-area class="mt-3 hidden">
        <p data-prog-lbl class="mute text-xs"></p>
        <div class="cs-prog"><div data-prog-bar style="width:0%"></div></div>
      </div>
      <div data-msg></div>
      <div class="mt-4 flex gap-2">
        <button type="button" class="btn gh flex-1 justify-center" data-skip>${safeEsc(this.tr('Skip for Now'))}</button>
        <button type="button" class="btn pri flex-1 justify-center" data-go>${safeEsc(this.tr('Upload & Merge'))}</button>
      </div>
    `;

    const skipBtn = wrap.querySelector('[data-skip]') as HTMLButtonElement;
    const goBtn = wrap.querySelector('[data-go]') as HTMLButtonElement;
    const progArea = wrap.querySelector('[data-prog-area]') as HTMLElement;
    const progLbl = wrap.querySelector('[data-prog-lbl]') as HTMLElement;
    const progBar = wrap.querySelector('[data-prog-bar]') as HTMLElement;
    const msgEl = wrap.querySelector('[data-msg]') as HTMLElement;

    skipBtn.addEventListener('click', () => {
      this.closeModal();
      void this.engine.pullAll();
    });

    goBtn.addEventListener('click', async () => {
      const checked = wrap.querySelector('input[name="cs-strat"]:checked') as HTMLInputElement | null;
      const strategy = (checked?.value || 'newer') as ConflictStrategy;
      goBtn.disabled = true;
      skipBtn.disabled = true;
      progArea.classList.remove('hidden');
      msgEl.className = '';
      msgEl.textContent = '';

      try {
        const res = await this.engine.runMigration(userId, strategy, (done, total, label) => {
          const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
          progBar.style.width = `${pct}%`;
          progLbl.textContent = label;
        });
        progBar.style.width = '100%';
        msgEl.className = 'cs-msg cs-msg-ok';
        msgEl.textContent = this.tr(
          'Migration complete! {u} uploaded, {s} unchanged/kept. Your local data remains intact.',
          { u: res.uploadedPosts, s: res.skippedPosts }
        );
        skipBtn.textContent = this.tr('Done');
        skipBtn.disabled = false;
        skipBtn.onclick = () => this.closeModal();
      } catch (err) {
        msgEl.className = 'cs-msg cs-msg-err';
        msgEl.textContent =
          err instanceof Error
            ? `${err.message} — Progress was saved; you can safely retry.`
            : 'Migration interrupted. Progress was saved; you can safely retry.';
        goBtn.disabled = false;
        skipBtn.disabled = false;
      }
    });

    this.openModalShell(wrap, false);
  }

  public async confirmAndLogout(): Promise<void> {
    if (!supabase) return;
    const pending = this.currentStatus.pendingCount;
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <h2 class="text-lg font-bold">${safeEsc(this.tr('Log Out?'))}</h2>
      <p class="mute mt-1 text-sm">${safeEsc(this.tr('Your locally stored diary entries, photos, videos, and backups on this device will NOT be deleted.'))}</p>
      ${pending > 0 ? `<div class="cs-msg cs-msg-err">${safeEsc(this.tr('You have {n} unsynced change(s) queued. They will stay saved locally and upload next time you sign in.', { n: pending }))}</div>` : ''}
      <div class="mt-4 flex justify-end gap-2">
        <button type="button" class="btn gh" data-no>${safeEsc(this.tr('Cancel'))}</button>
        <button type="button" class="btn" data-yes style="background:#ef4444;color:#fff">${safeEsc(this.tr('Log Out'))}</button>
      </div>
    `;
    wrap.querySelector('[data-no]')?.addEventListener('click', () => this.closeModal());
    wrap.querySelector('[data-yes]')?.addEventListener('click', async () => {
      this.closeModal();
      await supabase?.auth.signOut();
      this.engine.deactivateUser();
      this.host?.refreshSettingsPanel();
    });
    this.openModalShell(wrap);
  }
}
