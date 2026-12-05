'use strict';
/* SalonDesk front-end — vanilla JS, hash routing, Thai UI. */

const $app = document.getElementById('app');
const $tabbar = document.getElementById('tabbar');
const $sheet = document.getElementById('sheet');
const $toast = document.getElementById('toast');

const pathMatch = location.pathname.match(/^\/t\/([a-z0-9-]+)\/?$/);
const MODE = pathMatch ? 'shop' : location.pathname.startsWith('/admin') ? 'admin' : location.pathname.startsWith('/signup') ? 'signup' : 'landing';
const SLUG = pathMatch ? pathMatch[1] : null;

const S = { me: null, shop: null, services: null, staff: null };

// ------------------------------------------------------------------ helpers
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => Number(n || 0).toLocaleString('th-TH');
const thMonths = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const thMonthsLong = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
function thDate(iso, long = false) {
  if (!iso) return '-';
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${d} ${(long ? thMonthsLong : thMonths)[m - 1]} ${y + 543}`;
}
// DB timestamps are UTC "YYYY-MM-DD HH:MM:SS" → show Bangkok time
function thDateTime(utc) {
  if (!utc) return '-';
  const d = new Date(utc.replace(' ', 'T') + 'Z');
  const b = new Date(d.getTime() + 7 * 3600e3).toISOString();
  return `${thDate(b.slice(0, 10))} ${b.slice(11, 16)} น.`;
}
const todayISO = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const qs = () => Object.fromEntries(new URLSearchParams((location.hash.split('?')[1]) || ''));
const isOwner = () => S.me?.role === 'owner';

const STATUS = {
  confirmed: ['ยืนยันแล้ว', ''],
  arrived: ['มาถึงแล้ว', 'warn'],
  completed: ['ชำระแล้ว', 'ok'],
  cancelled: ['ยกเลิก', 'muted'],
  no_show: ['ไม่มา', 'bad'],
};
const chip = (s) => `<span class="chip ${STATUS[s]?.[1] ?? ''}">${STATUS[s]?.[0] ?? esc(s)}</span>`;
const PAY = { cash: 'เงินสด', transfer: 'โอน', card: 'บัตร' };

function toast(msg, bad = false) {
  $toast.textContent = msg;
  $toast.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => ($toast.className = ''), 2600);
}

function openSheet(html, onMount) {
  $sheet.innerHTML = `<div class="panel">${html}</div>`;
  $sheet.hidden = false;
  $sheet.onclick = (e) => { if (e.target === $sheet) closeSheet(); };
  onMount?.($sheet.querySelector('.panel'));
}
function closeSheet() { $sheet.hidden = true; $sheet.innerHTML = ''; }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$sheet.hidden) closeSheet(); });

class ApiError extends Error { constructor(msg, status, data) { super(msg); this.status = status; this.data = data; } }
async function api(method, path, body, base) {
  const url = (base ?? `/api/t/${SLUG}`) + path;
  const opt = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body); }
  if (MODE === 'admin') opt.headers['x-admin-key'] = sessionStorage.getItem('sd_admin_key') || '';
  let res;
  try { res = await fetch(url, opt); } catch { throw new ApiError('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กรุณาตรวจสอบอินเทอร์เน็ต', 0); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && MODE === 'shop' && !path.endsWith('/login')) { S.me = null; renderLogin(); throw new ApiError(data.error || 'กรุณาเข้าสู่ระบบ', 401); }
  if (res.status === 402 && data.code === 'subscription_expired' && MODE === 'shop') {
    if (S.sub) S.sub.state = 'expired';
    if (!location.hash.startsWith('#billing')) location.hash = '#billing';
    throw new ApiError(data.error, 401); // 401 = "already handled" for page renderers
  }
  if (!res.ok || data.ok === false) throw new ApiError(data.error || `เกิดข้อผิดพลาด (${res.status})`, res.status, data);
  return data;
}

function formData(form) {
  const o = {};
  for (const [k, v] of new FormData(form)) o[k] = v;
  return o;
}
function bindSubmit(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('[type=submit]');
    const err = form.querySelector('.error');
    if (err) err.remove();
    btn && (btn.disabled = true);
    try { await fn(formData(form)); }
    catch (ex) {
      if (ex.status !== 401) form.insertAdjacentHTML('afterbegin', `<div class="error">${esc(ex.message)}</div>`);
    } finally { btn && (btn.disabled = false); }
  });
}

const head = (title, sub = '', back = '', logo = '') =>
  `<div class="head">${logo}${back ? `<button class="back" onclick="${back === 'history' ? 'history.back()' : `location.hash='${back}'`}" aria-label="กลับ">‹</button>` : ''}
   <div style="flex:1"><h1>${esc(title)}</h1>${sub ? `<p class="sub">${esc(sub)}</p>` : ''}</div></div>`;

async function loadServices(force) { if (!S.services || force) S.services = (await api('GET', '/services')).services; return S.services; }
async function loadStaff(force) { if (!S.staff || force) S.staff = (await api('GET', '/staff')).staff; return S.staff; }
const logoUrl = (shop = S.shop, slug = SLUG) => (shop?.logo_version ? `/api/t/${slug}/logo?v=${shop.logo_version}` : '');
const logoImg = (size = 44, shop = S.shop) => (logoUrl(shop) ? `<img src="${logoUrl(shop)}" alt="" class="logo" style="width:${size}px;height:${size}px">` : '');
// ------------------------------------------------------------------ themes
const THEMES = {
  rose:     { name: 'โรสไวน์', desc: 'อบอุ่น หรูหรา', bg: '#f7f3f1', card: '#ffffff', ink: '#2b2226', muted: '#7d7177', line: '#ebe3e0', brand: '#7a3e48' },
  minimal:  { name: 'มินิมอล', desc: 'ขาวดำ เรียบ', bg: '#f5f5f4', card: '#ffffff', ink: '#141414', muted: '#6b6b6b', line: '#e5e5e5', brand: '#141414' },
  ocean:    { name: 'โอเชียน', desc: 'สดใส สะอาด', bg: '#f2f6f9', card: '#ffffff', ink: '#142433', muted: '#5f7285', line: '#dfe8ef', brand: '#1f6fa8' },
  sage:     { name: 'เซจ', desc: 'ธรรมชาติ ออร์แกนิก', bg: '#f3f5f0', card: '#ffffff', ink: '#1f2a1e', muted: '#667063', line: '#e1e7dc', brand: '#4f7a4a' },
  gold:     { name: 'โกลด์', desc: 'ลักชัวรี่', bg: '#f8f5ef', card: '#ffffff', ink: '#2a2418', muted: '#7c715d', line: '#ece4d4', brand: '#9a7428' },
  blush:    { name: 'บลัช', desc: 'หวาน น่ารัก', bg: '#fdf4f6', card: '#ffffff', ink: '#3a2430', muted: '#8b6f7c', line: '#f3dfe6', brand: '#c94a73' },
  lavender: { name: 'ลาเวนเดอร์', desc: 'นุ่มนวล', bg: '#f6f4fb', card: '#ffffff', ink: '#26203a', muted: '#716a87', line: '#e6e1f2', brand: '#6a4fb3' },
  midnight: { name: 'มิดไนท์', desc: 'โหมดมืด ทอง', dark: true, bg: '#14141a', card: '#1e1e26', ink: '#f1eef2', muted: '#a19dab', line: '#30303c', brand: '#c9a14a' },
  noir:     { name: 'นัวร์โรส', desc: 'โหมดมืด ชมพู', dark: true, bg: '#161214', card: '#211a1d', ink: '#f4ecee', muted: '#ab9aa0', line: '#382b30', brand: '#e07a91' },
};
const FONTS = ['IBM Plex Sans Thai', 'Prompt', 'Kanit', 'Sarabun', 'Noto Sans Thai', 'Mitr', 'Chakra Petch', 'Noto Serif Thai'];
const CORNERS = { sharp: ['เหลี่ยม', 6], round: ['มน', 14], soft: ['โค้งมาก', 22] };
const ACCENTS = ['#7a3e48', '#c94a73', '#e0684b', '#d4932b', '#9a7428', '#4f7a4a', '#1a8a7a', '#1f6fa8', '#3b4fc4', '#6a4fb3', '#141414'];

const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const rgb2hex = (r) => '#' + r.map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, '0')).join('');
const mix = (a, b, t) => rgb2hex(hex2rgb(a).map((v, i) => v + (hex2rgb(b)[i] - v) * t));
const lum = (h) => { const [r, g, b] = hex2rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const loadedFonts = new Set(['IBM Plex Sans Thai']);
function loadFont(f) {
  if (loadedFonts.has(f)) return; loadedFonts.add(f);
  const l = document.createElement('link'); l.rel = 'stylesheet';
  l.href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(f).replace(/%20/g, '+')}:wght@400;500;600;700&display=swap`;
  document.head.appendChild(l);
}
function themeVars(theme = {}) {
  const p = THEMES[theme.preset] || THEMES.rose;
  const brand = /^#[0-9a-f]{6}$/i.test(theme.brand || '') ? theme.brand : p.brand;
  const onBrand = lum(brand) > 0.45 ? '#141414' : '#ffffff';
  return {
    '--bg': p.bg, '--card': p.card, '--ink': p.ink, '--muted': p.muted, '--line': p.line,
    '--brand': brand,
    '--brand-2': mix(brand, p.dark ? '#000000' : '#ffffff', p.dark ? 0.25 : 0.22),
    '--brand-soft': mix(brand, p.card, p.dark ? 0.82 : 0.88),
    '--on-brand': onBrand,
    '--input-bg': p.dark ? mix(p.card, '#000000', 0.2) : '#ffffff',
    '--seg-bg': p.dark ? mix(p.card, '#ffffff', 0.06) : mix(p.bg, p.ink, 0.06),
    '--tabbar-bg': p.dark ? p.card + 'f2' : 'rgba(255,255,255,.96)',
    '--ok-soft': p.dark ? '#1d3a2b' : '#e3f3ea', '--warn-soft': p.dark ? '#3d2f17' : '#fdf0dc', '--bad-soft': p.dark ? '#43201f' : '#fbe5e6',
    '--radius': (CORNERS[theme.corners] || CORNERS.round)[1] + 'px',
    '--font': `'${FONTS.includes(theme.font) ? theme.font : FONTS[0]}'`,
    _dark: !!p.dark, _font: FONTS.includes(theme.font) ? theme.font : FONTS[0],
  };
}
function applyTheme(theme) {
  const v = themeVars(theme);
  const root = document.documentElement;
  for (const [k, val] of Object.entries(v)) if (k.startsWith('--')) root.style.setProperty(k, val);
  root.style.colorScheme = v._dark ? 'dark' : 'light';
  loadFont(v._font);
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', v['--brand']);
}

// Home-screen icon: the owner's browser draws the shop's icon (brand colour + logo) and uploads it
// whenever the colour or logo changes; staff and customers just get the stored PNG.
let iconBusy = false;
async function ensureShopIcon() {
  if (MODE !== 'shop' || !S.shop || S.me?.role !== 'owner' || iconBusy || !window.salonIconSvg) return;
  const brand = themeVars(S.shop.theme)['--brand'];
  const sig = `v1|${brand}|${S.shop.logo_version || 0}`;
  if (S.shop.icon_sig === sig) return;
  iconBusy = true;
  try {
    let logo = '';
    if (S.shop.logo_version) {
      const b = await (await fetch(logoUrl(), { credentials: 'same-origin' })).blob();
      logo = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(b); });
    }
    const svg = salonIconSvg({ brand, logo, size: 512 });
    const img = new Image();
    await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); });
    const cv = document.createElement('canvas'); cv.width = cv.height = 512;
    cv.getContext('2d').drawImage(img, 0, 0, 512, 512);
    const png = await new Promise((ok) => cv.toBlob(ok, 'image/png'));
    const res = await fetch(`/api/t/${SLUG}/icon?sig=${encodeURIComponent(sig)}`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: png, credentials: 'same-origin' });
    const d = await res.json();
    if (d.ok) { S.shop.icon_version = d.icon_version; S.shop.icon_sig = d.icon_sig; setTouchIcon(S.shop); }
  } catch (e) { console.warn('icon', e); }
  iconBusy = false;
}
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; document.querySelector('[data-install]')?.removeAttribute('hidden'); });
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone;
function installCard() {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const icon = `/api/t/${SLUG}/icon.png?v=${S.shop.icon_version || 0}`;
  return `<div id="installc" class="card"><h2>ติดตั้งแอปบนมือถือ</h2>
    <div style="display:flex;gap:14px;align-items:center">
      <img src="${icon}" alt="" data-icon style="width:72px;height:72px;border-radius:17px;box-shadow:0 4px 14px rgba(0,0,0,.18)">
      <div style="flex:1">${isStandalone() ? '<p class="hint" style="margin:0">ติดตั้งแล้ว ✓ เปิดจากไอคอนบนหน้าจอได้เลย</p>' : ios
        ? '<p class="hint" style="margin:0">เปิดหน้านี้ใน <b>Safari</b> → กดปุ่ม <b>แชร์</b> (สี่เหลี่ยมมีลูกศรขึ้น) → <b>เพิ่มไปยังหน้าจอโฮม</b></p>'
        : '<p class="hint" style="margin:0 0 8px">Chrome: กดเมนู ⋮ → <b>ติดตั้งแอป</b> หรือ <b>เพิ่มลงในหน้าจอหลัก</b></p><button class="btn primary sm" data-install hidden>ติดตั้งเลย</button>'}</div></div>
    ${isOwner() ? '<p class="hint" style="margin:10px 0 0">ไอคอนใช้สีธีมและโลโก้ร้านของคุณ เปลี่ยนโลโก้หรือสีแล้วไอคอนจะอัปเดตเอง (เครื่องที่ติดตั้งไปแล้วอาจต้องลบแล้วติดตั้งใหม่)</p>' : ''}</div>`;
}
function mountInstallCard() {
  const b = document.querySelector('[data-install]');
  if (!b) return;
  if (installEvt) b.hidden = false;
  b.onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; b.hidden = true; };
}
function setTouchIcon(shop) {
  const ic = document.querySelector('#installc [data-icon]');
  if (ic) ic.src = `/api/t/${SLUG}/icon.png?v=${shop.icon_version || 0}`;
  const at = document.querySelector('link[rel=apple-touch-icon]');
  if (at && MODE === 'shop') at.href = `/api/t/${SLUG}/icon.png?v=${shop.icon_version || 0}`;
}

function applyBranding(shop) {
  applyTheme(shop.theme);
  document.title = shop.name;
  let link = document.querySelector('link[rel=icon]');
  link.href = logoUrl(shop) || '/favicon.svg';
  link.type = logoUrl(shop) ? '' : 'image/svg+xml';
}
const priceText = (s) => (s.price_mode === 'range' ? `${money(s.price_min)}–${money(s.price_max)}` : money(s.price_min)) + ' ฿';

// ------------------------------------------------------------------ tab bar
const ICONS = {
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  appointments: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  pos: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h6"/>',
  customers: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5M16 4.5a3.5 3.5 0 0 1 0 7M18 14.8c1.8.8 3 2.6 3.5 5.2"/>',
  more: '<path d="M4 6h16M4 12h16M4 18h16"/>',
};
let bellTimer;
function renderBell() {
  let b = document.getElementById('bell');
  if (!b) {
    b = document.createElement('a'); b.id = 'bell'; b.href = '#notifications'; b.setAttribute('aria-label', 'การแจ้งเตือน');
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 16v-5a6 6 0 1 0-12 0v5l-2 2h16z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg><span data-n hidden></span>';
    document.body.appendChild(b);
  }
  b.hidden = false;
  const tick = async () => {
    if (!S.me) return;
    try { const r = await api('GET', '/notifications?limit=1'); const n = b.querySelector('[data-n]'); n.hidden = !r.unread; n.textContent = r.unread > 99 ? '99+' : r.unread; } catch {}
  };
  clearInterval(bellTimer); bellTimer = setInterval(tick, 60000); tick();
}
function renderTabbar(active) {
  const tabs = [['home', 'หน้าหลัก'], ['appointments', 'นัดหมาย'], ['pos', 'เปิดบิล'], ['customers', 'ลูกค้า'], ['more', 'เมนู']];
  $tabbar.hidden = false;
  if (!document.getElementById('bell') && MODE === 'shop') renderBell();
  $tabbar.innerHTML = `<div class="inner">${tabs.map(([k, l]) =>
    `<a href="#${k}" class="${k === active ? 'on' : ''}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[k]}</svg>${l}</a>`).join('')}</div>`;
}

// ------------------------------------------------------------------ shop: boot & login
async function bootShop() {
  try {
    const me = await api('GET', '/me');
    S.me = me.user; S.shop = me.shop; S.sub = me.subscription;
    applyBranding(me.shop);
    window.addEventListener('hashchange', route);
    route();
    setTimeout(ensureShopIcon, 1500);
  } catch (e) {
    if (e.status === 404 || e.status === 403) $app.innerHTML = `<div class="login"><div class="card"><h1>SalonDesk</h1><div class="error">${esc(e.message)}</div></div></div>`;
    else if (e.status !== 401) $app.innerHTML = `<div class="error">${esc(e.message)}</div>`;
  }
}

async function renderLogin() {
  $tabbar.hidden = true; closeSheet();
  const bell = document.getElementById('bell'); if (bell) bell.hidden = true; clearInterval(bellTimer);
  let name = 'SalonDesk', info = null;
  try { info = (await api('GET', '/info')).shop; name = info.name; applyBranding(info); } catch (e) { if (e.status === 404 || e.status === 403) { $app.innerHTML = `<div class="login"><div class="card"><h1>SalonDesk</h1><div class="error">${esc(e.message)}</div></div></div>`; return; } }
  document.title = name;
  $app.innerHTML = `<div class="login"><div class="card">
    ${info ? logoImg(72, info) : ''}<h1>${esc(name)}</h1><p class="sub" style="margin:0 0 18px">เข้าสู่ระบบจัดการร้าน</p>
    <form id="f">
      <label class="field"><span>ชื่อผู้ใช้</span><input name="username" autocomplete="username" autocapitalize="none" required></label>
      <label class="field"><span>รหัสผ่าน</span><input name="password" type="password" autocomplete="current-password" required></label>
      <button class="btn primary block" type="submit">เข้าสู่ระบบ</button>
    </form></div></div>`;
  bindSubmit(document.getElementById('f'), async (d) => {
    await api('POST', '/login', d);
    const me = await api('GET', '/me');
    S.me = me.user; S.shop = me.shop; S.sub = me.subscription;
    if (!location.hash) location.hash = '#home';
    window.removeEventListener('hashchange', route);
    window.addEventListener('hashchange', route);
    route();
    setTimeout(ensureShopIcon, 1500);
  });
}

const ROUTES = [
  [/^home$/, 'home', pageHome],
  [/^appointments$/, 'appointments', pageAppointments],
  [/^customers$/, 'customers', pageCustomers],
  [/^customer\/(\d+)$/, 'customers', pageCustomer],
  [/^pos$/, 'pos', pagePos],
  [/^sale\/(\d+)$/, 'pos', pageSale],
  [/^sales$/, 'more', pageSales],
  [/^reports$/, 'more', pageReports],
  [/^services$/, 'more', pageServices],
  [/^stock$/, 'more', pageStock],
  [/^stock-count$/, 'more', pageCounts],
  [/^stock-count\/(\d+)$/, 'more', pageCount],
  [/^stock-report$/, 'more', pageStockReport],
  [/^staff$/, 'more', pageStaff],
  [/^users$/, 'more', pageUsers],
  [/^settings$/, 'more', pageSettings],
  [/^more$/, 'more', pageMore],
  [/^billing$/, 'more', pageBilling],
  [/^notifications$/, 'home', pageNotifications],
  [/^line$/, 'more', pageLine],
];
let routeSeq = 0;
async function route() {
  if (!S.me) return renderLogin();
  if (S.sub?.state === 'expired' && !location.hash.startsWith('#billing')) { location.hash = '#billing'; return; }
  closeSheet();
  const h = (location.hash.slice(1) || 'home').split('?')[0];
  const r = ROUTES.find(([re]) => re.test(h)) || ROUTES[0];
  const seq = ++routeSeq;
  renderTabbar(r[1]);
  if (S.sub?.state === 'expired') { $tabbar.hidden = true; const bl = document.getElementById('bell'); if (bl) bl.hidden = true; }
  $app.innerHTML = '<div class="boot">กำลังโหลด…</div>';
  try {
    const html = await r[2](...(h.match(r[0]) || []).slice(1));
    if (seq !== routeSeq) return;
    if (typeof html === 'string') $app.innerHTML = html;
    window.scrollTo(0, 0);
    r[2].after?.();
  } catch (e) {
    if (e.status !== 401 && seq === routeSeq) $app.innerHTML = `${head('เกิดข้อผิดพลาด')}<div class="error">${esc(e.message)}</div>`;
  }
}
const after = (fn) => setTimeout(fn, 0);

