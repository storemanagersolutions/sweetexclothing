/* Store Manager PWA — offline-first POS, stock, credit and dual-currency accounting.
 * Talks to the Apps Script backend (Api.gs). No build step, no libraries.
 */
'use strict';

const APP_VERSION = '2.2.1';
const PIN_ROUNDS_DEFAULT = 100;
const ICON_SRC = (typeof window !== 'undefined' && window.SM_ICON) || 'icons/icon-192.png';
const AUTO_SYNC_MS = 120000;   // push + pull every 2 minutes while the app is open
const PUSH_BATCH = 50;
// Running inside the Apps Script web app (App.html)? Then talk to the server via google.script.run.
const GAS = typeof google !== 'undefined' && google.script && google.script.run;

/* =====================================================================
 * Storage (IndexedDB key/value)
 * ===================================================================== */
/* Several copies of this app can live on one web address (e.g. two GitHub Pages sites on <you>.github.io).
 * The first copy keeps the original storage names (so phones already set up keep working);
 * any other copy gets its own, so they never share a device login or unsynced sales. */
const APP_NS = (() => {
  if (GAS || window.Capacitor) return '';
  const dir = location.pathname.replace(/[^/]*$/, '');
  try {
    let owner = localStorage.getItem('sm-owner');
    if (!owner) { localStorage.setItem('sm-owner', dir); owner = dir; }
    return owner === dir ? '' : dir;
  } catch (e) { return ''; }
})();
const lsKey = (k) => (APP_NS ? APP_NS + '|' : '') + k;
const KV = (() => {
  let dbp;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('store-manager' + (APP_NS ? ':' + APP_NS : ''), 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction('kv', mode);
      const out = fn(t.objectStore('kv'));
      t.oncomplete = () => res(out && out.result);
      t.onerror = () => rej(t.error);
    });
  };
  // Fallback when IndexedDB is unavailable (some embedded / private browsing contexts): localStorage, then memory.
  const mem = {};
  const ls = {
    get: async (k) => { try { const v = localStorage.getItem(lsKey('sm:' + k)); return v === null ? undefined : JSON.parse(v); } catch (e) { return mem[k]; } },
    set: async (k, v) => { try { localStorage.setItem(lsKey('sm:' + k), JSON.stringify(v)); } catch (e) { mem[k] = v; } },
    del: async (k) => { try { localStorage.removeItem(lsKey('sm:' + k)); } catch (e) { delete mem[k]; } }
  };
  let useLs = typeof indexedDB === 'undefined';
  const wrap = (name, fn) => async (k, v) => {
    if (useLs) return ls[name](k, v);
    try { return await fn(k, v); } catch (e) { useLs = true; return ls[name](k, v); }
  };
  return {
    get: wrap('get', (k) => tx('readonly', (s) => s.get(k))),
    set: wrap('set', (k, v) => tx('readwrite', (s) => s.put(v, k))),
    del: wrap('del', (k) => tx('readwrite', (s) => s.delete(k)))
  };
})();

/* =====================================================================
 * State
 * ===================================================================== */
const S = {
  cfg: null,        // { url, deviceId, deviceKey, deviceName }
  snap: null,       // last pull from the server
  queue: [],        // [{ rec, status: pending|sent|failed, error, createdAt }]
  journal: [],      // records created on this device (last 500), for history, receipts, shift totals
  session: null,    // { user, permissions, role, token, tokenExp }
  shift: null,      // open shift on this device
  counter: 0,       // receipt counter
  view: 'pos',
  cart: { lines: [], discountUSD: 0, customerId: '' },
  ui: { cat: 'All', q: '', showCart: false, adminTab: null, reportPeriod: 'today', reportStore: 'mine' },
  syncing: false,
  lastSync: null,
  lastError: '',
  admin: null       // cached adminData
};

const persist = {
  queue: () => KV.set('queue', S.queue),
  journal: () => KV.set('journal', S.journal.slice(-500)),
  snap: () => KV.set('snap', S.snap),
  session: () => KV.set('session', S.session),
  misc: () => KV.set('misc', { counter: S.counter, shift: S.shift, lastSync: S.lastSync, blocked: S.blocked || '', pinFails: S.pinFails || {} })
};

/* =====================================================================
 * Helpers
 * ===================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (v) => String(v === undefined || v === null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };
const r2 = (n) => Math.round((num(n) + Number.EPSILON) * 100) / 100;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));
const nowISO = () => new Date().toISOString();

/* ---------- icons (inline SVG, stroke style) ---------- */
const ICONS = {
  shield: '<path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6z"/><path d="m9 12 2 2 4-4"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  cart: '<circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2.5 3.5h2.6l2.5 11.6a1.8 1.8 0 0 0 1.8 1.4h8.3a1.8 1.8 0 0 0 1.8-1.4L21 7.5H6"/>',
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
  truck: '<path d="M2 6h12v10H2zM14 10h4l3 3v3h-7"/><circle cx="6" cy="18" r="2"/><circle cx="17.5" cy="18" r="2"/>',
  wallet: '<rect x="2.5" y="6" width="19" height="14" rx="2.5"/><path d="M2.5 10.5h19M16 15h2.5M5.5 6l9.5-3 1.2 3"/>',
  users: '<circle cx="9" cy="8" r="3.6"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.6 3.6 0 0 1 0 6.8M21.5 20a6.5 6.5 0 0 0-4-6"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7.5 16v-3M12 16V9M16.5 16V6"/>',
  sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  sync: '<path d="M20 11a8 8 0 0 0-14.3-4.6L4 8M4 13a8 8 0 0 0 14.3 4.6L20 16"/><path d="M4 3.5V8h4.5M20 20.5V16h-4.5"/>',
  logout: '<path d="M9 21H5.5A2.5 2.5 0 0 1 3 18.5v-13A2.5 2.5 0 0 1 5.5 3H9"/><path d="m16 17 5-5-5-5M21 12H9"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20.5 20.5-4.3-4.3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>', x: '<path d="M18 6 6 18M6 6l12 12"/>',
  check: '<path d="m4.5 12.5 5 5 10-11"/>', arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 7M9 7V4h6v3"/>',
  printer: '<path d="M6 9V3h12v6"/><rect x="2.5" y="9" width="19" height="8" rx="2"/><path d="M6 14h12v7H6z"/>',
  tag: '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
  swap: '<path d="M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7"/>',
  store: '<path d="M3 9.5 4.5 4h15L21 9.5M3 9.5a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0M4.5 12.5V20h15v-7.5"/><path d="M9.5 20v-5h5v5"/>',
  cash: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 9.5v5M18 9.5v5"/>',
  phone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  book: '<path d="M4 19.5V5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2zM4 19.5A2 2 0 0 0 6 21.5h14"/>',
  palette: '<path d="M12 3a9 9 0 0 0 0 18c1.1 0 1.8-.8 1.8-1.8 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.8 1.8-1.8H17a4 4 0 0 0 4-4C21 6.6 17 3 12 3z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7.5" r="1"/>',
  chat: '<path d="M21 11.5a8.4 8.4 0 0 1-12.4 7.4L3 21l2.1-5.4A8.5 8.5 0 1 1 21 11.5z"/>',
  bag: '<path d="M5 8h14l-1 13H6zM9 8V6a3 3 0 0 1 6 0v2"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',
  edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"/><circle cx="12" cy="13" r="3.5"/>',
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L12 5.6M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2"/>',
  alert: '<path d="M12 3 2 20h20zM12 10v4M12 17.5v.5"/>',
  bank: '<path d="M3 10h18L12 4zM5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>'
};
const icon = (name, size) => `<svg class="i ${size || ''}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;

const fmtUSD = (n) => curSym('USD') + num(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtLRD = (n) => (curTwo() ? curSym('LRD') + Math.round(num(n)).toLocaleString('en-US') : '');
const fmtCur = (n, c) => (c === 'USD' ? fmtUSD(n) : fmtLRD(n));
const fmtQty = (q) => (Math.round(num(q) * 100) / 100).toLocaleString('en-US');
const fmtDate = (d) => { const x = new Date(d); return isNaN(x) ? '' : x.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); };
const rate = () => num(S.snap && S.snap.rate) || 1;
const toUSD = (amt, cur) => (cur === 'USD' ? num(amt) : num(amt) / rate());
const toLRD = (amt, cur) => (cur === 'LRD' ? num(amt) : num(amt) * rate());
const setting = (k) => { const r = (S.snap && S.snap.settings || []).find((x) => x.Key === k); return r ? r.Value : undefined; };
const bool = (v) => v === true || String(v).toUpperCase() === 'TRUE';
/** Parts of the app the owner can switch off (Admin → Features). On unless switched off. */
const feature = (k) => { const v = setting('Feature_' + k); return !(v === false || String(v).toUpperCase() === 'FALSE'); };
const store = () => (S.snap && S.snap.store) || { Name: 'Store', Code: '', Type: 'SHOP' };
const storeName = (id) => { if (id === 'HQ') return 'Head Office'; const s = (S.snap.stores || []).find((x) => x.StoreID === id); return s ? s.Name : id; };
const can = (p) => !!S.session && (S.session.permissions[0] === '*' || S.session.permissions.indexOf(p) >= 0);
const canAny = (...ps) => ps.some(can);
const isOwner = () => S.session && S.session.role && S.session.role.RoleID === 'OWNER';
const productById = (id) => (S.snap.products || []).find((p) => p.ProductID === id);
const userName = (id) => { const u = (S.snap.users || []).find((x) => x.UserID === id); return u ? u.FullName : id; };
const isYard = (p) => /yard|metre|meter|kg|litre|liter|gallon/i.test(String(p.Unit || '').replace(/\(.*?\)/g, ''));
/** Colour / size label, e.g. "Blue / L". */
const optLabel = (p) => [p.Colour, p.Size].map((x) => String(x || '').trim()).filter(Boolean).join(' / ');
/** Full name with colour/size: "Ankara swirl — Blue". */
const pname = (p) => (p ? (optLabel(p) ? p.Name + ' — ' + optLabel(p) : p.Name) : '');
const hasPiece = (p) => num(p.PieceYards) > 0 && num(p.PiecePrice) > 0;
const OPTION_NAMES = ['Colour', 'Pattern', 'Design', 'Style'];
/** What the choices of a product are called: Colour (default), Pattern, Design, Style. */
const optWord = (p) => (p && p.OptionName) || 'Colour';
/** "3 patterns", "2 sizes", "4 colours" */
function optCount(items) {
  const n = items.length;
  const onlySizes = items.some((x) => x.Size) && !items.some((x) => x.Colour);
  const w = onlySizes ? 'size' : optWord(items[0]).toLowerCase();
  return n + ' ' + w + (n === 1 ? '' : 's');
}
const groupOf = (gid) => (S.snap.products || []).filter((x) => x.GroupID === gid);

async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function hashPin(pin, salt) {
  let h = String(pin);
  const rounds = num(S.snap && S.snap.pinRounds) || PIN_ROUNDS_DEFAULT;
  for (let i = 0; i < rounds; i++) h = await sha256hex(salt + ':' + h);
  return h;
}

function toast(msg, kind) {
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.textContent = msg;
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), kind === 'bad' ? 6000 : 3000);
}

/* =====================================================================
 * API
 * ===================================================================== */
function gasCall(payload) {
  return new Promise((resolve, reject) => {
    google.script.run
      .withSuccessHandler((txt) => { try { resolve(JSON.parse(txt)); } catch (e) { reject(Object.assign(new Error('Unexpected server reply'), { code: 'BAD_REPLY' })); } })
      .withFailureHandler((err) => reject(Object.assign(new Error(navigator.onLine ? 'Server error: ' + (err && err.message || err) : 'Cannot reach the server — check the internet connection'), { code: navigator.onLine ? 'SERVER' : 'NETWORK' })))
      .apiCall(JSON.stringify(payload));
  });
}

async function apiRaw(action, body = {}, opts = {}) {
  if (GAS) {
    const payload = Object.assign({ action }, body);
    if (S.cfg && S.cfg.deviceId) { payload.deviceId = S.cfg.deviceId; payload.deviceKey = S.cfg.deviceKey; }
    if (opts.token) payload.token = S.session && S.session.token;
    const j = await gasCall(payload);
    if (!j.ok) throw Object.assign(new Error(j.message || j.error), { code: j.error });
    return j;
  }
  const url = (opts.url || (S.cfg && S.cfg.url) || '').trim();
  if (!url) throw Object.assign(new Error('No server address set'), { code: 'NO_URL' });
  const payload = Object.assign({ action }, body);
  if (S.cfg && S.cfg.deviceId) { payload.deviceId = S.cfg.deviceId; payload.deviceKey = S.cfg.deviceKey; }
  if (opts.token) payload.token = S.session && S.session.token;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeout || 60000);
  let res;
  try {
    res = await fetch(url, { method: 'POST', body: JSON.stringify(payload), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow', signal: ctrl.signal });
  } catch (e) {
    throw Object.assign(new Error('Cannot reach the server — check the internet connection'), { code: 'NETWORK' });
  } finally { clearTimeout(t); }
  let j;
  try { j = await res.json(); } catch (e) { throw Object.assign(new Error('Server sent an unexpected reply (is the URL the /exec web app address?)'), { code: 'BAD_REPLY' }); }
  if (!j.ok) throw Object.assign(new Error(j.message || j.error), { code: j.error });
  return j;
}

/* v2.1: what Admin and Reports last showed is kept on this device (per person), so it can be read offline */
const viewKey = () => 'view:' + (S.session && S.session.user ? S.session.user.UserID : '');
async function saveView(kind, data, key) {
  if (!S.session || !S.session.user) return;
  const c = (await KV.get(viewKey())) || {};
  const at = nowISO();
  if (kind === 'admin') c.admin = { at, data };
  else {
    c.reports = c.reports || {};
    c.reports[key] = { at, report: data };
    const ks = Object.keys(c.reports).sort((a, b) => (c.reports[a].at < c.reports[b].at ? 1 : -1));
    ks.slice(12).forEach((k) => delete c.reports[k]);
  }
  S.viewCache = c;
  await KV.set(viewKey(), c);
}
async function loadViewCache() {
  S.viewCache = (await KV.get(viewKey())) || {};
  if (S.session && S.session.offline && S.viewCache.admin) { S.admin = S.viewCache.admin.data; S.adminAt = S.viewCache.admin.at; }
}

/* online admin call with token; re-login hint when expired */
async function adminCall(action, body) {
  if (!S.session.token || Date.now() > S.session.tokenExp) {
    throw Object.assign(new Error('Online session needed — log out and log in again while connected'), { code: 'AUTH' });
  }
  try {
    const res = await api(action, body, { token: true });
    if (action === 'adminData') saveView('admin', res);
    return res;
  }
  catch (e) {
    if (e.code === 'AUTH' || e.code === 'AUTH_EXPIRED') { S.session.token = ''; persist.session(); }
    if (e.code === 'PIN_CHANGE_REQUIRED' && !S.session.mustChangePin) { S.session.mustChangePin = true; persist.session(); closeModal(); render(); }
    if (e.code === 'DEVICE_BLOCKED' || e.code === 'DEVICE_AUTH') deviceBlocked(e.code);
    throw e;
  }
}

/* =====================================================================
 * Offline queue & sync
 * ===================================================================== */
function enqueue(type, data) {
  const rec = Object.assign({ id: uuid(), type, userId: S.session.user.UserID, timestamp: nowISO(), rate: rate() }, data);
  S.queue.push({ rec, status: 'pending', createdAt: rec.timestamp });
  S.journal.push(rec);
  persist.queue(); persist.journal();
  scheduleSync(2500);
  return rec;
}

let syncTimer = null;
function scheduleSync(ms) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync(false), ms);
}

/** True while the user is typing in a form field on the page (not in a pop-up). */
function busyTyping() {
  const a = document.activeElement;
  return !!(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest('form') && !a.closest('#modal-root') && a.type !== 'checkbox' && a.type !== 'radio');
}
/** Redraw caused by the app itself (sync, timers): waits until the user leaves the field. */
function renderBg() {
  if (busyTyping() || (S.ui && S.ui.conEdit && S.view === 'contracts')) { S.ui.pendingRender = true; renderStatus(); return; }
  render();
}
document.addEventListener('focusout', () => setTimeout(() => {
  if (S.ui && S.ui.pendingRender && !busyTyping() && !(S.ui.conEdit && S.view === 'contracts')) { S.ui.pendingRender = false; render(); }
}, 400));

async function sync(manual) {
  if (!S.cfg || S.syncing) return;
  S.syncing = true; renderStatus();
  try {
    const pending = S.queue.filter((q) => q.status === 'pending');
    for (let i = 0; i < pending.length; i += PUSH_BATCH) {
      const batch = pending.slice(i, i + PUSH_BATCH);
      const res = await api('push', { records: batch.map((q) => q.rec) });
      const ok = new Set(res.accepted.concat(res.duplicates));
      if (res.accepted.length) S._pushed = true;
      const rej = {}; res.rejected.forEach((r) => { rej[r.id] = r; });
      batch.forEach((q) => {
        if (ok.has(q.rec.id)) q.status = 'sent';
        else if (rej[q.rec.id]) { q.status = 'failed'; q.error = rej[q.rec.id].message; }
      });
      await persist.queue();
      if (res.rejected.length) toast(res.rejected.length + ' record(s) were rejected by the server — see Sync', 'bad');
    }
    const snap = await api('pull');
    S.snap = snap;
    if (S.blocked) { S.blocked = ''; render(); }
    S.queue = S.queue.filter((q) => q.status === 'pending' || q.status === 'failed');
    S.lastSync = nowISO(); S.lastError = '';
    await Promise.all([persist.snap(), persist.queue(), persist.misc()]);
    // current user removed or blocked?
    if (S.session && !(snap.users || []).some((u) => u.UserID === S.session.user.UserID && u.Status === 'ACTIVE')) {
      toast('Your account is no longer active on this store', 'bad');
      logout();
    }
    if (manual) toast('Synced', 'ok');
    try { if (S._pushed) { S._pushed = false; afterPush(); } prefetch(); } catch (e2) { /* ignore */ }
  } catch (e) {
    S.lastError = e.message;
    if (e.code === 'DEVICE_BLOCKED' || e.code === 'DEVICE_AUTH') {
      deviceBlocked(e.code);
    } else if (e.code === 'STORE_CLOSED') toast(e.message, 'bad');
    else if (manual) toast(e.message, 'bad');
  } finally {
    S.syncing = false;
    renderBg();
  }
}

/* Local view = last server snapshot + effect of records not yet included in it */
function liveRecords() { return S.queue.filter((q) => q.status === 'pending' || q.status === 'sent').map((q) => q.rec); }

function stockMap() {
  const m = {};
  (S.snap.stock || []).forEach((s) => { m[s.ProductID] = num(s.Qty); });
  const my = store().StoreID;
  const add = (pid, q) => { m[pid] = (m[pid] || 0) + q; };
  liveRecords().forEach((r) => {
    if (r.type === 'sale') r.items.forEach((i) => add(i.productId, -num(i.qty)));
    if (r.type === 'stockIntake') r.items.forEach((i) => add(i.productId, num(i.qty)));
    if (r.type === 'stockAdjust') r.items.forEach((i) => add(i.productId, num(i.qty)));
    if (r.type === 'transfer' && r.mode === 'SEND' && r.fromStoreId === my) r.items.forEach((i) => add(i.productId, -num(i.qty)));
    if (r.type === 'transferAction' && (r.action === 'DISPATCH' || r.action === 'RECEIVE')) {
      (r._items || []).forEach((i) => add(i.productId, r.action === 'DISPATCH' ? -num(i.qty) : num(i.qty)));
    }
  });
  return m;
}

function customers() {
  const list = (S.snap.customers || []).map((c) => Object.assign({}, c));
  const byId = {}; list.forEach((c) => { byId[c.CustomerID] = c; });
  liveRecords().forEach((r) => {
    if (r.type === 'customer' && !byId[r.id]) {
      const c = { CustomerID: r.id, Name: r.name, Phone: r.phone || '', Notes: r.notes || '', CreditLimitUSD: r.creditLimitUSD || 0, BalanceUSD: 0, _pending: true };
      list.push(c); byId[c.CustomerID] = c;
    }
  });
  liveRecords().forEach((r) => {
    if (r.type === 'sale' && r.customerId && byId[r.customerId]) {
      r.payments.filter((p) => p.method === 'CREDIT').forEach((p) => { byId[r.customerId].BalanceUSD += toUSDAt(p.amount, p.currency, r.rate); });
    }
    if (r.type === 'customerPayment' && byId[r.customerId]) byId[r.customerId].BalanceUSD -= toUSDAt(r.amount, r.currency, r.rate);
  });
  return list.sort((a, b) => a.Name.localeCompare(b.Name));
}
const toUSDAt = (amt, cur, rt) => (cur === 'USD' ? num(amt) : num(amt) / num(rt || rate()));

function transfers() {
  const list = (S.snap.transfers || []).map((t) => Object.assign({}, t, {
    items: (S.snap.transferItems || []).filter((i) => i.TransferID === t.TransferID).map((i) => Object.assign({}, i))
  }));
  const byId = {}; list.forEach((t) => { byId[t.TransferID] = t; });
  liveRecords().forEach((r) => {
    if (r.type === 'transfer' && !byId[r.id]) {
      const t = { TransferID: r.id, CreatedAt: r.timestamp, FromStoreID: r.fromStoreId, ToStoreID: r.toStoreId, Note: r.note,
        Status: r.mode === 'SEND' ? 'DISPATCHED' : (bool(setting('TransferApproval')) ? 'REQUESTED' : 'APPROVED'), _pending: true,
        items: r.items.map((i) => ({ ProductID: i.productId, QtyRequested: i.qty, QtySent: r.mode === 'SEND' ? i.qty : '' })) };
      list.unshift(t); byId[t.TransferID] = t;
    }
    if (r.type === 'transferAction' && byId[r.transferId]) {
      const t = byId[r.transferId];
      t.Status = { APPROVE: 'APPROVED', DISPATCH: 'DISPATCHED', RECEIVE: 'RECEIVED', CANCEL: 'CANCELLED' }[r.action] || t.Status;
      if (r.action === 'DISPATCH') (r._items || []).forEach((i) => { const it = t.items.find((x) => x.ProductID === i.productId); if (it) it.QtySent = i.qty; });
      if (r.action === 'RECEIVE') (r._items || []).forEach((i) => { const it = t.items.find((x) => x.ProductID === i.productId); if (it) it.QtyReceived = i.qty; });
      t._pending = true;
    }
  });
  const open = { REQUESTED: 0, APPROVED: 0, DISPATCHED: 0 };
  return list.sort((a, b) => ((a.Status in open ? 0 : 1) - (b.Status in open ? 0 : 1)) || String(b.CreatedAt).localeCompare(String(a.CreatedAt)));
}

/* =====================================================================
 * Boot
 * ===================================================================== */
async function boot() {
  S.cfg = await KV.get('cfg');
  S.snap = await KV.get('snap');
  S.queue = (await KV.get('queue')) || [];
  S.journal = (await KV.get('journal')) || [];
  const misc = (await KV.get('misc')) || {};
  S.counter = misc.counter || 0; S.shift = misc.shift || null; S.lastSync = misc.lastSync || null;
  S.blocked = misc.blocked || ''; S.pinFails = misc.pinFails || {};
  // demo link: app address + ?demo=ST-04 (or HQ) connects this phone to the public demo without a setup code
  let demoCode = null;
  try { demoCode = new URLSearchParams(location.search).get('demo'); } catch (e) { /* ignore */ }
  if (!S.cfg && demoCode) {
    const params = new URLSearchParams(location.search);
    let saved = ''; try { saved = localStorage.getItem(lsKey('sm-url')) || ''; } catch (e) { /* ignore */ }
    const url = GAS ? 'apps-script' : (params.get('api') || saved || window.SM_DEFAULT_API || '');
    if (url) { try { await demoConnect(demoCode.toUpperCase(), url); } catch (e) { toast(e.message, 'bad'); } }
  }
  const sess = await KV.get('session');
  if (sess && sess.expiresAt > Date.now() && S.snap) S.session = sess;
  if (S.session) S.view = defaultView();
  render();
  if (S.cfg) sync(false);
  setInterval(() => { if (S.cfg && navigator.onLine) sync(false); }, AUTO_SYNC_MS);
  window.addEventListener('online', () => { renderStatus(); sync(false); });
  window.addEventListener('offline', renderStatus);
  if (!GAS && !window.Capacitor && 'serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').then((reg) => {
      const ready = () => { if (reg.waiting && navigator.serviceWorker.controller && !S.updateReady) { S.updateReady = reg; render(); } };
      ready();
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') ready(); });
      });
      const check = () => { if (navigator.onLine) reg.update().catch(() => {}); };
      setInterval(check, 30 * 60 * 1000);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
    }).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (S.updating) { S.updating = false; location.reload(); } });
  }
}

function defaultView() {
  if (store().Type === 'SHOP' && can('POS_SELL')) return 'pos';
  if (store().Type === 'HQ') return canAny('REPORTS_ALL', 'REPORTS_STORE') ? 'home' : 'admin';
  return 'stock';
}

/* =====================================================================
 * Rendering
 * ===================================================================== */
let rendering = false;
function render() {
  // a field losing focus while the screen is being redrawn can ask for another redraw: do it right after
  if (rendering) { setTimeout(render, 0); return; }
  rendering = true;
  try { renderNow(); } finally { rendering = false; }
}
function renderNow() {
  applyTheme();
  const app = $('#app');
  const active = document.activeElement;
  const keepId = active && active.id;
  const caret = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
  // remember where each scrolling area was, so updating the screen doesn't make it jump
  const scrolls = ['.main', '#cart-panel', '.cart-lines'].map((q) => { const e = $(q); return e ? [q, e.scrollTop] : null; }).filter(Boolean);
  const winY = window.scrollY;
  // keep what was typed in the quotation form (only when the lines on screen match the saved lines)
  if ($('#con-form') && S.ui.conEdit && $$('#con-form [name^="desc_"]').length === S.ui.conEdit.items.length) readConForm();
  S.ui.pendingRender = false;
  if (!S.cfg || !S.snap) app.innerHTML = viewDeviceSetup();
  else if (S.blocked) app.innerHTML = viewBlocked();
  else if (!S.session) app.innerHTML = viewLogin();
  else if (S.session.mustChangePin) app.innerHTML = viewPinChange();
  else app.innerHTML = viewShell();
  if (keepId) {
    const el = document.getElementById(keepId);
    if (el) { el.focus(); try { if (caret !== null) el.setSelectionRange(caret, caret); } catch (e) { /* ignore */ } }
  }
  scrolls.forEach(([q, top]) => { const e = $(q); if (e) e.scrollTop = top; });
  if (window.scrollY !== winY) window.scrollTo(0, winY);
  S.ui.sheetAnim = false;
}

function renderStatus() {
  const el = $('#sync-chip');
  if (el) el.outerHTML = syncChip();
}

function syncChip() {
  const pend = S.queue.filter((q) => q.status === 'pending').length;
  const failed = S.queue.filter((q) => q.status === 'failed').length;
  const online = navigator.onLine;
  let cls = 'pill', text;
  if (S.syncing) { cls += ' busy'; text = 'Syncing…'; }
  else if (!online) { cls += ' off'; text = 'Offline' + (pend ? ' · ' + pend : ''); }
  else if (failed) { cls += ' off'; text = failed + ' failed'; }
  else if (pend) { cls += ' pending'; text = pend + ' to sync'; }
  else { cls += ' synced-ok'; text = 'Synced'; }
  return `<button id="sync-chip" class="${cls}" data-act="go" data-view="sync" title="Sync status"><span class="dot"></span><span class="lbl">${text}</span></button>`;
}

/* ---------- theme ---------- */
const SWATCH_GROUPS = [
  ['Pinks & reds', ['#D1217E', '#EC4899', '#DB2777', '#BE185D', '#E11D48', '#BE123C', '#DC2626', '#991B1B']],
  ['Oranges & golds', ['#EA580C', '#F97316', '#D97706', '#CA8A04', '#B45309', '#A16207', '#92400E', '#C2410C']],
  ['Greens', ['#15803D', '#16A34A', '#059669', '#047857', '#4D7C0F', '#65A30D', '#166534', '#14532D']],
  ['Teals & blues', ['#0F766E', '#0D9488', '#0891B2', '#00AEEF', '#0284C7', '#2563EB', '#1D4ED8', '#1E3A8A']],
  ['Purples', ['#7C3AED', '#6D28D9', '#9333EA', '#A21CAF', '#C026D3', '#4F46E5', '#4338CA', '#581C87']],
  ['Neutrals', ['#111827', '#1F2937', '#374151', '#475569', '#57534E', '#78716C', '#0F4C5C', '#3F3F46']]
];
const SWATCHES = SWATCH_GROUPS.reduce((a, g) => a.concat(g[1]), []);
const CAT_COLORS = [['#e0f2fe', '#0369a1'], ['#fce7f3', '#be185d'], ['#ede9fe', '#6d28d9'], ['#dcfce7', '#15803d'], ['#fef3c7', '#b45309'], ['#ffe4e6', '#be123c'], ['#e0e7ff', '#4338ca'], ['#ccfbf1', '#0f766e']];
function hexToRgb(h) { const m = /^#?([0-9a-f]{6})$/i.exec(String(h || '').trim()); if (!m) return null; const n = parseInt(m[1], 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
function rgbToHex(r, g, b) { return '#' + [r, g, b].map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, '0')).join(''); }
function mix(c1, c2, t) { return rgbToHex(c1[0] + (c2[0] - c1[0]) * t, c1[1] + (c2[1] - c1[1]) * t, c1[2] + (c2[2] - c1[2]) * t); }
const BRAND = Object.assign({ name: 'Store Manager', color: '#0F766E' }, window.SM_BRAND || {});
/* themeColor(): see v2.2 below */
function applyTheme() {
  let mode = 'auto';
  try { mode = localStorage.getItem(lsKey('sm-mode')) || 'auto'; } catch (e) { /* ignore */ }
  const dark = mode === 'dark' || (mode === 'auto' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  const root = document.documentElement;
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.look = myLook();
  const rgb = hexToRgb(themeColor()) || [15, 118, 110];
  const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  root.style.setProperty('--brand', rgbToHex(...rgb));
  root.style.setProperty('--brand-ink', mix(rgb, [0, 0, 0], dark ? -0.15 : 0.22));
  root.style.setProperty('--brand-soft', dark ? mix(rgb, [22, 27, 34], 0.72) : mix(rgb, [255, 255, 255], 0.88));
  root.style.setProperty('--brand-tint', dark ? mix(rgb, [22, 27, 34], 0.85) : mix(rgb, [255, 255, 255], 0.95));
  root.style.setProperty('--on-brand', lum > 0.62 ? '#111827' : '#ffffff');
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', rgbToHex(...rgb));
}
function catColor(cat) {
  let h = 0; String(cat || '').split('').forEach((c) => { h = (h * 31 + c.charCodeAt(0)) >>> 0; });
  return CAT_COLORS[h % CAT_COLORS.length];
}
const initials = (name) => String(name || '?').replace(/\(.*?\)/g, '').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

/* ---------- install the app / update it ---------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; if (typeof render === 'function' && S && !S.session) render(); });
window.addEventListener('appinstalled', () => { installEvt = null; toast(BRAND.name + ' is installed — open it from your home screen', 'ok'); if (!S.session) render(); });
const isInstalled = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true || !!window.Capacitor;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function installCard(always) {
  if (GAS || isInstalled() || location.protocol === 'file:') return '';
  if (!always) { try { if (Date.now() - Number(localStorage.getItem(lsKey('sm-install-later')) || 0) < 3 * 864e5) return ''; } catch (e) { /* ignore */ } }
  const later = always ? '' : '<button class="btn ghost sm" data-act="install-later">Not now</button>';
  if (installEvt) return `<div class="install-card"><div class="ic">${icon('download')}</div><div class="grow"><b>Install ${esc(BRAND.name)}</b>
      <div class="small">Opens like a normal app and works without internet. Your other apps are not touched.</div></div>
      <button class="btn primary sm" data-act="install-app">Install</button>${later}</div>`;
  if (isIOS()) return `<div class="install-card"><div class="ic">${icon('download')}</div><div class="grow"><b>Install ${esc(BRAND.name)}</b>
      <div class="small">In Safari tap <b>Share</b> ${icon('share', 'sm')} then <b>Add to Home Screen</b>.</div></div>${later}</div>`;
  return always ? `<div class="install-card"><div class="ic">${icon('download')}</div><div class="grow"><b>Install ${esc(BRAND.name)}</b>
      <div class="small">Open this page in Chrome, then menu ⋮ → <b>Install app</b> (or <b>Add to Home screen</b>). On a laptop use the install icon in the address bar.</div></div></div>` : '';
}
function updateBanner() {
  if (!S.updateReady) return '';
  return `<div class="update-card"><div class="ic">${icon('sync')}</div><div class="grow"><b>A new version of the app is ready</b>
    <div class="small">Takes a few seconds. Your sales and data stay safe.</div></div>
    <button class="btn primary sm" data-act="app-update">Update now</button></div>`;
}
/* The phone's Back button: one step back inside the app (close a pop-up, the cart, or go to the previous screen).
 * On the first screen it asks before closing. A "guard" history entry is kept so Back never leaves the app by itself. */
let backExiting = false;
function armBack() { try { if (!GAS && !(history.state && history.state.smGuard)) history.pushState({ smGuard: true }, ''); } catch (e) { /* ignore */ } }
function exitModal() {
  return `<div class="modal-head"><h2>Close the app?</h2></div>
    <p class="muted">${S.queue.some((q) => q.status !== 'sent') ? `<b>${S.queue.filter((q) => q.status !== 'sent').length} record(s) are not synced yet</b> — they are kept on this phone and sync next time.` : 'Everything is synced.'}</p>
    <div class="row" style="gap:.5rem;margin-top:1rem"><button class="btn grow" data-act="close">Stay</button><button class="btn primary grow" data-act="app-exit">Close app</button></div>`;
}
window.addEventListener('popstate', () => {
  if (backExiting || GAS) return;
  if (typeof modalFn !== 'undefined' && modalFn) { const was = modalFn; closeModal(); if (was === exitModal) { armBack(); return; } }
  else if (S.ui && S.ui.showCart) { S.ui.showCart = false; render(); }
  else if (S.session && S.navStack && S.navStack.length) { S.view = S.navStack.pop(); S.ui.backNav = true; render(); }
  else showModal(exitModal);
  armBack();
});
window.addEventListener('load', armBack);
document.addEventListener('click', () => { if (!backExiting) armBack(); }, true);
const PICK_ACTS = {
  pick: (el) => { S.ui.pickG = el.dataset.g || ''; S.ui.pickId = el.dataset.id || ''; showModal(pickModal); },
  'pick-add': (el) => {
    if (addToCart(el.dataset.id, el.dataset.m)) { const p = productById(el.dataset.id); toast('Added ' + (optLabel(p) || p.Name) + (el.dataset.m === 'piece' ? ' — full piece' : ''), 'ok'); refreshModal(); }
  }
};
const BACK_ACTS = {
  'app-exit': () => {
    closeModal(); backExiting = true;
    try { window.close(); } catch (e) { /* ignore */ }
    // drop the guard: the next Back leaves the app (touching the screen again brings the guard back)
    try { history.back(); } catch (e) { /* ignore */ }
    setTimeout(() => { backExiting = false; }, 600);
    toast('Press Back once more to close the app', 'ok');
  }
};
const INSTALL_ACTS = {
  'install-app': async () => {
    if (!installEvt) return;
    const e = installEvt; installEvt = null;
    e.prompt();
    try { const c = await e.userChoice; if (c && c.outcome !== 'accepted') installEvt = e; } catch (x) { /* ignore */ }
    render();
  },
  'install-later': () => { try { localStorage.setItem(lsKey('sm-install-later'), String(Date.now())); } catch (e) { /* ignore */ } render(); },
  'app-update': () => {
    if (S.cart && S.cart.lines && S.cart.lines.length) { toast('Finish or clear the current sale first, then update', 'bad'); return; }
    const reg = S.updateReady; if (!reg) return;
    S.updating = true;
    if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
    setTimeout(() => location.reload(), 4000);
  }
};

/* ---------- device setup ---------- */
function viewDeviceSetup() {
  const params = new URLSearchParams(location.search);
  let saved = ''; try { saved = localStorage.getItem(lsKey('sm-url')) || ''; } catch (e) { /* ignore */ }
  const url = (S.cfg && S.cfg.url) || params.get('api') || saved || window.SM_DEFAULT_API || '';
  return `<div class="auth-wrap"><div class="auth">
    <div class="auth-head"><div class="logo">${icon('store', 'lg')}</div><div><div class="k">${esc(BRAND.name)}</div><h2>Connect this device</h2></div></div>
    ${updateBanner()}${installCard()}
    <form data-form="register" class="auth-body">
      ${GAS ? '' : `<div class="field"><label for="f-url">Server address</label>
        <input id="f-url" name="url" type="url" required placeholder="https://script.google.com/macros/s/…/exec" value="${esc(url)}"></div>`}
      <div class="field"><label for="f-code">Setup code</label>
        <input id="f-code" name="code" type="text" required autocomplete="off" placeholder="e.g. K7Q2M9XD" style="text-transform:uppercase;letter-spacing:.2em;font-weight:700;font-size:1.15rem;text-align:center"></div>
      <div class="field"><label for="f-name">Device name</label>
        <input id="f-name" name="name" type="text" required placeholder="e.g. Waterside Till 1"></div>
      <button class="btn primary block big" type="submit">Connect device ${icon('arrow')}</button>
      <p class="muted small" style="margin:1rem 0 0">Ask the owner or a manager for a setup code. In the Google Sheet: <b>Store Manager → Create device setup code</b>, or in this app: <b>Admin → Devices</b>. Each code works once.</p>
    </form>
  </div></div>`;
}

/* ---------- login ---------- */
let pinEntry = '';
let loginUser = null;
function viewLogin() {
  const users = (S.snap.users || []).filter((u) => u.Status === 'ACTIVE');
  const roles = {}; (S.snap.roles || []).forEach((r) => { roles[r.RoleID] = r.RoleName; });
  const sel = users.find((u) => u.UserID === loginUser);
  const dots = Math.max(4, pinEntry.length);
  return `<div class="auth-wrap"><div class="auth">
    <div class="auth-head"><div class="logo">${esc(initials(store().Name))}</div>
      <div class="grow"><div class="k">${esc(setting('BusinessName') || BRAND.name)}</div><h2>${esc(store().Name)}</h2></div></div>
    ${updateBanner()}${installCard()}
    <div class="auth-body">${demoCard()}
      ${!sel ? `<label>Who is working?</label><div class="users">
        ${users.map((u) => `<button class="user-tile" data-act="pick-user" data-id="${esc(u.UserID)}"><span class="avatar">${esc(initials(u.FullName))}</span>
          <span><b>${esc(u.FullName)}</b><span class="r">${esc(roles[u.RoleID] || u.RoleID)}</span></span></button>`).join('') || '<div class="muted">No users for this store yet.</div>'}
      </div>` : `
      <div class="row between"><div class="row"><span class="avatar" style="width:40px;height:40px">${esc(initials(sel.FullName))}</span>
        <div><b>${esc(sel.FullName)}</b><div class="muted small">${esc(roles[sel.RoleID] || '')}</div></div></div>
        <button class="btn ghost sm" data-act="pick-user" data-id="">Change</button></div>
      <div class="pin-dots">${Array.from({ length: dots }, (_, i) => `<span class="${i < pinEntry.length ? 'on' : ''}"></span>`).join('')}</div>
      <div class="pad">${['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⏎'].map((k) =>
        `<button data-act="pin" data-k="${k}" class="${k === '⏎' ? 'go' : k === 'C' ? 'clr' : ''}">${k === '⏎' ? icon('arrow', 'lg') : k === 'C' ? 'Clear' : k}</button>`).join('')}</div>`}
    </div>
    <div class="auth-foot"><span>${syncChip().replace('data-act="go" data-view="sync"', 'data-act="sync-now"')}</span>
      <span>${esc(S.cfg.deviceName || '')} · v${APP_VERSION}</span>
      <button class="btn ghost sm" data-act="reset-device">Disconnect</button></div>
  </div></div>`;
}

/* offline wrong-PIN lockout on this device (the server has its own for online logins) */
const PIN_RULES_DEFAULT = { managerMin: 6, staffMin: 4, offlineLen: 6, maxFailed: 5, lockMinutes: 15,
  offlinePerms: ['POS_SELL', 'POS_DISCOUNT', 'SHIFT_OPEN_CLOSE', 'ORDERS_MANAGE', 'CREDIT_SALE', 'CREDIT_COLLECT', 'CUSTOMER_MANAGE',
    'EXPENSE_RECORD', 'INCOME_RECORD', 'STOCK_INTAKE', 'STOCK_ADJUST', 'TRANSFER_REQUEST', 'TRANSFER_DISPATCH', 'TRANSFER_RECEIVE', 'REPORTS_STORE'] };
const pinRules = () => Object.assign({}, PIN_RULES_DEFAULT, (S.snap && S.snap.pinRules) || {});
function localLockMinutes(userId) {
  const f = (S.pinFails || {})[userId];
  if (!f || !f.until) return 0;
  const ms = f.until - Date.now();
  return ms > 0 ? Math.ceil(ms / 60000) : 0;
}
function noteLocalFail(userId) {
  S.pinFails = S.pinFails || {};
  const f = S.pinFails[userId] || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= pinRules().maxFailed) { f.until = Date.now() + pinRules().lockMinutes * 60000; f.n = 0; }
  S.pinFails[userId] = f;
  persist.misc();
  return f.until > Date.now();
}
function clearLocalFails(userId) { if (S.pinFails && S.pinFails[userId]) { delete S.pinFails[userId]; persist.misc(); } }
/** Offline sessions may only do day-to-day work; admin, voids, cost and price changes need an online login. */
function offlinePermissions(perms) {
  const allow = pinRules().offlinePerms;
  return perms[0] === '*' ? allow.slice() : perms.filter((p) => allow.indexOf(p) >= 0);
}

async function doLogin() {
  const u = (S.snap.users || []).find((x) => x.UserID === loginUser);
  if (!u) return;
  const pin = pinEntry;
  pinEntry = '';
  const mins = localLockMinutes(u.UserID);
  if (mins) { toast(u.FullName + ' is locked on this device after too many wrong PINs. Try again in ' + mins + ' min.', 'bad'); render(); return; }
  let session = null;
  if (navigator.onLine) {
    try {
      const r = await api('login', { username: u.Username, pin });
      session = { user: r.user, permissions: r.permissions, role: r.role, token: r.token, tokenExp: Date.now() + r.tokenHours * 3600e3 - 60e3,
        mustChangePin: !!r.mustChangePin, privileged: !!r.privileged, hasOfflinePin: !!r.hasOfflinePin };
      clearLocalFails(u.UserID);
    } catch (e) {
      if (e.code === 'DEVICE_BLOCKED' || e.code === 'DEVICE_AUTH') { deviceBlocked(e.code); return; }
      if (e.code !== 'NETWORK' && e.code !== 'BAD_REPLY') { toast(e.message, 'bad'); render(); return; }
    }
  }
  if (!session) {
    const selling = u.OfflineScope === 'SELL';
    if (!u.PinHash) {
      toast(selling ? 'No internet. ' + u.FullName + ' needs internet to log in. To sell without internet, set a selling PIN: log in once with internet, then Sync → My PIN.'
        : 'No internet, and this phone has not got ' + u.FullName + '\'s PIN yet. Connect once and tap Sync.', 'bad');
      render(); return;
    }
    const h = await hashPin(pin, u.PinSalt);
    if (h !== u.PinHash) {
      const locked = noteLocalFail(u.UserID);
      toast(locked ? 'Too many wrong PINs. ' + u.FullName + ' is locked on this device for ' + pinRules().lockMinutes + ' minutes.'
        : (selling ? 'Wrong selling PIN. Without internet, use your 6-digit selling PIN, not your login PIN.' : 'Wrong PIN'), 'bad');
      render(); return;
    }
    clearLocalFails(u.UserID);
    const role = (S.snap.roles || []).find((r) => r.RoleID === u.RoleID) || {};
    const full = String(u.Permissions || '').split(',').filter(Boolean);
    session = { user: u, permissions: offlinePermissions(full), viewPerms: full, role, token: '', tokenExp: 0, offline: true };
    toast(selling ? 'Logged in offline with your selling PIN — selling and daily work only' : 'Logged in offline — reports and admin need internet', '');
  }
  session.expiresAt = Date.now() + 14 * 3600e3;
  S.session = session;
  loginUser = null;
  S.view = defaultView();
  S.admin = null; S.adminAt = null;
  await persist.session();
  await loadViewCache();
  reportCache = null;
  render();
  if (S.view === 'reports' && S.session.token && !S.session.mustChangePin) loadReport();
}

function logout() {
  S.viewCache = null; S.adminAt = null;
  S.vc = null; S.home = null; S.sup = null; S.pv = null; S.jobs = null; S.contracts = null; S.ui.supTried = false; S.ui.conTried = false;
  S.session = null; S.cart = { lines: [], discountUSD: 0, customerId: '' }; S.admin = null;
  KV.del('session');
  render();
}

/* ---------- shell ---------- */
function navItems() {
  const items = navItemsBase();
  if (!S.session || !S.session.offline || !S.session.viewPerms) return items;
  const keep = S.session.permissions;
  S.session.permissions = S.session.viewPerms;
  let full;
  try { full = navItemsBase(); } finally { S.session.permissions = keep; }
  ['reports', 'admin'].forEach((v) => {
    if (items.some((i) => i[0] === v)) return;
    const it = full.find((i) => i[0] === v);
    if (it) items.splice(items.length - 2, 0, it);
  });
  return items;
}
function navItemsBase() {
  const shop = store().Type === 'SHOP';
  const items = [];
  if (canAny('REPORTS_STORE', 'REPORTS_ALL')) items.push(['home', 'home', 'Home']);
  if (shop && can('POS_SELL')) items.push(['pos', 'cart', 'Sell']);
  if (shop && feature('OnlineShop') && can('ORDERS_MANAGE') && (bool(store().OnlineShop) || (S.snap.orders || []).length)) { const n = newOrderCount(); items.push(['orders', 'bag', 'Orders' + (n ? ' · ' + n : '')]); }
  if (store().Type !== 'HQ') items.push(['stock', 'box', 'Stock']);
  if (feature('MultiStore') && canAny('TRANSFER_REQUEST', 'TRANSFER_DISPATCH', 'TRANSFER_RECEIVE', 'TRANSFER_APPROVE')) items.push(['transfers', 'truck', 'Transfers']);
  if (feature('Money') && store().Type !== 'HQ' && canAny('EXPENSE_RECORD', 'INCOME_RECORD')) items.push(['money', 'wallet', 'Money']);
  if (feature('Credit') && canAny('CREDIT_SALE', 'CREDIT_COLLECT', 'CUSTOMER_MANAGE')) items.push(['customers', 'users', L('customers')]);
  if (feature('Contracts') && can('CONTRACT_MANAGE')) items.push(['contracts', 'file', 'Quotes & invoices']);
  if (shop && canAny('POS_SELL', 'REPORTS_STORE')) items.push(['receipts', 'receipt', 'Receipts']);
  if (shop && feature('Shifts') && can('SHIFT_OPEN_CLOSE')) items.push(['shift', 'clock', 'Shift']);
  if (feature('Suppliers') && canAny('SUPPLIER_MANAGE', 'SUPPLIER_PAY', 'STOCK_INTAKE')) items.push(['suppliers', 'truck', 'Suppliers']);
  if (canAny('REPORTS_STORE', 'REPORTS_ALL')) items.push(['reports', 'chart', 'Reports']);
  if (canAny('STORE_MANAGE', 'USER_MANAGE', 'DEVICE_MANAGE', 'PRODUCT_MANAGE', 'SETTINGS_MANAGE', 'RATE_SET_GLOBAL', 'RATE_SET_STORE', 'PRICE_MANAGE', 'SHOP_MANAGE', 'FEATURES_MANAGE')) items.push(['admin', 'sliders', 'Admin']);
  items.push(['help', 'book', 'Help']);
  items.push(['sync', 'sync', 'Sync']);
  return items;
}

function brandLogo(st) {
  const u = setting('ShopLogoURL');
  if (!u) return esc(initials(st.Name));
  const src = /lh3\.googleusercontent\.com\/d\/[\w-]+$/.test(u) ? u + '=w120' : u;
  return `<img src="${esc(src)}" alt="" referrerpolicy="no-referrer" onerror="this.replaceWith(document.createTextNode('${esc(initials(st.Name)).replace(/'/g, '')}'))">`;
}
function viewShell() {
  const items = navItems();
  // "count" is a sub-screen of Stock (not in the menu)
  if (!items.some((i) => i[0] === S.view) && !(S.view === 'count' && items.some((i) => i[0] === 'stock'))) S.view = items[0][0];
  const st = store();
  const u = S.session.user;
  const views = { home: viewHome, suppliers: viewSuppliers, help: viewHelp, pos: viewPOS, stock: viewStock, count: viewCount, transfers: viewTransfers, money: viewMoney, customers: viewCustomers,
    shift: viewShift, reports: () => readOnly(viewReports, false), admin: () => readOnly(viewAdmin, true), sync: viewSync, orders: viewOrders, contracts: viewContracts, receipts: viewReceipts };
  const typeLabel = st.Type === 'WAREHOUSE' ? 'Warehouse' : st.Type === 'HQ' ? 'Head office' : 'Shop';
  return `<div class="shell">
    <header class="topbar">
      <div class="store-id"><div class="logo">${brandLogo(st)}</div>
        <div class="t"><div class="n">${esc(st.Name)}</div><div class="b">${esc(setting('BusinessName') || '')} · ${typeLabel}</div></div></div>
      ${curTwo() ? `<button class="pill rate-pill" data-act="go" data-view="${can('RATE_SET_GLOBAL') || can('RATE_SET_STORE') ? 'admin' : S.view}" title="Exchange rate">${icon('swap', 'sm')}<span class="hide-sm">1 ${esc(curName('USD'))} =</span> ${rate()}<span class="hide-sm"> ${esc(curName('LRD'))}</span></button>` : ''}
      ${syncChip()}
      <button class="me" data-act="logout" title="Log out"><span class="avatar">${esc(initials(u.FullName))}</span>
        <span class="who">${esc(u.FullName.split(' ')[0])}<span>${feature('Staff') ? esc((S.session.role && S.session.role.RoleName) || '') : ''}</span></span>${icon('logout', 'sm')}</button>
    </header>
    <nav class="nav">
      <div class="brandmark"><div class="logo">${brandLogo(st)}</div><div><div class="n">${esc(st.Name)}</div><div class="b">${esc(setting('BusinessName') || '')}</div></div></div>
      ${(() => {
        // on phones: the 4 most-used screens + "More"; laptops/tablets show everything in the side bar
        const RANK = { home: 0.5, pos: 1, orders: 2, stock: 3, money: 4, reports: 5, contracts: 6, customers: 7, receipts: 8, suppliers: 9, transfers: 9.5, shift: 10, admin: 11, help: 11.5, sync: 12 };
        const main = items.length > 5 ? items.slice().sort((a, b) => (RANK[a[0]] || 50) - (RANK[b[0]] || 50)).slice(0, 4).map((i) => i[0]) : items.map((i) => i[0]);
        const extraOn = main.indexOf(S.view) < 0;
        return items.map((i) => `<button class="${S.view === i[0] ? 'on' : ''} ${main.indexOf(i[0]) < 0 ? 'xtra' : ''}" data-act="go" data-view="${i[0]}">${icon(i[1])}<span>${i[2]}</span></button>`).join('') +
          (items.length > 5 ? `<button class="more-btn ${extraOn ? 'on' : ''}" data-act="nav-more">${icon('menu')}<span>More</span></button>` : '');
      })()}
      <div class="navfoot">${esc(S.cfg.deviceName || '')}<br>${esc(BRAND.name)} · v${APP_VERSION}</div>
    </nav>
    <main class="main"><div class="page">${updateBanner()}${firstRunNeeded() ? firstRunCard() : featureBanner() + views[S.view]()}</div></main>
  </div>`;
}

/* =====================================================================
 * POS
 * ===================================================================== */
function sellable() {
  return (S.snap.products || []).filter((p) => p.Sells !== false);
}

function viewPOS() {
  const cats = ['All'].concat(Array.from(new Set(sellable().map((p) => p.Category).filter(Boolean))));
  const t = cartTotals();
  const n = S.cart.lines.length;
  return `<div class="pos">
    <section>
      <div class="searchbox">${icon('search')}<input id="pos-search" type="text" placeholder="Search ${esc(lc(L('products')))}, SKU or barcode" value="${esc(S.ui.q)}" data-input="pos-search" autocomplete="off"></div>
      <div class="chips">${cats.map((c) => `<button class="chip-f ${S.ui.cat === c ? 'on' : ''}" data-act="cat" data-cat="${esc(c)}">${esc(c)}</button>`).join('')}</div>
      <div id="pos-grid">${posGrid()}</div>
      ${n && !S.ui.showCart ? `<div class="cartbar"><span class="count">${n}</span><button class="btn accent big" data-act="show-cart">Review sale · ${fmtUSD(t.total)}</button></div>` : ''}
    </section>
    ${S.ui.showCart ? `<div class="cart-backdrop ${S.ui.sheetAnim ? 'anim' : ''}" data-act="hide-cart"></div>` : ''}
    <aside class="cart-panel ${S.ui.showCart ? 'sheet-open' + (S.ui.sheetAnim ? ' anim' : '') : 'mobile-hidden'}" id="cart-panel">${cartPanel()}</aside>
  </div>`;
}

function posGrid() {
  const q = S.ui.q.trim().toLowerCase();
  const stock = stockMap();
  const allowNeg = bool(setting('AllowNegativeStock'));
  const inCart = {}; S.cart.lines.forEach((l) => { inCart[l.productId] = (inCart[l.productId] || 0) + l.qty; });
  const list = sellable().filter((p) => (S.ui.cat === 'All' || p.Category === S.ui.cat) &&
    (!q || (p.Name + ' ' + optLabel(p) + ' ' + p.SKU + ' ' + p.Barcode).toLowerCase().indexOf(q) >= 0));
  if (!sellable().length) return `<div class="card empty">${icon('box')}No ${esc(lc(L('products')))} yet.${can('PRODUCT_MANAGE') ? ` <button class="btn primary sm" style="margin-top:.6rem" data-act="np-open">${icon('plus', 'sm')} New ${esc(lc(L('product')))}</button>` : ' Ask the owner to add them.'}</div>`;
  if (!list.length) return `<div class="card empty">${icon('search')}No ${esc(lc(L('products')))} match “${esc(S.ui.q)}”.</div>`;
  // one tile per product; colours/sizes of the same product share a tile
  const tiles = []; const seen = {};
  list.forEach((p) => {
    if (p.GroupID) {
      if (seen[p.GroupID]) { seen[p.GroupID].items.push(p); return; }
      tiles.push(seen[p.GroupID] = { group: p.GroupID, items: [p] });
    } else tiles.push({ items: [p] });
  });
  tiles.forEach((t) => {
    t.p = t.items.find((x) => x.ImageURL) || t.items[0];
    t.qty = t.items.reduce((a, x) => a + (stock[x.ProductID] || 0), 0);
    t.cart = t.items.reduce((a, x) => a + (inCart[x.ProductID] || 0), 0);
    const prices = t.items.map((x) => num(x.SellingPrice));
    t.min = Math.min(...prices); t.max = Math.max(...prices);
    t.multi = t.items.length > 1 || !!t.group || hasPiece(t.items[0]);
    t.sale = t.items.some((x) => num(x.RegularPrice) > num(x.SellingPrice));
  });
  const inStock = tiles.filter((t) => t.qty > 0);
  const soldOut = tiles.filter((t) => t.qty <= 0);
  const ordered = inStock.concat(soldOut);
  return `<div class="products">${ordered.map((t, k) => {
    const p = t.p;
    const low = t.qty <= num(p.ReorderLevel) * (t.items.length || 1);
    const badge = t.qty <= 0 ? 'bad' : low ? 'warn' : 'ok';
    const cc = catColor(p.Name);
    const img = p.ImageURL ? (/lh3\.googleusercontent\.com\/d\/[\w-]+$/.test(p.ImageURL) ? p.ImageURL + '=w300' : p.ImageURL) : '';
    const out = t.qty <= 0;
    const act = t.multi ? `data-act="pick" ${t.group ? `data-g="${esc(t.group)}"` : `data-id="${esc(p.ProductID)}"`}` : `data-act="add" data-id="${esc(p.ProductID)}"`;
    const opts = t.group ? optCount(t.items) : hasPiece(p) ? 'piece or yard' : '';
    const price = t.min === t.max ? fmtCur(t.min, p.PriceCurrency) : 'from ' + fmtCur(t.min, p.PriceCurrency);
    return `${out && k === inStock.length && inStock.length ? '<div class="soldout-head">Sold out</div>' : ''}<button class="prod ${out ? 'out' : ''}" ${act} ${out && !allowNeg ? 'disabled' : ''}>
      <span class="thumb" style="--c1:${cc[0]};--c2:${cc[1]}">${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<b>${esc(initials(p.Name))}</b>
        ${t.cart ? `<span class="incart">${fmtQty(t.cart)}</span>` : out && !allowNeg ? '' : `<span class="addplus">${icon(t.multi ? 'arrow' : 'plus', 'sm')}</span>`}
        ${t.sale && !out ? '<span class="salepill">Sale</span>' : ''}${out ? '<span class="outpill">Sold out</span>' : ''}${opts && !out ? `<span class="optpill">${esc(opts)}</span>` : ''}</span>
      <span class="n">${esc(t.group ? p.Name : pname(p))}</span>
      <span class="foot"><span class="p">${price}${hasPiece(p) ? '<small>/' + esc(p.Unit || 'yd') + '</small>' : ''}</span>
      <span class="stk ${badge}">${out ? 'None left' : fmtQty(t.qty) + ' ' + esc(p.Unit || '')}</span></span></button>`;
  }).join('')}</div>`;
}

/* ---------- picker: colour / size, full piece or by the yard ---------- */
function pickModal() {
  const items = S.ui.pickG ? groupOf(S.ui.pickG).filter((x) => x.Sells !== false) : [productById(S.ui.pickId)].filter(Boolean);
  if (!items.length) return '<div class="empty">Product not found</div>';
  const stock = stockMap();
  const allowNeg = bool(setting('AllowNegativeStock'));
  const inCart = (pid, mode) => S.cart.lines.filter((l) => l.productId === pid && (l.mode || 'unit') === mode).reduce((a, l) => a + (l.pieceYards ? l.qty / l.pieceYards : l.qty), 0);
  const p0 = items.find((x) => x.ImageURL) || items[0];
  const img = p0.ImageURL ? (/lh3\.googleusercontent\.com\/d\/[\w-]+$/.test(p0.ImageURL) ? p0.ImageURL + '=w300' : p0.ImageURL) : '';
  items.sort((a, b) => (stock[b.ProductID] > 0) - (stock[a.ProductID] > 0) || optLabel(a).localeCompare(optLabel(b)));
  return `<div class="modal-head"><div class="row" style="gap:.7rem;align-items:center">${img ? `<img class="pick-img" src="${esc(img)}" alt="" referrerpolicy="no-referrer">` : ''}<h2>${esc(p0.Name)}</h2></div><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p class="muted small" style="margin-top:-.4rem">${S.ui.pickG ? 'Tap the ' + optWord(p0).toLowerCase() + ' the customer wants.' : ''} ${hasPiece(p0) ? 'Sell a <b>full piece</b> or <b>by the ' + esc(p0.Unit || 'yard') + '</b>.' : ''}</p>
    <div class="pick-list">${items.map((p) => {
      const q = stock[p.ProductID] || 0;
      const out = q <= 0 && !allowNeg;
      const sw = p.ImageURL ? `<img class="pick-ph" src="${esc(imgSmall(p.ImageURL))}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : colourSwatch(p.Colour);
      const nPiece = inCart(p.ProductID, 'piece'), nUnit = inCart(p.ProductID, 'unit');
      const unitBtn = `<button class="pick-btn" data-act="pick-add" data-id="${esc(p.ProductID)}" data-m="unit" ${out ? 'disabled' : ''}>
          <span>${hasPiece(p) ? 'By the ' + esc(p.Unit || 'yard') : 'Add'}</span><b>${fmtCur(p.SellingPrice, p.PriceCurrency)}</b>${nUnit ? `<i>${fmtQty(nUnit)} in sale</i>` : ''}</button>`;
      const pieceBtn = hasPiece(p) ? `<button class="pick-btn piece" data-act="pick-add" data-id="${esc(p.ProductID)}" data-m="piece" ${(q < num(p.PieceYards) && !allowNeg) ? 'disabled' : ''}>
          <span>Full piece (${fmtQty(p.PieceYards)} ${esc(p.Unit || 'yd')})</span><b>${fmtCur(p.PiecePrice, p.PriceCurrency)}</b>${nPiece ? `<i>${fmtQty(nPiece)} in sale</i>` : ''}</button>` : '';
      return `<div class="pick-row ${q <= 0 ? 'out' : ''}">
        <div class="pick-name">${sw}<span><b>${esc(optLabel(p) || p.Name)}</b><div class="muted small">${q > 0 ? fmtQty(q) + ' ' + esc(p.Unit || '') + ' left' : 'Sold out'}</div></span></div>
        <div class="pick-btns">${pieceBtn}${unitBtn}</div></div>`;
    }).join('')}</div>
    <button class="btn primary block" style="margin-top:.8rem" data-act="close">Done</button>`;
}
const COLOUR_WORDS = { red: '#dc2626', blue: '#2563eb', navy: '#1e3a8a', green: '#16a34a', yellow: '#facc15', gold: '#d4a017', orange: '#f97316', pink: '#ec4899',
  purple: '#7c3aed', violet: '#7c3aed', black: '#111827', white: '#f9fafb', cream: '#f5f0dc', brown: '#7c4a1e', grey: '#9ca3af', gray: '#9ca3af', silver: '#cbd5e1',
  wine: '#7f1d1d', maroon: '#7f1d1d', teal: '#0d9488', beige: '#e7d8b5', peach: '#fdba74', lilac: '#c4b5fd', sky: '#38bdf8' };
function colourSwatch(c) {
  if (!c) return '';
  const k = String(c).toLowerCase().split(/[\s/,&-]+/).find((w) => COLOUR_WORDS[w]);
  return `<span class="swatch" style="background:${k ? COLOUR_WORDS[k] : 'conic-gradient(#f43f5e,#f59e0b,#10b981,#3b82f6,#a855f7,#f43f5e)'}"></span>`;
}

function lineUSD(l) { return toUSD(l.unitPrice * l.qty, l.priceCurrency); }
/* cartTotals(): see v2.2 below */

function cartPanel() {
  const t = cartTotals();
  const cust = S.cart.customerId ? customers().find((c) => c.CustomerID === S.cart.customerId) : null;
  return `<div class="card">
    <div class="cart-head"><h3>Current sale</h3>
      <span class="row">${S.cart.lines.length ? `<button class="btn ghost sm" data-act="clear-cart">${icon('trash', 'sm')} Clear</button>` : ''}
      <button class="btn ghost icon sm sheet-x" data-act="hide-cart" title="Back to products" style="display:${S.ui.showCart ? 'inline-flex' : 'none'}">${icon('x')}</button></span></div>
    ${S.ui.showCart ? `<button class="sheet-more" data-act="hide-cart">${icon('plus', 'sm')} Add more products</button>` : ''}
    ${S.cart.orderId ? `<div class="order-banner">${icon('bag', 'sm')} <span>Online order <b>${esc(S.cart.orderNo)}</b>${S.cart.orderFee && S.cart.orderFee.fee ? ` · collect delivery fee <b>${fmtCur(S.cart.orderFee.fee, S.cart.orderFee.currency)}</b> too (recorded automatically)` : ''}</span></div>` : ''}
    <div class="cart-lines">${S.cart.lines.length ? S.cart.lines.map((l, i) => `<div class="cart-line">
        <div><div class="n">${esc(l.name)}</div><div class="muted small">${l.pieceYards ? fmtCur(l.unitPrice * l.pieceYards, l.priceCurrency) + ' / piece · ' + fmtQty(l.qty) + ' yd' : fmtCur(l.unitPrice, l.priceCurrency) + ' / ' + esc(l.unit || 'unit')}</div></div>
        <div class="right"><b class="num">${fmtCur(l.unitPrice * l.qty, l.priceCurrency)}</b></div>
        <div class="qty"><button data-act="qty" data-i="${i}" data-d="-1" aria-label="less">${icon('minus', 'sm')}</button>
          <input id="qty-${i}" type="number" inputmode="decimal" step="${l.pieceYards ? 1 : l.step}" min="0" value="${l.pieceYards ? r2(l.qty / l.pieceYards) : l.qty}" data-input="qty" data-i="${i}">
          <button data-act="qty" data-i="${i}" data-d="1" aria-label="more">${icon('plus', 'sm')}</button></div>
        <div class="right"><button class="btn ghost icon sm" data-act="remove" data-i="${i}" title="Remove">${icon('trash', 'sm')}</button></div>
      </div>`).join('') : `<div class="empty">${icon('cart')}Tap a product to start a sale</div>`}</div>
    <div class="cart-foot">
      <div class="row" style="margin-bottom:.7rem">
        ${can('POS_DISCOUNT') ? `<button class="btn sm" data-act="discount" ${S.cart.lines.length ? '' : 'disabled'}>${icon('tag', 'sm')} Discount</button>` : ''}
        <button class="btn sm ${cust ? 'soft' : ''}" data-act="pick-customer">${icon('user', 'sm')} ${cust ? esc(cust.Name) : 'Add customer'}</button>
      </div>
      <div class="totals">
        <div class="line"><span>Subtotal</span><span class="num">${fmtUSD(t.sub)}</span></div>
        ${t.disc ? `<div class="line"><span>Discount</span><span class="num">−${fmtUSD(t.disc)}</span></div>` : ''}
        <div class="line grand"><span>Total</span><span class="num">${fmtUSD(t.total)}</span></div>
        <div class="line"><span>In LRD at ${rate()}</span><span class="num">${fmtLRD(t.totalLRD)}</span></div>
      </div>
      <button class="btn accent block big" style="margin-top:.9rem" data-act="checkout" ${S.cart.lines.length ? '' : 'disabled'}>Charge ${fmtUSD(t.total)}</button>
    </div>
  </div>`;
}

/** How much of this line's product is in stock (other cart lines of the same product don't exist: one line per product). */
function stockLeft(l) {
  const others = S.cart.lines.filter((x) => x !== l && x.productId === l.productId).reduce((a, x) => a + x.qty, 0);
  return (stockMap()[l.productId] || 0) - others;
}
function stockOk(l, want) {
  const have = stockLeft(l);
  if (want <= have) return true;
  if (bool(setting('AllowNegativeStock'))) { toast('Stock shows ' + fmtQty(Math.max(0, have)) + ' ' + (l.unit || '') + ' — the sale will be marked for the owner to check', 'bad'); return true; }
  if (l.pieceYards) { const p = productById(l.productId) || {}; toast('Only ' + fmtQty(Math.max(0, have)) + ' ' + (p.Unit || 'yd') + ' of ' + pname(p) + ' left (' + Math.floor(Math.max(0, have) / l.pieceYards) + ' full piece' + (Math.floor(Math.max(0, have) / l.pieceYards) === 1 ? '' : 's') + ')', 'bad'); return false; }
  toast('Only ' + fmtQty(Math.max(0, have)) + ' ' + (l.unit || '') + ' of ' + l.name + ' in stock', 'bad');
  return false;
}
function addToCart(pid, mode) {
  const p = productById(pid);
  if (!p) return false;
  const piece = mode === 'piece' && hasPiece(p);
  const m = piece ? 'piece' : 'unit';
  const step = piece ? num(p.PieceYards) : isYard(p) ? 0.5 : 1;
  const add = piece ? num(p.PieceYards) : 1;
  const ex = S.cart.lines.find((l) => l.productId === pid && (l.mode || 'unit') === m);
  const stock = stockMap()[pid] || 0;
  const already = S.cart.lines.filter((l) => l.productId === pid).reduce((a, l) => a + l.qty, 0);
  const want = already + add;
  if (want > stock && !bool(setting('AllowNegativeStock'))) { toast(stock > 0 ? 'Only ' + fmtQty(stock) + ' ' + (p.Unit || '') + ' of ' + pname(p) + ' in stock' : pname(p) + ' is sold out', 'bad'); return false; }
  if (want > stock) toast('Stock shows ' + fmtQty(Math.max(0, stock)) + ' — the sale will be marked for the owner to check', 'bad');
  if (ex) ex.qty = r2(ex.qty + add);
  else if (piece) {
    S.cart.lines.push({ productId: pid, mode: 'piece', name: pname(p) + ' — full piece (' + fmtQty(p.PieceYards) + ' ' + (p.Unit || 'yd') + ')', unit: 'piece',
      pieceYards: num(p.PieceYards), qty: add, step, unitPrice: num(p.PiecePrice) / num(p.PieceYards), priceCurrency: p.PriceCurrency });
  } else S.cart.lines.push({ productId: pid, mode: 'unit', name: pname(p), unit: p.Unit, qty: 1, step, unitPrice: num(p.SellingPrice), priceCurrency: p.PriceCurrency });
  render();
  return true;
}

/* ---------- checkout ---------- */
let co = null; // checkout state { tenders: [], method, amount, changeCurrency }
/* payment types: payTypes() in v2.1.1 below (Admin → Owner settings → Payment types) */

function openCheckout() {
  co = { tenders: [], method: firstActiveMethod(), changeCurrency: curTwo() ? 'LRD' : 'USD' };
  showModal(checkoutModal);
}

/* coPaid(): see v2.2 below */

/* checkoutModal(): see v2.1.1 below */
/** Live line under the amount: change to give, or what is still missing. */
function coLive(typed) {
  const { remainUSD } = coPaid();
  const m = payTypes().find((x) => x[0] === co.method);
  const usd = (m[2] === 'USD' ? num(typed) : num(typed) / rate()) / feeMul(m[0]);
  const diff = usd - remainUSD;
  if (!(num(typed) > 0)) return '<span class="muted">Type the amount the customer gives you</span>';
  if (diff >= -0.005) {
    return diff < 0.005 ? `<span class="ok">${icon('check', 'sm')} Exact amount</span>`
      : `<span class="chg">Change to give: <b>${fmtLRD(diff * rate())}</b> <span class="muted">or ${fmtUSD(diff)}</span></span>`;
  }
  return `<span class="warn">Still missing ${fmtUSD(-diff)} · ${fmtLRD(-diff * rate())} — add it as a part payment</span>`;
}

function finishSale() {
  const { t, remainUSD } = coPaid();
  if (remainUSD > 0.005) return;
  const st = store();
  S.counter += 1;
  const receiptNo = st.Code + '-' + S.cfg.deviceId.slice(-4) + '-' + String(S.counter).padStart(5, '0');
  const rec = enqueue('sale', {
    receiptNo,
    customerId: S.cart.customerId || undefined,
    items: S.cart.lines.map((l) => Object.assign({ productId: l.productId, qty: l.qty, priceCurrency: l.priceCurrency, unitPrice: l.unitPrice },
      l.pieceYards ? { pieces: r2(l.qty / l.pieceYards), pieceYards: l.pieceYards } : {})),
    discountUSD: r2(t.disc), discountReason: t.disc ? (S.cart.discountReason || undefined) : undefined,
    creditApprovedBy: co.approvedBy || undefined,
    payments: co.tenders.map((x) => ({ method: x.method, currency: x.currency, amount: x.amount, reference: x.reference || undefined })),
    changeCurrency: co.changeCurrency,
    feeUSD: r2(coPaid().feeUSD) || undefined, taxUSD: t.tax || undefined, taxMode: t.taxMode || undefined
  });
  rec._names = S.cart.lines.map((l) => l.name);
  if (S.cart.orderId) enqueue('orderStatus', { orderId: S.cart.orderId, status: 'PAID', saleId: rec.id });
  rec._change = { usd: -remainUSD, currency: co.changeCurrency };
  persist.journal(); persist.misc();
  S.cart = { lines: [], discountUSD: 0, customerId: '' };
  S.ui.showCart = false;
  co = null;
  showModal(() => receiptModal(rec));
  render();
}

function receiptHTML(r) {
  const st = store();
  const rt = num(r.rate);
  let sub = 0;
  const lines = r.items.map((i, k) => {
    const p = productById(i.productId) || {};
    const usd = toUSDAt(i.unitPrice * i.qty, i.priceCurrency, rt);
    sub += usd;
    return `<div>${esc((r._names && r._names[k]) || p.Name || i.productId)}</div>
      <div class="l"><span>${fmtQty(i.qty)} × ${fmtCur(i.unitPrice, i.priceCurrency)}</span><span>${fmtCur(i.unitPrice * i.qty, i.priceCurrency)}</span></div>`;
  }).join('');
  const total = sub - num(r.discountUSD);
  const grand = grandOf(r, total);
  const paid = r.payments.reduce((s, p) => s + toUSDAt(p.amount, p.currency, rt), 0);
  const changeUSD = Math.max(0, paid - grand);
  const cust = r.customerId ? customers().find((c) => c.CustomerID === r.customerId) : null;
  return `<div class="receipt">
    <div class="c"><b>${esc(st.ReceiptHeader || st.Name)}</b><br>${esc(st.Address || '')}<br>${esc(st.Phone || '')}</div><hr>
    <div class="l"><span>Receipt</span><span>${esc(r.receiptNo)}</span></div>
    <div class="l"><span>Date</span><span>${fmtDate(r.timestamp)}</span></div>
    <div class="l"><span>Cashier</span><span>${esc(userName(r.userId))}</span></div>
    ${cust ? `<div class="l"><span>Customer</span><span>${esc(cust.Name)}</span></div>` : ''}<hr>
    ${lines}<hr>
    ${num(r.discountUSD) ? `<div class="l"><span>Discount</span><span>−${fmtUSD(r.discountUSD)}</span></div>` : ''}
    ${taxFeeLines(r, total).map((x) => `<div class="l"><span>${esc(x[0])}</span><span>${x[1]}</span></div>`).join('')}
    <div class="l"><b>TOTAL ${esc(curName('USD'))}</b><b>${fmtUSD(grand)}</b></div>
    ${curTwo() ? `<div class="l"><b>TOTAL ${esc(curName('LRD'))}</b><b>${fmtLRD(grand * rt)}</b></div><div class="l small"><span>Rate</span><span>${rateText(rt)}</span></div>` : ''}${taxTin()}<hr>
    ${r.payments.map((p) => `<div class="l"><span>${esc(payLabel(p.method))}${p.reference ? '<br><small>Ref. ' + esc(p.reference) + '</small>' : ''}</span><span>${fmtCur(p.amount, p.currency)}</span></div>`).join('')}
    ${changeUSD > 0.004 ? `<div class="l"><b>Change</b><b>${r.changeCurrency === 'USD' ? fmtUSD(changeUSD) : fmtLRD(changeUSD * rt)}</b></div>` : ''}
    <hr><div class="c">${esc(st.ReceiptFooter || 'Thank you!')}</div></div>`;
}

function receiptModal(r) {
  const ch = r._change && r._change.usd > 0.004 ? (r._change.currency === 'USD' ? fmtUSD(r._change.usd) : fmtLRD(r._change.usd * num(r.rate))) : '';
  return `<div class="modal-head"><span></span><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <div class="done-hero"><span class="tick">${icon('check', 'lg')}</span><h2>Sale complete</h2>
      ${ch ? `<div class="give">Give change <b>${ch}</b></div>` : '<div class="muted">No change to give</div>'}</div>
    <details class="rcpt"><summary>Show receipt ${esc(r.receiptNo)}</summary>${receiptHTML(r)}</details>
    <div class="grid2" style="margin-top:1rem">
      <button class="btn" data-act="print" data-id="${esc(r.id)}">${icon('printer')} Print</button>
      <button class="btn" data-act="sale-doc" data-id="${esc(r.id)}">${icon('share')} PDF · share · e-mail</button></div>
    <button class="btn primary block" style="margin-top:.6rem" data-act="close">New sale ${icon('arrow')}</button>
    <button class="btn ghost block sm" style="margin-top:.4rem" data-act="void-open" data-id="${esc(r.id)}">Made a mistake? Correct this sale</button>`;
}

/* ---------- customer picker ---------- */
function customerPicker() {
  const q = (S.ui.custQ || '').toLowerCase();
  const list = customers().filter((c) => !q || (c.Name + ' ' + c.Phone).toLowerCase().indexOf(q) >= 0).slice(0, 50);
  return `<div class="modal-head"><h2>${esc(L('customer'))}</h2><button class="btn ghost icon" data-act="${co ? 'back-checkout' : 'close'}">${icon('x')}</button></div>
    <div class="searchbox">${icon('search')}<input id="cust-q" type="text" placeholder="Search name or phone" value="${esc(S.ui.custQ || '')}" data-input="cust-q"></div>
    <div id="cust-list" style="margin-top:.6rem">${list.map((c) => `<div class="tender" data-act="set-customer" data-id="${esc(c.CustomerID)}" style="cursor:pointer">
      <span><b>${esc(c.Name)}</b> <span class="muted small">${esc(c.Phone)}</span></span>
      <span class="num ${c.BalanceUSD > 0 ? '' : 'muted'}">${c.BalanceUSD > 0.004 ? 'owes ' + fmtUSD(c.BalanceUSD) : '—'}</span></div>`).join('') || '<div class="empty">No customers</div>'}</div>
    <div class="row" style="margin-top:.6rem">
      ${S.cart.customerId ? '<button class="btn" data-act="set-customer" data-id="">No customer</button>' : ''}
      ${canAny('CUSTOMER_MANAGE', 'CREDIT_SALE') ? `<button class="btn primary" data-act="new-customer">${icon('plus', 'sm')} New ${esc(lc(L('customer')))}</button>` : ''}</div>`;
}

/* customerForm(): see v2.2 below */

/* =====================================================================
 * Online orders (from the WhatsApp shop)
 * ===================================================================== */
const ORDER_TABS = [['NEW', 'New'], ['CONFIRMED', 'Confirmed'], ['PAID', 'Paid · to hand over'], ['DONE', 'Done']];
const ORDER_BADGE = { NEW: 'warn', CONFIRMED: 'brand', PAID: 'ok', DELIVERED: '', CANCELLED: 'bad' };

function orders() {
  const list = (S.snap.orders || []).map((o) => Object.assign({}, o));
  const byId = {}; list.forEach((o) => { byId[o.OrderID] = o; });
  liveRecords().forEach((r) => {
    if (r.type === 'orderStatus' && byId[r.orderId]) { byId[r.orderId].Status = r.status; byId[r.orderId]._pending = true; if (r.saleId) byId[r.orderId].SaleID = r.saleId; }
  });
  return list;
}
const newOrderCount = () => orders().filter((o) => o.Status === 'NEW').length;
const waLink = (phone, text) => {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10 && d[0] === '0') d = '231' + d.slice(1);
  if (d.length === 9 && d[0] !== '0') d = '231' + d;
  return 'https://wa.me/' + d + (text ? '?text=' + encodeURIComponent(text) : '');
};

function viewOrders() {
  const tab = S.ui.orderTab || 'NEW';
  const all = orders();
  const count = (k) => all.filter((o) => (k === 'DONE' ? ['DELIVERED', 'CANCELLED'].indexOf(o.Status) >= 0 : o.Status === k)).length;
  const list = all.filter((o) => (tab === 'DONE' ? ['DELIVERED', 'CANCELLED'].indexOf(o.Status) >= 0 : o.Status === tab));
  return `<div class="page-head"><div><h2>Online orders</h2><div class="sub">Orders customers sent from your WhatsApp shop</div></div>
      <button class="btn" data-act="sync-now">${icon('sync', 'sm')} Check for new orders</button></div>
    <div class="tabs">${ORDER_TABS.map((t) => `<button class="tab ${tab === t[0] ? 'on' : ''}" data-act="order-tab" data-t="${t[0]}">${t[1]}${count(t[0]) ? ` (${count(t[0])})` : ''}</button>`).join('')}</div>
    ${list.length ? `<div class="orders">${list.map(orderCard).join('')}</div>`
      : `<div class="card empty">${icon('bag')}${tab === 'NEW' ? 'No new orders. Share your shop link on WhatsApp status to get orders.' : 'Nothing here.'}</div>`}`;
}

function orderCard(o) {
  const items = o.Items || [];
  const acts = [];
  const hello = `Hello ${o.CustomerName}, thank you for your order ${o.OrderNo} at ${store().Name}:${orderItemsText(o)}`;
  if (o.Status === 'NEW') {
    acts.push(`<a class="btn sm wa" href="${esc(waLink(o.CustomerPhone, hello + 'We have your items. Total ' + fmtUSD(o.TotalUSD) + ' / ' + fmtLRD(o.TotalLRD) + '. You can pay by MTN MoMo, Orange Money or cash. '))}" target="_blank" rel="noopener">${icon('chat', 'sm')} WhatsApp customer</a>`);
    acts.push(`<button class="btn sm primary" data-act="order-status" data-id="${esc(o.OrderID)}" data-s="CONFIRMED">${icon('check', 'sm')} Confirm</button>`);
  }
  if (o.Status === 'NEW' || o.Status === 'CONFIRMED') {
    if (o.Status === 'CONFIRMED') acts.push(`<a class="btn sm wa" href="${esc(waLink(o.CustomerPhone, hello))}" target="_blank" rel="noopener">${icon('chat', 'sm')} WhatsApp</a>`);
    if (can('POS_SELL')) acts.push(`<button class="btn sm accent" data-act="order-ring" data-id="${esc(o.OrderID)}">${icon('cart', 'sm')} Paid — ring up sale</button>`);
    acts.push(`<button class="btn sm danger" data-act="order-status" data-id="${esc(o.OrderID)}" data-s="CANCELLED">Cancel</button>`);
  }
  if (o.Status === 'PAID') {
    acts.push(`<button class="btn sm primary" data-act="order-status" data-id="${esc(o.OrderID)}" data-s="DELIVERED">${icon('check', 'sm')} ${o.Method === 'DELIVERY' ? 'Delivered' : 'Picked up'}</button>`);
    acts.push(`<a class="btn sm wa" href="${esc(waLink(o.CustomerPhone, hello + (o.Method === 'DELIVERY' ? 'Your order is on the way.' : 'Your order is ready for pickup.')))}" target="_blank" rel="noopener">${icon('chat', 'sm')} Tell customer</a>`);
  }
  return `<div class="card order">
    <div class="row between"><div><b class="ono">${esc(o.OrderNo)}</b> <span class="badge ${ORDER_BADGE[o.Status] || ''}">${esc(o.Status)}${o._pending ? ' · not synced' : ''}</span>
      <div class="muted small">${fmtDate(o.CreatedAt)}</div><div class="osum">${items.length} item${items.length === 1 ? '' : 's'} · ${o.Method === 'DELIVERY' ? 'Delivery' + (o.Place ? ' – ' + esc(o.Place) : '') : 'Pickup' + (o.Place ? ' – ' + esc(o.Place) : '')}${o.PayMethod ? ' · pays ' + (o.PayMethod === 'COD' ? 'cash' : esc(payLabel(o.PayMethod))) + (num(o.PayFeePct) ? ' (+' + num(o.PayFeePct) + '% fee)' : '') : ''}</div></div>
      <div class="right"><div class="ototal">${fmtUSD(o.TotalUSD)}</div><div class="muted small">${fmtLRD(o.TotalLRD)}</div></div></div>
    <div class="ocust"><span class="avatar">${esc(initials(o.CustomerName))}</span><div><b>${esc(o.CustomerName)}</b><div class="muted small">${esc(o.CustomerPhone)}</div></div></div>
    <div class="ometa">${o.Method === 'DELIVERY' ? `${icon('truck', 'sm')} <span><b>Delivery${o.Place ? ' – ' + esc(o.Place) : ''}</b> · ${esc(o.Address || '')}</span>` : `${icon('store', 'sm')} <span><b>Pickup</b> · ${esc(o.Place || 'at the shop')}</span>`}</div>
    ${o.Note ? `<div class="onote">“${esc(o.Note)}”</div>` : ''}
    <div class="olines">${items.map((l) => `<div><span>${fmtQty(l.qty)} × ${esc(l.name)}${l.custom ? `<br><small class="ocustom">✎ ${esc([l.custom.name ? 'Name: ' + l.custom.name : '', l.custom.colours ? 'Colours: ' + l.custom.colours : ''].filter(Boolean).join(' · '))}${l.leadDays ? ' · ' + l.leadDays + ' days' : ''}</small>` : ''}</span><span class="num">${fmtCur(l.total, l.currency)}</span></div>`).join('')}
      ${o.Method === 'DELIVERY' ? `<div class="muted"><span>Delivery fee</span><span class="num">${num(o.Fee) ? fmtCur(o.Fee, o.FeeCurrency) : 'Free'}</span></div>` : ''}</div>
    ${acts.length ? `<div class="row oacts">${acts.join('')}</div>` : ''}
  </div>`;
}

function ringUpOrder(o) {
  if (S.cart.lines.length && !confirm('Replace the current sale with order ' + o.OrderNo + '?')) return;
  const missing = [];
  const lines = [];
  (o.Items || []).forEach((l) => {
    const p = productById(l.id);
    if (!p) { missing.push(l.name); return; }
    lines.push({ productId: p.ProductID, name: p.Name, unit: p.Unit, qty: num(l.qty), step: isYard(p) ? 0.5 : 1, unitPrice: num(l.price), priceCurrency: l.currency });
  });
  S.cart = { lines, discountUSD: 0, customerId: '', orderId: o.OrderID, orderNo: o.OrderNo, orderFee: o.Method === 'DELIVERY' ? { fee: num(o.Fee), currency: o.FeeCurrency } : null };
  if (missing.length) toast('Not found in this store: ' + missing.join(', '), 'bad');
  S.view = 'pos'; S.ui.showCart = true;
  render();
  setTimeout(() => { const c = $('#cart-panel'); if (c) c.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 60);
}

/* =====================================================================
 * Admin → Online shop
 * ===================================================================== */
async function loadShopAdmin() {
  S.ui.shopLoading = true; render();
  try { S.shopAdmin = await adminCall('shopData', { storeId: shopStoreId() }); }
  catch (e) { toast(e.message, 'bad'); }
  S.ui.shopLoading = false; render();
}
function shopStoreId() {
  if (store().StoreID !== 'HQ') return store().StoreID;
  const shops = (S.snap.stores || []).filter((s) => s.Type === 'SHOP' && s.Status === 'ACTIVE');
  if (!S.ui.shopStore && shops[0]) S.ui.shopStore = shops[0].StoreID;
  return S.ui.shopStore;
}
function shopLink(d) {
  const base = String(d.shopUrl || '').trim();
  const code = d.store.Code;
  if (base) return base + (base.indexOf('?') >= 0 ? '&' : '?') + 'shop=' + encodeURIComponent(code);
  return d.webAppUrl ? d.webAppUrl + '?shop=' + encodeURIComponent(code) : '';
}

function adminShop() {
  if (!S.shopAdmin || S.shopAdmin.store.StoreID !== shopStoreId()) {
    return `<div class="card empty">${S.ui.shopLoading ? 'Loading…' : `<button class="btn primary" data-act="shop-load">Load online shop settings</button>`}</div>`;
  }
  const d = S.shopAdmin;
  const st = d.store;
  const on = bool(st.OnlineShop);
  const link = shopLink(d);
  const del = d.options.filter((o) => o.Type === 'DELIVERY');
  const pick = d.options.filter((o) => o.Type === 'PICKUP');
  const shops = (S.snap.stores || []).filter((s) => s.Type === 'SHOP' && s.Status === 'ACTIVE');
  const q = (S.ui.shopQ || '').toLowerCase();
  const prods = d.products.filter((p) => p.Status === 'ACTIVE' && (!q || pname(p).toLowerCase().indexOf(q) >= 0))
    .sort((a, b) => pname(a).localeCompare(pname(b)));
  return `
  ${store().StoreID === 'HQ' ? `<div class="field" style="max-width:340px"><label>Shop</label><select data-input="shop-store">${shops.map((s) => `<option value="${esc(s.StoreID)}" ${s.StoreID === st.StoreID ? 'selected' : ''}>${esc(s.Code + ' ' + s.Name)}</option>`).join('')}</select></div>` : ''}
  <div class="rcols" style="margin-top:0">
    <div class="card"><h3>${icon('chat')} WhatsApp shop</h3>
      <form data-form="shop-settings">
        <label class="check"><input type="checkbox" name="onlineShop" ${on ? 'checked' : ''}> <b>Take orders online</b></label>
        <div class="field" style="margin-top:.6rem"><label>WhatsApp number that receives orders (with country code)</label>
          <input name="whatsapp" type="tel" value="${esc(st.WhatsApp || '')}" placeholder="231770123456"></div>
        <div class="field"><label>Welcome message on the shop page</label><input name="shopMessage" type="text" value="${esc(st.ShopMessage || '')}" placeholder="e.g. Order before 2pm for same-day delivery"></div>
        <div class="grid2"><div class="field"><label>Shop address</label><input name="address" type="text" value="${esc(st.Address || '')}" placeholder="e.g. Broad Street, Monrovia"></div>
          <div class="field"><label>Opening hours</label><input name="hours" type="text" value="${esc(st.Hours || '')}" placeholder="e.g. Mon–Sat 8am–6pm"></div></div>
        <button class="btn primary" type="submit">Save</button></form></div>
    <div class="card"><h3>${icon('link')} Your shop link</h3>
      ${on && link ? `<div class="linkbox"><input id="shop-link" type="text" readonly value="${esc(link)}"><button class="btn sm" data-act="copy-link">Copy</button></div>
        <div class="row" style="margin:.7rem 0"><a class="btn sm wa" href="https://wa.me/?text=${encodeURIComponent('Shop with us on WhatsApp 👇\n' + link)}" target="_blank" rel="noopener">${icon('chat', 'sm')} Share on WhatsApp</a>
          <a class="btn sm" href="${esc(link)}" target="_blank" rel="noopener">Open shop</a></div>
        <img class="qr" alt="QR code for the shop" src="https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=8&data=${encodeURIComponent(link)}">
        <p class="muted small">Print the QR code for your shop door and counter. Put the link in your WhatsApp Business profile and status.</p>`
        : `<p class="muted">${on ? 'Deploy the web app first to get a link.' : 'Turn on “Take orders online” and add your WhatsApp number to get your shop link.'}</p>`}</div>
  </div>

  <div class="rcols">
    <div class="card"><div class="row between"><h3 style="margin:0">${icon('truck')} Delivery areas</h3><button class="btn sm" data-act="opt-edit" data-type="DELIVERY">${icon('plus', 'sm')} Add area</button></div>
      <p class="muted small">Customers pay this fee on top of their items.</p>
      ${del.length ? del.map((o) => optRow(o)).join('') : '<div class="empty">No delivery areas — customers can only pick up.</div>'}</div>
    <div class="card"><div class="row between"><h3 style="margin:0">${icon('store')} Pickup places</h3><button class="btn sm" data-act="opt-edit" data-type="PICKUP">${icon('plus', 'sm')} Add place</button></div>
      <p class="muted small">Your shop or agreed meeting points.</p>
      ${pick.length ? pick.map((o) => optRow(o)).join('') : '<div class="empty">No pickup places — customers can only choose delivery.</div>'}</div>
  </div>

  <div class="rcols">
    <div class="card"><h3>${icon('image')} Shop look</h3>
      <form data-form="brand">
        <div class="row" style="align-items:center;gap:.8rem;margin-bottom:.6rem">
          ${d.brand && d.brand.logo ? `<img class="logoprev" src="${esc(d.brand.logo)}" alt="Logo" referrerpolicy="no-referrer">` : '<span class="logoprev ph">Logo</span>'}
          <button type="button" class="btn sm" data-act="photo-pick" data-id="logo">${icon('image', 'sm')} ${d.brand && d.brand.logo ? 'Change logo' : 'Upload logo'}</button>
          ${d.brand && d.brand.logo ? '<button type="button" class="btn sm ghost" data-act="logo-clear">Remove</button>' : ''}</div>
        <div class="field"><label>Tagline</label><input name="tagline" type="text" maxlength="80" value="${esc((d.brand || {}).tagline || '')}" placeholder="e.g. Style. Quality. Elegance."></div>
        <div class="field"><label>Top strip (announcement)</label><input name="announcement" type="text" maxlength="160" value="${esc((d.brand || {}).announcement || '')}" placeholder="e.g. Delivery across Monrovia · Order on WhatsApp"></div>
        <div class="field"><label>Facebook page link</label><input name="facebook" type="url" value="${esc((d.brand || {}).facebook || '')}" placeholder="https://facebook.com/yourpage"></div>
        <div class="grid2"><div class="field"><label>Instagram (optional)</label><input name="instagram" type="url" value="${esc((d.brand || {}).instagram || '')}"></div>
          <div class="field"><label>TikTok (optional)</label><input name="tiktok" type="url" value="${esc((d.brand || {}).tiktok || '')}"></div></div>
        <p class="muted small">The shop's main colour is this store's colour (Admin → Stores → colour).</p>
        <button class="btn primary" type="submit">Save look</button></form></div>
    <div class="card"><div class="row between"><h3 style="margin:0">${icon('image')} Banners</h3><button class="btn sm" data-act="banner-edit">${icon('plus', 'sm')} Add banner</button></div>
      <p class="muted small">The big slides at the top of the shop. A wide photo (people wearing your products) works best. No photo? Your product photos are used.</p>
      ${(d.banners || []).length ? d.banners.map((b) => `<div class="list-item ${bool(b.Active) || b.Active === '' ? '' : 'muted'}">
        ${b.ImageURL ? `<img class="pthumb" src="${esc(b.ImageURL)}" alt="" referrerpolicy="no-referrer">` : `<span class="pthumb ph">${icon('image', 'sm')}</span>`}
        <span class="grow"><b>${esc(b.Title || '(photo only)')}</b><div class="muted small">${esc(b.Text || '')}${b.StoreID ? '' : ' · all shops'}</div></span>
        <button class="btn sm ghost" data-act="banner-edit" data-id="${esc(b.BannerID)}">Edit</button></div>`).join('') : '<div class="empty">No banners yet — the shop shows your welcome message instead.</div>'}</div>
  </div>

  <div class="card" style="margin-top:1rem"><div class="row between"><h3 style="margin:0">${icon('image')} Products in the shop</h3>
      <div class="searchbox" style="max-width:280px">${icon('search')}<input id="shop-q" type="text" placeholder="Find product" value="${esc(S.ui.shopQ || '')}" data-input="shop-q"></div></div>
    <p class="muted small">Tick to show a product online. Add a clear photo — it sells much better.</p>
    <div class="plist">${prods.map((p) => `<div class="list-item">
      ${p.ImageURL ? `<img class="pthumb" src="${esc(p.ImageURL)}" alt="" referrerpolicy="no-referrer">` : `<span class="pthumb ph">${esc(initials(p.Name))}</span>`}
      <span class="grow">${colourSwatch(p.Colour)}<b>${esc(pname(p))}</b> ${num(p.SalePrice) ? `<span class="badge bad">Sale ${fmtCur(p.SalePrice, p.PriceCurrency)}</span>` : ''}${p.OnlineTag ? ` <span class="badge info">${p.OnlineTag === 'NEW' ? 'New' : 'Featured'}</span>` : ''}${p.Personalise ? ' <span class="badge">Made to order</span>' : ''}
        <div class="muted small">${esc(p.Description || 'No description')}${(p.MoreImages || []).length ? ' · ' + (p.MoreImages.length + 1) + ' photos' : ''}</div></span>
      <label class="check" style="margin:0"><input type="checkbox" data-act="online-toggle" data-id="${esc(p.ProductID)}" ${p.ShowOnline ? 'checked' : ''}> Online</label>
      <button class="btn sm" data-act="photo-pick" data-id="${esc(p.ProductID)}">${icon('image', 'sm')} Photo</button>
      <button class="btn sm ghost" data-act="desc-edit" data-id="${esc(p.ProductID)}">Edit</button></div>`).join('')}</div>
    <input type="file" id="photo-file" accept="image/*" hidden>
  </div>`;
}

function optRow(o) {
  const active = !(o.Active === false || String(o.Active).toUpperCase() === 'FALSE');
  return `<div class="list-item ${active ? '' : 'muted'}"><span class="grow"><b>${esc(o.Name)}</b>${o.Details ? `<div class="muted small">${esc(o.Details)}</div>` : ''}${active ? '' : ' <span class="badge">hidden</span>'}</span>
    ${o.Type === 'DELIVERY' ? `<b class="num">${num(o.Fee) ? fmtCur(o.Fee, o.Currency) : 'Free'}</b>` : ''}
    <button class="btn sm ghost" data-act="opt-edit" data-id="${esc(o.OptionID)}">Edit</button></div>`;
}

function optForm(o, type) {
  o = o || { Type: type, Currency: 'USD', Fee: '', Active: true };
  const del = o.Type === 'DELIVERY';
  const active = !(o.Active === false || String(o.Active).toUpperCase() === 'FALSE');
  return `<div class="modal-head"><h2>${o.OptionID ? 'Edit' : 'Add'} ${del ? 'delivery area' : 'pickup place'}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="opt" data-id="${esc(o.OptionID || '')}" data-type="${esc(o.Type)}">
      <div class="field"><label>${del ? 'Area name' : 'Place name'}</label><input name="name" type="text" required value="${esc(o.Name || '')}" placeholder="${del ? 'e.g. Sinkor' : 'e.g. ELWA Junction'}"></div>
      ${del ? `<div class="grid2"><div class="field"><label>Fee currency</label><select name="currency"><option ${o.Currency === 'USD' ? 'selected' : ''}>USD</option><option ${o.Currency === 'LRD' ? 'selected' : ''}>LRD</option></select></div>
        <div class="field"><label>Delivery fee (0 = free)</label><input name="fee" type="number" step="any" min="0" value="${esc(o.Fee)}"></div></div>` : ''}
      <div class="field"><label>Details shown to customers (optional)</label><input name="details" type="text" value="${esc(o.Details || '')}" placeholder="${del ? 'e.g. Same day if ordered before 2pm' : 'e.g. Weekdays after 4pm, we agree the time on WhatsApp'}"></div>
      <label class="check"><input type="checkbox" name="active" ${active ? 'checked' : ''}> Show to customers</label>
      <button class="btn primary block" style="margin-top:1rem" type="submit">Save</button></form>`;
}

function descForm(p) {
  const priceOK = can('PRODUCT_MANAGE') || can('PRICE_MANAGE');
  return `<div class="modal-head"><h2>${esc(p.Name)}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="desc" data-id="${esc(p.ProductID)}">
      <div class="field"><label>Description shown in the shop</label><textarea name="description" rows="4" placeholder="Material, size, colours, what it is good for">${esc(p.Description || '')}</textarea></div>
      <div class="field"><label>Main photo link (or use the Photo button to upload)</label><input name="imageUrl" type="url" value="${esc(p.ImageURL || '')}" placeholder="https://… or a Google Drive share link"></div>
      <div class="field"><label>More photos (one link per line, up to 6)</label><textarea name="moreImages" rows="3" placeholder="https://…">${esc((p.MoreImages || []).join('\n'))}</textarea>
        <button type="button" class="btn sm" style="margin-top:.4rem" data-act="photo-pick" data-id="more:${esc(p.ProductID)}">${icon('image', 'sm')} Upload another photo</button></div>
      <div class="grid2">
        <div class="field"><label>Label in the shop</label><select name="onlineTag">
          <option value="" ${!p.OnlineTag ? 'selected' : ''}>None</option><option value="NEW" ${p.OnlineTag === 'NEW' ? 'selected' : ''}>New</option><option value="FEATURED" ${p.OnlineTag === 'FEATURED' ? 'selected' : ''}>Featured (our picks)</option></select></div>
        ${priceOK ? `<div class="field"><label>Sale price in ${esc(p.PriceCurrency || 'USD')} (empty = no sale)</label><input name="salePrice" type="number" step="any" min="0" value="${esc(p.SalePrice)}" placeholder="Normal price ${fmtCur(p.SellingPrice, p.PriceCurrency)}"></div>` : '<div></div>'}
      </div>
      ${priceOK ? '<p class="muted small" style="margin-top:-.3rem">The sale price is also charged at the till while it is set.</p>' : ''}
      <label class="check"><input type="checkbox" name="personalise" ${p.Personalise ? 'checked' : ''}> <b>Made to order</b> — customer types a name and colours</label>
      <div class="field" style="max-width:220px;margin-top:.5rem"><label>Ready in (days)</label><input name="leadDays" type="number" min="0" step="1" value="${esc(p.LeadDays)}" placeholder="e.g. 5"></div>
      <button class="btn primary block" type="submit">Save</button></form>`;
}

function bannerForm(b) {
  b = b || { Active: true };
  const cats = (S.snap.categories || []).filter((c) => c.Type === 'PRODUCT').map((c) => c.Name);
  const links = [['', 'All products'], ['new', 'New in'], ['sale', 'On sale'], ['best', 'Best sellers'], ['custom', 'Made to order']].concat(cats.map((c) => [c, c]));
  const active = !(b.Active === false || String(b.Active).toUpperCase() === 'FALSE');
  return `<div class="modal-head"><h2>${b.BannerID ? 'Edit' : 'Add'} banner</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="banner" data-id="${esc(b.BannerID || '')}">
      <div class="field"><label>Title</label><input name="title" type="text" maxlength="80" value="${esc(b.Title || '')}" placeholder="e.g. Headwear that makes every occasion"></div>
      <div class="field"><label>Short text (optional)</label><input name="text" type="text" maxlength="200" value="${esc(b.Text || '')}"></div>
      <div class="grid2"><div class="field"><label>Button text</label><input name="buttonText" type="text" maxlength="30" value="${esc(b.ButtonText || '')}" placeholder="Shop now"></div>
        <div class="field"><label>Button opens</label><select name="link">${links.map((l) => `<option value="${esc(l[0])}" ${String(b.Link || '') === l[0] ? 'selected' : ''}>${esc(l[1])}</option>`).join('')}</select></div></div>
      <div class="field"><label>Photo (optional)</label><input name="imageUrl" type="url" value="${esc(b.ImageURL || '')}" placeholder="https://… or upload">
        <button type="button" class="btn sm" style="margin-top:.4rem" data-act="photo-pick" data-id="banner">${icon('image', 'sm')} Upload photo</button></div>
      <div class="grid2"><div class="field"><label>Order</label><input name="sortOrder" type="number" step="1" value="${esc(b.SortOrder || '')}"></div>
        <label class="check" style="align-self:end"><input type="checkbox" name="allShops" ${!b.StoreID ? 'checked' : ''}> Show in all shops</label></div>
      <label class="check"><input type="checkbox" name="active" ${active ? 'checked' : ''}> Show in the shop</label>
      <div class="row" style="margin-top:1rem;gap:.5rem"><button class="btn primary grow" type="submit">Save</button>
        ${b.BannerID ? `<button type="button" class="btn danger" data-act="banner-del" data-id="${esc(b.BannerID)}">Delete</button>` : ''}</div></form>`;
}

/** Resize a photo on the device (max 900px, JPEG) before uploading. */
function resizeImage(file, maxSide) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = maxSide || 800;
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', max > 1000 ? 0.8 : 0.75));
    };
    img.onerror = () => reject(new Error('Could not read that photo'));
    img.src = url;
  });
}

/* =====================================================================
 * Stock
 * ===================================================================== */
/** Products grouped as on the till: colours/sizes of one product together. */
function stockGroups(list) {
  const stock = stockMap();
  const out = []; const seen = {};
  list.forEach((p) => {
    if (p.GroupID) { if (seen[p.GroupID]) { seen[p.GroupID].items.push(p); return; } out.push(seen[p.GroupID] = { id: p.GroupID, items: [p] }); }
    else out.push({ id: p.ProductID, items: [p] });
  });
  out.forEach((g) => {
    g.p = g.items[0]; g.multi = g.items.length > 1 || !!g.p.GroupID;
    g.qty = g.items.reduce((a, x) => a + (stock[x.ProductID] || 0), 0);
    g.low = g.items.filter((x) => (stock[x.ProductID] || 0) > 0 && (stock[x.ProductID] || 0) <= num(x.ReorderLevel)).length;
    g.out = g.items.filter((x) => (stock[x.ProductID] || 0) <= 0).length;
    g.sell = g.items.reduce((a, x) => a + Math.max(0, stock[x.ProductID] || 0) * num(x.SellingPrice), 0);
    g.state = g.qty <= 0 ? 'out' : (g.low || g.out) ? 'low' : 'ok';
  });
  return out;
}
function viewStock() {
  const stock = stockMap();
  const q = (S.ui.stockQ || '').toLowerCase();
  const f = S.ui.stockF || 'all';
  const cat = S.ui.stockCat || '';
  const all = (S.snap.products || []).filter((p) => p.Sells !== false);
  const groups = stockGroups(all);
  const n = { all: groups.length, low: groups.filter((g) => g.state === 'low').length, out: groups.filter((g) => g.state === 'out').length };
  n.ok = n.all - n.low - n.out;
  const shown = groups.filter((g) => (!cat || g.p.Category === cat) && (f === 'all' || g.state === f) &&
    (!q || g.items.some((p) => (p.Name + ' ' + optLabel(p) + ' ' + p.SKU + ' ' + p.Category).toLowerCase().indexOf(q) >= 0)));
  const canIntake = can('STOCK_INTAKE') && !(store().Type === 'SHOP' && !bool(setting('ShopsBuyFromSuppliers')));
  // selling value of what is shown, per currency (works offline)
  const sv = { USD: 0, LRD: 0 };
  shown.forEach((g) => g.items.forEach((p) => { sv[p.PriceCurrency === 'LRD' ? 'LRD' : 'USD'] += Math.max(0, stock[p.ProductID] || 0) * num(p.SellingPrice); }));
  const cats = Array.from(new Set(all.map((p) => p.Category))).sort();
  const tab = (k, label, cls) => `<button class="st-card ${cls} ${f === k ? 'on' : ''}" data-act="stock-f" data-f="${k}"><b>${n[k]}</b><span>${label}</span></button>`;
  const qtyTxt = (x, p) => `${fmtQty(x)} ${esc(p.Unit || '')}`;
  const pieceTxt = (x, p) => hasPiece(p) && x > 0 ? `<div class="muted small">≈ ${fmtQty(Math.floor(x / num(p.PieceYards)))} full piece${Math.floor(x / num(p.PieceYards)) === 1 ? '' : 's'}</div>` : '';
  return `<div class="page-head"><div><h2>Stock — ${esc(store().Name)}</h2><div class="sub">What you have, what is running low, and what it is worth</div></div>
      <div class="row" style="flex-wrap:wrap;gap:.4rem">${can('PRODUCT_MANAGE') ? `<button class="btn primary" data-act="np-open">${icon('plus', 'sm')} New ${esc(lc(L('product')))}</button>` : ''}
      ${canIntake ? `<button class="btn" data-act="intake">${icon('box', 'sm')} ${feature('Suppliers') ? 'Receive stock' : 'Add stock'}</button>` : ''}
      ${can('STOCK_ADJUST') ? `<button class="btn" data-act="go" data-view="count">${icon('check', 'sm')} Count the shelf</button>
        <button class="btn ghost" data-act="adjust">${icon('sliders', 'sm')} Adjust</button>` : ''}</div></div>
    <div class="st-cards">${tab('all', 'products', '')}${tab('ok', 'in stock', 'ok')}${tab('low', 'running low', 'warn')}${tab('out', 'sold out', 'bad')}</div>
    ${stockValueCard(sv)}
    <div class="row" style="margin:.8rem 0 .6rem;gap:.5rem;flex-wrap:wrap"><div class="searchbox grow" style="max-width:380px">${icon('search')}<input id="stock-q" type="text" placeholder="Search name, colour, code" value="${esc(S.ui.stockQ || '')}" data-input="stock-q"></div>
      <select data-input="stock-cat" style="max-width:200px"><option value="">All categories</option>${cats.map((c) => `<option ${c === cat ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
    <div class="card st-list">${shown.map((g) => {
      const open = S.ui.stockOpen === g.id;
      const p = g.p;
      const thumb = (g.items.find((x) => x.ImageURL) || {}).ImageURL;
      const head = `<div class="st-row grp" data-act="pd-open" data-id="${esc(g.id)}">
        <span class="st-thumb">${thumb ? `<img src="${esc(imgSmall(thumb))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : `<b>${esc(initials(p.Name))}</b>`}<span class="st-dot ${g.state}"></span></span>
        <span class="grow"><b>${esc(g.multi ? p.Name : pname(p))}</b>
          <div class="muted small">${esc(p.Category)}${g.multi ? ` · ${optCount(g.items)}` : ''}${g.out && g.multi && g.qty > 0 ? ` · <span class="bad-t">${g.out} sold out</span>` : ''}${g.low ? ` · <span class="warn-t">${g.low} low</span>` : ''}</div></span>
        <span class="right"><b class="st-q ${g.state}">${g.qty <= 0 ? 'None' : qtyTxt(g.qty, p)}</b>${!g.multi ? pieceTxt(g.qty, p) : ''}
          <div class="muted small">${g.multi && new Set(g.items.map((x) => x.SellingPrice)).size > 1 ? 'from ' + fmtCur(Math.min(...g.items.map((x) => num(x.SellingPrice))), p.PriceCurrency) : fmtCur(p.SellingPrice, p.PriceCurrency)}${hasPiece(p) ? ' / ' + esc(p.Unit || 'yd') : ''}</div></span>
        <span class="st-chev">${icon('arrow', 'sm')}</span></div>`;
      const kids = false ? `<div class="st-kids">${g.items.slice().sort((a, b) => optLabel(a).localeCompare(optLabel(b))).map((x) => {
        const qx = stock[x.ProductID] || 0; const stt = qx <= 0 ? 'out' : qx <= num(x.ReorderLevel) ? 'low' : 'ok';
        return `<div class="st-row kid">${colourSwatch(x.Colour) || '<span class="st-dot ' + stt + '"></span>'}<span class="grow">${esc(optLabel(x))}<div class="muted small">${fmtCur(x.SellingPrice, x.PriceCurrency)}${x.SKU ? ' · ' + esc(x.SKU) : ''}</div></span>
          <span class="right"><b class="st-q ${stt}">${qx <= 0 ? 'None' : qtyTxt(qx, x)}</b>${pieceTxt(qx, x)}</span></div>`; }).join('')}</div>` : '';
      return head + kids;
    }).join('') || '<div class="empty">Nothing here</div>'}</div>`;
}
function stockValueCard(sv) {
  const sell = `<div class="sv-sell"><span class="muted small">Selling value of the list below</span>
      <b>${fmtUSD(sv.USD)}</b><span class="muted">+</span><b>${fmtLRD(sv.LRD)}</b></div>`;
  if (!can('VIEW_COST_PROFIT')) return `<div class="card sv">${sell}</div>`;
  const v = S.stockValue;
  if (!v && !S.ui.svLoading && S.session.token && navigator.onLine) setTimeout(loadStockValue, 0);
  if (!v) return `<div class="card sv">${sell}<div class="muted small" style="margin-top:.4rem">${S.ui.svLoading ? 'Working out the value at cost…' : 'Cost value needs internet.'}</div></div>`;
  const prof = (a, b) => b - a;
  const blk = (title, sub, c, sl, pr, fmt, extra) => `<div class="sv-b"><div class="sv-h"><b>${title}</b><span class="muted small">${sub}</span></div>
      <div class="sv-n"><span>Cost<small>what you paid</small></span><b>${fmt(c)}</b>${extra ? `<i>${extra[0]}</i>` : ''}</div>
      <div class="sv-n"><span>Selling value<small>if all sold</small></span><b>${fmt(sl)}</b>${extra ? `<i>${extra[1]}</i>` : ''}</div>
      <div class="sv-n pos"><span>Profit<small>expected</small></span><b>${fmt(pr)}</b></div></div>`;
  return `<div class="card sv"><div class="row between" style="align-items:center"><h3 style="margin:0">Stock value</h3><span class="muted small">${fmtDate(v.at)} · <a href="#" data-act="sv-reload">refresh</a></span></div>
    <div class="sv-grid">
      ${blk('US$ products', fmtQty(v.usd.items) + ' items', v.usd.cost, v.usd.sell, prof(v.usd.cost, v.usd.sell), fmtUSD)}
      ${blk('L$ products', fmtQty(v.lrd.items) + ' items', v.lrd.cost, v.lrd.sell, prof(v.lrd.cost, v.lrd.sell), fmtLRD)}
      ${blk('All together', 'at L$' + fmtQty(v.rate) + ' = $1', v.combinedCostUSD, v.combinedSellUSD, v.combinedSellUSD - v.combinedCostUSD, fmtUSD, [fmtLRD(v.combinedCostUSD * v.rate), fmtLRD(v.combinedSellUSD * v.rate)])}
    </div>
    ${v.noCost.length ? `<details class="sv-miss"><summary>${icon('alert', 'sm')} ${v.noCost.length} product${v.noCost.length === 1 ? ' has' : 's have'} no cost price — not counted in cost</summary>
      <div class="muted small">${v.noCost.map(esc).join(' · ')}</div><div class="small" style="margin-top:.3rem">Add it in Admin → Products → Edit.</div></details>` : ''}</div>`;
}
async function loadStockValue() {
  S.ui.svLoading = true;
  try { S.stockValue = await adminCall('stockValue', { storeId: store().StoreID }); } catch (e) { if (e.code !== 'AUTH') toast(e.message, 'bad'); }
  S.ui.svLoading = false; renderBg();
}

const imgSmall = (u) => (/lh3\.googleusercontent\.com\/d\/[\w-]+$/.test(u) ? u + '=w300' : u);
const imgBig = (u) => (/lh3\.googleusercontent\.com\/d\/[\w-]+$/.test(u) ? u + '=w900' : u);
/* ---------- Product card: photo(s), stock per colour, prices, quick actions ---------- */
function pdItems() {
  const g = groupOf(S.ui.pdId);
  const items = g.length ? g : [productById(S.ui.pdId)].filter(Boolean);
  return items.sort((a, b) => optLabel(a).localeCompare(optLabel(b)));
}
const canPhoto = () => can('PRODUCT_MANAGE') || can('SHOP_MANAGE');
function productCard() {
  const items = pdItems();
  if (!items.length) return `<div class="modal-head"><h2>Product</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div><div class="empty">Not found</div>`;
  const cur = items.find((x) => x.ProductID === S.ui.pdSel) || items.find((x) => x.ImageURL && (stockMap()[x.ProductID] || 0) > 0) || items.find((x) => x.ImageURL) || items[0];
  S.ui.pdSel = cur.ProductID;
  const multi = items.length > 1 || !!cur.GroupID;
  const stock = stockMap();
  const q = stock[cur.ProductID] || 0;
  const total = items.reduce((a, x) => a + (stock[x.ProductID] || 0), 0);
  const full = S.admin && (S.admin.products || []).find((x) => x.ProductID === cur.ProductID);
  if ((!S.admin || (!full && S.ui.pdReloaded !== cur.ProductID)) && !S.ui.pdLoading && S.session.token && navigator.onLine && (can('VIEW_COST_PROFIT') || can('PRODUCT_MANAGE') || can('SHOP_MANAGE'))) {
    S.ui.pdReloaded = cur.ProductID;
    S.ui.pdLoading = true;
    adminCall('adminData', {}).then((d) => { S.admin = d; }).catch(() => {}).then(() => { S.ui.pdLoading = false; if (modalFn === productCard) npSafeRefresh(); });
  }
  const extras = full ? String(full.MoreImages || '').split(/[\s,]+/).filter((u) => /^https?:\/\//.test(u)).slice(0, 6) : [];
  const pics = [cur.ImageURL].filter(Boolean).concat(extras);
  if ((S.ui.pdImg || 0) >= pics.length) S.ui.pdImg = 0;
  const own = !!cur.ImageURL;
  const img = pics[S.ui.pdImg || 0] || cur.ImageURL || (items.find((x) => x.ImageURL) || {}).ImageURL || '';
  const onExtra = (S.ui.pdImg || 0) > 0 && !!pics[S.ui.pdImg];
  const cc = catColor(cur.Name);
  const st = q <= 0 ? 'out' : q <= num(cur.ReorderLevel) ? 'low' : 'ok';
  const pieces = hasPiece(cur) && q > 0 ? Math.floor(q / num(cur.PieceYards)) : 0;
  const sale = num(cur.RegularPrice) > num(cur.SellingPrice);
  const canIntake = can('STOCK_INTAKE') && !(store().Type === 'SHOP' && !bool(setting('ShopsBuyFromSuppliers')));
  const fact = (k, v, cls) => `<div class="pd-f ${cls || ''}"><span>${k}</span><b>${v}</b></div>`;
  return `<div class="modal-head"><h2>${esc(cur.Name)}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <div class="pd-photo" style="--c1:${cc[0]};--c2:${cc[1]}">
      ${img ? `<img src="${esc(imgBig(img))}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : `<b>${esc(initials(cur.Name))}</b>`}
      ${multi ? `<span class="pd-tag">${esc(optLabel(cur))}${img && !own ? ' · showing another colour\'s photo' : ''}</span>` : ''}
      ${canPhoto() ? (onExtra ? `<div class="pd-pbtns"><button class="btn sm" data-act="pd-img-del">${icon('trash', 'sm')} Remove this photo</button></div>`
        : `<div class="pd-pbtns"><button class="btn sm" data-act="pd-photo" data-src="gallery">${icon('image', 'sm')} ${own ? 'Change main photo' : 'Add photo'}</button>
        <button class="btn sm" data-act="pd-photo" data-src="camera" title="Take photo">${icon('camera', 'sm')}</button></div>`) : ''}
      ${S.ui.pdUploading ? '<div class="pd-busy">Uploading photo…</div>' : ''}
    </div>
    <input type="file" id="pd-gallery" accept="image/*" hidden><input type="file" id="pd-camera" accept="image/*" capture="environment" hidden><input type="file" id="pd-more" accept="image/*" multiple hidden>
    ${pics.length > 1 || (canPhoto() && full && own) ? `<div class="pd-thumbs">${pics.map((u, i) => `<button class="pd-th ${i === (S.ui.pdImg || 0) ? 'on' : ''}" data-act="pd-img" data-i="${i}"><img src="${esc(imgSmall(u))}" alt="" referrerpolicy="no-referrer">${i === 0 ? '<i>main</i>' : ''}</button>`).join('')}
      ${canPhoto() && full && own && extras.length < 6 ? `<button class="pd-th add" data-act="pd-more" title="Add another photo">${icon('plus', 'sm')}<i>${extras.length}/6 more</i></button>` : ''}</div>` : ''}
    ${multi ? `<div class="pd-strip">${items.map((x) => { const qx = stock[x.ProductID] || 0; return `<button class="pd-opt ${x.ProductID === cur.ProductID ? 'on' : ''} ${qx <= 0 ? 'out' : ''}" data-act="pd-sel" data-id="${esc(x.ProductID)}">
        <span class="pd-ot">${x.ImageURL ? `<img src="${esc(imgSmall(x.ImageURL))}" alt="" referrerpolicy="no-referrer">` : colourSwatch(x.Colour) || '<i></i>'}</span>
        <b>${esc(optLabel(x))}</b><small>${qx <= 0 ? 'none' : fmtQty(qx) + ' ' + esc(x.Unit || '')}</small></button>`; }).join('')}</div>
      <div class="muted small" style="margin:-.2rem 0 .6rem">${optCount(items)} · ${fmtQty(total)} ${esc(cur.Unit || '')} altogether. Tap one to see it.</div>` : ''}
    <div class="pd-facts">
      ${fact('In stock' + (multi ? ' — ' + esc(optLabel(cur)) : ''), q <= 0 ? 'None' : fmtQty(q) + ' ' + esc(cur.Unit || '') + (pieces ? ` <small>≈ ${pieces} full piece${pieces === 1 ? '' : 's'}</small>` : ''), st)}
      ${fact('Price', (sale ? `<s class="muted">${fmtCur(cur.RegularPrice, cur.PriceCurrency)}</s> ` : '') + fmtCur(cur.SellingPrice, cur.PriceCurrency) + (cur.Unit ? ` <small>/ ${esc(cur.Unit)}</small>` : ''))}
      ${hasPiece(cur) ? fact('Full piece', fmtQty(cur.PieceYards) + ' ' + esc(cur.Unit || 'yd') + ' = ' + fmtCur(cur.PiecePrice, cur.PriceCurrency)) : ''}
      ${can('VIEW_COST_PROFIT') ? fact('Cost price', full ? (num(full.CostPrice) > 0 ? fmtCur(full.CostPrice, full.PriceCurrency) : '<span class="warn-t">not set</span>') : '…') : ''}
      ${can('VIEW_COST_PROFIT') && full && q > 0 ? fact('Stock worth', `${num(full.CostPrice) > 0 ? fmtCur(q * num(full.CostPrice), full.PriceCurrency) + ' <small>cost</small> · ' : ''}${fmtCur(q * num(cur.SellingPrice), cur.PriceCurrency)} <small>selling</small>`) : ''}
      ${fact('Warn when down to', fmtQty(cur.ReorderLevel || 0) + ' ' + esc(cur.Unit || ''))}
      ${fact('Category', esc(cur.Category || ''))}
      ${cur.SKU || cur.Barcode ? fact('Code', esc([cur.SKU, cur.Barcode].filter(Boolean).join(' · '))) : ''}
    </div>
    ${full && full.Description ? `<p class="pd-desc">${esc(full.Description)}</p>` : ''}
    ${full && feature('OnlineShop') && canPhoto() ? `<label class="check pd-online"><input type="checkbox" data-act="pd-online" ${bool(full.ShowOnline) ? 'checked' : ''}> Show in the online shop${multi ? ' (all ' + optCount(items).replace(/^\d+ /, '') + ')' : ''}</label>` : ''}
    <div class="pd-acts">
      ${canIntake ? `<button class="btn" data-act="pd-intake">${icon('box', 'sm')} Add stock</button>` : ''}
      ${can('STOCK_ADJUST') ? `<button class="btn" data-act="pd-adjust">${icon('minus', 'sm')} Adjust</button>` : ''}
      ${can('STOCK_ADJUST') ? `<button class="btn" data-act="pd-count">${icon('check', 'sm')} Count</button>` : ''}
      ${canHistory() ? `<button class="btn" data-act="pd-history">${icon('history', 'sm')} History</button>` : ''}
      ${can('PRODUCT_MANAGE') ? `<button class="btn" data-act="pd-edit" ${full ? '' : 'disabled'}>${icon('edit', 'sm')} Edit details</button>` : ''}
      <button class="btn primary" data-act="close">Done</button>
    </div>`;
}
function npSafeRefresh() { try { refreshModal(); } catch (e) { /* ignore */ } }
function pdPhotoChosen(file) {
  const pid = S.ui.pdSel; const p = productById(pid); if (!p || !file) return;
  if (!navigator.onLine) { toast('Uploading a photo needs internet', 'bad'); return; }
  S.ui.pdUploading = true; npSafeRefresh();
  resizeImage(file, 800)
    .then((dataUrl) => adminCall('uploadImage', { productId: pid, dataUrl, name: pname(p) }))
    .then((r) => {
      p.ImageURL = r.url; persist.snap();
      if (S.admin) { const a = (S.admin.products || []).find((x) => x.ProductID === pid); if (a) a.ImageURL = r.url; }
      S.shopAdmin = null; toast('Photo saved for ' + pname(p), 'ok');
    })
    .catch((e) => toast(e.message, 'bad'))
    .then(() => { S.ui.pdUploading = false; if (modalFn === productCard) npSafeRefresh(); renderBg(); });
}
async function pdMoreChosen(files) {
  const pid = S.ui.pdSel; const full = S.admin && (S.admin.products || []).find((x) => x.ProductID === pid);
  if (!full) return;
  if (!navigator.onLine) { toast('Uploading photos needs internet', 'bad'); return; }
  let list = String(full.MoreImages || '').split(/[\s,]+/).filter((u) => /^https?:\/\//.test(u));
  const room = 6 - list.length;
  const pick = Array.from(files).slice(0, room);
  if (files.length > room) toast('Only ' + room + ' more photo' + (room === 1 ? '' : 's') + ' fit (6 extra at most)', 'bad');
  S.ui.pdUploading = true; npSafeRefresh();
  try {
    for (const file of pick) {
      const dataUrl = await resizeImage(file, 800);
      const r = await adminCall('uploadImage', { productId: '', dataUrl, name: pname(full) + ' extra' });
      list.push(r.url);
    }
    await adminCall('upsertProduct', { productId: pid, moreImages: list.join('\n') });
    full.MoreImages = list.join('\n'); S.ui.pdImg = list.length; S.shopAdmin = null;
    toast(pick.length === 1 ? 'Photo added' : pick.length + ' photos added', 'ok');
  } catch (e) { toast(e.message, 'bad'); }
  S.ui.pdUploading = false; if (modalFn === productCard) npSafeRefresh();
}
const PD_ACTS = {
  'pd-img': (el) => { S.ui.pdImg = +el.dataset.i; refreshModal(); },
  'pd-more': () => { const f = $('#pd-more'); if (f) { f.value = ''; f.click(); } },
  'pd-img-del': async () => {
    const pid = S.ui.pdSel; const full = S.admin && (S.admin.products || []).find((x) => x.ProductID === pid);
    if (!full || !confirm('Remove this photo?')) return;
    const list = String(full.MoreImages || '').split(/[\s,]+/).filter((u) => /^https?:\/\//.test(u));
    list.splice((S.ui.pdImg || 1) - 1, 1);
    try { await adminCall('upsertProduct', { productId: pid, moreImages: list.join('\n') }); full.MoreImages = list.join('\n'); S.ui.pdImg = 0; S.shopAdmin = null; toast('Photo removed', 'ok'); }
    catch (e) { toast(e.message, 'bad'); }
    npSafeRefresh();
  },
  'pd-open': (el) => { S.ui.pdId = el.dataset.id; S.ui.pdSel = ''; S.ui.pdImg = 0; showModal(productCard, true); },
  'pd-sel': (el) => { S.ui.pdSel = el.dataset.id; S.ui.pdImg = 0; refreshModal(); },
  'pd-photo': (el) => { const f = $(el.dataset.src === 'camera' ? '#pd-camera' : '#pd-gallery'); if (f) { f.value = ''; f.click(); } },
  'pd-intake': () => { const pid = S.ui.pdSel; closeModal(); lines = [{ productId: pid, qty: '', unitCost: '' }]; showModal(intakeModal, true); },
  'pd-count': () => { const p = productById(S.ui.pdSel); closeModal(); S.ui.cntQ = p ? p.Name : ''; S.ui.cntCat = ''; S.view = 'count'; render(); },
  'pd-edit': () => { const pid = S.ui.pdSel; const p = (S.admin.products || []).find((x) => x.ProductID === pid); if (p) showModal(() => productForm(p), true); },
  'pd-online': async (el) => {
    const on = el.checked; const items = pdItems(); el.disabled = true;
    try {
      for (const x of items) await adminCall('upsertProduct', { productId: x.ProductID, showOnline: on });
      (S.admin.products || []).forEach((a) => { if (items.some((x) => x.ProductID === a.ProductID)) a.ShowOnline = on; });
      S.shopAdmin = null; toast(on ? 'Now in the online shop' : 'Hidden from the online shop', 'ok');
    } catch (e) { toast(e.message, 'bad'); el.checked = !on; }
    el.disabled = false;
  }
};

/* ---------- Count the shelf: type what you count, save once ---------- */
function countDraft() {
  if (!S.countDraft) { try { S.countDraft = JSON.parse(localStorage.getItem(lsKey('sm-count')) || '{}'); } catch (e) { S.countDraft = {}; } }
  return S.countDraft;
}
function saveCountDraft() { try { localStorage.setItem(lsKey('sm-count'), JSON.stringify(S.countDraft || {})); } catch (e) { /* ignore */ } }
function countRows() {
  const q = (S.ui.cntQ || '').toLowerCase(); const cat = S.ui.cntCat || '';
  return (S.snap.products || []).filter((p) => p.Sells !== false && (!cat || p.Category === cat) &&
    (!q || (p.Name + ' ' + optLabel(p) + ' ' + p.SKU).toLowerCase().indexOf(q) >= 0))
    .sort((a, b) => (a.Category + pname(a)).localeCompare(b.Category + pname(b)));
}
function countSummary() {
  const d = countDraft(); const stock = stockMap();
  const ids = Object.keys(d).filter((k) => d[k] !== '' && d[k] !== undefined && productById(k));
  const diffs = ids.map((k) => ({ p: productById(k), was: stock[k] || 0, now: num(d[k]) })).filter((x) => Math.abs(x.now - x.was) > 1e-9);
  return { counted: ids.length, diffs };
}
function viewCount() {
  if (!can('STOCK_ADJUST')) return '<div class="card empty">You do not have permission to count stock.</div>';
  const d = countDraft(); const stock = stockMap();
  const rows = countRows();
  const cats = Array.from(new Set((S.snap.products || []).map((p) => p.Category))).sort();
  const sm = countSummary();
  const total = (S.snap.products || []).filter((p) => p.Sells !== false).length;
  return `<div class="page-head"><div><button class="btn ghost sm" data-act="go" data-view="stock"><span style="display:inline-flex;transform:rotate(180deg)">${icon('arrow', 'sm')}</span> Back to stock</button><h2 style="margin-top:.3rem">Count the shelf</h2>
      <div class="sub">Type what you actually count. Leave blank what you did not count. Nothing changes until you save.</div></div></div>
    <div class="row" style="gap:.5rem;flex-wrap:wrap;margin-bottom:.6rem"><div class="searchbox grow" style="max-width:360px">${icon('search')}<input id="cnt-q" type="text" placeholder="Find product or colour" value="${esc(S.ui.cntQ || '')}" data-input="cnt-q"></div>
      <select data-input="cnt-cat" style="max-width:200px"><option value="">All categories</option>${cats.map((c) => `<option ${c === (S.ui.cntCat || '') ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
    <div class="card cnt-list">${rows.map((p) => {
      const was = stock[p.ProductID] || 0; const v = d[p.ProductID];
      const has = v !== undefined && v !== '';
      const diff = has ? r2(num(v) - was) : null;
      return `<div class="cnt-row ${has ? (diff ? 'chg' : 'same') : ''}" id="cr-${esc(p.ProductID)}">
        ${colourSwatch(p.Colour) || ''}<span class="grow"><b>${esc(pname(p))}</b><div class="muted small">${esc(p.Category)} · system says <b>${fmtQty(was)} ${esc(p.Unit || '')}</b></div></span>
        <span class="cnt-diff">${has ? (diff ? (diff > 0 ? '+' : '') + fmtQty(diff) : '✓') : ''}</span>
        <input id="cnt-${esc(p.ProductID)}" class="cnt-in" type="number" inputmode="decimal" min="0" step="any" placeholder="${fmtQty(was)}" value="${has ? esc(v) : ''}" data-input="cnt" data-id="${esc(p.ProductID)}">
      </div>`; }).join('') || '<div class="empty">Nothing here</div>'}</div>
    <div class="cnt-bar"><span id="cnt-sum"><b>${sm.counted}</b> of ${total} counted · <b>${sm.diffs.length}</b> different</span>
      <span class="row" style="gap:.4rem">${sm.counted ? '<button class="btn ghost sm" data-act="cnt-clear">Start again</button>' : ''}
      <button class="btn primary" data-act="cnt-review" ${sm.counted ? '' : 'disabled'} id="cnt-save">${icon('check', 'sm')} Save count</button></span></div>`;
}
function countReviewModal() {
  const sm = countSummary();
  return `<div class="modal-head"><h2>Save the count?</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p>${sm.counted} item${sm.counted === 1 ? '' : 's'} counted. ${sm.diffs.length ? `<b>${sm.diffs.length}</b> ${sm.diffs.length === 1 ? 'is' : 'are'} different from the system and will be corrected:` : 'Everything matches the system — nothing to correct.'}</p>
    ${sm.diffs.length ? `<div class="cnt-review">${sm.diffs.map((x) => `<div class="list-item"><span class="grow">${esc(pname(x.p))}</span><span class="muted">${fmtQty(x.was)} → <b>${fmtQty(x.now)}</b></span>
      <b class="${x.now > x.was ? 'pos' : 'neg'}" style="min-width:3.5rem;text-align:right">${x.now > x.was ? '+' : ''}${fmtQty(r2(x.now - x.was))}</b></div>`).join('')}</div>` : ''}
    <div class="row" style="gap:.5rem;margin-top:1rem"><button class="btn ghost" data-act="close">Keep counting</button>
      <button class="btn primary grow" data-act="cnt-save">${sm.diffs.length ? 'Save and correct stock' : 'Finish'}</button></div>`;
}
const COUNT_ACTS = {
  'stock-f': (el) => { S.ui.stockF = el.dataset.f; render(); },
  'stock-open': (el) => { S.ui.stockOpen = S.ui.stockOpen === el.dataset.id ? '' : el.dataset.id; render(); },
  'sv-reload': (el, ev) => { if (ev) ev.preventDefault(); S.stockValue = null; loadStockValue(); },
  'cnt-review': () => showModal(countReviewModal),
  'cnt-clear': () => { if (!confirm('Clear all the numbers you typed?')) return; S.countDraft = {}; saveCountDraft(); render(); },
  'cnt-save': () => {
    const sm = countSummary();
    if (sm.diffs.length) {
      enqueue('stockAdjust', { reason: 'Shelf count', items: sm.diffs.map((x) => ({ productId: x.p.ProductID, countedQty: x.now, qty: r2(x.now - x.was), note: 'counted ' + x.now + ', system ' + x.was })) });
    }
    toast(sm.diffs.length ? 'Count saved — ' + sm.diffs.length + ' corrected' : 'Count finished — everything matched', 'ok');
    S.countDraft = {}; saveCountDraft(); S.stockValue = null;
    closeModal(); S.view = 'stock'; render();
  }
};
function countInput(el) {
  const d = countDraft(); d[el.dataset.id] = el.value; saveCountDraft();
  const was = stockMap()[el.dataset.id] || 0; const row = document.getElementById('cr-' + el.dataset.id);
  const has = el.value !== ''; const diff = has ? r2(num(el.value) - was) : null;
  if (row) { row.className = 'cnt-row ' + (has ? (diff ? 'chg' : 'same') : ''); row.querySelector('.cnt-diff').textContent = has ? (diff ? (diff > 0 ? '+' : '') + fmtQty(diff) : '✓') : ''; }
  const sm = countSummary(); const total = (S.snap.products || []).filter((p) => p.Sells !== false).length;
  const sum = document.getElementById('cnt-sum'); if (sum) sum.innerHTML = `<b>${sm.counted}</b> of ${total} counted · <b>${sm.diffs.length}</b> different`;
  const b = document.getElementById('cnt-save'); if (b) b.disabled = !sm.counted;
}

function productOptions(sel) {
  return (S.snap.products || []).slice().sort((a, b) => pname(a).localeCompare(pname(b))).map((p) => `<option value="${esc(p.ProductID)}" ${p.ProductID === sel ? 'selected' : ''}>${esc(pname(p))}</option>`).join('');
}

let lines = []; // shared editable item lines for intake / adjust / transfer forms
function linesEditor(kind) {
  const withCost = kind === 'intake';
  return `<div id="lines">${lines.map((l, i) => `<div class="row" style="margin-bottom:.4rem">
      <select class="grow" data-input="line" data-i="${i}" data-f="productId" style="min-width:160px">${productOptions(l.productId)}</select>
      <input type="number" step="any" placeholder="${kind === 'adjust' ? '± qty' : 'Qty'}" value="${esc(l.qty)}" data-input="line" data-i="${i}" data-f="qty" style="width:90px">
      ${withCost ? `<input type="number" step="any" placeholder="Unit cost" value="${esc(l.unitCost)}" data-input="line" data-i="${i}" data-f="unitCost" style="width:110px">` : ''}
      <button class="btn ghost icon sm" type="button" data-act="line-del" data-i="${i}">${icon('trash', 'sm')}</button></div>`).join('')}</div>
    <button class="btn sm" type="button" data-act="line-add" data-kind="${kind}">${icon('plus', 'sm')} Add item</button>`;
}

/* intakeModal(): see v2.2 below */

/* adjustModal(): see v2.1.1 below */

/* =====================================================================
 * Transfers
 * ===================================================================== */
function transferTargets(direction) {
  const me = store();
  const whOn = bool(setting('WarehouseEnabled'));
  const s2s = bool(setting('ShopToShopTransfers'));
  return (S.snap.stores || []).filter((s) => s.Status === 'ACTIVE' && s.StoreID !== me.StoreID)
    .filter((s) => whOn || (s.Type !== 'WAREHOUSE' && me.Type !== 'WAREHOUSE'))
    .filter((s) => s2s || !(s.Type === 'SHOP' && me.Type === 'SHOP'));
}

const ST_BADGE = { REQUESTED: 'warn', APPROVED: 'dark', DISPATCHED: 'warn', RECEIVED: 'ok', CANCELLED: 'bad' };
function viewTransfers() {
  const me = store().StoreID;
  const list = transfers();
  const approval = bool(setting('TransferApproval'));
  const targets = transferTargets();
  return `<div class="page-head"><h2>Transfers</h2><div class="row">
      ${can('TRANSFER_REQUEST') && me !== 'HQ' && targets.length ? '<button class="btn primary" data-act="transfer-new" data-mode="REQUEST">Request stock</button>' : ''}
      ${can('TRANSFER_DISPATCH') && me !== 'HQ' && targets.length ? '<button class="btn" data-act="transfer-new" data-mode="SEND">Send stock</button>' : ''}</div></div>
    ${list.length ? list.map((t) => {
      const acts = [];
      if (t.Status === 'REQUESTED' && can('TRANSFER_APPROVE')) acts.push(['APPROVE', 'Approve', 'primary']);
      if (t.FromStoreID === me && can('TRANSFER_DISPATCH') && (t.Status === 'APPROVED' || (t.Status === 'REQUESTED' && !approval))) acts.push(['DISPATCH', 'Dispatch', 'primary']);
      if (t.ToStoreID === me && can('TRANSFER_RECEIVE') && t.Status === 'DISPATCHED') acts.push(['RECEIVE', 'Confirm received', 'accent']);
      if ((t.Status === 'REQUESTED' || t.Status === 'APPROVED') && canAny('TRANSFER_APPROVE', 'TRANSFER_REQUEST')) acts.push(['CANCEL', 'Cancel', 'danger']);
      return `<div class="card" style="margin-bottom:.6rem">
        <div class="row between"><div><b>${esc(storeName(t.FromStoreID))} → ${esc(storeName(t.ToStoreID))}</b>
          <div class="muted small">${fmtDate(t.CreatedAt)}${t.Note ? ' · ' + esc(t.Note) : ''}</div></div>
          <span class="badge ${ST_BADGE[t.Status] || ''}">${t.Status}${t._pending ? ' · not synced' : ''}</span></div>
        <table style="margin-top:.4rem"><thead><tr><th>Item</th><th class="right">Asked</th><th class="right">Sent</th><th class="right">Received</th></tr></thead><tbody>
          ${t.items.map((i) => `<tr><td>${esc((productById(i.ProductID) || {}).Name || i.ProductID)}</td><td class="right num">${fmtQty(i.QtyRequested)}</td>
            <td class="right num">${i.QtySent === '' || i.QtySent === undefined ? '—' : fmtQty(i.QtySent)}</td>
            <td class="right num">${i.QtyReceived === '' || i.QtyReceived === undefined ? '—' : fmtQty(i.QtyReceived)}</td></tr>`).join('')}</tbody></table>
        ${acts.length ? `<div class="row" style="margin-top:.6rem">${acts.map((a) => `<button class="btn sm ${a[2]}" data-act="transfer-act" data-id="${esc(t.TransferID)}" data-a="${a[0]}">${a[1]}</button>`).join('')}</div>` : ''}
      </div>`;
    }).join('') : '<div class="card empty">No transfers yet.</div>'}`;
}

function transferModal(mode) {
  const targets = transferTargets();
  return `<div class="modal-head"><h2>${mode === 'REQUEST' ? 'Request stock' : 'Send stock'}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="transfer" data-mode="${mode}">
      <div class="field"><label>${mode === 'REQUEST' ? 'Request from' : 'Send to'}</label>
        <select name="other">${targets.map((s) => `<option value="${esc(s.StoreID)}">${esc(s.Code + ' ' + s.Name)}${s.Type === 'WAREHOUSE' ? ' (warehouse)' : ''}</option>`).join('')}</select></div>
      <label>Items</label>${linesEditor('transfer')}
      <div class="field" style="margin-top:.6rem"><label>Note</label><input name="note" type="text"></div>
      <button class="btn primary block" type="submit">${mode === 'REQUEST' ? 'Send request' : 'Send stock now'}</button></form>`;
}

function transferQtyModal(t, action) {
  return `<div class="modal-head"><h2>${action === 'DISPATCH' ? 'Dispatch' : 'Confirm received'}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="transfer-qty" data-id="${esc(t.TransferID)}" data-a="${action}">
      <p class="muted small">${action === 'DISPATCH' ? 'Quantity actually sent' : 'Quantity actually received — any difference is reported to the owner'}.</p>
      ${t.items.map((i) => `<div class="row" style="margin-bottom:.4rem"><span class="grow">${esc((productById(i.ProductID) || {}).Name || i.ProductID)}</span>
        <input type="number" step="any" name="q-${esc(i.ProductID)}" value="${esc(action === 'DISPATCH' ? i.QtyRequested : i.QtySent)}" style="width:110px"></div>`).join('')}
      <button class="btn primary block" type="submit">${action === 'DISPATCH' ? 'Dispatch' : 'Confirm'}</button></form>`;
}

/* =====================================================================
 * Money (expenses & income)
 * ===================================================================== */
/* =====================================================================
 * Money: income & expenditure dashboard, full list, edit and delete
 * ===================================================================== */
const M_PERIODS = [['today', 'Today'], ['7d', '7 days'], ['month', 'This month'], ['lastmonth', 'Last month']];
function moneyRange(k) {
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  if (k === '7d') return [new Date(d0.getTime() - 6 * 864e5), new Date(d0.getTime() + 864e5)];
  if (k === 'month') return [new Date(d0.getFullYear(), d0.getMonth(), 1), new Date(d0.getTime() + 864e5)];
  if (k === 'lastmonth') return [new Date(d0.getFullYear(), d0.getMonth() - 1, 1), new Date(d0.getFullYear(), d0.getMonth(), 1)];
  return [d0, new Date(d0.getTime() + 864e5)];
}
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const moneyCats = (type) => (S.snap.categories || []).filter((c) => c.Type === (type === 'expense' ? 'EXPENSE' : 'INCOME'));
function catNotInProfit(type, name) {
  const all = (S.money && S.money.categories) || [];
  const hit = all.find((c) => c.type === (type === 'expense' ? 'EXPENSE' : 'INCOME') && c.name === name)
    || moneyCats(type).find((c) => c.Name === name);
  return !!(hit && (hit.notInProfit === true || hit.NotInProfit === true || String(hit.NotInProfit).toUpperCase() === 'TRUE'));
}
/** An entry from this phone that the server hasn't got yet. */
const unsyncedMoney = (id) => S.queue.find((q) => q.rec.id === id && (q.status === 'pending' || q.status === 'failed'));
function localMoneyEntry(r) {
  const rt = num(r.rate) || rate();
  const usd = r.currency === 'USD' ? num(r.amount) : num(r.amount) / rt;
  return { type: r.type, id: r.id, timestamp: r.timestamp, storeId: store().StoreID, category: r.category, description: r.description || '',
    party: (r.type === 'expense' ? r.paidTo : r.receivedFrom) || '', currency: r.currency, amount: num(r.amount), rate: rt,
    amountUSD: r2(usd), amountLRD: r2(usd * rt), userId: r.userId, status: r.status === 'DELETED' ? 'DELETED' : r.original ? 'EDITED' : 'ACTIVE',
    deleteReason: r.deleteReason || '', notInProfit: catNotInProfit(r.type, r.category), local: true, unsynced: !!unsyncedMoney(r.id) };
}
function canEditLocal(r) { return can('MONEY_EDIT') || (r.userId === S.session.user.UserID && sameDay(r.timestamp, new Date())); }

/** Entries + totals for the chosen period: from the server when online, from this phone otherwise. */
function moneyData() {
  const [from, to] = moneyRange(S.ui.mPeriod || 'today');
  const inRange = (t) => { const d = new Date(t); return d >= from && d < to; };
  const server = S.money && S.money.period === (S.ui.mPeriod || 'today') ? S.money : null;
  let entries = server ? server.entries.slice() : [];
  const have = new Set(entries.map((e) => e.id));
  S.journal.filter((r) => (r.type === 'expense' || r.type === 'income') && inRange(r.timestamp))
    .forEach((r) => { if (!have.has(r.id)) entries.push(Object.assign(localMoneyEntry(r), { canEdit: canEditLocal(r) })); });
  entries.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  const live = entries.filter((e) => e.status !== 'DELETED' && e.status !== 'VOID' && e.status !== 'VOIDED');
  const sum = { inUSD: 0, inLRD: 0, outUSD: 0, outLRD: 0, npInUSD: 0, npOutUSD: 0 };
  const cats = {}; const days = {};
  for (let d = new Date(from); d < to && d <= new Date(); d = new Date(d.getTime() + 864e5)) days[d.toDateString()] = { d: new Date(d), inUSD: 0, outUSD: 0 };
  live.forEach((e) => {
    const isIn = e.type === 'income';
    sum[isIn ? 'inUSD' : 'outUSD'] += e.amountUSD; sum[isIn ? 'inLRD' : 'outLRD'] += e.amountLRD;
    if (e.notInProfit) sum[isIn ? 'npInUSD' : 'npOutUSD'] += e.amountUSD;
    const k = e.type + '|' + e.category;
    const c = cats[k] || (cats[k] = { type: e.type, name: e.category, usd: 0, lrd: 0, count: 0, notInProfit: e.notInProfit });
    c.usd += e.amountUSD; c.lrd += e.amountLRD; c.count++;
    const day = days[new Date(e.timestamp).toDateString()]; if (day) day[isIn ? 'inUSD' : 'outUSD'] += e.amountUSD;
  });
  return { entries, sum, cats: Object.values(cats).sort((a, b) => b.usd - a.usd), days: Object.values(days), online: !!server,
    deleted: entries.length - live.length };
}

async function loadMoney() {
  if (!S.session.token || !navigator.onLine) { S.ui.mLoading = false; render(); return; }
  const period = S.ui.mPeriod || 'today';
  const [from, to] = moneyRange(period);
  S.ui.mLoading = true; render();
  try {
    const r = await adminCall('moneyList', { from: from.toISOString(), to: to.toISOString(), storeId: store().StoreID === 'HQ' ? undefined : store().StoreID });
    S.money = Object.assign(r, { period });
  } catch (e) { if (e.code !== 'AUTH') toast(e.message, 'bad'); }
  S.ui.mLoading = false; render();
}

function viewMoney() {
  const period = S.ui.mPeriod || 'today';
  if (S.money === undefined && !S.ui.mLoading && S.session.token && navigator.onLine) setTimeout(loadMoney, 0);
  const d = moneyData();
  const s = d.sum;
  const bal = s.inUSD - s.outUSD;
  const sg = (n, f) => (n < -0.004 ? '−' + f(-n) : f(n));
  const card = (k, usd, lrd, cls) => `<div class="kpi ${cls}"><div class="k">${k}</div><div class="v">${sg(usd, fmtUSD)}</div><div class="s">${sg(lrd, fmtLRD)}</div></div>`;
  const maxCat = Math.max(1, ...d.cats.map((c) => c.usd));
  const maxDay = Math.max(1, ...d.days.map((x) => Math.max(x.inUSD, x.outUSD)));
  const q = (S.ui.mQ || '').toLowerCase();
  const fCat = S.ui.mCat || '';
  const fType = S.ui.mType || '';
  const list = d.entries.filter((e) => (S.ui.mShowDel || e.status !== 'DELETED') && (!fType || e.type === fType) && (!fCat || e.category === fCat) &&
    (!q || [e.category, e.description, e.party, String(e.amount)].join(' ').toLowerCase().indexOf(q) >= 0));
  const allCats = Array.from(new Set(d.entries.map((e) => e.category))).sort();
  const nipNote = s.npInUSD || s.npOutUSD ? `<div class="m-note">${icon('alert', 'sm')} Includes loans / owner money — in ${fmtUSD(s.npInUSD)}, out ${fmtUSD(s.npOutUSD)}. These count in the cash balance but <b>not in profit</b>. Profit view: <b>${fmtUSD((s.inUSD - s.npInUSD) - (s.outUSD - s.npOutUSD))}</b></div>` : '';
  return `<div class="page-head"><div><h2>Money</h2><div class="sub">Income and expenses for ${esc(store().Name)}</div></div>
      <div class="row" style="gap:.5rem">${can('EXPENSE_RECORD') ? `<button class="btn primary" data-act="money-new" data-t="expense">${icon('plus', 'sm')} Expense</button>` : ''}
      ${can('INCOME_RECORD') ? `<button class="btn" data-act="money-new" data-t="income">${icon('plus', 'sm')} Income</button>` : ''}</div></div>
    <div class="seg m-periods">${M_PERIODS.map((p) => `<button class="${period === p[0] ? 'on' : ''}" data-act="money-period" data-p="${p[0]}">${p[1]}</button>`).join('')}</div>
    <div class="m-src muted small">${S.ui.mLoading ? 'Loading all phones…' : d.online ? `${icon('check', 'sm')} All phones of this shop` : `${icon('alert', 'sm')} Offline — showing entries made on this phone only`}
      ${!S.ui.mLoading && S.session.token ? ` · <a href="#" data-act="money-reload">refresh</a>` : ''}</div>
    <div class="kpis m-kpis">${card('Income', s.inUSD, s.inLRD, 'in')}${card('Expenses', s.outUSD, s.outLRD, 'out')}${card('Balance', bal, s.inLRD - s.outLRD, bal >= 0 ? 'pos' : 'neg')}</div>
    ${nipNote}
    ${cashBookCard(period)}
    <div class="m-grid">
      <div class="card"><h3>By category</h3>${d.cats.length ? d.cats.map((c) => `<div class="m-bar ${c.type}">
          <div class="m-bar-top"><span>${esc(c.name)}${c.notInProfit ? ' <span class="badge">not in profit</span>' : ''} <span class="muted small">· ${c.count}</span></span><b class="num">${fmtUSD(c.usd)}</b></div>
          <div class="m-track"><i style="width:${Math.max(3, (c.usd / maxCat) * 100).toFixed(1)}%"></i></div></div>`).join('') : '<div class="empty">Nothing recorded in this period.</div>'}
        <div class="m-legend"><span class="in">Income</span><span class="out">Expense</span></div></div>
      <div class="card"><h3>Money in vs out</h3>${d.days.length > 1 ? `<div class="m-chart">${d.days.map((x) => `<div class="m-day" title="${x.d.toDateString()}: in ${fmtUSD(x.inUSD)}, out ${fmtUSD(x.outUSD)}">
          <div class="m-cols"><i class="in" style="height:${((x.inUSD / maxDay) * 100).toFixed(1)}%"></i><i class="out" style="height:${((x.outUSD / maxDay) * 100).toFixed(1)}%"></i></div>
          <span>${d.days.length > 10 ? (x.d.getDate() % 5 === 1 ? x.d.getDate() : '') : x.d.toLocaleDateString(undefined, { weekday: 'short' }).slice(0, 2)}</span></div>`).join('')}</div>`
          : `<div class="m-today"><div><span class="in">In</span><b>${fmtUSD(s.inUSD)}</b></div><div><span class="out">Out</span><b>${fmtUSD(s.outUSD)}</b></div></div>`}
        <div class="m-legend"><span class="in">Money in</span><span class="out">Money out</span></div></div>
    </div>
    <div class="card" style="margin-top:1rem"><div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.5rem"><h3 style="margin:0">All entries <span class="muted small">(${list.length})</span></h3>
        ${d.deleted ? `<label class="check small" style="margin:0"><input type="checkbox" data-act="money-showdel" ${S.ui.mShowDel ? 'checked' : ''}> Show deleted (${d.deleted})</label>` : ''}</div>
      <div class="m-filters">
        <div class="searchbox">${icon('search')}<input id="m-q" type="text" placeholder="Search description, paid to, amount" value="${esc(S.ui.mQ || '')}" data-input="m-q"></div>
        <select data-input="m-type"><option value="">Expenses + income</option><option value="expense" ${fType === 'expense' ? 'selected' : ''}>Expenses</option><option value="income" ${fType === 'income' ? 'selected' : ''}>Income</option></select>
        <select data-input="m-cat"><option value="">All categories</option>${allCats.map((c) => `<option ${c === fCat ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
      <div class="m-list">${moneyListHtml(list) || '<div class="empty">No entries match.</div>'}</div></div>`;
}

/* moneyForm(): see v2.2 below */
function moneyNewModal() {
  const t = S.ui.moneyTab;
  return `<div class="modal-head"><h2>${t === 'expense' ? 'New expense' : 'New income'}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="money" data-t="${t}">${moneyForm(t)}<button class="btn primary block" type="submit">Save ${t === 'expense' ? 'expense' : 'income'}</button></form>`;
}
function findMoneyEntry(id) { return moneyData().entries.find((e) => e.id === id); }
function moneyEditModal() {
  const e = findMoneyEntry(S.ui.mEdit);
  if (!e) return '<div class="empty">Entry not found</div>';
  return `<div class="modal-head"><h2>Edit ${e.type === 'expense' ? 'expense' : 'income'}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="money-edit">${moneyForm(e.type, e)}
      ${e.unsynced ? '<p class="muted small">Not synced yet — the change is made on this phone and sent with the entry.</p>' : ''}
      <button class="btn primary block" type="submit">Save changes</button></form>`;
}
const DEL_REASONS = ['Entered twice', 'Wrong amount — will enter again', 'Wrong category — will enter again', 'Entered by mistake', 'Other'];
function moneyDelModal() {
  const e = findMoneyEntry(S.ui.mEdit);
  if (!e) return '<div class="empty">Entry not found</div>';
  return `<div class="modal-head"><h2>Delete this entry?</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <div class="void-sum"><b>${esc(e.category)}</b> · ${fmtCur(e.amount, e.currency)} · ${fmtDate(e.timestamp)}${e.description ? '<div class="muted small">' + esc(e.description) + '</div>' : ''}</div>
    <p class="muted small" style="margin:.6rem 0">It is marked as deleted and left out of all totals. It is not erased: the owner can still see it with the reason.</p>
    <form data-form="money-del"><div class="field"><label>Reason</label><select name="why">${DEL_REASONS.map((x) => `<option>${x}</option>`).join('')}</select></div>
      <div class="field"><label>Note (optional)</label><input name="note" type="text"></div>
      <div class="row" style="gap:.5rem"><button class="btn ghost" type="button" data-act="close">Cancel</button><button class="btn danger grow" type="submit">${icon('trash', 'sm')} Delete entry</button></div></form>`;
}
function guardSyncing() { if (S.syncing) { toast('Syncing — try again in a moment', 'bad'); return true; } return false; }
const MONEY_ACTS = {
  'money-period': (el) => { S.ui.mPeriod = el.dataset.p; S.money = null; render(); loadMoney(); },
  'money-reload': (el, ev) => { if (ev) ev.preventDefault(); loadMoney(); },
  'money-new': (el) => { S.ui.moneyTab = el.dataset.t; showModal(moneyNewModal); },
  'money-showdel': () => { S.ui.mShowDel = !S.ui.mShowDel; render(); },
  'money-edit': (el) => { S.ui.mEdit = el.dataset.id; showModal(moneyEditModal); },
  'money-del': (el) => { S.ui.mEdit = el.dataset.id; showModal(moneyDelModal); }
};
const MONEY_FORMS = {
  'money-edit': async (f) => {
    const e = findMoneyEntry(S.ui.mEdit); if (!e) return;
    const amt = num(f.amount.value);
    if (!(amt > 0)) { toast('Enter an amount', 'bad'); return; }
    const t0 = new Date(e.timestamp);
    const nd = f.date.value ? new Date(f.date.value + 'T' + String(t0.getHours()).padStart(2, '0') + ':' + String(t0.getMinutes()).padStart(2, '0') + ':00') : t0;
    const ch = { category: f.category.value, description: f.description.value.trim(), party: f.party.value.trim(), currency: f.currency.value, amount: amt, timestamp: nd.toISOString() };
    if (f.pot) ch.pot = f.pot.value;
    if (e.unsynced) {
      if (guardSyncing()) return;
      const q = unsyncedMoney(e.id); const j = S.journal.find((x) => x.id === e.id);
      [q && q.rec, j].forEach((r) => {
        if (!r) return;
        if (!r.original) r.original = { Category: r.category, Description: r.description || '', Party: (r.type === 'expense' ? r.paidTo : r.receivedFrom) || '', Currency: r.currency, Amount: r.amount, Timestamp: r.timestamp };
        Object.assign(r, { category: ch.category, description: ch.description, currency: ch.currency, amount: ch.amount, timestamp: ch.timestamp, editedBy: S.session.user.UserID, editedAt: nowISO() });
        if (ch.pot) { if (ch.pot === 'cash') delete r.pot; else r.pot = ch.pot; }
        if (r.type === 'expense') r.paidTo = ch.party; else r.receivedFrom = ch.party;
        if (q) q.status = 'pending';
      });
      persist.queue(); persist.journal();
      closeModal(); toast('Changed', 'ok'); render(); scheduleSync(1500);
      return;
    }
    const btn = f.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Saving…';
    try {
      await adminCall('moneyEdit', Object.assign({ type: e.type, id: e.id }, ch));
      closeModal(); toast('Changed', 'ok'); await loadMoney();
    } catch (x) { toast(x.message, 'bad'); btn.disabled = false; btn.textContent = 'Save changes'; }
  },
  'money-del': async (f) => {
    const e = findMoneyEntry(S.ui.mEdit); if (!e) return;
    const reason = f.why.value + (f.note.value.trim() ? ' — ' + f.note.value.trim() : '');
    if (e.unsynced) {
      if (guardSyncing()) return;
      const q = unsyncedMoney(e.id); const j = S.journal.find((x) => x.id === e.id);
      [q && q.rec, j].forEach((r) => { if (r) Object.assign(r, { status: 'DELETED', deleteReason: reason, editedBy: S.session.user.UserID, editedAt: nowISO() }); });
      if (q) q.status = 'pending';
      persist.queue(); persist.journal();
      closeModal(); toast('Deleted', 'ok'); render(); scheduleSync(1500);
      return;
    }
    const btn = f.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Deleting…';
    try {
      await adminCall('moneyDelete', { type: e.type, id: e.id, reason });
      closeModal(); toast('Deleted', 'ok'); await loadMoney();
    } catch (x) { toast(x.message, 'bad'); btn.disabled = false; btn.textContent = 'Delete entry'; }
  }
};

/* =====================================================================
 * Customers
 * ===================================================================== */
/* viewCustomers(): see v2.2 below */

/* collectModal(): see v2.1.1 below */

/* =====================================================================
 * Shift (till open / close)
 * ===================================================================== */
function shiftExpected() {
  const sh = S.shift;
  const out = { usd: num(sh.openingUSD), lrd: num(sh.openingLRD), sales: 0, salesUSD: 0 };
  S.journal.filter((r) => r.timestamp >= sh.openedAt && r.userId === sh.userId).forEach((r) => {
    if (r.type === 'sale') {
      out.sales++;
      r.payments.forEach((p) => {
        if (p.method === 'USD_CASH') out.usd += num(p.amount);
        if (p.method === 'LRD_CASH') out.lrd += num(p.amount);
        out.salesUSD += toUSDAt(p.amount, p.currency, r.rate);
      });
      // change handed back
      const total = r.items.reduce((t, i) => t + toUSDAt(i.unitPrice * i.qty, i.priceCurrency, r.rate), 0) - num(r.discountUSD);
      const paid = r.payments.reduce((t, p) => t + toUSDAt(p.amount, p.currency, r.rate), 0);
      const ch = Math.max(0, paid - total);
      if (r.changeCurrency === 'USD') out.usd -= ch; else out.lrd -= Math.round(ch * num(r.rate));
    }
    if (r.type === 'customerPayment') { if (r.method === 'USD_CASH') out.usd += num(r.amount); if (r.method === 'LRD_CASH') out.lrd += num(r.amount); }
    if (r.type === 'expense') { if (r.currency === 'USD') out.usd -= num(r.amount); else out.lrd -= num(r.amount); }
  });
  return out;
}

function viewShift() {
  if (!S.shift) {
    return `<div class="page-head"><div><h2>Till shift</h2><div class="sub">Open with your cash float, close with a cash count</div></div></div><div class="card" style="max-width:520px"><p>Open a shift at the start of the day with the cash in the drawer. At closing you count the cash and the app compares it with what it should be.</p>
      <form data-form="shift-open"><div class="grid2"><div class="field"><label>Opening cash USD</label><input name="usd" type="number" step="any" value="0"></div>
      <div class="field"><label>Opening cash LRD</label><input name="lrd" type="number" step="any" value="0"></div></div>
      <button class="btn primary block" type="submit">Open shift</button></form></div>`;
  }
  const e = shiftExpected();
  return `<div class="page-head"><div><h2>Till shift</h2><div class="sub">Open with your cash float, close with a cash count</div></div></div><div class="card" style="max-width:620px">
    <p>Opened ${fmtDate(S.shift.openedAt)} by <b>${esc(userName(S.shift.userId))}</b> · ${e.sales} sale(s)</p>
    <div class="kpis"><div class="kpi"><div class="k">Expected USD in drawer</div><div class="v">${fmtUSD(e.usd)}</div></div>
      <div class="kpi"><div class="k">Expected LRD in drawer</div><div class="v">${fmtLRD(e.lrd)}</div></div></div>
    <p class="muted small">Expected = opening cash + cash sales + cash debt repayments − change given − expenses paid on this device.</p>
    ${S.shift.userId === S.session.user.UserID || can('SALE_VOID') ? `<form data-form="shift-close"><div class="grid2"><div class="field"><label>Counted USD</label><input name="usd" type="number" step="any" required></div>
      <div class="field"><label>Counted LRD</label><input name="lrd" type="number" step="any" required></div></div>
      <div class="field"><label>Note</label><input name="note" type="text"></div>
      <button class="btn accent block" type="submit">Close shift</button></form>` : '<p class="muted">Only the person who opened the shift or a manager can close it.</p>'}</div>`;
}

/* =====================================================================
 * Reports (online)
 * ===================================================================== */
let reportCache = null;
function periodRange(p) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  const tomorrow = new Date(d.getTime() + 86400000);
  if (p === 'today') return [d, tomorrow];
  if (p === 'yesterday') return [new Date(d.getTime() - 86400000), d];
  if (p === 'week') return [new Date(d.getTime() - 6 * 86400000), tomorrow];
  if (p === 'month') return [new Date(d.getFullYear(), d.getMonth(), 1), tomorrow];
  return [new Date(0), tomorrow];
}

/* viewReports(): see v2.2 below */

const PERIOD_LABEL = { today: 'today', yesterday: 'yesterday', week: 'in the last 7 days', month: 'this month', all: 'so far' };

function bigCard(label, usd, lrd, note, cls) {
  return `<div class="rcard ${cls || ''}"><div class="k">${label}</div>
    <div class="v">${fmtUSD(usd)}</div><div class="v2">${fmtLRD(lrd)}</div>${note ? `<div class="s">${note}</div>` : ''}</div>`;
}

function reportBody(r) {
  const t = r.totals;
  const hasProfit = t.netProfitUSD !== undefined;
  const when = PERIOD_LABEL[S.ui.reportPeriod] || '';
  const taken = r.taken || { usd: 0, lrd: 0 };
  const methods = Object.keys(r.byPayment).map((k) => Object.assign({ k }, r.byPayment[k])).sort((a, b) => b.amountUSD - a.amountUSD);
  const maxPay = Math.max(1, ...methods.map((m) => m.amountUSD));
  const daily = r.daily || [];
  const maxDay = Math.max(1, ...daily.map((d) => d.salesUSD));
  const stores = Object.keys(r.byStore);
  const mini = [];
  if (hasProfit) mini.push(['Cost of goods sold', fmtUSD(t.cogsUSD), fmtLRD(t.cogsLRD)], ['Gross profit', fmtUSD(t.grossProfitUSD), fmtLRD(t.grossProfitLRD)]);
  mini.push(['Other income', fmtUSD(t.incomeUSD), fmtLRD(t.incomeLRD)], ['Sold on credit', fmtUSD(t.creditSalesUSD), fmtLRD(t.creditSalesUSD * rate()) + ' today']);
  mini.push(['Customers owe you', fmtUSD(t.creditOutstandingUSD), fmtLRD(t.creditOutstandingUSD * rate()) + ' today']);
  if (hasProfit && t.stockValueUSD !== undefined) mini.push(['Stock value (cost)', fmtUSD(t.stockValueUSD), fmtLRD(t.stockValueUSD * rate()) + ' today']);
  mini.push(['Discounts given', fmtUSD(t.discountUSD), (r.discountsOverLimit || []).length ? (r.discountsOverLimit.length + ' above the limit — see below') : '']);

  return `
  <div class="rgrid">
    ${bigCard('Sales', t.salesUSD, t.salesLRD, `${t.salesCount} sale${t.salesCount === 1 ? '' : 's'} ${when}`, 'brand')}
    ${bigCard('Expenses', t.expensesUSD, t.expensesLRD, 'rent, fuel, salaries and other costs')}
    ${t.nonProfitOutUSD || t.nonProfitInUSD ? bigCard('Loans & owner money', num(t.nonProfitInUSD) - num(t.nonProfitOutUSD), num(t.nonProfitInLRD) - num(t.nonProfitOutLRD), 'in ' + fmtUSD(t.nonProfitInUSD) + ' · out ' + fmtUSD(t.nonProfitOutUSD) + ' — not in profit') : ''}
    ${hasProfit ? bigCard('Profit', t.netProfitUSD, t.netProfitLRD, 'sales − cost of goods − expenses + other income', t.netProfitUSD >= 0 ? 'good' : 'bad')
      : `<div class="rcard"><div class="k">Profit</div><div class="s" style="margin-top:.6rem">Only the owner and managers can see profit.</div></div>`}
    <div class="rcard"><div class="k">Money taken in</div>
      <div class="v">${fmtUSD(taken.usd)}</div><div class="v">${fmtLRD(taken.lrd)}</div>
      <div class="s">cash + mobile money, after change. Should match your drawer and phones.</div></div>
  </div>

  <div class="card" style="margin-top:1rem"><div class="ministats">${mini.map((m) => `<div><div class="k">${m[0]}</div><div class="v">${m[1]}</div><div class="s">${m[2]}</div></div>`).join('')}</div></div>

  <div class="rcols">
    <div class="card"><h3>Daily sales · last 14 days</h3>
      ${daily.length ? `<div class="bars">${daily.map((d) => {
        const dt = new Date(d.date + 'T12:00:00Z');
        const isToday = d.date === new Date().toISOString().slice(0, 10);
        return `<div class="bar ${isToday ? 'today' : ''}" title="${dt.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}: ${fmtUSD(d.salesUSD)} · ${fmtLRD(d.salesLRD)} · ${d.count} sales">
          <span class="amt">${d.salesUSD >= 1000 ? '$' + (d.salesUSD / 1000).toFixed(1) + 'k' : '$' + Math.round(d.salesUSD)}</span>
          <span class="col" style="height:${Math.max(2, Math.round(d.salesUSD / maxDay * 100))}%"></span>
          <span class="lbl">${dt.toLocaleDateString('en-GB', { day: 'numeric' })}<br>${dt.toLocaleDateString('en-GB', { weekday: 'narrow' })}</span></div>`;
      }).join('')}</div>` : '<div class="empty">No data</div>'}</div>

    <div class="card"><h3>How customers paid</h3>
      ${methods.length ? methods.map((m) => { const mm = payTypes().find((x) => x[0] === m.k);
        return `<div class="payrow"><div class="row between"><span class="row">${icon(mm ? mm[3] : 'cash', 'sm')} <b>${esc((r.paymentNames && r.paymentNames[m.k]) || (mm ? mm[1] : payLabel(m.k)))}</b> <span class="muted small">${m.count}×</span></span>
          <span class="num"><b>${fmtUSD(m.amountUSD)}</b></span></div>
          <div class="meter"><span style="width:${Math.round(m.amountUSD / maxPay * 100)}%"></span></div>
          <div class="muted small">${m.k === 'CREDIT' ? 'not paid yet — added to customer balances' : 'received: ' + [m.tenderedUSD ? fmtUSD(m.tenderedUSD) : '', m.tenderedLRD ? fmtLRD(m.tenderedLRD) : ''].filter(Boolean).join(' + ')}</div></div>`; }).join('')
        : `<div class="empty">No sales ${when}</div>`}</div>
  </div>

  ${stores.length > 1 ? `<div class="card" style="margin-top:1rem"><h3>Stores</h3><div class="table-wrap"><table><thead><tr><th>Store</th><th class="right">Sales</th><th class="right">Expenses</th>${hasProfit ? '<th class="right">Profit</th>' : ''}<th class="right">Sales</th></tr></thead><tbody>
    ${stores.map((k) => { const a = r.byStore[k]; const st = (S.snap.stores || []).find((x) => x.StoreID === k) || {};
      return `<tr><td><span class="store-dot" style="background:${esc(st.Color || themeColor())}"></span><b>${esc(storeName(k))}</b></td>
        <td class="right num"><b>${fmtUSD(a.salesUSD)}</b><div class="muted small">${fmtLRD(a.salesLRD)}</div></td>
        <td class="right num">${fmtUSD(a.expensesUSD)}<div class="muted small">${fmtLRD(a.expensesLRD)}</div></td>
        ${hasProfit ? `<td class="right num"><b style="color:${a.netProfitUSD < 0 ? 'var(--bad)' : 'var(--ok)'}">${fmtUSD(a.netProfitUSD)}</b><div class="muted small">${fmtLRD(a.netProfitLRD)}</div></td>` : ''}
        <td class="right num muted">${a.salesCount}</td></tr>`; }).join('')}</tbody></table></div></div>` : ''}

  <div class="rcols">
    <div class="card"><h3>Best sellers</h3>${r.topByRevenue.length ? r.topByRevenue.slice(0, 8).map((p, i) => `<div class="list-item">
      <span class="rank">${i + 1}</span><span class="grow"><b>${esc(p.name)}</b><div class="muted small">${fmtQty(p.qty)} sold${p.profitUSD !== undefined ? ' · profit ' + fmtUSD(p.profitUSD) : ''}</div></span>
      <b class="num">${fmtUSD(p.revenueUSD)}</b></div>`).join('') : `<div class="empty">No sales ${when}</div>`}</div>
    <div class="card"><h3>Needs attention</h3>
      ${r.lowStock.length ? r.lowStock.slice(0, 8).map((x) => `<div class="list-item"><span class="grow"><b>${esc(x.product)}</b><div class="muted small">${esc(x.store)} · reorder at ${fmtQty(x.reorderLevel)}</div></span>
        <span class="badge ${x.qty <= 0 ? 'bad' : 'warn'}">${fmtQty(x.qty)} left</span></div>`).join('') + (r.lowStock.length > 8 ? `<p class="muted small">+ ${r.lowStock.length - 8} more low items — see Stock</p>` : '')
        : `<div class="empty">${icon('check')}Everything is well stocked</div>`}
      ${Object.keys(r.expensesByCategory).length ? `<h3 style="margin-top:1rem">Where expenses went</h3>${Object.keys(r.expensesByCategory).sort((a, b) => r.expensesByCategory[b].usd - r.expensesByCategory[a].usd).map((k) =>
        `<div class="list-item"><span class="grow">${esc(k)}${r.expensesByCategory[k].notInProfit ? ' <span class="badge warn">not in profit</span>' : ''}</span><span class="num right"><b>${fmtUSD(r.expensesByCategory[k].usd)}</b><div class="muted small">${fmtLRD(r.expensesByCategory[k].lrd)}</div></span></div>`).join('')}` : ''}
    </div>
  </div>`;
}

/* loadReport(): see v2.2 below */

/* =====================================================================
 * Admin (online)
 * ===================================================================== */
function adminTabs() {
  const t = [];
  if (canAny('RATE_SET_GLOBAL', 'RATE_SET_STORE')) t.push(['rate', 'Exchange rate']);
  t.push(['stores', 'Stores']);
  if (can('USER_MANAGE') && feature('Staff')) t.push(['users', 'Users']);
  if (can('DEVICE_MANAGE')) t.push(['devices', 'Devices']);
  if (canAny('PRODUCT_MANAGE', 'PRICE_MANAGE')) t.push(['products', L('products')]);
  if (feature('OnlineShop') && canAny('SHOP_MANAGE', 'STORE_MANAGE') && (store().Type === 'SHOP' || store().StoreID === 'HQ')) t.push(['shop', 'Online shop']);
  if ((can('CATEGORY_MANAGE') && feature('Money')) || can('PRODUCT_MANAGE')) t.push(['categories', 'Categories']);
  if (canChangeFeatures()) t.push(['features', 'Features']);
  if (can('SETTINGS_MANAGE')) t.push(['settings', 'Owner settings']);
  return t;
}

/* ---------- Admin → Categories (expense & income) ---------- */
/* adminCategories(): see v2.1.1 below */
async function loadCats() {
  S.ui.catLoading = true;
  try { S.cats = (await adminCall('categoryList', {})).categories; } catch (e) { toast(e.message, 'bad'); }
  S.ui.catLoading = false; render();
}
/* saveCat(): see v2.1.1 below */
function catRenameModal() {
  return `<div class="modal-head"><h2>Rename category</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="cat-rename"><div class="field"><label>New name for “${esc(S.ui.catEdit)}”</label><input name="name" type="text" maxlength="40" required value="${esc(S.ui.catEdit)}"></div>
      <p class="muted small">All past entries in this category get the new name too.</p>
      <button class="btn primary block" type="submit">Rename</button></form>`;
}
const CAT_ACTS = {
  'cat-type': (el) => { S.ui.catType = el.dataset.t; render(); },
  'cat-rename': (el) => { S.ui.catEdit = el.dataset.n; showModal(catRenameModal); },
  'cat-hide': (el) => { const c = S.cats.find((x) => x.type === (S.ui.catType || 'EXPENSE') && x.name === el.dataset.n); if (c) saveCat({ oldName: c.name, name: c.name, active: !c.active }, c.active ? 'Hidden' : 'Shown again'); },
  'cat-nip': (el) => { const c = S.cats.find((x) => x.type === (S.ui.catType || 'EXPENSE') && x.name === el.dataset.n); if (c) saveCat({ oldName: c.name, name: c.name, notInProfit: !c.notInProfit }, c.notInProfit ? 'Now counted in profit' : 'Now left out of profit'); }
};
const CAT_FORMS = {
  'cat-add': async (f) => { if (await saveCat({ name: f.name.value, notInProfit: f.nip.checked }, 'Category added')) f.reset(); },
  'cat-rename': async (f) => { if (await saveCat({ oldName: S.ui.catEdit, name: f.name.value }, 'Renamed')) closeModal(); }
};

/** Offline: show a screen with the person's full permissions, but nothing can be changed. */
function readOnly(fn, lock) {
  if (!S.session.offline || !S.session.viewPerms) return fn();
  const keep = S.session.permissions;
  S.session.permissions = S.session.viewPerms;
  let html;
  try { html = fn(); } finally { S.session.permissions = keep; }
  if (!lock) return html;
  const when = S.adminAt ? 'Showing what this phone saved on ' + fmtDate(S.adminAt) + '.' : 'Nothing saved on this phone yet — open Admin once with internet.';
  return `<div class="ro-banner"><b>Offline — read only.</b> ${esc(when)} To make changes, connect and log in again.</div><div class="ro-view">${html}</div>`;
}

function viewAdmin() {
  const tabs = adminTabs();
  if (!S.ui.adminTab || !tabs.some((x) => x[0] === S.ui.adminTab)) S.ui.adminTab = tabs[0][0];
  const body = { rate: adminRate, stores: adminStores, users: adminUsers, devices: adminDevices, products: adminProducts, settings: adminSettings, shop: adminShop, features: adminFeatures, categories: adminCategories }[S.ui.adminTab];
  const needData = ['users', 'devices', 'products', 'settings'].indexOf(S.ui.adminTab) >= 0;
  return `<div class="page-head"><div><h2>Admin</h2><div class="sub">Manage stores, people, devices and settings</div></div></div><div class="tabs">${tabs.map((x) => `<button class="tab ${S.ui.adminTab === x[0] ? 'on' : ''}" data-act="admin-tab" data-t="${x[0]}">${x[1]}</button>`).join('')}</div>
    ${!S.session.token && !S.session.offline ? '<div class="card" style="background:#fbf0d9;margin-bottom:.8rem">Your online session ended. Admin changes need internet — log out and log in again while connected.</div>' : ''}
    ${needData && !S.admin ? `<div class="card empty">${S.ui.adminLoading ? 'Loading…' : `<button class="btn primary" data-act="admin-load">Load (needs internet)</button>`}</div>` : body()}`;
}

function adminRate() {
  const mode = setting('RateMode');
  const perStore = mode === 'PER_STORE';
  const st = store();
  return `<div class="card" style="max-width:560px">
    <p>Rate mode: <b>${perStore ? 'Each store sets its own rate' : 'One rate for all stores (set centrally)'}</b>${isOwner() ? ' — change in Owner settings' : ''}.</p>
    <p>Current rate here: <b>1 USD = ${rate()} LRD</b></p>
    ${perStore && st.StoreID !== 'HQ' && can('RATE_SET_STORE') ? `<form data-form="rate" data-scope="store"><div class="field"><label>New rate for ${esc(st.Name)} (LRD per 1 USD)</label><input name="rate" type="number" step="any" required></div>
      <button class="btn primary" type="submit">Set store rate</button></form>` : ''}
    ${can('RATE_SET_GLOBAL') ? `<form data-form="rate" data-scope="global" style="margin-top:1rem"><div class="field"><label>Business-wide rate (LRD per 1 USD)${perStore ? ' — used by stores without their own rate' : ''}</label>
      <input name="rate" type="number" step="any" required value="${esc(setting('GlobalRate'))}"></div><button class="btn primary" type="submit">Set business-wide rate</button></form>` : ''}
    ${!perStore && !can('RATE_SET_GLOBAL') ? '<p class="muted">The owner sets the rate for all stores.</p>' : ''}
    <p class="muted small">Sales already recorded keep the rate they were made at.</p></div>`;
}

/* adminStores(): see v2.1.1 below */

/* storeForm(): see v2.1.1 below */

function colorPicker(name, value) {
  const v = (value || '').toUpperCase();
  const cur = /^#[0-9A-F]{6}$/.test(v) ? v : '#0F766E';
  return `<div class="cpicker" data-picker="${name}">
    <div class="cp-preview" style="--pc:${cur}"><span class="cp-chip"></span><span class="cp-btn">Button</span><span class="cp-tag">Badge</span><b class="cp-hex">${esc(v || 'Business colour')}</b></div>
    ${SWATCH_GROUPS.map((g) => `<div class="cp-group"><div class="cp-l">${esc(g[0])}</div><div class="swatches">${g[1].map((c) => `<button type="button" class="swatch ${v === c ? 'on' : ''}" style="background:${c}" data-act="pick-color" data-c="${c}" title="${c}" aria-label="${c}"></button>`).join('')}</div></div>`).join('')}
    <div class="cp-group"><div class="cp-l">Your exact colour</div>
      <div class="row" style="flex-wrap:nowrap"><input type="color" value="${esc(cur.toLowerCase())}" data-input="color-custom" title="Pick any colour">
        <input type="text" class="cp-hexin" value="${esc(v)}" placeholder="#D1217E" maxlength="7" data-input="color-hex" autocomplete="off" spellcheck="false">
        <span class="muted small">Type the code from your logo, e.g. <b>#D1217E</b></span></div></div>
    <input type="hidden" name="${name}" value="${esc(v)}"></div>`;
}
function setPickerColor(box, c) {
  c = String(c || '').toUpperCase();
  if (!/^#[0-9A-F]{6}$/.test(c)) return;
  box.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x.dataset.c === c));
  box.querySelector('input[type=hidden]').value = c;
  box.querySelector('input[type=color]').value = c.toLowerCase();
  const hx = box.querySelector('.cp-hexin'); if (hx && document.activeElement !== hx) hx.value = c;
  const pv = box.querySelector('.cp-preview'); if (pv) { pv.style.setProperty('--pc', c); pv.querySelector('.cp-hex').textContent = c; }
}

function storeColorModal(st) {
  return `<div class="modal-head"><h2>Colour for ${esc(st.Name)}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p class="muted">Devices in this store use this colour for buttons, the header and the login screen. It helps staff see at a glance which store a device belongs to.</p>
    <form data-form="store-color" data-id="${esc(st.StoreID)}">${colorPicker('color', st.Color || '')}
      <div class="row" style="margin-top:1.2rem"><button class="btn primary grow" type="submit">Save colour</button>
      <button class="btn" type="button" data-act="clear-store-color" data-id="${esc(st.StoreID)}">Use business colour</button></div></form>`;
}

function adminUsers() {
  const users = S.admin.users || [];
  const roles = {}; (S.admin.roles || []).forEach((r) => { roles[r.RoleID] = r.RoleName; });
  return `<div class="row between" style="margin-bottom:.6rem"><span class="muted">${users.length} user(s)</span><button class="btn primary" data-act="user-edit" data-id="">${icon('plus', 'sm')} New user</button></div>
    <div class="card table-wrap"><table><thead><tr><th>Name</th><th>Role</th><th>Stores</th><th>Status</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr><td><b>${esc(u.FullName)}</b><div class="muted small">@${esc(u.Username)}${u.ExtraPermissions ? ' · +' + esc(u.ExtraPermissions) : ''}</div></td><td>${esc(roles[u.RoleID] || u.RoleID)}</td>
      <td class="small">${String(u.StoreIDs) === 'ALL' ? 'All stores' : String(u.StoreIDs).split(',').filter(Boolean).map(storeName).map(esc).join(', ')}</td>
      <td><span class="badge ${u.Status === 'ACTIVE' ? 'ok' : 'bad'}">${esc(u.Status)}</span>${u.LockedMinutes ? ` <span class="badge bad">Locked ${u.LockedMinutes} min</span>` : ''}${u.PinChangeRequired ? ' <span class="badge warn">New PIN at next login</span>' : ''}</td>
      <td class="right"><button class="btn sm" data-act="user-edit" data-id="${esc(u.UserID)}">Edit</button></td></tr>`).join('')}
    </tbody></table></div>`;
}

function userForm(u) {
  u = u || {};
  const myRank = num(S.session.role.Rank);
  const roles = (S.admin.roles || []).filter((r) => isOwner() || num(r.Rank) < myRank).filter((r) => r.RoleID !== 'OWNER' || isOwner());
  const allMine = S.session.user.StoreIDs === 'ALL' || S.session.role.Scope === 'ALL_STORES';
  const mine = allMine ? (S.snap.stores || []).map((s) => s.StoreID) : String(S.session.user.StoreIDs).split(',');
  const userStores = String(u.StoreIDs || '').split(',');
  const extra = String(u.ExtraPermissions || '').split(',');
  const grantable = (S.admin.permissions || []).filter((p) => !p.ownerOnly && can(p.code));
  return `<div class="modal-head"><h2>${u.UserID ? 'Edit user' : 'New user'}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="user" data-id="${esc(u.UserID || '')}">
      <div class="grid2"><div class="field"><label>Full name</label><input name="fullName" type="text" required value="${esc(u.FullName || '')}"></div>
        <div class="field"><label>Username</label><input name="username" type="text" required value="${esc(u.Username || '')}" autocapitalize="off"></div></div>
      <div class="grid2"><div class="field"><label>Role</label><select name="roleId">${roles.map((r) => `<option value="${esc(r.RoleID)}" ${r.RoleID === u.RoleID ? 'selected' : ''}>${esc(r.RoleName)}</option>`).join('')}</select></div>
        <div class="field"><label>${u.UserID ? 'New PIN (leave empty to keep)' : 'First PIN'}</label><input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,8}" maxlength="8" ${u.UserID ? '' : 'required'}>
          <div class="muted small">${u.UserID ? 'Setting a PIN also unlocks a locked user. ' : ''}They choose their own PIN at the next login. Managers: 6–8 digits; staff: 4–8. Not easy ones like 1234.</div></div></div>
      <div class="grid2"><div class="field"><label>Phone</label><input name="phone" type="tel" value="${esc(u.Phone || '')}"></div>
        <div class="field"><label>Status</label><select name="status"><option ${u.Status !== 'INACTIVE' ? 'selected' : ''}>ACTIVE</option><option ${u.Status === 'INACTIVE' ? 'selected' : ''}>INACTIVE</option></select></div></div>
      <label>Stores</label><div class="card" style="padding:.5rem .8rem;margin-bottom:.8rem">
        ${allMine ? `<label class="check"><input type="checkbox" name="allStores" ${String(u.StoreIDs) === 'ALL' ? 'checked' : ''}> All stores (including future ones)</label>` : ''}
        ${(S.snap.stores || []).filter((s) => mine.indexOf(s.StoreID) >= 0).map((s) => `<label class="check"><input type="checkbox" name="store" value="${esc(s.StoreID)}" ${userStores.indexOf(s.StoreID) >= 0 ? 'checked' : ''}> ${esc(s.Code + ' ' + s.Name)}</label>`).join('')}</div>
      <details><summary class="muted" style="cursor:pointer;margin-bottom:.4rem">Extra responsibilities (on top of the role)</summary>
        <div class="card" style="padding:.5rem .8rem;max-height:260px;overflow:auto">${grantable.map((p) => `<label class="check"><input type="checkbox" name="extra" value="${esc(p.code)}" ${extra.indexOf(p.code) >= 0 ? 'checked' : ''}> <span><b>${esc(p.code)}</b> <span class="muted small">${esc(p.description)}</span></span></label>`).join('')}</div></details>
      <button class="btn primary block" style="margin-top:1rem" type="submit">Save user</button></form>`;
}

function adminDevices() {
  const devs = S.admin.devices || [];
  const allMine = S.session.user.StoreIDs === 'ALL' || S.session.role.Scope === 'ALL_STORES';
  const mine = allMine ? (S.snap.stores || []).map((s) => s.StoreID) : String(S.session.user.StoreIDs).split(',');
  return `<div class="card" style="margin-bottom:.8rem"><h3>Connect a new device</h3>
      <form data-form="setup-code" class="row"><select name="storeId" class="grow" style="max-width:320px">
        ${(S.snap.stores || []).filter((s) => s.Status === 'ACTIVE' && mine.indexOf(s.StoreID) >= 0).map((s) => `<option value="${esc(s.StoreID)}" ${s.StoreID === store().StoreID ? 'selected' : ''}>${esc(s.Code + ' ' + s.Name)}</option>`).join('')}
        ${allMine ? '<option value="HQ">Head office (owner / supervisor laptop)</option>' : ''}</select>
      <button class="btn primary" type="submit">Get setup code</button></form>
      ${S.ui.setupCode ? `<div class="setup-code" style="margin-top:.8rem">${esc(S.ui.setupCode.code)}</div><p class="muted small center">For ${esc(storeName(S.ui.setupCode.storeId))} · valid 24 hours · works once. Open the app on the new device and enter this code.</p>` : ''}</div>
    <div class="card table-wrap"><table><thead><tr><th>Device</th><th>Store</th><th>Last sync</th><th>Status</th><th></th></tr></thead><tbody>
    ${devs.filter((d) => d.Status !== 'SAMPLE').map((d) => `<tr><td><b>${esc(d.DeviceName)}</b>${d.DeviceID === S.cfg.deviceId ? ' <span class="badge">this device</span>' : ''}</td><td>${esc(storeName(d.StoreID))}</td>
      <td class="small">${fmtDate(d.LastSyncAt)}</td><td><span class="badge ${d.Status === 'ACTIVE' ? 'ok' : 'bad'}">${esc(d.Status)}</span></td>
      <td class="right">${d.DeviceID !== S.cfg.deviceId ? `<button class="btn sm ${d.Status === 'ACTIVE' ? 'danger' : ''}" data-act="device-status" data-id="${esc(d.DeviceID)}" data-s="${d.Status === 'ACTIVE' ? 'BLOCKED' : 'ACTIVE'}">${d.Status === 'ACTIVE' ? 'Block' : 'Unblock'}</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No devices yet</td></tr>'}
    </tbody></table></div>`;
}

function adminProducts() {
  const list = (S.admin.products || []).slice().sort((a, b) => (a.Name + '|' + optLabel(a)).localeCompare(b.Name + '|' + optLabel(b)));
  const showCost = can('VIEW_COST_PROFIT');
  const sel = S.ui.grpSel;
  const pm = can('PRODUCT_MANAGE');
  return `<div class="row between" style="margin-bottom:.6rem;flex-wrap:wrap;gap:.5rem"><span class="muted">${list.length} product(s) in the shared catalog</span>
      <span class="row" style="gap:.4rem">${pm && !sel ? `<button class="btn" data-act="grp-start">${icon('palette', 'sm')} Put together as colours</button>` : ''}
      ${pm ? `<button class="btn primary" data-act="np-open">${icon('plus', 'sm')} New ${esc(lc(L('product')))}</button>` : ''}</span></div>
    ${sel ? `<div class="grp-bar"><span>${icon('palette', 'sm')} Tick the products that are the <b>same item in different colours / sizes</b> (e.g. Ankara blue, Ankara red). <b>${sel.length}</b> ticked.</span>
      <span class="row" style="gap:.4rem"><button class="btn ghost sm" data-act="grp-cancel">Cancel</button><button class="btn primary sm" data-act="grp-next" ${sel.length < 2 ? 'disabled' : ''}>Next</button></span></div>` : ''}
    <div class="card table-wrap"><table><thead><tr>${sel ? '<th></th>' : ''}<th>Product</th><th>Category</th>${showCost ? '<th class="right">Cost</th>' : ''}<th class="right">Price</th><th class="right">Reorder</th><th></th></tr></thead><tbody>
    ${list.map((p) => `<tr class="${p.GroupID ? 'in-grp' : ''}">${sel ? `<td><input type="checkbox" data-act="grp-tick" data-id="${esc(p.ProductID)}" ${sel.indexOf(p.ProductID) >= 0 ? 'checked' : ''}></td>` : ''}
      <td>${p.GroupID ? colourSwatch(p.Colour) : ''}<b>${esc(p.Name)}</b>${optLabel(p) ? ` <span class="badge info">${esc(optLabel(p))}</span>` : ''}
        <div class="muted small">${esc(p.SKU || '')} · ${esc(p.Unit || '')}${num(p.PieceYards) > 0 ? ' · full piece ' + fmtQty(p.PieceYards) + ' yd = ' + fmtCur(p.PiecePrice, p.PriceCurrency) : ''}${p.Status !== 'ACTIVE' ? ' · ' + esc(p.Status) : ''}</div></td><td>${esc(p.Category)}</td>
      ${showCost ? `<td class="right num">${fmtCur(p.CostPrice, p.PriceCurrency)}</td>` : ''}<td class="right num">${fmtCur(p.SellingPrice, p.PriceCurrency)}</td><td class="right num">${fmtQty(p.ReorderLevel)}</td>
      <td class="right">${pm ? `<button class="btn sm" data-act="product-edit" data-id="${esc(p.ProductID)}">Edit</button>` : ''}
        ${pm && p.GroupID ? `<button class="btn sm ghost" data-act="grp-out" data-id="${esc(p.ProductID)}" title="Make it a separate product again">Separate</button>` : ''}
        ${can('PRICE_MANAGE') && store().StoreID !== 'HQ' ? `<button class="btn sm ghost" data-act="store-price" data-id="${esc(p.ProductID)}">Price here</button>` : ''}</td></tr>`).join('')}
    </tbody></table></div>`;
}
function commonPrefix(names) {
  const w = names.map((n) => String(n).split(/\s+/));
  const out = [];
  for (let i = 0; i < w[0].length; i++) { if (w.every((x) => x[i] && x[i].toLowerCase() === w[0][i].toLowerCase())) out.push(w[0][i]); else break; }
  return out.join(' ').replace(/[\s,–—-]+$/, '');
}
function groupModal() {
  const ps = S.ui.grpSel.map((id) => (S.admin.products || []).find((p) => p.ProductID === id)).filter(Boolean);
  const base = ps.find((p) => p.GroupID) ? ps.find((p) => p.GroupID).Name : commonPrefix(ps.map((p) => p.Name)) || ps[0].Name;
  const rest = (p) => p.Colour || String(p.Name).slice(base.length).replace(/^[\s,–—()-]+|[\s()]+$/g, '').trim();
  return `<div class="modal-head"><h2>Put together as one product</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="grp-save">
      <div class="field"><label>Product name (without the colour)</label><input name="name" type="text" required value="${esc(base)}"></div>
      <div class="field"><label>They differ by</label><select name="optionName">${OPTION_NAMES.map((o) => `<option ${o === (ps.find((p) => p.OptionName) || {}).OptionName ? 'selected' : ''}>${o}</option>`).join('')}</select></div>
      <p class="muted small">Each one keeps its own stock, price and sales history. Type what makes each one different (and the size if needed):</p>
      <div class="grp-rows">${ps.map((p, i) => `<div class="grp-row"><span class="muted small">${esc(p.Name)}${optLabel(p) ? ' — ' + esc(optLabel(p)) : ''}</span>
        <input name="c_${i}" type="text" placeholder="e.g. Blue, Floral" value="${esc(rest(p))}" maxlength="30"><input name="s_${i}" type="text" placeholder="Size (optional)" value="${esc(p.Size || '')}" maxlength="30"></div>`).join('')}</div>
      <button class="btn primary block" type="submit" style="margin-top:.8rem">Put together</button></form>`;
}
const GRP_ACTS = {
  'grp-start': () => { S.ui.grpSel = []; render(); },
  'grp-cancel': () => { S.ui.grpSel = null; render(); },
  'grp-tick': (el) => { const a = S.ui.grpSel; const i = a.indexOf(el.dataset.id); if (i >= 0) a.splice(i, 1); else a.push(el.dataset.id); render(); },
  'grp-next': () => showModal(groupModal),
  'grp-out': async (el) => {
    const p = (S.admin.products || []).find((x) => x.ProductID === el.dataset.id);
    if (!p || !confirm('Make "' + pname(p) + '" a separate product again?')) return;
    try { await adminCall('ungroupProduct', { productId: p.ProductID }); S.admin = await adminCall('adminData', {}); toast('Separated', 'ok'); render(); sync(false); }
    catch (e) { toast(e.message, 'bad'); }
  }
};
const GRP_FORMS = {
  'grp-save': async (f) => {
    const items = S.ui.grpSel.map((id, i) => ({ productId: id, colour: f.elements['c_' + i].value.trim(), size: f.elements['s_' + i].value.trim() }));
    const b = f.querySelector('[type=submit]'); b.disabled = true; b.textContent = 'Saving…';
    try {
      await adminCall('groupProducts', { name: f.name.value.trim(), items, optionName: f.optionName.value });
      S.admin = await adminCall('adminData', {}); S.ui.grpSel = null; closeModal(); toast('Put together — one tile on the till now', 'ok'); render(); sync(false);
    } catch (e) { toast(e.message, 'bad'); b.disabled = false; b.textContent = 'Put together'; }
  }
};

/* productForm(): see v2.1.1 below */

/* ---------- New product: everything at once (details, photo, online shop, stock on hand) ---------- */
function openingStockMode() {
  if (store().StoreID === 'HQ') return '';
  if (can('STOCK_INTAKE') && !(store().Type === 'SHOP' && !bool(setting('ShopsBuyFromSuppliers')))) return 'intake';
  if (can('STOCK_ADJUST')) return 'adjust';
  return '';
}
function newProductModal() {
  const d = S.ui.npLast || { category: '', currency: 'USD', unit: '', showOnline: true };
  const cats = (S.snap.categories || []).filter((c) => c.Type === 'PRODUCT');
  const stockMode = openingStockMode();
  const shopOn = feature('OnlineShop');
  const ph = S.ui.npPhoto;
  return `<div class="modal-head"><h2>New ${esc(lc(L('product')))}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="new-product" class="np">
      <div class="np-photo">
        <div class="np-pic">${ph ? `<img src="${ph}" alt="">` : `<span>${icon('image')}</span>`}</div>
        <div class="np-pbtns"><b>Photo</b> <span class="muted small">(optional — can be added later)</span>
          <div class="row" style="gap:.4rem;margin-top:.4rem;flex-wrap:wrap">
            <button type="button" class="btn sm" data-act="np-pick" data-src="gallery">${icon('image', 'sm')} From phone / gallery</button>
            <button type="button" class="btn sm ghost" data-act="np-pick" data-src="camera">${icon('camera', 'sm')} Take photo</button>
            ${ph ? `<button type="button" class="btn sm ghost" data-act="np-photo-clear">Remove</button>` : ''}</div></div>
        <input type="file" id="np-gallery" accept="image/*" hidden><input type="file" id="np-camera" accept="image/*" capture="environment" hidden>
      </div>
      <div class="field"><label>Product name</label><input name="name" type="text" required placeholder="e.g. Super Wax Print, blue (6 yards)"></div>
      <div class="grid2"><div class="field"><label>Category</label>${catSelect(cats, d.category)}</div>
        ${unitSelect(d.category && cats.some((c) => c.Name === d.category) ? d.category : (cats[0] || {}).Name, d.unit)}</div>
      <div class="np-opts">
        <label class="check"><input type="checkbox" data-act="np-flag" data-k="npHasVar" ${S.ui.npHasVar ? 'checked' : ''}><span>Comes in <b>colours, patterns, designs or sizes</b> — each with its own stock</span></label>
        <label class="check"><input type="checkbox" data-act="np-flag" data-k="npPiece" ${S.ui.npPiece ? 'checked' : ''}><span>Also sold as a <b>full piece</b> (e.g. 6 yards) at a piece price</span></label></div>
      <div class="grid3"><div class="field"><label>Currency</label><select name="priceCurrency"><option ${d.currency === 'USD' ? 'selected' : ''}>USD</option><option ${d.currency === 'LRD' ? 'selected' : ''}>LRD</option></select></div>
        ${S.ui.npHasVar && S.ui.npDiffPrice ? `<div class="field"><label>Prices</label><div class="muted small" style="padding-top:.6rem">set for each ${esc((S.ui.npOptName || 'Colour').toLowerCase())} below</div></div><div></div>` : `<div class="field"><label>Selling price${S.ui.npPiece ? ' <span class="muted small">(per yard)</span>' : ''}</label><input name="sellingPrice" type="number" step="any" min="0" required inputmode="decimal"></div>
        ${can('VIEW_COST_PROFIT') ? `<div class="field"><label>Cost price <span class="muted small">(what you paid)</span></label><input name="costPrice" type="number" step="any" min="0" inputmode="decimal"></div>` : '<div></div>'}`}</div>
      ${S.ui.npPiece ? `<div class="grid2 np-piece"><div class="field"><label>Yards in a full piece</label><input name="pieceYards" type="number" step="any" min="0" inputmode="decimal" placeholder="6" required></div>
        <div class="field"><label>Price of a full piece</label><input name="piecePrice" type="number" step="any" min="0" inputmode="decimal" required></div></div>
        <p class="muted small" style="margin:-.3rem 0 .6rem">Stock is kept in yards. Selling a full piece takes that many yards off the same stock.</p>` : ''}
      ${S.ui.npHasVar ? npVariantsBlock() : ''}
      ${stockMode && !S.ui.npHasVar ? `<div class="np-stock"><div class="field" style="margin:0"><label>Quantity in stock now</label><input name="qty" type="number" step="any" min="0" inputmode="decimal" class="bigin" placeholder="0"></div>
          <div class="field" style="margin:0"><label>Warn me when it gets down to</label><input name="reorderLevel" type="number" step="any" min="0" inputmode="decimal" placeholder="e.g. 3"></div></div>
          <p class="muted small" style="margin:.3rem 0 .6rem">Count what is on the shelf at ${esc(store().Name)}. Later changes: Stock → ${feature('Suppliers') ? 'Receive stock' : 'Add stock'} or Adjust / count.</p>`
        : `<div class="field"><label>Warn me when ${S.ui.npHasVar ? 'one ' + esc((S.ui.npOptName || 'Colour').toLowerCase()) : 'stock'} gets down to</label><input name="reorderLevel" type="number" step="any" min="0"></div>${store().StoreID === 'HQ' ? '<p class="muted small">Stock is added from a shop phone (Stock → Add stock).</p>' : ''}`}
      ${shopOn ? `<div class="np-online"><label class="check" style="margin:0"><input type="checkbox" name="showOnline" ${d.showOnline ? 'checked' : ''}> Show in the online shop</label>
        <div class="field"><label>Description for customers <span class="muted small">(optional)</span></label><textarea name="description" rows="2" placeholder="Colour, size, material…"></textarea></div>
        <div class="grid2"><div class="field"><label>Label</label><select name="onlineTag"><option value="">None</option><option value="NEW">New</option><option value="FEATURED">Featured</option></select></div>
          <div class="field"><label>Sale price <span class="muted small">(optional)</span></label><input name="salePrice" type="number" step="any" min="0" inputmode="decimal"></div></div></div>` : ''}
      <details class="np-more"><summary>More: code, barcode, made to order</summary>
        <div class="grid2"><div class="field"><label>Product code (SKU)</label><input name="sku" type="text"></div><div class="field"><label>Barcode</label><input name="barcode" type="text"></div></div>
        ${shopOn ? `<label class="check"><input type="checkbox" name="personalise"> Made to order (customer types name / colours)</label>
          <div class="field"><label>Ready in (days)</label><input name="leadDays" type="number" min="0" step="1"></div>` : ''}</details>
      <div class="row" style="gap:.5rem;margin-top:1rem;flex-wrap:wrap">
        <button type="button" class="btn" data-act="np-save" data-again="1">Save &amp; add another</button>
        <button type="button" class="btn primary grow" data-act="np-save">${icon('check', 'sm')} Save product</button></div>
    </form>`;
}
const NP_ACTS = {
  'np-flag': (el) => { S.ui[el.dataset.k] = el.checked; if (el.dataset.k === 'npHasVar' && el.checked && !S.ui.npVars) S.ui.npVars = [{}, {}]; npRefresh(); },
  'np-word': (el) => { npReadVars(); S.ui.npOptName = el.dataset.w; npRefresh(); },
  'np-from-photos': () => { npReadVars(); const f = $('#np-multi'); f.value = ''; f.click(); },
  'np-vphoto': (el) => { npReadVars(); S.ui.npVarPhoto = +el.dataset.i; const f = $('#np-gallery'); f.value = ''; f.click(); },
  'np-var-add': () => { npReadVars(); S.ui.npVars.push({}); npRefresh(); const f = $('form[data-form=new-product]'); const n = f && f.elements['v_colour_' + (S.ui.npVars.length - 1)]; if (n) n.focus(); },
  'np-var-del': (el) => { npReadVars(); S.ui.npVars.splice(+el.dataset.i, 1); npRefresh(); },
  'np-open': () => { S.ui.npPhoto = null; S.ui.npVars = null; S.ui.npHasVar = false; S.ui.npSizes = false; S.ui.npDiffPrice = false; S.ui.npPiece = false; S.ui.npOptName = 'Colour'; showModal(newProductModal, true); setTimeout(() => { const n = $('.modal [name=name]'); if (n) n.focus(); }, 50); },
  'np-pick': (el) => { const f = $(el.dataset.src === 'camera' ? '#np-camera' : '#np-gallery'); f.value = ''; f.click(); },
  'np-photo-clear': () => { S.ui.npPhoto = null; npRefresh(); },
  'np-save': (el) => { S.ui.npAgain = !!el.dataset.again; const f = $('form[data-form=new-product]'); if (f.reportValidity()) f.requestSubmit(); }
};
/** Redraw the form without losing what was typed. */
function npRefresh(skipRead) {
  const f = $('form[data-form=new-product]'); if (!f) return;
  if (!skipRead) npReadVars();
  const vals = {}; Array.from(f.elements).forEach((e) => { if (e.name && e.name.indexOf('v_') !== 0) vals[e.name] = e.type === 'checkbox' ? e.checked : e.value; });
  const open = f.querySelector('details') && f.querySelector('details').open;
  refreshModal();
  const g = $('form[data-form=new-product]');
  Object.keys(vals).forEach((k) => { const e = g.elements[k]; if (!e) return; if (e.type === 'checkbox') e.checked = vals[k]; else e.value = vals[k]; });
  if (open) g.querySelector('details').open = true;
  if (g.elements.unit && g.elements.unit.value === '__other') g.elements.unit_other.style.display = '';
}
function npVariantsBlock() {
  const rows = S.ui.npVars && S.ui.npVars.length ? S.ui.npVars : (S.ui.npVars = [{}, {}]);
  const sizes = !!S.ui.npSizes; const diff = !!S.ui.npDiffPrice; const cost = diff && can('VIEW_COST_PROFIT');
  const stockMode = openingStockMode();
  const word = S.ui.npOptName || 'Colour';
  const cols = [word].concat(sizes ? ['Size'] : [], stockMode ? ['Qty now'] : [], diff ? ['Price'] : [], cost ? ['Cost'] : []);
  const ph = (i) => (word === 'Colour' ? ['Blue', 'Red', 'Gold', 'Green'][i % 4] : word + ' ' + (i + 1));
  return `<div class="np-vars">
    <div class="np-word"><span>They differ by</span><div class="seg">${OPTION_NAMES.map((o) => `<button type="button" class="${o === word ? 'on' : ''}" data-act="np-word" data-w="${o}">${o}</button>`).join('')}</div></div>
    <div class="row" style="gap:1rem;flex-wrap:wrap"><label class="check" style="margin:0"><input type="checkbox" data-act="np-flag" data-k="npSizes" ${sizes ? 'checked' : ''}> Sizes too</label>
      <label class="check" style="margin:0"><input type="checkbox" data-act="np-flag" data-k="npDiffPrice" ${diff ? 'checked' : ''}> Different price for each</label></div>
    <div class="np-vgrid" style="--cols:${cols.length}"><div class="np-vhead"><span>Photo</span>${cols.map((c) => `<span>${c}</span>`).join('')}<span></span></div>
      ${rows.map((r, i) => `<div class="np-vrow"><button type="button" class="np-vph ${r.photo ? 'has' : ''}" data-act="np-vphoto" data-i="${i}" title="Photo">${r.photo ? `<img src="${r.photo}" alt="">` : icon('camera', 'sm')}</button>
        <label class="vf nm"><span>${esc(word)}</span><input name="v_colour_${i}" type="text" placeholder="${esc(ph(i))}" value="${esc(r.colour || '')}" maxlength="30"></label>
        ${sizes ? `<label class="vf"><span>Size</span><input name="v_size_${i}" type="text" list="np-sizes" placeholder="M" value="${esc(r.size || '')}" maxlength="30"></label>` : ''}
        ${stockMode ? `<label class="vf"><span>Qty now</span><input name="v_qty_${i}" type="number" step="any" min="0" inputmode="decimal" placeholder="0" value="${esc(r.qty || '')}"></label>` : ''}
        ${diff ? `<label class="vf"><span>Price</span><input name="v_price_${i}" type="number" step="any" min="0" inputmode="decimal" value="${esc(r.price || '')}"></label>` : ''}
        ${cost ? `<label class="vf"><span>Cost</span><input name="v_cost_${i}" type="number" step="any" min="0" inputmode="decimal" value="${esc(r.cost || '')}"></label>` : ''}
        <button type="button" class="btn ghost icon sm np-del" data-act="np-var-del" data-i="${i}" title="Remove" ${rows.length < 2 ? 'disabled' : ''}>${icon('trash', 'sm')}</button></div>`).join('')}
    </div>
    <datalist id="np-sizes">${['XS', 'S', 'M', 'L', 'XL', 'XXL', 'Child', 'Adult', 'Free size'].map((u) => `<option value="${u}">`).join('')}</datalist>
    <div class="row" style="gap:.4rem;flex-wrap:wrap"><button type="button" class="btn sm" data-act="np-var-add">${icon('plus', 'sm')} Add ${word.toLowerCase()}${sizes ? ' / size' : ''}</button>
      <button type="button" class="btn sm" data-act="np-from-photos">${icon('image', 'sm')} Add from photos</button></div>
    <input type="file" id="np-multi" accept="image/*" multiple hidden>
    <div class="muted small">Add from photos: pick a photo (or several) — each becomes a row named “${word === 'Colour' ? 'Design' : word} 1, 2, 3…”. Rename any time.</div>
  </div>`;
}
function npReadVars() {
  const f = $('form[data-form=new-product]'); if (!f || !S.ui.npVars) return;
  S.ui.npVars = S.ui.npVars.map((r, i) => {
    const g = (k) => (f.elements['v_' + k + '_' + i] ? f.elements['v_' + k + '_' + i].value : r[k] || '');
    return { colour: g('colour'), size: g('size'), qty: g('qty'), price: g('price'), cost: g('cost'), photo: r.photo || '' };
  });
}
/** "Add from photos": every photo becomes a row, named Design 1, 2, 3… (or Pattern/Style …). */
async function npPhotosToRows(files) {
  if (!files || !files.length) return;
  npReadVars();
  if (!S.ui.npOptName || S.ui.npOptName === 'Colour') S.ui.npOptName = 'Design';
  const word = S.ui.npOptName;
  const rows = S.ui.npVars || (S.ui.npVars = []);
  let n = rows.reduce((m, r) => { const k = new RegExp('^' + word + ' (\\d+)$', 'i').exec(String(r.colour || '').trim()); return k ? Math.max(m, +k[1]) : m; }, 0);
  for (const file of Array.from(files)) {
    try {
      const photo = await resizeImage(file, 800);
      const empty = rows.find((r) => !String(r.colour || '').trim() && !r.photo);
      const row = empty || (rows.push({}), rows[rows.length - 1]);
      row.colour = word + ' ' + (++n); row.photo = photo;
    } catch (e) { toast(e.message, 'bad'); }
  }
  npRefresh(true);
  toast(files.length === 1 ? 'Added — tap "Add from photos" again for the next one' : files.length + ' added', 'ok');
}
function npPhotoChosen(file) {
  if (!file) return;
  const vi = S.ui.npVarPhoto; S.ui.npVarPhoto = null;
  resizeImage(file, 800).then((dataUrl) => {
    if (vi !== null && vi !== undefined) { npReadVars(); if (S.ui.npVars[vi]) S.ui.npVars[vi].photo = dataUrl; npRefresh(true); return; }
    S.ui.npPhoto = dataUrl;
    npRefresh();
  }).catch((e) => toast(e.message, 'bad'));
}
const NP_FORMS = {
  'new-product': async (f) => {
    if (!navigator.onLine) { toast('Adding a new product needs internet', 'bad'); return; }
    const v = (n) => (f.elements[n] ? f.elements[n].value.trim() : '');
    const ck = (n) => !!(f.elements[n] && f.elements[n].checked);
    const body = { name: v('name'), category: v('category'), unit: readUnit(f) || 'piece', priceCurrency: v('priceCurrency'), sellingPrice: num(v('sellingPrice')),
      reorderLevel: num(v('reorderLevel')), sku: v('sku'), barcode: v('barcode'), status: 'ACTIVE' };
    const hasVar = !!S.ui.npHasVar; const diff = hasVar && !!S.ui.npDiffPrice;
    let vars = [];
    if (hasVar) {
      npReadVars();
      vars = (S.ui.npVars || []).filter((r) => String(r.colour || '').trim() || String(r.size || '').trim());
      if (!vars.length) { toast('Type at least one colour' + (S.ui.npSizes ? ' or size' : ''), 'bad'); return; }
      if (diff && vars.some((r) => !(num(r.price) > 0))) { toast('Enter a price for each colour', 'bad'); return; }
    }
    if (!diff && !(body.sellingPrice > 0)) { toast('Enter the selling price', 'bad'); return; }
    if (S.ui.npPiece) {
      body.pieceYards = num(v('pieceYards')); body.piecePrice = num(v('piecePrice'));
      if (!(body.pieceYards > 0) || !(body.piecePrice > 0)) { toast('Enter the yards in a full piece and its price', 'bad'); return; }
    }
    if (v('costPrice') !== '') body.costPrice = num(v('costPrice'));
    if (feature('OnlineShop')) {
      body.showOnline = ck('showOnline'); body.description = v('description'); body.onlineTag = v('onlineTag');
      if (v('salePrice') !== '') body.salePrice = num(v('salePrice'));
      body.personalise = ck('personalise'); if (v('leadDays') !== '') body.leadDays = num(v('leadDays'));
    }
    const qty = hasVar ? 0 : num(v('qty'));
    const again = S.ui.npAgain;
    const btns = f.querySelectorAll('button[data-act=np-save]'); btns.forEach((b) => { b.disabled = true; });
    const busy = f.querySelector('button.primary'); const label = busy.innerHTML; busy.textContent = 'Saving…';
    try {
      if (S.ui.npPhoto) {
        busy.textContent = 'Uploading photo…';
        try { body.imageUrl = (await adminCall('uploadImage', { productId: '', dataUrl: S.ui.npPhoto, name: body.name })).url; }
        catch (e) { toast('The photo did not upload: ' + e.message + ' — the product is saved without it; add it later in Admin → Online shop', 'bad'); }
        busy.textContent = 'Saving…';
      }
      let prods;
      if (hasVar) {
        body.optionName = S.ui.npOptName || 'Colour';
        const base = Object.assign({}, body); delete base.sellingPrice; delete base.costPrice; delete base.sku; delete base.barcode;
        for (let i = 0; i < vars.length; i++) {
          if (!vars[i].photo) continue;
          busy.textContent = 'Uploading photo ' + (i + 1) + '…';
          try { vars[i].imageUrl = (await adminCall('uploadImage', { productId: '', dataUrl: vars[i].photo, name: body.name + ' ' + vars[i].colour })).url; }
          catch (e) { toast('Photo for ' + vars[i].colour + ' did not upload — add it later from Stock', 'bad'); }
        }
        busy.textContent = 'Saving…';
        const r = await adminCall('createVariants', { base, variants: vars.map((x) => ({ colour: x.colour.trim(), size: String(x.size || '').trim(), imageUrl: x.imageUrl || undefined,
          sellingPrice: diff ? num(x.price) : body.sellingPrice, costPrice: diff ? (x.cost !== '' ? num(x.cost) : undefined) : body.costPrice })) });
        prods = r.products;
      } else prods = [(await adminCall('upsertProduct', body)).product];
      const prod = prods[0];
      // usable on this phone straight away (the next sync brings the full details)
      const locals = prods.map((x) => ({ ProductID: x.ProductID, SKU: x.SKU, Barcode: x.Barcode, Name: x.Name, Category: x.Category, Unit: x.Unit,
        PriceCurrency: x.PriceCurrency, SellingPrice: num(x.SalePrice) > 0 ? num(x.SalePrice) : num(x.SellingPrice),
        RegularPrice: num(x.SalePrice) > 0 ? num(x.SellingPrice) : '', ImageURL: x.ImageURL || '', ReorderLevel: x.ReorderLevel, Sells: true,
        GroupID: x.GroupID || '', Colour: x.Colour || '', Size: x.Size || '', PieceYards: num(x.PieceYards) || '', PiecePrice: num(x.PiecePrice) || '' }));
      const ids = new Set(locals.map((x) => x.ProductID));
      S.snap.products = (S.snap.products || []).filter((p) => !ids.has(p.ProductID)).concat(locals);
      persist.snap();
      const mode = openingStockMode();
      const items = hasVar ? prods.map((x, i) => ({ productId: x.ProductID, qty: num(vars[i] && vars[i].qty), unitCost: num(x.CostPrice) || 0 })).filter((x) => x.qty > 0)
        : (qty > 0 ? [{ productId: prod.ProductID, qty, unitCost: body.costPrice || 0 }] : []);
      if (items.length && mode === 'intake') {
        enqueue('stockIntake', { supplierId: '', invoiceNo: 'Opening stock', currency: prod.PriceCurrency, paidAmount: 0, note: 'Opening stock — new product', items });
      } else if (items.length && mode === 'adjust') {
        enqueue('stockAdjust', { reason: 'Opening stock', items: items.map((x) => ({ productId: x.productId, qty: x.qty })) });
      }
      const totalQty = items.reduce((a, x) => a + x.qty, 0);
      S.ui.npLast = { category: body.category, currency: body.priceCurrency, unit: body.unit, showOnline: body.showOnline !== false };
      S.shopAdmin = null;
      if (S.admin) { S.admin.products = (S.admin.products || []).filter((x) => !ids.has(x.ProductID)).concat(prods); }
      toast(prod.Name + ' added' + (prods.length > 1 ? ' in ' + prods.length + ' colours' : '') + (totalQty > 0 ? ' with ' + fmtQty(totalQty) + ' ' + prod.Unit : ''), 'ok');
      S.ui.npPhoto = null; S.ui.npVars = S.ui.npHasVar ? [{}, {}] : null; S.stockValue = null;
      if (again) { refreshModal(); const n = $('.modal [name=name]'); if (n) n.focus(); }
      else closeModal();
      render();
      scheduleSync(1500);
    } catch (e) {
      toast(e.message, 'bad');
      btns.forEach((b) => { b.disabled = false; }); busy.innerHTML = label;
    }
  }
};

function storePriceForm(p) {
  const cur = productById(p.ProductID) || p;
  return `<div class="modal-head"><h2>Price at ${esc(store().Name)}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p><b>${esc(p.Name)}</b> — catalog price ${fmtCur(p.SellingPrice, p.PriceCurrency)}; here now ${fmtCur(cur.SellingPrice, cur.PriceCurrency)}</p>
    <form data-form="store-price" data-id="${esc(p.ProductID)}">
      <div class="grid2"><div class="field"><label>Currency</label><select name="priceCurrency"><option ${cur.PriceCurrency === 'USD' ? 'selected' : ''}>USD</option><option ${cur.PriceCurrency === 'LRD' ? 'selected' : ''}>LRD</option></select></div>
        <div class="field"><label>Price in this store (empty = catalog price)</label><input name="sellingPrice" type="number" step="any"></div></div>
      <label class="check"><input type="checkbox" name="sells" ${cur.Sells === false ? '' : 'checked'}> This store sells this product</label>
      <button class="btn primary block" style="margin-top:.8rem" type="submit">Save</button></form>`;
}

function adminSettings() {
  const list = S.admin.settings || [];
  return `${payTypesCard()}${currencyCard()}${taxCard()}<div class="card" style="margin-top:1rem"><form data-form="settings">${list.filter((s) => V22_KEYS.indexOf(s.Key) < 0 && s.Key !== 'GlobalRate' && s.Key !== 'PaymentTypes' && !/^Feature/.test(s.Key) && s.Key !== 'ManagersCanChangeFeatures').map((s) => {
    const dis = bool(s.OwnerOnly) && !isOwner() ? 'disabled' : '';
    let input;
    if (typeof s.Value === 'boolean') input = `<label class="check"><input type="checkbox" name="${esc(s.Key)}" ${s.Value ? 'checked' : ''} ${dis}> ${s.Value ? 'On' : 'Off'}</label>`;
    else if (s.Key === 'RateMode') input = `<select name="RateMode" ${dis}><option value="OWNER_GLOBAL" ${s.Value === 'OWNER_GLOBAL' ? 'selected' : ''}>One rate for all stores (owner sets)</option><option value="PER_STORE" ${s.Value === 'PER_STORE' ? 'selected' : ''}>Each store sets its own rate</option></select>`;
    else if (s.Key === 'ThemeColor') input = colorPicker('ThemeColor', String(s.Value || ''));
    else if (s.Key === 'ReportingCurrency') input = `<select name="ReportingCurrency" ${dis}><option ${s.Value === 'USD' ? 'selected' : ''}>USD</option><option ${s.Value === 'LRD' ? 'selected' : ''}>LRD</option></select>`;
    else input = `<input name="${esc(s.Key)}" type="${typeof s.Value === 'number' ? 'number' : 'text'}" step="any" value="${esc(s.Value)}" ${dis}>`;
    return `<div class="field" style="border-bottom:1px solid var(--line);padding-bottom:.6rem"><div class="row between"><b>${esc(SETTING_LABELS[s.Key] || s.Key)}</b>${bool(s.OwnerOnly) ? '<span class="badge">owner only</span>' : ''}</div>
      <div class="muted small" style="margin:.2rem 0 .4rem">${esc(s.Description || '')}</div>${input}</div>`;
  }).join('')}<button class="btn primary block" type="submit">Save settings</button></form></div>`;
}

const SETTING_LABELS = {
  BusinessName: 'Business name', ThemeColor: 'Business colour', ReportingCurrency: 'Reporting currency', RateMode: 'Exchange rate mode',
  WarehouseEnabled: 'Use warehouses', ShopToShopTransfers: 'Shop-to-shop transfers', TransferApproval: 'Transfers need approval',
  ShopsBuyFromSuppliers: 'Shops can buy from suppliers', UpdateCostOnIntake: 'Update cost on each delivery',
  DiscountLimitPct: 'Discount limit (%)', AllowNegativeStock: 'Allow selling at zero stock', LowStockDefault: 'Default low-stock level',
  ReceiptFooterDefault: 'Default receipt footer', ShopURL: 'Online shop address (ShopURL)',
  BroughtForward: 'Brought forward (monthly cash book)', LabelProducts: 'Word for products', LabelCustomers: 'Word for customers', OrderPrefix: 'Online order prefix (e.g. SBF)'
};

async function loadAdmin() {
  S.ui.adminLoading = true; render();
  try { S.admin = await adminCall('adminData', {}); }
  catch (e) { toast(e.message, 'bad'); }
  S.ui.adminLoading = false; render();
}

/* =====================================================================
 * Sync screen
 * ===================================================================== */
function viewSync() {
  const pend = S.queue.filter((q) => q.status === 'pending');
  const failed = S.queue.filter((q) => q.status === 'failed');
  return `<div class="page-head"><div><h2>Sync & device</h2><div class="sub">Connection, waiting records and appearance</div></div></div>${installCard(true)}
    <div class="kpis"><div class="kpi"><div class="k">Connection</div><div class="v small"><span class="status-dot ${navigator.onLine ? '' : 'off'}"></span>${navigator.onLine ? 'Online' : 'Offline'}</div></div>
      <div class="kpi"><div class="k">Waiting to sync</div><div class="v">${pend.length}</div></div>
      <div class="kpi"><div class="k">Last sync</div><div class="v small">${S.lastSync ? fmtDate(S.lastSync) : 'never'}</div></div></div>
    ${S.lastError ? `<div class="card" style="background:#f8e1de;margin-top:.8rem">Last error: ${esc(S.lastError)}</div>` : ''}
    <button class="btn primary big" style="margin:1rem 0" data-act="sync-now" ${S.syncing ? 'disabled' : ''}>${S.syncing ? 'Syncing…' : 'Sync now'}</button>
    ${failed.length ? `<h3>Rejected by the server</h3><div class="card table-wrap"><table><tbody>${failed.map((q) => `<tr><td>${fmtDate(q.createdAt)}</td><td><b>${esc(q.rec.type)}</b> ${esc(q.rec.receiptNo || '')}<div class="small" style="color:var(--bad)">${esc(q.error)}</div></td>
      <td class="right"><button class="btn sm" data-act="retry" data-id="${esc(q.rec.id)}">Retry</button> <button class="btn sm danger" data-act="discard" data-id="${esc(q.rec.id)}">Discard</button></td></tr>`).join('')}</tbody></table></div>` : ''}
    ${myPinCard()}
    <h3 style="margin-top:1.2rem">Appearance</h3>
    <div class="tabs">${[['auto', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']].map((m) => `<button class="tab ${themeMode() === m[0] ? 'on' : ''}" data-act="theme-mode" data-m="${m[0]}">${m[1]}</button>`).join('')}</div>
    <p class="muted small" style="margin-top:-.4rem">Store colour: <span class="store-dot" style="background:${esc(themeColor())}"></span>${esc(themeColor())}${can('STORE_MANAGE') ? ' — change it in Admin → Stores' : ''}</p>
    ${themeCard()}${speedCard()}
    <h3 style="margin-top:1rem">This device</h3>
    <div class="card small"><div>Device: <b>${esc(S.cfg.deviceName)}</b> (${esc(S.cfg.deviceId)})</div><div>Store: <b>${esc(store().Name)}</b></div>
      <div>Server: <span class="muted">${esc(S.cfg.url)}</span></div><div>App version ${APP_VERSION}</div>
      <div style="margin-top:.6rem"><button class="btn sm danger" data-act="reset-device">Disconnect this device</button></div></div>`;
}

/* ---------- v2.1: public demo ---------- */
async function demoConnect(code, url) {
  const name = 'Demo visitor ' + Math.floor(1000 + Math.random() * 9000);
  const r = await api('registerDevice', { setupCode: 'DEMO-' + code, deviceName: name }, { url });
  try { localStorage.setItem(lsKey('sm-url'), url); } catch (e) { /* ignore */ }
  S.cfg = { url, deviceId: r.deviceId, deviceKey: r.deviceKey, deviceName: name };
  S.queue = []; S.journal = []; S.session = null; S.admin = null; S.blocked = ''; reportCache = null; loginUser = null;
  S.ui.reportStore = 'mine'; S.ui.adminTab = null; S.ui.cat = 'All';
  await Promise.all(['queue', 'journal', 'session'].map(KV.del));
  await KV.set('cfg', S.cfg);
  S.snap = await api('pull');
  await Promise.all([persist.snap(), persist.misc()]);
  try { history.replaceState(null, '', location.pathname); } catch (e) { /* ignore */ }
  toast('Welcome to the ' + r.store.Name + ' demo — every PIN is ' + ((S.snap.demo && S.snap.demo.pin) || '1234'), 'ok');
  render();
}

function demoCard() {
  const d = S.snap && S.snap.demo;
  if (!d) return '';
  const here = store().Code || store().StoreID;
  const others = (d.stores || []).filter((x) => x.code !== here && !(x.code === 'HQ' && store().StoreID === 'HQ'));
  return `<div class="demo-card"><b>Demo</b> — every PIN is <b>${esc(d.pin)}</b>. Try anything: the demo is wiped and rebuilt every night, and new sales come in every hour.
    <div class="row">${others.map((x) => `<button class="btn sm" data-act="demo-switch" data-code="${esc(x.code)}" title="${esc(x.note)}">${esc(x.label)}</button>`).join('')}</div></div>`;
}

function themeMode() { try { return localStorage.getItem(lsKey('sm-mode')) || 'auto'; } catch (e) { return 'auto'; } }

/* ---------- v2.0: PINs, blocked device ---------- */
function deviceBlocked(code) {
  S.blocked = code || 'DEVICE_BLOCKED';
  S.session = null; KV.del('session');
  persist.misc();
  closeModal();
  render();
}

function viewBlocked() {
  const pend = S.queue.filter((q) => q.status === 'pending').length;
  const removed = S.blocked === 'DEVICE_AUTH';
  return `<div class="auth-wrap"><div class="auth">
    <div class="auth-head"><div class="logo">!</div><div class="grow"><div class="k">${esc(setting('BusinessName') || BRAND.name)}</div><h2>${removed ? 'This device is no longer connected' : 'This device has been blocked'}</h2></div></div>
    <div class="auth-body">
      <p>${removed ? 'The office no longer recognises this device.' : 'The owner or a manager has blocked this device, so it cannot sell or sync.'}</p>
      ${pend ? `<p class="card" style="background:var(--warn-soft)"><b>${pend} record(s)</b> on this device have not reached the office. Tell your manager before disconnecting.</p>` : ''}
      <p class="muted small">If this was a mistake, ask a manager to unblock it in <b>Admin → Devices</b>, then tap Check again.</p>
      <div class="row" style="gap:.5rem;flex-wrap:wrap"><button class="btn primary grow" data-act="sync-now">Check again</button>
        <button class="btn danger" data-act="reset-device">Disconnect</button></div>
    </div></div></div>`;
}

function pinFields(kind) {
  const r = pinRules();
  const sell = kind === 'selling';
  const min = sell ? r.offlineLen : (S.session.privileged ? r.managerMin : r.staffMin);
  const max = sell ? r.offlineLen : 8;
  const pat = `[0-9]{${min},${max}}`;
  return `<div class="field"><label>Current login PIN</label><input name="current" type="password" inputmode="numeric" autocomplete="current-password" required maxlength="8"></div>
    <div class="grid2"><div class="field"><label>${sell ? 'New selling PIN' : 'New PIN'}</label><input name="pin1" type="password" inputmode="numeric" autocomplete="new-password" required pattern="${pat}" minlength="${min}" maxlength="${max}"></div>
      <div class="field"><label>Type it again</label><input name="pin2" type="password" inputmode="numeric" autocomplete="new-password" required pattern="${pat}" minlength="${min}" maxlength="${max}"></div></div>
    <p class="muted small">${sell ? `Exactly ${r.offlineLen} digits, different from your login PIN.` : `${min}–8 digits.`} Not easy ones like 1234, 0000 or 123456.</p>`;
}

/** Shown after login when the server says the PIN must change (sample PIN, too short or too easy, or set by a manager). */
function viewPinChange() {
  const r = pinRules();
  return `<div class="auth-wrap"><div class="auth">
    <div class="auth-head"><div class="logo">${esc(initials(S.session.user.FullName))}</div><div class="grow"><div class="k">${esc(S.session.user.FullName)}</div><h2>Choose your own PIN</h2></div></div>
    <div class="auth-body">
      <p>Your PIN was set by someone else, or it is too easy to guess. Choose a new one before you continue.</p>
      ${S.session.privileged ? `<p class="muted small">As owner or manager your PIN needs at least ${r.managerMin} digits. For selling without internet you can add a separate ${r.offlineLen}-digit selling PIN afterwards (Sync → My PIN).</p>` : ''}
      <form data-form="pin-change" data-kind="login">${pinFields('login')}
        <button class="btn primary block big" type="submit">Save my PIN</button></form>
      <button class="btn ghost block" style="margin-top:.6rem" data-act="logout">Log out</button>
    </div></div></div>`;
}

function myPinCard() {
  if (S.snap && S.snap.demo) return demoCard();
  if (!S.session) return '';
  const online = !!S.session.token;
  const priv = !!S.session.privileged;
  return `<h3 style="margin-top:1.2rem">My PIN</h3>
    <div class="card small">
      ${!online ? `<p class="muted" style="margin:0">You logged in without internet. To change a PIN, log out and log in again while connected.</p>` : `
      <div class="row between" style="flex-wrap:wrap;gap:.5rem"><span>Login PIN for <b>${esc(S.session.user.FullName)}</b></span>
        <button class="btn sm" data-act="pin-modal" data-kind="login">Change my PIN</button></div>
      ${priv ? `<div class="row between" style="flex-wrap:wrap;gap:.5rem;margin-top:.7rem;padding-top:.7rem;border-top:1px solid var(--line)">
        <span><b>Selling PIN</b> (for selling without internet): ${S.session.hasOfflinePin ? '<span class="badge ok">set</span>' : '<span class="badge">not set</span>'}
          <div class="muted">Without internet, managers log in with this separate ${pinRules().offlineLen}-digit PIN. It allows selling and daily work only — never admin. Your login PIN never leaves the office.</div></span>
        <span class="row" style="gap:.4rem"><button class="btn sm" data-act="pin-modal" data-kind="selling">${S.session.hasOfflinePin ? 'Change' : 'Set selling PIN'}</button>
          ${S.session.hasOfflinePin ? '<button class="btn sm danger" data-act="pin-modal" data-kind="selling-off">Remove</button>' : ''}</span></div>` : ''}`}
    </div>`;
}

function pinModal(kind) {
  const off = kind === 'selling-off';
  const title = kind === 'login' ? 'Change my PIN' : off ? 'Remove selling PIN' : 'Selling PIN';
  return `<div class="modal-head"><h2>${title}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="pin-change" data-kind="${esc(kind)}">
      ${off ? `<p>Without a selling PIN you can only log in on this device while it has internet.</p>
        <div class="field"><label>Current login PIN</label><input name="current" type="password" inputmode="numeric" required maxlength="8"></div>`
      : pinFields(kind === 'login' ? 'login' : 'selling')}
      <button class="btn ${off ? 'danger' : 'primary'} block" type="submit">${off ? 'Remove selling PIN' : 'Save'}</button></form>`;
}

/* =====================================================================
 * Modal helper
 * ===================================================================== */
let modalFn = null;
function showModal(fn, wide) {
  modalFn = fn;
  $('#modal-root').innerHTML = `<div class="overlay" data-act="overlay"><div class="modal ${wide ? 'wide' : ''}" id="modal">${fn()}</div></div>`;
}
function refreshModal() { if (modalFn && $('#modal')) $('#modal').innerHTML = modalFn(); }
function closeModal() { modalFn = null; co = null; $('#modal-root').innerHTML = ''; }

/* =====================================================================
 * Events
 * ===================================================================== */
const ACT = {
  go: (el) => {
    if (el.dataset.view !== S.view) { S.navStack = (S.navStack || []).filter((v) => v !== el.dataset.view); S.navStack.push(S.view); if (S.navStack.length > 15) S.navStack.shift(); armBack(); }
    S.view = el.dataset.view; S.ui.showCart = false; if (S.view === 'contracts') { S.ui.conEdit = null; S.ui.conId = null; } render(); if (S.view === 'reports' && !reportCache) loadReport(); if (S.view === 'contracts' && !S.contracts && S.session.token) loadContracts(); },
  logout: () => { if (S.cart.lines.length && !confirm('Discard the current sale and log out?')) return; logout(); },
  'sync-now': () => sync(true),
  'pin-modal': (el) => showModal(() => pinModal(el.dataset.kind)),
  'demo-switch': async (el) => {
    el.disabled = true;
    try { await demoConnect(el.dataset.code, S.cfg.url); } catch (e) { el.disabled = false; toast(e.message, 'bad'); }
  },
  'pick-user': (el) => { loginUser = el.dataset.id || null; pinEntry = ''; render(); },
  pin: (el) => {
    const k = el.dataset.k;
    if (k === 'C') pinEntry = '';
    else if (k === '⏎') { if (pinEntry.length >= 4) { doLogin(); return; } }
    else if (pinEntry.length < 8) pinEntry += k;
    render();
  },
  'reset-device': async () => {
    const pend = S.queue.filter((q) => q.status === 'pending').length;
    if (pend && !confirm(pend + ' record(s) have NOT been synced and will be lost. Continue?')) return;
    if (!confirm('Disconnect this device? You will need a new setup code.')) return;
    await Promise.all(['cfg', 'snap', 'queue', 'journal', 'session', 'misc'].map(KV.del));
    location.reload();
  },
  cat: (el) => { S.ui.cat = el.dataset.cat; render(); },
  add: (el) => addToCart(el.dataset.id),
  qty: (el) => {
    const l = S.cart.lines[+el.dataset.i];
    const nq = r2(l.qty + (+el.dataset.d) * l.step);
    if (+el.dataset.d > 0 && !stockOk(l, nq)) return;
    if (nq <= 0) S.cart.lines.splice(+el.dataset.i, 1); else l.qty = nq;
    render();
  },
  remove: (el) => { S.cart.lines.splice(+el.dataset.i, 1); render(); },
  'clear-cart': () => { S.cart = { lines: [], discountUSD: 0, customerId: '' }; render(); },
  'show-cart': () => { S.ui.showCart = true; S.ui.sheetAnim = true; render(); armBack(); },
  'hide-cart': () => { S.ui.showCart = false; render(); },
  discount: () => {
    const t = cartTotals();
    const lim = num(setting('DiscountLimitPct'));
    const v = prompt('Discount — enter a % (e.g. 5%) or an amount in USD (e.g. 2.50)' + (can('POS_DISCOUNT_UNLIMITED') ? '' : '\nMaximum ' + lim + '%'), '');
    if (v === null) return;
    let usd = /%$/.test(v.trim()) ? t.sub * num(v.replace('%', '')) / 100 : num(v);
    if (!can('POS_DISCOUNT_UNLIMITED') && usd > t.sub * lim / 100 + 0.001) { toast('Discount above ' + lim + '% needs a manager', 'bad'); return; }
    S.cart.discountUSD = r2(Math.max(0, usd));
    render();
  },
  'pick-customer': () => { S.ui.custQ = ''; showModal(customerPicker); },
  'back-checkout': () => { if (co) showModal(checkoutModal); else closeModal(); },
  'set-customer': (el) => { S.cart.customerId = el.dataset.id; if (co) showModal(checkoutModal); else { closeModal(); } render(); },
  'new-customer': () => showModal(() => customerForm()),
  'edit-customer': (el) => showModal(() => customerForm(customers().find((c) => c.CustomerID === el.dataset.id))),
  checkout: () => openCheckout(),
  'co-method': (el) => { co.method = el.dataset.m; refreshModal(); },
  'co-quick': (el) => { const i = $('#co-amt'); const cur = num(i.value); i.value = co._quicked ? cur + num(el.dataset.v) : num(el.dataset.v); co._quicked = true; const lv = $('#co-live'); if (lv) lv.innerHTML = coLive(i.value); },
  'co-add': () => {
    const m = payTypes().find((x) => x[0] === co.method);
    const amt = num($('#co-amt').value);
    if (!(amt > 0)) { toast('Enter an amount', 'bad'); return; }
    co.tenders.push({ method: m[0], currency: m[2], amount: amt, reference: $('#co-ref') ? $('#co-ref').value.trim() : '' });
    co._quicked = false;
    refreshModal();
  },
  'co-del': (el) => { co.tenders.splice(+el.dataset.i, 1); refreshModal(); },
  'co-change': (el) => { co.changeCurrency = el.dataset.c; co._chgSet = true; refreshModal(); },
  'co-finish': () => {
    // one tap: if nothing was added yet, the amount typed counts as the payment
    const amtEl = $('#co-amt');
    if (amtEl && coPaid().remainUSD > 0.005) {
      const m = payTypes().find((x) => x[0] === co.method);
      const amt = num(amtEl.value);
      const usd = (m[2] === 'USD' ? amt : amt / rate()) / feeMul(m[0]);
      if (!(amt > 0)) { toast('Enter the amount received', 'bad'); return; }
      if (usd + 0.005 < coPaid().remainUSD) { toast('Not enough — add it as a part payment, then take the rest', 'bad'); return; }
      co.tenders.push({ method: m[0], currency: m[2], amount: amt, reference: $('#co-ref') ? $('#co-ref').value.trim() : '' });
      if (m[2] === 'USD' && usd - coPaid().remainUSD > 0.004 && !co._chgSet) co.changeCurrency = 'LRD';
    }
    finishSale();
  },
  close: () => closeModal(),
  overlay: (el, e) => { if (e.target === el && !co) closeModal(); },
  print: (el) => {
    const r = S.journal.find((x) => x.id === el.dataset.id);
    printDoc(saleDoc(r), setting('ReceiptPaper') || '80mm');
  },
  'toggle-low': () => { S.ui.stockLow = !S.ui.stockLow; render(); },
  intake: () => { lines = [{ productId: (S.snap.products[0] || {}).ProductID, qty: '', unitCost: '' }]; showModal(intakeModal, true); },
  adjust: () => { lines = [{ productId: (S.snap.products[0] || {}).ProductID, qty: '' }]; showModal(adjustModal); },
  'line-add': () => { lines.push({ productId: (S.snap.products[0] || {}).ProductID, qty: '', unitCost: '' }); refreshModal(); },
  'line-del': (el) => { lines.splice(+el.dataset.i, 1); refreshModal(); },
  'transfer-new': (el) => { lines = [{ productId: (S.snap.products[0] || {}).ProductID, qty: '' }]; showModal(() => transferModal(el.dataset.mode)); },
  'transfer-act': (el) => {
    const t = transfers().find((x) => x.TransferID === el.dataset.id);
    const a = el.dataset.a;
    if (a === 'DISPATCH' || a === 'RECEIVE') { showModal(() => transferQtyModal(t, a)); return; }
    if (a === 'CANCEL' && !confirm('Cancel this transfer?')) return;
    enqueue('transferAction', { transferId: t.TransferID, action: a });
    toast(a === 'APPROVE' ? 'Approved' : 'Cancelled', 'ok');
    render();
  },
  'money-tab': (el) => { S.ui.moneyTab = el.dataset.t; render(); },
  collect: (el) => showModal(() => collectModal(customers().find((c) => c.CustomerID === el.dataset.id))),
  'rep-period': (el) => { S.ui.reportPeriod = el.dataset.p; reportCache = null; loadReport(); },
  'rep-load': () => loadReport(),
  'admin-tab': (el) => { S.ui.adminTab = el.dataset.t; S.ui.setupCode = null; render(); if (el.dataset.t === 'shop' && S.session.token && (!S.shopAdmin || S.shopAdmin.store.StoreID !== shopStoreId())) { loadShopAdmin(); return; } if (['users', 'devices', 'products', 'settings'].indexOf(el.dataset.t) >= 0 && !S.admin && S.session.token) loadAdmin(); },
  'admin-load': () => loadAdmin(),
  'store-new': () => showModal(storeForm),
  'order-tab': (el) => { S.ui.orderTab = el.dataset.t; render(); },
  'order-status': (el) => {
    const o = orders().find((x) => x.OrderID === el.dataset.id);
    const s = el.dataset.s;
    if (s === 'CANCELLED' && !confirm('Cancel order ' + o.OrderNo + '?')) return;
    enqueue('orderStatus', { orderId: o.OrderID, status: s });
    toast(o.OrderNo + ': ' + s.toLowerCase(), 'ok'); render();
  },
  'order-ring': (el) => ringUpOrder(orders().find((x) => x.OrderID === el.dataset.id)),
  'shop-load': () => loadShopAdmin(),
  'copy-link': () => { const i = $('#shop-link'); i.select(); try { navigator.clipboard.writeText(i.value); } catch (e) { document.execCommand('copy'); } toast('Link copied', 'ok'); },
  'opt-edit': (el) => showModal(() => optForm(el.dataset.id ? S.shopAdmin.options.find((o) => o.OptionID === el.dataset.id) : null, el.dataset.type)),
  'desc-edit': (el) => showModal(() => descForm(S.shopAdmin.products.find((p) => p.ProductID === el.dataset.id))),
  'online-toggle': async (el) => {
    const p = S.shopAdmin.products.find((x) => x.ProductID === el.dataset.id);
    try { await adminCall('upsertProduct', { productId: p.ProductID, showOnline: el.checked }); p.ShowOnline = el.checked; toast(el.checked ? 'Shown in the shop' : 'Hidden from the shop', 'ok'); }
    catch (e) { el.checked = !el.checked; toast(e.message, 'bad'); }
  },
  'photo-pick': (el) => { S.ui.photoFor = el.dataset.id; const f = $('#photo-file'); f.value = ''; f.click(); },
  'banner-edit': (el) => showModal(() => bannerForm(el.dataset.id ? S.shopAdmin.banners.find((b) => b.BannerID === el.dataset.id) : null)),
  'banner-del': async (el) => {
    if (!confirm('Delete this banner?')) return;
    try { await adminCall('deleteBanner', { bannerId: el.dataset.id }); S.shopAdmin = await adminCall('shopData', { storeId: S.shopAdmin.store.StoreID }); closeModal(); toast('Banner deleted', 'ok'); render(); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'logo-clear': async () => {
    try { const r = await adminCall('updateBrand', { logo: '' }); S.shopAdmin.brand = r.brand; toast('Logo removed', 'ok'); render(); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'store-color': (el) => showModal(() => storeColorModal((S.snap.stores || []).find((x) => x.StoreID === el.dataset.id))),
  'pick-color': (el) => setPickerColor(el.closest('[data-picker]'), el.dataset.c),
  'clear-store-color': async (el) => {
    try { await adminCall('updateStore', { storeId: el.dataset.id, color: '' }); closeModal(); toast('Store now uses the business colour', 'ok'); await sync(false); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'theme-mode': (el) => { try { localStorage.setItem(lsKey('sm-mode'), el.dataset.m); } catch (e) { /* ignore */ } render(); },
  'store-close': async (el) => {
    const reason = prompt('Close ' + storeName(el.dataset.id) + '? Its devices will be blocked; history stays. Reason:');
    if (reason === null) return;
    try {
      let r = await adminCall('closeStore', { storeId: el.dataset.id, reason });
      if (!r.closed && confirm(r.message + '\n\nClose anyway?')) r = await adminCall('closeStore', { storeId: el.dataset.id, reason, force: true });
      if (r.closed) { toast('Store closed', 'ok'); await sync(false); }
    } catch (e) { toast(e.message, 'bad'); }
  },
  'store-reopen': async (el) => { try { await adminCall('reopenStore', { storeId: el.dataset.id }); toast('Store reopened', 'ok'); await sync(false); } catch (e) { toast(e.message, 'bad'); } },
  'user-edit': (el) => showModal(() => userForm((S.admin.users || []).find((u) => u.UserID === el.dataset.id)), true),
  'device-status': async (el) => {
    if (el.dataset.s === 'BLOCKED' && !confirm('Block this device? It stops working at once and must get a new setup code to be used again.')) return;
    try { await adminCall('setDeviceStatus', { targetDeviceId: el.dataset.id, status: el.dataset.s }); S.admin = await adminCall('adminData', {}); render(); toast(el.dataset.s === 'BLOCKED' ? 'Device blocked' : 'Device unblocked', 'ok'); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'product-edit': (el) => showModal(() => productForm((S.admin.products || []).find((p) => p.ProductID === el.dataset.id)), true),
  'store-price': (el) => showModal(() => storePriceForm((S.admin.products || []).find((p) => p.ProductID === el.dataset.id))),
  retry: (el) => { const q = S.queue.find((x) => x.rec.id === el.dataset.id); q.status = 'pending'; q.error = ''; persist.queue(); sync(true); },
  discard: (el) => { if (!confirm('Discard this record? It will not reach the server.')) return; S.queue = S.queue.filter((x) => x.rec.id !== el.dataset.id); persist.queue(); render(); }
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const fn = ACT[el.dataset.act];
  if (fn) { if (el.tagName === 'BUTTON' && el.type !== 'submit') e.preventDefault(); const res = fn(el, e); if (res && typeof res.then === 'function' && el.tagName === 'BUTTON') busyBtn(el, res); }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  const k = el.dataset && el.dataset.input;
  if (!k) return;
  if (k === 'pos-search') { S.ui.q = el.value; $('#pos-grid').innerHTML = posGrid(); }
  if (k === 'cnt') { countInput(el); return; }
  if (k === 'cnt-q') { S.ui.cntQ = el.value; render(); return; }
  if (k === 'cnt-cat') { S.ui.cntCat = el.value; render(); return; }
  if (k === 'stock-cat') { S.ui.stockCat = el.value; render(); return; }
  if (k === 'stock-q') { S.ui.stockQ = el.value; const pos = el.selectionStart; render(); const n = $('#stock-q'); n.focus(); n.setSelectionRange(pos, pos); }
  if (k === 'cust-q') { S.ui.custQ = el.value; refreshModal(); const n = $('#cust-q'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }
  if (k === 'custlist-q') { S.ui.custListQ = el.value; render(); }
  if (k === 'm-q') { S.ui.mQ = el.value; render(); }
  if (k === 'm-type') { S.ui.mType = el.value; render(); }
  if (k === 'm-cat') { S.ui.mCat = el.value; render(); }
  if (k === 'con-q') { S.ui.conQ = el.value; const pos = el.selectionStart; render(); const n = $('#con-q'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } }
  if (k === 'con-recalc') {
    const e = readConForm();
    const sub = e.items.reduce((s, l) => s + num(l.qty) * num(l.price), 0); const tot = Math.max(0, sub - num(e.discount));
    $$('.conl-t').forEach((b, i) => { b.textContent = fmtCur(num(e.items[i].qty) * num(e.items[i].price), e.currency); });
    const sm = $('#con-sum'); if (sm) sm.innerHTML = `<div><span>Subtotal</span><span class="num">${fmtCur(sub, e.currency)}</span></div><div><b>Total</b><b class="num">${fmtCur(tot, e.currency)}</b></div><div class="muted"><span>Deposit</span><span class="num">${fmtCur(tot * num(e.depositPct) / 100, e.currency)}</span></div>`;
  }
  if (k === 'con-cust') {
    const c = customers().find((x) => x.Name.toLowerCase() === el.value.trim().toLowerCase()); const f = el.form;
    if (c && f) { if (!f.customerPhone.value) f.customerPhone.value = c.Phone || ''; if (!f.customerEmail.value) f.customerEmail.value = c.Email || ''; if (!f.customerAddress.value) f.customerAddress.value = c.Address || ''; }
  }
  if (k === 'shop-q') { S.ui.shopQ = el.value; const pos = el.selectionStart; render(); const n = $('#shop-q'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } }
  if (k === 'line') { lines[+el.dataset.i][el.dataset.f] = el.value; }
  if (k === 'co-amt') { const lv = $('#co-live'); if (lv) lv.innerHTML = coLive(el.value); }
  if (k === 'color-custom') setPickerColor(el.closest('[data-picker]'), el.value);
  if (k === 'color-hex') { let v = el.value.trim(); if (v && v[0] !== '#') v = '#' + v; if (/^#[0-9a-f]{6}$/i.test(v)) setPickerColor(el.closest('[data-picker]'), v); }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  const k = el.dataset && el.dataset.input;
  if (k === 'qty') {
    const l = S.cart.lines[+el.dataset.i];
    let v = r2(el.value);
    if (l.pieceYards) v = r2(Math.round(v) * l.pieceYards);
    if (v > l.qty && !stockOk(l, v)) v = Math.max(l.qty, Math.floor(stockLeft(l) / l.step) * l.step);
    if (l.pieceYards) v = r2(Math.floor(v / l.pieceYards + 1e-9) * l.pieceYards);
    if (v <= 0) S.cart.lines.splice(+el.dataset.i, 1); else l.qty = v;
    render();
  }
  if (k === 'co-amt') { const lv = $('#co-live'); if (lv) lv.innerHTML = coLive(el.value); }
  if (k === 'color-custom') setPickerColor(el.closest('[data-picker]'), el.value);
  if (k === 'color-hex') { let v = el.value.trim(); if (v && v[0] !== '#') v = '#' + v; if (/^#[0-9a-f]{6}$/i.test(v)) setPickerColor(el.closest('[data-picker]'), v); }
  if ((el.id === 'np-gallery' || el.id === 'np-camera') && el.files && el.files[0]) npPhotoChosen(el.files[0]);
  if (el.id === 'np-multi' && el.files && el.files.length) npPhotosToRows(el.files);
  if (el.id === 'pd-more' && el.files && el.files.length) pdMoreChosen(el.files);
  if ((el.id === 'pd-gallery' || el.id === 'pd-camera') && el.files && el.files[0]) pdPhotoChosen(el.files[0]);
  if (el.id === 'photo-file' && el.files && el.files[0]) {
    const target = String(S.ui.photoFor || '');
    const more = target.indexOf('more:') === 0 ? target.slice(5) : '';
    const pid = target === 'logo' || target === 'banner' || more ? '' : target;
    toast('Uploading photo…');
    resizeImage(el.files[0], target === 'banner' ? 1600 : 800)
      .then((dataUrl) => adminCall('uploadImage', { productId: pid, dataUrl, name: target === 'logo' ? 'logo' : target === 'banner' ? 'banner' : ((productById(pid || more) || {}).Name || 'photo') }))
      .then(async (r) => {
        if (target === 'logo') { const b = await adminCall('updateBrand', { logo: r.url }); S.shopAdmin.brand = b.brand; render(); }
        else if (target === 'banner') { const i = $('.modal [name=imageUrl]'); if (i) i.value = r.url; }
        else if (more) { const t = $('.modal [name=moreImages]'); if (t) t.value = (t.value.trim() ? t.value.trim() + '\n' : '') + r.url; }
        else { const p = S.shopAdmin.products.find((x) => x.ProductID === pid); if (p) p.ImageURL = r.url; render(); }
        toast(more ? 'Photo added — press Save' : target === 'banner' ? 'Photo added — press Save' : 'Photo saved', 'ok');
      })
      .catch((e) => toast(e.message, 'bad'));
  }
  if (k === 'shop-store') { S.ui.shopStore = el.value; S.shopAdmin = null; loadShopAdmin(); }
  if (k === 'rep-store') { S.ui.reportStore = el.value; reportCache = null; loadReport(); }
  if (k === 'line') { lines[+el.dataset.i][el.dataset.f] = el.value; }
});

document.addEventListener('keydown', (e) => {
  if (!S.session && loginUser && /^[0-9]$/.test(e.key)) { if (pinEntry.length < 8) pinEntry += e.key; render(); }
  else if (!S.session && loginUser && e.key === 'Enter' && pinEntry.length >= 4) doLogin();
  else if (!S.session && loginUser && e.key === 'Backspace') { pinEntry = pinEntry.slice(0, -1); render(); }
});

const FORMS = {
  register: async (f) => {
    const url = GAS ? 'apps-script' : f.url.value.trim();
    try { localStorage.setItem(lsKey('sm-url'), url); } catch (e) { /* storage may be blocked */ }
    try {
      const r = await api('registerDevice', { setupCode: f.code.value.trim().toUpperCase(), deviceName: f.name.value.trim() }, { url });
      S.cfg = { url, deviceId: r.deviceId, deviceKey: r.deviceKey, deviceName: f.name.value.trim() };
      await KV.set('cfg', S.cfg);
      S.snap = await api('pull');
      await persist.snap();
      toast('Device connected to ' + r.store.Name, 'ok');
      render();
    } catch (e) { toast(e.message, 'bad'); }
  },
  customer: (f) => {
    const id = f.dataset.id;
    const data = { name: f.name.value.trim(), phone: f.phone.value.trim(), notes: f.notes.value.trim(), email: f.email.value.trim() };
    if (can('CUSTOMER_MANAGE') && f.limit.value !== '') data.creditLimitUSD = num(f.limit.value);
    if (id) { data.customerId = id; enqueue('customer', data); }
    else { const rec = enqueue('customer', data); if (modalFn === customerPicker || co || S.view === 'pos') S.cart.customerId = rec.id; }
    toast('Customer saved', 'ok');
    if (co) showModal(checkoutModal); else closeModal();
    render();
  },
  intake: (f) => {
    const items = lines.filter((l) => l.productId && num(l.qty) > 0).map((l) => ({ productId: l.productId, qty: num(l.qty), unitCost: num(l.unitCost) }));
    if (!items.length) { toast('Add at least one item with a quantity', 'bad'); return; }
    enqueue('stockIntake', { supplierId: f.supplierId.value || undefined, invoiceNo: f.invoiceNo.value.trim(), currency: f.currency.value, items, paidAmount: num(f.paid.value) });
    closeModal(); toast('Stock received', 'ok'); render();
  },
  adjust: (f) => {
    const items = lines.filter((l) => l.productId && num(l.qty) !== 0).map((l) => ({ productId: l.productId, qty: num(l.qty) }));
    if (!items.length) { toast('Enter a quantity change', 'bad'); return; }
    enqueue('stockAdjust', { reason: f.reason.value, items });
    closeModal(); toast('Adjustment saved', 'ok'); render();
  },
  transfer: (f) => {
    const mode = f.dataset.mode;
    const items = lines.filter((l) => l.productId && num(l.qty) > 0).map((l) => ({ productId: l.productId, qty: num(l.qty) }));
    if (!items.length) { toast('Add at least one item', 'bad'); return; }
    if (mode === 'SEND') {
      const stock = stockMap();
      const short = items.find((i) => num(i.qty) > (stock[i.productId] || 0));
      if (short && !confirm('You are sending more ' + productById(short.productId).Name + ' than the system shows in stock. Continue?')) return;
    }
    const me = store().StoreID;
    enqueue('transfer', { mode, fromStoreId: mode === 'SEND' ? me : f.other.value, toStoreId: mode === 'SEND' ? f.other.value : me, items, note: f.note.value.trim() });
    closeModal(); toast(mode === 'SEND' ? 'Stock sent' : 'Request sent', 'ok'); render();
  },
  'transfer-qty': (f) => {
    const t = transfers().find((x) => x.TransferID === f.dataset.id);
    const items = t.items.map((i) => ({ productId: i.ProductID, qty: num(f['q-' + i.ProductID].value) }));
    const rec = enqueue('transferAction', { transferId: t.TransferID, action: f.dataset.a, items });
    rec._items = items; // used for the local stock view until the next pull
    const q = S.queue.find((x) => x.rec.id === rec.id); if (q) q.rec._items = items;
    persist.queue();
    closeModal(); toast(f.dataset.a === 'DISPATCH' ? 'Dispatched' : 'Received', 'ok'); render();
  },
  money: (f) => {
    const t = f.dataset.t;
    const amt = num(f.amount.value);
    if (!(amt > 0)) { toast('Enter an amount', 'bad'); return; }
    const data = { category: f.category.value, description: f.description.value.trim(), currency: f.currency.value, amount: amt };
    const pot = f.querySelector('input[name=pot]:checked'); if (pot && pot.value !== 'cash') data.pot = pot.value;
    if (t === 'expense') data.paidTo = f.party.value.trim(); else data.receivedFrom = f.party.value.trim();
    enqueue(t, data);
    toast((t === 'expense' ? 'Expense' : 'Income') + ' saved', 'ok');
    if (modalFn === moneyNewModal) closeModal();
    render();
  },
  collect: (f) => {
    const amt = num(f.amount.value);
    if (!(amt > 0)) { toast('Enter an amount', 'bad'); return; }
    let currency = f.currency.value;
    if (f.method.value === 'USD_CASH') currency = 'USD';
    if (f.method.value === 'LRD_CASH') currency = 'LRD';
    enqueue('customerPayment', { customerId: f.dataset.id, method: f.method.value, currency, amount: amt });
    closeModal(); toast('Payment recorded', 'ok'); render();
  },
  'shift-open': (f) => {
    const rec = enqueue('shift', { action: 'OPEN', cashUSD: num(f.usd.value), cashLRD: num(f.lrd.value) });
    S.shift = { shiftId: rec.id, openedAt: rec.timestamp, userId: rec.userId, openingUSD: num(f.usd.value), openingLRD: num(f.lrd.value) };
    persist.misc(); render();
  },
  'shift-close': (f) => {
    const e = shiftExpected();
    const cu = num(f.usd.value), cl = num(f.lrd.value);
    enqueue('shift', { action: 'CLOSE', shiftId: S.shift.shiftId, cashUSD: cu, cashLRD: cl,
      note: (f.note.value.trim() ? f.note.value.trim() + ' | ' : '') + 'expected USD ' + r2(e.usd) + ', LRD ' + Math.round(e.lrd) });
    alert('Shift closed.\n\nUSD: counted ' + fmtUSD(cu) + ', expected ' + fmtUSD(e.usd) + ' → difference ' + fmtUSD(cu - e.usd) +
      '\nLRD: counted ' + fmtLRD(cl) + ', expected ' + fmtLRD(e.lrd) + ' → difference ' + fmtLRD(cl - e.lrd));
    S.shift = null; persist.misc(); render();
  },
  rate: async (f) => {
    try {
      const body = { rate: num(f.rate.value) };
      if (f.dataset.scope === 'store') body.storeId = store().StoreID;
      await adminCall('setRate', body);
      toast('Rate updated', 'ok');
      await sync(false);
    } catch (e) { toast(e.message, 'bad'); }
  },
  store: async (f) => {
    try {
      const body = { name: f.name.value.trim(), type: f.type.value, address: f.address.value.trim(), phone: f.phone.value.trim() };
      const col = f.querySelector('input[name=color]'); if (col && col.value) body.color = col.value;
      if (f.rate && f.rate.value) body.rate = num(f.rate.value);
      const r = await adminCall('createStore', body);
      closeModal(); toast('Created ' + r.store.Code + ' ' + r.store.Name, 'ok');
      await sync(false);
    } catch (e) { toast(e.message, 'bad'); }
  },
  user: async (f) => {
    const body = { fullName: f.fullName.value.trim(), username: f.username.value.trim().toLowerCase(), roleId: f.roleId.value, phone: f.phone.value.trim(), status: f.status.value };
    if (f.dataset.id) body.userId = f.dataset.id;
    if (f.pin.value) body.pin = f.pin.value;
    body.storeIds = f.allStores && f.allStores.checked ? 'ALL' : Array.from(f.querySelectorAll('input[name=store]:checked')).map((x) => x.value);
    body.extraPermissions = Array.from(f.querySelectorAll('input[name=extra]:checked')).map((x) => x.value);
    try {
      await adminCall('upsertUser', body);
      S.admin = await adminCall('adminData', {});
      closeModal(); toast('User saved', 'ok'); render(); sync(false);
    } catch (e) { toast(e.message, 'bad'); }
  },
  'pin-change': async (f) => {
    const kind = f.dataset.kind;
    const btn = f.querySelector('button[type=submit]');
    try {
      if (kind !== 'selling-off' && f.pin1.value !== f.pin2.value) throw new Error('The two new PINs are not the same');
      btn.disabled = true;
      if (kind === 'login') {
        await adminCall('changeMyPin', { currentPin: f.current.value, newPin: f.pin1.value });
        S.session.mustChangePin = false;
        toast('Your PIN is changed', 'ok');
      } else {
        const r = await adminCall('setOfflinePin', { currentPin: f.current.value, offlinePin: kind === 'selling-off' ? '' : f.pin1.value });
        S.session.hasOfflinePin = !!r.hasOfflinePin;
        toast(r.hasOfflinePin ? 'Selling PIN saved — it works on this store\'s devices after their next sync' : 'Selling PIN removed', 'ok');
      }
      await persist.session();
      closeModal(); render(); sync(false);
    } catch (e) { btn.disabled = false; toast(e.message, 'bad'); }
  },
  'setup-code': async (f) => {
    try { const r = await adminCall('createSetupCode', { storeId: f.storeId.value }); S.ui.setupCode = { code: r.setupCode, storeId: r.storeId }; render(); }
    catch (e) { toast(e.message, 'bad'); }
  },
  product: async (f) => {
    const body = { name: f.name.value.trim(), category: f.category.value, unit: f.unit.value.trim(), priceCurrency: f.priceCurrency.value,
      sellingPrice: num(f.sellingPrice.value), sku: f.sku.value.trim(), barcode: f.barcode.value.trim(), reorderLevel: num(f.reorderLevel.value), status: f.status.value };
    if (f.costPrice && f.costPrice.value !== '') body.costPrice = num(f.costPrice.value);
    if (f.colour) { body.colour = f.colour.value.trim(); body.size = f.size.value.trim(); }
    if (f.pieceYards) { body.pieceYards = f.pieceYards.value === '' ? '' : num(f.pieceYards.value); body.piecePrice = f.piecePrice.value === '' ? '' : num(f.piecePrice.value); }
    if (f.dataset.id) body.productId = f.dataset.id;
    try { await adminCall('upsertProduct', body); S.admin = await adminCall('adminData', {}); closeModal(); toast('Product saved', 'ok'); render(); sync(false); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'shop-settings': async (f) => {
    try {
      const r = await adminCall('updateShop', { storeId: S.shopAdmin.store.StoreID, onlineShop: f.onlineShop.checked, whatsapp: f.whatsapp.value.trim(),
        shopMessage: f.shopMessage.value.trim(), address: f.address.value.trim(), hours: f.hours.value.trim() });
      S.shopAdmin.store = r.store; toast('Online shop saved', 'ok'); render(); sync(false);
    } catch (e) { toast(e.message, 'bad'); }
  },
  opt: async (f) => {
    const body = { storeId: S.shopAdmin.store.StoreID, type: f.dataset.type, name: f.name.value.trim(), details: f.details.value.trim(), active: f.active.checked };
    if (f.dataset.id) body.optionId = f.dataset.id;
    if (f.fee) { body.fee = num(f.fee.value); body.currency = f.currency.value; }
    try { await adminCall('upsertOnlineOption', body); S.shopAdmin = await adminCall('shopData', { storeId: S.shopAdmin.store.StoreID }); closeModal(); toast('Saved', 'ok'); render(); }
    catch (e) { toast(e.message, 'bad'); }
  },
  desc: async (f) => {
    const p = S.shopAdmin.products.find((x) => x.ProductID === f.dataset.id);
    const body = { productId: p.ProductID, description: f.description.value.trim(), imageUrl: f.imageUrl.value.trim(),
      moreImages: f.moreImages.value, onlineTag: f.onlineTag.value, personalise: f.personalise.checked, leadDays: f.leadDays.value === '' ? '' : num(f.leadDays.value) };
    if (f.salePrice) {
      body.salePrice = f.salePrice.value === '' ? '' : num(f.salePrice.value);
      if (body.salePrice !== '' && body.salePrice >= num(p.SellingPrice)) { toast('The sale price must be lower than the normal price', 'bad'); return; }
    }
    try {
      await adminCall('upsertProduct', body);
      S.shopAdmin = await adminCall('shopData', { storeId: S.shopAdmin.store.StoreID }); closeModal(); toast('Saved', 'ok'); render();
      if (body.salePrice !== undefined) sync(false);
    } catch (e) { toast(e.message, 'bad'); }
  },
  brand: async (f) => {
    try {
      const r = await adminCall('updateBrand', { tagline: f.tagline.value.trim(), announcement: f.announcement.value.trim(),
        facebook: f.facebook.value.trim(), instagram: f.instagram.value.trim(), tiktok: f.tiktok.value.trim() });
      S.shopAdmin.brand = r.brand; toast('Shop look saved', 'ok'); render();
    } catch (e) { toast(e.message, 'bad'); }
  },
  banner: async (f) => {
    const body = { title: f.title.value.trim(), text: f.text.value.trim(), buttonText: f.buttonText.value.trim(), link: f.link.value,
      imageUrl: f.imageUrl.value.trim(), sortOrder: f.sortOrder.value, active: f.active.checked, storeId: f.allShops.checked ? '' : S.shopAdmin.store.StoreID };
    if (f.dataset.id) body.bannerId = f.dataset.id;
    try { await adminCall('upsertBanner', body); S.shopAdmin = await adminCall('shopData', { storeId: S.shopAdmin.store.StoreID }); closeModal(); toast('Banner saved', 'ok'); render(); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'store-color': async (f) => {
    const c = f.querySelector('input[name=color]').value;
    if (!c) { toast('Pick a colour', 'bad'); return; }
    try { await adminCall('updateStore', { storeId: f.dataset.id, color: c }); closeModal(); toast('Colour saved', 'ok'); await sync(false); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'store-price': async (f) => {
    const body = { storeId: store().StoreID, productId: f.dataset.id, sells: f.sells.checked, priceCurrency: f.priceCurrency.value };
    if (f.sellingPrice.value !== '') body.sellingPrice = num(f.sellingPrice.value);
    try { await adminCall('setStorePrice', body); closeModal(); toast('Store price saved', 'ok'); sync(false); }
    catch (e) { toast(e.message, 'bad'); }
  },
  settings: async (f) => {
    const changes = {};
    (S.admin.settings || []).forEach((s) => {
      const el = f.querySelector('[name="' + s.Key + '"]');
      if (!el || el.disabled) return;
      const v = el.type === 'checkbox' ? el.checked : (typeof s.Value === 'number' ? num(el.value) : el.value);
      if (v !== s.Value) changes[s.Key] = v;
    });
    if (!Object.keys(changes).length) { toast('Nothing changed'); return; }
    try { const r = await adminCall('updateSettings', { settings: changes }); S.admin.settings = r.settings.map((x) => Object.assign({}, (S.admin.settings || []).find((y) => y.Key === x.Key), x)); toast('Settings saved', 'ok'); await sync(false); }
    catch (e) { toast(e.message, 'bad'); }
  }
};

document.addEventListener('submit', (e) => {
  const f = e.target;
  const k = f.dataset && f.dataset.form;
  if (!k || !FORMS[k]) return;
  e.preventDefault();
  const btn = f.querySelector('[type=submit]');
  if (btn) btn.disabled = true;
  const html = btn ? btn.innerHTML : '';
  let busyOn = false;
  const bt = btn ? setTimeout(() => { if (document.body.contains(btn)) { busyOn = true; btn.classList.add('is-busy'); btn.innerHTML = '<span class="spin"></span> Saving…'; } }, 150) : 0;
  Promise.resolve(FORMS[k](f)).finally(() => { clearTimeout(bt); if (btn && document.body.contains(btn)) { btn.disabled = false; if (busyOn) { btn.classList.remove('is-busy'); btn.innerHTML = html; } } });
});


/* =====================================================================
 * Documents: receipts, quotations, invoices, payment receipts
 * One renderer for screen preview, printing (A4 or 58/80 mm slip), PDF and e-mail.
 * ===================================================================== */
ICONS.file = '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>';
ICONS.mail = '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>';
ICONS.share = '<circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8.2 10.8 7.6-4.4M8.2 13.2l7.6 4.4"/>';
ICONS.download = '<path d="M12 3v12M7 10l5 5 5-5M4 20h16"/>';
ICONS.receipt = '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6M9 16h3"/>';

const PAPERS = [['A4', 'A4 page'], ['80mm', '80 mm slip'], ['58mm', '58 mm slip']];
const PAY_LABEL = { USD_CASH: 'USD cash', LRD_CASH: 'LRD cash', MOMO_MTN: 'MTN MoMo', MOMO_ORANGE: 'Orange Money', CREDIT: 'On credit', BANK: 'Bank transfer' };
const fmtDay = (d) => { const x = new Date(d); return isNaN(x) ? '' : x.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); };
const storeById = (id) => (S.snap.stores || []).find((x) => x.StoreID === id) || store();

function docBrand(storeId) {
  const st = storeById(storeId || store().StoreID);
  return { biz: setting('BusinessName') || st.Name, logo: setting('ShopLogoURL') || '', tagline: setting('ShopTagline') || '',
    color: /^#[0-9a-f]{6}$/i.test(st.Color || '') ? st.Color : (setting('ThemeColor') || '#0F766E'),
    store: st.Name, address: st.Address || '', phone: st.Phone || '', whatsapp: st.WhatsApp ? '+' + st.WhatsApp : '' };
}

const DOC_CSS = (c) => `
.sdoc{font-family:Arial,Helvetica,sans-serif;color:#222;font-size:12px;line-height:1.45;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.sdoc *{box-sizing:border-box}
.sdoc table{border-collapse:collapse;width:100%}
.sdoc td,.sdoc th{border:0;background:none}
.sdoc.a4{width:100%;max-width:720px;margin:0 auto;padding:0}
.sdoc.a4 table{table-layout:fixed}
.sdoc.a4 td,.sdoc.a4 th{word-wrap:break-word;overflow-wrap:anywhere}
.docprev .sdoc.a4{padding:18px 16px}
.sdoc .hd td{vertical-align:top}
.sdoc .logo{max-height:64px;max-width:240px;display:block;margin-bottom:6px}
.sdoc .biz{font-size:19px;font-weight:bold;color:${c}}
.sdoc .muted{color:#666}
.sdoc .kind{font-size:24px;font-weight:bold;color:${c};text-align:right;letter-spacing:1px}
.sdoc .meta{margin-left:auto;width:100%}
.sdoc .meta td{padding:2px 0 2px 8px;text-align:right}
.sdoc .meta td.k{color:#666}
.sdoc .bar{height:4px;background:${c};margin:16px 0 14px}
.sdoc .to td{vertical-align:top;padding-bottom:12px}
.sdoc .lbl{font-size:10px;text-transform:uppercase;letter-spacing:1px;color:#888;margin-bottom:3px}
.sdoc .job{font-size:15px;font-weight:bold;margin:2px 0 12px}
.sdoc .items th{background:${c};color:#fff;text-align:left;padding:7px 6px;font-size:10.5px;text-transform:uppercase;letter-spacing:.5px}
.sdoc .items td{padding:7px 6px;border-bottom:1px solid #e6e6e6;vertical-align:top}
.sdoc .num{text-align:right}
.sdoc .items th.num{text-align:right}
.sdoc .tot{width:55%;margin:12px 0 0 45%}
.sdoc .tot td{padding:4px 6px}
.sdoc .tot td.num{width:48%}
.sdoc .tot tr.big td{font-size:15px;font-weight:bold;border-top:2px solid #222;padding-top:8px}
.sdoc .tot tr.hl td{color:${c};font-weight:bold}
.sdoc .box{background:#f5f5f5;padding:10px 12px;border-radius:6px;margin-top:14px;white-space:pre-line}
.sdoc .stamp{border:3px solid #15803d;color:#15803d;font-weight:bold;font-size:20px;padding:3px 14px;display:inline-block;transform:rotate(-8deg);letter-spacing:2px}
.sdoc .stamp.bad{border-color:#b91c1c;color:#b91c1c}
.sdoc .foot{text-align:center;color:#666;margin-top:26px;font-size:11px;border-top:1px solid #eee;padding-top:10px}
.sdoc.slip{font-family:"Courier New",ui-monospace,Menlo,monospace;font-size:12px;margin:0 auto;padding:6px 2px;color:#000}
.sdoc.w80{width:72mm}.sdoc.w58{width:50mm;font-size:10.5px}
.sdoc.slip .c{text-align:center}
.sdoc.slip .logo{max-height:46px;max-width:90%;margin:0 auto 4px}
.sdoc.slip hr{border:0;border-top:1px dashed #555;margin:6px 0}
.sdoc.slip .l td{padding:1px 0;vertical-align:top}
.sdoc.slip .b{font-weight:bold}
.sdoc.slip .big{font-size:1.15em;font-weight:bold}
`;

/* ---------- document models ---------- */
const isVoid = (r) => r && (r.status === 'VOID' || r.status === 'VOIDED');
function saleDoc(r) {
  const rt = num(r.rate) || rate();
  let sub = 0;
  const lines = (r.items || []).map((i, k) => {
    const p = productById(i.productId) || {};
    sub += toUSDAt(i.unitPrice * i.qty, i.priceCurrency, rt);
    if (num(i.pieces) > 0 && num(i.pieceYards) > 0) {
      return { desc: (r._names && r._names[k]) || pname(p) + ' — full piece', qty: num(i.pieces), unit: 'piece', price: i.unitPrice * num(i.pieceYards), cur: i.priceCurrency, total: i.unitPrice * i.qty };
    }
    return { desc: i.name || (r._names && r._names[k]) || pname(p) || i.productId, qty: i.qty, unit: p.Unit || '', price: i.unitPrice, cur: i.priceCurrency, total: i.unitPrice * i.qty };
  });
  const total = sub - num(r.discountUSD);
  const grand = grandOf(r, total);
  const paid = (r.payments || []).reduce((s, p) => s + toUSDAt(p.amount, p.currency, rt), 0);
  const changeUSD = Math.max(0, paid - grand);
  const cust = r.customerName ? { name: r.customerName, phone: r.customerPhone, email: r.customerEmail }
    : (r.customerId ? (() => { const c = customers().find((x) => x.CustomerID === r.customerId); return c ? { name: c.Name, phone: c.Phone, email: c.Email } : null; })() : null);
  const st = storeById(r.storeId || store().StoreID);
  const totals = [];
  if (num(r.discountUSD)) totals.push(['Discount', '−' + fmtUSD(r.discountUSD)]);
  taxFeeLines(r, total).forEach((x) => totals.push(x));
  totals.push(['TOTAL ' + curName('USD'), fmtUSD(grand), 'big']);
  if (curTwo()) totals.push(['TOTAL ' + curName('LRD'), fmtLRD(grand * rt), 'hl'], ['Rate', rateText(rt)]);
  if (taxCfg().on && taxCfg().tin) totals.push(['TIN', taxCfg().tin]);
  const pays = (r.payments || []).map((p) => [payLabel(p.method) + (p.reference ? ' · ref. ' + p.reference : ''), fmtCur(p.amount, p.currency)]);
  if (r.discountReason && num(r.discountUSD)) totals.splice(1, 0, ['Discount reason', r.discountReason]);
  if (changeUSD > 0.004) pays.push(['Change', r.changeCurrency === 'USD' ? fmtUSD(changeUSD) : fmtLRD(changeUSD * rt)]);
  return { kind: 'RECEIPT', no: r.receiptNo, storeId: st.StoreID, date: r.timestamp, filename: 'Receipt-' + r.receiptNo,
    meta: [['Date', fmtDate(r.timestamp)], ['Served by', userName(r.userId)]], to: cust, lines, totals, pays,
    saleId: r.id, stamp: isVoid(r) ? 'VOID' : '', footer: st.ReceiptFooter || setting('DocFooter') || 'Thank you!',
    header: st.ReceiptHeader || '', paperDefault: setting('ReceiptPaper') || '80mm',
    summary: 'Receipt ' + r.receiptNo + ' — total ' + fmtBoth(grand, grand * rt) };
}

function contractDoc(c, kind) {
  const inv = kind === 'INVOICE';
  const cur = c.Currency;
  const totals = [['Subtotal', fmtCur(c.Subtotal, cur)]];
  if (num(c.Discount)) totals.push(['Discount', '−' + fmtCur(c.Discount, cur)]);
  totals.push(['TOTAL', fmtCur(c.Total, cur), 'big']);
  if (inv) {
    if (num(c.Paid)) totals.push(['Paid so far', fmtCur(c.Paid, cur)]);
    totals.push(['BALANCE DUE', fmtCur(c.Balance, cur), 'hl']);
    if (num(c.DepositPct) && !num(c.Paid)) totals.push(['Deposit to start (' + num(c.DepositPct) + '%)', fmtCur(c.DepositDue, cur), 'hl']);
  } else if (num(c.DepositPct)) totals.push(['Deposit to start (' + num(c.DepositPct) + '%)', fmtCur(c.DepositDue, cur), 'hl']);
  const no = inv ? c.InvoiceNo : c.QuoteNo;
  const meta = inv
    ? [['Invoice no.', no], ['Date', fmtDay(c.InvoiceDate)], ['Due', fmtDay(c.DueDate)], ['Quotation', c.QuoteNo]]
    : [['Quotation no.', no], ['Date', fmtDay(c.QuoteDate)], ['Valid until', fmtDay(c.ValidUntil)]];
  const pays = inv ? (c.Payments || []).filter((p) => p.Status !== 'VOID').map((p) => [fmtDay(p.Timestamp) + ' · ' + payLabel(p.Method) + ' · ' + p.ReceiptNo, fmtCur(p.Amount, p.Currency)]) : [];
  const b = docBrand(c.StoreID);
  return { kind: inv ? 'INVOICE' : 'QUOTATION', no, storeId: c.StoreID, date: inv ? c.InvoiceDate : c.QuoteDate, filename: (inv ? 'Invoice-' : 'Quotation-') + no,
    meta, to: { name: c.CustomerName, phone: c.CustomerPhone, email: c.CustomerEmail, address: c.CustomerAddress }, job: c.Title,
    lines: c.Items.map((l) => ({ desc: l.desc, qty: l.qty, unit: l.unit, price: l.price, cur, total: l.total })), totals, pays,
    notes: c.Notes, terms: c.Terms, payInfo: inv || num(c.DepositPct) ? setting('DocPaymentInfo') : '',
    stamp: c.Status === 'PAID' && inv ? 'PAID' : c.Status === 'CANCELLED' ? 'CANCELLED' : '',
    footer: setting('DocFooter') || 'Thank you for your business!', paperDefault: 'A4', email: c.CustomerEmail, phone: c.CustomerPhone,
    summary: (inv ? 'Invoice ' : 'Quotation ') + no + ' — ' + c.Title + ': total ' + fmtCur(c.Total, cur) +
      (inv ? ', balance ' + fmtCur(c.Balance, cur) + ', due ' + fmtDay(c.DueDate) : (num(c.DepositPct) ? ', deposit ' + fmtCur(c.DepositDue, cur) : '') + ', valid until ' + fmtDay(c.ValidUntil)),
    subject: (inv ? 'Invoice ' : 'Quotation ') + no + ' from ' + b.biz };
}

function paymentDoc(c, p) {
  const cur = c.Currency;
  const after = (c.Payments || []).filter((x) => x.Status !== 'VOID' && x.Timestamp <= p.Timestamp).reduce((s, x) => s + num(x.AmountInContract), 0);
  const bal = Math.max(0, num(c.Total) - after);
  const b = docBrand(c.StoreID);
  return { kind: 'PAYMENT RECEIPT', no: p.ReceiptNo, storeId: c.StoreID, date: p.Timestamp, filename: 'Receipt-' + p.ReceiptNo,
    meta: [['Receipt no.', p.ReceiptNo], ['Date', fmtDay(p.Timestamp)], ['For invoice', c.InvoiceNo]],
    to: { name: c.CustomerName, phone: c.CustomerPhone, email: c.CustomerEmail, address: c.CustomerAddress }, job: c.Title,
    lines: [{ desc: 'Payment received — ' + payLabel(p.Method) + (p.Reference ? ' (ref. ' + p.Reference + ')' : ''), qty: 1, unit: '', price: p.Amount, cur: p.Currency, total: p.Amount }],
    totals: [['Amount received', fmtCur(p.Amount, p.Currency), 'big'], ...(p.Currency !== cur ? [['Counted as', fmtCur(p.AmountInContract, cur)]] : []),
      ['Invoice total', fmtCur(c.Total, cur)], ['Paid to date', fmtCur(after, cur)], ['Balance', fmtCur(bal, cur), 'hl']],
    pays: [], stamp: p.Status === 'VOID' ? 'VOID' : (bal <= 0.01 ? 'PAID' : ''), footer: setting('DocFooter') || 'Thank you!',
    paperDefault: 'A4', email: c.CustomerEmail, phone: c.CustomerPhone,
    summary: 'Payment receipt ' + p.ReceiptNo + ': received ' + fmtCur(p.Amount, p.Currency) + ' for ' + c.InvoiceNo + '. Balance ' + fmtCur(bal, cur),
    subject: 'Payment receipt ' + p.ReceiptNo + ' from ' + b.biz };
}

/* ---------- rendering ---------- */
function docBody(d, paper) {
  const b = docBrand(d.storeId);
  const slip = paper !== 'A4';
  const stamp = d.stamp ? `<span class="stamp ${d.stamp === 'PAID' ? '' : 'bad'}">${esc(d.stamp)}</span>` : '';
  if (slip) {
    const w = paper === '58mm' ? 'w58' : 'w80';
    const row = (a, v, cls) => `<tr class="l ${cls || ''}"><td>${a}</td><td style="text-align:right">${v}</td></tr>`;
    return `<div class="sdoc slip ${w}">
      <div class="c">${b.logo ? `<img class="logo" src="${esc(b.logo)}" alt="">` : ''}<div class="b">${esc(d.header || b.biz)}</div>${!d.header && b.store !== b.biz ? esc(b.store) : ''}${b.address ? '<br>' + esc(b.address) : ''}${b.phone ? '<br>' + esc(b.phone) : ''}</div><hr>
      <div class="c b">${esc(d.kind)}</div>
      <table>${row(esc(d.kind === 'RECEIPT' ? 'No.' : 'No.'), esc(d.no))}${d.meta.filter((m) => !/no\.$/i.test(m[0])).map((m) => row(esc(m[0]), esc(m[1]))).join('')}
      ${d.to && d.to.name ? row('Customer', esc(d.to.name)) : ''}</table>${d.job ? `<div class="b" style="margin-top:4px">${esc(d.job)}</div>` : ''}<hr>
      ${d.lines.map((l) => `<div>${esc(l.desc)}</div><table>${row(fmtQty(l.qty) + (l.unit ? ' ' + esc(l.unit) : '') + ' × ' + fmtCur(l.price, l.cur), fmtCur(l.total, l.cur))}</table>`).join('')}<hr>
      <table>${d.totals.map((t) => row(esc(t[0]), esc(t[1]), t[2] === 'big' ? 'big' : t[2] === 'hl' ? 'b' : '')).join('')}</table>
      ${d.pays.length ? `<hr><table>${d.pays.map((p) => row(esc(p[0]), esc(p[1]))).join('')}</table>` : ''}
      ${stamp ? `<div class="c" style="margin:8px 0">${stamp}</div>` : ''}
      ${d.payInfo ? `<hr><div>${esc(d.payInfo)}</div>` : ''}
      <hr><div class="c">${esc(d.footer)}</div></div>`;
  }
  const to = d.to && d.to.name ? `<div class="lbl">${d.kind === 'QUOTATION' ? 'Prepared for' : 'Bill to'}</div><b>${esc(d.to.name)}</b>
    ${d.to.address ? '<br>' + esc(d.to.address) : ''}${d.to.phone ? '<br>' + esc(d.to.phone) : ''}${d.to.email ? '<br>' + esc(d.to.email) : ''}` : '';
  return `<div class="sdoc a4">
    <table class="hd"><tr><td style="width:55%">${b.logo ? `<img class="logo" src="${esc(b.logo)}" alt="${esc(b.biz)}">` : `<div class="biz">${esc(b.biz)}</div>`}
      <div class="muted">${b.tagline ? esc(b.tagline) + '<br>' : ''}${esc(b.store)}${b.address ? ' · ' + esc(b.address) : ''}<br>${[b.phone, b.whatsapp ? 'WhatsApp ' + b.whatsapp : ''].filter(Boolean).map(esc).join(' · ')}</div></td>
      <td style="width:45%;text-align:right"><div class="kind">${esc(d.kind)}</div>
        <table class="meta">${d.meta.map((m) => `<tr><td class="k">${esc(m[0])}</td><td><b>${esc(m[1])}</b></td></tr>`).join('')}</table></td></tr></table>
    <div class="bar"></div>
    <table class="to"><tr><td style="width:60%">${to}</td><td style="text-align:right;vertical-align:middle">${stamp}</td></tr></table>
    ${d.job ? `<div class="lbl">Job</div><div class="job">${esc(d.job)}</div>` : ''}
    <table class="items"><tr><th style="width:46%">Description</th><th class="num" style="width:14%">Qty</th><th class="num" style="width:20%">Unit price</th><th class="num" style="width:20%">Amount</th></tr>
      ${d.lines.map((l) => `<tr><td>${esc(l.desc)}</td><td class="num">${fmtQty(l.qty)}${l.unit ? ' ' + esc(l.unit) : ''}</td><td class="num">${fmtCur(l.price, l.cur)}</td><td class="num">${fmtCur(l.total, l.cur)}</td></tr>`).join('')}</table>
    <table class="tot">${d.totals.map((t) => `<tr class="${t[2] || ''}"><td>${esc(t[0])}</td><td class="num">${esc(t[1])}</td></tr>`).join('')}</table>
    ${d.pays.length ? `<div class="lbl" style="margin-top:16px">Payments</div><table class="items">${d.pays.map((p) => `<tr><td style="width:70%">${esc(p[0])}</td><td class="num">${esc(p[1])}</td></tr>`).join('')}</table>` : ''}
    ${d.payInfo ? `<div class="box"><b>How to pay</b><br>${esc(d.payInfo)}</div>` : ''}
    ${d.notes ? `<div class="box"><b>Notes</b><br>${esc(d.notes)}</div>` : ''}
    ${d.terms ? `<div class="box"><b>Terms</b><br>${esc(d.terms)}</div>` : ''}
    <div class="foot">${esc(d.footer)}<br>${esc(b.biz)}${b.phone ? ' · ' + esc(b.phone) : ''}</div></div>`;
}
function docHTML(d, paper) {
  const b = docBrand(d.storeId);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(d.filename)}</title><style>body{margin:0;background:#fff}${DOC_CSS(b.color)}
    @page{size:${paper === 'A4' ? 'A4' : paper + ' auto'};margin:${paper === 'A4' ? '14mm 13mm' : '2mm'}}${paper === 'A4' ? '.sdoc.a4{max-width:640px;padding:0}' : ''}</style></head><body>${docBody(d, paper)}</body></html>`;
}
function printDoc(d, paper) {
  const b = docBrand(d.storeId);
  $('#print-root').innerHTML = `<style>${DOC_CSS(b.color)}@page{size:${paper === 'A4' ? 'A4' : paper + ' auto'};margin:${paper === 'A4' ? '14mm 13mm' : '2mm'}}</style>${docBody(d, paper)}`;
  setTimeout(() => window.print(), 120);
}
async function docPdf(d, paper) {
  if (!navigator.onLine) throw new Error('PDF needs internet. Use Print and choose "Save as PDF" instead.');
  const r = await adminCall('makePdf', { html: docHTML(d, paper), filename: d.filename });
  const bin = atob(r.base64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], r.filename, { type: 'application/pdf' });
}
function saveFile(file) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a'); a.href = url; a.download = file.name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/* ---------- the document window ---------- */
function openDoc(d, back) { S.ui.doc = { d, paper: d.paperDefault || 'A4', back: back || null, busy: '' }; showModal(docModal, true); }
function docModal() {
  const x = S.ui.doc; const d = x.d;
  const b = docBrand(d.storeId);
  const canShareFiles = !!(navigator.canShare && window.File);
  return `<div class="modal-head"><h2>${esc(d.kind === 'RECEIPT' ? 'Receipt' : d.kind.charAt(0) + d.kind.slice(1).toLowerCase())} ${esc(d.no)}</h2><button class="btn ghost icon" data-act="doc-close">${icon('x')}</button></div>
    <div class="tabs" style="margin-bottom:.6rem">${PAPERS.map((p) => `<button class="tab ${x.paper === p[0] ? 'on' : ''}" data-act="doc-paper" data-p="${p[0]}">${p[1]}</button>`).join('')}</div>
    <div class="docprev ${x.paper === 'A4' ? 'a4' : 'slip'}"><style>${DOC_CSS(b.color)}</style>${docBody(d, x.paper)}</div>
    <div class="docacts">
      <button class="btn primary" data-act="doc-print">${icon('printer', 'sm')} Print</button>
      <button class="btn" data-act="doc-pdf" ${x.busy ? 'disabled' : ''}>${icon('download', 'sm')} ${x.busy === 'pdf' ? 'Making PDF…' : 'Download PDF'}</button>
      <button class="btn" data-act="doc-share" ${x.busy ? 'disabled' : ''}>${icon('share', 'sm')} ${x.busy === 'share' ? 'Making PDF…' : x.file && x.filePaper === x.paper ? 'Share PDF now' : canShareFiles ? 'Share PDF' : 'Share'}</button>
      <button class="btn" data-act="doc-email">${icon('mail', 'sm')} E-mail</button>
      ${d.kind === 'RECEIPT' && d.saleId && !d.stamp ? `<button class="btn danger-soft" data-act="void-open" data-id="${esc(d.saleId)}">${icon('x', 'sm')} Correct / void sale</button>` : ''}
      ${d.to && d.to.phone ? `<a class="btn wa" href="${esc(waLink(d.to.phone, 'Hello ' + d.to.name + ', ' + d.summary + '. ' + (d.payInfo ? 'How to pay: ' + d.payInfo + '. ' : '') + 'Thank you — ' + b.biz))}" target="_blank" rel="noopener">${icon('chat', 'sm')} WhatsApp text</a>` : ''}
    </div>
    <p class="muted small" style="margin-top:.6rem">Print → choose your printer, or <b>Save as PDF</b>. Share PDF sends the file to WhatsApp, e-mail or any app on this phone.</p>`;
}
function emailModal() {
  const x = S.ui.doc; const d = x.d; const b = docBrand(d.storeId);
  const to = (d.to && d.to.email) || '';
  return `<div class="modal-head"><h2>E-mail ${esc(d.no)}</h2><button class="btn ghost icon" data-act="doc-back">${icon('x')}</button></div>
    <form data-form="doc-email">
      <div class="field"><label>To</label><input name="to" type="email" required value="${esc(to)}" placeholder="customer@email.com"></div>
      <div class="field"><label>Subject</label><input name="subject" type="text" value="${esc(d.subject || (d.kind === 'RECEIPT' ? 'Your receipt ' + d.no + ' from ' + b.biz : d.kind + ' ' + d.no))}"></div>
      <div class="field"><label>Message</label><textarea name="message" rows="5">${esc('Hello ' + ((d.to && d.to.name) || '') + ',\n\nPlease find attached ' + d.summary + '.\n' + (d.payInfo && d.kind !== 'RECEIPT' ? '\nHow to pay: ' + d.payInfo + '\n' : '') + '\nThank you,\n' + b.biz)}</textarea></div>
      <p class="muted small">The ${x.paper === 'A4' ? 'A4' : x.paper} PDF is attached. It is sent from the business Google account.</p>
      <div class="row" style="gap:.5rem"><button class="btn ghost" type="button" data-act="doc-back">Back</button><button class="btn primary grow" type="submit">${icon('mail', 'sm')} Send</button></div></form>`;
}

Object.assign(ACT, INSTALL_ACTS, MONEY_ACTS, CAT_ACTS, NP_ACTS, PICK_ACTS, COUNT_ACTS, GRP_ACTS, PD_ACTS, BACK_ACTS);
Object.assign(FORMS, MONEY_FORMS, CAT_FORMS, NP_FORMS, GRP_FORMS);
Object.assign(ACT, {
  'doc-paper': (el) => { S.ui.doc.paper = el.dataset.p; refreshModal(); },
  'doc-print': () => printDoc(S.ui.doc.d, S.ui.doc.paper),
  'doc-close': () => { const back = S.ui.doc && S.ui.doc.back; S.ui.doc = null; if (back) back(); else closeModal(); },
  'doc-back': () => showModal(docModal, true),
  'doc-email': () => {
    if (!S.session.token) { toast('E-mail needs an online login: log out and in again while connected', 'bad'); return; }
    showModal(emailModal);
  },
  'doc-pdf': async () => {
    const x = S.ui.doc;
    x.busy = 'pdf'; refreshModal();
    try { saveFile(await docPdf(x.d, x.paper)); toast('PDF saved', 'ok'); }
    catch (e) { toast(e.message, 'bad'); if (/Save as PDF/.test(e.message)) printDoc(x.d, x.paper); }
    x.busy = ''; if (modalFn === docModal) refreshModal();
  },
  'doc-share': async () => {
    const x = S.ui.doc;
    const canFiles = (f) => navigator.canShare && navigator.canShare({ files: [f] });
    const share = async (f) => {
      if (canFiles(f)) await navigator.share({ files: [f], title: f.name, text: x.d.summary });
      else { saveFile(f); toast('This device cannot share files — the PDF was downloaded instead', 'ok'); }
    };
    // A PDF made earlier for this paper size is shared straight away (this tap counts as permission).
    if (x.file && x.filePaper === x.paper) {
      try { await share(x.file); } catch (e) { if (e.name !== 'AbortError') toast(e.message, 'bad'); }
      return;
    }
    x.busy = 'share'; refreshModal();
    let f = null;
    try {
      f = await docPdf(x.d, x.paper);
      x.file = f; x.filePaper = x.paper;
      await share(f);
    } catch (e) {
      // Phones only allow sharing right after a tap; making the PDF took a moment, so ask for one more tap.
      if (f && (e.name === 'NotAllowedError' || /gesture|activation|permission/i.test(e.message))) toast('PDF ready — tap "Share PDF now"', 'ok');
      else if (e.name !== 'AbortError') toast(e.message, 'bad');
    }
    x.busy = ''; if (modalFn === docModal) refreshModal();
  },
  'sale-doc': (el) => {
    const r = S.journal.find((x) => x.id === el.dataset.id) || (S.ui.salesFound || []).find((x) => x.id === el.dataset.id);
    if (r) openDoc(saleDoc(r), modalFn === receiptModal ? () => showModal(() => receiptModal(r)) : null);
  }
});
Object.assign(FORMS, {
  'doc-email': async (f) => {
    const x = S.ui.doc;
    try {
      const r = await adminCall('emailDoc', { to: f.to.value.trim(), subject: f.subject.value.trim(), message: f.message.value, html: docHTML(x.d, x.paper), filename: x.d.filename });
      toast('Sent to ' + r.to, 'ok'); showModal(docModal, true);
    } catch (e) { toast(e.message, 'bad'); }
  }
});

/* =====================================================================
 * Receipts history (reprint, PDF, e-mail)
 * ===================================================================== */
function viewReceipts() {
  const local = S.journal.filter((r) => r.type === 'sale').slice(-60).reverse();
  const found = S.ui.salesFound;
  const rowOf = (r, onServer) => {
    const d = saleDoc(r);
    const tot = d.totals.find((t) => /^TOTAL /.test(t[0]));
    const synced = !S.queue.some((q) => q.rec.id === r.id);
    return `<div class="list-item" data-act="sale-doc" data-id="${esc(r.id)}" style="cursor:pointer">${icon('receipt')}
      <span class="grow"><b>${esc(r.receiptNo)}</b>${isVoid(r) ? ' <span class="badge bad">void</span>' : ''}${!onServer && !synced ? ' <span class="badge warn">not synced</span>' : ''}
        <div class="muted small">${fmtDate(r.timestamp)} · ${esc(userName(r.userId))}${d.to && d.to.name ? ' · ' + esc(d.to.name) : ''}</div></span>
      <b class="num">${esc(tot ? tot[1] : '')}</b><span class="btn sm ghost">${icon('printer', 'sm')} Open</span></div>`;
  };
  const today = new Date().toDateString();
  const todays = S.journal.filter((r) => r.type === 'sale' && !isVoid(r) && new Date(r.timestamp).toDateString() === today);
  const tUSD = todays.reduce((a, r) => { const d = saleDoc(r); const x = d.totals.find((t) => /^TOTAL /.test(t[0])); return a + (x ? num(String(x[1]).replace(/[^\d.-]/g, '')) : 0); }, 0);
  return `<div class="page-head"><div><h2>Receipts</h2><div class="sub">Today's sales, reprint, correct a mistake</div></div></div>
    <div class="kpis"><div class="kpi"><div class="k">Sales today (this phone)</div><div class="v">${todays.length}</div></div>
      <div class="kpi"><div class="k">Total today</div><div class="v">${fmtUSD(tUSD)}</div><div class="muted small">${fmtLRD(tUSD * rate())}</div></div></div>
    <div class="row" style="gap:.5rem;margin:.2rem 0 1rem;flex-wrap:wrap">
      <button class="btn primary" data-act="sales-today">${icon('receipt', 'sm')} Today's sales (all phones)</button>${S.ui.salesAt && S.ui.salesFound ? freshLine(S.ui.salesAt, S.ui.salesLoading) : ''}
      ${canAny('REPORTS_STORE', 'REPORTS_ALL') ? `<button class="btn" data-act="go" data-view="reports">${icon('chart', 'sm')} Today's report (profit, payments)</button>` : ''}</div>
    <div class="card"><h3>Find a receipt</h3>
      <form data-form="sales-search" class="row" style="gap:.5rem;flex-wrap:wrap;align-items:flex-end">
        <div class="field grow" style="min-width:180px;margin:0"><label>Receipt no., customer name or phone</label><input name="q" type="text" value="${esc(S.ui.salesQ || '')}" placeholder="e.g. ST-01-89E6-00012"></div>
        <div class="field" style="margin:0"><label>Or from date</label><input name="from" type="date" value="${esc(S.ui.salesFrom || new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10))}"></div>
        <button class="btn primary" type="submit">${icon('search', 'sm')} Search</button></form>
      ${S.ui.salesLoading ? '<div class="empty">Searching…</div>' : found ? (found.length ? `<div style="margin-top:.6rem">${found.map((r) => rowOf(r, true)).join('')}</div>` : '<div class="empty">No receipts found.</div>') : '<p class="muted small" style="margin:.6rem 0 0">Searches all receipts of this store on the server (needs internet).</p>'}
    </div>
    <div class="card" style="margin-top:1rem"><h3>Made on this device</h3>
      ${local.length ? local.map((r) => rowOf(r, false)).join('') : '<div class="empty">No sales on this device yet.</div>'}</div>`;
}
ACT['sales-today'] = async () => {
  if (!navigator.onLine) { toast('Needs internet. The list below shows sales made on this phone.', 'bad'); return; }
  S.ui.salesQ = ''; S.ui.salesFrom = new Date().toISOString().slice(0, 10);
  S.ui.salesLoading = true; render();
  try {
    const r = await adminCall('salesList', { from: new Date(new Date().toDateString()).toISOString(), storeId: store().StoreID === 'HQ' ? undefined : store().StoreID });
    S.ui.salesFound = r.sales;
  } catch (e) { toast(e.message, 'bad'); }
  S.ui.salesLoading = false; render();
};

/* ---------- correcting a sale (void, then ring up again) ---------- */
const VOID_REASONS = ['Wrong item', 'Wrong quantity', 'Wrong price', 'Wrong payment method', 'Customer returned the goods', 'Other'];
function findSale(id) { return S.journal.find((x) => x.id === id) || (S.ui.salesFound || []).find((x) => x.id === id); }
function voidModal() {
  const r = findSale(S.ui.voidId);
  if (!r) return '<div class="empty">Sale not found</div>';
  const d = saleDoc(r); const tot = d.totals.find((t) => /^TOTAL /.test(t[0]));
  if (!can('SALE_VOID')) return `<div class="modal-head"><h2>Correct a sale</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p>Only the owner or a manager can correct a finished sale. Ask them to open <b>Receipts</b>, find <b>${esc(r.receiptNo)}</b> and tap <b>Correct / void sale</b>.</p>
    <button class="btn block" data-act="close">OK</button>`;
  return `<div class="modal-head"><h2>Correct sale ${esc(r.receiptNo)}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="void-sale">
      <div class="void-sum"><b>${esc(tot ? tot[1] : '')}</b> · ${d.lines.map((l) => esc(fmtQty(l.qty) + ' × ' + l.desc)).join(', ')}</div>
      <p class="muted small" style="margin:.6rem 0">The sale is cancelled (marked VOID): the goods go back into stock, it is removed from today's totals and from any customer's credit. It stays in the records with your reason.</p>
      <div class="field"><label>What went wrong?</label><select name="why">${VOID_REASONS.map((x) => `<option>${x}</option>`).join('')}</select></div>
      <div class="field"><label>Note (optional)</label><input name="note" type="text" placeholder="e.g. should be 2 yards, not 3"></div>
      <label class="check"><input type="checkbox" name="again" checked> Put the items back in the till so I can fix them and charge again</label>
      <div class="row" style="gap:.5rem;margin-top:1rem"><button class="btn ghost" type="button" data-act="close">Cancel</button>
        <button class="btn danger grow" type="submit">${icon('x', 'sm')} Void this sale</button></div>
    </form>`;
}
ACT['void-open'] = (el) => { S.ui.voidId = el.dataset.id; S.ui.doc = null; showModal(voidModal); };
FORMS['void-sale'] = async (f) => {
  const r = findSale(S.ui.voidId); if (!r) return;
  const reason = f.why.value + (f.note.value.trim() ? ' — ' + f.note.value.trim() : '');
  const again = f.again.checked;
  const btn = f.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Voiding…';
  try {
    if (!navigator.onLine) throw new Error('Correcting a sale needs internet. Connect and try again.');
    if (S.queue.some((q) => q.rec.id === r.id)) await sync(true);
    if (S.queue.some((q) => q.rec.id === r.id)) throw new Error('This sale has not reached the server yet. Tap Sync, then try again.');
    await adminCall('voidSale', { saleId: r.id, reason });
    const j = S.journal.find((x) => x.id === r.id); if (j) { j.status = 'VOID'; persist.journal(); }
    (S.ui.salesFound || []).forEach((x) => { if (x.id === r.id) x.status = 'VOIDED'; });
    toast('Sale ' + r.receiptNo + ' voided — stock put back', 'ok');
    closeModal();
    await sync(false);
    if (again) {
      const lines = [];
      (r.items || []).forEach((i, k) => {
        const p = productById(i.productId);
        if (p) lines.push({ productId: p.ProductID, name: p.Name, unit: p.Unit, qty: num(i.qty), step: isYard(p) ? 0.5 : 1, unitPrice: num(p.SellingPrice), priceCurrency: p.PriceCurrency });
        else if (r._names && r._names[k]) toast('Not found any more: ' + r._names[k], 'bad');
      });
      S.cart = { lines, discountUSD: 0, customerId: r.customerId || '' };
      S.view = 'pos'; S.ui.showCart = true; S.ui.sheetAnim = true;
      toast('Fix the items, then charge again', 'ok');
    }
    render();
  } catch (e) { toast(e.message, 'bad'); btn.disabled = false; btn.textContent = 'Void this sale'; }
};

FORMS['sales-search'] = async (f) => {
  S.ui.salesQ = f.q.value.trim(); S.ui.salesFrom = f.from.value;
  S.ui.salesLoading = true; render();
  try {
    const r = await adminCall('salesList', { q: S.ui.salesQ, from: S.ui.salesFrom ? new Date(S.ui.salesFrom + 'T00:00:00').toISOString() : undefined, storeId: store().StoreID === 'HQ' ? undefined : store().StoreID });
    S.ui.salesFound = r.sales;
  } catch (e) { toast(e.message, 'bad'); }
  S.ui.salesLoading = false; render();
};

/* =====================================================================
 * Quotations & invoices (contract work)
 * ===================================================================== */
const CON_TABS = [['Q', 'Quotations', ['DRAFT', 'SENT']], ['I', 'Invoices', ['INVOICED', 'PART_PAID']], ['P', 'Paid', ['PAID']], ['X', 'Declined / cancelled', ['DECLINED', 'CANCELLED']]];
const CON_BADGE = { DRAFT: '', SENT: 'brand', DECLINED: 'bad', INVOICED: 'warn', PART_PAID: 'warn', PAID: 'ok', CANCELLED: 'bad' };
const CON_LABEL = { DRAFT: 'Draft', SENT: 'Quotation sent', DECLINED: 'Declined', INVOICED: 'Invoice — unpaid', PART_PAID: 'Part paid', PAID: 'Paid', CANCELLED: 'Cancelled' };

/* loadContracts(): see v2.2 below */
const conById = (id) => (S.contracts || []).find((c) => c.ContractID === id);
function putContract(c) { S.contracts = [c].concat((S.contracts || []).filter((x) => x.ContractID !== c.ContractID)); }

function viewContracts() {
  if (S.ui.conEdit) return contractEditor();
  if (S.ui.conId && conById(S.ui.conId)) return contractDetail(conById(S.ui.conId));
  if (!S.contracts) {
    if (!S.ui.conLoading && !S.ui.conTried && S.session.token && navigator.onLine) { S.ui.conTried = true; setTimeout(loadContracts, 0); }
    return `<div class="page-head"><h2>Quotations &amp; invoices ${helpBtn('contracts')}</h2></div><div class="card empty">${S.ui.conLoading ? '<span class="spin"></span> Loading…' : (S.session.token ? '<button class="btn primary" data-act="con-load">Load quotations &amp; invoices</button>' : 'Needs internet: log out and log in again while connected.')}</div>`;
  }
  const tab = CON_TABS.find((t) => t[0] === (S.ui.conTab || 'Q'));
  const q = (S.ui.conQ || '').toLowerCase();
  const all = S.contracts;
  const list = all.filter((c) => tab[2].indexOf(c.Status) >= 0 && (!q || [c.QuoteNo, c.InvoiceNo, c.Title, c.CustomerName, c.CustomerPhone].join(' ').toLowerCase().indexOf(q) >= 0));
  const owed = all.filter((c) => c.Status === 'INVOICED' || c.Status === 'PART_PAID');
  const sumBy = (arr, k) => { const u = arr.filter((c) => c.Currency === 'USD').reduce((s, c) => s + num(c[k]), 0); const l = arr.filter((c) => c.Currency === 'LRD').reduce((s, c) => s + num(c[k]), 0); return [u ? fmtUSD(u) : '', l ? fmtLRD(l) : ''].filter(Boolean).join(' + ') || fmtUSD(0); };
  return `<div class="page-head"><div><h2>Quotations &amp; invoices</h2><div class="sub">Contract work: quote → invoice with deposit → payments → receipt</div></div>
      <div class="row" style="gap:.5rem;align-items:center">${freshLine(S.ui.conAt, S.ui.conLoading)}<button class="btn ghost" data-act="con-load">${icon('sync', 'sm')}</button><button class="btn" data-act="con-new">${icon('plus', 'sm')} New quotation</button><button class="btn primary" data-act="con-new" data-k="invoice">${icon('plus', 'sm')} New invoice</button></div></div>
    <div class="kpis" style="margin-bottom:1rem"><div class="kpi"><div class="k">Open quotations</div><div class="v">${all.filter((c) => c.Status === 'DRAFT' || c.Status === 'SENT').length}</div></div>
      <div class="kpi"><div class="k">Customers owe</div><div class="v">${sumBy(owed, 'Balance')}</div></div>
      <div class="kpi"><div class="k">Received (all time)</div><div class="v">${sumBy(all, 'Paid')}</div></div></div>
    <div class="row between" style="flex-wrap:wrap;gap:.5rem"><div class="tabs" style="margin:0">${CON_TABS.map((t) => `<button class="tab ${tab[0] === t[0] ? 'on' : ''}" data-act="con-tab" data-t="${t[0]}">${t[1]} (${all.filter((c) => t[2].indexOf(c.Status) >= 0).length})</button>`).join('')}</div>
      <div class="searchbox" style="max-width:280px">${icon('search')}<input id="con-q" type="text" placeholder="Search number, job, customer" value="${esc(S.ui.conQ || '')}" data-input="con-q"></div></div>
    <div style="margin-top:1rem">${list.length ? list.map((c) => `<div class="card con-row" data-act="con-open" data-id="${esc(c.ContractID)}">
        <div class="row between"><div><b>${esc(c.InvoiceNo || c.QuoteNo)}</b> <span class="badge ${CON_BADGE[c.Status]}">${CON_LABEL[c.Status]}</span>
          <div class="con-title">${esc(c.Title)}</div><div class="muted small">${esc(c.CustomerName)}${c.CustomerPhone ? ' · ' + esc(c.CustomerPhone) : ''} · ${esc(storeName(c.StoreID))}</div></div>
          <div class="right"><div class="ototal">${fmtCur(c.Total, c.Currency)}</div>${num(c.Paid) && c.Status !== 'PAID' ? `<div class="muted small">Balance ${fmtCur(c.Balance, c.Currency)}</div>` : ''}
          ${c.Status === 'INVOICED' || c.Status === 'PART_PAID' ? `<div class="muted small">Due ${fmtDay(c.DueDate)}</div>` : ''}</div></div></div>`).join('')
      : `<div class="card empty">${icon('file')}${tab[0] === 'Q' ? 'No quotations yet. Tap <b>New quotation</b> for a contract job.' : 'Nothing here.'}</div>`}</div>`;
}

function contractDetail(c) {
  const quote = ['DRAFT', 'SENT', 'DECLINED'].indexOf(c.Status) >= 0;
  const inv = !!c.InvoiceNo && !quote;
  const acts = [];
  if (quote || c.Status === 'CANCELLED') acts.push(`<button class="btn" data-act="con-doc" data-k="QUOTATION">${icon('file', 'sm')} Quotation</button>`);
  if (inv) acts.push(`<button class="btn" data-act="con-doc" data-k="INVOICE">${icon('file', 'sm')} Invoice</button>`);
  if (['DRAFT', 'SENT', 'INVOICED'].indexOf(c.Status) >= 0 && !num(c.Paid)) acts.push(`<button class="btn ghost" data-act="con-edit">Edit</button>`);
  if (c.Status === 'DRAFT') acts.push(`<button class="btn" data-act="con-status" data-s="SENT">Mark as sent</button>`);
  if (c.Status === 'DRAFT' || c.Status === 'SENT') acts.push(`<button class="btn primary" data-act="con-status" data-s="INVOICED">${icon('check', 'sm')} Accepted — make invoice</button>`);
  if (c.Status === 'SENT') acts.push(`<button class="btn ghost" data-act="con-status" data-s="DECLINED">Declined</button>`);
  if (c.Status === 'INVOICED' || c.Status === 'PART_PAID') acts.push(`<button class="btn primary" data-act="con-pay">${icon('cash', 'sm')} Record payment</button>`);
  if (['DRAFT', 'SENT', 'INVOICED'].indexOf(c.Status) >= 0 && !num(c.Paid)) acts.push(`<button class="btn danger" data-act="con-status" data-s="CANCELLED">Cancel</button>`);
  if (c.Status === 'DECLINED' || c.Status === 'CANCELLED') acts.push(`<button class="btn ghost" data-act="con-status" data-s="DRAFT">Reopen as draft</button>`);
  return `<div class="page-head"><div><button class="btn ghost sm" data-act="con-back">← All quotations &amp; invoices</button>
      <h2 style="margin-top:.4rem">${esc(c.Title)}</h2><div class="sub">${esc(c.QuoteNo)}${c.InvoiceNo ? ' · ' + esc(c.InvoiceNo) : ''} · <span class="badge ${CON_BADGE[c.Status]}">${CON_LABEL[c.Status]}</span></div></div></div>
    <div class="row" style="gap:.5rem;flex-wrap:wrap;margin-bottom:1rem">${acts.join('')}</div>
    <div class="rcols" style="margin-top:0">
      <div class="card"><h3>Customer</h3><b>${esc(c.CustomerName)}</b><div class="muted">${[c.CustomerPhone, c.CustomerEmail, c.CustomerAddress].filter(Boolean).map(esc).join('<br>')}</div>
        ${c.CustomerPhone ? `<div class="row" style="gap:.3rem;margin-top:.6rem"><a class="btn sm wa" href="${esc(waLink(c.CustomerPhone, 'Hello ' + c.CustomerName + ', '))}" target="_blank" rel="noopener">${icon('chat', 'sm')} WhatsApp</a>${contactBtns(c.CustomerPhone, c.CustomerName)}</div>` : ''}</div>
      <div class="card"><h3>Money</h3>
        <div class="olines" style="border:0;margin:0;padding:0">
          <div><span>Total</span><b class="num">${fmtCur(c.Total, c.Currency)}</b></div>
          ${num(c.DepositPct) ? `<div><span>Deposit (${num(c.DepositPct)}%)</span><span class="num">${fmtCur(c.DepositDue, c.Currency)}</span></div>` : ''}
          <div><span>Paid</span><span class="num">${fmtCur(c.Paid, c.Currency)}</span></div>
          <div><span><b>Balance</b></span><b class="num">${fmtCur(c.Balance, c.Currency)}</b></div>
          <div class="muted"><span>${inv ? 'Due' : 'Valid until'}</span><span>${fmtDay(inv ? c.DueDate : c.ValidUntil)}</span></div></div></div>
    </div>
    ${jobCard(c)}
    <div class="card" style="margin-top:1rem"><h3>Work</h3>
      <div class="olines" style="border:0;margin:0;padding:0">${c.Items.map((l) => `<div><span>${fmtQty(l.qty)}${l.unit ? ' ' + esc(l.unit) : ''} × ${esc(l.desc)} @ ${fmtCur(l.price, c.Currency)}</span><span class="num">${fmtCur(l.total, c.Currency)}</span></div>`).join('')}
      ${num(c.Discount) ? `<div class="muted"><span>Discount</span><span class="num">−${fmtCur(c.Discount, c.Currency)}</span></div>` : ''}</div>
      ${c.Notes ? `<p class="muted" style="white-space:pre-line">${esc(c.Notes)}</p>` : ''}</div>
    <div class="card" style="margin-top:1rem"><h3>Payments</h3>
      ${(c.Payments || []).length ? c.Payments.map((p) => `<div class="list-item ${p.Status === 'VOID' ? 'muted' : ''}">${icon('receipt')}
        <span class="grow"><b>${esc(p.ReceiptNo)}</b> ${p.Status === 'VOID' ? '<span class="badge bad">void</span>' : ''}<div class="muted small">${fmtDate(p.Timestamp)} · ${esc(payLabel(p.Method))}${p.Reference ? ' · ' + esc(p.Reference) : ''}</div></span>
        <b class="num">${fmtCur(p.Amount, p.Currency)}</b>
        <button class="btn sm" data-act="con-receipt" data-id="${esc(p.PaymentID)}">${icon('printer', 'sm')} Receipt</button>
        ${p.Status !== 'VOID' ? `<button class="btn sm ghost" data-act="con-void" data-id="${esc(p.PaymentID)}">Void</button>` : ''}</div>`).join('')
        : `<div class="empty">${inv ? 'No payments yet.' : 'Payments are recorded once the quotation becomes an invoice.'}</div>`}</div>`;
}

function contractEditor() {
  const e = S.ui.conEdit;
  const shops = (S.snap.stores || []).filter((s) => s.Type === 'SHOP' && s.Status === 'ACTIVE');
  const sub = e.items.reduce((s, l) => s + num(l.qty) * num(l.price), 0);
  const total = Math.max(0, sub - num(e.discount));
  const dep = total * num(e.depositPct) / 100;
  return `<div class="page-head"><div><button class="btn ghost sm" data-act="con-cancel-edit">← Back</button><h2 style="margin-top:.4rem">${e.contractId ? 'Edit ' + esc(e.no) : e.asInvoice ? 'New invoice' : 'New quotation'}</h2>
      ${!e.contractId ? `<div class="muted small">${e.asInvoice ? 'Goes straight to an invoice (no quotation first). The due date is set from Owner settings.' : 'Send it to the customer; when they agree, turn it into an invoice with one tap.'}</div>` : ''}</div></div>
    <form data-form="contract" id="con-form">
      <div class="rcols" style="margin-top:0">
        <div class="card"><h3>Customer</h3>
          <div class="field"><label>Name</label><input name="customerName" type="text" required value="${esc(e.customerName)}" data-input="con-cust" autocomplete="off" placeholder="Type a name — matching ${esc(lc(L('customers')))} appear below"><div id="con-cust-sug" class="sug-box"></div>${e.contractId ? '' : contactPickBtns('#con-form')}</div>
          <datalist id="con-custs">${customers().map((c) => `<option value="${esc(c.Name)}">${esc(c.Phone || '')}</option>`).join('')}</datalist>
          <div class="grid2"><div class="field"><label>Phone (WhatsApp)</label><input name="customerPhone" type="tel" value="${esc(e.customerPhone)}"></div>
            <div class="field"><label>E-mail</label><input name="customerEmail" type="email" value="${esc(e.customerEmail)}"></div></div>
          <div class="field"><label>Address (optional)</label><input name="customerAddress" type="text" value="${esc(e.customerAddress)}"></div></div>
        <div class="card"><h3>Job</h3>
          <div class="field"><label>Title</label><input name="title" type="text" required value="${esc(e.title)}" placeholder="e.g. 30 name scarves for St. Peter's choir"></div>
          ${store().StoreID === 'HQ' && !e.contractId ? `<div class="field"><label>Store</label><select name="storeId">${shops.map((s) => `<option value="${esc(s.StoreID)}" ${e.storeId === s.StoreID ? 'selected' : ''}>${esc(s.Name)}</option>`).join('')}</select></div>` : ''}
          <div class="grid2"><div class="field"><label>Currency</label><select name="currency" data-input="con-recalc">${curOptions(e.currency)}</select></div>
            ${e.asInvoice ? '<input type="hidden" name="validUntil" value="">' : `<div class="field"><label>Quotation valid until</label><input name="validUntil" type="date" value="${esc(e.validUntil)}"></div>`}</div></div>
      </div>
      <div class="card" style="margin-top:1rem"><h3>Work and prices</h3>
        <p class="muted small" style="margin:-.2rem 0 .7rem"><b>Qty</b> = how many. <b>Unit</b> = what you are counting in (pieces, yards, sets…). Example: Qty <b>6</b> · Unit <b>yards</b> · Unit price <b>$4</b> → <b>$24</b>.</p>
        <datalist id="units">${['pcs', 'yards', 'metres', 'sets', 'pairs', 'dozen', 'bundles', 'rolls', 'hours', 'days', 'job'].map((u) => `<option value="${u}">`).join('')}</datalist>
        <div class="conlines">${e.items.map((l, i) => `<div class="conline">
          <div class="field" style="margin:0"><label class="${i ? 'sr' : ''}">Description</label><input name="desc_${i}" type="text" value="${esc(l.desc)}" placeholder="e.g. Knitted name scarf, school colours"></div>
          <div class="field" style="margin:0"><label class="${i ? 'sr' : ''}">Qty (how many)</label><input name="qty_${i}" type="number" step="any" min="0" value="${esc(l.qty)}" data-input="con-recalc"></div>
          <div class="field" style="margin:0"><label class="${i ? 'sr' : ''}">Unit (counted in)</label>${conUnitSelect(i, l.unit)}</div>
          <div class="field" style="margin:0"><label class="${i ? 'sr' : ''}">Price for 1 unit</label><input name="price_${i}" type="number" step="any" min="0" value="${esc(l.price)}" data-input="con-recalc"></div>
          <b class="num conl-t">${fmtCur(num(l.qty) * num(l.price), e.currency)}</b>
          <button type="button" class="btn ghost icon sm" data-act="con-line-del" data-i="${i}" aria-label="Remove line">${icon('trash', 'sm')}</button></div>`).join('')}</div>
        <button type="button" class="btn sm" data-act="con-line-add" style="margin-top:.6rem">${icon('plus', 'sm')} Add line</button>
        <div class="grid2" style="margin-top:1rem"><div class="field"><label>Discount (${esc(e.currency)})</label><input name="discount" type="number" step="any" min="0" value="${esc(e.discount)}" data-input="con-recalc"></div>
          <div class="field"><label>Deposit to start work (%)</label><input name="depositPct" type="number" step="1" min="0" max="100" value="${esc(e.depositPct)}" data-input="con-recalc"></div></div>
        <div class="olines" id="con-sum"><div><span>Subtotal</span><span class="num">${fmtCur(sub, e.currency)}</span></div><div><b>Total</b><b class="num">${fmtCur(total, e.currency)}</b></div><div class="muted"><span>Deposit</span><span class="num">${fmtCur(dep, e.currency)}</span></div></div></div>
      <div class="card" style="margin-top:1rem"><h3>Notes and terms</h3>
        <div class="field"><label>Notes for the customer (sizes, colours, delivery date…)</label><textarea name="notes" rows="3">${esc(e.notes)}</textarea></div>
        <div class="field"><label>Terms</label><textarea name="terms" rows="3">${esc(e.terms)}</textarea></div></div>
      <div class="row" style="gap:.5rem;margin:1rem 0 2rem;flex-wrap:wrap"><button type="button" class="btn ghost" data-act="con-cancel-edit">Cancel</button>
        ${e.contractId ? `<button class="btn primary grow" type="submit">${icon('check', 'sm')} Save changes</button>`
          : e.asInvoice ? `<button type="button" class="btn" data-act="con-save-as" data-k="quote">Save as quotation instead</button><button type="button" class="btn primary grow" data-act="con-save-as" data-k="invoice">${icon('check', 'sm')} Save invoice</button>`
          : `<button type="button" class="btn" data-act="con-save-as" data-k="invoice">Save as invoice</button><button type="button" class="btn primary grow" data-act="con-save-as" data-k="quote">${icon('check', 'sm')} Save quotation</button>`}</div>
    </form>`;
}
function readConForm() {
  const f = $('#con-form'); const e = S.ui.conEdit;
  if (!f) return e;
  ['customerName', 'customerPhone', 'customerEmail', 'customerAddress', 'title', 'currency', 'validUntil', 'discount', 'depositPct', 'notes', 'terms'].forEach((k) => { if (f[k]) e[k] = f[k].value; });
  if (f.storeId) e.storeId = f.storeId.value;
  e.items = e.items.map((l, i) => (f['desc_' + i] ? { desc: f['desc_' + i].value, qty: f['qty_' + i].value, unit: f['unit_' + i].value, price: f['price_' + i].value } : l));
  return e;
}
function payModal() {
  const c = conById(S.ui.conId);
  const m = S.ui.payMethod || (c.Currency === 'USD' ? 'USD_CASH' : 'LRD_CASH');
  const mt = payTypes().find((x) => x[0] === m) || [m, m, ''];
  const fixed = m === 'BANK' ? '' : (mt[2] || '');
  const cur = fixed || S.ui.payCur || c.Currency;
  const want = !num(c.Paid) && num(c.DepositDue) ? num(c.DepositDue) : num(c.Balance);
  const rt = rate();
  const suggest = cur === c.Currency ? want : (cur === 'USD' ? want / rt : want * rt);
  return `<div class="modal-head"><h2>Payment for ${esc(c.InvoiceNo)}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p class="muted">Balance <b>${fmtCur(c.Balance, c.Currency)}</b>${!num(c.Paid) && num(c.DepositDue) ? ` · deposit asked <b>${fmtCur(c.DepositDue, c.Currency)}</b>` : ''}</p>
    <form data-form="con-pay">
      <div class="field"><label>How did they pay?</label><div class="tabs" style="margin:0">${payTypes().filter((x) => x[5] && x[4] !== 'credit').map((x) => `<button type="button" class="tab ${m === x[0] ? 'on' : ''}" data-act="pay-method" data-m="${x[0]}">${esc(x[1])}</button>`).join('')}</div></div>
      ${fixed ? '' : `<div class="field"><label>Currency</label><div class="tabs" style="margin:0">${curSlots().map((k) => `<button type="button" class="tab ${cur === k ? 'on' : ''}" data-act="pay-cur" data-c="${k}">${esc(curName(k))}</button>`).join('')}</div></div>`}
      <div class="field"><label>Amount (${cur})</label><input name="amount" type="number" step="any" min="0" required value="${cur === 'USD' ? r2(suggest) : Math.round(suggest)}"></div>
      ${cur !== c.Currency ? `<p class="muted small">Counted at today's rate: 1 USD = ${rt} LRD.</p>` : ''}
      ${mt[4] === 'cash' ? '' : '<div class="field"><label>Transaction / reference no.</label><input name="reference" type="text"></div>'}
      <div class="field"><label>Note (optional)</label><input name="note" type="text"></div>
      <button class="btn primary block" type="submit">${icon('check', 'sm')} Save payment and make receipt</button></form>`;
}

Object.assign(ACT, {
  'con-load': () => loadContracts(),
  'con-tab': (el) => { S.ui.conTab = el.dataset.t; render(); },
  'con-open': (el) => { S.ui.conId = el.dataset.id; render(); window.scrollTo(0, 0); },
  'con-back': () => { S.ui.conId = null; render(); },
  'con-new': (el) => {
    const asInvoice = !!(el && el.dataset && el.dataset.k === 'invoice');
    const days = num(setting('QuoteValidDays')) || 14;
    S.ui.conEdit = { contractId: '', no: '', storeId: store().StoreID === 'HQ' ? ((S.snap.stores || []).find((s) => s.Type === 'SHOP' && s.Status === 'ACTIVE') || {}).StoreID : store().StoreID,
      customerName: '', customerPhone: '', customerEmail: '', customerAddress: '', title: '', currency: 'USD',
      validUntil: new Date(Date.now() + days * 86400000).toISOString().slice(0, 10), discount: '', depositPct: setting('DefaultDepositPct') === undefined ? 50 : setting('DefaultDepositPct'),
      notes: '', terms: setting('DocTerms') || '', items: [{ desc: '', qty: 1, unit: '', price: '' }], asInvoice };
    render(); window.scrollTo(0, 0);
  },
  'con-save-as': (el) => { readConForm(); S.ui.conEdit.asInvoice = el.dataset.k === 'invoice'; const f = $('#con-form'); if (f.reportValidity()) f.requestSubmit(); },
  'con-edit': () => {
    const c = conById(S.ui.conId);
    S.ui.conEdit = { contractId: c.ContractID, no: c.InvoiceNo || c.QuoteNo, storeId: c.StoreID, customerName: c.CustomerName, customerPhone: c.CustomerPhone,
      customerEmail: c.CustomerEmail, customerAddress: c.CustomerAddress, title: c.Title, currency: c.Currency, validUntil: (c.ValidUntil || '').slice(0, 10),
      discount: num(c.Discount) || '', depositPct: num(c.DepositPct), notes: c.Notes || '', terms: c.Terms || '',
      items: c.Items.map((l) => ({ desc: l.desc, qty: l.qty, unit: l.unit, price: l.price })) };
    render(); window.scrollTo(0, 0);
  },
  'con-cancel-edit': () => { S.ui.conEdit = null; render(); },
  'con-line-add': () => { readConForm().items.push({ desc: '', qty: 1, unit: '', price: '' }); render(); const f = $('#con-form'); const n = S.ui.conEdit.items.length - 1; if (f && f['desc_' + n]) f['desc_' + n].focus(); },
  'con-line-del': (el) => { const e = readConForm(); e.items.splice(+el.dataset.i, 1); if (!e.items.length) e.items.push({ desc: '', qty: 1, unit: '', price: '' }); render(); },
  'con-status': async (el) => {
    const c = conById(S.ui.conId); const s = el.dataset.s;
    const ask = { INVOICED: 'Turn ' + c.QuoteNo + ' into an invoice?', CANCELLED: 'Cancel ' + (c.InvoiceNo || c.QuoteNo) + '?', DECLINED: 'Mark as declined by the customer?' }[s];
    if (ask && !confirm(ask)) return;
    try { const r = await adminCall('contractStatus', { contractId: c.ContractID, status: s }); putContract(r.contract); toast(CON_LABEL[r.contract.Status], 'ok'); render();
      if (s === 'INVOICED') openDoc(contractDoc(r.contract, 'INVOICE')); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'con-doc': (el) => openDoc(contractDoc(conById(S.ui.conId), el.dataset.k)),
  'con-receipt': (el) => { const c = conById(S.ui.conId); openDoc(paymentDoc(c, c.Payments.find((p) => p.PaymentID === el.dataset.id))); },
  'con-pay': () => { S.ui.payMethod = null; S.ui.payCur = null; S.ui.payRef = uuid(); showModal(payModal); },
  'pay-method': (el) => { S.ui.payMethod = el.dataset.m; refreshModal(); },
  'pay-cur': (el) => { S.ui.payCur = el.dataset.c; refreshModal(); },
  'con-void': async (el) => {
    const reason = prompt('Why is this payment being voided?');
    if (!reason) return;
    try { const r = await adminCall('contractPaymentVoid', { paymentId: el.dataset.id, reason }); putContract(r.contract); toast('Payment voided', 'ok'); render(); }
    catch (e) { toast(e.message, 'bad'); }
  }
});
Object.assign(FORMS, {
  contract: async (f) => {
    const e = readConForm();
    const body = { storeId: e.storeId, title: e.title.trim(), customerName: e.customerName.trim(), customerPhone: e.customerPhone.trim(), customerEmail: e.customerEmail.trim(),
      customerAddress: e.customerAddress.trim(), currency: e.currency, validUntil: e.validUntil || undefined, discount: num(e.discount), depositPct: e.depositPct === '' ? 0 : num(e.depositPct),
      notes: e.notes, terms: e.terms, items: e.items.filter((l) => String(l.desc).trim()).map((l) => ({ desc: l.desc.trim(), qty: num(l.qty), unit: l.unit.trim(), price: num(l.price) })) };
    const cust = customers().find((c) => c.Name.toLowerCase() === body.customerName.toLowerCase());
    if (cust) body.customerId = cust.CustomerID;
    if (e.contractId) body.contractId = e.contractId;
    try {
      const r = await adminCall('contractSave', body);
      let c = r.contract;
      if (e.asInvoice && !e.contractId && (c.Status === 'DRAFT' || c.Status === 'SENT')) {
        c = (await adminCall('contractStatus', { contractId: c.ContractID, status: 'INVOICED' })).contract;
      }
      putContract(c); S.ui.conEdit = null; S.ui.conId = c.ContractID; S.ui.conTab = c.InvoiceNo ? 'I' : 'Q';
      toast('Saved ' + (c.InvoiceNo || c.QuoteNo), 'ok'); render(); window.scrollTo(0, 0);
      if (e.asInvoice && c.InvoiceNo) openDoc(contractDoc(c, 'INVOICE'));
    } catch (err) { toast(err.message, 'bad'); }
  },
  'con-pay': async (f) => {
    const c = conById(S.ui.conId);
    const m = S.ui.payMethod || (c.Currency === 'USD' ? 'USD_CASH' : 'LRD_CASH');
    const mt = payTypes().find((x) => x[0] === m);
    const cur = m !== 'BANK' && mt && mt[2] ? mt[2] : (S.ui.payCur || c.Currency);
    try {
      const r = await adminCall('contractPay', { contractId: c.ContractID, method: m, currency: cur, amount: num(f.amount.value),
        reference: f.reference ? f.reference.value.trim() : '', note: f.note.value.trim(), clientRef: S.ui.payRef });
      putContract(r.contract); render();
      toast('Payment saved — ' + r.receiptNo, 'ok');
      openDoc(paymentDoc(r.contract, r.contract.Payments.find((p) => p.PaymentID === r.paymentId)));
    } catch (err) { toast(err.message, 'bad'); }
  }
});


/* =====================================================================
 * Features: switch parts of the app on/off so a one-person shop sees only what it uses
 * ===================================================================== */
const FEATURE_LIST = [
  ['MultiStore', 'Several stores & warehouse', 'Transfers between stores, a warehouse, opening new stores and store-by-store reports', 'truck'],
  ['Staff', 'Staff accounts', 'Other people use the app with their own name and PIN: users, roles and who-sold-what', 'users'],
  ['Shifts', 'Till shifts', 'Open and close the till with a cash count at the end of the day', 'clock'],
  ['Credit', 'Customer credit', 'Sell on credit and keep a credit book with what each customer owes', 'book'],
  ['Suppliers', 'Suppliers & purchases', 'Record deliveries from suppliers, their invoice numbers and what you paid them', 'box'],
  ['Money', 'Expenses & other income', 'Record rent, transport, salaries and other money in or out', 'wallet'],
  ['OnlineShop', 'Online shop & orders', 'Your WhatsApp online shop and the Orders screen', 'bag'],
  ['Contracts', 'Quotations & invoices', 'Quotes, invoices with deposits and payments for contract work', 'file']
];
const PRESETS = [
  ['SOLO', 'Just me, one shop', 'I do everything myself. No staff accounts, shifts, other stores or transfers.', { MultiStore: false, Staff: false, Shifts: false }],
  ['SMALL', 'One shop with staff', 'Helpers sell with their own PIN; till shifts. No other stores.', { MultiStore: false, Staff: true, Shifts: true }],
  ['MULTI', 'Several stores', 'Everything: stores, warehouse, transfers, staff and shifts.', { MultiStore: true, Staff: true, Shifts: true }]
];
function canChangeFeatures() { return isOwner() || (can('FEATURES_MANAGE') && bool(setting('ManagersCanChangeFeatures') === undefined ? true : setting('ManagersCanChangeFeatures'))); }
function featureBanner() {
  if (S.snap && S.snap.demo) return '';
  if (setting('FeaturePreset') || !isOwner() || S.ui.featureBannerHidden || S.view === 'admin') return '';
  return `<div class="card feat-banner"><div class="grow"><b>Make the app fit your business</b><div class="muted small">Hide the menus you don't use — e.g. choose "Just me, one shop" if you work alone.</div></div>
    <button class="btn primary sm" data-act="features-open">Choose</button><button class="btn ghost sm" data-act="features-later">Later</button></div>`;
}
function adminFeatures() {
  const on = {}; FEATURE_LIST.forEach((f) => { on[f[0]] = feature(f[0]); });
  const preset = setting('FeaturePreset') || '';
  return `<div class="card"><h3>How does this business work?</h3>
      <div class="presets">${PRESETS.map((p) => `<button class="preset ${preset === p[0] ? 'on' : ''}" data-act="feature-preset" data-p="${p[0]}"><b>${esc(p[1])}</b><span>${esc(p[2])}</span></button>`).join('')}</div>
      <p class="muted small" style="margin:.6rem 0 0">A preset only changes stores, staff and shifts. Your other choices below stay as they are.</p></div>
    <div class="card" style="margin-top:1rem"><h3>Features ${preset === 'CUSTOM' ? '<span class="badge">custom</span>' : ''}</h3>
      <p class="muted small" style="margin-top:0">Switch off what you don't use and its menus disappear. Nothing is deleted — switch it back on any time.</p>
      ${FEATURE_LIST.map((f) => `<label class="feat-row"><span class="fi">${icon(f[3])}</span><span class="grow"><b>${esc(f[1])}</b><span class="muted small">${esc(f[2])}</span></span>
        <input type="checkbox" class="switch" data-act="feature-toggle" data-k="${f[0]}" ${on[f[0]] ? 'checked' : ''}></label>`).join('')}</div>
    ${isOwner() ? `<div class="card" style="margin-top:1rem"><label class="feat-row" style="border:0;padding:0"><span class="fi">${icon('shield')}</span><span class="grow"><b>Managers may change features</b>
        <span class="muted small">When off, only you (the owner) can change this page.</span></span>
        <input type="checkbox" class="switch" data-act="feature-managers" ${bool(setting('ManagersCanChangeFeatures') === undefined ? true : setting('ManagersCanChangeFeatures')) ? 'checked' : ''}></label></div>` : ''}`;
}
async function saveFeatures(body, msg) {
  if (!S.session.token) { toast('Needs internet: log out and in again while connected', 'bad'); render(); return; }
  try {
    const r = await adminCall('setFeatures', body);
    const put = (k, v) => { const row = (S.snap.settings || []).find((x) => x.Key === k); if (row) row.Value = v; else (S.snap.settings = S.snap.settings || []).push({ Key: k, Value: v }); };
    Object.keys(r.features).forEach((k) => put('Feature_' + k, r.features[k]));
    put('FeaturePreset', r.preset); put('ManagersCanChangeFeatures', r.managersCanChange);
    await persist.snap();
    toast(msg || 'Saved', 'ok');
  } catch (e) { toast(e.message, 'bad'); }
  render();
}
Object.assign(ACT, {
  'features-open': () => { S.view = 'admin'; S.ui.adminTab = 'features'; render(); },
  'features-later': () => { S.ui.featureBannerHidden = true; render(); },
  'feature-preset': (el) => { const p = PRESETS.find((x) => x[0] === el.dataset.p); saveFeatures({ preset: 'CUSTOM', features: p[3] }, p[1] + ' — menus updated'); },
  'feature-toggle': (el) => saveFeatures({ features: { [el.dataset.k]: el.checked } }, (el.checked ? 'Switched on: ' : 'Hidden: ') + FEATURE_LIST.find((f) => f[0] === el.dataset.k)[1]),
  'feature-managers': (el) => saveFeatures({ managersCanChange: el.checked }, el.checked ? 'Managers may change features' : 'Only you can change features'),
  'nav-more': () => showModal(() => {
    const items = navItems();
    return `<div class="modal-head"><h2>More</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
      <div class="more-grid">${items.map((i) => `<button class="${S.view === i[0] ? 'on' : ''}" data-act="nav-pick" data-view="${i[0]}">${icon(i[1])}<span>${esc(i[2])}</span></button>`).join('')}</div>`;
  }),
  'nav-pick': (el) => { closeModal(); ACT.go(el); }
});
/* intakeSimple(): see v2.2 below */
/* =====================================================================
 * v2.1.1 — payment types, business types and units, first-run shop, discounts, credit approval,
 * stock history, Add/Remove stock, full product edit, product categories, cash book, orders
 * ===================================================================== */

/* ---------- payment types ---------- */
const PAY_DEFAULTS = [
  ['USD_CASH', 'USD cash', 'USD', 'cash', true], ['LRD_CASH', 'LRD cash', 'LRD', 'cash', true], ['MOMO_MTN', 'MTN MoMo LRD', 'LRD', 'mobile', true],
  ['MOMO_MTN_USD', 'MTN MoMo USD', 'USD', 'mobile', false], ['MOMO_ORANGE', 'Orange Money LRD', 'LRD', 'mobile', true],
  ['MOMO_ORANGE_USD', 'Orange Money USD', 'USD', 'mobile', false], ['BANK_LRD', 'Bank transfer LRD', 'LRD', 'bank', false],
  ['BANK_USD', 'Bank transfer USD', 'USD', 'bank', false], ['CREDIT', 'On credit', '', 'credit', true]
];
const KIND_ICON = { cash: 'cash', mobile: 'phone', bank: 'bank', credit: 'book' };
const POT_NAMES = [['cash', 'Cash'], ['mobile', 'Mobile money'], ['bank', 'Bank']];
/** All payment types as [code, name, currency, icon, kind, active]. Credit is shown in USD (its amount is counted in USD). */
function payTypes() {
  const list = (S.snap && S.snap.paymentTypes) || PAY_DEFAULTS.map((d) => ({ code: d[0], name: d[1], currency: d[2], kind: d[3], active: d[4] }));
  return list.map((t) => [t.code, t.name, t.currency || (t.kind === 'credit' ? 'USD' : 'LRD'), KIND_ICON[t.kind] || 'cash', t.kind, t.active !== false]);
}
const OLD_PAY_LABEL = { MOMO_MTN: 'MTN MoMo', MOMO_ORANGE: 'Orange Money', BANK: 'Bank transfer' };
function payLabel(code) { const t = payTypes().find((x) => x[0] === code); return t ? t[1] : (OLD_PAY_LABEL[code] || PAY_LABEL[code] || code); }
const isRefKind = (m) => m && (m[4] === 'mobile' || m[4] === 'bank');
function firstActiveMethod() {
  const a = payTypes().filter((x) => x[5] && x[4] !== 'credit');
  return (a.find((x) => x[0] === 'LRD_CASH') || a[0] || ['LRD_CASH'])[0];
}

/* ---------- words (labels) and units from the business type ---------- */
function L(k) {
  const l = (S.snap && S.snap.packs && S.snap.packs.labels) || {};
  return l[k] || { product: 'Product', products: 'Products', customer: 'Customer', customers: 'Customers' }[k];
}
const lc = (s) => String(s || '').toLowerCase();
const bizTypes = () => (S.snap && S.snap.packs && S.snap.packs.types) || [];
const bizType = (id) => bizTypes().find((t) => t.id === id);
const itemTypes = () => (S.snap && S.snap.packs && S.snap.packs.itemTypes) || [{ id: 'GENERAL', name: 'General goods', units: ['piece', 'pack', 'carton', 'dozen', 'set', 'bundle', 'box'] }];
function itemTypeOf(cat) {
  const c = (S.snap.categories || []).find((x) => x.Type === 'PRODUCT' && x.Name === cat);
  return (c && c.ItemType) || 'GENERAL';
}
/** "Sold by" choices for a category: its item type's units, then the shop's business-type units. */
function unitsFor(cat, keep) {
  const it = itemTypes().find((t) => t.id === itemTypeOf(cat)) || itemTypes()[0];
  const out = [];
  (it.units || []).concat((S.snap.packs && S.snap.packs.storeUnits) || []).forEach((u) => { if (out.indexOf(u) < 0) out.push(u); });
  if (keep && out.indexOf(keep) < 0) out.unshift(keep);
  return out;
}
function unitOptions(cat, value) {
  const us = unitsFor(cat, value);
  return us.map((u) => `<option ${u === value ? 'selected' : ''}>${esc(u)}</option>`).join('') + '<option value="__other">Other…</option>';
}
/** A real dropdown (the datalist arrow does nothing on Android) + "Other…" that opens a text box. */
function unitSelect(cat, value) {
  value = value || unitsFor(cat)[0] || 'piece';
  return `<div class="field" data-units><label>Sold by (unit)</label><select name="unit" data-input="unit-pick">${unitOptions(cat, value)}</select>
    <input name="unit_other" type="text" maxlength="30" placeholder="Type the unit, e.g. bucket" style="display:none;margin-top:.4rem">
    <div class="muted small">What one sale counts. The price is for 1 of these.</div></div>`;
}
function readUnit(f) {
  const s = f.elements.unit; if (!s) return '';
  if (s.value === '__other') return (f.elements.unit_other.value || '').trim();
  return String(s.value || '').trim();
}
function catSelect(cats, value, extra) {
  return `<select name="category" data-input="unit-cat" ${extra || ''}>${cats.map((c) => `<option ${c.Name === value ? 'selected' : ''}>${esc(c.Name)}</option>`).join('')}</select>`;
}
const productCats = () => (S.snap.categories || []).filter((c) => c.Type === 'PRODUCT');

/* ---------- discounts ---------- */
function discountAsk() {
  const t = cartTotals();
  const lim = num(setting('DiscountLimitPct'));
  const unlimited = can('POS_DISCOUNT_UNLIMITED');
  const v = prompt('Discount — enter a % (e.g. 5%) or an amount in USD (e.g. 2.50). 100% = give it away free.' + (unlimited ? '' : '\nMaximum ' + lim + '%'), '');
  if (v === null) return;
  let usd = /%$/.test(v.trim()) ? t.sub * num(v.replace('%', '')) / 100 : num(v);
  usd = Math.min(Math.max(0, usd), t.sub);
  const pct = t.sub ? usd / t.sub * 100 : 0;
  S.cart.discountReason = '';
  if (pct > lim + 0.001) {
    if (!unlimited) { toast('Discount above ' + lim + '% needs the owner or a manager' + (S.session.offline ? ' (online)' : ''), 'bad'); return; }
    if (!confirm('This discount is ' + Math.round(pct * 10) / 10 + '% — above the shop\'s limit of ' + lim + '%.\nThe owner will see it in Reports → Discounts above limit.\n\nGive it?')) return;
    let why = '';
    while (!why) {
      why = prompt('Short reason for this discount (required), e.g. "Old stock", "Gift for pastor":', '');
      if (why === null) return;
      why = why.trim();
    }
    S.cart.discountReason = why.slice(0, 200);
  }
  S.cart.discountUSD = r2(usd);
  render();
}

/* ---------- checkout ---------- */
function checkoutModal() {
  const { t, paidUSD, remainUSD } = coPaid();
  const all = payTypes();
  const methods = all.filter((x) => x[5] && (x[4] !== 'credit' || (can('CREDIT_SALE') && feature('Credit'))));
  if (!methods.some((x) => x[0] === co.method) && methods.length) co.method = methods[0][0];
  const m = all.find((x) => x[0] === co.method) || methods[0];
  const remainInCur = (m[2] === 'USD' ? Math.max(0, remainUSD) : Math.max(0, remainUSD * rate())) * feeMul(m[0]);
  const suggest = m[2] === 'USD' ? r2(remainInCur) : Math.ceil(remainInCur);
  const cust = S.cart.customerId ? customers().find((c) => c.CustomerID === S.cart.customerId) : null;
  const change = -remainUSD;
  const done = remainUSD <= 0.005;
  const free = t.due <= 0.005;
  const over = creditOver();
  return `<div class="modal-head"><h2>${free ? 'Free sale' : 'Take payment'}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    ${dueBlock(t)}
    ${free ? `<div class="card flat" style="background:var(--warn-soft);border-color:transparent">${icon('alert', 'sm')} Nothing to pay: the discount covers everything${S.cart.discountReason ? ' (' + esc(S.cart.discountReason) + ')' : ''}. The items leave the stock and the sale is listed under <b>Discounts above limit</b> in Reports.</div>` : ''}
    ${co.tenders.map((x, i) => `<div class="tender"><span>${esc(payLabel(x.method))}${x.reference ? ' · ' + esc(x.reference) : ''}</span>
      <span class="row"><b class="num">${fmtCur(x.amount, x.currency)}</b><button class="btn ghost icon sm" data-act="co-del" data-i="${i}">${icon('x', 'sm')}</button></span></div>`).join('')}
    ${!done ? `<div class="methods">${methods.map((x) => `<button class="btn ${co.method === x[0] ? 'on' : ''}" data-act="co-method" data-m="${x[0]}">${icon(x[3])}${esc(x[1])}</button>`).join('')}</div>
      ${co.method === 'CREDIT' && !cust ? `<div class="card flat row between" style="background:var(--warn-soft);border-color:transparent"><span>Credit sales need a ${esc(lc(L('customer')))}.</span><button class="btn sm primary" data-act="pick-customer">${icon('user', 'sm')} Choose ${esc(lc(L('customer')))}</button></div>` : `
      <div class="grid2">
        <div class="field"><label for="co-amt">Amount received (${m[2]})</label>
          <input id="co-amt" type="number" inputmode="decimal" step="any" value="${suggest}" data-input="co-amt" class="bigin"></div>
        ${isRefKind(m) ? `<div class="field"><label for="co-ref">Transaction ID <span class="muted small">(printed on the receipt)</span></label><input id="co-ref" type="text" autocomplete="off"></div>` : '<div></div>'}
      </div>
      ${co.method === 'CREDIT' && cust && num(cust.CreditLimitUSD) > 0 ? `<div class="muted small" style="margin:-.3rem 0 .5rem">${esc(cust.Name)} owes ${fmtUSD(cust.BalanceUSD)} · limit ${fmtUSD(cust.CreditLimitUSD)}</div>` : ''}
      <div class="quick">${m[2] === 'LRD' && co.method === 'LRD_CASH' ? [500, 1000, 2000, 5000].map((v) => `<button class="btn sm" data-act="co-quick" data-v="${v}">+${v}</button>`).join('') : ''}
        ${m[2] === 'USD' && co.method === 'USD_CASH' ? [1, 5, 10, 20, 50, 100].map((v) => `<button class="btn sm" data-act="co-quick" data-v="${v}">$${v}</button>`).join('') : ''}</div>
      ${feeNote(m, remainUSD)}<div class="co-live" id="co-live">${coLive(suggest)}</div>
      <button class="btn soft block" style="margin-top:.6rem" data-act="co-add">${icon('plus', 'sm')} Add as part payment</button>`}` : ''}
    ${over && done ? `<div class="card flat" style="background:var(--warn-soft);border-color:transparent;margin-top:.6rem">${icon('alert', 'sm')} <b>Over the credit limit.</b> ${esc(over.cust.Name)} will owe ${fmtUSD(over.after)} — limit ${fmtUSD(over.limit)}.
      ${co.approvedBy ? `<div class="ok" style="margin-top:.3rem">${icon('check', 'sm')} Approved by ${esc(userName(co.approvedBy))}</div>` : ' The owner or a manager must approve.'}</div>` : ''}
    <div class="totals">
      <div class="line"><span>Paid</span><span class="num">${fmtUSD(paidUSD)}</span></div>
      ${!done ? `<div class="line"><b>Still to pay</b><b class="num">${fmtUSD(remainUSD)} · ${fmtLRD(remainUSD * rate())}</b></div>` : free ? '' : `
      <div class="line change"><span>Change</span><span class="num">${co.changeCurrency === 'USD' ? fmtUSD(change) : fmtLRD(change * rate())}</span></div>
      <div class="row"><span class="muted small">Give change in</span>
        ${curTwo() ? `<button class="btn sm ${co.changeCurrency === 'LRD' ? 'primary' : ''}" data-act="co-change" data-c="LRD">${esc(curName('LRD'))}</button>` : ''}
        <button class="btn sm ${co.changeCurrency === 'USD' || !curTwo() ? 'primary' : ''}" data-act="co-change" data-c="USD">${esc(curName('USD'))}</button></div>`}
    </div>
    <button class="btn accent block big" style="margin-top:1rem" data-act="co-finish" id="co-finish" ${done || (co.method !== 'CREDIT' || cust) ? '' : 'disabled'}>${icon('check')} ${free ? 'Give away free' : over && done && !co.approvedBy ? 'Ask for approval' : 'Complete sale'}</button>`;
}

/** Credit in this sale pushes the customer over their limit? → { cust, after, limit } */
function creditOver() {
  if (!co) return null;
  const credit = co.tenders.filter((x) => x.method === 'CREDIT').reduce((a, x) => a + toUSD(x.amount, x.currency), 0);
  if (!(credit > 0.004) || !S.cart.customerId) return null;
  const c = customers().find((x) => x.CustomerID === S.cart.customerId);
  if (!c || !(num(c.CreditLimitUSD) > 0)) return null;
  const after = num(c.BalanceUSD) + credit;
  return after > num(c.CreditLimitUSD) + 0.01 ? { cust: c, after, limit: num(c.CreditLimitUSD) } : null;
}
const canApproveMe = () => isOwner() || can('CUSTOMER_MANAGE');

/** Complete-sale button: free sales, credit approval, then finishSale. */
function coFinish() {
  const amtEl = $('#co-amt');
  if (amtEl && coPaid().remainUSD > 0.005) {
    const m = payTypes().find((x) => x[0] === co.method);
    const amt = num(amtEl.value);
    const usd = (m[2] === 'USD' ? amt : amt / rate()) / feeMul(m[0]);
    if (!(amt > 0)) { toast('Enter the amount received', 'bad'); return; }
    if (usd + 0.005 < coPaid().remainUSD) { toast('Not enough — add it as a part payment, then take the rest', 'bad'); return; }
    co.tenders.push({ method: m[0], currency: m[2], amount: amt, reference: $('#co-ref') ? $('#co-ref').value.trim() : '' });
    if (m[2] === 'USD' && usd - coPaid().remainUSD > 0.004 && !co._chgSet) co.changeCurrency = 'LRD';
  }
  const t = cartTotals();
  if (t.total <= 0.005 && !confirm('Give these items away free? They leave the stock and the owner sees it in Reports.')) return;
  const over = creditOver();
  if (over && !co.approvedBy) {
    if (canApproveMe()) {
      if (!confirm(over.cust.Name + ' will owe ' + fmtUSD(over.after) + ' — more than the limit of ' + fmtUSD(over.limit) + '.\n\nApprove this credit sale?')) { refreshModal(); return; }
      co.approvedBy = S.session.user.UserID;
    } else { S.ui.apWho = ''; S.ui.apErr = ''; showModal(approvalModal); return; }
  }
  finishSale();
}

/** The owner or a manager types their PIN on this phone (offline: their selling PIN). */
function approvers() {
  const me = store().StoreID;
  return (S.snap.users || []).filter((u) => u.Status === 'ACTIVE' && u.UserID !== S.session.user.UserID &&
    (String(u.Permissions || '').split(',').some((p) => p === '*' || p === 'CUSTOMER_MANAGE')) &&
    (u.StoreIDs === 'ALL' || String(u.StoreIDs || '').split(',').indexOf(me) >= 0 || String(u.Permissions) === '*'));
}
function approvalModal() {
  const over = creditOver();
  const list = approvers();
  const online = navigator.onLine && S.session.token && !S.session.offline;
  return `<div class="modal-head"><h2>Approval needed</h2><button class="btn ghost icon" data-act="back-checkout">${icon('x')}</button></div>
    ${over ? `<p><b>${esc(over.cust.Name)}</b> will owe <b>${fmtUSD(over.after)}</b> — the credit limit is ${fmtUSD(over.limit)}.</p>` : ''}
    <p class="muted small">The owner or a manager approves by typing their PIN on this phone.${online ? '' : ' No internet: they use their <b>selling PIN</b> (Sync → My PIN).'}</p>
    ${list.length ? `<form data-form="approve">
      <div class="field"><label>Who approves?</label><select name="who">${list.map((u) => `<option value="${esc(u.UserID)}" ${S.ui.apWho === u.UserID ? 'selected' : ''}>${esc(u.FullName)}</option>`).join('')}</select></div>
      <div class="field"><label>Their PIN</label><input name="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="8" required class="bigin"></div>
      ${S.ui.apErr ? `<div class="warn" style="margin-bottom:.5rem">${esc(S.ui.apErr)}</div>` : ''}
      <div class="row" style="gap:.5rem"><button class="btn ghost" type="button" data-act="back-checkout">Back</button><button class="btn primary grow" type="submit">${icon('check', 'sm')} Approve</button></div></form>`
      : '<div class="empty">Nobody on this phone can approve. Ask the owner, or take another payment.</div>'}`;
}
async function approveSubmit(f) {
  const who = f.who.value; const pin = f.pin.value.trim();
  S.ui.apWho = who; S.ui.apErr = '';
  const btn = f.querySelector('[type=submit]'); btn.disabled = true;
  const online = navigator.onLine && S.session.token && !S.session.offline;
  try {
    if (online) {
      await adminCall('approvePin', { approverId: who, pin, what: 'credit above the limit' });
    } else {
      const u = (S.snap.users || []).find((x) => x.UserID === who);
      if (!u || !u.PinHash) throw new Error((u ? u.FullName : 'They') + ' has no selling PIN on this phone. Connect to the internet, or set one in Sync → My PIN.');
      if ((await hashPin(pin, u.PinSalt)) !== u.PinHash) throw new Error('Wrong PIN');
    }
    co.approvedBy = who;
    toast('Approved by ' + userName(who), 'ok');
    showModal(checkoutModal);
    finishSale();
  } catch (e) {
    S.ui.apErr = e.message; refreshModal();
  }
}

/* ---------- customer repayment: the method decides the currency ---------- */
function collectModal(c) {
  const ms = payTypes().filter((m) => m[5] && m[4] !== 'credit');
  const first = ms[0] || ['LRD_CASH', 'LRD cash', 'LRD'];
  return `<div class="modal-head"><h2>Payment from ${esc(c.Name)}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <div class="due"><div class="usd">${fmtUSD(c.BalanceUSD)}</div><div class="lrd">owed · ${fmtLRD(c.BalanceUSD * rate())}</div></div>
    <form data-form="collect" data-id="${esc(c.CustomerID)}">
      <div class="field"><label>Paid with</label><select name="method" data-input="collect-method">${ms.map((m) => `<option value="${m[0]}">${esc(m[1])}</option>`).join('')}</select></div>
      <div class="grid2"><div class="field"><label>Amount (<span id="col-cur">${first[2]}</span>)</label><input name="amount" type="number" step="any" inputmode="decimal" required class="bigin"></div>
        <div class="field" id="col-ref" style="${isRefKind(first) ? '' : 'display:none'}"><label>Transaction ID</label><input name="reference" type="text" autocomplete="off"></div></div>
      <button class="btn primary block" type="submit">Save payment</button></form>`;
}

/* ---------- adjust stock: Add / Remove buttons (phone keyboards have no minus sign) ---------- */
const ADJ_REASONS = [['Damaged', 'remove'], ['Lost / stolen', 'remove'], ['Expired', 'remove'], ['Used in the shop', 'remove'], ['Returned to supplier', 'remove'],
  ['Count correction', 'remove'], ['Found', 'add'], ['Returned by customer', 'add'], ['Opening stock', 'add'], ['Other', 'remove']];
function adjustModal() {
  const reason = S.ui.adjReason || 'Damaged';
  const def = (ADJ_REASONS.find((x) => x[0] === reason) || [0, 'remove'])[1];
  lines.forEach((l) => { if (!l.dirSet) l.dir = def; });
  return `<div class="modal-head"><h2>Adjust stock</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="adjust">
      <div class="field"><label>Reason</label><select name="reason" data-input="adj-reason">${ADJ_REASONS.map((x) => `<option ${x[0] === reason ? 'selected' : ''}>${x[0]}</option>`).join('')}</select></div>
      <div id="lines">${lines.map((l, i) => `<div class="adj-line">
        <select class="grow" data-input="line" data-i="${i}" data-f="productId">${productOptions(l.productId)}</select>
        <div class="adj-row"><div class="seg adj-dir"><button type="button" class="${l.dir === 'remove' ? 'on bad' : ''}" data-act="adj-dir" data-i="${i}" data-d="remove">${icon('minus', 'sm')} Remove</button>
          <button type="button" class="${l.dir === 'add' ? 'on ok' : ''}" data-act="adj-dir" data-i="${i}" data-d="add">${icon('plus', 'sm')} Add</button></div>
          <input type="number" inputmode="decimal" step="any" min="0" placeholder="How many" value="${esc(l.qty)}" data-input="line" data-i="${i}" data-f="qty" class="adj-qty">
          <button class="btn ghost icon sm" type="button" data-act="line-del" data-i="${i}" ${lines.length < 2 ? 'disabled' : ''}>${icon('trash', 'sm')}</button></div>
        <div class="muted small adj-now">In stock now: ${fmtQty(stockMap()[l.productId] || 0)} ${esc((productById(l.productId) || {}).Unit || '')}</div></div>`).join('')}</div>
      <button class="btn sm" type="button" data-act="line-add" data-kind="adjust">${icon('plus', 'sm')} Add another product</button>
      <button class="btn primary block" style="margin-top:1rem" type="submit">Save adjustment</button></form>`;
}

/* ---------- stock history of a product ---------- */
const canHistory = () => canAny('STOCK_ADJUST', 'STOCK_INTAKE', 'PRODUCT_MANAGE', 'REPORTS_STORE', 'REPORTS_ALL', 'TRANSFER_DISPATCH', 'TRANSFER_RECEIVE');
async function loadHistory() {
  const ids = pdItems().map((x) => x.ProductID);
  S.ui.hist = { loading: true, ids }; refreshModal();
  if (!navigator.onLine || !S.session.token || S.session.offline) { S.ui.hist = { offline: true, ids }; refreshModal(); return; }
  try { const r = await adminCall('stockHistory', { productIds: ids }); S.ui.hist = Object.assign(r, { ids }); }
  catch (e) { S.ui.hist = { error: e.message, ids }; }
  refreshModal();
}
/** Records on this phone not synced yet that change these products' stock. */
function localMoves(ids) {
  const want = new Set(ids); const out = [];
  S.queue.filter((q) => q.status === 'pending' || q.status === 'failed').forEach((q) => {
    const r = q.rec;
    const add = (pid, qty, what) => { if (want.has(pid)) out.push({ at: r.timestamp, productId: pid, what, qty, note: r.reason || r.invoiceNo || '', ref: r.receiptNo || '', user: userName(r.userId) }); };
    if (r.type === 'sale') r.items.forEach((i) => add(i.productId, -num(i.qty), 'Sold'));
    if (r.type === 'stockAdjust') r.items.forEach((i) => add(i.productId, num(i.qty), r.reason === 'Shelf count' ? 'Counted' : 'Adjusted'));
    if (r.type === 'stockIntake') r.items.forEach((i) => add(i.productId, num(i.qty), 'Received'));
  });
  return out.reverse();
}
function historyModal() {
  const items = pdItems(); const cur = items[0] || {};
  const h = S.ui.hist || {};
  const multi = items.length > 1;
  const local = localMoves(items.map((x) => x.ProductID));
  const row = (m, unsynced) => {
    const p = productById(m.productId) || {};
    return `<div class="h-row"><span class="h-q ${m.qty < 0 ? 'neg' : 'pos'}">${m.qty > 0 ? '+' : '−'}${fmtQty(Math.abs(m.qty))}</span>
      <span class="grow"><b>${esc(m.what)}</b>${multi && (m.label || optLabel(p)) ? ' · ' + esc(m.label || optLabel(p)) : ''}${unsynced ? ' <span class="badge warn">not synced</span>' : ''}
        <div class="muted small">${fmtDate(m.at)}${m.ref ? ' · ' + esc(m.ref) : ''}${m.note && m.note !== m.what ? ' · ' + esc(m.note) : ''}${m.user ? ' · ' + esc(m.user) : ''}</div></span>
      ${m.after !== undefined ? `<span class="right num"><b>${fmtQty(m.after)}</b><div class="muted small">after</div></span>` : '<span></span>'}</div>`;
  };
  return `<div class="modal-head"><h2>Stock history</h2><button class="btn ghost icon" data-act="pd-back">${icon('x')}</button></div>
    <p style="margin-top:0"><b>${esc(cur.Name || '')}</b> at ${esc(store().Name)} · now <b>${fmtQty(items.reduce((a, x) => a + (stockMap()[x.ProductID] || 0), 0))} ${esc(cur.Unit || '')}</b></p>
    ${local.length ? `<div class="h-list">${local.map((m) => row(m, true)).join('')}</div>` : ''}
    ${h.loading ? '<div class="empty">Loading…</div>' : h.offline ? '<div class="ro-banner">Needs internet to show the full history. Above: what this phone has not synced yet.</div>'
      : h.error ? `<div class="empty">${esc(h.error)}</div>`
      : h.moves ? (h.moves.length ? `<div class="h-list">${h.moves.map((m) => row(m)).join('')}</div>${h.total > h.moves.length ? `<p class="muted small">Newest ${h.moves.length} of ${h.total} shown.</p>` : ''}` : '<div class="empty">No stock movements yet.</div>') : ''}
    <button class="btn block" style="margin-top:.8rem" data-act="pd-back">${icon('arrow', 'sm')} Back to the product</button>`;
}

/* ---------- edit product: the same fields as New product ---------- */
function productForm(p) {
  p = p || { PriceCurrency: 'USD', Status: 'ACTIVE' };
  const cats = productCats();
  if (p.Category && !cats.some((c) => c.Name === p.Category)) cats.unshift({ Name: p.Category });
  const grp = p.GroupID ? (S.admin && S.admin.products || []).filter((x) => x.GroupID === p.GroupID) : [];
  const shopOn = feature('OnlineShop');
  const ph = S.ui.pePhoto;
  const img = ph || (S.ui.peNoPhoto ? '' : p.ImageURL);
  const word = optWord(p);
  if (!S.ui.peVars) S.ui.peVars = [];
  const sp = num(p.SalePrice) > 0 ? p.SalePrice : '';
  return `<div class="modal-head"><h2>Edit ${esc(lc(L('product')))}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="product" data-id="${esc(p.ProductID || '')}" class="np">
      <div class="np-photo"><div class="np-pic">${img ? `<img src="${esc(ph ? ph : imgSmall(img))}" alt="" referrerpolicy="no-referrer">` : `<span>${icon('image')}</span>`}</div>
        <div class="np-pbtns"><b>Photo</b>${grp.length ? ` <span class="muted small">of ${esc(optLabel(p))}</span>` : ''}
          <div class="row" style="gap:.4rem;margin-top:.4rem;flex-wrap:wrap">
            <button type="button" class="btn sm" data-act="pe-pick" data-src="gallery">${icon('image', 'sm')} ${img ? 'Change photo' : 'Add photo'}</button>
            <button type="button" class="btn sm ghost" data-act="pe-pick" data-src="camera">${icon('camera', 'sm')} Take photo</button>
            ${img ? `<button type="button" class="btn sm ghost" data-act="pe-photo-clear">Remove</button>` : ''}</div></div>
        <input type="file" id="pe-gallery" accept="image/*" hidden><input type="file" id="pe-camera" accept="image/*" capture="environment" hidden></div>
      <div class="field"><label>Name${grp.length ? ' <span class="muted small">(all ' + grp.length + ' ' + esc(lc(word)) + 's)</span>' : ''}</label><input name="name" type="text" required value="${esc(p.Name || '')}"></div>
      <div class="grid2"><div class="field"><label>Category</label>${catSelect(cats, p.Category)}</div>${unitSelect(p.Category || (cats[0] || {}).Name, p.Unit)}</div>
      <div class="grid3"><div class="field"><label>Currency</label><select name="priceCurrency"><option ${p.PriceCurrency === 'USD' ? 'selected' : ''}>USD</option><option ${p.PriceCurrency === 'LRD' ? 'selected' : ''}>LRD</option></select></div>
        ${can('VIEW_COST_PROFIT') ? `<div class="field"><label>Cost price</label><input name="costPrice" type="number" step="any" inputmode="decimal" value="${esc(p.CostPrice === undefined ? '' : p.CostPrice)}"></div>` : '<div></div>'}
        <div class="field"><label>Selling price</label><input name="sellingPrice" type="number" step="any" inputmode="decimal" required value="${esc(p.SellingPrice || '')}"></div></div>
      ${grp.length ? `<div class="grid2"><div class="field"><label>${esc(word)}</label><input name="colour" type="text" value="${esc(p.Colour || '')}" maxlength="30"></div>
        <div class="field"><label>Size</label><input name="size" type="text" value="${esc(p.Size || '')}" maxlength="30"></div></div>` : ''}
      <div class="field"><label>Weight of one unit (kg) <span class="muted small">— optional, used to share shipping costs by weight</span></label><input name="weightKg" type="number" step="any" min="0" value="${esc(p.WeightKg || '')}" style="max-width:170px"></div>
      <div class="grid2"><div class="field"><label>Warn me when stock gets down to</label><input name="reorderLevel" type="number" step="any" min="0" value="${esc(p.ReorderLevel || '')}"></div>
        <div class="field"><label>Status</label><select name="status"><option value="ACTIVE" ${p.Status === 'ACTIVE' ? 'selected' : ''}>Active</option><option value="INACTIVE" ${p.Status === 'INACTIVE' ? 'selected' : ''}>Not sold any more</option></select></div></div>
      <details class="np-more" ${num(p.PieceYards) > 0 ? 'open' : ''}><summary>Sold as a full piece too</summary>
        <div class="grid2"><div class="field"><label>Yards in a full piece <span class="muted small">(empty = not sold by the piece)</span></label><input name="pieceYards" type="number" step="any" min="0" value="${esc(p.PieceYards || '')}"></div>
        <div class="field"><label>Price of a full piece</label><input name="piecePrice" type="number" step="any" min="0" value="${esc(p.PiecePrice || '')}"></div></div></details>
      ${shopOn ? `<div class="np-online"><label class="check" style="margin:0"><input type="checkbox" name="showOnline" ${p.ShowOnline === false || String(p.ShowOnline).toUpperCase() === 'FALSE' ? '' : 'checked'}> Show in the online shop</label>
        <div class="field"><label>Description for customers</label><textarea name="description" rows="2">${esc(p.Description || '')}</textarea></div>
        <div class="grid2"><div class="field"><label>Label</label><select name="onlineTag"><option value="">None</option><option value="NEW" ${p.OnlineTag === 'NEW' ? 'selected' : ''}>New</option><option value="FEATURED" ${p.OnlineTag === 'FEATURED' ? 'selected' : ''}>Featured</option></select></div>
          <div class="field"><label>Sale price <span class="muted small">(empty = no sale)</span></label><input name="salePrice" type="number" step="any" min="0" inputmode="decimal" value="${esc(sp)}"></div></div>
        <label class="check"><input type="checkbox" name="personalise" ${bool(p.Personalise) ? 'checked' : ''}> Made to order (customer types name / colours)</label>
        <div class="field"><label>Ready in (days)</label><input name="leadDays" type="number" min="0" step="1" value="${esc(p.LeadDays || '')}"></div></div>` : ''}
      <details class="np-more"><summary>Code and barcode</summary>
        <div class="grid2"><div class="field"><label>Product code (SKU)</label><input name="sku" type="text" value="${esc(p.SKU || '')}"></div><div class="field"><label>Barcode</label><input name="barcode" type="text" value="${esc(p.Barcode || '')}"></div></div></details>
      <div class="np-vars pe-vars"><b>${grp.length ? esc(word) + 's and sizes' : 'Colours and sizes'}</b>
        ${grp.length ? `<div class="pe-grp">${grp.map((x) => `<span class="chip ${x.ProductID === p.ProductID ? 'on' : ''}">${colourSwatch(x.Colour)}${esc(optLabel(x) || '—')}</span>`).join('')}</div>`
          : `<p class="muted small" style="margin:.2rem 0">Comes in more colours or sizes, each with its own stock? Say which one this is, then add the others.</p>
             <div class="grid2"><div class="field"><label>This one is</label><input name="pe_this" type="text" maxlength="30" placeholder="e.g. Blue"></div>
               <div class="field"><label>They differ by</label><select name="pe_word">${OPTION_NAMES.map((o) => `<option>${o}</option>`).join('')}</select></div></div>`}
        ${S.ui.peVars.map((v, i) => `<div class="pe-vrow"><input name="pv_colour_${i}" type="text" maxlength="30" placeholder="${esc(word)}, e.g. Red" value="${esc(v.colour || '')}">
          <input name="pv_size_${i}" type="text" maxlength="30" placeholder="Size (optional)" value="${esc(v.size || '')}">
          <input name="pv_price_${i}" type="number" step="any" min="0" inputmode="decimal" placeholder="Price" value="${esc(v.price || '')}">
          <button type="button" class="btn ghost icon sm" data-act="pe-var-del" data-i="${i}">${icon('trash', 'sm')}</button></div>`).join('')}
        <button type="button" class="btn sm" data-act="pe-var-add">${icon('plus', 'sm')} Add ${grp.length ? esc(lc(word)) : 'a colour'} / size</button>
        ${S.ui.peVars.length ? '<div class="muted small">New ones start with no stock: add it in Stock → Add stock. Empty price = the price above.</div>' : ''}</div>
      <button class="btn primary block" style="margin-top:1rem" type="submit">Save</button></form>`;
}
function peReadVars(f) {
  f = f || $('form[data-form=product]'); if (!f) return;
  S.ui.peVars = (S.ui.peVars || []).map((v, i) => ({ colour: f.elements['pv_colour_' + i] ? f.elements['pv_colour_' + i].value : v.colour,
    size: f.elements['pv_size_' + i] ? f.elements['pv_size_' + i].value : v.size, price: f.elements['pv_price_' + i] ? f.elements['pv_price_' + i].value : v.price }));
}
/** Redraw the edit form keeping what was typed. */
function peRefresh() {
  const f = $('form[data-form=product]'); if (!f) return;
  peReadVars(f);
  const vals = {}; Array.from(f.elements).forEach((e) => { if (e.name && e.name.indexOf('pv_') !== 0) vals[e.name] = e.type === 'checkbox' ? e.checked : e.value; });
  const open = Array.from(f.querySelectorAll('details')).map((d) => d.open);
  refreshModal();
  const g = $('form[data-form=product]'); if (!g) return;
  Object.keys(vals).forEach((k) => { const e = g.elements[k]; if (!e || e.type === 'file') return; if (e.type === 'checkbox') e.checked = vals[k]; else e.value = vals[k]; });
  g.querySelectorAll('details').forEach((d, i) => { if (open[i]) d.open = true; });
  if (g.elements.unit && g.elements.unit.value === '__other') g.elements.unit_other.style.display = '';
}
async function peSave(f) {
  const id = f.dataset.id;
  const p = (S.admin && S.admin.products || []).find((x) => x.ProductID === id) || {};
  const v = (n) => (f.elements[n] ? f.elements[n].value.trim() : '');
  const ck = (n) => !!(f.elements[n] && f.elements[n].checked);
  const unit = readUnit(f);
  if (!unit) { toast('Choose or type the unit it is sold by', 'bad'); return; }
  const body = { productId: id, name: v('name'), category: v('category'), unit, priceCurrency: v('priceCurrency'), sellingPrice: num(v('sellingPrice')),
    sku: v('sku'), barcode: v('barcode'), reorderLevel: num(v('reorderLevel')), status: v('status'),
    pieceYards: v('pieceYards') === '' ? '' : num(v('pieceYards')), piecePrice: v('piecePrice') === '' ? '' : num(v('piecePrice')), applyToGroup: !!p.GroupID };
  if (!(body.sellingPrice > 0)) { toast('Enter the selling price', 'bad'); return; }
  if (f.elements.costPrice && v('costPrice') !== '') body.costPrice = num(v('costPrice'));
  if (f.elements.weightKg) body.weightKg = v('weightKg') === '' ? '' : num(v('weightKg'));
  if (f.elements.colour) { body.colour = v('colour'); body.size = v('size'); }
  if (feature('OnlineShop') && f.elements.description) {
    body.showOnline = ck('showOnline'); body.description = v('description'); body.onlineTag = v('onlineTag');
    body.salePrice = v('salePrice') === '' ? '' : num(v('salePrice'));
    body.personalise = ck('personalise'); body.leadDays = v('leadDays') === '' ? '' : num(v('leadDays'));
  }
  peReadVars(f);
  const vars = (S.ui.peVars || []).filter((x) => String(x.colour || '').trim() || String(x.size || '').trim());
  if (vars.length && !p.GroupID && !v('pe_this')) { toast('Say which colour or size this one is (This one is …)', 'bad'); return; }
  const btn = f.querySelector('[type=submit]'); btn.disabled = true; btn.textContent = 'Saving…';
  try {
    if (S.ui.pePhoto) {
      btn.textContent = 'Uploading photo…';
      body.imageUrl = (await adminCall('uploadImage', { productId: id, dataUrl: S.ui.pePhoto, name: body.name + (p.Colour ? ' ' + p.Colour : '') })).url;
    } else if (S.ui.peNoPhoto) body.imageUrl = '';
    btn.textContent = 'Saving…';
    await adminCall('upsertProduct', body);
    if (vars.length) {
      await adminCall('addVariants', { productId: id, colour: v('pe_this'), optionName: v('pe_word') || undefined,
        variants: vars.map((x) => ({ colour: String(x.colour || '').trim(), size: String(x.size || '').trim(), sellingPrice: num(x.price) || undefined })) });
    }
    S.admin = await adminCall('adminData', {});
    S.ui.pePhoto = null; S.ui.peNoPhoto = false; S.ui.peVars = null; S.shopAdmin = null;
    closeModal(); toast('Saved' + (vars.length ? ' with ' + vars.length + ' more ' + lc(optWord(p)) + (vars.length === 1 ? '' : 's') : ''), 'ok'); render(); sync(false);
  } catch (e) { toast(e.message, 'bad'); btn.disabled = false; btn.textContent = 'Save'; }
}
function openProductEdit(p) { S.ui.pePhoto = null; S.ui.peNoPhoto = false; S.ui.peVars = []; showModal(() => productForm(p), true); }

/* ---------- Admin → Categories: Products tab ---------- */
function adminCategories() {
  if (!S.cats && !S.ui.catLoading && S.session.token) setTimeout(loadCats, 0);
  if (!S.cats) return `<div class="card empty">${S.ui.catLoading || S.session.token ? 'Loading…' : 'Needs internet — log in again while connected.'}</div>`;
  const money = can('CATEGORY_MANAGE') && feature('Money');
  const prodOk = canAny('PRODUCT_MANAGE', 'CATEGORY_MANAGE');
  let t = S.ui.catType || (prodOk ? 'PRODUCT' : 'EXPENSE');
  if (t !== 'PRODUCT' && !money) t = 'PRODUCT';
  if (t === 'PRODUCT' && !prodOk) t = 'EXPENSE';
  S.ui.catType = t;
  const list = S.cats.filter((c) => c.type === t).sort((a, b) => (a.active === b.active ? a.name.localeCompare(b.name) : a.active ? -1 : 1));
  const locked = ['Contract Income', 'Delivery Fees'];
  const its = itemTypes();
  const nm = (x) => S.cats.filter((c) => c.type === x && c.active).length;
  const tabs = `<div class="seg" style="margin-bottom:.8rem">${prodOk ? `<button class="${t === 'PRODUCT' ? 'on' : ''}" data-act="cat-type" data-t="PRODUCT">${esc(L('products'))} (${nm('PRODUCT')})</button>` : ''}
      ${money ? `<button class="${t === 'EXPENSE' ? 'on' : ''}" data-act="cat-type" data-t="EXPENSE">Expenses (${nm('EXPENSE')})</button>
      <button class="${t === 'INCOME' ? 'on' : ''}" data-act="cat-type" data-t="INCOME">Income (${nm('INCOME')})</button>` : ''}</div>`;
  if (t === 'PRODUCT') {
    return `${tabs}<div class="card"><h3>Add a ${esc(lc(L('product')))} category</h3>
      <form data-form="cat-add" class="row" style="gap:.5rem;flex-wrap:wrap;align-items:flex-end">
        <div class="field grow" style="margin:0;min-width:180px"><label>Name</label><input name="name" type="text" maxlength="40" required placeholder="e.g. Shoes"></div>
        <div class="field" style="margin:0"><label>Item type <span class="muted small">(sets the units)</span></label><select name="itemType">${its.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></div>
        <button class="btn primary" type="submit">${icon('plus', 'sm')} Add</button></form>
      <p class="muted small" style="margin:.5rem 0 0">One shop can have different item types side by side — e.g. a general store with a Medicine category and a Fabric category.</p></div>
    <div class="card" style="margin-top:1rem"><h3>${esc(L('product'))} categories</h3>
      <p class="muted small" style="margin-top:-.3rem">Renaming also renames the category on its ${esc(lc(L('products')))}. Hidden categories are not offered for new ${esc(lc(L('products')))}.</p>
      ${list.map((c) => `<div class="list-item cat-item ${c.active ? '' : 'off'}"><span class="grow"><b>${esc(c.name)}</b>${c.active ? '' : ' <span class="badge">hidden</span>'}
          <div class="muted small">${num(c.products)} ${esc(lc(num(c.products) === 1 ? L('product') : L('products')))} · units: ${esc(((its.find((x) => x.id === c.itemType) || its[0]).units || []).slice(0, 5).join(', '))}…</div></span>
        <span class="cat-acts"><select data-input="cat-item" data-n="${esc(c.name)}" title="Item type">${its.map((x) => `<option value="${x.id}" ${x.id === c.itemType ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
        <button class="btn sm ghost" data-act="cat-rename" data-n="${esc(c.name)}">Rename</button>
        <button class="btn sm ${c.active ? 'ghost' : 'primary'}" data-act="cat-hide" data-n="${esc(c.name)}">${c.active ? 'Hide' : 'Show'}</button></span></div>`).join('') || '<div class="empty">No categories yet.</div>'}</div>`;
  }
  return `${tabs}<div class="card"><h3>Add a${t === 'EXPENSE' ? 'n expense' : 'n income'} category</h3>
      <form data-form="cat-add" class="row" style="gap:.5rem;flex-wrap:wrap;align-items:flex-end">
        <div class="field grow" style="margin:0;min-width:200px"><label>Name</label><input name="name" type="text" maxlength="40" required placeholder="${t === 'EXPENSE' ? 'e.g. Tape measures' : 'e.g. Embroidery orders'}"></div>
        <label class="check" style="margin:0 0 .6rem"><input type="checkbox" name="nip"> Not counted in profit (loans, owner money)</label>
        <button class="btn primary" type="submit">${icon('plus', 'sm')} Add</button></form></div>
    <div class="card" style="margin-top:1rem"><h3>${t === 'EXPENSE' ? 'Expense' : 'Income'} categories</h3>
      <p class="muted small" style="margin-top:-.3rem">Hidden categories are not offered when recording, but past entries keep them. Renaming also renames past entries.</p>
      ${list.map((c) => `<div class="list-item cat-item ${c.active ? '' : 'off'}"><span class="grow"><b>${esc(c.name)}</b>
          ${c.notInProfit ? ' <span class="badge warn">not in profit</span>' : ''}${c.active ? '' : ' <span class="badge">hidden</span>'}</span>
        <span class="cat-acts">${locked.indexOf(c.name) < 0 ? `<button class="btn sm ghost" data-act="cat-rename" data-n="${esc(c.name)}">Rename</button>` : ''}
        <button class="btn sm ghost" data-act="cat-nip" data-n="${esc(c.name)}">${c.notInProfit ? 'Count in profit' : 'Leave out of profit'}</button>
        <button class="btn sm ${c.active ? 'ghost' : 'primary'}" data-act="cat-hide" data-n="${esc(c.name)}">${c.active ? 'Hide' : 'Show'}</button></span></div>`).join('')}</div>`;
}
async function saveCat(body, msg) {
  try {
    const r = await adminCall('categorySave', Object.assign({ type: S.ui.catType || 'PRODUCT' }, body));
    S.cats = r.categories;
    // this phone gets the new list now; the others at their next sync
    S.snap.categories = r.categories.filter((c) => c.active).map((c) => ({ Type: c.type, Name: c.name, Active: true, NotInProfit: c.notInProfit, ItemType: c.itemType || '' }));
    persist.snap(); S.money = undefined;
    toast(msg, 'ok'); render(); return true;
  } catch (e) { toast(e.message, 'bad'); return false; }
}

/* ---------- business type pickers ---------- */
function typeSelect(value, name) {
  return `<select name="${name || 'businessType'}" data-input="biz-type"><option value="">— choose —</option>${bizTypes().map((t) => `<option value="${t.id}" ${t.id === value ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>`;
}
function alsoSellsBox(main, also) {
  const a = String(also || '').split(',').filter(Boolean);
  return `<details class="np-more" ${a.length ? 'open' : ''}><summary>Also sells other kinds of things? <span class="muted small">(adds their categories and units)</span></summary>
    <div class="also-grid">${bizTypes().filter((t) => t.id !== 'OTHER').map((t) => `<label class="check"><input type="checkbox" name="also" value="${t.id}" ${a.indexOf(t.id) >= 0 ? 'checked' : ''} ${t.id === main ? 'disabled' : ''}> ${esc(t.name)}</label>`).join('')}</div></details>`;
}
function typeHint(id) {
  const t = bizType(id); if (!t) return '';
  const fx = { MultiStore: 'several stores', Staff: 'staff accounts', Shifts: 'till shifts', Credit: 'selling on credit', Suppliers: 'suppliers', Money: 'expenses', OnlineShop: 'online shop', Contracts: 'quotes & invoices' };
  return `<div class="muted small type-hint">${t.categories.length ? 'Starts with: ' + esc(t.categories.map((c) => c.name).join(', ')) + '.' : 'Starts empty — add your own categories.'}
    ${t.labels[1] !== 'Products' || t.labels[3] !== 'Customers' ? ' The app says “' + esc(t.labels[1]) + '” and “' + esc(t.labels[3]) + '”.' : ''}
    ${t.suggest.length ? ' Suggested: ' + esc(t.suggest.map((k) => fx[k]).filter(Boolean).join(', ')) + '.' : ''}</div>`;
}
const readAlso = (f) => Array.from(f.querySelectorAll('input[name=also]:checked')).map((x) => x.value);

/* ---------- Admin → Stores: edit details and business type ---------- */
function adminStores() {
  const stores = S.snap.stores || [];
  return `<div class="row between" style="margin-bottom:.6rem"><span class="muted">${stores.length} location(s)</span>
      ${can('STORE_MANAGE') && feature('MultiStore') ? `<button class="btn primary" data-act="store-new">${icon('plus', 'sm')} New store</button>` : ''}</div>
    <div class="card table-wrap"><table><thead><tr><th>Code</th><th>Name</th><th>Type</th><th>Rate</th><th>Status</th><th></th></tr></thead><tbody>
    ${stores.map((s) => { const bt = bizType(s.BusinessType); return `<tr><td><span class="store-dot" style="background:${esc(s.Color || setting('ThemeColor') || '#0F766E')}"></span><b>${esc(s.Code)}</b></td>
      <td>${esc(s.Name)}<div class="muted small">${esc(s.Address || '')}${s.Phone ? ' · ' + esc(s.Phone) : ''}</div></td>
      <td>${esc(s.Type === 'SHOP' ? 'Shop' : s.Type === 'WAREHOUSE' ? 'Warehouse' : s.Type)}${s.Type === 'SHOP' ? `<div class="muted small">${bt ? esc(bt.name) : '<span class="warn-t">business type not chosen</span>'}${s.AlsoSells ? ' + ' + String(s.AlsoSells).split(',').filter(Boolean).length + ' more' : ''}</div>` : ''}</td>
      <td class="num">${s.Rate ? esc(s.Rate) : '<span class="muted">global</span>'}</td><td><span class="badge ${s.Status === 'ACTIVE' ? 'ok' : 'bad'}">${esc(s.Status)}</span></td>
      <td class="right">${can('STORE_MANAGE') ? `<button class="btn sm" data-act="store-edit" data-id="${esc(s.StoreID)}">${icon('edit', 'sm')} Edit</button>
        <button class="btn sm ghost" data-act="store-color" data-id="${esc(s.StoreID)}">${icon('palette', 'sm')} Colour</button>` : ''}
        ${can('STORE_MANAGE') && s.Status === 'ACTIVE' && feature('MultiStore') ? `<button class="btn sm danger" data-act="store-close" data-id="${esc(s.StoreID)}">Close</button>` : ''}
        ${can('STORE_MANAGE') && s.Status !== 'ACTIVE' ? `<button class="btn sm" data-act="store-reopen" data-id="${esc(s.StoreID)}">Reopen</button>` : ''}</td></tr>`; }).join('')}
    </tbody></table></div>`;
}
function storeForm() {
  const wh = bool(setting('WarehouseEnabled'));
  const bt = S.ui.sfType || '';
  return `<div class="modal-head"><h2>New store</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="store">
      <div class="field"><label>Store name</label><input name="name" type="text" required placeholder="e.g. Duala Market Shop"></div>
      <div class="grid2"><div class="field"><label>Type</label><select name="type"><option value="SHOP">Shop (sells)</option>${wh ? '<option value="WAREHOUSE">Warehouse (holds & dispatches)</option>' : ''}</select></div>
        <div class="field"><label>Phone</label><input name="phone" type="tel"></div></div>
      <div class="field"><label>What kind of business is this shop?</label>${typeSelect(bt)}<div id="type-hint">${typeHint(bt)}</div></div>
      ${alsoSellsBox(bt, '')}
      <div class="field"><label>Address / location</label><input name="address" type="text"></div>
      ${setting('RateMode') === 'PER_STORE' ? '<div class="field"><label>Starting exchange rate (optional)</label><input name="rate" type="number" step="any"></div>' : ''}
      <div class="field"><label>Store colour</label>${colorPicker('color', '')}</div>
      <p class="muted small">Next: add staff in Users, then create a device setup code for this store.</p>
      <button class="btn primary block" type="submit">Create store</button></form>`;
}
function storeEditModal(s) {
  return `<div class="modal-head"><h2>${esc(s.Code)} — shop details</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="store-edit" data-id="${esc(s.StoreID)}">
      <div class="field"><label>Name</label><input name="name" type="text" required value="${esc(s.Name)}"></div>
      <div class="grid2"><div class="field"><label>Phone</label><input name="phone" type="tel" value="${esc(s.Phone || '')}"></div>
        <div class="field"><label>Address / location</label><input name="address" type="text" value="${esc(s.Address || '')}"></div></div>
      <div class="field"><label>Receipt header <span class="muted small">(top of the receipt)</span></label><input name="receiptHeader" type="text" value="${esc(s.ReceiptHeader || '')}"></div>
      <div class="field"><label>Receipt footer <span class="muted small">(last line)</span></label><input name="receiptFooter" type="text" value="${esc(s.ReceiptFooter || '')}"></div>
      ${s.Type === 'SHOP' ? `<div class="field"><label>What kind of business is this shop?</label>${typeSelect(s.BusinessType)}<div id="type-hint">${typeHint(s.BusinessType)}</div></div>
        ${alsoSellsBox(s.BusinessType, s.AlsoSells)}
        <p class="muted small">Changing the type only <b>adds</b> its categories and units. Nothing you have is removed or renamed.</p>` : ''}
      <button class="btn primary block" type="submit">Save</button></form>`;
}

/* ---------- first-run: a blank business sets up its first shop ---------- */
function firstRunNeeded() {
  return store().StoreID === 'HQ' && isOwner() && S.session.token && !S.session.offline && !S.ui.frSkip && !S.snap.demo &&
    !(S.snap.stores || []).some((s) => s.Type === 'SHOP' && s.Status === 'ACTIVE');
}
function firstRunCard() {
  const bt = S.ui.frType || '';
  return `<div class="card first-run"><h2 style="margin-top:0">${icon('store')} Set up your shop</h2>
    <p>This phone is connected to <b>Head office (HQ)</b> — the owner's back office. HQ has <b>no stock and cannot sell</b>; it is for reports, settings and staff.
      Your shop is where the selling happens. Tell us about it and this phone moves to the shop, ready to sell.</p>
    <form data-form="first-shop">
      <div class="field"><label>Shop name</label><input name="name" type="text" required maxlength="60" placeholder="e.g. Kollie Pharmacy"></div>
      <div class="field"><label>What kind of business is it?</label>${typeSelect(bt)}<div id="type-hint">${typeHint(bt)}</div></div>
      ${alsoSellsBox(bt, '')}
      <div class="grid2"><div class="field"><label>Phone <span class="muted small">(optional)</span></label><input name="phone" type="tel"></div>
        <div class="field"><label>Address <span class="muted small">(optional)</span></label><input name="address" type="text"></div></div>
      ${firstRunCurrency()}
      <p class="muted small">You can change all of this later in Admin → Stores. Several shops? Add them there after this one.</p>
      <div class="row" style="gap:.5rem;flex-wrap:wrap"><button class="btn ghost" type="button" data-act="fr-skip">Later</button>
        <button class="btn primary grow" type="submit">${icon('check', 'sm')} Create my shop</button></div></form></div>`;
}

/* ---------- Owner settings → Payment types ---------- */
function payTypesCard() {
  if (!S.ui.ptEdit) {
    const list = (S.snap.paymentTypes || []).length ? S.snap.paymentTypes : PAY_DEFAULTS.map((d) => ({ code: d[0], name: d[1], currency: d[2], kind: d[3], active: d[4], builtin: true }));
    S.ui.ptEdit = list.map((t) => Object.assign({}, t, { builtin: t.builtin !== false }));
  }
  const L2 = S.ui.ptEdit;
  const b = L2.filter((t) => t.builtin && t.code !== 'CREDIT');
  const c = L2.filter((t) => !t.builtin);
  return `<div class="card pt-card"><h3>Payment types</h3>
    <p class="muted small" style="margin-top:-.3rem">What the till offers. Mobile money and bank in ${esc(curTwo() ? curName('USD') + ' or ' + curName('LRD') : curName('USD'))}, each switched on or off. "On credit" is controlled by Features → Credit.</p>
    <div class="pt-grid">${b.filter((t) => curTwo() || t.currency !== 'LRD').map((t) => `<div class="pt-item2"><label class="check pt-item"><input type="checkbox" data-act="pt-on" data-code="${t.code}" ${t.active ? 'checked' : ''}> ${icon(KIND_ICON[t.kind])} ${esc(t.name)}</label>
      ${t.kind === 'mobile' || t.kind === 'bank' ? `<span class="pt-fee" title="Fee the customer pays (0 for a merchant account)"><input type="number" step="any" min="0" max="20" value="${esc(t.feePct || '')}" placeholder="0" data-input="pt-fee" data-code="${t.code}">% fee</span>` : ''}</div>`).join('')}</div>
    <p class="muted small" style="margin:.2rem 0 0">Fee %: what the customer pays on top when paying this way (e.g. MoMo withdrawal fee). Use 0 for a merchant account.</p>
    <h4 style="margin:.8rem 0 .3rem">Your own</h4>
    ${c.map((t, i) => `<div class="pt-row"><input type="text" maxlength="30" value="${esc(t.name)}" data-input="pt-name" data-i="${i}" placeholder="e.g. Ecobank POS">
      <select data-input="pt-cur" data-i="${i}">${curOptions(t.currency)}</select>
      <select data-input="pt-kind" data-i="${i}">${POT_NAMES.map((k) => `<option value="${k[0]}" ${t.kind === k[0] ? 'selected' : ''}>counts as ${k[1].toLowerCase()}</option>`).join('')}</select>
      <label class="check" style="margin:0"><input type="checkbox" data-act="pt-cust-on" data-i="${i}" ${t.active ? 'checked' : ''}> on</label>
      <button class="btn ghost icon sm" data-act="pt-del" data-i="${i}" title="Remove">${icon('trash', 'sm')}</button></div>`).join('') || '<p class="muted small">None yet — e.g. Ecobank POS, cheque, LBDI transfer.</p>'}
    <div class="row" style="gap:.5rem;margin-top:.6rem;flex-wrap:wrap"><button class="btn sm" data-act="pt-add">${icon('plus', 'sm')} Add your own</button>
      <button class="btn primary sm" data-act="pt-save">${icon('check', 'sm')} Save payment types</button></div></div>`;
}

/* ---------- Money → cash book (brought forward) ---------- */
async function loadCashBook(month) {
  S.ui.cb = { loading: true, month }; render();
  try { S.ui.cb = Object.assign(await adminCall('cashBook', { month }), { month }); }
  catch (e) { S.ui.cb = { error: e.message, month }; }
  render();
}
function monthOf(period) {
  const d = new Date();
  if (period === 'lastmonth') d.setMonth(d.getMonth() - 1, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
function cashBookCard(period) {
  if (!bool(setting('BroughtForward')) || store().Type !== 'SHOP') return '';
  if (period !== 'month' && period !== 'lastmonth') return `<div class="m-note">${icon('wallet', 'sm')} Brought forward is on: choose <b>This month</b> or <b>Last month</b> to see the cash book.</div>`;
  const month = monthOf(period);
  if (!navigator.onLine || !S.session.token || S.session.offline) return `<div class="card cb-card"><h3>Cash book</h3><div class="muted">Needs internet.</div></div>`;
  const cb = S.ui.cb;
  if (!cb || cb.month !== month) { setTimeout(() => loadCashBook(month), 0); return `<div class="card cb-card"><h3>Cash book</h3><div class="muted">Loading…</div></div>`; }
  if (cb.loading) return `<div class="card cb-card"><h3>Cash book</h3><div class="muted">Loading…</div></div>`;
  if (cb.error) return `<div class="card cb-card"><h3>Cash book</h3><div class="muted">${esc(cb.error)}</div></div>`;
  const mName = new Date(month + '-15').toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  if (!cb.started) {
    return `<div class="card cb-card"><h3>Cash book · ${esc(mName)}</h3>
      <p class="muted small">Start with what you have today in cash, on the MoMo phones and in the bank. After that each month opens with what the last month closed with.</p>
      ${isOwner() ? `<button class="btn primary sm" data-act="cb-open">${icon('wallet', 'sm')} Set the opening balance</button>` : '<div class="muted small">The owner sets the opening balance once.</div>'}</div>`;
  }
  if (cb.before) return `<div class="card cb-card"><h3>Cash book · ${esc(mName)}</h3><div class="muted small">The cash book starts in ${esc(cb.started)}.</div></div>`;
  const two = (o, k) => `${fmtUSD(o[k].USD)} <span class="muted">· ${fmtLRD(o[k].LRD)}</span>`;
  const first = cb.month === cb.started;
  return `<div class="card cb-card"><h3 style="margin:0 0 .5rem">Cash book · ${esc(mName)}</h3>
    <div class="cb-pots">${POT_NAMES.map((k) => `<div class="cb-pot"><div class="cb-t">${icon(KIND_ICON[k[0]], 'sm')} ${k[1]}</div>
      <div class="cb-l bf"><span>${first ? 'Opening balance' : 'Brought forward'}</span><span class="num">${two(cb.opening, k[0])}</span></div>
      <div class="cb-l"><span>+ Money in</span><span class="num">${two(cb.in, k[0])}</span></div>
      <div class="cb-l"><span>− Money out</span><span class="num">${two(cb.out, k[0])}</span></div>
      <div class="cb-l close"><span>= Closing</span><span class="num">${two(cb.closing, k[0])}</span></div></div>`).join('')}</div>
    <p class="muted small" style="margin:.5rem 0 0">${first ? '' : 'Brought forward = what last month closed with. '}Money in: sales paid (after change), credit repaid, other income. Money out: expenses, supplier payments. Each box should match your drawer, MoMo phones and bank.</p>
    ${isOwner() ? `<button class="btn ghost sm" style="margin-top:.4rem" data-act="cb-open">Change the opening balance</button>` : ''}</div>`;
}
function openingModal() {
  const cb = S.ui.cb || {};
  const o = cb.openingSet || {};
  const v = (k, c) => (o[k] && o[k][c] ? o[k][c] : '');
  return `<div class="modal-head"><h2>Opening balance</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p class="muted small">Count what ${esc(store().Name)} has right now. You do this once; afterwards every month starts with the last month's closing.</p>
    <form data-form="cb-open"><div class="field"><label>Starting month</label><input name="month" type="month" required value="${esc(cb.started || monthOf('month'))}"></div>
      <table class="cb-in"><thead><tr><th></th><th>USD</th><th>LRD</th></tr></thead><tbody>
      ${POT_NAMES.map((k) => `<tr><td>${k[1]}</td><td><input name="${k[0]}_USD" type="number" step="any" min="0" inputmode="decimal" value="${esc(v(k[0], 'USD'))}"></td><td><input name="${k[0]}_LRD" type="number" step="any" min="0" inputmode="decimal" value="${esc(v(k[0], 'LRD'))}"></td></tr>`).join('')}
      </tbody></table>
      <button class="btn primary block" type="submit" style="margin-top:.8rem">Save opening balance</button></form>`;
}

/* ---------- Reports → Discounts above limit ---------- */
function discountsCard(r) {
  const list = r.discountsOverLimit || [];
  if (!list.length) return '';
  const tot = list.reduce((a, x) => a + num(x.amountUSD), 0);
  return `<div class="card" style="margin-top:1rem"><h3>Discounts above limit <span class="muted small">(${list.length} · ${fmtUSD(tot)} · limit ${num(r.discountLimitPct)}%)</span></h3>
    ${list.slice(0, 40).map((d) => `<div class="list-item"><span class="grow"><b>${esc(d.receiptNo)}</b> · ${esc(d.user)}${r.storeIds && r.storeIds.length > 1 ? ' · ' + esc(storeName(d.storeId)) : ''}
      <div class="muted small">${fmtDate(d.timestamp)} · ${d.reason ? '“' + esc(d.reason) + '”' : '<span class="warn-t">no reason</span>'}</div></span>
      <span class="right num"><b>−${fmtUSD(d.amountUSD)}</b><div class="muted small">${fmtQty(d.pct)}%${d.totalUSD <= 0.005 ? ' · free' : ''}</div></span></div>`).join('')}</div>`;
}

/* ---------- orders: items in every WhatsApp message ---------- */
function orderItemsText(o) {
  const items = (o.Items || []).map((l) => '• ' + fmtQty(l.qty) + ' × ' + l.name + ' — ' + fmtCur(l.total, l.currency) +
    (l.custom ? ' (' + [l.custom.name ? 'name: ' + l.custom.name : '', l.custom.colours ? 'colours: ' + l.custom.colours : ''].filter(Boolean).join(', ') + ')' : ''));
  if (o.Method === 'DELIVERY' && num(o.Fee)) items.push('• Delivery' + (o.Place ? ' – ' + o.Place : '') + ' — ' + fmtCur(o.Fee, o.FeeCurrency));
  return '\n\n' + items.join('\n') + '\nTotal: ' + fmtUSD(o.TotalUSD) + ' / ' + fmtLRD(o.TotalLRD) + '\n\n';
}

/* ---------- actions and forms ---------- */
Object.assign(ACT, {
  discount: () => discountAsk(),
  'co-finish': () => coFinish(),
  adjust: () => { S.ui.adjReason = 'Damaged'; lines = [{ productId: (S.snap.products[0] || {}).ProductID, qty: '' }]; showModal(adjustModal); },
  'adj-dir': (el) => { const l = lines[+el.dataset.i]; l.dir = el.dataset.d; l.dirSet = true; refreshModal(); },
  'pd-adjust': () => { const pid = S.ui.pdSel; closeModal(); S.ui.adjReason = 'Damaged'; lines = [{ productId: pid, qty: '' }]; showModal(adjustModal); },
  'pd-history': () => { S.ui.hist = null; showModal(historyModal, true); loadHistory(); },
  'pd-back': () => { S.ui.hist = null; showModal(productCard, true); },
  'pd-edit': () => { const pid = S.ui.pdSel; const p = (S.admin.products || []).find((x) => x.ProductID === pid); if (p) openProductEdit(p); },
  'product-edit': (el) => openProductEdit((S.admin.products || []).find((p) => p.ProductID === el.dataset.id)),
  'pe-pick': (el) => { const f = $(el.dataset.src === 'camera' ? '#pe-camera' : '#pe-gallery'); f.value = ''; f.click(); },
  'pe-photo-clear': () => { S.ui.pePhoto = null; S.ui.peNoPhoto = true; peRefresh(); },
  'pe-var-add': () => { peReadVars(); S.ui.peVars.push({}); peRefresh(); },
  'pe-var-del': (el) => { peReadVars(); S.ui.peVars.splice(+el.dataset.i, 1); peRefresh(); },
  'store-edit': (el) => showModal(() => storeEditModal((S.snap.stores || []).find((x) => x.StoreID === el.dataset.id))),
  'store-new': () => { S.ui.sfType = ''; showModal(storeForm); },
  'fr-skip': () => { S.ui.frSkip = true; render(); },
  'pt-on': (el) => { const t = S.ui.ptEdit.find((x) => x.code === el.dataset.code); if (t) t.active = el.checked; },
  'pt-cust-on': (el) => { const c = S.ui.ptEdit.filter((x) => !x.builtin)[+el.dataset.i]; if (c) c.active = el.checked; },
  'pt-add': () => { if (S.ui.ptEdit.filter((x) => !x.builtin).length >= 12) { toast('At most 12 of your own', 'bad'); return; } S.ui.ptEdit.push({ code: '', name: '', currency: 'USD', kind: 'bank', active: true, builtin: false }); render(); },
  'pt-del': (el) => { const c = S.ui.ptEdit.filter((x) => !x.builtin)[+el.dataset.i]; S.ui.ptEdit = S.ui.ptEdit.filter((x) => x !== c); render(); },
  'pt-save': async (el) => {
    const on = {}; S.ui.ptEdit.filter((x) => x.builtin).forEach((x) => { on[x.code] = !!x.active; });
    const custom = S.ui.ptEdit.filter((x) => !x.builtin && String(x.name || '').trim()).map((x) => ({ code: x.code, name: x.name, currency: x.currency, kind: x.kind, active: x.active }));
    el.disabled = true;
    try {
      const fee = {}; S.ui.ptEdit.forEach((x) => { if (num(x.feePct) > 0) fee[x.code] = num(x.feePct); });
      const r = await adminCall('savePaymentTypes', { on, custom, fee });
      S.snap.paymentTypes = r.paymentTypes; persist.snap(); S.ui.ptEdit = null;
      toast('Payment types saved — other phones get them at their next sync', 'ok'); render();
    } catch (e) { toast(e.message, 'bad'); el.disabled = false; }
  },
  'cb-open': () => showModal(openingModal),
  'cat-type': (el) => { S.ui.catType = el.dataset.t; render(); }
});
Object.assign(FORMS, {
  approve: (f) => approveSubmit(f),
  collect: (f) => {
    const amt = num(f.amount.value);
    if (!(amt > 0)) { toast('Enter an amount', 'bad'); return; }
    const m = payTypes().find((x) => x[0] === f.method.value) || ['LRD_CASH', '', 'LRD'];
    enqueue('customerPayment', { customerId: f.dataset.id, method: m[0], currency: m[2], amount: amt, reference: f.reference ? f.reference.value.trim() || undefined : undefined });
    closeModal(); toast('Payment recorded: ' + fmtCur(amt, m[2]), 'ok'); render();
  },
  adjust: (f) => {
    const bad = lines.find((l) => l.productId && String(l.qty).trim() !== '' && !(num(l.qty) > 0));
    if (bad) { toast('Type how many (a number above 0) — then choose Add or Remove', 'bad'); return; }
    const items = lines.filter((l) => l.productId && num(l.qty) > 0).map((l) => ({ productId: l.productId, qty: (l.dir === 'add' ? 1 : -1) * num(l.qty) }));
    if (!items.length) { toast('Type how many', 'bad'); return; }
    enqueue('stockAdjust', { reason: f.reason.value, items });
    closeModal(); toast('Adjustment saved', 'ok'); render();
  },
  product: (f) => peSave(f),
  store: async (f) => {
    try {
      const body = { name: f.name.value.trim(), type: f.type.value, address: f.address.value.trim(), phone: f.phone.value.trim() };
      const col = f.querySelector('input[name=color]'); if (col && col.value) body.color = col.value;
      if (f.rate && f.rate.value) body.rate = num(f.rate.value);
      if (body.type === 'SHOP') { body.businessType = f.businessType.value; body.alsoSells = readAlso(f); if (!body.businessType) { toast('Choose what kind of business the shop is', 'bad'); return; } }
      const r = await adminCall('createStore', body);
      closeModal(); toast('Created ' + r.store.Code + ' ' + r.store.Name + (r.categoriesAdded ? ' · ' + r.categoriesAdded + ' categories added' : ''), 'ok');
      await sync(false);
    } catch (e) { toast(e.message, 'bad'); }
  },
  'store-edit': async (f) => {
    const body = { storeId: f.dataset.id, name: f.name.value.trim(), phone: f.phone.value.trim(), address: f.address.value.trim(),
      receiptHeader: f.receiptHeader.value.trim(), receiptFooter: f.receiptFooter.value.trim() };
    if (f.businessType) { body.businessType = f.businessType.value; body.alsoSells = readAlso(f); }
    const b = f.querySelector('[type=submit]'); b.disabled = true;
    try {
      const r = await adminCall('updateStore', body);
      closeModal(); toast('Saved' + (r.categoriesAdded ? ' · ' + r.categoriesAdded + ' categories added' : ''), 'ok'); S.cats = null; await sync(false);
    } catch (e) { toast(e.message, 'bad'); b.disabled = false; }
  },
  'first-shop': async (f) => {
    const body = { name: f.name.value.trim(), businessType: f.businessType.value, alsoSells: readAlso(f), phone: f.phone.value.trim(), address: f.address.value.trim() };
    if (!body.businessType) { toast('Choose what kind of business it is', 'bad'); return; }
    const b = f.querySelector('[type=submit]'); b.disabled = true; b.textContent = 'Creating…';
    try {
      if (f.fr_mode) await firstRunSaveCurrency(f);
      const r = await adminCall('firstShop', body);
      S.snap = await api('pull'); await persist.snap();
      S.view = defaultView(); S.admin = null; S.cats = null;
      toast(r.store.Name + ' is ready. This phone now sells at ' + r.store.Code + '.', 'ok'); render();
    } catch (e) { toast(e.message, 'bad'); b.disabled = false; b.textContent = 'Create my shop'; }
  },
  'cat-add': async (f) => { if (await saveCat({ name: f.name.value, notInProfit: f.nip ? f.nip.checked : false, itemType: f.itemType ? f.itemType.value : undefined }, 'Category added')) f.reset(); },
  'cb-open': async (f) => {
    const amounts = {}; POT_NAMES.forEach((k) => { amounts[k[0]] = { USD: num(f[k[0] + '_USD'].value), LRD: num(f[k[0] + '_LRD'].value) }; });
    const b = f.querySelector('[type=submit]'); b.disabled = true;
    try { S.ui.cb = Object.assign(await adminCall('setOpening', { month: f.month.value, amounts }), { month: f.month.value }); closeModal(); toast('Opening balance saved', 'ok'); S.ui.cb = null; render(); }
    catch (e) { toast(e.message, 'bad'); b.disabled = false; }
  }
});

/* inputs that redraw part of a form */
document.addEventListener('change', (e) => {
  const el = e.target; const k = el.dataset && el.dataset.input;
  if (k === 'unit-cat') {
    const box = el.form && el.form.querySelector('[data-units] select');
    if (box) { const keep = box.value === '__other' ? '' : box.value; box.innerHTML = unitOptions(el.value, unitsFor(el.value).indexOf(keep) >= 0 ? keep : unitsFor(el.value)[0]); el.form.elements.unit_other.style.display = 'none'; }
  }
  if (k === 'unit-pick') { const o = el.form.elements.unit_other; o.style.display = el.value === '__other' ? '' : 'none'; if (el.value === '__other') o.focus(); }
  if (k === 'biz-type') {
    const h = el.form && el.form.querySelector('#type-hint'); if (h) h.innerHTML = typeHint(el.value);
    el.form.querySelectorAll('input[name=also]').forEach((x) => { x.disabled = x.value === el.value; if (x.disabled) x.checked = false; });
  }
  if (k === 'adj-reason') { S.ui.adjReason = el.value; lines.forEach((l) => { l.dirSet = false; }); refreshModal(); }
  if (k === 'collect-method') {
    const m = payTypes().find((x) => x[0] === el.value) || [];
    const c = $('#col-cur'); if (c) c.textContent = m[2] || '';
    const rf = $('#col-ref'); if (rf) rf.style.display = isRefKind(m) ? '' : 'none';
  }
  if (k === 'cat-item') saveCat({ type: 'PRODUCT', oldName: el.dataset.n, name: el.dataset.n, itemType: el.value }, 'Item type changed');
  if (k === 'pt-cur' || k === 'pt-kind') { const c = S.ui.ptEdit.filter((x) => !x.builtin)[+el.dataset.i]; if (c) c[k === 'pt-cur' ? 'currency' : 'kind'] = el.value; }
  if ((el.id === 'pe-gallery' || el.id === 'pe-camera') && el.files && el.files[0]) {
    resizeImage(el.files[0], 800).then((d) => { S.ui.pePhoto = d; S.ui.peNoPhoto = false; peRefresh(); }).catch((x) => toast(x.message, 'bad'));
  }
});
document.addEventListener('input', (e) => {
  const el = e.target; const k = el.dataset && el.dataset.input;
  if (k === 'pt-name') { const c = S.ui.ptEdit.filter((x) => !x.builtin)[+el.dataset.i]; if (c) c.name = el.value; }
  if (k === 'pt-fee') { const c = S.ui.ptEdit.find((x) => x.code === el.dataset.code); if (c) c.feePct = el.value; }
});

/* =====================================================================
 * v2.2 — Home dashboard, themes, speed (saved copies first, busy bar, speed check), currencies (one or two),
 * tax, payment fees, suppliers and landed cost, customers (call/SMS/WhatsApp, contacts, remove), money in
 * both currencies, jobs on invoices, profit views, help and glossary
 * ===================================================================== */

/* ---------- currencies: the owner names them; one or two ---------- */
function v22() { return (S.snap && S.snap.v22) || { currency: { two: true, main: { code: 'USD', symbol: '$' }, second: { code: 'LRD', symbol: 'L$' } }, tax: { on: false } }; }
function curInfo() { return v22().currency || { two: true, main: { code: 'USD', symbol: '$' }, second: { code: 'LRD', symbol: 'L$' } }; }
function curTwo() { return curInfo().two !== false; }
function curSym(slot) { const c = curInfo(); return slot === 'LRD' ? (c.second && c.second.symbol) || 'L$' : (c.main && c.main.symbol) || '$'; }
function curName(slot) { const c = curInfo(); return slot === 'LRD' ? (c.second && c.second.code) || 'LRD' : (c.main && c.main.code) || 'USD'; }
function curSlots() { return curTwo() ? ['USD', 'LRD'] : ['USD']; }
function curOptions(sel) { return curSlots().map((c) => `<option value="${c}" ${sel === c ? 'selected' : ''}>${esc(curName(c))}</option>`).join(''); }
/** "1 USD = 192 LRD", in the owner's names */
function rateText(rt) { return '1 ' + curName('USD') + ' = ' + fmtQty(rt || rate()) + ' ' + curName('LRD'); }
/** both currencies, or just the main one */
function fmtBoth(usd, lrd) { return curTwo() ? fmtUSD(usd) + ' · ' + fmtLRD(lrd === undefined ? usd * rate() : lrd) : fmtUSD(usd); }

/* ---------- tax ---------- */
function taxCfg() { return v22().tax || { on: false }; }
function taxOf(totalUSD) {
  const t = taxCfg();
  if (!t.on || !(num(t.rate) > 0) || !(totalUSD > 0)) return { usd: 0, mode: '' };
  const usd = r2(t.inclusive !== false ? totalUSD * t.rate / (100 + t.rate) : totalUSD * t.rate / 100);
  return { usd, mode: t.inclusive !== false ? 'INCL' : 'EXCL' };
}

/* ---------- payment fees (customer pays, e.g. MoMo withdrawal fee) ---------- */
function feePct(code) { const t = (S.snap && S.snap.paymentTypes || []).find((x) => x.code === code); return t ? num(t.feePct) : 0; }
const feeMul = (code) => 1 + feePct(code) / 100;

/* =====================================================================
 * Speed: busy bar, "Saving…" on buttons, speed check, saved copies shown first
 * ===================================================================== */
const QUIET_ACTIONS = { push: 1, pull: 1, ping: 1 };
S.busyN = 0;
S.speedLog = (() => { try { return JSON.parse(localStorage.getItem(lsKey('sm-speed')) || '[]'); } catch (e) { return []; } })();
function busyBar() {
  let el = document.getElementById('busybar');
  if (!el) { el = document.createElement('div'); el.id = 'busybar'; el.innerHTML = '<i></i>'; document.body.appendChild(el); }
  el.classList.toggle('on', S.busyN > 0);
}
function busy(d) { S.busyN = Math.max(0, S.busyN + d); try { busyBar(); } catch (e) { /* ignore */ } }
function logSpeed(action, ms, ok, cached) {
  S.speedLog.unshift({ a: action, ms: Math.round(ms), ok: !!ok, c: !!cached, at: Date.now() });
  S.speedLog = S.speedLog.slice(0, 30);
  try { localStorage.setItem(lsKey('sm-speed'), JSON.stringify(S.speedLog)); } catch (e) { /* ignore */ }
}
async function api(action, body = {}, opts = {}) {
  const quiet = QUIET_ACTIONS[action] && !opts.loud;
  if (!quiet) busy(1);
  const t0 = Date.now();
  try {
    const r = await apiRaw(action, body, opts);
    logSpeed(action, Date.now() - t0, true, r && r.cached);
    return r;
  } catch (e) { logSpeed(action, Date.now() - t0, false); throw e; }
  finally { if (!quiet) busy(-1); }
}
/** A button whose action talks to the server: show it is working, no second tap. */
function busyBtn(el, p) {
  let on = false;
  const html = el.innerHTML;
  const t = setTimeout(() => { if (!document.body.contains(el)) return; on = true; el.disabled = true; el.classList.add('is-busy'); el.innerHTML = '<span class="spin"></span>' + (el.dataset.busy || html); }, 150);
  Promise.resolve(p).finally(() => { clearTimeout(t); if (on && document.body.contains(el)) { el.disabled = false; el.classList.remove('is-busy'); el.innerHTML = html; } });
}
const SPEED_NAMES = { report: 'Reports', dashboard: 'Home', contractList: 'Quotes & invoices', salesList: 'Receipts (all phones)', moneyList: 'Money', adminData: 'Admin',
  login: 'Log in', stockValue: 'Stock value', profitView: 'Profit views', supplierData: 'Suppliers', push: 'Send records', pull: 'Get updates' };
function speedCard() {
  const L2 = S.speedLog || [];
  if (!L2.length) return '';
  const avg = (a) => { const x = L2.filter((s) => s.a === a && s.ok); return x.length ? x.reduce((t, s) => t + s.ms, 0) / x.length : 0; };
  const acts = Array.from(new Set(L2.map((s) => s.a)));
  return `<div class="card" style="margin-top:1rem"><h3>Speed check</h3>
    <p class="muted small" style="margin-top:-.3rem">How long the server took for the last ${L2.length} requests on this phone. Send a screenshot of this when something feels slow.</p>
    <div class="ministats">${acts.slice(0, 8).map((a) => `<div><div class="k">${esc(SPEED_NAMES[a] || a)}</div><div class="v">${(avg(a) / 1000).toFixed(1)} s</div><div class="s">average</div></div>`).join('')}</div>
    <details style="margin-top:.6rem"><summary class="small">Each request</summary><div class="h-list">${L2.map((s) => `<div class="h-row"><span class="muted small">${new Date(s.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
      <span>${esc(SPEED_NAMES[s.a] || s.a)}${s.c ? ' <span class="badge ok">quick copy</span>' : ''}${s.ok ? '' : ' <span class="badge bad">failed</span>'}</span><b class="h-q">${(s.ms / 1000).toFixed(1)} s</b></div>`).join('')}</div></details>
    <button class="btn sm ghost" style="margin-top:.5rem" data-act="speed-clear">Clear</button></div>`;
}

/* ---------- saved copies (per person, on this phone) ---------- */
const vcKey = () => 'vc:' + (S.session && S.session.user ? S.session.user.UserID : '');
S.vc = null;
async function vcLoad() { S.vc = (await KV.get(vcKey())) || {}; return S.vc; }
function vcGet(k) { return S.vc && S.vc[k]; }
async function vcPut(k, data) {
  if (!S.session || !S.session.user) return;
  if (!S.vc) await vcLoad();
  S.vc[k] = { at: nowISO(), data };
  const ks = Object.keys(S.vc).sort((a, b) => (S.vc[a].at < S.vc[b].at ? 1 : -1));
  ks.slice(24).forEach((x) => delete S.vc[x]);
  try { await KV.set(vcKey(), S.vc); } catch (e) { /* ignore */ }
}
/** "Updated 10:42" or "Saved copy from 3 Dec, updating…" */
function freshLine(at, loading) {
  if (!at) return loading ? `<span class="muted small"><span class="spin"></span> Loading…</span>` : '';
  const d = new Date(at);
  const same = d.toDateString() === new Date().toDateString();
  const when = same ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : fmtDate(d);
  return `<span class="muted small">${loading ? '<span class="spin"></span> Updating… · ' : ''}${same ? 'Updated ' : 'Saved copy from '}${esc(when)}</span>`;
}

/* ---------- Reports: show the saved copy at once, refresh in the background ---------- */
async function loadReport(fresh) {
  const [from, to] = periodRange(S.ui.reportPeriod);
  const storeIds = S.ui.reportStore === 'all' ? [] : [S.ui.reportStore];
  const key = S.ui.reportPeriod + '|' + S.ui.reportStore;
  const saved = S.viewCache && S.viewCache.reports && S.viewCache.reports[key];
  if (saved && (!reportCache || reportCache.key !== key)) reportCache = { key, report: saved.report, at: saved.at, stale: true };
  S.ui.repLoading = true; S.ui.repError = ''; render();
  try {
    const res = await adminCall('report', { from: from.toISOString(), to: to.toISOString(), storeIds, fresh: fresh === true || undefined });
    if (key === S.ui.reportPeriod + '|' + S.ui.reportStore) reportCache = { key, report: res.report, at: nowISO(), live: true };
    saveView('report', res.report, key);
  } catch (e) {
    if (!reportCache || reportCache.key !== key) { S.ui.repError = navigator.onLine && S.session.token ? e.message : 'This report is not saved on this phone. Open it once with internet to keep a copy.'; reportCache = null; }
    else if (!navigator.onLine || !S.session.token) reportCache.offline = true;
  }
  S.ui.repLoading = false;
  render();
}

/* =====================================================================
 * Home dashboard
 * ===================================================================== */
const HOME_PERIODS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', '7 days'], ['month', 'This month'], ['lastmonth', 'Last month'], ['year', 'This year']];
function homeRange(p, day) {
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const DAY = 864e5;
  if (p === 'day' && day) { const d = new Date(day + 'T00:00:00'); return [d, new Date(d.getTime() + DAY), new Date(d.getTime() - DAY), d]; }
  if (p === 'yesterday') return [new Date(d0 - DAY), d0, new Date(d0 - 2 * DAY), new Date(d0 - DAY)];
  if (p === '7d') return [new Date(d0 - 6 * DAY), new Date(+d0 + DAY), new Date(d0 - 13 * DAY), new Date(d0 - 6 * DAY)];
  if (p === 'month') { const a = new Date(d0.getFullYear(), d0.getMonth(), 1); const pa = new Date(d0.getFullYear(), d0.getMonth() - 1, 1); return [a, new Date(+d0 + DAY), pa, new Date(pa.getFullYear(), pa.getMonth(), Math.min(d0.getDate(), new Date(d0.getFullYear(), d0.getMonth(), 0).getDate()) + 1)]; }
  if (p === 'lastmonth') { const a = new Date(d0.getFullYear(), d0.getMonth() - 1, 1); const b = new Date(d0.getFullYear(), d0.getMonth(), 1); return [a, b, new Date(d0.getFullYear(), d0.getMonth() - 2, 1), a]; }
  if (p === 'year') { const a = new Date(d0.getFullYear(), 0, 1); return [a, new Date(+d0 + DAY), new Date(d0.getFullYear() - 1, 0, 1), new Date(d0.getFullYear() - 1, d0.getMonth(), d0.getDate() + 1)]; }
  return [d0, new Date(+d0 + DAY), new Date(d0 - DAY), d0];
}
const HOME_PREV = { today: 'yesterday', yesterday: 'the day before', '7d': 'the 7 days before', month: 'last month, same days', lastmonth: 'the month before', year: 'last year, same days', day: 'the day before' };
function homeStores() {
  const stores = (S.snap.stores || []).filter((s) => s.Status === 'ACTIVE' && s.StoreID !== 'HQ' && s.Type !== 'HQ');
  const all = S.session.user.StoreIDs === 'ALL' || (S.session.role && S.session.role.Scope === 'ALL_STORES');
  const mine = all ? stores : stores.filter((s) => String(S.session.user.StoreIDs || '').split(',').indexOf(s.StoreID) >= 0);
  return mine;
}
function homeKey() { return 'home|' + (S.ui.homeP || 'today') + '|' + (S.ui.homeDay || '') + '|' + (S.ui.homeStore || ''); }
function homeStoreIds() {
  const st = S.ui.homeStore;
  if (st && st !== 'all') return [st];
  if (!can('REPORTS_ALL')) { const here = store().StoreID; return here !== 'HQ' ? [here] : homeStores().slice(0, 1).map((s) => s.StoreID); }
  return [];
}
async function loadHome(fresh) {
  const key = homeKey();
  if (!S.vc) await vcLoad();
  const saved = vcGet(key);
  if (saved && (!S.home || S.home.key !== key)) S.home = { key, data: saved.data, at: saved.at };
  if (!navigator.onLine || !S.session.token) { S.ui.homeLoading = false; render(); return; }
  S.ui.homeLoading = true; S.ui.homeErr = ''; render();
  const [from, to, pf, pt] = homeRange(S.ui.homeP || 'today', S.ui.homeDay);
  try {
    const d = await adminCall('dashboard', { from: from.toISOString(), to: to.toISOString(), prevFrom: pf.toISOString(), prevTo: pt.toISOString(), storeIds: homeStoreIds(), fresh: fresh === true || undefined });
    if (key === homeKey()) S.home = { key, data: d, at: nowISO() };
    vcPut(key, d);
  } catch (e) { if (!S.home || S.home.key !== key) S.ui.homeErr = e.message; }
  S.ui.homeLoading = false; render();
}
function delta(cur, prev, goodUp) {
  cur = num(cur); prev = num(prev);
  if (!prev && !cur) return '<span class="dl flat">—</span>';
  if (!prev) return '<span class="dl up">new</span>';
  const pct = (cur - prev) / Math.abs(prev) * 100;
  const up = pct >= 0;
  const good = goodUp === false ? !up : up;
  return `<span class="dl ${Math.abs(pct) < 0.5 ? 'flat' : good ? 'up' : 'down'}">${up ? '▲' : '▼'} ${Math.abs(pct) >= 100 ? Math.round(Math.abs(pct)) : Math.abs(pct).toFixed(1)}%</span>`;
}
function kpiCard(k, v, sub, d, help, cls) {
  return `<div class="hk ${cls || ''}"><div class="hk-t"><span>${k}</span>${help ? `<button class="qm" data-act="qm" data-t="${esc(help)}" aria-label="What is this?">?</button>` : ''}</div>
    <div class="hk-v">${v}</div><div class="hk-s">${d || ''}${sub ? ' <span class="muted">' + sub + '</span>' : ''}</div></div>`;
}
function shortMoney(n) { n = num(n); const a = Math.abs(n); return (n < 0 ? '−' : '') + curSym('USD') + (a >= 1e6 ? (a / 1e6).toFixed(1) + 'M' : a >= 1e4 ? (a / 1e3).toFixed(1) + 'k' : a >= 1000 ? (a / 1e3).toFixed(2) + 'k' : Math.round(a)); }
/** Sales trend: area line for this period, dashed line for the one before */
function trendSvg(daily, monthly) {
  const W = 640, H = 190, pl = 44, pr = 10, pt = 14, pb = 26;
  if (!daily.length) return '<div class="empty">No data</div>';
  const vals = daily.map((d) => num(d.salesUSD)), prev = daily.map((d) => num(d.prevSalesUSD));
  const max = Math.max(1, ...vals, ...prev);
  const n = daily.length;
  const x = (i) => n === 1 ? (pl + W - pr) / 2 : pl + i * (W - pl - pr) / (n - 1);
  const y = (v) => pt + (H - pt - pb) * (1 - v / max);
  const line = (arr) => arr.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1)).join(' ');
  const area = line(vals) + ` L${x(n - 1).toFixed(1)} ${H - pb} L${x(0).toFixed(1)} ${H - pb} Z`;
  const ticks = [0, 0.5, 1].map((t) => `<line x1="${pl}" x2="${W - pr}" y1="${y(max * t)}" y2="${y(max * t)}" class="gl"/><text x="${pl - 6}" y="${y(max * t) + 4}" text-anchor="end" class="tl">${shortMoney(max * t)}</text>`).join('');
  const step = Math.max(1, Math.ceil(n / 7));
  const lbl = daily.map((d, i) => {
    if (i % step && i !== n - 1) return '';
    const t = monthly ? new Date(d.label + '-15').toLocaleDateString('en-GB', { month: 'short' }) : new Date(d.label + 'T12:00:00').toLocaleDateString('en-GB', n > 8 ? { day: 'numeric', month: 'short' } : { weekday: 'short' });
    return `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" class="tl">${t}</text>`;
  }).join('');
  const dots = vals.map((v, i) => `<circle cx="${x(i)}" cy="${y(v)}" r="${n > 20 ? 2 : 3.5}" class="dot"><title>${esc(d2label(daily[i], monthly))}: ${fmtUSD(v)} · ${daily[i].count} sales${prev[i] ? ' (before: ' + fmtUSD(prev[i]) + ')' : ''}</title></circle>`).join('');
  return `<svg class="trend" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Sales trend">${ticks}
    ${prev.some((v) => v > 0) ? `<path d="${line(prev)}" class="prev"/>` : ''}<path d="${area}" class="area"/><path d="${line(vals)}" class="cur"/>${dots}${lbl}</svg>`;
}
function d2label(d, monthly) { return monthly ? new Date(d.label + '-15').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) : new Date(d.label + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }); }
/** Donut for cash / mobile money / bank */
function donutSvg(parts) {
  const total = parts.reduce((a, p) => a + p[1], 0);
  if (!(total > 0)) return '<div class="empty small">No money in yet</div>';
  let a0 = -Math.PI / 2;
  const R = 52, r = 32, cx = 60, cy = 60;
  const segs = parts.filter((p) => p[1] > 0).map((p) => {
    const a1 = a0 + p[1] / total * Math.PI * 2 - 0.0001;
    const big = a1 - a0 > Math.PI ? 1 : 0;
    const P = (ang, rad) => (cx + rad * Math.cos(ang)).toFixed(2) + ' ' + (cy + rad * Math.sin(ang)).toFixed(2);
    const d = `M${P(a0, R)} A${R} ${R} 0 ${big} 1 ${P(a1, R)} L${P(a1, r)} A${r} ${r} 0 ${big} 0 ${P(a0, r)} Z`;
    a0 = a1 + 0.0001;
    return `<path d="${d}" style="fill:${p[2]}"><title>${esc(p[0])}: ${fmtUSD(p[1])}</title></path>`;
  }).join('');
  return `<svg class="donut" viewBox="0 0 120 120" role="img" aria-label="Money in by kind">${segs}</svg>`;
}
const POT_COLORS = { cash: 'var(--brand)', mobile: '#F59E0B', bank: '#6366F1' };

function viewHome() {
  const key = homeKey();
  if ((!S.home || S.home.key !== key) && !S.ui.homeLoading) setTimeout(() => loadHome(), 0);
  const h = S.home && S.home.key === key ? S.home : null;
  const d = h && h.data;
  const p = S.ui.homeP || 'today';
  const stores = homeStores();
  const first = (S.session.user.FullName || '').split(' ')[0];
  const hr = new Date().getHours();
  const hello = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  const pend = S.queue.filter((q) => q.status === 'pending' || q.status === 'failed').length;
  const head = `<div class="page-head home-head"><div class="grow"><h2>${hello}, ${esc(first)}</h2><div class="sub">${esc(setting('BusinessName') || '')} · ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}</div></div>
      <div class="row" style="gap:.4rem;flex-wrap:wrap">${can('REPORTS_ALL') && stores.length > 1 ? `<select data-input="home-store" style="max-width:220px"><option value="all">All shops</option>${stores.map((s) => `<option value="${esc(s.StoreID)}" ${S.ui.homeStore === s.StoreID ? 'selected' : ''}>${esc(s.Name)}</option>`).join('')}</select>` : ''}
        <button class="btn ghost" data-act="home-reload" title="Refresh">${icon('sync', 'sm')}</button></div></div>
    <div class="home-bar"><div class="seg">${HOME_PERIODS.map((x) => `<button class="${p === x[0] ? 'on' : ''}" data-act="home-p" data-p="${x[0]}">${x[1]}</button>`).join('')}
      <label class="${p === 'day' ? 'on' : ''} dayp">${icon('history', 'sm')}<input type="date" data-input="home-day" value="${esc(S.ui.homeDay || '')}" max="${new Date().toISOString().slice(0, 10)}" aria-label="Open any day"></label></div>
      <div>${freshLine(h && h.at, S.ui.homeLoading)}</div></div>`;
  const quick = `<div class="quick-acts">${store().Type === 'SHOP' && can('POS_SELL') ? `<button class="qa" data-act="go" data-view="pos">${icon('cart')}<span>New sale</span></button>` : ''}
      ${feature('Money') && can('EXPENSE_RECORD') && store().Type !== 'HQ' ? `<button class="qa" data-act="home-expense">${icon('cash')}<span>Add expense</span></button>` : ''}
      ${feature('Contracts') && can('CONTRACT_MANAGE') ? `<button class="qa" data-act="home-invoice">${icon('file')}<span>New invoice</span></button>` : ''}
      ${can('STOCK_INTAKE') && store().Type !== 'HQ' ? `<button class="qa" data-act="intake">${icon('truck')}<span>Receive stock</span></button>` : ''}
      ${canAny('REPORTS_STORE', 'REPORTS_ALL') ? `<button class="qa" data-act="go" data-view="reports">${icon('chart')}<span>Reports</span></button>` : ''}</div>`;
  if (!d) {
    return head + `<div class="card empty">${S.ui.homeLoading ? '<span class="spin"></span> Loading your figures…' : S.ui.homeErr ? esc(S.ui.homeErr) : navigator.onLine ? 'Tap refresh to load.' : 'Connect to the internet once to see the dashboard. Selling still works offline.'}</div>`;
  }
  const c = d.cur, pv = d.prev;
  const showProfit = !d.noProfit && c.netProfitUSD !== undefined;
  const prevName = HOME_PREV[p] || 'before';
  const owed = d.owed || {};
  const att = d.attention || {};
  const pots = d.pots || {};
  const kpis = [
    kpiCard('Sales', fmtUSD(c.salesUSD), c.salesCount + ' sale' + (c.salesCount === 1 ? '' : 's'), delta(c.salesUSD, pv.salesUSD), 'Everything sold in this period, after discounts. The arrow compares with ' + prevName + '.', 'brand'),
    showProfit ? kpiCard('Profit', fmtUSD(c.netProfitUSD), 'after costs & expenses', delta(c.netProfitUSD, pv.netProfitUSD), 'Sales minus the cost of the goods sold, minus expenses, plus other income' + (taxCfg().on ? ', minus tax included in prices' : '') + '. Loans and owner money are left out.', c.netProfitUSD >= 0 ? 'good' : 'bad') : '',
    kpiCard('Expenses', fmtUSD(c.expensesUSD), '', delta(c.expensesUSD, pv.expensesUSD, false), 'Rent, fuel, salaries and other running costs recorded in Money. A rise shows red.'),
    kpiCard('Money in', fmtUSD(c.takenUSD), curTwo() ? fmtUSD(c.takenMain) + ' + ' + fmtLRD(c.takenSecond) : '', delta(c.takenUSD, pv.takenUSD), 'Cash, mobile money and bank actually received from sales and credit repayments, after change. Credit sales are not money yet.'),
    kpiCard('Average sale', fmtUSD(c.avgSaleUSD), '', delta(c.avgSaleUSD, pv.avgSaleUSD), 'Sales divided by the number of sales.'),
    kpiCard('Customers owe', fmtUSD(owed.customersUSD), owed.invoices ? owed.invoices + ' unpaid invoice' + (owed.invoices === 1 ? '' : 's') : '', '', 'Credit sales not yet paid back (all time). Unpaid invoices are listed below.')
  ].filter(Boolean).join('');
  const maxCat = Math.max(1, ...(d.byCategory || []).map((x) => x.salesUSD));
  const potParts = [['Cash', pots.cash || 0, POT_COLORS.cash], ['Mobile money', pots.mobile || 0, POT_COLORS.mobile], ['Bank', pots.bank || 0, POT_COLORS.bank]];
  const potTotal = potParts.reduce((a, x) => a + x[1], 0);
  const credit = (d.byPayment || []).filter((x) => x.kind === 'credit').reduce((a, x) => a + x.amountUSD, 0);
  const lowList = (att.low || []);
  const attention = [
    att.orders ? `<button class="att" data-act="go" data-view="orders">${icon('bag')}<span><b>${att.orders}</b> online order${att.orders === 1 ? '' : 's'} waiting</span>${icon('arrow', 'sm')}</button>` : '',
    att.lowStock ? `<button class="att" data-act="go" data-view="stock">${icon('box')}<span><b>${att.lowStock}</b> item${att.lowStock === 1 ? '' : 's'} running low${lowList.length ? ' — ' + lowList.slice(0, 3).map((x) => esc(x.product)).join(', ') : ''}</span>${icon('arrow', 'sm')}</button>` : '',
    owed.overdue ? `<button class="att" data-act="go" data-view="contracts">${icon('file')}<span><b>${owed.overdue}</b> invoice${owed.overdue === 1 ? ' is' : 's are'} past the due date</span>${icon('arrow', 'sm')}</button>` : '',
    pend ? `<button class="att" data-act="go" data-view="sync">${icon('sync')}<span><b>${pend}</b> record${pend === 1 ? '' : 's'} on this phone not synced yet</span>${icon('arrow', 'sm')}</button>` : ''
  ].filter(Boolean).join('');
  const rec = d.records || {};
  return head + `
    <div class="hk-grid">${kpis}</div>${quick}
    <div class="home-grid">
      ${(d.daily || []).length > 1 ? `<div class="card hc-wide"><div class="hc-h"><h3>Sales trend</h3><span class="legend"><i class="lg-cur"></i>This period <i class="lg-prev"></i>${esc(prevName)}</span></div>${trendSvg(d.daily || [], d.monthly)}</div>` : ''}
      <div class="card"><div class="hc-h"><h3>Money in by kind</h3><button class="qm" data-act="qm" data-t="Where the money from sales went: cash drawer, mobile money (MoMo, Orange) or bank. Credit is not money yet.">?</button></div>
        <div class="donut-wrap">${donutSvg(potParts)}<div class="donut-legend">${potParts.map((x) => `<div><i style="background:${x[2]}"></i><span>${x[0]}</span><b class="num">${fmtUSD(x[1])}</b><span class="muted small">${potTotal ? Math.round(x[1] / potTotal * 100) : 0}%</span></div>`).join('')}
          ${credit ? `<div><i style="background:var(--line-strong)"></i><span>On credit</span><b class="num">${fmtUSD(credit)}</b><span></span></div>` : ''}</div></div>
        ${num(c.feesUSD) ? `<p class="muted small" style="margin:.4rem 0 0">Payment fees paid by customers: ${fmtUSD(c.feesUSD)}</p>` : ''}${num(c.taxUSD) ? `<p class="muted small" style="margin:.2rem 0 0">${esc(taxCfg().name || 'Tax')} collected: ${fmtUSD(c.taxUSD)}</p>` : ''}</div>
      <div class="card"><div class="hc-h"><h3>Sales by category</h3>${showProfit ? '<span class="muted small">profit</span>' : ''}</div>
        ${(d.byCategory || []).length ? d.byCategory.slice(0, 7).map((x) => `<div class="hbar"><div class="hbar-t"><span>${esc(x.name)}</span><b class="num">${fmtUSD(x.salesUSD)}</b>${showProfit ? `<span class="num muted small">${fmtUSD(x.profitUSD)}</span>` : ''}</div>
          <div class="m-track"><i style="width:${Math.max(3, x.salesUSD / maxCat * 100).toFixed(1)}%"></i></div></div>`).join('') : '<div class="empty small">No sales in this period</div>'}</div>
      ${(d.byStore || []).filter((x) => x.count || ((S.snap.stores || []).find((s) => s.StoreID === x.storeId) || {}).Type === 'SHOP').length > 1 ? `<div class="card"><h3>Shops</h3><div class="tiles">${d.byStore.filter((x) => x.count || ((S.snap.stores || []).find((s) => s.StoreID === x.storeId) || {}).Type === 'SHOP').map((x) => { const st = (S.snap.stores || []).find((s) => s.StoreID === x.storeId) || {};
        return `<div class="tile" style="--tc:${esc(st.Color || themeColor())}"><b>${esc(st.Name || x.storeId)}</b><span class="num">${fmtUSD(x.salesUSD)}</span><span class="muted small">${x.count} sales${showProfit ? ' · profit ' + fmtUSD(x.profitUSD) : ''}</span></div>`; }).join('')}</div></div>` : ''}
      <div class="card"><h3>Best sellers</h3>${(d.top || []).length ? d.top.map((x, i) => `<div class="list-item"><span class="rank">${i + 1}</span><span class="grow"><b>${esc(x.name)}</b><div class="muted small">${fmtQty(x.qty)} sold${x.profitUSD !== undefined ? ' · profit ' + fmtUSD(x.profitUSD) : ''}</div></span><b class="num">${fmtUSD(x.revenueUSD)}</b></div>`).join('') : '<div class="empty small">No sales in this period</div>'}</div>
      <div class="card"><h3>Owed</h3>
        <div class="owed"><button data-act="go" data-view="customers"><span>${esc(L('customers'))} owe you</span><b class="num">${fmtUSD(owed.customersUSD)}</b></button>
          ${feature('Contracts') ? `<button data-act="go" data-view="contracts"><span>Unpaid invoices${owed.invoices ? ' (' + owed.invoices + ')' : ''}</span><b class="num">${[owed.invoicesUSD ? fmtUSD(owed.invoicesUSD) : '', owed.invoicesLRD ? fmtLRD(owed.invoicesLRD) : ''].filter(Boolean).join(' + ') || fmtUSD(0)}</b></button>` : ''}
          <button data-act="go" data-view="suppliers"><span>You owe suppliers</span><b class="num">${fmtUSD(owed.suppliersUSD)}</b></button>
          ${showProfit && d.stockValueUSD !== undefined ? `<div><span>Stock on the shelves (cost)</span><b class="num">${fmtUSD(d.stockValueUSD)}</b></div>` : ''}</div></div>
      <div class="card"><h3>Needs attention</h3>${attention || `<div class="empty small">${icon('check')}Nothing waiting. Well done.</div>`}</div>
      <div class="card safe"><div class="safe-ic">${icon('shield')}</div><div><h3>Your records are safe</h3>
        <p>${rec.sales ? `<b>${Number(rec.sales).toLocaleString('en-US')}</b> sales are kept on the server${rec.first ? ' since <b>' + fmtDay(rec.first) + '</b>' : ''}.` : 'Every sale, expense and payment is kept on the server.'} Earlier days never disappear — pick any day to see it again.</p>
        <div class="row" style="gap:.5rem;flex-wrap:wrap"><input type="date" data-input="home-day" value="${esc(S.ui.homeDay || '')}" max="${new Date().toISOString().slice(0, 10)}" style="max-width:180px">
          ${S.ui.homeDay ? `<button class="btn sm" data-act="day-receipts">${icon('receipt', 'sm')} Receipts of ${esc(fmtDay(S.ui.homeDay))}</button>` : ''}
          <span class="muted small">Last sync: ${S.lastSync ? esc(fmtDate(S.lastSync)) : 'not yet'}</span></div></div></div>
    </div>`;
}

/* =====================================================================
 * Themes: the shop colour stays the default; each phone can pick its own colour and look
 * ===================================================================== */
const ACCENTS = [['', 'Shop colour'], ['#6D5DFC', 'Lavender'], ['#4F46E5', 'Indigo'], ['#2563EB', 'Blue'], ['#0F766E', 'Teal'], ['#16A34A', 'Green'], ['#EA580C', 'Orange'], ['#E11D48', 'Rose'], ['#111827', 'Charcoal']];
const LOOKS = [['classic', 'Classic', 'Clean and compact (as before)'], ['soft', 'Soft', 'Rounder cards, light tint, more space']];
function myAccent() { try { return localStorage.getItem(lsKey('sm-accent')) || ''; } catch (e) { return ''; } }
function myLook() { try { return localStorage.getItem(lsKey('sm-look')) || 'classic'; } catch (e) { return 'classic'; } }
function themeColor() { return myAccent() || (S.snap && store().Color) || setting('ThemeColor') || BRAND.color; }
function themeCard() {
  const a = myAccent(), lk = myLook();
  return `<div class="card theme-card"><h3>Colour</h3>
    <div class="acc-grid">${ACCENTS.map((x) => `<button class="acc ${a === x[0] ? 'on' : ''}" data-act="set-accent" data-c="${x[0]}" title="${esc(x[1])}"><i style="background:${x[0] || ((S.snap && store().Color) || setting('ThemeColor') || BRAND.color)}"></i><span>${esc(x[1])}</span></button>`).join('')}</div>
    <h3 style="margin-top:1rem">Look</h3>
    <div class="look-grid">${LOOKS.map((x) => `<button class="look ${lk === x[0] ? 'on' : ''}" data-act="set-look" data-l="${x[0]}"><b>${x[1]}</b><span class="muted small">${x[2]}</span></button>`).join('')}</div>
    <p class="muted small" style="margin:.6rem 0 0">Only this phone changes. The shop colour for everyone is set in Admin → Stores.</p></div>`;
}

/* =====================================================================
 * Customers: call, SMS, WhatsApp; pick from phone contacts; phone numbers keep foreign codes; remove
 * ===================================================================== */
function homeCode() { return String(setting('HomeCountryCode') || '+231').replace(/[^\d+]/g, '') || '+231'; }
/** Phone rules: + stays; 00 → +; Liberian local 0xx → +231xx; 231… → +231…; anything else is left as typed. */
function normPhone(v) {
  let s = String(v || '').trim();
  if (!s) return '';
  const plus = s[0] === '+';
  const digits = s.replace(/\D/g, '');
  if (!digits) return s;
  if (plus) return '+' + digits;
  if (digits.slice(0, 2) === '00') return '+' + digits.slice(2);
  const cc = homeCode().replace('+', '');
  if (digits.indexOf(cc) === 0 && digits.length >= cc.length + 7) return '+' + digits;
  if (digits[0] === '0' && digits.length >= 8 && digits.length <= 11) return '+' + cc + digits.slice(1);
  return s;
}
/** Is the number clear (has a country code)? */
const phoneClear = (p) => /^\+\d{8,15}$/.test(String(p || ''));
function telDigits(p) { const n = normPhone(p); return n[0] === '+' ? n : n.replace(/[^\d+]/g, ''); }
function contactBtns(phone, name) {
  if (!phone) return '';
  const t = telDigits(phone);
  const wa = t.replace(/\D/g, '');
  return `<span class="cbtns"><a class="btn sm ghost icon" href="tel:${esc(t)}" title="Call ${esc(name || '')}" aria-label="Call">${icon('phone', 'sm')}</a>
    <a class="btn sm ghost icon" href="sms:${esc(t)}" title="SMS" aria-label="SMS">${icon('chat', 'sm')}</a>
    <a class="btn sm ghost icon wa-ic" href="https://wa.me/${esc(wa)}" target="_blank" rel="noopener" title="WhatsApp" aria-label="WhatsApp">${icon('wa', 'sm')}</a></span>`;
}
const canPickContacts = () => !!(navigator.contacts && navigator.contacts.select);
function contactPickBtns(formSel) {
  return `<div class="row" style="gap:.4rem;flex-wrap:wrap;margin:-.2rem 0 .6rem">${canPickContacts() ? `<button type="button" class="btn sm" data-act="pick-contact" data-f="${esc(formSel)}">${icon('user', 'sm')} From my contacts</button>` : ''}
    <label class="btn sm ghost" style="cursor:pointer">${icon('link', 'sm')} Import contact card<input type="file" accept=".vcf,text/vcard,text/x-vcard" data-input="vcf" data-f="${esc(formSel)}" hidden></label></div>`;
}
/** Reads the first name and phone from a .vcf (contact card shared from the phone's Contacts app) */
function parseVcf(txt) {
  const out = [];
  String(txt || '').split(/END:VCARD/i).forEach((card) => {
    const fn = /\nFN[^:]*:(.+)/i.exec('\n' + card);
    const n = /\nN[^:]*:(.+)/i.exec('\n' + card);
    const tel = /\nTEL[^:]*:(.+)/i.exec('\n' + card);
    const name = (fn ? fn[1] : n ? n[1].split(';').filter(Boolean).reverse().join(' ') : '').trim();
    if (name || tel) out.push({ name, phone: tel ? tel[1].trim() : '' });
  });
  return out;
}
function fillContact(formSel, c) {
  const f = document.querySelector(formSel);
  if (!f || !c) return;
  if (f.elements.name && c.name) f.elements.name.value = c.name;
  if (f.elements.phone && c.phone) f.elements.phone.value = normPhone(c.phone);
  if (f.elements.customerName && c.name) f.elements.customerName.value = c.name;
  if (f.elements.customerPhone && c.phone) f.elements.customerPhone.value = normPhone(c.phone);
  const ph = normPhone(c.phone);
  const dup = ph && customers().find((x) => normPhone(x.Phone) === ph);
  if (dup && formSel !== '#con-form') toast(dup.Name + ' already has this number', 'bad');
  else toast('Filled in from your contacts', 'ok');
}
function phoneHint(v) { const n = normPhone(v); return !v || phoneClear(n) ? '' : 'Check the country code (e.g. +231 for Liberia, +86 China, +233 Ghana)'; }

function customerRemoveModal() {
  const c = customers().find((x) => x.CustomerID === S.ui.crmId) || {};
  return `<div class="modal-head"><h2>Remove ${esc(c.Name || '')}?</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p class="muted">If nothing was ever recorded for this ${esc(lc(L('customer')))}, they are deleted. If they have sales, payments or invoices, they are <b>hidden</b>: the history stays, but they are no longer offered at the till. You can bring a hidden one back.</p>
    ${num(c.BalanceUSD) > 0.004 ? `<div class="card flat" style="background:var(--warn-soft)">${icon('alert', 'sm')} Owes ${fmtUSD(c.BalanceUSD)}. Collect it first, or choose Hide.</div>` : ''}
    <form id="crm-form" onsubmit="return false"><div class="field"><label>Why?</label><select name="why"><option>Added twice by mistake</option><option>Wrong name or number</option><option>Test entry</option><option>No longer a customer</option><option>Other</option></select></div>
      <div class="row" style="gap:.5rem"><button class="btn ghost" type="button" data-act="close">Cancel</button>
        <button class="btn" type="button" data-act="crm-do" data-m="hide">Hide</button><button class="btn danger grow" type="button" data-act="crm-do" data-m="auto">${icon('trash', 'sm')} Remove</button></div></form>`;
}

function viewCustomers() {
  const q = (S.ui.custListQ || '').toLowerCase();
  const list = customers().filter((c) => !q || (c.Name + ' ' + c.Phone).toLowerCase().indexOf(q) >= 0);
  const total = list.reduce((t, c) => t + Math.max(0, c.BalanceUSD), 0);
  return `<div class="page-head"><div><h2>${esc(L('customers'))} &amp; credit ${helpBtn('customers')}</h2></div>
      <div class="row" style="gap:.4rem">${can('CUSTOMER_MANAGE') && navigator.onLine ? `<button class="btn ghost sm" data-act="cust-hidden">Hidden</button>` : ''}
      ${canAny('CUSTOMER_MANAGE', 'CREDIT_SALE') ? `<button class="btn primary" data-act="new-customer">${icon('plus', 'sm')} New ${esc(lc(L('customer')))}</button>` : ''}</div></div>
    <div class="kpis" style="margin-bottom:.8rem"><div class="kpi"><div class="k">Owed to the business</div><div class="v">${fmtUSD(total)}</div><div class="s">${fmtLRD(total * rate())}</div></div>
      <div class="kpi"><div class="k">${esc(L('customers'))}</div><div class="v">${list.length}</div></div></div>
    <div class="searchbox" style="max-width:380px;margin-bottom:.8rem">${icon('search')}<input id="custlist-q" type="text" placeholder="Search name or phone" value="${esc(S.ui.custListQ || '')}" data-input="custlist-q"></div>
    <div class="card" id="cust-table">${list.map((c) => `<div class="crow">
        <span class="avatar sm">${esc(initials(c.Name))}</span>
        <span class="grow"><b>${esc(c.Name)}</b>${c._pending ? ' <span class="badge warn">not synced</span>' : ''}<div class="muted small">${esc(c.Phone || 'no phone')}${num(c.CreditLimitUSD) ? ' · limit ' + fmtUSD(c.CreditLimitUSD) : ''}</div></span>
        ${contactBtns(c.Phone, c.Name)}
        <span class="right num crow-bal"><b class="${c.BalanceUSD > 0.004 ? '' : 'muted'}">${fmtUSD(c.BalanceUSD)}</b>${curTwo() ? `<div class="muted small">${fmtLRD(c.BalanceUSD * rate())}</div>` : ''}</span>
        <span class="crow-acts">${can('CREDIT_COLLECT') && c.BalanceUSD > 0.004 ? `<button class="btn sm primary" data-act="collect" data-id="${esc(c.CustomerID)}">Receive</button>` : ''}
        ${can('CUSTOMER_MANAGE') ? `<button class="btn sm ghost" data-act="edit-customer" data-id="${esc(c.CustomerID)}">Edit</button>` : ''}
        ${can('CUSTOMER_MANAGE') && !c._pending ? `<button class="btn sm ghost icon" data-act="cust-remove" data-id="${esc(c.CustomerID)}" title="Remove">${icon('trash', 'sm')}</button>` : ''}</span></div>`).join('') || '<div class="empty">No customers</div>'}
    </div>`;
}
function customerForm(c) {
  c = c || {};
  return `<div class="modal-head"><h2>${c.CustomerID ? 'Edit' : 'New'} ${esc(lc(L('customer')))}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="customer" data-id="${esc(c.CustomerID || '')}" id="cust-form">
      ${c.CustomerID ? '' : contactPickBtns('#cust-form')}
      <div class="field"><label>Name</label><input name="name" type="text" required value="${esc(c.Name || '')}"></div>
      <div class="grid2"><div class="field"><label>Phone</label><input name="phone" type="tel" value="${esc(c.Phone || '')}" data-input="phone-check" placeholder="+231 77 000 0000"><div class="muted small ph-hint">${esc(phoneHint(c.Phone))}</div></div>
      <div class="field"><label>Credit limit (${esc(curName('USD'))})</label><input name="limit" type="number" step="any" value="${esc(c.CreditLimitUSD || '')}" ${can('CUSTOMER_MANAGE') ? '' : 'disabled'}></div></div>
      <div class="field"><label>E-mail (for invoices and receipts)</label><input name="email" type="email" value="${esc(c.Email || '')}"></div>
      <div class="field"><label>Notes</label><input name="notes" type="text" value="${esc(c.Notes || '')}"></div>
      <button class="btn primary block" type="submit">Save</button></form>`;
}

/* =====================================================================
 * Suppliers: list, deliveries with notes and costs, call/SMS/WhatsApp, pay
 * ===================================================================== */
async function loadSuppliers(fresh) {
  if (!S.vc) await vcLoad();
  const saved = vcGet('suppliers');
  if (saved && !S.sup) S.sup = Object.assign({ at: saved.at }, saved.data);
  if (!navigator.onLine || !S.session.token) { render(); return; }
  S.ui.supLoading = true; render();
  try { const d = await adminCall('supplierData', { fresh: fresh === true || undefined }); S.sup = Object.assign({ at: nowISO() }, d); vcPut('suppliers', d); }
  catch (e) { if (!S.sup) S.ui.supErr = e.message; }
  S.ui.supLoading = false; render();
}
function supName(id) { const s = (S.snap.suppliers || []).find((x) => x.SupplierID === id) || (S.sup && S.sup.suppliers || []).find((x) => x.SupplierID === id); return s ? s.Name : (id ? id : 'No supplier'); }
function viewSuppliers() {
  if (!S.sup && !S.ui.supLoading && !S.ui.supTried) { S.ui.supTried = true; setTimeout(() => loadSuppliers(), 0); }
  const d = S.sup;
  if (S.ui.supId) return supplierDetail(S.ui.supId);
  const q = (S.ui.supQ || '').toLowerCase();
  const list = d ? d.suppliers.filter((s) => s.Status !== 'DELETED' && (!q || (s.Name + ' ' + s.Phone + ' ' + s.ContactPerson).toLowerCase().indexOf(q) >= 0)) : [];
  const owe = list.reduce((a, s) => a + Math.max(0, s.balanceUSD), 0);
  return `<div class="page-head"><div><h2>Suppliers ${helpBtn('suppliers')}</h2><div class="sub">What you bought, from whom, at what cost — and what you owe</div></div>
      <div class="row" style="gap:.4rem">${freshLine(d && d.at, S.ui.supLoading)}<button class="btn ghost" data-act="sup-reload">${icon('sync', 'sm')}</button>
      ${can('STOCK_INTAKE') && store().Type !== 'HQ' ? `<button class="btn" data-act="intake">${icon('truck', 'sm')} Receive stock</button>` : ''}
      ${can('SUPPLIER_MANAGE') ? `<button class="btn primary" data-act="sup-new">${icon('plus', 'sm')} New supplier</button>` : ''}</div></div>
    ${!d ? `<div class="card empty">${S.ui.supLoading ? '<span class="spin"></span> Loading…' : esc(S.ui.supErr || 'Needs internet the first time.')}</div>` : `
    <div class="kpis" style="margin-bottom:.8rem"><div class="kpi"><div class="k">You owe suppliers</div><div class="v">${fmtUSD(owe)}</div></div>
      <div class="kpi"><div class="k">Suppliers</div><div class="v">${list.length}</div></div><div class="kpi"><div class="k">Deliveries</div><div class="v">${d.deliveries.length}</div></div></div>
    <div class="searchbox" style="max-width:380px;margin-bottom:.8rem">${icon('search')}<input id="sup-q" type="text" placeholder="Search supplier" value="${esc(S.ui.supQ || '')}" data-input="sup-q"></div>
    <div class="card">${list.map((s) => `<div class="crow" data-act="sup-open" data-id="${esc(s.SupplierID)}" style="cursor:pointer"><span class="avatar sm">${esc(initials(s.Name))}</span>
        <span class="grow"><b>${esc(s.Name)}</b><div class="muted small">${esc([s.ContactPerson, s.Phone].filter(Boolean).join(' · ') || 'no phone')}${s.lastDelivery ? ' · last delivery ' + esc(fmtDay(s.lastDelivery)) : ''}</div></span>
        ${contactBtns(s.Phone, s.Name)}
        <span class="right num crow-bal"><b class="${s.balanceUSD > 0.004 ? '' : 'muted'}">${fmtUSD(s.balanceUSD)}</b><div class="muted small">${s.deliveries} deliver${s.deliveries === 1 ? 'y' : 'ies'}</div></span></div>`).join('') || '<div class="empty">No suppliers yet.</div>'}</div>`}`;
}
function supplierDetail(id) {
  const d = S.sup || { suppliers: [], deliveries: [] };
  const s = d.suppliers.find((x) => x.SupplierID === id) || { Name: supName(id), SupplierID: id };
  const dels = d.deliveries.filter((x) => x.supplierId === id);
  return `<div class="page-head"><div><button class="btn ghost sm" data-act="sup-back">← All suppliers</button><h2 style="margin-top:.4rem">${esc(s.Name)}</h2>
      <div class="sub">${esc([s.ContactPerson, s.Phone, s.Address].filter(Boolean).join(' · '))}</div></div>
      <div class="row" style="gap:.4rem;flex-wrap:wrap">${contactBtns(s.Phone, s.Name)}
      ${can('SUPPLIER_PAY') && store().Type !== 'HQ' ? `<button class="btn primary" data-act="sup-pay" data-id="${esc(id)}">${icon('cash', 'sm')} Pay supplier</button>` : ''}
      ${can('SUPPLIER_MANAGE') ? `<button class="btn ghost" data-act="sup-edit" data-id="${esc(id)}">Edit</button>` : ''}</div></div>
    <div class="kpis" style="margin-bottom:.8rem"><div class="kpi"><div class="k">You owe</div><div class="v">${fmtUSD(s.balanceUSD || 0)}</div></div><div class="kpi"><div class="k">Deliveries</div><div class="v">${dels.length}</div></div></div>
    ${s.Notes ? `<p class="muted">${esc(s.Notes)}</p>` : ''}
    <h3>Deliveries — newest first</h3>
    ${dels.map((x) => `<div class="card dlv"><div class="row between"><b>${esc(fmtDay(x.at))}${x.invoiceNo ? ' · invoice ' + esc(x.invoiceNo) : ''}</b>${x.totalCost !== undefined ? `<b class="num">${fmtCur(x.totalCost, x.currency)}</b>` : ''}</div>
        ${x.note ? `<div class="dlv-note">${icon('edit', 'sm')} ${esc(x.note)}</div>` : ''}
        <div class="olines" style="border:0;margin:.3rem 0 0;padding:0">${x.items.map((it) => `<div><span>${fmtQty(it.qty)} × ${esc(it.name)}${it.unitCost !== undefined ? ' @ ' + fmtCur(it.unitCost, x.currency) + (num(it.extra) ? ' <span class="muted small">+ ' + fmtCur(it.extra, x.currency) + ' extra = ' + fmtCur(num(it.unitCost) + num(it.extra), x.currency) + ' landed</span>' : '') : ''}</span>${it.unitCost !== undefined ? `<span class="num">${fmtCur(num(it.unitCost) * num(it.qty), x.currency)}</span>` : ''}</div>`).join('')}</div>
        ${(x.extras || []).length ? `<div class="muted small" style="margin-top:.3rem">Extra costs: ${x.extras.map((e) => esc(e.name) + ' ' + fmtCur(e.amount, e.currency) + ' (shared by ' + esc(SPLIT_NAMES[e.split] || e.split) + ')').join(' · ')}</div>` : ''}
        <div class="muted small">${esc(storeName(x.storeId))}${x.paidUSD ? ' · paid on delivery ' + fmtUSD(x.paidUSD) : ''}</div></div>`).join('') || '<div class="card empty">No deliveries recorded from this supplier yet.</div>'}`;
}
function supplierForm(s) {
  s = s || {};
  return `<div class="modal-head"><h2>${s.SupplierID ? 'Edit' : 'New'} supplier</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="supplier" data-id="${esc(s.SupplierID || '')}" id="sup-form">${s.SupplierID ? '' : contactPickBtns('#sup-form')}
      <div class="field"><label>Name</label><input name="name" type="text" required value="${esc(s.Name || '')}"></div>
      <div class="grid2"><div class="field"><label>Contact person</label><input name="contactPerson" type="text" value="${esc(s.ContactPerson || '')}"></div>
        <div class="field"><label>Phone</label><input name="phone" type="tel" value="${esc(s.Phone || '')}" data-input="phone-check" placeholder="+86 138 0000 0000"><div class="muted small ph-hint">${esc(phoneHint(s.Phone))}</div></div></div>
      <div class="field"><label>Address / country</label><input name="address" type="text" value="${esc(s.Address || '')}"></div>
      <div class="field"><label>Notes</label><input name="notes" type="text" value="${esc(s.Notes || '')}" placeholder="e.g. sends by sea every 6 weeks"></div>
      <button class="btn primary block" type="submit">Save supplier</button></form>`;
}
function supPayModal() {
  const s = (S.sup && S.sup.suppliers || []).find((x) => x.SupplierID === S.ui.supPay) || { Name: supName(S.ui.supPay) };
  return `<div class="modal-head"><h2>Pay ${esc(s.Name)}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    ${s.balanceUSD ? `<p class="muted">You owe ${fmtUSD(s.balanceUSD)}</p>` : ''}
    <form data-form="sup-pay"><div class="grid2"><div class="field"><label>Currency</label><select name="currency">${curOptions('USD')}</select></div>
      <div class="field"><label>Amount</label><input name="amount" type="number" step="any" min="0" required class="bigin"></div></div>
      <div class="field"><label>Paid from</label><div class="seg pot-seg">${POT_NAMES.map((k, i) => `<label><input type="radio" name="pot" value="${k[0]}" ${i ? '' : 'checked'}> ${k[1]}</label>`).join('')}</div></div>
      <div class="field"><label>Reference / note</label><input name="note" type="text"></div>
      <button class="btn primary block" type="submit">Save payment</button></form>`;
}

/* ---------- Receive stock: note, last cost, extra costs shared by weight / value / quantity / by hand ---------- */
const SPLIT_NAMES = { weight: 'weight', value: 'value', qty: 'quantity', manual: 'hand' };
function lastCost(pid) { const l = S.sup && S.sup.lastCost && S.sup.lastCost[pid]; return l || null; }
/** Shares each extra cost over the lines; returns per-line extra per unit (in the delivery currency). */
function landedShares(ls, extras, cur) {
  const per = ls.map(() => 0);
  extras.forEach((x) => {
    const amt = num(x.amount); if (!(amt > 0)) return;
    const inCur = x.currency === cur ? amt : (cur === 'USD' ? amt / rate() : amt * rate());
    let w = ls.map((l) => {
      const q = num(l.qty);
      if (x.split === 'weight') return q * num(l.weight);
      if (x.split === 'qty') return q;
      if (x.split === 'manual') return 0;
      return q * num(l.unitCost);
    });
    if (x.split === 'manual') { ls.forEach((l, i) => { const q = num(l.qty); per[i] += q > 0 ? num((l.manual || {})[x.k]) / q : 0; }); return; }
    let tot = w.reduce((a, b) => a + b, 0);
    if (!(tot > 0)) { w = ls.map((l) => num(l.qty) * num(l.unitCost)); tot = w.reduce((a, b) => a + b, 0); }
    if (!(tot > 0)) { w = ls.map((l) => num(l.qty)); tot = w.reduce((a, b) => a + b, 0); }
    ls.forEach((l, i) => { const q = num(l.qty); if (q > 0 && tot > 0) per[i] += inCur * w[i] / tot / q; });
  });
  return per;
}
function intakeModal() {
  if (!S.sup && navigator.onLine && S.session.token && !S.ui.supTried) { S.ui.supTried = true; loadSuppliers().then(() => { if (modalFn === intakeModal) refreshModal(); }); }
  const sups = S.snap.suppliers || [];
  const simple = !feature('Suppliers');
  const it = S.ui.intake || (S.ui.intake = { currency: 'USD', extras: [] });
  const cur = it.currency;
  const shares = landedShares(lines, it.extras, cur);
  const needW = it.extras.some((x) => x.split === 'weight');
  const totGoods = lines.reduce((a, l) => a + num(l.qty) * num(l.unitCost), 0);
  const totExtra = lines.reduce((a, l, i) => a + num(l.qty) * shares[i], 0);
  return `<div class="modal-head"><h2>${simple ? 'Add stock' : 'Receive stock from supplier'} ${helpBtn('intake')}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <form data-form="intake">
      ${simple ? '<input type="hidden" name="supplierId" value=""><input type="hidden" name="invoiceNo" value="">' : `<div class="grid2"><div class="field"><label>Supplier</label><select name="supplierId"><option value="">— none —</option>${sups.map((s) => `<option value="${esc(s.SupplierID)}" ${it.supplierId === s.SupplierID ? 'selected' : ''}>${esc(s.Name)}</option>`).join('')}</select></div>
      <div class="field"><label>Invoice no.</label><input name="invoiceNo" type="text" value="${esc(it.invoiceNo || '')}" data-input="in-f" data-k="invoiceNo"></div></div>`}
      <div class="grid2"><div class="field"><label>Currency of costs</label><select name="currency" data-input="in-cur">${curOptions(cur)}</select></div>
      ${simple ? '<input type="hidden" name="paid" value="0">' : `<div class="field"><label>Paid to the supplier now</label><input name="paid" type="number" step="any" value="${esc(it.paid || 0)}" data-input="in-f" data-k="paid"></div>`}</div>
      ${simple ? '' : `<div class="field"><label>Note — what you bought <span class="muted small">(to compare later)</span></label><textarea name="note" rows="2" data-input="in-f" data-k="note" placeholder="e.g. 10 rolls of lace from Guangzhou, better quality than last time">${esc(it.note || '')}</textarea></div>`}
      <label>Items</label>
      <div id="lines">${lines.map((l, i) => { const lc0 = lastCost(l.productId); const p = productById(l.productId) || {};
        return `<div class="in-line"><div class="row" style="gap:.4rem">
          <select class="grow" data-input="line" data-i="${i}" data-f="productId" style="min-width:150px">${productOptions(l.productId)}</select>
          <input type="number" step="any" placeholder="Qty" value="${esc(l.qty)}" data-input="line" data-i="${i}" data-f="qty" style="width:80px">
          <input type="number" step="any" placeholder="Unit cost" value="${esc(l.unitCost)}" data-input="line" data-i="${i}" data-f="unitCost" style="width:100px">
          ${needW ? `<input type="number" step="any" placeholder="kg each" value="${esc(l.weight !== undefined ? l.weight : (p.WeightKg || ''))}" data-input="line" data-i="${i}" data-f="weight" style="width:84px" title="Weight of one unit (kg)">` : ''}
          <button class="btn ghost icon sm" type="button" data-act="line-del" data-i="${i}">${icon('trash', 'sm')}</button></div>
          <div class="muted small in-meta">${lc0 ? 'Last time: ' + fmtCur(lc0.cost, lc0.currency) + (lc0.landed > lc0.cost + 0.0001 ? ' (landed ' + fmtCur(lc0.landed, lc0.currency) + ')' : '') + ' · ' + esc(fmtDay(lc0.at)) + ' · ' + esc(supName(lc0.supplierId)) : ''}
            ${shares[i] > 0 ? `<b> · extra ${fmtCur(shares[i], cur)} each → landed ${fmtCur(num(l.unitCost) + shares[i], cur)}</b>` : ''}</div></div>`; }).join('')}</div>
      <button class="btn sm" type="button" data-act="line-add" data-kind="intake">${icon('plus', 'sm')} Add item</button>
      ${simple ? '' : `<div class="card flat in-extra"><div class="row between"><b>Extra costs for this delivery</b><button class="btn sm" type="button" data-act="in-extra-add">${icon('plus', 'sm')} Add</button></div>
        <p class="muted small" style="margin:.2rem 0 .4rem">Transport, shipping, clearing, customs… They are shared over the items, so each item's cost (and profit) is right. Heavy goods: share by weight. Customs: usually by value.</p>
        ${it.extras.map((x, k) => `<div class="ex-row"><input type="text" value="${esc(x.name)}" placeholder="e.g. Shipping" data-input="ex" data-k="${k}" data-f="name">
          <input type="number" step="any" value="${esc(x.amount)}" placeholder="Amount" data-input="ex" data-k="${k}" data-f="amount">
          <select data-input="ex" data-k="${k}" data-f="currency">${curOptions(x.currency)}</select>
          <select data-input="ex" data-k="${k}" data-f="split">${Object.keys(SPLIT_NAMES).map((s) => `<option value="${s}" ${x.split === s ? 'selected' : ''}>by ${SPLIT_NAMES[s]}</option>`).join('')}</select>
          <select data-input="ex" data-k="${k}" data-f="pot"><option value="cash" ${x.pot === 'cash' ? 'selected' : ''}>paid in cash</option><option value="mobile" ${x.pot === 'mobile' ? 'selected' : ''}>paid by mobile money</option><option value="bank" ${x.pot === 'bank' ? 'selected' : ''}>paid from bank</option><option value="unpaid" ${x.pot === 'unpaid' ? 'selected' : ''}>not paid yet</option></select>
          <button class="btn ghost icon sm" type="button" data-act="in-extra-del" data-k="${k}">${icon('trash', 'sm')}</button>
          ${x.split === 'manual' ? `<div class="ex-man">${lines.map((l, i) => `<label class="small">${esc(pname(productById(l.productId)) || '')}<input type="number" step="any" value="${esc((l.manual || {})[x.k] || '')}" data-input="ex-man" data-i="${i}" data-k="${esc(x.k)}"></label>`).join('')}</div>` : ''}</div>`).join('')}
        ${totExtra > 0 ? `<div class="olines" style="margin:.4rem 0 0"><div><span>Goods (to the supplier)</span><b class="num">${fmtCur(totGoods, cur)}</b></div><div><span>Extra costs</span><b class="num">${fmtCur(totExtra, cur)}</b></div><div><span><b>Landed total</b></span><b class="num">${fmtCur(totGoods + totExtra, cur)}</b></div></div>` : ''}</div>`}
      <button class="btn primary block" style="margin-top:1rem" type="submit">${simple ? 'Add to stock' : 'Save delivery'}</button></form>`;
}
function intakeSimple() { return intakeModal(); }

/* =====================================================================
 * Money: both currencies in one entry, link to a job (invoice), invoice payments explained
 * ===================================================================== */
function openJobs() { return (S.contracts || []).filter((c) => c.InvoiceNo && ['INVOICED', 'PART_PAID', 'PAID'].indexOf(c.Status) >= 0); }
function potLabel(k, t) { const x = POT_NAMES.find((p) => p[0] === (k || 'cash')); return x ? x[1] : 'Cash'; }
function potSelect(t, val, attrs) {
  return `<select ${attrs}>${POT_NAMES.map((p) => `<option value="${p[0]}" ${(val || 'cash') === p[0] ? 'selected' : ''}>${t === 'expense' ? 'from ' : 'into '}${p[1].toLowerCase()}</option>`).join('')}</select>`;
}
/* v2.2.1: one entry, several lines — each line has its own amount, currency and "received into" / "paid from" */
function mLines() {
  if (!S.ui.mLines) S.ui.mLines = [{ k: 'l' + Date.now(), amount: '', cur: 'USD', pot: 'cash' }];
  return S.ui.mLines;
}
function mLinesTotal(L) {
  const by = {}; L.forEach((l) => { const a = num(l.amount); if (a > 0) by[l.cur] = (by[l.cur] || 0) + a; });
  return Object.keys(by).map((c) => fmtCur(by[c], c)).join(' + ');
}
function mLinesHtml(t) {
  const L = mLines(); const two = curTwo();
  const tot = mLinesTotal(L);
  return `<div class="field ml-box"><label>Amount and ${t === 'expense' ? 'where it was paid from' : 'where it was received'}</label>
    ${L.map((l, i) => `<div class="ml-line ${two ? '' : 'one'}">
      <input type="number" step="any" min="0" inputmode="decimal" class="bigin" placeholder="0" value="${esc(l.amount)}" data-input="ml" data-i="${i}" data-f="amount" aria-label="Amount">
      ${two ? `<select data-input="ml" data-i="${i}" data-f="cur" aria-label="Currency">${curOptions(l.cur)}</select>` : ''}
      ${potSelect(t, l.pot, `data-input="ml" data-i="${i}" data-f="pot" aria-label="${t === 'expense' ? 'Paid from' : 'Received into'}"`)}
      ${L.length > 1 ? `<button type="button" class="btn ghost icon sm" data-act="ml-del" data-i="${i}" aria-label="Remove line">${icon('x', 'sm')}</button>` : ''}
    </div>`).join('')}
    <div class="row between" style="align-items:center;margin-top:.3rem"><button type="button" class="btn sm" data-act="ml-add">${icon('plus', 'sm')} Add another line</button>
      <span class="muted small" id="ml-tot">${L.length > 1 && tot ? 'Total: <b>' + tot + '</b>' : ''}</span></div>
    <p class="muted small" style="margin:.3rem 0 0">Got it in different ways${two ? ' or currencies' : ''}? e.g. ${fmtCur(50, 'USD')} cash${two ? ' + ' + fmtCur(3000, 'LRD') + ' mobile money' : ' + ' + fmtCur(20, 'USD') + ' bank'} — add a line for each part. It is saved as one entry.</p></div>`;
}
function moneyForm(t, e) {
  const cats = moneyCats(t).map((c) => c.Name);
  if (e && cats.indexOf(e.category) < 0) cats.unshift(e.category);
  const dt = e ? new Date(e.timestamp) : new Date();
  const dstr = new Date(dt.getTime() - dt.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
  const jobs = t === 'expense' && feature('Contracts') ? openJobs() : [];
  return `<div class="grid2"><div class="field"><label>Category</label><select name="category" required data-input="m-catpick">${cats.map((c) => `<option ${e && e.category === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
        <div class="field"><label>${t === 'expense' ? 'Paid to' : 'Received from'}</label><input name="party" type="text" value="${esc(e ? e.party : '')}"></div></div>
      <div class="ci-warn" id="ci-warn" ${e || t !== 'income' || !/contract income/i.test(cats[0] || '') ? 'hidden' : ''}>${icon('alert', 'sm')} Payments on invoices are recorded automatically when you use <b>Record payment</b> on the invoice — don't add them here again.</div>
      <div class="field"><label>Description</label><input name="description" type="text" value="${esc(e ? e.description : '')}"></div>
      ${e ? `<div class="grid2"><div class="field"><label>Amount</label><div class="row" style="gap:.3rem"><input name="amount" type="number" step="any" min="0" required value="${esc(e.amount)}" class="bigin" style="flex:1">${curTwo() || e.currency !== 'USD' ? `<select name="currency">${curOptions(e.currency)}</select>` : `<input type="hidden" name="currency" value="${esc(e.currency)}">`}</div></div>
        <div class="field"><label>${t === 'expense' ? 'Paid from' : 'Received into'}</label>${potSelect(t, e.pot, 'name="pot"')}</div></div>
        ${e.groupId ? `<p class="muted small" style="margin:-.3rem 0 .6rem">This is one part of an entry with several lines. You are changing this part only.</p>` : ''}`
      : mLinesHtml(t)}
      ${jobs.length ? `<div class="field"><label>For a job (invoice) <span class="muted small">— optional, shows the profit of custom work</span></label><select name="jobId"><option value="">— not for a job —</option>${jobs.map((c) => `<option value="${esc(c.ContractID)}" ${e && e.jobId === c.ContractID ? 'selected' : ''}>${esc(c.InvoiceNo)} · ${esc(c.Title)} · ${esc(c.CustomerName)}</option>`).join('')}</select></div>` : ''}
      ${e ? `<div class="field"><label>Date</label><input name="date" type="date" value="${dstr}" max="${new Date().toISOString().slice(0, 10)}"></div>
        <p class="muted small">The exchange rate stays the one used on the day it was first recorded${e.rate ? ' (' + fmtQty(e.rate) + ')' : ''}, so older reports don't change.</p>` : ''}`;
}
FORMS.money = (f) => {
  const t = f.dataset.t;
  const L = mLines().map((l) => ({ amount: num(l.amount), cur: curTwo() ? l.cur : 'USD', pot: l.pot || 'cash' })).filter((l) => l.amount > 0);
  if (!L.length) { toast('Enter an amount', 'bad'); return; }
  const base = { category: f.category.value, description: f.description.value.trim() };
  if (t === 'expense') base.paidTo = f.party.value.trim(); else base.receivedFrom = f.party.value.trim();
  if (f.jobId && f.jobId.value) base.jobId = f.jobId.value;
  const groupId = L.length > 1 ? 'G-' + uuid().slice(0, 13) : undefined;
  L.forEach((l) => {
    const r = Object.assign({}, base, { currency: l.cur, amount: l.amount, groupId });
    if (l.pot !== 'cash') r.pot = l.pot;
    enqueue(t, r);
  });
  const tot = mLinesTotal(L.map((l) => ({ amount: l.amount, cur: l.cur })));
  S.ui.mLines = null;
  toast((t === 'expense' ? 'Expense' : 'Income') + ' saved' + (L.length > 1 ? ' (' + tot + ')' : ''), 'ok');
  if (modalFn === moneyNewModal) closeModal();
  render();
};
/* re-draw the pop-up without losing what was typed in its other boxes */
function refreshModalKeep() {
  const f = $('#modal form'); const keep = {};
  if (f) Array.from(f.elements).forEach((x) => { if (x.name && x.type !== 'radio' && x.type !== 'checkbox') keep[x.name] = x.value; });
  refreshModal();
  const g = $('#modal form');
  if (g) Object.keys(keep).forEach((n) => { const x = g.elements[n]; if (x && x.value !== undefined && !(x instanceof RadioNodeList)) x.value = keep[n]; });
}
Object.assign(ACT, {
  'ml-add': () => { const L = mLines(); const last = L[L.length - 1] || {}; L.push({ k: 'l' + Date.now(), amount: '', cur: curTwo() && last.cur === 'USD' ? 'LRD' : 'USD', pot: 'cash' }); refreshModalKeep();
    const a = document.querySelectorAll('#modal [data-input=ml][data-f=amount]'); if (a.length) a[a.length - 1].focus(); },
  'ml-del': (el) => { mLines().splice(+el.dataset.i, 1); refreshModalKeep(); }
});
const CONTRACT_INCOME = /^contract income$/i;

/* =====================================================================
 * Quotes & invoices: saved list first, customer picker that works on phones, units as a list, job profit
 * ===================================================================== */
async function loadContracts(fresh) {
  if (!S.vc) await vcLoad();
  const saved = vcGet('contracts');
  if (saved && !S.contracts) { S.contracts = saved.data; S.ui.conAt = saved.at; }
  if (!navigator.onLine || !S.session.token) { render(); return; }
  S.ui.conLoading = true; render();
  try { const r = await adminCall('contractList', { fresh: fresh === true || undefined }); S.contracts = r.contracts; S.ui.conAt = nowISO(); vcPut('contracts', r.contracts); }
  catch (e) { if (!S.contracts) toast(e.message, 'bad'); }
  S.ui.conLoading = false; render();
}
const CON_UNITS = ['pcs', 'yards', 'metres', 'sets', 'pairs', 'dozen', 'bundles', 'rolls', 'bags', 'kg', 'litres', 'hours', 'days', 'trips', 'job'];
function conUnitSelect(i, v) {
  const list = CON_UNITS.slice(); if (v && list.indexOf(v) < 0) list.unshift(v);
  return `<select name="unit_${i}" data-input="con-unit" data-i="${i}"><option value="">—</option>${list.map((u) => `<option ${u === v ? 'selected' : ''}>${esc(u)}</option>`).join('')}<option value="__other">Other…</option></select>`;
}
function conCustSuggest(q) {
  q = String(q || '').trim().toLowerCase();
  const list = customers().filter((c) => !q || (c.Name + ' ' + c.Phone).toLowerCase().indexOf(q) >= 0).slice(0, 6);
  if (!list.length) return q ? `<div class="sug-empty muted small">New ${esc(lc(L('customer')))}: “${esc(q)}” — fill in the phone below</div>` : '';
  return list.map((c) => `<button type="button" class="sug" data-act="con-cust-pick" data-id="${esc(c.CustomerID)}"><b>${esc(c.Name)}</b><span class="muted small">${esc(c.Phone || '')}</span></button>`).join('');
}
function jobCard(c) {
  if (!c.InvoiceNo || (!num(c.Spent) && !can('EXPENSE_RECORD'))) return '';
  const prof = can('VIEW_COST_PROFIT');
  return `<div class="card" style="margin-top:1rem"><div class="row between"><h3 style="margin:0">Job profit ${helpBtn('job')}</h3>
      ${can('EXPENSE_RECORD') && store().Type !== 'HQ' ? `<button class="btn sm" data-act="job-expense" data-id="${esc(c.ContractID)}">${icon('plus', 'sm')} Add a cost for this job</button>` : ''}</div>
    <div class="olines" style="border:0;margin:.4rem 0 0;padding:0">
      <div><span>Agreed (total)</span><b class="num">${fmtCur(c.Total, c.Currency)}</b></div>
      <div><span>Received so far</span><span class="num">${fmtCur(c.Paid, c.Currency)}</span></div>
      <div><span>Spent on the job${c.SpentCount ? ' (' + c.SpentCount + ' cost' + (c.SpentCount === 1 ? '' : 's') + ')' : ''}</span><span class="num">−${fmtCur(c.Spent || 0, c.Currency)}</span></div>
      ${prof ? `<div><span><b>Profit so far</b></span><b class="num ${num(c.ProfitSoFar) < 0 ? 'neg' : 'pos'}">${fmtCur(c.ProfitSoFar, c.Currency)}</b></div>
      <div class="muted"><span>Profit when fully paid</span><span class="num">${fmtCur(c.ProfitExpected, c.Currency)}</span></div>` : ''}</div>
    <p class="muted small" style="margin:.4rem 0 0">Costs are expenses saved with “For a job” = this invoice (materials, labour, transport). Payments on this invoice are already in Money as “Contract Income”.</p></div>`;
}

/* =====================================================================
 * Reports: more views — products per month, categories, stock value, jobs
 * ===================================================================== */
const REP_VIEWS = [['overview', 'Overview'], ['products', 'Products'], ['categories', 'Categories'], ['stockv', 'Stock value'], ['jobs', 'Jobs']];
const PV_PERIODS = [['month', 'This month'], ['lastmonth', 'Last month'], ['3m', '3 months'], ['6m', '6 months'], ['year', 'This year']];
function pvRange(p) {
  const d0 = new Date(); d0.setHours(0, 0, 0, 0); const tm = new Date(+d0 + 864e5);
  if (p === 'lastmonth') return [new Date(d0.getFullYear(), d0.getMonth() - 1, 1), new Date(d0.getFullYear(), d0.getMonth(), 1)];
  if (p === '3m') return [new Date(d0.getFullYear(), d0.getMonth() - 2, 1), tm];
  if (p === '6m') return [new Date(d0.getFullYear(), d0.getMonth() - 5, 1), tm];
  if (p === 'year') return [new Date(d0.getFullYear(), 0, 1), tm];
  return [new Date(d0.getFullYear(), d0.getMonth(), 1), tm];
}
async function loadPV(fresh) {
  const p = S.ui.pvP || '3m';
  const key = 'pv|' + p + '|' + S.ui.reportStore;
  if (!S.vc) await vcLoad();
  const saved = vcGet(key);
  if (saved && (!S.pv || S.pv.key !== key)) S.pv = { key, data: saved.data, at: saved.at };
  S.ui.pvLoading = true; render();
  const [from, to] = pvRange(p);
  try {
    const d = await adminCall('profitView', { from: from.toISOString(), to: to.toISOString(), storeIds: S.ui.reportStore === 'all' ? [] : [S.ui.reportStore], fresh: fresh === true || undefined });
    S.pv = { key, data: d, at: nowISO() }; vcPut(key, d);
  } catch (e) { if (!S.pv || S.pv.key !== key) S.ui.pvErr = e.message; }
  S.ui.pvLoading = false; render();
}
async function loadJobs(fresh) {
  if (!S.vc) await vcLoad();
  const saved = vcGet('jobs');
  if (saved && !S.jobs) S.jobs = { data: saved.data, at: saved.at };
  S.ui.jobsLoading = true; render();
  try { const d = await adminCall('jobs', { fresh: fresh === true || undefined }); S.jobs = { data: d, at: nowISO() }; vcPut('jobs', d); }
  catch (e) { if (!S.jobs) S.ui.jobsErr = e.message; }
  S.ui.jobsLoading = false; render();
}
function pvBody(kind) {
  if (!can('VIEW_COST_PROFIT')) return '<div class="card empty">Only the owner and managers can see profit and costs.</div>';
  const key = 'pv|' + (S.ui.pvP || '3m') + '|' + S.ui.reportStore;
  if ((!S.pv || S.pv.key !== key) && !S.ui.pvLoading) setTimeout(() => loadPV(), 0);
  const d = S.pv && S.pv.key === key ? S.pv.data : null;
  const head = `<div class="row between" style="flex-wrap:wrap;gap:.5rem;margin-bottom:.6rem"><div class="seg">${PV_PERIODS.map((x) => `<button class="${(S.ui.pvP || '3m') === x[0] ? 'on' : ''}" data-act="pv-p" data-p="${x[0]}">${x[1]}</button>`).join('')}</div>${freshLine(S.pv && S.pv.at, S.ui.pvLoading)}</div>`;
  if (!d) return head + `<div class="card empty">${S.ui.pvLoading ? '<span class="spin"></span> Loading…' : esc(S.ui.pvErr || 'Needs internet.')}</div>`;
  const cats = Array.from(new Set(d.products.map((x) => x.category).concat(d.stock.map((x) => x.category)))).sort();
  const fc = S.ui.pvCat || '', q = (S.ui.pvQ || '').toLowerCase();
  const filt = `<div class="m-filters"><div class="searchbox">${icon('search')}<input id="pv-q" type="text" placeholder="Search product" value="${esc(S.ui.pvQ || '')}" data-input="pv-q"></div>
    <select data-input="pv-cat"><option value="">All categories</option>${cats.map((c) => `<option ${c === fc ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>`;
  const keep = (x) => (!fc || x.category === fc) && (!q || String(x.name).toLowerCase().indexOf(q) >= 0);
  if (kind === 'products') {
    const ms = d.months.slice(-6);
    const list = d.products.filter(keep);
    const tot = list.reduce((a, x) => { a.r += x.revenueUSD; a.c += x.costUSD; a.p += x.profitUSD; return a; }, { r: 0, c: 0, p: 0 });
    return head + filt + `<div class="kpis"><div class="kpi"><div class="k">Sales</div><div class="v">${fmtUSD(tot.r)}</div></div><div class="kpi"><div class="k">Cost of goods</div><div class="v">${fmtUSD(tot.c)}</div></div><div class="kpi"><div class="k">Profit on goods</div><div class="v">${fmtUSD(tot.p)}</div><div class="s">${tot.r ? Math.round(tot.p / tot.r * 100) : 0}% margin</div></div></div>
      <div class="card table-wrap" style="margin-top:.8rem"><table class="pv"><thead><tr><th>Product</th>${ms.map((m) => `<th class="right">${new Date(m + '-15').toLocaleDateString('en-GB', { month: 'short' })}</th>`).join('')}<th class="right">Sold</th><th class="right">Profit</th></tr></thead><tbody>
      ${list.slice(0, 150).map((x) => `<tr><td><b>${esc(x.name)}</b><div class="muted small">${esc(x.category)} · ${fmtQty(x.qty)} sold</div></td>${ms.map((m) => { const v = x.months[m]; return `<td class="right num">${v ? fmtUSD(v.profitUSD) : '<span class="muted">—</span>'}</td>`; }).join('')}
        <td class="right num">${fmtUSD(x.revenueUSD)}</td><td class="right num"><b class="${x.profitUSD < 0 ? 'neg' : ''}">${fmtUSD(x.profitUSD)}</b></td></tr>`).join('') || `<tr><td colspan="${ms.length + 3}" class="empty">No sales</td></tr>`}</tbody></table></div>
      <p class="muted small">Profit per product per month = what it sold for minus what those items cost you (landed cost). Monthly columns show profit.</p>`;
  }
  if (kind === 'categories') {
    const list = d.categories.filter((x) => !fc || x.name === fc);
    return head + `<div class="card table-wrap"><table class="pv"><thead><tr><th>Category</th><th class="right">Bought (cost)</th><th class="right">Sold for</th><th class="right">Cost of sold</th><th class="right">Profit</th><th class="right">Stock now (cost)</th></tr></thead><tbody>
      ${list.map((x) => `<tr><td><b>${esc(x.name)}</b><div class="muted small">${fmtQty(x.qtyBought)} bought · ${fmtQty(x.qtySold)} sold</div></td><td class="right num">${fmtUSD(x.boughtCostUSD)}</td><td class="right num">${fmtUSD(x.revenueUSD)}</td><td class="right num">${fmtUSD(x.soldCostUSD)}</td><td class="right num"><b>${fmtUSD(x.profitUSD)}</b></td><td class="right num">${fmtUSD(x.stockCostUSD)}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">Nothing yet</td></tr>'}
      </tbody></table></div><p class="muted small">Bought = deliveries received in the period, including their share of transport, clearing and customs.</p>`;
  }
  const st = d.stock.filter(keep);
  const t = st.reduce((a, x) => { a.c += x.costUSD; a.s += x.sellUSD; a.p += x.profitUSD; return a; }, { c: 0, s: 0, p: 0 });
  return head + filt + `<div class="kpis"><div class="kpi"><div class="k">Stock at cost</div><div class="v">${fmtUSD(t.c)}</div></div><div class="kpi"><div class="k">If all sold</div><div class="v">${fmtUSD(t.s)}</div></div><div class="kpi good"><div class="k">Expected profit</div><div class="v">${fmtUSD(t.p)}</div></div></div>
    <div class="card table-wrap" style="margin-top:.8rem"><table class="pv"><thead><tr><th>Product</th><th class="right">In stock</th><th class="right">Cost</th><th class="right">Selling value</th><th class="right">Expected profit</th></tr></thead><tbody>
    ${st.slice(0, 200).map((x) => `<tr><td><b>${esc(x.name)}</b><div class="muted small">${esc(x.category)}${x.noCost ? ' · <span class="badge warn">no cost price</span>' : ''}</div></td><td class="right num">${fmtQty(x.qty)}</td><td class="right num">${fmtUSD(x.costUSD)}</td><td class="right num">${fmtUSD(x.sellUSD)}</td><td class="right num"><b>${fmtUSD(x.profitUSD)}</b></td></tr>`).join('') || '<tr><td colspan="5" class="empty">No stock</td></tr>'}
    </tbody></table></div>`;
}
function jobsBody() {
  if ((!S.jobs) && !S.ui.jobsLoading) setTimeout(() => loadJobs(), 0);
  const d = S.jobs && S.jobs.data;
  if (!d) return `<div class="card empty">${S.ui.jobsLoading ? '<span class="spin"></span> Loading…' : esc(S.ui.jobsErr || 'Needs internet.')}</div>`;
  return `<div class="row between" style="margin-bottom:.6rem"><span class="muted small">Custom work: what each invoice brought in, what it cost, the profit.</span>${freshLine(S.jobs.at, S.ui.jobsLoading)}</div>
    <div class="card table-wrap"><table class="pv"><thead><tr><th>Job</th><th class="right">Agreed</th><th class="right">Received</th><th class="right">Spent</th>${can('VIEW_COST_PROFIT') ? '<th class="right">Profit so far</th>' : ''}</tr></thead><tbody>
    ${d.jobs.map((j) => `<tr data-act="job-open" data-id="${esc(j.ContractID)}" style="cursor:pointer"><td><b>${esc(j.Title)}</b><div class="muted small">${esc(j.InvoiceNo)} · ${esc(j.CustomerName)} · ${esc(CON_LABEL[j.Status] || j.Status)}</div></td>
      <td class="right num">${fmtCur(j.Total, j.Currency)}</td><td class="right num">${fmtCur(j.Paid, j.Currency)}</td><td class="right num">${fmtCur(j.Spent, j.Currency)}</td>
      ${can('VIEW_COST_PROFIT') ? `<td class="right num"><b class="${j.ProfitSoFar < 0 ? 'neg' : ''}">${fmtCur(j.ProfitSoFar, j.Currency)}</b></td>` : ''}</tr>`).join('') || '<tr><td colspan="5" class="empty">No invoices yet</td></tr>'}
    </tbody></table></div>`;
}

/* =====================================================================
 * Owner settings: currencies, tax, home country code
 * ===================================================================== */
const V22_KEYS = ['CurrencyMode', 'MainCurrency', 'MainSymbol', 'SecondCurrency', 'SecondSymbol', 'TaxOn', 'TaxName', 'TaxRate', 'TaxInclusive', 'TaxTIN', 'HomeCountryCode'];
const CUR_PRESETS = [['USD', '$'], ['LRD', 'L$'], ['GHS', 'GH₵'], ['NGN', '₦'], ['SLE', 'Le'], ['GNF', 'FG'], ['XOF', 'CFA'], ['GMD', 'D'], ['EUR', '€'], ['GBP', '£'], ['CNY', '¥'], ['KES', 'KSh'], ['ZAR', 'R']];
function setv(k) { const r = (S.admin && S.admin.settings || []).find((x) => x.Key === k); return r ? r.Value : setting(k); }
function currencyCard() {
  const own = isOwner();
  const two = String(setv('CurrencyMode') || 'TWO').toUpperCase() !== 'ONE';
  const dis = own ? '' : 'disabled';
  return `<div class="card" style="margin-top:1rem"><h3>Currencies ${helpBtn('currency')}</h3>
    <form data-form="cur-save"><div class="seg" style="margin-bottom:.6rem"><label><input type="radio" name="mode" value="TWO" ${two ? 'checked' : ''} ${dis}> Two currencies</label><label><input type="radio" name="mode" value="ONE" ${two ? '' : 'checked'} ${dis}> One currency</label></div>
    <div class="grid2"><div class="field"><label>Main currency (code · symbol)</label><div class="row" style="gap:.3rem"><input name="mc" list="cur-codes" value="${esc(setv('MainCurrency') || 'USD')}" maxlength="4" style="width:90px" ${dis}><input name="ms" value="${esc(setv('MainSymbol') || '$')}" maxlength="4" style="width:80px" ${dis}></div></div>
      <div class="field"><label>Second currency (code · symbol)</label><div class="row" style="gap:.3rem"><input name="sc" list="cur-codes" value="${esc(setv('SecondCurrency') || 'LRD')}" maxlength="4" style="width:90px" ${dis}><input name="ss" value="${esc(setv('SecondSymbol') || 'L$')}" maxlength="4" style="width:80px" ${dis}></div></div></div>
    <div class="field"><label>Country code for phone numbers</label><input name="hc" value="${esc(setv('HomeCountryCode') || '+231')}" maxlength="5" style="width:90px" ${dis}><div class="muted small">Local numbers like 0777… get this code. Numbers starting with + or 00 (foreign suppliers) keep their own.</div></div>
    <datalist id="cur-codes">${CUR_PRESETS.map((c) => `<option value="${c[0]}">${c[1]}</option>`).join('')}</datalist>
    <p class="muted small">One currency hides every second-currency amount and the exchange rate. Your records don't move: existing amounts stay as they were saved.${own ? '' : ' Only the owner can change this.'}</p>
    ${own ? '<button class="btn primary" type="submit">Save currencies</button>' : ''}</form></div>`;
}
function taxCard() {
  const own = isOwner(); const dis = own ? '' : 'disabled';
  const on = bool(setv('TaxOn')); const incl = setv('TaxInclusive') === undefined || setv('TaxInclusive') === '' ? true : bool(setv('TaxInclusive'));
  return `<div class="card" style="margin-top:1rem"><h3>Tax ${helpBtn('tax')}</h3>
    <form data-form="tax-save"><label class="check"><input type="checkbox" name="on" ${on ? 'checked' : ''} ${dis}> Charge tax on sales</label>
    <div class="grid2"><div class="field"><label>Name on receipts</label><input name="name" value="${esc(setv('TaxName') || 'GST')}" ${dis}></div>
      <div class="field"><label>Rate (%)</label><input name="rate" type="number" step="any" min="0" max="50" value="${esc(setv('TaxRate') === undefined ? 10 : setv('TaxRate'))}" ${dis}></div></div>
    <div class="field"><label>How</label><div class="seg"><label><input type="radio" name="incl" value="1" ${incl ? 'checked' : ''} ${dis}> Prices already include it</label><label><input type="radio" name="incl" value="0" ${incl ? '' : 'checked'} ${dis}> Add it on top at the till</label></div></div>
    <div class="field"><label>Your tax number (TIN)</label><input name="tin" value="${esc(setv('TaxTIN') || '')}" ${dis}></div>
    <p class="muted small">Not sure? Keep “prices already include it”: your prices stay the same and the receipt shows how much of it is tax. Reports show the tax collected each month.</p>
    ${own ? '<button class="btn primary" type="submit">Save tax</button>' : ''}</form></div>`;
}

/* =====================================================================
 * Help: a short briefing on each screen, glossary
 * ===================================================================== */
const HELP = {
  home: ['Home', 'Your business at a glance. Pick a period at the top (or any day). Each card compares with the period before: green arrow = better, red = worse. Tap a card in “Needs attention” to go straight there.'],
  pos: ['Sell', 'Tap products to add them, then Review sale → Take payment. Choose how the customer pays; for mobile money type the transaction ID. Works without internet — the sale is sent when you are back online.'],
  stock: ['Stock', 'What you have now in this shop. Tap a product to see its card, adjust the count, or see its history. Receive stock records a delivery from a supplier.'],
  money: ['Money', 'Expenses (money out) and other income (money in that is not a sale). Sales are counted by themselves — don\'t add them here. Invoice payments are added automatically.'],
  customers: ['Customers & credit', 'People who buy on credit or get invoices. Call, SMS or WhatsApp them from here. Remove a customer added by mistake with the bin: if they have history they are hidden, not deleted.'],
  contracts: ['Quotes & invoices', 'For custom work: write a quotation, turn it into an invoice when accepted, record each payment until it is paid. Link your costs to the invoice to see the job\'s profit.'],
  receipts: ['Receipts', 'Reprint or share a receipt, find older ones, or correct a mistake (void a sale).'],
  reports: ['Reports', 'Sales, costs and profit for any period and shop. Products shows profit per product per month; Categories shows what you bought and sold; Stock value shows the profit still on your shelves; Jobs shows custom work.'],
  suppliers: ['Suppliers', 'Everyone you buy from. Each delivery keeps your note and the cost of every item, so you can compare prices later. Pay a supplier to lower what you owe.'],
  intake: ['Receiving stock', 'Add each item with its quantity and the cost per unit you paid the supplier. Add transport, shipping, clearing or customs as extra costs: they are shared over the items (heavy goods by weight, customs by value) so each item\'s real cost — the landed cost — is right.'],
  job: ['Job profit', 'Agreed is the invoice total. Received is what the customer has paid. Spent is the costs you saved with “For a job”. Profit so far = received − spent.'],
  currency: ['Currencies', 'Use one currency or two. With two, the till and reports show both and use the exchange rate. Codes and symbols are yours, e.g. GHS · GH₵.'],
  tax: ['Tax', 'If you pay a sales tax to the government (e.g. GST), switch it on. “Prices include it” keeps your prices; “add on top” adds the tax at the till.'],
  sync: ['Sync & device', 'Everything you record is kept on this phone first and sent to the server when there is internet. This screen shows what is waiting, the speed check, your PIN and the colours of this phone.']
};
const GLOSSARY = [
  ['Cost price', 'What one item cost you to buy.'], ['Landed cost', 'Cost price plus its share of transport, shipping, clearing and customs — the real cost of the item on your shelf.'],
  ['Selling price', 'What the customer pays for one item.'], ['Profit (gross)', 'Selling price minus cost price, for the items sold.'],
  ['Profit (net)', 'Gross profit minus expenses, plus other income. Loans and owner money are left out.'], ['Expected profit', 'The profit you would make if all the stock now on the shelves sold at today\'s prices.'],
  ['Expense', 'Money out for running the business: rent, fuel, salaries, repairs…'], ['Other income', 'Money in that is not a sale of stock: alterations, delivery fees…'],
  ['Credit', 'Goods given now, paid later. The customer\'s balance shows what they owe.'], ['Balance', 'What is still owed: by a customer, on an invoice, or to a supplier.'],
  ['Quotation', 'A price offer for custom work, before the customer agrees.'], ['Invoice', 'The bill once the customer agrees. Payments are recorded against it until it is paid.'],
  ['Deposit', 'The part paid before work starts.'], ['Brought forward', 'The money left at the end of last month, carried into this month\'s cash book.'],
  ['Cash book', 'Money in and out per pot (cash, mobile money, bank) for the month.'], ['Discount limit', 'The largest discount staff may give without a manager\'s reason.'],
  ['Payment fee', 'The extra a customer pays to cover the mobile-money fee. 0% for merchant accounts.'], ['Tax', 'Sales tax for the government, e.g. GST. Either inside your prices or added on top.'],
  ['Exchange rate', 'How many of the second currency for one of the main currency, e.g. 1 USD = 192 LRD.'], ['Sync', 'Sending what this phone recorded to the server, and getting the latest prices, stock and settings back.'],
  ['Stock value', 'What the stock on the shelves cost you (and what it would sell for).'], ['Void', 'Cancelling a finished sale: stock goes back, totals and credit are corrected, the record stays with the reason.']
];
function helpBtn(k) { return HELP[k] ? `<button class="qm big" data-act="help" data-k="${k}" aria-label="Help: what is this screen?">?</button>` : ''; }
function helpModal() {
  const h = HELP[S.ui.helpK] || ['Help', ''];
  return `<div class="modal-head"><h2>${esc(h[0])}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
    <p>${esc(h[1])}</p><button class="btn block ghost" data-act="go-help">${icon('book', 'sm')} Glossary — what each word means</button>`;
}
function viewHelp() {
  const q = (S.ui.helpQ || '').toLowerCase();
  return `<div class="page-head"><div><h2>Help</h2><div class="sub">What each screen is for, and what the words mean</div></div></div>
    <div class="card"><h3>Screens</h3>${Object.keys(HELP).map((k) => `<details class="help-d"><summary><b>${esc(HELP[k][0])}</b></summary><p>${esc(HELP[k][1])}</p></details>`).join('')}</div>
    <div class="card" style="margin-top:1rem"><h3>Glossary</h3><div class="searchbox" style="max-width:340px;margin-bottom:.6rem">${icon('search')}<input id="help-q" type="text" placeholder="Find a word" value="${esc(S.ui.helpQ || '')}" data-input="help-q"></div>
      <dl class="gloss">${GLOSSARY.filter((g) => !q || (g[0] + ' ' + g[1]).toLowerCase().indexOf(q) >= 0).map((g) => `<dt>${esc(g[0])}</dt><dd>${esc(g[1])}</dd>`).join('')}</dl></div>
    <div class="card" style="margin-top:1rem"><h3>How money flows</h3>
      <div class="flow"><div class="fl-in"><b>Money comes in</b><span>Till sales</span><span>Invoice payments</span><span>Other income</span><span>Credit paid back</span></div><div class="fl-arrow">→</div>
        <div class="fl-mid"><b>Cash book</b><span>Cash</span><span>Mobile money</span><span>Bank</span></div><div class="fl-arrow">→</div>
        <div class="fl-out"><b>Money goes out</b><span>Expenses</span><span>Supplier payments</span><span>Import costs</span></div></div>
      <p class="muted small">See it in Money (cash book) and in Reports. Profit = sales − cost of the goods sold − expenses + other income.</p></div>`;
}

/* =====================================================================
 * Actions, forms and inputs
 * ===================================================================== */
Object.assign(ACT, {
  'speed-clear': () => { S.speedLog = []; try { localStorage.removeItem(lsKey('sm-speed')); } catch (e) { /* ignore */ } render(); },
  'home-p': (el) => { S.ui.homeP = el.dataset.p; S.ui.homeDay = ''; render(); return loadHome(); },
  'home-reload': () => loadHome(true),
  'home-expense': () => { S.ui.moneyTab = 'expense'; showModal(moneyNewModal); },
  'home-invoice': () => { S.view = 'contracts'; render(); ACT['con-new']({ dataset: { k: 'invoice' } }); },
  'day-receipts': () => { S.view = 'receipts'; S.ui.salesFrom = S.ui.homeDay; render(); return ACT['sales-day'](); },
  'sales-day': async () => {
    const day = S.ui.salesFrom || new Date().toISOString().slice(0, 10);
    S.ui.salesLoading = true; render();
    try {
      const from = new Date(day + 'T00:00:00'), to = new Date(from.getTime() + 864e5);
      const r = await adminCall('salesList', { from: from.toISOString(), to: to.toISOString(), storeId: store().StoreID === 'HQ' ? undefined : store().StoreID, limit: 300 });
      S.ui.salesFound = r.sales;
    } catch (e) { toast(e.message, 'bad'); }
    S.ui.salesLoading = false; render();
  },
  qm: (el) => toast(el.dataset.t, 'ok'),
  help: (el) => { S.ui.helpK = el.dataset.k; showModal(helpModal); },
  'go-help': () => { closeModal(); S.view = 'help'; render(); },
  'set-accent': (el) => { try { localStorage.setItem(lsKey('sm-accent'), el.dataset.c); } catch (e) { /* ignore */ } render(); },
  'set-look': (el) => { try { localStorage.setItem(lsKey('sm-look'), el.dataset.l); } catch (e) { /* ignore */ } render(); },
  'pick-contact': async (el) => {
    try {
      const got = await navigator.contacts.select(['name', 'tel'], { multiple: false });
      const c = got && got[0];
      if (c) fillContact(el.dataset.f, { name: (c.name || [])[0] || '', phone: (c.tel || [])[0] || '' });
    } catch (e) { toast('Could not open your contacts: ' + e.message, 'bad'); }
  },
  'cust-remove': (el) => { S.ui.crmId = el.dataset.id; showModal(customerRemoveModal); },
  'cust-hidden': async () => {
    try {
      const r = await adminCall('hiddenCustomers', {});
      S.ui.hidden = r.customers;
      showModal(() => `<div class="modal-head"><h2>Hidden ${esc(lc(L('customers')))}</h2><button class="btn ghost icon" data-act="close">${icon('x')}</button></div>
        ${(S.ui.hidden || []).map((c) => `<div class="list-item"><span class="grow"><b>${esc(c.Name)}</b><div class="muted small">${esc(c.Phone || '')}</div></span><button class="btn sm" data-act="cust-restore" data-id="${esc(c.CustomerID)}">Bring back</button></div>`).join('') || '<div class="empty">None hidden.</div>'}`);
    } catch (e) { toast(e.message, 'bad'); }
  },
  'cust-restore': async (el) => {
    try { await adminCall('customerRemove', { customerId: el.dataset.id, mode: 'restore' }); closeModal(); toast('Back in the list', 'ok'); await sync(false); render(); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'sup-reload': () => loadSuppliers(true),
  'sup-open': (el, e) => { if (e && e.target.closest('a')) return; S.ui.supId = el.dataset.id; render(); window.scrollTo(0, 0); },
  'sup-back': () => { S.ui.supId = null; render(); },
  'sup-new': () => showModal(() => supplierForm()),
  'sup-edit': (el) => showModal(() => supplierForm((S.sup && S.sup.suppliers || []).find((x) => x.SupplierID === el.dataset.id))),
  'sup-pay': (el) => { S.ui.supPay = el.dataset.id; showModal(supPayModal); },
  'in-extra-add': () => { const it = S.ui.intake; it.extras.push({ k: 'x' + Date.now(), name: it.extras.length ? 'Clearing' : 'Shipping', amount: '', currency: it.currency, split: it.extras.length ? 'value' : 'weight', pot: 'cash' }); refreshModal(); },
  'in-extra-del': (el) => { S.ui.intake.extras.splice(+el.dataset.k, 1); refreshModal(); },
  intake: () => { lines = [{ productId: (S.snap.products[0] || {}).ProductID, qty: '', unitCost: '' }]; S.ui.intake = { currency: 'USD', extras: [] }; showModal(intakeModal, true); },
  'job-expense': (el) => { S.ui.moneyTab = 'expense'; S.ui.jobPre = el.dataset.id; showModal(moneyNewModal); setTimeout(() => { const s = document.querySelector('#modal select[name=jobId]'); if (s) s.value = S.ui.jobPre; }, 0); },
  'job-open': (el) => { S.view = 'contracts'; S.ui.conId = el.dataset.id; render(); },
  'rep-view': (el) => { S.ui.repView = el.dataset.v; render(); },
  'pv-p': (el) => { S.ui.pvP = el.dataset.p; S.pv = null; render(); return loadPV(); },
  'rep-load': () => { if ((S.ui.repView || 'overview') === 'jobs') return loadJobs(true); if ((S.ui.repView || 'overview') !== 'overview') return loadPV(true); return loadReport(true); },
  'con-load': () => loadContracts(true),
  'con-cust-pick': (el) => {
    const c = customers().find((x) => x.CustomerID === el.dataset.id); const f = $('#con-form');
    if (!c || !f) return;
    f.customerName.value = c.Name; if (f.customerPhone && !f.customerPhone.value) f.customerPhone.value = c.Phone || '';
    if (f.customerEmail && !f.customerEmail.value) f.customerEmail.value = c.Email || '';
    const b = $('#con-cust-sug'); if (b) b.innerHTML = '';
    readConForm();
  },
  'sales-today': async () => {
    const day = new Date().toISOString().slice(0, 10);
    S.ui.salesQ = ''; S.ui.salesFrom = day;
    const key = 'sales|' + day + '|' + store().StoreID;
    if (!S.vc) await vcLoad();
    const saved = vcGet(key); if (saved) { S.ui.salesFound = saved.data; S.ui.salesAt = saved.at; }
    if (!navigator.onLine) { render(); toast('Offline — showing the last saved list', 'bad'); return; }
    S.ui.salesLoading = !saved; render();
    try {
      const r = await adminCall('salesList', { from: new Date(new Date().toDateString()).toISOString(), storeId: store().StoreID === 'HQ' ? undefined : store().StoreID });
      S.ui.salesFound = r.sales; S.ui.salesAt = nowISO(); vcPut(key, r.sales);
    } catch (e) { toast(e.message, 'bad'); }
    S.ui.salesLoading = false; render();
  }
});
ACT['crm-do'] = async (el) => {
  const f = $('#crm-form');
  try {
    const r = await adminCall('customerRemove', { customerId: S.ui.crmId, reason: f.why.value, mode: el.dataset.m });
    closeModal(); toast(r.result === 'deleted' ? 'Deleted' : 'Hidden — history kept. Bring it back from “Hidden”.', 'ok');
    await sync(false); render();
  } catch (e) { toast(e.message, 'bad'); }
};
Object.assign(FORMS, {
  supplier: async (f) => {
    const body = { name: f.name.value.trim(), contactPerson: f.contactPerson.value.trim(), phone: normPhone(f.phone.value), address: f.address.value.trim(), notes: f.notes.value.trim() };
    if (f.dataset.id) body.supplierId = f.dataset.id;
    try { await adminCall('upsertSupplier', body); closeModal(); toast('Supplier saved', 'ok'); await sync(false); await loadSuppliers(true); }
    catch (e) { toast(e.message, 'bad'); }
  },
  'sup-pay': (f) => {
    const amt = num(f.amount.value); if (!(amt > 0)) { toast('Enter an amount', 'bad'); return; }
    const pot = f.querySelector('input[name=pot]:checked');
    enqueue('supplierPayment', { supplierId: S.ui.supPay, currency: f.currency.value, amount: amt, note: f.note.value.trim(), pot: pot ? pot.value : 'cash' });
    const s = S.sup && S.sup.suppliers.find((x) => x.SupplierID === S.ui.supPay); if (s) s.balanceUSD = r2(s.balanceUSD - toUSD(amt, f.currency.value));
    closeModal(); toast('Payment saved', 'ok'); render();
  },
  intake: (f) => {
    const it = S.ui.intake || { extras: [] };
    const cur = f.currency.value;
    const ls = lines.filter((l) => l.productId && num(l.qty) > 0);
    if (!ls.length) { toast('Add at least one item with a quantity', 'bad'); return; }
    const extras = (it.extras || []).filter((x) => num(x.amount) > 0);
    if (extras.some((x) => x.split === 'weight') && ls.some((l) => !(num(l.weight !== undefined ? l.weight : (productById(l.productId) || {}).WeightKg) > 0)) &&
      !confirm('Some items have no weight. Their share of the weight-based costs will be worked out by value instead. Continue?')) return;
    ls.forEach((l) => { if (l.weight === undefined) l.weight = num((productById(l.productId) || {}).WeightKg); });
    const shares = landedShares(ls, extras, cur);
    const items = ls.map((l, i) => ({ productId: l.productId, qty: num(l.qty), unitCost: num(l.unitCost), extra: r2(shares[i] * 10000) / 10000 || undefined }));
    enqueue('stockIntake', { supplierId: f.supplierId.value || undefined, invoiceNo: f.invoiceNo.value.trim(), currency: cur, items, paidAmount: num(f.paid.value),
      note: f.note ? f.note.value.trim() : '', extras: extras.map((x) => ({ name: x.name || 'Extra cost', amount: num(x.amount), currency: x.currency, split: x.split, pot: x.pot === 'unpaid' ? 'cash' : x.pot, paid: x.pot !== 'unpaid' })) });
    S.ui.intake = null; S.sup = null; S.ui.supTried = false;
    closeModal(); toast('Delivery saved' + (extras.length ? ' with landed costs' : ''), 'ok'); render();
  },
  'cur-save': async (f) => {
    const mode = f.querySelector('input[name=mode]:checked').value;
    if (mode === 'ONE' && curTwo() && !confirm('Use one currency only? Amounts in ' + curName('LRD') + ' and the exchange rate will be hidden. Your records stay as they are.')) return;
    if (f.mc.value.trim().toUpperCase() !== curName('USD') && !confirm('Change the main currency to ' + f.mc.value.trim().toUpperCase() + '? Old amounts keep their numbers but will show with the new name.')) return;
    try {
      await adminCall('updateSettings', { settings: { CurrencyMode: mode, MainCurrency: f.mc.value, MainSymbol: f.ms.value, SecondCurrency: f.sc.value, SecondSymbol: f.ss.value, HomeCountryCode: f.hc.value } });
      toast('Currencies saved — other phones get them at their next sync', 'ok'); await sync(false); S.admin = null; await loadAdmin();
    } catch (e) { toast(e.message, 'bad'); }
  },
  'tax-save': async (f) => {
    try {
      await adminCall('updateSettings', { settings: { TaxOn: f.on.checked, TaxName: f.name.value, TaxRate: num(f.rate.value), TaxInclusive: f.querySelector('input[name=incl]:checked').value === '1', TaxTIN: f.tin.value } });
      toast('Tax saved', 'ok'); await sync(false); S.admin = null; await loadAdmin();
    } catch (e) { toast(e.message, 'bad'); }
  }
});
const _custForm0 = FORMS.customer;
FORMS.customer = (f) => { if (f.phone) f.phone.value = normPhone(f.phone.value); return _custForm0(f); };

document.addEventListener('change', (e) => {
  const el = e.target; const k = el.dataset && el.dataset.input;
  if (!k) return;
  if (k === 'home-store') { S.ui.homeStore = el.value; render(); loadHome(); }
  if (k === 'home-day') { S.ui.homeDay = el.value; S.ui.homeP = el.value ? 'day' : 'today'; if (S.view !== 'home') S.view = 'home'; render(); loadHome(); }
  if (k === 'pv-cat') { S.ui.pvCat = el.value; render(); }
  if (k === 'in-cur') { S.ui.intake.currency = el.value; refreshModal(); }
  if (k === 'ex') { const x = S.ui.intake.extras[+el.dataset.k]; if (x) { x[el.dataset.f] = el.value; if (el.dataset.f !== 'name') refreshModal(); } }
  if (k === 'line' && modalFn === intakeModal) refreshModal();
  if (k === 'con-unit') {
    const i = +el.dataset.i;
    if (el.value === '__other') { const v = prompt('Unit (what you count in), e.g. cartons'); readConForm(); S.ui.conEdit.items[i].unit = v ? v.trim().slice(0, 20) : ''; render(); }
  }
  if (k === 'm-catpick') { const w = $('#ci-warn'); if (w) w.hidden = !CONTRACT_INCOME.test(el.value); }
  if (k === 'vcf' && el.files && el.files[0]) {
    const sel = el.dataset.f; const fr = new FileReader();
    fr.onload = () => { const got = parseVcf(fr.result); if (got.length) fillContact(sel, got[0]); else toast('No contact found in that file', 'bad'); };
    fr.readAsText(el.files[0]);
  }
});
document.addEventListener('input', (e) => {
  const el = e.target; const k = el.dataset && el.dataset.input;
  if (!k) return;
  if (k === 'in-f') { S.ui.intake[el.dataset.k] = el.value; }
  if (k === 'ml') { const l = mLines()[+el.dataset.i]; if (l) { l[el.dataset.f] = el.value; const tb = $('#ml-tot'); if (tb) { const tot = mLinesTotal(mLines()); tb.innerHTML = mLines().length > 1 && tot ? 'Total: <b>' + tot + '</b>' : ''; } } }
  if (k === 'ex' && el.dataset.f === 'amount') { const x = S.ui.intake.extras[+el.dataset.k]; if (x) x.amount = el.value; }
  if (k === 'ex-man') { const l = lines[+el.dataset.i]; if (l) { l.manual = l.manual || {}; l.manual[el.dataset.k] = el.value; } }
  if (k === 'sup-q') { S.ui.supQ = el.value; render(); }
  if (k === 'pv-q') { S.ui.pvQ = el.value; render(); }
  if (k === 'help-q') { S.ui.helpQ = el.value; render(); }
  if (k === 'phone-check') { const h = el.parentNode.querySelector('.ph-hint'); if (h) h.textContent = phoneHint(el.value); }
  if (k === 'con-cust') { const b = $('#con-cust-sug'); if (b) b.innerHTML = conCustSuggest(el.value); }
});
document.addEventListener('focusin', (e) => {
  const el = e.target;
  if (el && el.dataset && el.dataset.input === 'con-cust') { const b = $('#con-cust-sug'); if (b) b.innerHTML = conCustSuggest(el.value); }
});

/** New records reached the server: screens built from server figures load again (the saved copy stays on screen meanwhile). */
function afterPush() {
  S.ui.supTried = false;
  if (S.view === 'suppliers') loadSuppliers(); else S.sup = null;
  if (S.view === 'home') loadHome(); else if (S.home) S.home = Object.assign({}, S.home, { key: '' });
  S.pv = null; S.jobs = null;
}

/* prefetch: after the first sync of a session, load Home, today's report and the invoice list in the background */
let prefetched = '';
function prefetch() {
  if (!S.session || !S.session.token || !navigator.onLine || prefetched === S.session.token) return;
  prefetched = S.session.token;
  const jobs = [];
  if (canAny('REPORTS_STORE', 'REPORTS_ALL') && S.view !== 'home') jobs.push(() => loadHomeQuiet());
  if (feature('Contracts') && can('CONTRACT_MANAGE') && !S.contracts) jobs.push(() => loadContractsQuiet());
  let i = 0;
  const next = () => { if (i < jobs.length) Promise.resolve(jobs[i++]()).catch(() => {}).then(() => setTimeout(next, 800)); };
  setTimeout(next, 1500);
}
async function loadHomeQuiet() {
  const key = homeKey();
  const [from, to, pf, pt] = homeRange(S.ui.homeP || 'today', S.ui.homeDay);
  const d = await adminCall('dashboard', { from: from.toISOString(), to: to.toISOString(), prevFrom: pf.toISOString(), prevTo: pt.toISOString(), storeIds: homeStoreIds() });
  S.home = { key, data: d, at: nowISO() }; vcPut(key, d);
  if (S.view === 'home') render();
}
async function loadContractsQuiet() {
  const r = await adminCall('contractList', {});
  S.contracts = r.contracts; S.ui.conAt = nowISO(); vcPut('contracts', r.contracts);
  if (S.view === 'contracts') render();
}


/* =====================================================================
 * Till: tax and payment fees
 * ===================================================================== */
function cartTotals() {
  const sub = S.cart.lines.reduce((t, l) => t + lineUSD(l), 0);
  const disc = Math.min(num(S.cart.discountUSD), sub);
  const total = Math.max(0, sub - disc);
  const tx = taxOf(total);
  const due = total + (tx.mode === 'EXCL' ? tx.usd : 0);
  return { sub, disc, total, totalLRD: total * rate(), tax: tx.usd, taxMode: tx.mode, due, dueLRD: due * rate() };
}
/** Paid so far: a payment with a fee (e.g. MoMo 2%) covers amount ÷ 1.02 of the sale; the rest is the fee. */
function coPaid() {
  const t = cartTotals();
  let paidUSD = 0, feeUSD = 0;
  (co ? co.tenders : []).forEach((x) => { const usd = toUSD(x.amount, x.currency); const cover = usd / feeMul(x.method); paidUSD += cover; feeUSD += usd - cover; });
  return { t, paidUSD, feeUSD, remainUSD: t.due - paidUSD };
}
function dueBlock(t) {
  const tc = taxCfg();
  return `<div class="due"><div class="usd">${fmtUSD(t.due)}</div>${curTwo() ? `<div class="lrd">${fmtLRD(t.dueLRD)} · rate ${rate()}</div>` : ''}
    ${t.tax ? `<div class="muted small">${t.taxMode === 'EXCL' ? esc(tc.name || 'Tax') + ' ' + num(tc.rate) + '% added: ' + fmtUSD(t.tax) + ' (goods ' + fmtUSD(t.total) + ')' : 'includes ' + esc(tc.name || 'tax') + ' ' + num(tc.rate) + '%: ' + fmtUSD(t.tax)}</div>` : ''}</div>`;
}
function feeNote(m, remainUSD) {
  const p = feePct(m[0]);
  if (!p || !(remainUSD > 0)) return '';
  const feeU = remainUSD * p / 100;
  return `<div class="fee-note">${icon('alert', 'sm')} ${esc(m[1])} fee ${p}% paid by the customer: <b>${m[2] === 'LRD' ? fmtLRD(feeU * rate()) : fmtUSD(feeU)}</b> — already in the amount above.</div>`;
}
/** Tax / fee lines for receipts. total = goods after discount (USD). */
function taxFeeLines(r, total) {
  const out = [];
  const tc = taxCfg();
  if (r.taxMode === 'EXCL' && num(r.taxUSD)) out.push([(tc.name || 'Tax') + ' ' + (num(tc.rate) || '') + '%', fmtUSD(r.taxUSD)]);
  if (r.taxMode === 'INCL' && num(r.taxUSD)) out.push(['Includes ' + (tc.name || 'tax'), fmtUSD(r.taxUSD)]);
  if (num(r.feeUSD)) out.push(['Payment fee', fmtUSD(r.feeUSD)]);
  return out;
}
function grandOf(r, total) { return total + (r.taxMode === 'EXCL' ? num(r.taxUSD) : 0) + num(r.feeUSD); }
function taxTin() { const tc = taxCfg(); return tc.on && tc.tin ? `<div class="l small"><span>TIN</span><span>${esc(tc.tin)}</span></div>` : ''; }

/* =====================================================================
 * Reports screen (Overview + Products, Categories, Stock value, Jobs)
 * ===================================================================== */
function viewReports() {
  const periods = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'Last 7 days'], ['month', 'This month'], ['all', 'All time']];
  const stores = (S.snap.stores || []).filter((s) => s.Status === 'ACTIVE');
  const myStores = S.session.user.StoreIDs === 'ALL' || (S.session.role && S.session.role.Scope === 'ALL_STORES') ? stores.map((s) => s.StoreID) : String(S.session.user.StoreIDs || '').split(',');
  const opts = [];
  if (can('REPORTS_ALL')) opts.push(['all', 'All stores']);
  stores.filter((s) => myStores.indexOf(s.StoreID) >= 0).forEach((s) => opts.push([s.StoreID, s.Code + ' ' + s.Name]));
  if (S.ui.reportStore === 'mine') S.ui.reportStore = can('REPORTS_ALL') && store().StoreID === 'HQ' ? 'all' : (myStores.indexOf(store().StoreID) >= 0 ? store().StoreID : (opts[0] || [''])[0]);
  const v = S.ui.repView || 'overview';
  const r = reportCache && reportCache.key === S.ui.reportPeriod + '|' + S.ui.reportStore ? reportCache.report : null;
  if (v === 'overview' && !r && !S.ui.repLoading && !S.ui.repError && S.session.token && navigator.onLine) setTimeout(() => loadReport(), 0);
  const views = REP_VIEWS.filter((x) => x[0] === 'overview' || (x[0] === 'jobs' ? feature('Contracts') && can('CONTRACT_MANAGE') : can('VIEW_COST_PROFIT')));
  return `<div class="page-head"><div><h2>Reports ${helpBtn('reports')}</h2><div class="sub">${curTwo() ? 'Amounts in ' + esc(curName('USD')) + ', with ' + esc(curName('LRD')) + ' underneath' : 'Amounts in ' + esc(curName('USD'))}</div></div>
      <select id="rep-store" data-input="rep-store" style="max-width:280px">${opts.map((o) => `<option value="${esc(o[0])}" ${S.ui.reportStore === o[0] ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select></div>
    ${views.length > 1 ? `<div class="seg rep-views">${views.map((x) => `<button class="${v === x[0] ? 'on' : ''}" data-act="rep-view" data-v="${x[0]}">${x[1]}</button>`).join('')}</div>` : ''}
    ${v === 'overview' ? `<div class="tabs">${periods.map((p) => `<button class="tab ${S.ui.reportPeriod === p[0] ? 'on' : ''}" data-act="rep-period" data-p="${p[0]}">${p[1]}</button>`).join('')}
      <button class="tab" data-act="rep-load">${icon('sync', 'sm')} Refresh</button></div>
    <div style="margin:-.3rem 0 .6rem">${r ? freshLine(reportCache.at, S.ui.repLoading) + (reportCache.offline ? ' <span class="badge warn">offline copy — not live figures</span>' : '') : ''}</div>
    <div id="report-body">${r ? reportBody(r) + taxFeeCard(r) + discountsCard(r) : `<div class="card empty">${S.ui.repLoading ? '<span class="spin"></span> Loading report…' : (S.ui.repError ? esc(S.ui.repError) : 'Tap Refresh to load the report (needs internet).')}</div>`}</div>`
    : v === 'jobs' ? jobsBody() : pvBody(v === 'stockv' ? 'stock' : v)}`;
}
function taxFeeCard(r) {
  const t = r.totals || {};
  if (!num(t.taxUSD) && !num(t.feesUSD)) return '';
  const tc = taxCfg();
  return `<div class="card" style="margin-top:1rem"><h3>Tax and payment fees</h3><div class="ministats">
    ${num(t.taxUSD) ? `<div><div class="k">${esc(tc.name || 'Tax')} collected</div><div class="v">${fmtUSD(t.taxUSD)}</div><div class="s">${num(t.taxInclUSD) ? 'inside prices: ' + fmtUSD(t.taxInclUSD) + ' (taken out of profit)' : 'added on top of prices'}</div></div>` : ''}
    ${num(t.feesUSD) ? `<div><div class="k">Payment fees paid by customers</div><div class="v">${fmtUSD(t.feesUSD)}</div><div class="s">not part of sales — covers mobile-money charges</div></div>` : ''}</div></div>`;
}

ICONS.wa = '<path d="M20.5 11.6a8.5 8.5 0 0 1-12.6 7.5L3 20.5l1.4-4.8A8.5 8.5 0 1 1 20.5 11.6z"/><path d="M9 8.5c0 3.6 2.9 6.5 6.5 6.5l1-1.6-2-1-1 .8a4.5 4.5 0 0 1-2.2-2.2l.8-1-1-2z"/>';
ICONS.home = '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v10h13V10"/><path d="M10 20v-5.5h4V20"/>';

/* =====================================================================
 * v2.2.1: Money list — an entry with several lines shows as one row; where the money went; invoice payments link to the invoice
 * ===================================================================== */
const _ma0 = ACT['money-new'];
ACT['money-new'] = (el) => { S.ui.mLines = null; return _ma0(el); };
const _lme0 = localMoneyEntry;
localMoneyEntry = function (r) { return Object.assign(_lme0(r), { groupId: r.groupId || '', pot: r.pot || '', jobId: r.jobId || '' }); };
function invoiceOfEntry(e) {
  if (!CONTRACT_INCOME.test(e.category || '')) return null;
  const no = String(e.description || '').split(' — ')[0].trim();
  if (!no) return null;
  const c = (S.contracts || []).find((x) => x.InvoiceNo === no || x.QuoteNo === no);
  return { no, id: c ? c.ContractID : '' };
}
function moneyPartLine(e, many) {
  return `<div class="ml-part ${e.status === 'DELETED' ? 'del' : ''}"><span class="num"><b class="${e.type === 'expense' ? 'neg' : 'pos'}">${e.type === 'expense' ? '−' : '+'}${fmtCur(e.amount, e.currency)}</b></span>
    <span class="badge">${e.type === 'expense' ? 'from' : 'into'} ${esc(potLabel(e.pot).toLowerCase())}</span>
    ${curTwo() ? `<span class="muted small conv">${e.currency === 'USD' ? fmtLRD(e.amountLRD) : fmtUSD(e.amountUSD)}</span>` : ''}
    ${e.status === 'DELETED' ? '<span class="badge bad">deleted</span>' : ''}${e.unsynced ? ' <span class="badge warn">not synced</span>' : ''}
    ${many && e.canEdit && e.status !== 'DELETED' ? `<span class="m-acts"><button class="btn sm ghost" data-act="money-edit" data-id="${esc(e.id)}" title="Change this line" aria-label="Change this line">${icon('edit', 'sm')}</button><button class="btn sm ghost danger" data-act="money-del" data-id="${esc(e.id)}" title="Delete this part">${icon('trash', 'sm')}</button></span>` : ''}</div>`;
}
function moneyListHtml(list) {
  const groups = []; const seen = {};
  list.forEach((e) => {
    if (e.groupId) { if (seen[e.groupId]) { seen[e.groupId].push(e); return; } seen[e.groupId] = [e]; groups.push(seen[e.groupId]); } else groups.push([e]);
  });
  return groups.map((g) => {
    const e = g[0]; const many = g.length > 1;
    const allDel = g.every((x) => x.status === 'DELETED');
    const inv = invoiceOfEntry(e);
    const live = g.filter((x) => x.status !== 'DELETED');
    const tot = mLinesTotal(live.map((x) => ({ amount: x.amount, cur: x.currency })));
    return `<div class="m-row ${allDel ? 'del' : ''} ${many ? 'm-group' : ''}">
      <span class="m-ic ${e.type}">${icon(e.type === 'expense' ? 'cash' : 'wallet', 'sm')}</span>
      <span class="grow"><b>${esc(e.category)}</b>${e.notInProfit ? ' <span class="badge">not in profit</span>' : ''}${g.some((x) => x.status === 'EDITED') ? ' <span class="badge brand">edited</span>' : ''}${!many && e.unsynced ? ' <span class="badge warn">not synced</span>' : ''}${allDel ? ` <span class="badge bad">deleted</span>` : ''}
        ${inv ? ` <button class="badge brand linkish" ${inv.id ? `data-act="job-open" data-id="${esc(inv.id)}"` : 'data-act="go" data-view="contracts"'}>from invoice ${esc(inv.no)}</button>` : ''}
        <div class="muted small">${fmtDate(e.timestamp)}${e.description ? ' · ' + esc(e.description) : ''}${e.party ? ' · ' + (e.type === 'expense' ? 'to ' : 'from ') + esc(e.party) : ''} · ${esc(userName(e.userId))}${allDel && e.deleteReason ? ' · reason: ' + esc(e.deleteReason) : ''}</div>
        ${many ? `<div class="ml-parts">${g.map((x) => moneyPartLine(x, true)).join('')}</div>` : ''}</span>
      <span class="right num">${many ? `<b class="${e.type === 'expense' ? 'neg' : 'pos'}">${e.type === 'expense' ? '−' : '+'}${tot || fmtCur(0, 'USD')}</b><div class="muted small">${g.length} lines</div>`
        : `<b class="${e.type === 'expense' ? 'neg' : 'pos'}">${e.type === 'expense' ? '−' : '+'}${fmtCur(e.amount, e.currency)}</b>
        <div class="muted small">${e.type === 'expense' ? 'from' : 'into'} ${esc(potLabel(e.pot).toLowerCase())}${curTwo() ? ' · ' + (e.currency === 'USD' ? fmtLRD(e.amountLRD) : fmtUSD(e.amountUSD)) : ''}</div>`}</span>
      ${!many && e.canEdit && e.status !== 'DELETED' ? `<span class="m-acts"><button class="btn sm ghost" data-act="money-edit" data-id="${esc(e.id)}">Edit</button><button class="btn sm ghost danger" data-act="money-del" data-id="${esc(e.id)}" title="Delete">${icon('trash', 'sm')}</button></span>` : '<span class="m-acts"></span>'}
    </div>`;
  }).join('');
}

/* v2.2.1: first-run shop setup also asks one or two currencies */
function firstRunCurrency() {
  if (!S.snap.v22) return '';
  const two = curTwo();
  return `<div class="field"><label>Money you take</label><div class="seg"><label><input type="radio" name="fr_mode" value="TWO" ${two ? 'checked' : ''}> Two currencies</label><label><input type="radio" name="fr_mode" value="ONE" ${two ? '' : 'checked'}> One currency</label></div></div>
    <div class="grid2"><div class="field"><label>Main currency (code · symbol)</label><div class="row" style="gap:.3rem"><input name="fr_mc" list="cur-codes" value="${esc(curName('USD'))}" maxlength="4" style="width:90px"><input name="fr_ms" value="${esc(curSym('USD'))}" maxlength="4" style="width:80px"></div></div>
      <div class="field"><label>Second currency <span class="muted small">(two only)</span></label><div class="row" style="gap:.3rem"><input name="fr_sc" list="cur-codes" value="${esc(curName('LRD'))}" maxlength="4" style="width:90px"><input name="fr_ss" value="${esc(curSym('LRD'))}" maxlength="4" style="width:80px"></div></div></div>
    <datalist id="cur-codes">${CUR_PRESETS.map((c) => `<option value="${c[0]}">${c[1]}</option>`).join('')}</datalist>`;
}
async function firstRunSaveCurrency(f) {
  const mode = f.querySelector('input[name=fr_mode]:checked'); if (!mode) return;
  const ch = { CurrencyMode: mode.value, MainCurrency: f.fr_mc.value, MainSymbol: f.fr_ms.value, SecondCurrency: f.fr_sc.value, SecondSymbol: f.fr_ss.value };
  const same = ch.CurrencyMode === (curTwo() ? 'TWO' : 'ONE') && ch.MainCurrency.trim().toUpperCase() === curName('USD') && ch.MainSymbol.trim() === curSym('USD') &&
    ch.SecondCurrency.trim().toUpperCase() === curName('LRD') && ch.SecondSymbol.trim() === curSym('LRD');
  if (!same) await adminCall('updateSettings', { settings: ch });
}

boot();