// ------------------------------------------------------------------ home
async function pageHome() {
  const [d, me] = await Promise.all([api('GET', '/dashboard'), api('GET', '/me')]);
  S.sub = me.subscription;
  const upcoming = d.appointments;
  const onboard = isOwner() ? await onboardingCard() : '';
  return `${head(S.shop.name, `${thDate(d.today, true)} · ${S.me.display_name}`, '', logoImg(48))}
    ${subBanner()}
    ${onboard}
    <div class="stats">
      <div class="stat hero"><span>ยอดขายวันนี้</span><b>${money(d.revenue)}</b><span>${d.bills} บิล</span></div>
      <div class="stat"><span>ลูกค้าวันนี้</span><b>${d.customers_served}</b><span>${d.walkins ? `walk-in ${d.walkins}` : 'คน'}</span></div>
      <div class="stat"><span>นัดวันนี้</span><b>${upcoming.length}</b><span>รายการ</span></div>
      <div class="stat"><span>ลูกค้าทั้งหมด</span><b>${d.total_customers}</b><span>คน</span></div>
    </div>
    <div class="actions" style="margin-bottom:16px">
      <button class="btn primary" onclick="apptForm()">+ นัดหมาย</button>
      <a class="btn" href="#pos">เปิดบิล</a>
      <button class="btn" onclick="customerForm()">+ ลูกค้า</button>
    </div>
    <div class="card"><h2>คิววันนี้ <a href="#appointments" class="chip">ดูปฏิทิน ›</a></h2>
      ${upcoming.length ? `<div class="list">${upcoming.map(apptRow).join('')}</div>` : '<div class="empty">วันนี้ยังไม่มีนัดหมาย</div>'}
    </div>
    ${d.low_stock?.length ? `<div class="card"><h2>สินค้าใกล้หมด <a href="#stock?f=low" class="chip warn">${d.low_stock.length} รายการ ›</a></h2>
      <div class="list">${d.low_stock.map((p) => `<div class="row" onclick="productSheet(${p.id})"><div class="main"><div class="title">${esc(p.name)}</div>
      <div class="meta">${p.kind === 'retail' ? 'สินค้าขาย' : 'ของใช้ในร้าน'} · จุดสั่งซื้อ ${p.reorder_level} ${esc(p.unit)}</div></div><span class="chip ${p.stock ? 'warn' : 'bad'}">เหลือ ${fmtStock(p)}</span></div>`).join('')}</div></div>` : ''}`;
}

async function onboardingCard() {
  if (localStorage.getItem(`sd_onboard_done_${SLUG}`)) return '';
  const [svc, staff, prod] = await Promise.all([loadServices(), loadStaff(), api('GET', '/products')]);
  const steps = [
    [!!S.shop.logo_version, 'ใส่โลโก้ร้าน', '#settings'],
    [svc.length > 0, 'เพิ่มบริการและราคา', '#services'],
    [staff.length > 0, 'เพิ่มรายชื่อช่าง', '#staff'],
    [prod.products.length > 0, 'เพิ่มสินค้าในสต็อก', '#stock'],
  ];
  if (steps.every((x) => x[0])) { localStorage.setItem(`sd_onboard_done_${SLUG}`, '1'); return ''; }
  return `<div class="card" style="border-color:var(--brand-2)"><h2>เริ่มต้นใช้งานร้าน <span class="chip">${steps.filter((x) => x[0]).length}/${steps.length}</span></h2>
    <div class="list">${steps.map(([done, t, h]) => `<a class="row" href="${h}"><span class="chip ${done ? 'ok' : ''}">${done ? '✓' : '•'}</span><div class="main"><div class="title" style="${done ? 'text-decoration:line-through;color:var(--muted)' : ''}">${t}</div></div>›</a>`).join('')}</div></div>`;
}

function apptRow(a) {
  return `<div class="row" onclick="apptSheet(${a.id})">
    <div class="time">${esc(a.start_time)}</div>
    <div class="main"><div class="title">${esc(a.full_name)}</div>
      <div class="meta">${esc(a.services || '-')}${a.staff_name ? ' · ' + esc(a.staff_name) : ''}</div></div>
    ${chip(a.status)}</div>`;
}

// ------------------------------------------------------------------ appointments
const cal = { month: null, date: null };
async function pageAppointments() {
  const q = qs();
  cal.date = q.date || cal.date || todayISO();
  cal.month = cal.date.slice(0, 7);
  const d = await api('GET', `/appointments?date=${cal.date}&month=${cal.month}`);
  const counts = Object.fromEntries(d.day_counts.map((x) => [x.appt_date, x.total]));
  const [y, m] = cal.month.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const start = addDays(first.toISOString().slice(0, 10), -first.getUTCDay());
  const today = todayISO();
  let cells = '';
  for (let i = 0; i < 42; i++) {
    const iso = addDays(start, i);
    const cls = [iso.slice(0, 7) !== cal.month && 'out', iso === today && 'today', iso === cal.date && 'sel', counts[iso] && 'has'].filter(Boolean).join(' ');
    cells += `<button class="${cls}" onclick="location.hash='#appointments?date=${iso}'">${Number(iso.slice(8))}</button>`;
  }
  const prev = `${addDays(cal.month + '-01', -1).slice(0, 7)}-01`;
  const next = `${addDays(cal.month + '-28', 7).slice(0, 7)}-01`;
  return `${head('นัดหมาย', 'แตะวันที่เพื่อดูคิว')}
    <div class="card">
      <div class="cal-head"><button class="btn sm" onclick="location.hash='#appointments?date=${prev}'">‹</button>
        <b>${thMonthsLong[m - 1]} ${y + 543}</b>
        <div class="actions"><button class="btn sm" onclick="location.hash='#appointments?date=${today}'">วันนี้</button><button class="btn sm" onclick="location.hash='#appointments?date=${next}'">›</button></div></div>
      <div class="cal">${['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'].map((x) => `<div class="dow">${x}</div>`).join('')}${cells}</div>
    </div>
    <div class="card"><h2>คิววันที่ ${thDate(cal.date, true)} <span class="chip">${d.appointments.length} รายการ</span></h2>
      ${d.appointments.length ? `<div class="list">${d.appointments.map(apptRow).join('')}</div>` : '<div class="empty">ไม่มีนัดหมาย</div>'}
      <button class="btn primary block" style="margin-top:12px" onclick="apptForm(null,{date:'${cal.date}'})">+ เพิ่มนัดหมายวันนี้</button>
    </div>`;
}

async function apptSheet(id) {
  const { appointment: a } = await api('GET', `/appointments/${id}`);
  const open = a.status === 'confirmed' || a.status === 'arrived';
  openSheet(`<h3>${esc(a.full_name)} ${chip(a.status)}</h3>
    <dl class="kv">
      <dt>วันที่</dt><dd>${thDate(a.appt_date, true)}</dd>
      <dt>เวลา</dt><dd>${esc(a.start_time)}–${esc(a.end_time)} น.</dd>
      <dt>บริการ</dt><dd>${esc(a.services || '-')}</dd>
      <dt>ช่าง</dt><dd>${esc(a.staff_name || 'ไม่ระบุ')}</dd>
      <dt>โทร</dt><dd>${a.phone ? `<a href="tel:${esc(a.phone)}">${esc(a.phone)}</a>` : '-'}</dd>
      ${a.note ? `<dt>หมายเหตุ</dt><dd>${esc(a.note)}</dd>` : ''}
    </dl>
    <div class="actions" style="margin-top:16px">
      ${open ? `<a class="btn primary" href="#pos?appt=${a.id}">เปิดบิล / ชำระเงิน</a>` : ''}
      ${a.sale_id ? `<a class="btn primary" href="#sale/${a.sale_id}">ดูบิล</a>` : ''}
    </div>
    ${open ? `<div class="actions" style="margin-top:8px">
      ${a.status === 'confirmed' ? `<button class="btn" data-st="arrived">มาถึงแล้ว</button>` : ''}
      <button class="btn" data-edit>แก้ไข</button>
      <button class="btn" data-st="no_show">ไม่มา</button>
      <button class="btn danger" data-st="cancelled">ยกเลิกนัด</button></div>` : ''}
    <a class="btn block" style="margin-top:8px" href="#customer/${a.customer_id}">ดูข้อมูลลูกค้า</a>`,
  (p) => {
    p.querySelectorAll('[data-st]').forEach((b) => (b.onclick = async () => {
      if (b.dataset.st === 'cancelled' && !confirm('ยืนยันยกเลิกนัดหมายนี้?')) return;
      try { await api('POST', `/appointments/${id}/status`, { status: b.dataset.st }); toast('อัปเดตสถานะแล้ว'); route(); }
      catch (e) { toast(e.message, true); }
    }));
    const ed = p.querySelector('[data-edit]');
    if (ed) ed.onclick = () => apptForm(a);
  });
}

// customer picker used by appointment form and POS
function customerPicker(selected) {
  return `<div class="field"><span>ลูกค้า <b>*</b></span>
    <input type="search" data-cq placeholder="ค้นหาชื่อ / เบอร์โทร" value="${selected ? esc(selected.full_name) : ''}" autocomplete="off">
    <input type="hidden" name="customer_id" value="${selected?.id ?? ''}">
    <div class="list" data-cres style="margin-top:6px"></div>
    <div class="hint" data-cinfo>${selected ? `เลือกแล้ว: ${esc(selected.full_name)} ${esc(selected.phone || '')}` : 'พิมพ์อย่างน้อย 1 ตัวอักษร'}</div></div>`;
}
function mountCustomerPicker(root, onPick) {
  const q = root.querySelector('[data-cq]'), res = root.querySelector('[data-cres]'), hid = root.querySelector('[name=customer_id]'), info = root.querySelector('[data-cinfo]');
  let t;
  q.addEventListener('input', () => {
    clearTimeout(t);
    hid.value = ''; info.textContent = 'ยังไม่ได้เลือกลูกค้า';
    onPick?.(null);
    const v = q.value.trim();
    if (!v) { res.innerHTML = ''; return; }
    t = setTimeout(async () => {
      const { customers } = await api('GET', `/customers?limit=6&q=${encodeURIComponent(v)}`);
      res.innerHTML = customers.map((c) => `<div class="row" data-id="${c.id}" data-name="${esc(c.full_name)}" data-phone="${esc(c.phone)}"><div class="main"><div class="title">${esc(c.full_name)}</div><div class="meta">${esc(c.phone || '-')} · ${esc(c.code)}</div></div></div>`).join('')
        + `<div class="row" data-new><div class="main"><div class="title">+ เพิ่มลูกค้าใหม่ "${esc(v)}"</div></div></div>`;
      res.querySelectorAll('[data-id]').forEach((r) => (r.onclick = () => {
        hid.value = r.dataset.id; q.value = r.dataset.name; info.textContent = `เลือกแล้ว: ${r.dataset.name} ${r.dataset.phone}`; res.innerHTML = '';
        onPick?.({ id: Number(r.dataset.id), full_name: r.dataset.name });
      }));
      res.querySelector('[data-new]').onclick = async () => {
        const name = prompt('ชื่อลูกค้าใหม่', /^\d/.test(v) ? '' : v); if (!name) return;
        const tel = prompt('เบอร์โทร (เว้นว่างได้)', /^\d/.test(v) ? v : '') || '';
        try {
          const r2 = await api('POST', '/customers', { full_name: name, phone: tel });
          hid.value = r2.id; q.value = name; info.textContent = `เพิ่มและเลือกแล้ว: ${name}`; res.innerHTML = '';
          onPick?.({ id: r2.id, full_name: name });
        } catch (e) { toast(e.message, true); }
      };
    }, 250);
  });
}

async function apptForm(a = null, opt = {}) {
  const [services, staff] = await Promise.all([loadServices(), loadStaff()]);
  const sel = new Set(a?.service_ids || []);
  const cust = a ? { id: a.customer_id, full_name: a.full_name, phone: a.phone } : opt.customer || null;
  openSheet(`<h3>${a ? 'แก้ไขนัดหมาย' : 'เพิ่มนัดหมาย'}</h3>
    <form id="af">
      ${customerPicker(cust)}
      <div class="grid2">
        <label class="field"><span>วันที่ <b>*</b></span><input type="date" name="appt_date" required value="${a?.appt_date || opt.date || todayISO()}"></label>
        <label class="field"><span>เวลาเริ่ม <b>*</b></span><input type="time" name="start_time" required step="300" value="${a?.start_time || ''}"></label>
      </div>
      <label class="field"><span>ช่าง</span><select name="staff_id"><option value="">ไม่ระบุ</option>
        ${staff.filter((s) => s.active).map((s) => `<option value="${s.id}" ${a?.staff_id === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
      <div class="field"><span>บริการ <b>*</b> <em data-dur></em></span>
        ${services.length ? `<div class="checks">${services.map((s) => `<label><input type="checkbox" value="${s.id}" data-min="${s.duration_min}" ${sel.has(s.id) ? 'checked' : ''}> ${esc(s.name)} <small>${s.duration_min} นาที · ${priceText(s)}</small></label>`).join('')}</div>`
        : `<div class="hint">ยังไม่มีบริการ — ${isOwner() ? '<a href="#services">เพิ่มบริการก่อน</a>' : 'ให้เจ้าของร้านเพิ่มบริการก่อน'}</div>`}
      </div>
      <label class="field"><span>หมายเหตุ</span><input name="note" maxlength="500" value="${esc(a?.note || '')}"></label>
      <div class="actions"><button type="button" class="btn" onclick="closeSheet()">ยกเลิก</button><button class="btn primary" type="submit">บันทึก</button></div>
    </form>`, (p) => {
    const form = p.querySelector('#af');
    mountCustomerPicker(form);
    const dur = form.querySelector('[data-dur]');
    const upd = () => { const m = [...form.querySelectorAll('.checks input:checked')].reduce((s, x) => s + Number(x.dataset.min), 0); dur.textContent = m ? `(รวม ${m} นาที)` : ''; };
    form.querySelectorAll('.checks input').forEach((x) => (x.onchange = upd)); upd();
    const submit = async (d, allow = false) => {
      const body = { ...d, service_ids: [...form.querySelectorAll('.checks input:checked')].map((x) => Number(x.value)), allow_overlap: allow };
      if (!body.customer_id) throw new Error('กรุณาค้นหาและเลือกลูกค้า');
      try {
        if (a) await api('PUT', `/appointments/${a.id}`, body); else await api('POST', '/appointments', body);
      } catch (e) {
        if (e.data?.overlap && confirm(e.message + '\n\nต้องการบันทึกซ้อนเวลาหรือไม่?')) return submit(d, true);
        throw e;
      }
      closeSheet(); toast('บันทึกนัดหมายแล้ว');
      if (location.hash.startsWith('#appointments')) { if (body.appt_date !== cal.date) location.hash = `#appointments?date=${body.appt_date}`; else route(); }
      else route();
    };
    bindSubmit(form, (d) => submit(d));
  });
}

// ------------------------------------------------------------------ customers
async function pageCustomers() {
  const q = qs().q || '';
  const d = await api('GET', `/customers?limit=50&q=${encodeURIComponent(q)}`);
  after(() => {
    const i = document.getElementById('cq');
    i.addEventListener('keydown', (e) => { if (e.key === 'Enter') location.hash = `#customers?q=${encodeURIComponent(i.value.trim())}`; });
  });
  return `${head('ลูกค้า', `ทั้งหมด ${d.total} คน`)}
    <div class="actions search"><input id="cq" type="search" placeholder="ค้นหาชื่อ เบอร์โทร หรือรหัส แล้วกด Enter" value="${esc(q)}" style="flex:3">
      <button class="btn primary" onclick="customerForm()">+ เพิ่ม</button></div>
    ${d.customers.length ? `<div class="list">${d.customers.map((c) => `<a class="row" href="#customer/${c.id}">
      <div class="main"><div class="title">${esc(c.full_name)}</div>
      <div class="meta">${esc(c.phone || '-')} · มา ${c.visits} ครั้ง · ล่าสุด ${c.last_visit ? thDateTime(c.last_visit).replace(/ \d\d:\d\d น\.$/, '') : '-'}</div></div>
      <span class="chip">${money(c.total_spend)} ฿</span></a>`).join('')}</div>` : `<div class="empty">${q ? 'ไม่พบลูกค้าที่ค้นหา' : 'ยังไม่มีลูกค้า'}</div>`}
    ${d.total > d.customers.length ? `<p class="hint">แสดง ${d.customers.length} จาก ${d.total} คน — ใช้ช่องค้นหาเพื่อหาลูกค้าคนอื่น</p>` : ''}`;
}

async function pageCustomer(id) {
  const d = await api('GET', `/customers/${id}`);
  const c = d.customer;
  window._cust = c;
  return `${head(c.full_name, `${c.code}${c.phone ? ' · ' + c.phone : ''}`, '#customers')}
    <div class="stats">
      <div class="stat"><span>มาใช้บริการ</span><b>${c.visits}</b><span>ครั้ง</span></div>
      <div class="stat"><span>ยอดสะสม</span><b>${money(c.total_spend)}</b><span>บาท</span></div>
    </div>
    <div class="actions" style="margin-bottom:12px">
      <button class="btn primary" onclick="apptForm(null,{customer:window._cust})">+ นัดหมาย</button>
      <a class="btn" href="#pos?customer=${c.id}">เปิดบิล</a>
      <button class="btn" onclick="customerForm(window._cust)">แก้ไข</button>
    </div>
    <div class="card"><dl class="kv">
      <dt>โทร</dt><dd>${c.phone ? `<a href="tel:${esc(c.phone)}">${esc(c.phone)}</a>` : '-'}</dd>
      <dt>วันเกิด</dt><dd>${c.birthday ? thDate(c.birthday, true) : '-'}</dd>
      <dt>LINE</dt><dd>${c.line_user_id ? `<span class="chip ok">เชื่อมแล้ว</span> <button class="btn sm" onclick="unlinkCustomerLine(${c.id})">ยกเลิก</button>` : `<button class="btn sm" onclick="customerLineLink(${c.id})">เชื่อม LINE</button>`}</dd>
      <dt>มาล่าสุด</dt><dd>${thDateTime(c.last_visit)}</dd>
      <dt>เป็นลูกค้าตั้งแต่</dt><dd>${thDateTime(c.created_at)}</dd>
      ${c.note ? `<dt>หมายเหตุ</dt><dd>${esc(c.note)}</dd>` : ''}</dl></div>
    <div class="card"><h2>ประวัติการใช้บริการ</h2>
      ${d.sales.length ? `<div class="list">${d.sales.map((s) => `<a class="row" href="#sale/${s.id}"><div class="main"><div class="title">${esc(s.items)}</div>
        <div class="meta">${thDateTime(s.created_at)} · ${PAY[s.payment_method]}</div></div>
        ${s.status === 'cancelled' ? '<span class="chip muted">ยกเลิก</span>' : `<b>${money(s.total)} ฿</b>`}</a>`).join('')}</div>` : '<div class="empty">ยังไม่มีประวัติ</div>'}</div>
    <div class="card"><h2>นัดหมาย</h2>
      ${d.appointments.length ? `<div class="list">${d.appointments.map((a) => `<div class="row" onclick="apptSheet(${a.id})"><div class="main"><div class="title">${thDate(a.appt_date)} ${esc(a.start_time)}</div><div class="meta">${esc(a.services || '-')}${a.staff_name ? ' · ' + esc(a.staff_name) : ''}</div></div>${chip(a.status)}</div>`).join('')}</div>` : '<div class="empty">ยังไม่มีนัดหมาย</div>'}</div>
    ${isOwner() ? `<button class="btn danger block" onclick="deleteCustomer(${c.id})">ลบลูกค้าออกจากรายชื่อ</button>` : ''}`;
}

function customerForm(c = null) {
  openSheet(`<h3>${c ? 'แก้ไขลูกค้า' : 'เพิ่มลูกค้า'}</h3>
    <form id="cf">
      <label class="field"><span>ชื่อ <b>*</b></span><input name="full_name" required maxlength="100" value="${esc(c?.full_name || '')}"></label>
      <label class="field"><span>เบอร์โทร</span><input name="phone" type="tel" inputmode="tel" value="${esc(c?.phone || '')}"></label>
      <label class="field"><span>วันเกิด</span><input name="birthday" type="date" min="1900-01-01" max="${todayISO()}" value="${esc(c?.birthday || '')}">
        <div class="hint">ระบบบันทึกเป็น ค.ศ. และแสดงผลเป็น พ.ศ.</div></label>
      <label class="field"><span>หมายเหตุ (สภาพผม แพ้ยา ฯลฯ)</span><textarea name="note" rows="3" maxlength="1000">${esc(c?.note || '')}</textarea></label>
      <div class="actions"><button type="button" class="btn" onclick="closeSheet()">ยกเลิก</button><button class="btn primary" type="submit">บันทึก</button></div>
    </form>`, (p) => bindSubmit(p.querySelector('form'), async (d) => {
    if (c) { await api('PUT', `/customers/${c.id}`, d); closeSheet(); toast('บันทึกแล้ว'); route(); }
    else { const r = await api('POST', '/customers', d); closeSheet(); toast('เพิ่มลูกค้าแล้ว'); location.hash = `#customer/${r.id}`; }
  }));
}
async function deleteCustomer(id) {
  if (!confirm('ลบลูกค้าออกจากรายชื่อ? (ประวัติบิลเดิมยังอยู่ในรายงาน)')) return;
  try { await api('DELETE', `/customers/${id}`); toast('ลบแล้ว'); location.hash = '#customers'; } catch (e) { toast(e.message, true); }
}

// ------------------------------------------------------------------ POS
const pos = { items: [], customer: null, walkin: false, appt: null, key: null };
async function pagePos() {
  const q = qs();
  const [services, staff, prodRes] = await Promise.all([loadServices(), loadStaff(), api('GET', '/products?kind=retail')]);
  pos.products = prodRes.products;
  Object.assign(pos, { items: [], customer: null, walkin: false, appt: null, key: crypto.randomUUID() });
  if (q.appt) {
    const { appointment: a } = await api('GET', `/appointments/${q.appt}`);
    if (a.status === 'completed') { location.hash = `#sale/${a.sale_id}`; return ''; }
    if (a.status === 'cancelled') throw new Error('นัดหมายนี้ถูกยกเลิกแล้ว');
    pos.appt = a;
    pos.customer = { id: a.customer_id, full_name: a.full_name, phone: a.phone };
    for (const sid of a.service_ids) { const s = services.find((x) => x.id === sid); if (s) pos.items.push(newLine(s, a.staff_id)); }
  } else if (q.customer) {
    const { customer } = await api('GET', `/customers/${q.customer}`);
    pos.customer = customer;
  }
  after(mountPos);
  return `${head('เปิดบิล', pos.appt ? `จากนัด ${thDate(pos.appt.appt_date)} ${pos.appt.start_time} น.` : 'ชำระค่าบริการ')}
    <form id="pf">
      <div class="card"><h2>ลูกค้า</h2>
        ${pos.appt ? `<div class="row"><div class="main"><div class="title">${esc(pos.customer.full_name)}</div><div class="meta">${esc(pos.customer.phone || '')} · ล็อกตามนัดหมาย</div></div></div>`
        : `<div class="seg"><button type="button" data-m="member" class="on">ลูกค้าในระบบ</button><button type="button" data-m="walkin">ลูกค้าทั่วไป (walk-in)</button></div>
           <div data-member>${customerPicker(pos.customer)}</div>
           <div data-walkin hidden class="hint">บิล walk-in จะไม่ถูกนับเข้าประวัติลูกค้าคนใด</div>`}
      </div>
      <div class="card"><h2>รายการ</h2>
        <div data-lines></div>
        <select data-add><option value="">+ เพิ่มบริการ…</option>${services.map((s) => `<option value="${s.id}">${esc(s.name)} — ${priceText(s)}</option>`).join('')}</select>
        ${pos.products.length ? `<select data-addp style="margin-top:8px"><option value="">+ เพิ่มสินค้า…</option>${pos.products.map((p) => `<option value="${p.id}" ${packsOf(p) ? '' : 'disabled'}>${esc(p.name)} — ${money(p.price)} ฿ (เหลือ ${packsOf(p)} ${esc(p.unit)})</option>`).join('')}</select>` : ''}
      </div>
      <div class="card"><h2>ชำระเงิน</h2>
        <label class="field"><span>ส่วนลดท้ายบิล (บาท)</span><input type="number" name="bill_discount" min="0" step="1" value="0" inputmode="numeric"></label>
        <div class="seg" data-pay>${Object.entries(PAY).map(([k, v], i) => `<button type="button" data-p="${k}" class="${i ? '' : 'on'}">${v}</button>`).join('')}</div>
        <label class="field"><span>หมายเหตุ / สภาพเส้นผม</span><input name="note" maxlength="1000"></label>
        <div data-totals></div>
        <button class="btn primary block" type="submit" style="margin-top:10px">ยืนยันชำระเงิน</button>
      </div>
    </form>`;
}
function newProductLine(p, staffId = null) {
  return { product_id: p.id, name: p.name, mode: 'product', min: p.price, max: p.price, unit_price: p.price, qty: 1, stock: packsOf(p), unit: p.unit, discount: 0, staff_id: staffId };
}
function newLine(s, staffId = null) {
  return { qty: 1, service_id: s.id, name: s.name, mode: s.price_mode, min: s.price_min, max: s.price_max, unit_price: s.price_mode === 'range' ? null : s.price_min, discount: 0, staff_id: staffId };
}
function mountPos() {
  const form = document.getElementById('pf'); if (!form) return;
  let pay = 'cash';
  if (!pos.appt) {
    mountCustomerPicker(form.querySelector('[data-member]'), (c) => (pos.customer = c));
    form.querySelectorAll('[data-m]').forEach((b) => (b.onclick = () => {
      form.querySelectorAll('[data-m]').forEach((x) => x.classList.toggle('on', x === b));
      pos.walkin = b.dataset.m === 'walkin';
      form.querySelector('[data-member]').hidden = pos.walkin;
      form.querySelector('[data-walkin]').hidden = !pos.walkin;
    }));
  }
  form.querySelectorAll('[data-p]').forEach((b) => (b.onclick = () => { pay = b.dataset.p; form.querySelectorAll('[data-p]').forEach((x) => x.classList.toggle('on', x === b)); }));
  const add = form.querySelector('[data-add]');
  add.onchange = () => { const s = S.services.find((x) => x.id === Number(add.value)); if (s) pos.items.push(newLine(s, pos.appt?.staff_id || null)); add.value = ''; drawLines(); };
  const addp = form.querySelector('[data-addp]');
  if (addp) addp.onchange = () => {
    const p = pos.products.find((x) => x.id === Number(addp.value));
    if (p) { const ex = pos.items.find((l) => l.product_id === p.id); if (ex) ex.qty = Math.min(ex.qty + 1, packsOf(p)); else pos.items.push(newProductLine(p)); }
    addp.value = ''; drawLines();
  };
  form.bill_discount.oninput = drawTotals;

  function drawLines() {
    const box = form.querySelector('[data-lines]');
    box.innerHTML = pos.items.length ? pos.items.map((l, i) => `<div class="line" data-i="${i}">
      <div class="line-top"><b>${esc(l.name)}</b><button type="button" class="x" data-del aria-label="ลบ">✕</button></div>
      ${l.product_id ? `<div class="grid2">
        <label class="field" style="margin:0"><span>จำนวน (เหลือ ${l.stock} ${esc(l.unit)}) × ${money(l.unit_price)}</span>
          <input type="number" data-k="qty" inputmode="numeric" min="1" max="${l.stock}" required value="${l.qty}"></label>
        <label class="field" style="margin:0"><span>ส่วนลด</span><input type="number" data-k="discount" min="0" inputmode="numeric" value="${l.discount}"></label>
      </div>` : `<div class="grid2">
        <label class="field" style="margin:0"><span>ราคา ${l.mode === 'range' ? `(${money(l.min)}–${money(l.max)})` : ''}</span>
          <input type="number" data-k="unit_price" inputmode="numeric" ${l.mode === 'fixed' ? 'readonly' : `min="${l.min}" max="${l.max}" required placeholder="ระบุราคา"`} value="${l.unit_price ?? ''}"></label>
        <label class="field" style="margin:0"><span>ส่วนลด</span><input type="number" data-k="discount" min="0" inputmode="numeric" value="${l.discount}"></label>
      </div>`}
      <label class="field" style="margin:8px 0 0"><span>ช่าง</span><select data-k="staff_id"><option value="">ไม่ระบุ</option>${S.staff.filter((s) => s.active).map((s) => `<option value="${s.id}" ${l.staff_id === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
    </div>`).join('') : '<div class="empty">ยังไม่มีรายการ</div>';
    box.querySelectorAll('.line').forEach((el) => {
      const l = pos.items[el.dataset.i];
      el.querySelector('[data-del]').onclick = () => { pos.items.splice(el.dataset.i, 1); drawLines(); };
      el.querySelectorAll('[data-k]').forEach((inp) => (inp.oninput = inp.onchange = () => {
        const v = inp.value === '' ? null : Number(inp.value);
        l[inp.dataset.k] = inp.dataset.k === 'discount' ? v || 0 : inp.dataset.k === 'qty' ? Math.max(1, v || 1) : v;
        drawTotals();
      }));
    });
    drawTotals();
  }
  function calc() {
    const sub = pos.items.reduce((s, l) => s + (l.unit_price || 0) * (l.qty || 1), 0);
    const idisc = pos.items.reduce((s, l) => s + (l.discount || 0), 0);
    const bdisc = Number(form.bill_discount.value) || 0;
    return { sub, idisc, bdisc, total: sub - idisc - bdisc };
  }
  function drawTotals() {
    const t = calc();
    form.querySelector('[data-totals]').innerHTML = `
      <div class="total"><span>ราคารวม</span><span>${money(t.sub)}</span></div>
      <div class="total"><span>ส่วนลดรายการ</span><span>−${money(t.idisc)}</span></div>
      <div class="total"><span>ส่วนลดท้ายบิล</span><span>−${money(t.bdisc)}</span></div>
      <div class="total big"><span>ยอดชำระ</span><span style="color:${t.total < 0 ? 'var(--bad)' : 'inherit'}">${money(t.total)} บาท</span></div>`;
  }
  drawLines();

  bindSubmit(form, async (d) => {
    const t = calc();
    if (!pos.items.length) throw new Error('ยังไม่มีรายการในบิล');
    const bad = pos.items.find((l) => l.unit_price === null || l.unit_price < l.min || l.unit_price > l.max);
    if (bad) throw new Error(`กรุณาระบุราคา "${bad.name}" ระหว่าง ${money(bad.min)}–${money(bad.max)} บาท`);
    const over = pos.items.find((l) => l.product_id && l.qty > l.stock);
    if (over) throw new Error(`"${over.name}" เหลือในสต็อก ${over.stock} ${over.unit}`);
    if (t.total < 0) throw new Error('ส่วนลดมากกว่ายอดรวม');
    const customer_id = pos.appt ? pos.appt.customer_id : Number(form.customer_id?.value) || null;
    if (!pos.walkin && !customer_id) throw new Error('กรุณาเลือกลูกค้า หรือเลือก "ลูกค้าทั่วไป (walk-in)"');
    if (!confirm(`ยืนยันรับชำระ ${money(t.total)} บาท (${PAY[pay]})?`)) return;
    const r = await api('POST', '/sales', {
      customer_id: pos.walkin ? null : customer_id, walkin: pos.walkin, appointment_id: pos.appt?.id || null,
      items: pos.items.map((l) => (l.product_id
        ? { product_id: l.product_id, qty: l.qty, discount: l.discount, staff_id: l.staff_id }
        : { service_id: l.service_id, unit_price: l.unit_price, discount: l.discount, staff_id: l.staff_id })),
      bill_discount: t.bdisc, payment_method: pay, note: d.note, idempotency_key: pos.key, expected_total: t.total,
    });
    toast('บันทึกบิลแล้ว');
    location.hash = `#sale/${r.id}`;
  });
}

async function pageSale(id) {
  const { sale: s, items } = await api('GET', `/sales/${id}`);
  window._saleId = s.id;
  return `${head(`บิล ${s.sale_number}`, thDateTime(s.created_at), 'history')}
    ${s.status === 'cancelled' ? `<div class="error">ยกเลิกแล้ว ${thDateTime(s.cancelled_at)} — ${esc(s.cancel_reason)}</div>` : ''}
    <div class="card">
      <dl class="kv"><dt>ลูกค้า</dt><dd>${s.customer_id ? `<a href="#customer/${s.customer_id}">${esc(s.full_name)}</a>` : 'ลูกค้าทั่วไป (walk-in)'}</dd>
      <dt>ชำระโดย</dt><dd>${PAY[s.payment_method]}</dd><dt>ผู้รับเงิน</dt><dd>${esc(s.cashier || '-')}</dd></dl>
    </div>
    <div class="card"><table class="t"><thead><tr><th>รายการ</th><th class="n">ราคา</th><th class="n">ลด</th><th class="n">รวม</th></tr></thead><tbody>
      ${items.map((i) => `<tr><td>${esc(i.name)}${i.qty > 1 ? ` × ${i.qty}` : ''}${i.staff_name ? `<div class="hint">${esc(i.staff_name)}</div>` : ''}</td><td class="n">${money(i.unit_price * i.qty)}</td><td class="n">${i.discount ? money(i.discount) : '-'}</td><td class="n">${money(i.line_total)}</td></tr>`).join('')}
    </tbody></table>
      <div class="total" style="margin-top:8px"><span>ส่วนลดท้ายบิล</span><span>−${money(s.bill_discount)}</span></div>
      <div class="total big"><span>ยอดชำระ</span><span>${money(s.total)} บาท</span></div>
      ${s.note ? `<p class="hint">หมายเหตุ: ${esc(s.note)}</p>` : ''}
    </div>
    <div class="actions"><a class="btn" href="#pos">เปิดบิลใหม่</a>
      ${s.status === 'completed' && isOwner() ? `<button class="btn danger" onclick="cancelSale()">ยกเลิกบิล</button>` : ''}</div>`;
}
function cancelSale() {
  openSheet(`<h3>ยกเลิกบิล</h3><form id="xf">
    <p class="hint">ยอดบิลจะถูกหักออกจากรายงานและประวัติลูกค้า ถ้าบิลมาจากนัดหมาย นัดจะกลับเป็นสถานะ "มาถึงแล้ว" เพื่อเปิดบิลใหม่ได้</p>
    <label class="field"><span>เหตุผล <b>*</b></span><input name="reason" required maxlength="300"></label>
    <div class="actions"><button type="button" class="btn" onclick="closeSheet()">ไม่ยกเลิก</button><button class="btn danger" type="submit">ยืนยันยกเลิกบิล</button></div></form>`,
  (p) => bindSubmit(p.querySelector('form'), async (d) => { await api('POST', `/sales/${window._saleId}/cancel`, d); closeSheet(); toast('ยกเลิกบิลแล้ว'); route(); }));
}

async function pageSales() {
  const q = qs();
  const date = q.date || todayISO();
  const { sales } = await api('GET', `/sales?from=${date}&to=${date}`);
  after(() => { document.getElementById('sd').onchange = (e) => (location.hash = `#sales?date=${e.target.value}`); });
  const ok = sales.filter((s) => s.status === 'completed');
  return `${head('ประวัติบิล', '', '#more')}
    <label class="field"><span>วันที่</span><input type="date" id="sd" value="${date}"></label>
    <div class="stats"><div class="stat"><span>ยอดรวม</span><b>${money(ok.reduce((s, x) => s + x.total, 0))}</b></div><div class="stat"><span>จำนวนบิล</span><b>${ok.length}</b></div></div>
    ${sales.length ? `<div class="list">${sales.map((s) => `<a class="row" href="#sale/${s.id}"><div class="main"><div class="title">${esc(s.full_name || 'walk-in')}</div>
      <div class="meta">${thDateTime(s.created_at).slice(-9)} · ${esc(s.items)} · ${PAY[s.payment_method]}</div></div>
      ${s.status === 'cancelled' ? '<span class="chip muted">ยกเลิก</span>' : `<b>${money(s.total)}</b>`}</a>`).join('')}</div>` : '<div class="empty">ไม่มีบิลในวันนี้</div>'}`;
}

// ------------------------------------------------------------------ reports
async function pageReports() {
  if (!isOwner()) throw new Error('เฉพาะเจ้าของร้าน');
  const q = qs();
  const today = todayISO();
  const preset = q.p || 'today';
  let from = q.from, to = q.to;
  if (preset === 'today') from = to = today;
  if (preset === 'month') { from = today.slice(0, 8) + '01'; to = today; }
  if (preset === 'last') { const f = addDays(today.slice(0, 8) + '01', -1); from = f.slice(0, 8) + '01'; to = f; }
  from ||= today; to ||= today;
  const r = await api('GET', `/reports?from=${from}&to=${to}`);
  after(() => {
    document.querySelectorAll('[data-pr]').forEach((b) => (b.onclick = () => (location.hash = `#reports?p=${b.dataset.pr}`)));
    const f = document.getElementById('rf');
    f.onsubmit = (e) => { e.preventDefault(); location.hash = `#reports?p=custom&from=${f.from.value}&to=${f.to.value}`; };
  });
  const s = r.summary;
  const tbl = (rows, cols) => rows.length ? `<table class="t"><tbody>${rows.map((x) => `<tr>${cols.map((c, i) => `<td class="${i ? 'n' : ''}">${c(x)}</td>`).join('')}</tr>`).join('')}</tbody></table>` : '<div class="empty">ไม่มีข้อมูล</div>';
  return `${head('รายงาน', `${thDate(r.from)} – ${thDate(r.to)}`, '#more')}
    <div class="seg">${[['today', 'วันนี้'], ['month', 'เดือนนี้'], ['last', 'เดือนก่อน'], ['custom', 'กำหนดเอง']].map(([k, v]) => `<button data-pr="${k}" class="${k === preset ? 'on' : ''}">${v}</button>`).join('')}</div>
    <form id="rf" class="card" ${preset === 'custom' ? '' : 'hidden'}><div class="grid2"><label class="field"><span>จาก</span><input type="date" name="from" value="${from}"></label><label class="field"><span>ถึง</span><input type="date" name="to" value="${to}"></label></div><button class="btn primary block">ดูรายงาน</button></form>
    <div class="stats">
      <div class="stat hero"><span>ยอดขายสุทธิ</span><b>${money(s.net)}</b><span>${s.bills} บิล</span></div>
      <div class="stat"><span>ลูกค้าที่ใช้บริการ</span><b>${s.customers_served}</b><span>สมาชิก ${s.members} · walk-in ${s.walkins}</span></div>
      <div class="stat"><span>ส่วนลดรวม</span><b>${money(s.discount)}</b><span>จากยอด ${money(s.gross)}</span></div>
      <div class="stat"><span>บิลที่ยกเลิก</span><b>${r.cancelled.n}</b><span>${money(r.cancelled.amount)} บาท</span></div>
    </div>
    <div class="card"><h2>วิธีชำระเงิน</h2>${tbl(r.by_payment, [(x) => PAY[x.payment_method], (x) => `${x.bills} บิล`, (x) => money(x.amount)])}</div>
    <div class="card"><h2>บริการ ${money(r.by_type.service)} · สินค้า ${money(r.by_type.product)}</h2><p class="hint" style="margin-top:-6px">ยอดหลังส่วนลดรายการ ก่อนส่วนลดท้ายบิล</p></div>
    <div class="card"><h2>ตามบริการ</h2>${tbl(r.by_service, [(x) => esc(x.name), (x) => `${x.qty} ครั้ง`, (x) => money(x.amount)])}</div>
    ${r.by_product.length ? `<div class="card"><h2>สินค้าที่ขาย</h2>${tbl(r.by_product, [(x) => esc(x.name), (x) => `${x.qty} ชิ้น`, (x) => money(x.amount)])}</div>` : ''}
    <div class="card"><h2>ตามช่าง</h2>${tbl(r.by_staff, [(x) => esc(x.name), (x) => `${x.items} รายการ`, (x) => money(x.amount)])}</div>
    ${r.daily.length > 1 ? `<div class="card"><h2>รายวัน</h2>${tbl(r.daily, [(x) => thDate(x.d), (x) => `${x.bills} บิล`, (x) => money(x.amount)])}</div>` : ''}`;
}

// ------------------------------------------------------------------ more / settings
async function pageMore() {
  const item = (href, t, sub) => `<a class="row" href="${href}"><div class="main"><div class="title">${t}</div><div class="meta">${sub}</div></div>›</a>`;
  return `${head('เมนู', `${S.me.display_name} · ${isOwner() ? 'เจ้าของร้าน' : 'พนักงาน'}`)}
    <div class="list">
      ${isOwner() ? item('#reports', 'รายงาน', 'ยอดขาย ลูกค้า ช่าง วิธีชำระเงิน') : ''}
      ${item('#sales', 'ประวัติบิล', 'ดูบิลรายวัน')}
      ${item('#stock', 'สต็อกสินค้า', 'สินค้าขาย ของใช้ในร้าน รับเข้า เบิกใช้')}
      ${item('#services', 'บริการและราคา', 'ราคา ระยะเวลา หมวดหมู่')}
      ${item('#staff', 'ช่าง / พนักงาน', 'รายชื่อช่างสำหรับนัดหมายและบิล')}
      ${item('#notifications', 'การแจ้งเตือน', 'นัดใหม่ ของใกล้หมด บิลถูกยกเลิก')}
      ${isOwner() ? item('#line', 'แจ้งเตือนผ่าน LINE', 'เชื่อม LINE OA ของร้าน เตือนลูกค้าก่อนนัด สรุปยอดรายวัน') : ''}
      ${isOwner() ? item('#billing', 'แพ็กเกจและการชำระเงิน', subText()) : ''}
      ${isOwner() ? item('#users', 'บัญชีผู้ใช้', 'เพิ่มพนักงานให้ล็อกอิน รีเซ็ตรหัสผ่าน') : ''}
      ${item('#settings', 'ตั้งค่า', isOwner() ? 'ชื่อร้าน โลโก้ ธีมสี รหัสผ่าน' : 'เปลี่ยนรหัสผ่าน')}
      <div class="row" onclick="logout()"><div class="main"><div class="title" style="color:var(--bad)">ออกจากระบบ</div></div></div>
    </div>`;
}
async function logout() { await api('POST', '/logout').catch(() => {}); S.me = null; location.hash = ''; renderLogin(); }

async function pageServices() {
  const all = (await api('GET', '/services?all=1')).services;
  S.services = all.filter((s) => s.active);
  window._svcs = all;
  const cats = [...new Set(all.map((s) => s.category))];
  return `${head('บริการและราคา', `${all.length} รายการ`, '#more')}
    ${isOwner() ? `<button class="btn primary block" style="margin-bottom:12px" onclick="serviceForm()">+ เพิ่มบริการ</button>` : ''}
    ${cats.map((c) => `<div class="card"><h2>${esc(c)}</h2><div class="list">${all.filter((s) => s.category === c).map((s) => `
      <div class="row" ${isOwner() ? `onclick="serviceForm(window._svcs.find(x=>x.id===${s.id}))"` : ''}><div class="main"><div class="title">${esc(s.name)}</div>
      <div class="meta">${s.duration_min} นาที · ${s.price_mode === 'range' ? 'ช่วงราคา' : 'ราคาคงที่'}${s.material_count ? ` · วัสดุ ${s.material_count} รายการ ≈ ${money(Math.round(s.material_cost || 0))} ฿/ครั้ง` : ''}</div></div>
      ${s.active ? `<b>${priceText(s)}</b>` : '<span class="chip muted">ปิดใช้</span>'}</div>`).join('')}</div></div>`).join('') || '<div class="empty">ยังไม่มีบริการ</div>'}`;
}
function serviceForm(s = null) {
  openSheet(`<h3>${s ? 'แก้ไขบริการ' : 'เพิ่มบริการ'}</h3><form id="sf">
    <label class="field"><span>ชื่อบริการ <b>*</b></span><input name="name" required maxlength="100" value="${esc(s?.name || '')}"></label>
    <label class="field"><span>หมวดหมู่</span><input name="category" maxlength="60" list="cats" value="${esc(s?.category || '')}" placeholder="เช่น ตัดผม, ทำสี"></label>
    <datalist id="cats">${[...new Set((window._svcs || []).map((x) => x.category))].map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
    <div class="seg" data-mode><button type="button" data-v="fixed" class="${s?.price_mode !== 'range' ? 'on' : ''}">ราคาคงที่</button><button type="button" data-v="range" class="${s?.price_mode === 'range' ? 'on' : ''}">ช่วงราคา</button></div>
    <input type="hidden" name="price_mode" value="${s?.price_mode || 'fixed'}">
    <div class="grid2"><label class="field"><span data-l>ราคา (บาท) <b>*</b></span><input name="price_min" type="number" min="0" required inputmode="numeric" value="${s?.price_min ?? ''}"></label>
      <label class="field" data-max><span>ราคาสูงสุด <b>*</b></span><input name="price_max" type="number" min="0" inputmode="numeric" value="${s?.price_max ?? ''}"></label></div>
    <label class="field"><span>ระยะเวลา (นาที) <b>*</b></span><input name="duration_min" type="number" min="5" max="720" step="5" required inputmode="numeric" value="${s?.duration_min ?? 30}">
      <div class="hint">ใช้คำนวณเวลาสิ้นสุดนัดหมายและตรวจคิวช่างชนกัน</div></label>
    ${s ? `<label class="checks"><label><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> เปิดใช้งาน</label></label>` : ''}
    <div class="field" style="margin-top:12px"><span>วัสดุที่ใช้ต่อ 1 ครั้ง (ตัดสต็อกอัตโนมัติเมื่อปิดบิล)</span>
      <div data-mats class="list"></div>
      <select data-addmat style="margin-top:6px"><option value="">+ เพิ่มวัสดุ…</option></select>
      <div class="hint" data-matcost></div></div>
    <div class="actions" style="margin-top:12px"><button type="button" class="btn" onclick="closeSheet()">ยกเลิก</button><button class="btn primary" type="submit">บันทึก</button></div></form>`,
  async (p) => {
    const f = p.querySelector('form');
    const [{ products }, mats] = await Promise.all([api('GET', '/products'), s ? api('GET', `/services/${s.id}/materials`) : { materials: [] }]);
    const recipe = mats.materials.map((m) => ({ product_id: m.product_id, qty: m.qty }));
    const prodById = new Map(products.map((x) => [x.id, x]));
    const addSel = f.querySelector('[data-addmat]');
    addSel.innerHTML += products.map((x) => `<option value="${x.id}">${esc(x.name)} (${x.kind === 'supply' ? 'ของใช้' : 'สินค้า'} · ${esc(baseUnit(x))})</option>`).join('');
    const drawMats = () => {
      const box = f.querySelector('[data-mats]');
      box.innerHTML = recipe.length ? recipe.map((m, i) => { const x = prodById.get(m.product_id) || { name: '(ไม่พบสินค้า)', unit: '', pack_size: 1, cost: 0 }; return `<div class="row" style="cursor:default">
        <div class="main"><div class="title">${esc(x.name)}</div><div class="meta">≈ ${(m.qty * (x.cost || 0) / (x.pack_size || 1)).toFixed(2)} ฿</div></div>
        <input type="number" min="1" value="${m.qty}" data-mq="${i}" style="width:90px;min-height:36px" inputmode="numeric"> <span class="hint">${esc(baseUnit(x))}</span>
        <button type="button" class="x" data-mx="${i}">✕</button></div>`; }).join('') : '<div class="hint">ยังไม่มี — เช่น ทำสี: ไฮโดรเจน 60 ml + สีย้อม 1 หลอด</div>';
      box.querySelectorAll('[data-mq]').forEach((inp) => (inp.oninput = () => { recipe[inp.dataset.mq].qty = Math.max(1, Number(inp.value) || 1); costLine(); }));
      box.querySelectorAll('[data-mx]').forEach((b) => (b.onclick = () => { recipe.splice(b.dataset.mx, 1); drawMats(); }));
      costLine();
    };
    const costLine = () => {
      const c = recipe.reduce((a, m) => { const x = prodById.get(m.product_id); return a + (x ? m.qty * x.cost / x.pack_size : 0); }, 0);
      f.querySelector('[data-matcost]').textContent = recipe.length ? `ต้นทุนวัสดุประมาณ ${c.toFixed(2)} บาท/ครั้ง (คิดจากราคาทุนล่าสุด)` : '';
    };
    addSel.onchange = () => {
      const id = Number(addSel.value); addSel.value = '';
      if (!id || recipe.some((m) => m.product_id === id)) return;
      const x = prodById.get(id); recipe.push({ product_id: id, qty: x.pack_size > 1 ? Math.max(1, Math.round(x.pack_size / 20)) : 1 }); drawMats();
    };
    drawMats();
    const setMode = (m) => { f.price_mode.value = m; f.querySelectorAll('[data-v]').forEach((b) => b.classList.toggle('on', b.dataset.v === m)); f.querySelector('[data-max]').hidden = m !== 'range'; f.querySelector('[data-l]').innerHTML = (m === 'range' ? 'ราคาต่ำสุด' : 'ราคา (บาท)') + ' <b>*</b>'; };
    f.querySelectorAll('[data-v]').forEach((b) => (b.onclick = () => setMode(b.dataset.v)));
    setMode(f.price_mode.value);
    bindSubmit(f, async (d) => {
      const body = { ...d, active: s ? !!f.active?.checked : true };
      let id = s?.id;
      if (s) await api('PUT', `/services/${s.id}`, body); else id = (await api('POST', '/services', body)).id;
      await api('PUT', `/services/${id}/materials`, { materials: recipe });
      closeSheet(); toast('บันทึกบริการแล้ว'); S.services = null; route();
    });
  });
}

async function pageStaff() {
  const staff = await loadStaff(true);
  window._staff = staff;
  return `${head('ช่าง / พนักงาน', `${staff.filter((s) => s.active).length} คนที่ใช้งาน`, '#more')}
    ${isOwner() ? `<button class="btn primary block" style="margin-bottom:12px" onclick="staffForm()">+ เพิ่มช่าง</button>` : ''}
    ${staff.length ? `<div class="list">${staff.map((s) => `<div class="row" ${isOwner() ? `onclick="staffForm(window._staff.find(x=>x.id===${s.id}))"` : ''}>
      <div class="main"><div class="title">${esc(s.name)}</div><div class="meta">${esc(s.role_title || '-')}${s.phone ? ' · ' + esc(s.phone) : ''}</div></div>
      ${s.active ? '' : '<span class="chip muted">ปิดใช้</span>'}</div>`).join('')}</div>` : '<div class="empty">ยังไม่มีรายชื่อช่าง</div>'}
    <p class="hint">รายชื่อช่างใช้สำหรับจัดคิวและบันทึกว่าใครทำบริการไหน (ใช้คิดค่าคอมในเฟสถัดไป) ถ้าต้องการให้พนักงานล็อกอินได้ ให้เพิ่มที่ "บัญชีผู้ใช้"</p>`;
}
function staffForm(s = null) {
  openSheet(`<h3>${s ? 'แก้ไขช่าง' : 'เพิ่มช่าง'}</h3><form>
    <label class="field"><span>ชื่อ <b>*</b></span><input name="name" required maxlength="80" value="${esc(s?.name || '')}"></label>
    <label class="field"><span>ตำแหน่ง</span><input name="role_title" maxlength="60" placeholder="เช่น ช่างหลัก, ผู้ช่วย" value="${esc(s?.role_title || '')}"></label>
    <label class="field"><span>เบอร์โทร</span><input name="phone" type="tel" value="${esc(s?.phone || '')}"></label>
    ${s ? `<div class="checks"><label><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> ใช้งานอยู่</label></div>` : ''}
    <div class="actions" style="margin-top:12px"><button type="button" class="btn" onclick="closeSheet()">ยกเลิก</button><button class="btn primary" type="submit">บันทึก</button></div></form>`,
  (p) => { const f = p.querySelector('form'); bindSubmit(f, async (d) => {
    const body = { ...d, active: s ? !!f.active.checked : true };
    if (s) await api('PUT', `/staff/${s.id}`, body); else await api('POST', '/staff', body);
    closeSheet(); toast('บันทึกแล้ว'); S.staff = null; route();
  }); });
}

async function pageUsers() {
  const { users } = await api('GET', '/users');
  window._users = users;
  return `${head('บัญชีผู้ใช้', 'ผู้ที่ล็อกอินเข้าระบบร้านนี้ได้', '#more')}
    <button class="btn primary block" style="margin-bottom:12px" onclick="userForm()">+ เพิ่มบัญชี</button>
    <div class="list">${users.map((u) => `<div class="row" onclick="userForm(window._users.find(x=>x.id===${u.id}))"><div class="main"><div class="title">${esc(u.display_name)}</div>
      <div class="meta">${esc(u.username)}</div></div><span class="chip ${u.role === 'owner' ? '' : 'ok'}">${u.role === 'owner' ? 'เจ้าของร้าน' : 'พนักงาน'}</span>${u.active ? '' : '<span class="chip muted">ปิด</span>'}</div>`).join('')}</div>
    <p class="hint">พนักงาน: ดูและจัดการนัดหมาย ลูกค้า เปิดบิลได้ แต่ดูรายงาน ยกเลิกบิล แก้ราคา และจัดการบัญชีไม่ได้</p>`;
}
function userForm(u = null) {
  openSheet(`<h3>${u ? 'แก้ไขบัญชี' : 'เพิ่มบัญชี'}</h3><form>
    ${u ? `<p class="hint">ชื่อผู้ใช้: <b>${esc(u.username)}</b></p>` : `<label class="field"><span>ชื่อผู้ใช้ (ภาษาอังกฤษ) <b>*</b></span><input name="username" required pattern="[a-z0-9._\\-]{3,40}" autocapitalize="none"></label>`}
    <label class="field"><span>ชื่อที่แสดง <b>*</b></span><input name="display_name" required maxlength="80" value="${esc(u?.display_name || '')}"></label>
    <label class="field"><span>สิทธิ์</span><select name="role"><option value="staff">พนักงาน</option><option value="owner" ${u?.role === 'owner' ? 'selected' : ''}>เจ้าของร้าน</option></select></label>
    <label class="field"><span>${u ? 'ตั้งรหัสผ่านใหม่ (เว้นว่างถ้าไม่เปลี่ยน)' : 'รหัสผ่าน <b>*</b>'}</span><input name="password" type="password" minlength="8" autocomplete="new-password" ${u ? '' : 'required'}></label>
    ${u ? `<div class="checks"><label><input type="checkbox" name="active" ${u.active ? 'checked' : ''}> เปิดใช้งาน</label></div>` : ''}
    <div class="actions" style="margin-top:12px"><button type="button" class="btn" onclick="closeSheet()">ยกเลิก</button><button class="btn primary" type="submit">บันทึก</button></div></form>`,
  (p) => { const f = p.querySelector('form'); bindSubmit(f, async (d) => {
    if (u) { const body = { display_name: d.display_name, role: d.role, active: !!f.active.checked }; if (d.password) body.password = d.password; await api('PUT', `/users/${u.id}`, body); }
    else await api('POST', '/users', d);
    closeSheet(); toast('บันทึกแล้ว'); route();
  }); });
}

async function pageSettings() {
  after(() => {
    const sf = document.getElementById('shopf');
    if (sf) bindSubmit(sf, async (d) => { await api('PUT', '/shop', d); S.shop.name = d.name; S.shop.phone = d.phone; applyBranding(S.shop); toast('บันทึกข้อมูลร้านแล้ว'); });
    const lf = document.getElementById('logof');
    if (lf) mountLogoForm(lf);
    mountInstallCard();
    const tf = document.getElementById('themef');
    if (tf) mountThemeEditor(tf);
    bindSubmit(document.getElementById('pwf'), async (d) => {
      if (d.new_password !== d.confirm) throw new Error('รหัสผ่านใหม่ไม่ตรงกัน');
      await api('PUT', '/me/password', d); toast('เปลี่ยนรหัสผ่านแล้ว กรุณาเข้าสู่ระบบใหม่'); S.me = null; renderLogin();
    });
  });
  return `${head('ตั้งค่า', '', '#more')}
    ${isOwner() ? `<div id="logof" class="card"><h2>โลโก้ร้าน</h2>
      <div style="display:flex;gap:14px;align-items:center">
        <div data-prev class="logo-box">${logoImg(96) || '<span class="hint">ยังไม่มีโลโก้</span>'}</div>
        <div style="flex:1"><p class="hint" style="margin:0 0 8px">PNG / JPG / WebP ภาพสี่เหลี่ยมจัตุรัสจะสวยที่สุด ระบบย่อให้อัตโนมัติ แสดงที่หน้าล็อกอิน หน้าหลัก และไอคอนแท็บ</p>
          <div class="actions"><label class="btn primary sm">เลือกรูป<input type="file" accept="image/png,image/jpeg,image/webp" hidden data-file></label>
          ${S.shop.logo_version ? '<button class="btn sm danger" data-del>ลบโลโก้</button>' : ''}</div></div></div></div>` : ''}
    ${installCard()}
    ${isOwner() ? themeEditor() : ''}
    ${isOwner() ? `<form id="shopf" class="card"><h2>ข้อมูลร้าน</h2>
      <label class="field"><span>ชื่อร้าน</span><input name="name" required maxlength="100" value="${esc(S.shop.name)}"></label>
      <label class="field"><span>เบอร์โทรร้าน</span><input name="phone" type="tel" value="${esc(S.shop.phone || '')}"></label>
      <button class="btn primary block" type="submit">บันทึก</button></form>` : ''}
    <form id="pwf" class="card"><h2>เปลี่ยนรหัสผ่าน</h2>
      <label class="field"><span>รหัสผ่านเดิม</span><input name="current_password" type="password" required autocomplete="current-password"></label>
      <label class="field"><span>รหัสผ่านใหม่ (อย่างน้อย 8 ตัว)</span><input name="new_password" type="password" minlength="8" required autocomplete="new-password"></label>
      <label class="field"><span>ยืนยันรหัสผ่านใหม่</span><input name="confirm" type="password" minlength="8" required autocomplete="new-password"></label>
      <button class="btn primary block" type="submit">เปลี่ยนรหัสผ่าน</button></form>
    <p class="hint" style="text-align:center">ลิงก์ร้าน: ${esc(location.origin)}/t/${esc(SLUG)}/</p>`;
}

// ------------------------------------------------------------------ subscription & billing
const daysLeft = (utc) => (utc ? Math.ceil((new Date(utc.replace(' ', 'T') + 'Z') - Date.now()) / 86400e3) : 0);
function subText(sub = S.sub) {
  if (!sub) return '';
  if (sub.state === 'trial') return `ทดลองใช้ เหลือ ${daysLeft(sub.until)} วัน (ถึง ${thDateTime(sub.until).replace(/ \d\d:\d\d น\.$/, '')})`;
  if (sub.state === 'active') return `ใช้งานได้ถึง ${thDateTime(sub.until).replace(/ \d\d:\d\d น\.$/, '')}`;
  return 'หมดอายุแล้ว';
}
function subBanner() {
  const sub = S.sub; if (!sub || sub.state === 'expired') return '';
  const left = daysLeft(sub.until);
  if (sub.state === 'active' && left > 7) return '';
  const msg = sub.state === 'trial' ? `ช่วงทดลองใช้เหลืออีก ${left} วัน` : `แพ็กเกจจะหมดอายุในอีก ${left} วัน`;
  return `<div class="card banner"><div style="flex:1"><b>${msg}</b><div class="hint">${isOwner() ? 'ชำระผ่าน TrueMoney เพื่อใช้งานต่อเนื่อง ข้อมูลร้านอยู่ครบ' : 'แจ้งเจ้าของร้านเพื่อต่ออายุ'}</div></div>
    ${isOwner() ? '<a class="btn primary sm" href="#billing">ต่ออายุ</a>' : ''}</div>`;
}
const PAY_STATUS = { pending: ['รอชำระ', 'warn'], successful: ['สำเร็จ', 'ok'], failed: ['ไม่สำเร็จ', 'bad'], expired: ['หมดเวลา', 'muted'] };

async function pageBilling() {
  const expired = S.sub?.state === 'expired';
  if (!isOwner()) {
    if (!expired) { location.hash = '#home'; return ''; }
    return `<div class="login"><div class="card">${logoImg(64)}<h1>${esc(S.shop.name)}</h1>
      <div class="error">ร้านนี้หมดอายุการใช้งาน กรุณาติดต่อเจ้าของร้านเพื่อต่ออายุ</div>
      <button class="btn block" onclick="logout()">ออกจากระบบ</button></div></div>`;
  }
  const q = qs();
  if (q.pay) return pagePaymentResult(Number(q.pay));
  if (q.qr) return pageQrPay(Number(q.qr));
  const d = await api('GET', '/billing');
  S.sub = d.subscription;
  const st = d.subscription;
  after(() => {
    document.querySelectorAll('[data-plan]').forEach((b) => (b.onclick = () => checkout(b.dataset.plan, b)));
    document.querySelectorAll('[data-qrplan]').forEach((b) => (b.onclick = () => qrCheckout(b.dataset.qrplan, b)));
  });
  return `${head('แพ็กเกจและการชำระเงิน', S.shop.name, expired ? '' : '#more', expired ? logoImg(44) : '')}
    <div class="card ${expired ? '' : 'banner-ok'}">
      <h2>สถานะร้าน ${st.state === 'trial' ? '<span class="chip warn">ทดลองใช้</span>' : st.state === 'active' ? '<span class="chip ok">ใช้งานอยู่</span>' : '<span class="chip bad">หมดอายุ</span>'}</h2>
      <p style="margin:0">${expired
        ? 'ช่วงทดลองใช้หรือแพ็กเกจหมดแล้ว ข้อมูลร้านทั้งหมดยังเก็บไว้ครบ ชำระเงินแล้วใช้งานต่อได้ทันที'
        : subText(st)}</p>
      ${st.state === 'trial' ? '<p class="hint" style="margin:6px 0 0">ชำระระหว่างทดลองใช้ได้ วันใช้งานจะต่อจากวันที่หมดช่วงทดลอง ไม่เสียวันฟรี</p>' : ''}
      ${st.state === 'active' ? '<p class="hint" style="margin:6px 0 0">ต่ออายุล่วงหน้าได้ วันใช้งานจะต่อจากวันหมดอายุเดิม</p>' : ''}
    </div>
    ${d.checkout_enabled || d.qr_enabled ? '' : '<div class="error">ยังไม่เปิดรับชำระเงินออนไลน์ กรุณาติดต่อผู้ให้บริการ</div>'}
    <div class="plans">${d.plans.map((p) => `<div class="card plan">
      <b>${esc(p.name)}</b><div class="price">${money(p.price)} <small>บาท</small></div>
      <div class="hint">ใช้งาน ${p.days} วัน${p.days >= 60 ? ` · เฉลี่ย ${money(Math.round(p.price / (p.days / 30)))} บาท/เดือน` : ''}</div>
      ${d.qr_enabled ? `<button class="btn primary block tm" data-qrplan="${esc(p.code)}">สแกนจ่าย QR (ทุกธนาคาร / TrueMoney)</button>` : ''}
      ${d.checkout_enabled ? `<button class="btn block ${d.qr_enabled ? '' : 'primary tm'}" style="margin-top:8px" data-plan="${esc(p.code)}">จ่ายผ่านแอป TrueMoney</button>` : ''}</div>`).join('')}</div>
    <p class="hint">${d.qr_enabled ? 'สแกนจ่าย QR: สแกนด้วยแอปธนาคารหรือ TrueMoney แล้วอัปโหลดสลิป ระบบตรวจและต่ออายุให้ทันที' : ''}
      ${d.checkout_enabled ? 'จ่ายผ่านแอป TrueMoney: ระบบพาไปแอป TrueMoney แล้วกลับมาที่หน้านี้อัตโนมัติ' : ''}</p>
    ${d.payments.length ? `<div class="card"><h2>ประวัติการชำระเงิน</h2><table class="t"><tbody>${d.payments.map((p) => `<tr>
      <td>${esc(p.plan_name)}<div class="hint">${thDateTime(p.created_at)}${p.provider === 'manual' ? ' · บันทึกโดยผู้ให้บริการ' : ''}${p.period_end ? ` · ถึง ${thDate(p.period_end.slice(0, 10))}` : ''}</div></td>
      <td class="n">${money(p.amount)}</td><td class="n">${payChip(p)}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${expired ? '<button class="btn block" onclick="logout()">ออกจากระบบ</button>' : ''}`;
}
const payChip = (p) => (p.status === 'pending' && p.slip_status === 'review'
  ? '<span class="chip warn">รอตรวจสลิป</span>'
  : `<span class="chip ${PAY_STATUS[p.status][1]}">${PAY_STATUS[p.status][0]}</span>`);

async function qrCheckout(plan, btn) {
  btn.disabled = true;
  try { const r = await api('POST', '/billing/checkout', { plan_code: plan, method: 'qr' }); location.hash = `#billing?qr=${r.payment_id}`; }
  catch (e) { toast(e.message, true); btn.disabled = false; }
}

async function pageQrPay(id) {
  const d = await api('GET', '/billing');
  const p = d.payments.find((x) => x.id === id);
  if (!p) throw new Error('ไม่พบรายการชำระเงิน');
  if (p.status !== 'pending') { location.hash = `#billing?pay=${id}`; return ''; }
  const src = `/api/t/${SLUG}/billing/payments/${id}/qr.svg`;
  after(() => {
    const input = document.getElementById('slip');
    if (input) input.onchange = () => uploadSlip(id, input);
  });
  const review = p.slip_status === 'review';
  return `${head('สแกนจ่าย QR', `${p.plan_name} · ${money(p.amount)} บาท`, '#billing')}
    ${review ? `<div class="card banner"><div><b>ได้รับสลิปแล้ว รอผู้ให้บริการตรวจสอบ</b><div class="hint">${esc(p.slip_note || '')} · ถ้าส่งสลิปผิดใบ อัปโหลดใหม่ได้</div></div></div>` : ''}
    <div class="card qrcard">
      <div class="qrhead">THAI QR PAYMENT · พร้อมเพย์</div>
      <img src="${src}" alt="QR ชำระเงิน ${money(p.amount)} บาท" class="qrimg">
      <div class="price">${money(p.amount)} <small>บาท</small></div>
      <div class="hint">ผู้รับเงิน: <b>${esc(d.qr_name || '-')}</b></div>
      <a class="btn sm" style="margin-top:8px" href="${src}" download="qr-${id}.svg">บันทึกรูป QR</a>
    </div>
    <div class="card"><h2>ขั้นตอน</h2>
      <ol class="steps"><li>เปิดแอปธนาคารหรือ TrueMoney แล้วสแกน QR (หรือบันทึกรูปแล้วเลือกจากอัลบั้ม)</li>
        <li>ตรวจว่าชื่อผู้รับและยอด <b>${money(p.amount)} บาท</b> ถูกต้อง แล้วยืนยันการโอน</li>
        <li>อัปโหลดสลิปที่นี่ ระบบจะตรวจและต่ออายุให้ทันที</li></ol>
      <label class="btn primary block" style="margin-top:6px">${review ? 'อัปโหลดสลิปใหม่' : 'อัปโหลดสลิป'}<input type="file" id="slip" accept="image/*" hidden></label>
      <div id="slipmsg" class="hint" style="margin-top:8px;text-align:center"></div>
    </div>
    <p class="hint">ใช้สลิปได้ครั้งเดียว และต้องเป็นสลิปที่โอนหลังจากเริ่มรายการนี้</p>`;
}

async function uploadSlip(id, input) {
  const f = input.files[0]; if (!f) return;
  const msg = document.getElementById('slipmsg');
  msg.textContent = 'กำลังตรวจสลิป…';
  try {
    const blob = await resizeImage(f, 1600, 1_400_000, ['image/jpeg', 'image/webp', 'image/png']);
    const res = await fetch(`/api/t/${SLUG}/billing/payments/${id}/slip`, { method: 'POST', headers: { 'content-type': blob.type }, body: blob, credentials: 'same-origin' });
    const d = await res.json();
    if (!d.ok) throw new Error(d.error);
    if (d.result === 'paid') { toast('ชำระเงินสำเร็จ'); location.hash = `#billing?pay=${id}`; return; }
    if (d.result === 'review') { toast(d.message); route(); return; }
    msg.innerHTML = `<span style="color:var(--bad)">${esc(d.message)}</span> — กรุณาเริ่มชำระใหม่จากหน้าแพ็กเกจ`;
  } catch (e) { msg.innerHTML = `<span style="color:var(--bad)">${esc(e.message)}</span>`; }
  input.value = '';
}

async function checkout(plan, btn) {
  btn.disabled = true; btn.textContent = 'กำลังเปิด TrueMoney…';
  try {
    const r = await api('POST', '/billing/checkout', { plan_code: plan });
    location.href = r.authorize_uri;
  } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = 'ชำระด้วย TrueMoney'; }
}

async function pagePaymentResult(id) {
  let r;
  for (let i = 0; i < 10; i++) {
    r = await api('GET', `/billing/payments/${id}`);
    if (r.payment.status !== 'pending') break;
    if (i === 0) $app.innerHTML = '<div class="boot">กำลังตรวจสอบการชำระเงิน…</div>';
    await new Promise((res) => setTimeout(res, 2000));
  }
  S.sub = r.subscription;
  const p = r.payment;
  const ok = p.status === 'successful';
  const pending = p.status === 'pending';
  if (pending && p.slip_status === 'review') { location.hash = `#billing?qr=${p.id}`; return ''; }
  return `<div class="login"><div class="card" style="text-align:center">
    <div style="font-size:48px">${ok ? '✅' : pending ? '⏳' : '❌'}</div>
    <h1 style="font-size:22px">${ok ? 'ชำระเงินสำเร็จ' : pending ? 'ยังไม่ได้รับยืนยันการชำระ' : 'ชำระเงินไม่สำเร็จ'}</h1>
    <p>${esc(p.plan_name)} · ${money(p.amount)} บาท</p>
    ${ok ? `<p class="hint">ใช้งานได้ถึง ${thDateTime(r.subscription.until)}</p>` : ''}
    ${pending ? '<p class="hint">ถ้าชำระในแอป TrueMoney แล้ว ระบบจะอัปเดตให้ภายในไม่กี่นาที กดตรวจสอบอีกครั้งได้</p>' : ''}
    ${!ok && !pending && p.failure_message ? `<p class="hint">${esc(p.failure_message)}</p>` : ''}
    <div class="actions" style="margin-top:14px">
      ${pending ? `<button class="btn" onclick="route()">ตรวจสอบอีกครั้ง</button>` : ''}
      ${ok ? '<a class="btn primary" href="#home">เข้าใช้งานร้าน</a>' : '<a class="btn primary" href="#billing">กลับไปหน้าแพ็กเกจ</a>'}
    </div></div></div>`;
}

// ------------------------------------------------------------------ theme editor
function themeEditor() {
  const t = S.shop.theme || {};
  return `<div id="themef" class="card"><h2>หน้าตาร้าน</h2>
    <p class="hint" style="margin-top:-4px">เปลี่ยนแล้วเห็นผลทันที กด "บันทึกหน้าตาร้าน" เพื่อใช้กับทุกคนในร้าน</p>
    <div class="field"><span>ธีม</span><div class="themes">${Object.entries(THEMES).map(([k, p]) => `
      <button type="button" class="theme-opt ${k === (t.preset || 'rose') ? 'on' : ''}" data-preset="${k}">
        <div class="sw"><i style="background:${p.bg}"></i><i style="background:${p.card}"></i><i style="background:${p.brand}"></i></div>
        <b>${p.name}</b><small>${p.desc}</small></button>`).join('')}</div></div>
    <div class="field"><span>สีหลักของร้าน</span>
      <div class="colorrow"><button type="button" data-accent="" title="ใช้สีของธีม" style="background:conic-gradient(#7a3e48,#1f6fa8,#4f7a4a,#9a7428,#7a3e48)"></button>
        ${ACCENTS.map((c) => `<button type="button" data-accent="${c}" style="background:${c}" title="${c}"></button>`).join('')}
        <input type="color" data-custom value="${t.brand || (THEMES[t.preset] || THEMES.rose).brand}" title="เลือกสีเอง"></div>
      <div class="hint">ปุ่มแรก = ใช้สีของธีม · ช่องสุดท้าย = เลือกสีเอง (เช่น สีโลโก้ร้าน)</div></div>
    <div class="grid2">
      <label class="field"><span>ฟอนต์</span><select data-font>${FONTS.map((f) => `<option ${f === (t.font || FONTS[0]) ? 'selected' : ''}>${f}</option>`).join('')}</select></label>
      <div class="field"><span>มุมปุ่มและการ์ด</span><div class="seg" style="margin:0">${Object.entries(CORNERS).map(([k, [l]]) => `<button type="button" data-corner="${k}" class="${k === (t.corners || 'round') ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    </div>
    <div class="preview"><div class="stats" style="margin-bottom:10px"><div class="stat hero"><span>ตัวอย่าง ยอดขายวันนี้</span><b>12,450</b><span>18 บิล</span></div>
      <div class="stat"><span>ลูกค้าวันนี้</span><b>16</b><span>คน</span></div></div>
      <div class="actions"><button type="button" class="btn primary">ปุ่มหลัก</button><button type="button" class="btn">ปุ่มรอง</button></div>
      <p style="margin:10px 0 0">สวัสดีค่ะ ยินดีต้อนรับสู่ ${esc(S.shop.name)} <span class="chip">ยืนยันแล้ว</span> <span class="chip ok">ชำระแล้ว</span></p></div>
    <div class="actions" style="margin-top:12px"><button type="button" class="btn" data-reset>ยกเลิกการเปลี่ยน</button><button type="button" class="btn primary" data-save>บันทึกหน้าตาร้าน</button></div>
  </div>`;
}
function mountThemeEditor(box) {
  const saved = { ...(S.shop.theme || {}) };
  const draft = { preset: 'rose', brand: '', font: FONTS[0], corners: 'round', ...saved };
  const preview = () => applyTheme(draft);
  box.querySelectorAll('[data-preset]').forEach((b) => (b.onclick = () => {
    draft.preset = b.dataset.preset; draft.brand = '';
    box.querySelectorAll('[data-preset]').forEach((x) => x.classList.toggle('on', x === b));
    box.querySelector('[data-custom]').value = THEMES[draft.preset].brand; markAccent(); preview();
  }));
  const markAccent = () => box.querySelectorAll('[data-accent]').forEach((x) => x.classList.toggle('on', x.dataset.accent === (draft.brand || '')));
  box.querySelectorAll('[data-accent]').forEach((b) => (b.onclick = () => { draft.brand = b.dataset.accent; markAccent(); preview(); }));
  box.querySelector('[data-custom]').oninput = (e) => { draft.brand = e.target.value.toLowerCase(); markAccent(); preview(); };
  box.querySelector('[data-font]').onchange = (e) => { draft.font = e.target.value; preview(); };
  box.querySelectorAll('[data-corner]').forEach((b) => (b.onclick = () => { draft.corners = b.dataset.corner; box.querySelectorAll('[data-corner]').forEach((x) => x.classList.toggle('on', x === b)); preview(); }));
  box.querySelector('[data-reset]').onclick = () => { applyTheme(saved); route(); };
  box.querySelector('[data-save]').onclick = async (e) => {
    e.target.disabled = true;
    try { const r = await api('PUT', '/theme', draft); S.shop.theme = r.theme; applyTheme(r.theme); toast('บันทึกหน้าตาร้านแล้ว'); ensureShopIcon(); }
    catch (ex) { toast(ex.message, true); } finally { e.target.disabled = false; }
  };
  markAccent();
}
// leaving settings without saving puts the saved theme back
window.addEventListener('hashchange', () => { if (MODE === 'shop' && S.shop && !location.hash.startsWith('#settings')) applyTheme(S.shop.theme); });

// ------------------------------------------------------------------ logo upload
function resizeImage(file, max = 512, maxBytes = 300 * 1024, types = ['image/webp', 'image/png', 'image/jpeg']) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg|webp|heic|heif)$/.test(file.type) && file.type) return reject(new Error('รองรับเฉพาะไฟล์ PNG, JPG หรือ WebP'));
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d'); ctx.imageSmoothingQuality = 'high'; ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(img.src);
      const tryType = (types) => {
        const t = types.shift();
        cv.toBlob((b) => {
          if (b && b.type === t && b.size <= maxBytes) resolve(b);
          else if (types.length) tryType(types);
          else reject(new Error('รูปใหญ่เกินไป กรุณาใช้รูปที่เล็กลง'));
        }, t, 0.88);
      };
      tryType([...types]);
    };
    img.onerror = () => reject(new Error('เปิดไฟล์รูปไม่ได้'));
    img.src = URL.createObjectURL(file);
  });
}
function mountLogoForm(box) {
  const input = box.querySelector('[data-file]');
  input.onchange = async () => {
    const f = input.files[0]; if (!f) return;
    try {
      const blob = await resizeImage(f);
      const res = await fetch(`/api/t/${SLUG}/logo`, { method: 'PUT', headers: { 'content-type': blob.type }, body: blob, credentials: 'same-origin' });
      const d = await res.json();
      if (!d.ok) throw new Error(d.error);
      S.shop.logo_version = d.logo_version; applyBranding(S.shop); toast('อัปเดตโลโก้แล้ว'); route(); ensureShopIcon();
    } catch (e) { toast(e.message, true); }
  };
  const del = box.querySelector('[data-del]');
  if (del) del.onclick = async () => {
    if (!confirm('ลบโลโก้ร้าน?')) return;
    try { await api('DELETE', '/logo'); S.shop.logo_version = 0; applyBranding(S.shop); toast('ลบโลโก้แล้ว'); route(); ensureShopIcon(); } catch (e) { toast(e.message, true); }
  };
}

// ------------------------------------------------------------------ inventory
// Stock is kept in base units (ml, g, pieces); pack_size = base units per purchase unit.
const KIND = { retail: 'สินค้าขาย', supply: 'ของใช้ในร้าน' };
const MOVE = { open: 'ยอดตั้งต้น', receive: 'รับเข้า', use: 'เบิกใช้', adjust: 'ปรับยอด', sale: 'ขาย', sale_cancel: 'คืนสต็อก (ยกเลิกบิล)' };
const moveLabel = (m) => (m.type === 'use' && m.source === 'service' ? 'ใช้กับบริการ' : m.source === 'count' ? 'นับสต็อก' : MOVE[m.type] || m.type);
const baseUnit = (p) => (p.pack_size > 1 && p.base_unit ? p.base_unit : p.unit);
const packsOf = (p) => Math.floor((p.stock || 0) / (p.pack_size || 1));
const num = (n) => Number(n || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 });
function fmtQty(p, base) {
  const ps = p.pack_size || 1;
  if (ps <= 1) return `${num(base)} ${p.unit}`;
  const neg = base < 0; const a = Math.abs(base);
  const packs = Math.floor(a / ps), rem = a % ps;
  const txt = packs && rem ? `${num(packs)} ${p.unit} ${num(rem)} ${p.base_unit}` : packs ? `${num(packs)} ${p.unit}` : `${num(rem)} ${p.base_unit}`;
  return (neg ? '−' : '') + txt;
}
const fmtStock = (p) => fmtQty(p, p.stock || 0);
const isLow = (p) => p.stock <= p.reorder_level * (p.pack_size || 1);
const stockChip = (p) => `<span class="chip ${p.stock === 0 ? 'bad' : isLow(p) ? 'warn' : 'ok'}">${esc(fmtStock(p))}</span>`;
// two boxes (packs + base units) for anything bought in packs but used in parts
function qtyInputs(p, name, base = null, required = true) {
  const ps = p.pack_size || 1;
  if (ps <= 1) return `<input name="${name}" type="number" min="0" inputmode="numeric" ${required ? 'required' : ''} value="${base ?? ''}" placeholder="${esc(p.unit)}">`;
  const packs = base === null ? '' : Math.floor(base / ps), rem = base === null ? '' : base % ps;
  return `<div class="grid2" data-qty="${name}"><label style="display:flex;gap:6px;align-items:center"><input type="number" min="0" inputmode="numeric" data-packs value="${packs}" placeholder="0"><span class="hint">${esc(p.unit)}</span></label>
    <label style="display:flex;gap:6px;align-items:center"><input type="number" min="0" max="${ps - 1}" inputmode="numeric" data-rem value="${rem}" placeholder="0"><span class="hint">${esc(p.base_unit)}</span></label></div>`;
}
function readQty(root, p, name) {
  const ps = p.pack_size || 1;
  if (ps <= 1) { const v = root.querySelector(`[name="${name}"]`).value; return v === '' ? null : Number(v); }
  const box = root.querySelector(`[data-qty="${name}"]`);
  const a = box.querySelector('[data-packs]').value, b = box.querySelector('[data-rem]').value;
  if (a === '' && b === '') return null;
  return (Number(a) || 0) * ps + (Number(b) || 0);
}

async function pageStock() {
  const q = qs();
  const f = q.f || 'all';
  const params = new URLSearchParams();
  if (f === 'retail' || f === 'supply') params.set('kind', f);
  if (f === 'low') params.set('low', '1');
  if (q.q) params.set('q', q.q);
  if (isOwner()) params.set('all', '1');
  const d = await api('GET', `/products?${params}`);
  window._prods = d.products;
  after(() => {
    document.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => (location.hash = `#stock?f=${b.dataset.f}`)));
    const i = document.getElementById('pq');
    i.addEventListener('keydown', (e) => { if (e.key === 'Enter') location.hash = `#stock?f=${f}&q=${encodeURIComponent(i.value.trim())}`; });
  });
  return `${head('สต็อกสินค้า', `${d.summary.items} รายการ · มูลค่าทุน ${money(d.summary.stock_value)} บาท`, '#more')}
    ${d.open_count_id ? `<div class="card banner"><div style="flex:1"><b>กำลังนับสต็อก (รอบ #${d.open_count_id})</b><div class="hint">กรอกจำนวนที่นับได้ต่อ แล้วให้เจ้าของร้านกดปิดรอบ</div></div><a class="btn primary sm" href="#stock-count/${d.open_count_id}">ไปนับต่อ</a></div>` : ''}
    <div class="actions" style="margin-bottom:12px">
      <a class="btn" href="#stock-count">นับสต็อก</a>
      ${isOwner() ? '<a class="btn" href="#stock-report">รายงานสต็อก</a>' : ''}
      ${isOwner() ? '<button class="btn primary" onclick="productForm()">+ เพิ่มสินค้า</button>' : ''}
    </div>
    <div class="stats">
      <div class="stat"><span>รายการทั้งหมด</span><b>${d.summary.items}</b></div>
      <div class="stat" style="cursor:pointer" onclick="location.hash='#stock?f=low'"><span>ใกล้หมด / หมด</span><b style="color:${d.summary.low ? 'var(--warn)' : 'inherit'}">${d.summary.low}</b></div>
    </div>
    <div class="seg">${[['all', 'ทั้งหมด'], ['retail', 'สินค้าขาย'], ['supply', 'ของใช้ในร้าน'], ['low', 'ใกล้หมด']].map(([k, v]) => `<button data-f="${k}" class="${k === f ? 'on' : ''}">${v}</button>`).join('')}</div>
    <input id="pq" class="search" type="search" placeholder="ค้นหาชื่อ รหัส หรือแบรนด์ แล้วกด Enter" value="${esc(q.q || '')}">
    ${d.products.length ? `<div class="list">${d.products.map((p) => `<div class="row" onclick="productSheet(${p.id})">
      <div class="main"><div class="title">${esc(p.name)} ${p.active ? '' : '<span class="chip muted">ปิดใช้</span>'}</div>
      <div class="meta">${KIND[p.kind]}${p.brand ? ' · ' + esc(p.brand) : ''}${p.pack_size > 1 ? ` · 1 ${esc(p.unit)} = ${num(p.pack_size)} ${esc(p.base_unit)}` : ''}${p.kind === 'retail' ? ` · ขาย ${money(p.price)} ฿` : ''}</div></div>
      ${stockChip(p)}</div>`).join('')}</div>` : `<div class="empty">${f === 'low' ? 'ไม่มีสินค้าใกล้หมด 🎉' : 'ยังไม่มีสินค้า'}</div>`}`;
}

async function productSheet(id) {
  const { product: p, movements, used_in } = await api('GET', `/products/${id}`);
  window._prod = p;
  openSheet(`<h3>${esc(p.name)}</h3>
    <div class="stats">
      <div class="stat hero"><span>คงเหลือ</span><b style="font-size:20px">${esc(fmtStock(p))}</b><span>สั่งเมื่อเหลือ ${p.reorder_level} ${esc(p.unit)}</span></div>
      <div class="stat"><span>${p.kind === 'retail' ? 'ราคาขาย / ทุน' : 'ราคาทุน'} ต่อ${esc(p.unit)}</span><b style="font-size:18px">${p.kind === 'retail' ? `${money(p.price)} / ` : ''}${money(p.cost)}</b>
        <span>${p.pack_size > 1 ? `1 ${esc(p.unit)} = ${num(p.pack_size)} ${esc(p.base_unit)} (${(p.cost / p.pack_size).toFixed(2)} ฿/${esc(p.base_unit)})` : KIND[p.kind]}</span></div>
    </div>
    <div class="actions">
      <button class="btn primary" data-mv="receive">+ รับเข้า</button>
      <button class="btn" data-mv="use">− เบิกใช้</button>
      ${isOwner() ? '<button class="btn" data-mv="adjust">ปรับยอดนับจริง</button>' : ''}
    </div>
    ${isOwner() ? '<button class="btn block" style="margin-top:8px" onclick="productForm(window._prod)">แก้ไขข้อมูลสินค้า</button>' : ''}
    ${used_in.length ? `<p class="hint" style="margin-top:12px">ใช้ในบริการ: ${used_in.map((u) => `${esc(u.name)} (${num(u.qty)} ${esc(baseUnit(p))})`).join(', ')}</p>` : ''}
    <h3 style="margin-top:18px">ความเคลื่อนไหว</h3>
    ${movements.length ? `<table class="t"><tbody>${movements.map((m) => `<tr><td>${moveLabel(m)}${m.sale_number ? ` <span class="hint">${esc(m.sale_number)}</span>` : ''}
      <div class="hint">${thDateTime(m.created_at)} · ${esc(m.by_name || '')}${m.note ? ' · ' + esc(m.note) : ''}</div></td>
      <td class="n" style="color:${m.qty > 0 ? 'var(--ok)' : m.qty < 0 ? 'var(--bad)' : 'var(--muted)'}">${m.qty > 0 ? '+' : ''}${esc(fmtQty(p, m.qty))}</td><td class="n">${m.balance === null ? '' : esc(fmtQty(p, m.balance))}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">ยังไม่มีรายการ</div>'}`,
  (panel) => panel.querySelectorAll('[data-mv]').forEach((b) => (b.onclick = () => stockMoveForm(p, b.dataset.mv))));
}

function stockMoveForm(p, type) {
  const title = { receive: 'รับสินค้าเข้า', use: 'เบิกใช้ในร้าน', adjust: 'ปรับยอดตามที่นับได้จริง' }[type];
  const split = p.pack_size > 1;
  openSheet(`<h3>${title}</h3><p class="hint">${esc(p.name)} · คงเหลือในระบบ ${esc(fmtStock(p))}</p><form>
    ${type === 'adjust' ? `<div class="field"><span>จำนวนที่นับได้จริง <b>*</b></span>${qtyInputs(p, 'counted')}</div>`
      : type === 'receive' ? `<label class="field"><span>จำนวน (${esc(p.unit)}) <b>*</b></span><input name="qty" type="number" min="1" required inputmode="numeric"></label>`
      : `${split ? `<div class="seg" data-u><button type="button" data-unit="base" class="on">เป็น ${esc(p.base_unit)}</button><button type="button" data-unit="pack">เป็น ${esc(p.unit)}</button></div>` : ''}
         <label class="field"><span>จำนวน <b>*</b></span><input name="qty" type="number" min="1" required inputmode="numeric"></label>`}
    ${type === 'receive' ? `<label class="field"><span>ราคาทุนต่อ${esc(p.unit)} (ถ้าเปลี่ยน)</span><input name="unit_cost" type="number" min="0" inputmode="numeric" placeholder="${p.cost}"></label>` : ''}
    <label class="field"><span>${type === 'adjust' ? 'เหตุผล <b>*</b>' : 'หมายเหตุ'}</span><input name="note" maxlength="300" ${type === 'adjust' ? 'required' : ''}
      placeholder="${type === 'receive' ? 'เลขที่ใบส่งของ / ผู้ขาย' : type === 'use' ? 'ใช้กับลูกค้า / งานอะไร' : 'เช่น ของเสีย, ทำหก'}"></label>
    <div class="actions"><button type="button" class="btn" onclick="productSheet(${p.id})">ย้อนกลับ</button><button class="btn primary" type="submit">บันทึก</button></div></form>`,
  (panel) => {
    const f = panel.querySelector('form');
    let unit = split ? 'base' : 'pack';
    f.querySelectorAll('[data-unit]').forEach((b) => (b.onclick = () => { unit = b.dataset.unit; f.querySelectorAll('[data-unit]').forEach((x) => x.classList.toggle('on', x === b)); }));
    bindSubmit(f, async (d) => {
      const body = { ...d, type, unit };
      if (type === 'adjust') { body.counted = readQty(f, p, 'counted'); if (body.counted === null) throw new Error('กรุณากรอกจำนวนที่นับได้'); }
      const r = await api('POST', `/products/${p.id}/stock`, body);
      toast(`บันทึกแล้ว คงเหลือ ${fmtQty(p, r.stock)}`);
      if (location.hash.startsWith('#stock') || location.hash.startsWith('#home') || !location.hash) route(); else closeSheet();
    });
  });
}

function productForm(p = null) {
  openSheet(`<h3>${p ? 'แก้ไขสินค้า' : 'เพิ่มสินค้า'}</h3><form>
    <div class="seg" data-kind><button type="button" data-v="retail">สินค้าขาย</button><button type="button" data-v="supply">ของใช้ในร้าน</button></div>
    <input type="hidden" name="kind" value="${p?.kind || 'retail'}">
    <label class="field"><span>ชื่อสินค้า <b>*</b></span><input name="name" required maxlength="120" value="${esc(p?.name || '')}"></label>
    <div class="grid2"><label class="field"><span>แบรนด์</span><input name="brand" maxlength="60" value="${esc(p?.brand || '')}"></label>
      <label class="field"><span>รหัสสินค้า / บาร์โค้ด</span><input name="sku" maxlength="40" value="${esc(p?.sku || '')}"></label></div>
    <div class="grid2"><label class="field"><span>หมวดหมู่</span><input name="category" maxlength="60" value="${esc(p?.category || '')}" placeholder="เช่น แชมพู, สีย้อม"></label>
      <label class="field"><span>หน่วยที่ซื้อ/ขาย</span><input name="unit" maxlength="20" value="${esc(p?.unit || 'ชิ้น')}" placeholder="ขวด, หลอด, กล่อง"></label></div>
    <div class="checks"><label><input type="checkbox" data-split ${p?.pack_size > 1 ? 'checked' : ''}> แบ่งใช้เป็นหน่วยย่อย (เช่น 1 ขวด = 1000 ml)</label></div>
    <div class="grid2" data-splitbox style="margin-top:8px">
      <label class="field"><span>1 หน่วย มีกี่หน่วยย่อย</span><input name="pack_size" type="number" min="2" inputmode="numeric" value="${p?.pack_size > 1 ? p.pack_size : ''}" placeholder="1000"></label>
      <label class="field"><span>หน่วยย่อย</span><input name="base_unit" maxlength="20" value="${esc(p?.base_unit || '')}" placeholder="ml, g, แผ่น"></label></div>
    <div class="grid2"><label class="field"><span>ราคาทุนต่อหน่วย (บาท)</span><input name="cost" type="number" min="0" inputmode="numeric" value="${p?.cost ?? 0}"></label>
      <label class="field" data-price><span>ราคาขาย (บาท) <b>*</b></span><input name="price" type="number" min="0" inputmode="numeric" value="${p?.price ?? ''}"></label></div>
    <div class="grid2"><label class="field"><span>แจ้งเตือนเมื่อเหลือ ≤ (หน่วย)</span><input name="reorder_level" type="number" min="0" inputmode="numeric" value="${p?.reorder_level ?? 0}"></label>
      ${p ? '' : '<label class="field"><span>จำนวนตั้งต้น (หน่วย)</span><input name="opening_stock" type="number" min="0" inputmode="numeric" value="0"></label>'}</div>
    ${p ? `<div class="checks"><label><input type="checkbox" name="active" ${p.active ? 'checked' : ''}> ใช้งานอยู่</label></div><p class="hint">แก้จำนวนคงเหลือได้ที่ "ปรับยอดนับจริง" หรือ "นับสต็อก" เพื่อให้มีประวัติ${p.pack_size > 1 ? ' · ถ้าเปลี่ยนขนาดบรรจุ ระบบจะคงจำนวนหน่วยเดิม และปรับสูตรบริการให้' : ''}</p>` : ''}
    <div class="actions" style="margin-top:12px"><button type="button" class="btn" onclick="closeSheet()">ยกเลิก</button><button class="btn primary" type="submit">บันทึก</button></div></form>`,
  (panel) => {
    const f = panel.querySelector('form');
    const setKind = (k) => { f.kind.value = k; f.querySelectorAll('[data-v]').forEach((b) => b.classList.toggle('on', b.dataset.v === k)); f.querySelector('[data-price]').hidden = k !== 'retail'; f.price.required = k === 'retail'; };
    f.querySelectorAll('[data-v]').forEach((b) => (b.onclick = () => setKind(b.dataset.v)));
    setKind(f.kind.value);
    const sp = f.querySelector('[data-split]');
    const setSplit = () => { f.querySelector('[data-splitbox]').hidden = !sp.checked; f.pack_size.required = sp.checked; f.base_unit.required = sp.checked; };
    sp.onchange = setSplit; setSplit();
    bindSubmit(f, async (d) => {
      const body = { ...d, active: p ? !!f.active.checked : true };
      if (!sp.checked) { body.pack_size = 1; body.base_unit = ''; }
      if (p && p.pack_size !== Number(body.pack_size) && p.stock && !confirm(`เปลี่ยนขนาดบรรจุจาก ${p.pack_size} เป็น ${body.pack_size}? ระบบจะคงจำนวน ${p.unit} เดิมไว้`)) return;
      if (p) await api('PUT', `/products/${p.id}`, body); else await api('POST', '/products', body);
      closeSheet(); toast('บันทึกสินค้าแล้ว'); if (location.hash.startsWith('#stock')) route(); else location.hash = '#stock';
    });
  });
}

// ---------- stock counts
const SCOPE = { all: 'ทุกรายการ', retail: 'สินค้าขาย', supply: 'ของใช้ในร้าน' };
async function pageCounts() {
  const { counts } = await api('GET', '/stock-counts');
  const open = counts.find((k) => k.status === 'open');
  after(() => document.querySelectorAll('[data-start]').forEach((b) => (b.onclick = async () => {
    try { const r = await api('POST', '/stock-counts', { scope: b.dataset.start }); location.hash = `#stock-count/${r.id}`; } catch (e) { toast(e.message, true); }
  })));
  return `${head('นับสต็อก', 'นับของจริงแล้วให้ระบบปรับยอดและสรุปของขาด/เกิน', '#stock')}
    ${open ? `<div class="card banner"><div style="flex:1"><b>รอบ #${open.id} กำลังนับ</b><div class="hint">${SCOPE[open.scope]} · ${open.items} รายการ · เริ่ม ${thDateTime(open.created_at)}</div></div><a class="btn primary sm" href="#stock-count/${open.id}">นับต่อ</a></div>`
      : isOwner() ? `<div class="card"><h2>เริ่มนับรอบใหม่</h2><p class="hint" style="margin-top:-4px">ควรนับตอนร้านปิดหรือไม่มีการขาย ระบบจะเทียบกับยอดในระบบตอนกดปิดรอบ</p>
        <div class="actions">${Object.entries(SCOPE).map(([k, v]) => `<button class="btn ${k === 'all' ? 'primary' : ''}" data-start="${k}">${v}</button>`).join('')}</div></div>`
      : '<div class="empty">ยังไม่มีรอบนับที่เปิดอยู่ ให้เจ้าของร้านเริ่มรอบนับ</div>'}
    <div class="card"><h2>ประวัติการนับ</h2>${counts.filter((k) => k.status !== 'open').length ? `<table class="t"><tbody>${counts.filter((k) => k.status !== 'open').map((k) => `<tr style="cursor:pointer" onclick="location.hash='#stock-count/${k.id}'">
      <td>#${k.id} ${SCOPE[k.scope]}<div class="hint">${thDateTime(k.finished_at)} · ${esc(k.by_name || '')}</div></td>
      <td class="n">${k.status === 'done' ? `${k.items_counted} รายการ` : '<span class="chip muted">ยกเลิก</span>'}</td>
      <td class="n" style="color:${k.variance_value < 0 ? 'var(--bad)' : k.variance_value > 0 ? 'var(--ok)' : 'inherit'}">${k.status === 'done' ? (k.variance_value > 0 ? '+' : '') + money(Math.round(k.variance_value)) + ' ฿' : ''}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">ยังไม่เคยนับ</div>'}</div>`;
}

async function pageCount(id) {
  const { count: k, items } = await api('GET', `/stock-counts/${id}`);
  const open = k.status === 'open';
  window._countItems = items;
  if (open) after(() => mountCount(k, items));
  const done = items.filter((i) => i.counted !== null).length;
  const group = (kind) => items.filter((i) => i.kind === kind);
  const row = (i) => {
    const p = { ...i, stock: i.current_stock };
    if (!open) {
      if (i.counted === null) return '';
      return `<tr><td>${esc(i.name)}<div class="hint">ในระบบ ${esc(fmtQty(p, i.counted - (i.variance ?? 0)))} · นับได้ ${esc(fmtQty(p, i.counted))}</div></td>
        <td class="n" style="color:${i.variance < 0 ? 'var(--bad)' : i.variance > 0 ? 'var(--ok)' : 'inherit'}">${i.variance ? (i.variance > 0 ? '+' : '') + esc(fmtQty(p, i.variance)) : 'ตรง'}</td>
        <td class="n">${i.cost_value ? money(Math.round(i.cost_value)) : ''}</td></tr>`;
    }
    return `<div class="line" data-pid="${i.product_id}"><div class="line-top"><b>${esc(i.name)}</b><span class="hint">ในระบบ ${esc(fmtStock(p))}</span></div>${qtyInputs(i, `c${i.product_id}`, i.counted, false)}</div>`;
  };
  if (!open) {
    return `${head(`นับสต็อก #${k.id}`, `${SCOPE[k.scope]} · ${k.status === 'done' ? 'ปิดรอบ ' + thDateTime(k.finished_at) : 'ยกเลิกแล้ว'}`, '#stock-count')}
      ${k.status === 'done' ? `<div class="stats"><div class="stat"><span>นับแล้ว</span><b>${k.items_counted}</b><span>รายการ</span></div>
        <div class="stat"><span>มูลค่าส่วนต่าง (ทุน)</span><b style="color:${k.variance_value < 0 ? 'var(--bad)' : 'inherit'}">${money(Math.round(k.variance_value))}</b><span>บาท (ติดลบ = ของขาด)</span></div></div>
        <div class="card"><table class="t"><thead><tr><th>สินค้า</th><th class="n">ส่วนต่าง</th><th class="n">มูลค่า</th></tr></thead><tbody>${items.map(row).join('')}</tbody></table></div>` : ''}`;
  }
  return `${head(`นับสต็อก #${k.id}`, `${SCOPE[k.scope]} · นับแล้ว ${done}/${items.length}`, '#stock-count')}
    <div class="card banner"><div style="flex:1"><b>กรอกจำนวนที่นับได้จริง</b><div class="hint">ระบบบันทึกให้อัตโนมัติ ช่องที่เว้นว่างจะไม่ถูกปรับยอด</div></div><span class="chip" data-progress>${done}/${items.length}</span></div>
    <input class="search" type="search" placeholder="ค้นหาสินค้า" data-filter>
    ${['retail', 'supply'].map((kind) => group(kind).length ? `<h2 style="font-size:15px">${KIND[kind]}</h2>${group(kind).map(row).join('')}` : '').join('')}
    <div class="actions" style="margin-top:12px">
      ${isOwner() ? `<button class="btn danger" data-cancel>ยกเลิกรอบนี้</button><button class="btn primary" data-finish>ปิดรอบและปรับยอด</button>` : '<p class="hint">นับเสร็จแล้วแจ้งเจ้าของร้านให้กดปิดรอบ</p>'}
    </div>`;
}

function mountCount(k, items) {
  const dirty = new Map();
  let timer;
  const progress = () => { const n = items.filter((i) => i.counted !== null).length; const el = document.querySelector('[data-progress]'); if (el) el.textContent = `${n}/${items.length}`; };
  const flush = async () => {
    if (!dirty.size) return;
    const batch = [...dirty].map(([product_id, counted]) => ({ product_id, counted })); dirty.clear();
    try { await api('PUT', `/stock-counts/${k.id}/items`, { items: batch }); } catch (e) { toast(e.message, true); batch.forEach((b) => dirty.set(b.product_id, b.counted)); }
  };
  document.querySelectorAll('.line[data-pid]').forEach((line) => {
    const it = items.find((i) => i.product_id === Number(line.dataset.pid));
    line.querySelectorAll('input').forEach((inp) => (inp.oninput = () => {
      it.counted = readQty(line, it, `c${it.product_id}`);
      dirty.set(it.product_id, it.counted); progress();
      clearTimeout(timer); timer = setTimeout(flush, 700);
    }));
  });
  const filter = document.querySelector('[data-filter]');
  filter.oninput = () => { const v = filter.value.trim().toLowerCase(); document.querySelectorAll('.line[data-pid]').forEach((l) => (l.hidden = v && !l.textContent.toLowerCase().includes(v))); };
  window.addEventListener('hashchange', flush, { once: true });
  const fin = document.querySelector('[data-finish]');
  if (fin) fin.onclick = async () => {
    await flush();
    const counted = items.filter((i) => i.counted !== null);
    if (!counted.length) return toast('ยังไม่ได้กรอกจำนวนที่นับ', true);
    const diff = counted.filter((i) => i.counted !== i.current_stock);
    const value = diff.reduce((a, i) => a + (i.counted - i.current_stock) * i.cost / i.pack_size, 0);
    if (!confirm(`ปิดรอบนับ?\n\nนับแล้ว ${counted.length} รายการ · ยอดไม่ตรง ${diff.length} รายการ\nมูลค่าส่วนต่างประมาณ ${money(Math.round(value))} บาท\n\nระบบจะปรับยอดคงเหลือตามที่นับได้`)) return;
    try { const r = await api('POST', `/stock-counts/${k.id}/finish`); toast(`ปิดรอบแล้ว ส่วนต่าง ${money(r.variance_value)} บาท`); route(); } catch (e) { toast(e.message, true); }
  };
  const cancel = document.querySelector('[data-cancel]');
  if (cancel) cancel.onclick = async () => {
    if (!confirm('ยกเลิกรอบนับนี้? ตัวเลขที่กรอกไว้จะไม่ถูกใช้')) return;
    try { await api('POST', `/stock-counts/${k.id}/cancel`); location.hash = '#stock-count'; } catch (e) { toast(e.message, true); }
  };
}

// ---------- inventory report
async function pageStockReport() {
  if (!isOwner()) throw new Error('เฉพาะเจ้าของร้าน');
  const q = qs();
  const today = todayISO();
  const preset = q.p || 'month';
  let from = q.from, to = q.to;
  if (preset === 'month') { from = today.slice(0, 8) + '01'; to = today; }
  if (preset === 'last') { const f = addDays(today.slice(0, 8) + '01', -1); from = f.slice(0, 8) + '01'; to = f; }
  if (preset === '90') { from = addDays(today, -89); to = today; }
  from ||= today; to ||= today;
  const r = await api('GET', `/stock-report?from=${from}&to=${to}`);
  window._stockReport = r;
  after(() => {
    document.querySelectorAll('[data-pr]').forEach((b) => (b.onclick = () => (location.hash = `#stock-report?p=${b.dataset.pr}`)));
    const f = document.getElementById('srf');
    f.onsubmit = (e) => { e.preventDefault(); location.hash = `#stock-report?p=custom&from=${f.from.value}&to=${f.to.value}`; };
  });
  const val = Object.fromEntries(r.stock_value.map((v) => [v.kind, v]));
  const totalValue = r.stock_value.reduce((a, v) => a + v.value, 0);
  const retailRev = r.retail.reduce((a, x) => a + x.revenue, 0), retailCogs = r.retail.reduce((a, x) => a + x.cogs, 0);
  const matUsed = r.movements.reduce((a, m) => a + m.used_value, 0);
  const loss = r.movements.reduce((a, m) => a + m.adjusted_value, 0);
  const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '-');
  const P = (m) => ({ unit: m.unit, base_unit: m.base_unit, pack_size: m.pack_size });
  return `${head('รายงานสต็อก', `${thDate(r.from)} – ${thDate(r.to)}`, '#stock')}
    <div class="seg">${[['month', 'เดือนนี้'], ['last', 'เดือนก่อน'], ['90', '90 วัน'], ['custom', 'กำหนดเอง']].map(([k, v]) => `<button data-pr="${k}" class="${k === preset ? 'on' : ''}">${v}</button>`).join('')}</div>
    <form id="srf" class="card" ${preset === 'custom' ? '' : 'hidden'}><div class="grid2"><label class="field"><span>จาก</span><input type="date" name="from" value="${from}"></label><label class="field"><span>ถึง</span><input type="date" name="to" value="${to}"></label></div><button class="btn primary block">ดูรายงาน</button></form>
    <div class="stats">
      <div class="stat hero"><span>มูลค่าสต็อกตอนนี้ (ทุน)</span><b>${money(totalValue)}</b><span>ขาย ${money(val.retail?.value || 0)} · ของใช้ ${money(val.supply?.value || 0)}</span></div>
      <div class="stat"><span>กำไรขายสินค้า</span><b>${money(retailRev - retailCogs)}</b><span>ขาย ${money(retailRev)} · ทุน ${money(retailCogs)} (${pct(retailRev - retailCogs, retailRev)})</span></div>
      <div class="stat"><span>ของใช้ที่ใช้ไป (ทุน)</span><b>${money(matUsed)}</b><span>รวมเบิกเองและตามสูตรบริการ</span></div>
      <div class="stat"><span>ปรับยอด/ของขาด</span><b style="color:${loss < 0 ? 'var(--bad)' : 'inherit'}">${money(loss)}</b><span>${r.shortfalls ? `สต็อกในระบบไม่พอ ${r.shortfalls} ครั้ง` : 'บาท (ติดลบ = ขาด)'}</span></div>
    </div>
    ${r.shortfalls ? `<div class="card banner"><div><b>มี ${r.shortfalls} ครั้งที่บริการใช้ของมากกว่าที่มีในระบบ</b><div class="hint">อาจรับของเข้าไม่ครบ หรือสูตรบริการตั้งไว้มากเกินไป ลองนับสต็อกเพื่อให้ยอดตรง</div></div></div>` : ''}
    <div class="card"><h2>ต้นทุนวัสดุต่อบริการ</h2><p class="hint" style="margin-top:-6px">คิดจากสูตรวัสดุและราคาทุนล่าสุด บริการที่ยังไม่ตั้งสูตรจะเป็น 0</p>
      ${r.services.length ? `<table class="t"><thead><tr><th>บริการ</th><th class="n">ครั้ง</th><th class="n">ยอดขาย</th><th class="n">วัสดุ</th><th class="n">%</th></tr></thead><tbody>${r.services.map((x) => `<tr><td>${esc(x.name)}<div class="hint">${x.unit_material_cost ? `≈ ${num(x.unit_material_cost)} ฿/ครั้ง` : 'ยังไม่ตั้งสูตร'}</div></td>
        <td class="n">${x.qty}</td><td class="n">${money(x.revenue)}</td><td class="n">${money(x.material_cost)}</td><td class="n">${pct(x.material_cost, x.revenue)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">ไม่มีการขายบริการในช่วงนี้</div>'}</div>
    <div class="card"><h2>กำไรสินค้าขาย</h2>
      ${r.retail.length ? `<table class="t"><thead><tr><th>สินค้า</th><th class="n">ขาย</th><th class="n">ยอดขาย</th><th class="n">กำไร</th></tr></thead><tbody>${r.retail.map((x) => `<tr><td>${esc(x.name)}</td><td class="n">${x.qty}</td><td class="n">${money(x.revenue)}</td><td class="n">${money(x.profit)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">ไม่มีการขายสินค้าในช่วงนี้</div>'}</div>
    <div class="card"><h2>ความเคลื่อนไหวตามสินค้า</h2>
      ${r.movements.length ? `<div style="overflow:auto"><table class="t" style="min-width:560px"><thead><tr><th>สินค้า</th><th class="n">รับเข้า</th><th class="n">ใช้ตามบริการ</th><th class="n">เบิกเอง</th><th class="n">ขาย</th><th class="n">ปรับยอด</th><th class="n">คงเหลือ</th></tr></thead><tbody>${r.movements.map((m) => `<tr>
        <td>${esc(m.name)}</td><td class="n">${m.received ? esc(fmtQty(P(m), m.received)) : '-'}</td><td class="n">${m.used_service - m.service_returned ? esc(fmtQty(P(m), m.used_service - m.service_returned)) : '-'}</td>
        <td class="n">${m.used_manual ? esc(fmtQty(P(m), m.used_manual)) : '-'}</td><td class="n">${m.sold ? esc(fmtQty(P(m), m.sold)) : '-'}</td>
        <td class="n" style="color:${m.adjusted < 0 ? 'var(--bad)' : 'inherit'}">${m.adjusted ? esc(fmtQty(P(m), m.adjusted)) : '-'}</td><td class="n">${esc(fmtQty(P(m), m.stock))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">ไม่มีความเคลื่อนไหว</div>'}</div>
    ${r.counts.length ? `<div class="card"><h2>รอบนับสต็อก</h2><table class="t"><tbody>${r.counts.map((k) => `<tr style="cursor:pointer" onclick="location.hash='#stock-count/${k.id}'"><td>#${k.id} ${SCOPE[k.scope]}<div class="hint">${thDateTime(k.finished_at)}</div></td><td class="n">${k.items_counted} รายการ</td><td class="n">${money(k.variance_value)} ฿</td></tr>`).join('')}</tbody></table></div>` : ''}
    <button class="btn block" onclick="exportStockCsv()">ดาวน์โหลด Excel (CSV)</button>`;
}

function exportStockCsv() {
  const r = window._stockReport; if (!r) return;
  const rows = [['รายงานสต็อก', `${r.from} ถึง ${r.to}`], [],
    ['ความเคลื่อนไหวตามสินค้า (หน่วยย่อย)'], ['สินค้า', 'ประเภท', 'หน่วย', 'รับเข้า', 'ใช้ตามบริการ', 'เบิกเอง', 'ขาย', 'ปรับยอด', 'คงเหลือ', 'มูลค่าที่ใช้ (บาท)', 'มูลค่าปรับยอด (บาท)'],
    ...r.movements.map((m) => [m.name, KIND[m.kind], baseUnit(m), m.received, m.used_service - m.service_returned, m.used_manual, m.sold, m.adjusted, m.stock, m.used_value, m.adjusted_value]), [],
    ['ต้นทุนวัสดุต่อบริการ'], ['บริการ', 'ครั้ง', 'ยอดขาย', 'ต้นทุนวัสดุ/ครั้ง', 'ต้นทุนวัสดุรวม'],
    ...r.services.map((x) => [x.name, x.qty, x.revenue, x.unit_material_cost, x.material_cost]), [],
    ['กำไรสินค้าขาย'], ['สินค้า', 'จำนวน', 'ยอดขาย', 'ต้นทุน', 'กำไร'], ...r.retail.map((x) => [x.name, x.qty, x.revenue, x.cogs, x.profit])];
  const csv = '﻿' + rows.map((row) => row.map((v) => { let t = String(v ?? ''); if (typeof v === 'string' && /^[=+\-@]/.test(t)) t = "'" + t; return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; }).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `stock-report-${r.from}-${r.to}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ notifications
const NOTI_ICON = { appt_new: '📅', appt_cancelled: '🚫', appt_no_show: '⌛', bill_cancel: '⚠️', low_stock: '📦', subscription: '⏳', payment: '💰', line_linked: '💬', signup: '🆕', slip_review: '🧾' };
function notiList(items, onOpen) {
  return items.length ? `<div class="list">${items.map((n) => `<div class="row noti ${n.read_at ? '' : 'unread'}" data-nid="${n.id}" data-link="${esc(n.link)}">
    <span style="font-size:20px">${NOTI_ICON[n.kind] || '🔔'}</span>
    <div class="main"><div class="title">${esc(n.title)}</div>${n.body ? `<div class="meta" style="white-space:normal">${esc(n.body)}</div>` : ''}<div class="hint">${thDateTime(n.created_at)}</div></div>
    ${n.read_at ? '' : '<span class="dot"></span>'}</div>`).join('')}</div>` : '<div class="empty">ยังไม่มีการแจ้งเตือน</div>';
}
async function pageNotifications() {
  const r = await api('GET', '/notifications?limit=80');
  after(() => {
    document.querySelectorAll('.noti').forEach((el) => (el.onclick = async () => {
      if (el.classList.contains('unread')) await api('POST', '/notifications/read', { ids: [Number(el.dataset.nid)] }).catch(() => {});
      if (el.dataset.link) location.hash = el.dataset.link; else route();
    }));
    const all = document.getElementById('readall');
    if (all) all.onclick = async () => { await api('POST', '/notifications/read', { all: true }); renderBell(); route(); };
  });
  return `${head('การแจ้งเตือน', r.unread ? `ยังไม่ได้อ่าน ${r.unread} รายการ` : 'อ่านครบแล้ว', '#home')}
    ${r.unread ? '<button class="btn block" id="readall" style="margin-bottom:12px">อ่านทั้งหมดแล้ว</button>' : ''}
    ${notiList(r.notifications)}
    ${isOwner() ? '<p class="hint" style="text-align:center;margin-top:14px">อยากได้แจ้งเตือนเข้า LINE ด้วย? <a href="#line">ตั้งค่า LINE</a></p>' : ''}`;
}

// ------------------------------------------------------------------ LINE settings
const PREF_LABELS = [
  ['owner_new_appt', 'นัดหมายใหม่', 'เจ้าของร้าน'], ['owner_bill_cancel', 'บิลถูกยกเลิก', 'เจ้าของร้าน'], ['owner_low_stock', 'ของใกล้หมด / หมด', 'เจ้าของร้าน'],
  ['owner_daily_summary', 'สรุปยอดขายทุกวัน 21:00', 'เจ้าของร้าน'], ['owner_subscription', 'แพ็กเกจ SalonDesk ใกล้หมด', 'เจ้าของร้าน'],
  ['cust_confirm', 'ยืนยันนัดทันทีที่ร้านบันทึกนัด', 'ลูกค้า'], ['cust_remind_1d', 'เตือนก่อนนัด 1 วัน', 'ลูกค้า'], ['cust_remind_2h', 'เตือนก่อนนัด 2 ชั่วโมง', 'ลูกค้า'], ['cust_birthday', 'อวยพรวันเกิด 09:00', 'ลูกค้า'],
];
function lineSetupHtml(d, prefix = '') {
  return `<form id="${prefix}linef" class="card"><h2>${d.configured ? `เชื่อมต่อแล้ว: ${esc(d.bot_name)} ${esc(d.basic_id)}` : 'ขั้นตอนเชื่อม LINE OA'}</h2>
    ${d.configured ? '' : `<ol class="steps">
      <li>สร้าง LINE Official Account (ฟรี) ที่ <a href="https://manager.line.biz" target="_blank" rel="noopener">manager.line.biz</a></li>
      <li>ใน LINE OA Manager → ตั้งค่า → Messaging API → กด "เปิดใช้ Messaging API"</li>
      <li>เข้า <a href="https://developers.line.biz/console/" target="_blank" rel="noopener">LINE Developers Console</a> → เลือก Channel ของร้าน
        <br>· แท็บ Basic settings: คัดลอก <b>Channel secret</b><br>· แท็บ Messaging API: กด Issue <b>Channel access token (long-lived)</b> แล้วคัดลอก</li>
      <li>แท็บ Messaging API: วาง <b>Webhook URL</b> ด้านล่าง กด Verify แล้วเปิด "Use webhook"</li>
      <li>ใน LINE OA Manager → ตอบกลับอัตโนมัติ: ปิด "ข้อความตอบกลับอัตโนมัติ" (ถ้าไม่อยากให้ข้อความอัตโนมัติของ LINE ตอบซ้ำ)</li></ol>`}
    <label class="field"><span>Webhook URL (นำไปวางใน LINE Developers)</span>
      <div class="actions"><input readonly value="${esc(d.webhook_url)}" style="flex:3;font-size:12px"><button type="button" class="btn sm" data-copy="${esc(d.webhook_url)}">คัดลอก</button></div></label>
    <label class="field"><span>Channel secret${d.configured ? ' (เว้นว่างถ้าไม่เปลี่ยน)' : ' *'}</span><input name="channel_secret" autocomplete="off" spellcheck="false" ${d.configured ? '' : 'required'}></label>
    <label class="field"><span>Channel access token${d.configured ? ' (เว้นว่างถ้าไม่เปลี่ยน)' : ' *'}</span><textarea name="channel_access_token" rows="2" autocomplete="off" spellcheck="false" ${d.configured ? '' : 'required'}></textarea>
      <div class="hint">ระบบเข้ารหัสเก็บไว้ ไม่แสดงกลับมาอีก</div></label>
    <button class="btn primary block">${d.configured ? 'บันทึกการเปลี่ยนแปลง' : 'เชื่อมต่อ LINE OA'}</button></form>`;
}
function recipientsHtml(d) {
  return `<div class="card"><h2>LINE ที่รับแจ้งเตือน <button class="btn sm primary" data-linkme>+ เชื่อม LINE ของฉัน</button></h2>
    ${d.recipients.length ? `<div class="list">${d.recipients.map((r) => `<div class="row" style="cursor:default"><span style="font-size:20px">💬</span><div class="main"><div class="title">${esc(r.display_name || 'LINE user')}</div><div class="meta">${r.app_user ? 'บัญชี ' + esc(r.app_user) + ' · ' : ''}${thDateTime(r.created_at)}</div></div><button class="x" data-unlink="${esc(r.line_user_id)}">✕</button></div>`).join('')}</div>
      <button class="btn block" style="margin-top:10px" data-test>ส่งข้อความทดสอบ</button>` : '<div class="hint">ยังไม่มี กด "เชื่อม LINE ของฉัน" แล้วส่งรหัสเข้าแชท LINE OA</div>'}</div>`;
}
function showLinkCode(r, title, qrSrc = '') {
  openSheet(`<h3>${title}</h3>
    ${qrSrc ? `<img src="${qrSrc}" alt="QR เชื่อม LINE" style="width:220px;height:220px;display:block;margin:0 auto;background:#fff;border-radius:12px">` : ''}
    <p style="text-align:center;margin:12px 0 4px">หรือส่งรหัสนี้เข้าแชท LINE ${esc(r.basic_id)}</p>
    <div style="text-align:center;font:700 28px monospace;letter-spacing:3px;margin-bottom:12px">${esc(r.code)}</div>
    ${r.chat_url ? `<a class="btn primary block" href="${esc(r.chat_url)}" target="_blank" rel="noopener">เปิดแชท LINE พร้อมรหัส</a>` : ''}
    <p class="hint">รหัสใช้ได้ 7 วัน และใช้ได้ครั้งเดียว ถ้ายังไม่ได้เพิ่มเพื่อน LINE จะให้กดเพิ่มเพื่อนก่อน แล้วกดส่งข้อความ</p>
    <button class="btn block" onclick="closeSheet();MODE === 'admin' ? bootAdmin() : route()">เสร็จแล้ว</button>`);
}
function mountCopy() { document.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = async () => { try { await navigator.clipboard.writeText(b.dataset.copy); toast('คัดลอกแล้ว'); } catch { toast('คัดลอกไม่ได้ กรุณาคัดลอกเอง', true); } })); }

async function pageLine() {
  if (!isOwner()) throw new Error('เฉพาะเจ้าของร้าน');
  const d = await api('GET', '/line');
  after(() => {
    mountCopy();
    bindSubmit(document.getElementById('linef'), async (f) => { const r = await api('PUT', '/line', f); toast(`เชื่อมต่อแล้ว: ${r.bot_name}`); route(); });
    const lm = document.querySelector('[data-linkme]');
    if (lm) lm.onclick = async () => { try { const r = await api('POST', '/line/link-owner'); showLinkCode(r, 'เชื่อม LINE ของคุณเพื่อรับแจ้งเตือน', `/api/t/${SLUG}/line/qr.svg?code=${r.code}`); } catch (e) { toast(e.message, true); } };
    document.querySelectorAll('[data-unlink]').forEach((b) => (b.onclick = async () => { if (!confirm('เลิกส่งแจ้งเตือนเข้า LINE นี้?')) return; await api('DELETE', `/line/recipients/${encodeURIComponent(b.dataset.unlink)}`); route(); }));
    const t = document.querySelector('[data-test]');
    if (t) t.onclick = async () => { try { const r = await api('POST', '/line/test'); toast(`ส่งแล้ว ${r.sent} คน`); } catch (e) { toast(e.message, true); } };
    const pf = document.getElementById('prefs');
    if (pf) pf.onchange = async () => {
      const body = Object.fromEntries([...pf.querySelectorAll('input[type=checkbox]')].map((x) => [x.name, x.checked]));
      try { await api('PUT', '/line/prefs', body); toast('บันทึกแล้ว'); } catch (e) { toast(e.message, true); }
    };
    const dc = document.getElementById('linedc');
    if (dc) dc.onclick = async () => { if (!confirm('ยกเลิกการเชื่อม LINE OA? ลูกค้าและเจ้าของร้านที่เชื่อมไว้จะต้องเชื่อมใหม่')) return; await api('DELETE', '/line'); toast('ยกเลิกการเชื่อมแล้ว'); route(); };
  });
  const q = d.quota;
  return `${head('แจ้งเตือนผ่าน LINE', 'ใช้ LINE Official Account ของร้านคุณเอง', '#more')}
    ${d.configured ? `<div class="stats">
      <div class="stat"><span>ส่งเดือนนี้ (จากระบบ)</span><b>${money(d.sent_this_month)}</b><span>ข้อความ</span></div>
      <div class="stat"><span>โควตา LINE OA เดือนนี้</span><b style="font-size:20px">${q?.error ? '-' : `${money(q?.used ?? 0)}${q?.limit ? ' / ' + money(q.limit) : ''}`}</b><span>${q?.error ? esc(q.error) : q?.type === 'none' ? 'ไม่จำกัด' : 'ใช้แล้ว / ฟรีต่อเดือน'}</span></div></div>` : ''}
    ${d.configured ? recipientsHtml(d) : ''}
    ${d.configured ? `<form id="prefs" class="card"><h2>ส่งอะไรบ้าง</h2>
      ${['เจ้าของร้าน', 'ลูกค้า'].map((who) => `<p class="hint" style="margin:6px 0">${who === 'ลูกค้า' ? 'ถึงลูกค้า (เฉพาะลูกค้าที่เชื่อม LINE แล้ว — กดเชื่อมได้ที่หน้าข้อมูลลูกค้า)' : 'ถึงเจ้าของร้าน (LINE ที่เชื่อมไว้ด้านบน)'}</p>
        <div class="checks" style="max-height:none">${PREF_LABELS.filter((x) => x[2] === who).map(([k, l]) => `<label><input type="checkbox" name="${k}" ${d.prefs[k] ? 'checked' : ''}> ${l}</label>`).join('')}</div>`).join('')}
      <p class="hint">ข้อความทุกข้อความนับในโควตาฟรีรายเดือนของ LINE OA ร้าน ถ้าลูกค้าเยอะ ควรปิดบางรายการ เช่น เตือนก่อน 2 ชั่วโมง</p></form>` : ''}
    ${lineSetupHtml(d)}
    ${d.configured ? '<button class="btn danger block" id="linedc">ยกเลิกการเชื่อม LINE OA</button>' : ''}`;
}

async function customerLineLink(id) {
  try { const r = await api('POST', `/customers/${id}/line-link`); showLinkCode(r, 'ให้ลูกค้าสแกนเพื่อเชื่อม LINE', `/api/t/${SLUG}/line/qr.svg?code=${r.code}`); }
  catch (e) { toast(e.message.includes('LINE OA') ? 'ร้านยังไม่ได้ตั้งค่า LINE OA — ให้เจ้าของร้านตั้งค่าที่ เมนู → แจ้งเตือนผ่าน LINE' : e.message, true); }
}
async function unlinkCustomerLine(id) {
  if (!confirm('ยกเลิกการเชื่อม LINE ของลูกค้าคนนี้?')) return;
  try { await api('DELETE', `/customers/${id}/line`); route(); } catch (e) { toast(e.message, true); }
}

// ------------------------------------------------------------------ platform admin
async function bootAdmin() {
  document.title = 'SalonDesk Admin';
  if (!sessionStorage.getItem('sd_admin_key')) return adminLogin();
  const P = '/api/platform';
  let list, bill, qr, noti, line;
  try {
    [list, bill, qr, noti, line] = await Promise.all([api('GET', '/tenants', undefined, P).then((r) => r.tenants), api('GET', '/billing', undefined, P), api('GET', '/qr', undefined, P),
      api('GET', '/notifications?limit=15', undefined, P), api('GET', '/line', undefined, P)]);
  }
  catch (e) { sessionStorage.removeItem('sd_admin_key'); return adminLogin(e.message); }
  window._tenants = list;
  const subChip = (t) => {
    const st = t.subscription;
    const until = st.until ? thDate(st.until.slice(0, 10)) : '-';
    return st.state === 'active' ? `<span class="chip ok">จ่ายแล้ว ถึง ${until}</span>`
      : st.state === 'trial' ? `<span class="chip warn">ทดลอง ถึง ${until}</span>` : `<span class="chip bad">หมดอายุ ${until}</span>`;
  };
  const counts = { trial: 0, active: 0, expired: 0 };
  list.forEach((t) => counts[t.subscription.state]++);
  $app.innerHTML = `${head('SalonDesk Admin', `ร้านทั้งหมด ${list.length} ร้าน`)}
    <div class="stats">
      <div class="stat"><span>จ่ายแล้ว</span><b>${counts.active}</b></div>
      <div class="stat"><span>ทดลองใช้</span><b>${counts.trial}</b></div>
      <div class="stat"><span>หมดอายุ</span><b>${counts.expired}</b></div>
      <div class="stat"><span>ระบบชำระเงิน</span><b style="font-size:16px">${bill.provider === 'omise' ? 'TrueMoney (Opn)' : bill.provider === 'mock' ? 'โหมดทดสอบ' : 'ยังไม่ตั้งค่า'}</b></div>
    </div>
    ${qr.review.length ? `<div class="card" style="border-color:var(--warn)"><h2>สลิปรอตรวจ <span class="chip warn">${qr.review.length}</span></h2>
      <div class="list">${qr.review.map((r) => `<div class="row" onclick="reviewSheet(${r.id})"><div class="main"><div class="title">${esc(r.shop_name)} · ${money(r.amount)} บาท</div>
        <div class="meta">${esc(r.plan_name)} · ${esc(r.slip_note || '')}</div></div>›</div>`).join('')}</div></div>` : ''}
    <form id="qrf" class="card"><h2>รับเงินผ่าน QR พร้อมเพย์ / TrueMoney ${qr.enabled ? '<span class="chip ok">เปิดอยู่</span>' : '<span class="chip muted">ปิด</span>'}</h2>
      <label class="field"><span>ข้อมูล QR รับเงิน (ข้อความในQR แบบไม่ระบุยอด)</span><textarea name="payload" rows="3" style="font-family:monospace;font-size:12px">${esc(qr.payload)}</textarea>
        <div class="hint">${qr.info ? (qr.info.error ? `<span style="color:var(--bad)">${esc(qr.info.error)}</span>` : `✓ ${esc(qr.info.label)}: ${esc(qr.info.id)}`) : 'วางข้อความจาก QR หรือกดอ่านจากรูป'}</div></label>
      ${'BarcodeDetector' in window ? '<label class="btn sm" style="margin-bottom:12px">อ่านจากรูป QR<input type="file" accept="image/*" hidden data-qrimg></label>' : ''}
      <div class="grid2"><label class="field"><span>ชื่อผู้รับที่ร้านเห็น</span><input name="name" value="${esc(qr.name)}" placeholder="เช่น SalonDesk (กรินทร์ ผ.)"></label>
        <label class="field"><span>คำตรวจผู้รับในสลิป (คั่นด้วย ,)</span><input name="match" value="${esc(qr.match)}" placeholder="เช่น 8667, กรินทร์"></label></div>
      <div class="checks"><label><input type="checkbox" name="enabled" ${qr.enabled ? 'checked' : ''}> เปิดให้ร้านจ่ายผ่าน QR</label></div>
      <p class="hint">ระบบตรวจสลิป: ${qr.slip_provider === 'easyslip' ? 'EasySlip' : qr.slip_provider === 'mock' ? 'โหมดทดสอบ' : 'ยังไม่ตั้งค่า (ทุกสลิปจะรอให้คุณตรวจเอง)'}</p>
      <button class="btn primary block" style="margin-top:8px">บันทึก</button></form>
    <div class="card"><h2>การแจ้งเตือน ${noti.unread ? `<span class="chip bad">${noti.unread} ใหม่</span>` : ''} ${noti.unread ? '<button class="btn sm" id="adreadall">อ่านทั้งหมด</button>' : ''}</h2>${notiList(noti.notifications)}</div>
    <details class="card"><summary><b>แจ้งเตือนเข้า LINE ของคุณ ${line.configured ? `<span class="chip ok">${esc(line.bot_name)}</span>` : '<span class="chip muted">ยังไม่ตั้งค่า</span>'}</b></summary>
      <p class="hint">ใช้ LINE OA ของคุณเอง (แยกจากของร้าน) เพื่อรับแจ้งเมื่อมีร้านสมัครใหม่ มีสลิปรอตรวจ หรือมีร้านจ่ายเงิน</p>
      ${line.configured ? `<div class="list">${line.recipients.map((r) => `<div class="row" style="cursor:default">💬<div class="main"><div class="title">${esc(r.display_name || 'LINE user')}</div></div><button class="x" data-adunlink="${esc(r.line_user_id)}">✕</button></div>`).join('')}</div>
        <div class="actions" style="margin:10px 0"><button class="btn primary" id="adlinkme">+ เชื่อม LINE ของฉัน</button>${line.recipients.length ? '<button class="btn" id="adtest">ส่งทดสอบ</button>' : ''}</div>` : ''}
      ${lineSetupHtml(line, 'ad')}</details>
    <div class="card"><h2>ตั้งค่าการทดลองใช้</h2>
      <form id="trialf" class="actions"><input name="trial_days" type="number" min="0" max="365" value="${bill.trial_days}" style="flex:2"><button class="btn primary">บันทึก</button></form>
      <p class="hint">จำนวนวันทดลองใช้ฟรีของร้านที่สมัครใหม่ ใส่ 0 = ต้องชำระเงินก่อนเข้าใช้</p></div>
    <div class="card"><h2>แพ็กเกจ <button class="btn sm" onclick="planForm()">+ เพิ่ม</button></h2>
      <div class="list">${bill.plans.map((p) => `<div class="row" onclick='planForm(${JSON.stringify(p).replace(/'/g, '&#39;')})'><div class="main"><div class="title">${esc(p.name)} ${p.active ? '' : '<span class="chip muted">ปิด</span>'}</div>
        <div class="meta">${esc(p.code)} · ${p.days} วัน</div></div><b>${money(p.price)} ฿</b></div>`).join('')}</div></div>
    <form id="tf" class="card"><h2>เพิ่มร้านใหม่</h2>
      <div class="grid2"><label class="field"><span>ชื่อร้าน <b>*</b></span><input name="name" required></label>
      <label class="field"><span>รหัสร้าน (URL) <b>*</b></span><input name="slug" required pattern="[a-z0-9][a-z0-9\\-]{1,38}[a-z0-9]" placeholder="tk-salon" autocapitalize="none"></label></div>
      <div class="grid2"><label class="field"><span>ชื่อผู้ใช้เจ้าของ <b>*</b></span><input name="owner_username" required pattern="[a-z0-9._\\-]{3,40}" autocapitalize="none" placeholder="owner"></label>
      <label class="field"><span>รหัสผ่านเริ่มต้น <b>*</b></span><input name="owner_password" required minlength="8"></label></div>
      <div class="grid2"><label class="field"><span>ชื่อเจ้าของ</span><input name="owner_name"></label><label class="field"><span>โทรร้าน</span><input name="phone" type="tel"></label></div>
      <label class="field"><span>วันทดลองใช้ (เว้นว่าง = ค่าเริ่มต้น ${bill.trial_days} วัน)</span><input name="trial_days" type="number" min="0" max="3650"></label>
      <button class="btn primary block" type="submit">สร้างร้าน</button></form>
    <h2 style="font-size:16px">ร้านทั้งหมด</h2>
    <div class="list">${list.map((t) => `<div class="row" onclick="tenantSheet(${t.id})"><div class="main"><div class="title">${esc(t.name)} ${t.status === 'active' ? '' : '<span class="chip bad">ระงับ</span>'}</div>
      <div class="meta">/t/${esc(t.slug)}/ · ${t.source === 'signup' ? 'สมัครเอง' : 'แอดมินสร้าง'} · ลูกค้า ${t.customers} · บิล ${t.sales}</div></div>${subChip(t)}</div>`).join('')}</div>
    ${bill.payments.length ? `<div class="card" style="margin-top:14px"><h2>การชำระเงินล่าสุด</h2><table class="t"><tbody>${bill.payments.map((p) => `<tr><td>${esc(p.shop_name)}<div class="hint">${esc(p.plan_name)} · ${thDateTime(p.created_at)} · ${p.provider === 'manual' ? 'บันทึกเอง' : p.provider}</div></td>
      <td class="n">${money(p.amount)}</td><td class="n"><span class="chip ${PAY_STATUS[p.status][1]}">${PAY_STATUS[p.status][0]}</span></td></tr>`).join('')}</tbody></table></div>` : ''}
    <button class="btn block" style="margin-top:16px" onclick="sessionStorage.removeItem('sd_admin_key');location.reload()">ออกจากระบบแอดมิน</button>`;
  bindSubmit(document.getElementById('tf'), async (d) => { const r = await api('POST', '/tenants', d, P); toast(`สร้างร้านแล้ว: ${r.url}`); bootAdmin(); });
  bindSubmit(document.getElementById('trialf'), async (d) => { await api('PUT', '/settings', d, P); toast('บันทึกแล้ว'); bootAdmin(); });
  mountCopy();
  bindSubmit(document.getElementById('adlinef'), async (d) => { const r = await api('PUT', '/line', d, P); toast(`เชื่อมต่อแล้ว: ${r.bot_name}`); bootAdmin(); });
  const ar = document.getElementById('adreadall'); if (ar) ar.onclick = async () => { await api('POST', '/notifications/read', { all: true }, P); bootAdmin(); };
  const al = document.getElementById('adlinkme'); if (al) al.onclick = async () => { try { showLinkCode(await api('POST', '/line/link', {}, P), 'เชื่อม LINE ของคุณ'); } catch (e) { toast(e.message, true); } };
  const at = document.getElementById('adtest'); if (at) at.onclick = async () => { try { const r = await api('POST', '/line/test', {}, P); toast(`ส่งแล้ว ${r.sent} คน`); } catch (e) { toast(e.message, true); } };
  document.querySelectorAll('[data-adunlink]').forEach((b) => (b.onclick = async () => { if (!confirm('เลิกส่งแจ้งเตือนเข้า LINE นี้?')) return; await api('DELETE', `/line/recipients/${encodeURIComponent(b.dataset.adunlink)}`, undefined, P); bootAdmin(); }));
  const qf = document.getElementById('qrf');
  bindSubmit(qf, async (d) => { const r = await api('PUT', '/qr', { ...d, enabled: qf.enabled.checked }, P); toast(r.info ? `บันทึกแล้ว: ${r.info.label}` : 'บันทึกแล้ว'); bootAdmin(); });
  const qi = qf.querySelector('[data-qrimg]');
  if (qi) qi.onchange = async () => {
    try {
      const codes = await new BarcodeDetector({ formats: ['qr_code'] }).detect(await createImageBitmap(qi.files[0]));
      if (!codes.length) throw new Error('ไม่พบ QR ในรูป');
      qf.payload.value = codes[0].rawValue; toast('อ่าน QR แล้ว กดบันทึกเพื่อตรวจสอบ');
    } catch (e) { toast(e.message, true); }
  };
}

async function tenantSheet(id) {
  const t = window._tenants.find((x) => x.id === id);
  const P = '/api/platform';
  const { payments } = await api('GET', `/tenants/${id}/payments`, undefined, P);
  openSheet(`<h3>${esc(t.name)}</h3>
    <dl class="kv"><dt>ลิงก์</dt><dd><a href="/t/${esc(t.slug)}/" target="_blank">/t/${esc(t.slug)}/</a></dd>
      <dt>สถานะ</dt><dd>${t.subscription.state === 'active' ? 'จ่ายแล้ว' : t.subscription.state === 'trial' ? 'ทดลองใช้' : 'หมดอายุ'}</dd>
      <dt>ทดลองใช้ถึง</dt><dd>${thDateTime(t.trial_ends_at)}</dd><dt>จ่ายแล้วถึง</dt><dd>${thDateTime(t.paid_until)}</dd>
      <dt>ติดต่อ</dt><dd>${esc(t.phone || '-')} ${esc(t.email || '')}</dd><dt>สร้างเมื่อ</dt><dd>${thDateTime(t.created_at)}</dd></dl>
    <form id="trf" class="card" style="margin-top:14px"><h2>ให้สิทธิ์ทดลองใช้เพิ่ม</h2>
      <div class="actions"><input name="days" type="number" min="1" max="3650" value="7" required style="flex:2"><button class="btn primary">+ วันทดลอง</button></div>
      <p class="hint">นับต่อจากวันนี้ หรือจากวันหมดทดลองเดิมถ้ายังไม่หมด</p></form>
    <form id="mpf" class="card"><h2>บันทึกการชำระนอกระบบ (โอน/เงินสด)</h2>
      <div class="grid2"><label class="field"><span>จำนวนวัน <b>*</b></span><input name="days" type="number" min="1" value="30" required></label>
        <label class="field"><span>จำนวนเงิน (บาท)</span><input name="amount" type="number" min="0" value="0"></label></div>
      <div class="grid2"><label class="field"><span>วิธี</span><select name="method"><option value="transfer">โอนเงิน</option><option value="cash">เงินสด</option><option value="other">อื่นๆ</option></select></label>
        <label class="field"><span>หมายเหตุ</span><input name="note" maxlength="300"></label></div>
      <button class="btn primary block">บันทึกและต่ออายุ</button></form>
    ${payments.length ? `<table class="t"><tbody>${payments.map((p) => `<tr><td>${esc(p.plan_name)}<div class="hint">${thDateTime(p.created_at)}${p.note ? ' · ' + esc(p.note) : ''}</div></td><td class="n">${money(p.amount)}</td><td class="n"><span class="chip ${PAY_STATUS[p.status][1]}">${PAY_STATUS[p.status][0]}</span></td></tr>`).join('')}</tbody></table>` : ''}
    <button class="btn block ${t.status === 'active' ? 'danger' : ''}" style="margin-top:12px" data-st>${t.status === 'active' ? 'ระงับร้านนี้' : 'เปิดใช้ร้านนี้อีกครั้ง'}</button>`,
  (panel) => {
    bindSubmit(panel.querySelector('#trf'), async (d) => { const r = await api('POST', `/tenants/${id}/trial`, d, P); toast(`ทดลองใช้ถึง ${thDateTime(r.trial_ends_at)}`); closeSheet(); bootAdmin(); });
    bindSubmit(panel.querySelector('#mpf'), async (d) => {
      if (!confirm(`ยืนยันต่ออายุ ${t.name} อีก ${d.days} วัน?`)) return;
      await api('POST', `/tenants/${id}/payments`, d, P); toast('บันทึกแล้ว'); closeSheet(); bootAdmin();
    });
    panel.querySelector('[data-st]').onclick = async () => {
      const next = t.status === 'active' ? 'suspended' : 'active';
      if (!confirm(next === 'suspended' ? 'ระงับร้านนี้? ทุกคนในร้านจะถูกออกจากระบบ' : 'เปิดใช้ร้านนี้อีกครั้ง?')) return;
      try { await api('PUT', `/tenants/${id}`, { status: next }, P); closeSheet(); bootAdmin(); } catch (e) { toast(e.message, true); }
    };
  });
}

async function reviewSheet(id) {
  const P = '/api/platform';
  const res = await fetch(`${P}/payments/${id}/slip`, { headers: { 'x-admin-key': sessionStorage.getItem('sd_admin_key') || '' } });
  const img = res.ok ? URL.createObjectURL(await res.blob()) : '';
  openSheet(`<h3>ตรวจสลิป #${id}</h3>
    ${img ? `<img src="${img}" style="width:100%;border-radius:12px;border:1px solid var(--line)">` : '<div class="empty">ยังไม่มีรูปสลิป</div>'}
    <form style="margin-top:12px"><label class="field"><span>หมายเหตุ / เหตุผล (จำเป็นเมื่อปฏิเสธ)</span><input name="note" maxlength="300"></label>
    <div class="actions"><button type="button" class="btn danger" data-d="reject">ปฏิเสธ</button><button type="button" class="btn primary" data-d="approve">อนุมัติและต่ออายุ</button></div></form>`,
  (panel) => panel.querySelectorAll('[data-d]').forEach((b) => (b.onclick = async () => {
    try {
      await api('POST', `/payments/${id}/review`, { decision: b.dataset.d, note: panel.querySelector('[name=note]').value }, P);
      toast(b.dataset.d === 'approve' ? 'อนุมัติแล้ว' : 'ปฏิเสธแล้ว'); closeSheet(); bootAdmin();
    } catch (e) { toast(e.message, true); }
  })));
}

function planForm(p = null) {
  openSheet(`<h3>${p ? 'แก้ไขแพ็กเกจ' : 'เพิ่มแพ็กเกจ'}</h3><form>
    <label class="field"><span>รหัส (ภาษาอังกฤษ) <b>*</b></span><input name="code" required pattern="[a-z0-9_\\-]{2,40}" value="${esc(p?.code || '')}" ${p ? 'readonly' : ''}></label>
    <label class="field"><span>ชื่อที่ร้านเห็น <b>*</b></span><input name="name" required value="${esc(p?.name || '')}"></label>
    <div class="grid2"><label class="field"><span>ราคา (บาท, ขั้นต่ำ 20) <b>*</b></span><input name="price" type="number" min="20" required value="${p?.price ?? ''}"></label>
      <label class="field"><span>จำนวนวัน <b>*</b></span><input name="days" type="number" min="1" required value="${p?.days ?? 30}"></label></div>
    <label class="field"><span>ลำดับการแสดง</span><input name="sort_order" type="number" min="0" value="${p?.sort_order ?? 0}"></label>
    <div class="checks"><label><input type="checkbox" name="active" ${!p || p.active ? 'checked' : ''}> เปิดขาย</label></div>
    <div class="actions" style="margin-top:12px"><button type="button" class="btn" onclick="closeSheet()">ยกเลิก</button><button class="btn primary">บันทึก</button></div></form>`,
  (panel) => { const f = panel.querySelector('form'); bindSubmit(f, async (d) => {
    await api('PUT', `/plans/${encodeURIComponent(d.code)}`, { ...d, active: f.active.checked }, '/api/platform'); closeSheet(); toast('บันทึกแพ็กเกจแล้ว'); bootAdmin();
  }); });
}
function adminLogin(msg = '') {
  $app.innerHTML = `<div class="login"><div class="card"><h1>SalonDesk Admin</h1><p class="sub">ผู้ดูแลแพลตฟอร์ม</p>${msg ? `<div class="error">${esc(msg)}</div>` : ''}
    <form id="ak"><label class="field"><span>Admin key</span><input name="k" type="password" required></label><button class="btn primary block">เข้าสู่ระบบ</button></form></div></div>`;
  document.getElementById('ak').onsubmit = (e) => { e.preventDefault(); sessionStorage.setItem('sd_admin_key', e.target.k.value); bootAdmin(); };
}

// ------------------------------------------------------------------ start
// ------------------------------------------------------------------ landing & signup
function renderLanding() {
  document.title = 'SalonDesk — ระบบจัดการร้านทำผม';
  $app.innerHTML = `<div class="landing">
    <div class="brandmark">S</div>
    <h1>SalonDesk</h1>
    <p class="lead">ระบบจัดการร้านทำผมบนมือถือ นัดหมาย เปิดบิล ลูกค้า สต็อก และรายงาน ในที่เดียว</p>
    <div class="features">
      ${[['📅', 'นัดหมาย', 'ปฏิทินคิว เตือนคิวช่างชนกัน'], ['🧾', 'เปิดบิล', 'บริการ + สินค้า ส่วนลด เงินสด/โอน/บัตร'], ['💇', 'ลูกค้า', 'ประวัติการทำผม ยอดสะสม'],
        ['📦', 'สต็อก', 'รับเข้า เบิกใช้ แจ้งเตือนของใกล้หมด'], ['📊', 'รายงาน', 'ยอดขายตามวัน บริการ ช่าง'], ['🏷️', 'แบรนด์ร้านคุณ', 'ใส่ชื่อร้านและโลโก้เอง']]
        .map(([i, t, d]) => `<div class="feat"><span>${i}</span><b>${t}</b><small>${d}</small></div>`).join('')}
    </div>
    <a class="btn primary block" href="/signup">สมัครใช้งานสำหรับร้านของคุณ</a>
    <form id="go" class="card" style="margin-top:14px"><h2>มีร้านในระบบแล้ว</h2>
      <div class="actions"><input name="slug" placeholder="รหัสร้าน เช่น tk-salon" autocapitalize="none" required style="flex:3"><button class="btn">เข้าร้าน</button></div></form>
  </div>`;
  document.getElementById('go').onsubmit = (e) => { e.preventDefault(); const v = e.target.slug.value.trim().toLowerCase().replace(/[^a-z0-9-]/g, ''); if (v) location.href = `/t/${v}/`; };
}

function renderSignup() {
  document.title = 'สมัครใช้งาน SalonDesk';
  $app.innerHTML = `<div class="login"><div class="card" style="max-width:460px">
    <a href="/" class="hint">‹ หน้าแรก</a>
    <h1 style="margin-top:6px">สมัครใช้งาน</h1><p class="sub" style="margin:0 0 16px">สร้างระบบของร้านคุณ ใช้ได้ทันทีหลังสมัคร</p>
    <form id="sf" autocomplete="off">
      <label class="field"><span>ชื่อร้าน <b>*</b></span><input name="name" required maxlength="100" placeholder="เช่น บ้านสวย Hair Studio"></label>
      <label class="field"><span>รหัสร้าน (ใช้ในลิงก์) <b>*</b></span><input name="slug" required pattern="[a-z0-9][a-z0-9\\-]{1,38}[a-z0-9]" maxlength="40" autocapitalize="none" placeholder="baan-suay">
        <div class="hint" data-slug>ลิงก์ร้าน: ${esc(location.origin)}/t/<b>รหัสร้าน</b>/ · ใช้ a-z, 0-9 และ -</div></label>
      <div class="grid2"><label class="field"><span>ชื่อเจ้าของร้าน</span><input name="owner_name" maxlength="80"></label>
        <label class="field"><span>เบอร์โทร</span><input name="phone" type="tel" inputmode="tel"></label></div>
      <label class="field"><span>อีเมล</span><input name="email" type="email" maxlength="120"></label>
      <div class="grid2"><label class="field"><span>ชื่อผู้ใช้สำหรับล็อกอิน <b>*</b></span><input name="owner_username" required pattern="[a-z0-9._\\-]{3,40}" autocapitalize="none" autocomplete="username"></label>
        <label class="field"><span>รหัสผ่าน (8 ตัวขึ้นไป) <b>*</b></span><input name="owner_password" type="password" minlength="8" required autocomplete="new-password"></label></div>
      <label class="hp" aria-hidden="true">Website<input name="website" tabindex="-1" autocomplete="off"></label>
      <div class="checks" style="margin-bottom:12px"><label><input type="checkbox" name="accept" required> ฉันยอมรับเงื่อนไขการใช้บริการ และยินยอมให้ระบบเก็บข้อมูลร้านและลูกค้าเพื่อให้บริการ</label></div>
      <button class="btn primary block" type="submit">สร้างร้านของฉัน</button>
    </form></div></div>`;
  const f = document.getElementById('sf');
  const hint = f.querySelector('[data-slug]');
  let t;
  f.slug.addEventListener('input', () => {
    f.slug.value = f.slug.value.toLowerCase().replace(/[^a-z0-9-]/g, '');
    clearTimeout(t);
    const v = f.slug.value;
    if (v.length < 3) { hint.innerHTML = `ลิงก์ร้าน: ${esc(location.origin)}/t/<b>${esc(v) || 'รหัสร้าน'}</b>/`; return; }
    t = setTimeout(async () => {
      try {
        const r = await api('GET', `/signup/check?slug=${encodeURIComponent(v)}`, undefined, '/api');
        hint.innerHTML = r.available
          ? `<span style="color:var(--ok)">✓ ใช้ได้</span> · ${esc(location.origin)}/t/<b>${esc(v)}</b>/`
          : `<span style="color:var(--bad)">✕ ${esc(r.reason)}</span>`;
      } catch {}
    }, 300);
  });
  bindSubmit(f, async (d) => {
    const r = await api('POST', '', { ...d, accept: f.accept.checked }, '/api/signup');
    location.href = `${r.url}#home`;
  });
}

if (MODE === 'shop') bootShop();
else if (MODE === 'admin') bootAdmin();
else if (MODE === 'signup') renderSignup();
else renderLanding();

// Forgiving input for shop codes and usernames: trims pasted spaces and lowercases, so a stray space
// or an auto-capitalised first letter no longer fails the browser's "match the requested format" check.
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || !/^(slug|username|owner_username)$/.test(el.name)) return;
  const v = el.value.trim().toLowerCase().replace(/\s+/g, el.name === 'slug' ? '-' : '');
  if (v !== el.value) el.value = v;
});
document.addEventListener('invalid', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement)) return;
  if (el.name === 'slug' && el.validity.patternMismatch) el.setCustomValidity('ใช้ a-z ตัวเล็ก ตัวเลข และขีด - เท่านั้น ยาว 3–40 ตัว และห้ามขึ้นต้นหรือลงท้ายด้วยขีด');
  else if (/username$/.test(el.name) && el.validity.patternMismatch) el.setCustomValidity('ใช้ a-z ตัวเล็ก ตัวเลข จุด _ หรือ - ยาว 3–40 ตัว (ห้ามมีภาษาไทยหรือช่องว่าง)');
}, true);
document.addEventListener('input', (e) => { if (e.target instanceof HTMLInputElement) e.target.setCustomValidity(''); }, true);
