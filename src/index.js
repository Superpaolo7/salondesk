// SalonDesk — multi-tenant salon management on Cloudflare Workers + D1.
import { ensureSchema } from './db.js';
import {
  PLATFORM, DEFAULT_PREFS, seal, lineCall, getChannel, pushLine, notify, later, apptConfirmText, createLinkCode, handleWebhook, runScheduled,
} from './notify.js';
import qrcode from 'qrcode-generator';
import { inspect as inspectQR, withAmount } from './thaiqr.js';
import {
  HttpError, fail, json, readJson, str, int, optId, isoDate, hhmm, toMinutes, fromMinutes, phone, slugOk,
  bkkToday, utcPlus, randomToken, sha256, hashPassword, safeEqual, checkPasswordStrength, parseCookies,
} from './lib.js';

const SESSION_DAYS = 30;
const MAX_LOGIN_FAILS = 5;
const LOCK_MINUTES = 15;
const PAYMENT_METHODS = ['cash', 'transfer', 'card'];
const APPT_STATUSES = ['confirmed', 'arrived', 'cancelled', 'no_show']; // 'completed' is set by POS only

// ------------------------------------------------------------------ router
const routes = [];
const on = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp(
    '^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$'
  );
  routes.push({ method, re, keys, handler, ...opts });
};

export default {
  // Cloudflare Cron Trigger (wrangler.jsonc → triggers.crons): reminders, daily summaries, expiry alerts
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => { await ensureSchema(env.DB); await runScheduled(env, env.DB); })());
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith('/api/')) {
      // SPA entry points
      if (path === '/' || /^\/(admin|signup)\/?$/.test(path) || /^\/t\/[^/]+\/?$/.test(path)) {
        const page = await env.ASSETS.fetch(new Request(new URL('/', url), { headers: request.headers }));
        const m = path.match(/^\/t\/([^/]+)\/?$/);
        if (m && env.DB) return withShopHead(env, m[1].toLowerCase(), page);
        return page;
      }
      return env.ASSETS.fetch(request);
    }

    try {
      if (!env.DB) fail(500, 'ยังไม่ได้ผูกฐานข้อมูล D1 (binding: DB)');
      await ensureSchema(env.DB);

      // CSRF guard: state-changing requests must be same-origin JSON
      if (request.method !== 'GET') {
        const origin = request.headers.get('origin');
        if (origin && origin !== url.origin) fail(403, 'ไม่อนุญาตคำขอข้ามโดเมน');
      }

      for (const r of routes) {
        if (r.method !== request.method) continue;
        const m = r.re.exec(path);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const c = { request, env, ctx, url, params, db: env.DB };
        if (r.platform) await requirePlatform(c);
        if (r.tenant) await loadTenant(c);
        if (r.auth) await requireAuth(c, r.owner);
        if (r.tenant && !r.allowExpired && subState(c.tenant).state === 'expired') {
          fail(402, c.user?.role === 'staff'
            ? 'ร้านนี้หมดอายุการใช้งาน กรุณาติดต่อเจ้าของร้านเพื่อต่ออายุ'
            : 'หมดช่วงทดลองใช้หรือหมดอายุแพ็กเกจ กรุณาชำระเงินเพื่อใช้งานต่อ', { code: 'subscription_expired' });
        }
        const body = request.method === 'GET' || r.raw ? {} : await readJson(request);
        const out = await r.handler(c, body);
        return out instanceof Response ? out : json({ ok: true, ...out });
      }
      fail(404, 'ไม่พบ API นี้');
    } catch (e) {
      if (e instanceof HttpError) return json({ ok: false, error: e.message, ...e.extra }, e.status);
      const msg = String(e?.message || e);
      if (/UNIQUE constraint failed: sales\.tenant_id, sales\.appointment_id|uq_sales_appointment/.test(msg)) {
        return json({ ok: false, error: 'นัดหมายนี้มีบิลที่ชำระแล้ว ไม่สามารถเปิดบิลซ้ำได้' }, 409);
      }
      if (/uq_customers_phone|customers\.tenant_id, customers\.phone/.test(msg)) {
        return json({ ok: false, error: 'เบอร์โทรนี้มีลูกค้าใช้อยู่แล้ว' }, 409);
      }
      if (/CHECK constraint failed: stock/.test(msg)) {
        return json({ ok: false, error: 'สต็อกสินค้าไม่พอ กรุณาตรวจสอบจำนวนคงเหลือ' }, 409);
      }
      if (/uq_products_sku|products\.tenant_id, products\.sku/.test(msg)) {
        return json({ ok: false, error: 'รหัสสินค้า (SKU) นี้มีอยู่แล้ว' }, 409);
      }
      console.error(e);
      return json({ ok: false, error: 'เกิดข้อผิดพลาดในระบบ' }, 500);
    }
  },
};

// ------------------------------------------------------------------ guards
async function requirePlatform(c) {
  const key = c.request.headers.get('x-admin-key') || '';
  const expected = c.env.PLATFORM_ADMIN_KEY || '';
  if (!expected) fail(503, 'ยังไม่ได้ตั้งค่า PLATFORM_ADMIN_KEY');
  if (!safeEqual(await sha256(key), await sha256(expected))) fail(401, 'รหัสแอดมินไม่ถูกต้อง');
}

async function loadTenant(c) {
  const t = await c.db.prepare('SELECT * FROM tenants WHERE slug=?').bind(c.params.slug).first();
  if (!t) fail(404, 'ไม่พบร้านนี้');
  if (t.status !== 'active') fail(403, 'ร้านนี้ถูกระงับการใช้งาน กรุณาติดต่อผู้ให้บริการ');
  c.tenant = t;
}

const cookieName = 'sd_session';
const cookiePath = (slug) => `/api/t/${slug}`;

async function requireAuth(c, ownerOnly) {
  const token = parseCookies(c.request.headers.get('cookie'))[cookieName];
  if (!token) fail(401, 'กรุณาเข้าสู่ระบบ');
  const row = await c.db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.role, u.active, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash=? AND s.tenant_id=?`
    )
    .bind(await sha256(token), c.tenant.id)
    .first();
  if (!row || !row.active || row.expires_at < utcPlus(0)) fail(401, 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
  c.user = row;
  if (ownerOnly && row.role !== 'owner') fail(403, 'เฉพาะเจ้าของร้านเท่านั้น');
}

const T = { tenant: true, allowExpired: true };          // public shop routes (login, logo…)
const A = { tenant: true, auth: true };
const O = { tenant: true, auth: true, owner: true };
const AX = { tenant: true, auth: true, allowExpired: true };              // usable while expired
const OX = { tenant: true, auth: true, owner: true, allowExpired: true };

// subscription state: paid period wins over trial; dates are UTC 'YYYY-MM-DD HH:MM:SS'
function subState(t) {
  const now = utcPlus(0);
  if (t.paid_until && t.paid_until > now) return { state: 'active', until: t.paid_until, trial_ends_at: t.trial_ends_at, paid_until: t.paid_until };
  if (t.trial_ends_at && t.trial_ends_at > now) return { state: 'trial', until: t.trial_ends_at, trial_ends_at: t.trial_ends_at, paid_until: t.paid_until };
  return { state: 'expired', until: t.paid_until || t.trial_ends_at, trial_ends_at: t.trial_ends_at, paid_until: t.paid_until };
}

function audit(c, action, detail) {
  return c.db
    .prepare('INSERT INTO audit_log(tenant_id,user_id,action,detail) VALUES(?,?,?,?)')
    .bind(c.tenant?.id ?? null, c.user?.id ?? null, action, typeof detail === 'string' ? detail : JSON.stringify(detail));
}

// ------------------------------------------------------------------ platform admin
on('GET', '/api/platform/tenants', async (c) => {
  const { results } = await c.db
    .prepare(
      `SELECT t.id, t.slug, t.name, t.phone, t.email, t.source, t.status, t.plan, t.created_at, t.trial_ends_at, t.paid_until,
        (SELECT MAX(paid_at) FROM payments p WHERE p.tenant_id=t.id AND p.status='successful') AS last_paid_at,
        (SELECT COUNT(*) FROM customers x WHERE x.tenant_id=t.id AND x.active=1) AS customers,
        (SELECT COUNT(*) FROM sales x WHERE x.tenant_id=t.id AND x.status='completed') AS sales
       FROM tenants t ORDER BY t.id DESC`
    )
    .all();
  return { tenants: results.map((t) => ({ ...t, subscription: subState(t) })) };
}, { platform: true });

const RESERVED_SLUGS = new Set(['admin', 'api', 'signup', 'login', 'www', 'app', 'static', 't', 'help', 'support', 'salondesk']);

// shared by platform admin and self-signup
async function createTenant(c, b, source, trialOverride = null) {
  const slug = str(b.slug, { field: 'รหัสร้าน (slug)', required: true, max: 40 }).toLowerCase();
  if (!slugOk(slug)) fail(400, 'รหัสร้านใช้ได้เฉพาะ a-z, 0-9 และ - ยาว 3–40 ตัว (ห้ามขึ้นต้นหรือลงท้ายด้วย -)');
  if (RESERVED_SLUGS.has(slug)) fail(400, 'รหัสร้านนี้สงวนไว้ กรุณาใช้ชื่ออื่น');
  const name = str(b.name, { field: 'ชื่อร้าน', required: true, max: 100 });
  const username = str(b.owner_username, { field: 'ชื่อผู้ใช้เจ้าของร้าน', required: true, max: 40 }).toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) fail(400, 'ชื่อผู้ใช้ใช้ได้เฉพาะ a-z, 0-9, . _ - (3–40 ตัว)');
  const pw = checkPasswordStrength(b.owner_password);
  const email = str(b.email, { field: 'อีเมล', max: 120 });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'อีเมลไม่ถูกต้อง');
  const tel = phone(b.phone);
  const exists = await c.db.prepare('SELECT 1 FROM tenants WHERE slug=?').bind(slug).first();
  if (exists) fail(409, 'รหัสร้านนี้ถูกใช้แล้ว กรุณาเลือกรหัสอื่น', { field: 'slug' });
  const { hash, salt } = await hashPassword(pw);
  const tidSql = '(SELECT id FROM tenants WHERE slug=?)';
  await c.db.batch([
    c.db
      .prepare('INSERT INTO tenants(slug,name,phone,email,source,trial_ends_at) VALUES(?,?,?,?,?,?)')
      .bind(slug, name, tel, email, source, utcPlus((trialOverride ?? (await trialDays(c.db))) * 86400)),
    c.db
      .prepare(`INSERT INTO users(tenant_id,username,display_name,role,password_hash,password_salt) VALUES(${tidSql},?,?,'owner',?,?)`)
      .bind(slug, username, str(b.owner_name, { field: 'ชื่อเจ้าของ', max: 80 }) || username, hash, salt),
    c.db.prepare(`INSERT INTO audit_log(tenant_id,action,detail) VALUES(${tidSql},?,?)`).bind(slug, 'tenant.create', `${source}: ${name}`),
  ]);
  const tenant = await c.db.prepare('SELECT * FROM tenants WHERE slug=?').bind(slug).first();
  const user = await c.db.prepare('SELECT * FROM users WHERE tenant_id=? AND username=?').bind(tenant.id, username).first();
  return { tenant, user };
}

on('POST', '/api/platform/tenants', async (c, b) => {
  const trial = b.trial_days === undefined || b.trial_days === '' ? null : int(b.trial_days, { field: 'จำนวนวันทดลองใช้', min: 0, max: 3650 });
  const { tenant } = await createTenant(c, b, 'admin', trial);
  return { slug: tenant.slug, url: `/t/${tenant.slug}/` };
}, { platform: true });

// ------------------------------------------------------------------ self-signup (public)
const SIGNUP_PER_HOUR = 5;
on('GET', '/api/signup/check', async (c) => {
  const slug = (c.url.searchParams.get('slug') || '').toLowerCase();
  if (!slugOk(slug)) return { available: false, reason: 'ใช้ได้เฉพาะ a-z, 0-9 และ - ยาว 3–40 ตัว' };
  if (RESERVED_SLUGS.has(slug)) return { available: false, reason: 'รหัสนี้สงวนไว้' };
  const t = await c.db.prepare('SELECT 1 FROM tenants WHERE slug=?').bind(slug).first();
  return { available: !t, reason: t ? 'มีร้านใช้รหัสนี้แล้ว' : '' };
});

on('POST', '/api/signup', async (c, b) => {
  if ((c.env.SIGNUP_ENABLED || 'true') === 'false') fail(403, 'ขณะนี้ปิดรับสมัครร้านใหม่ กรุณาติดต่อผู้ให้บริการ');
  if (b.website) fail(400, 'ไม่สามารถสมัครได้'); // honeypot field, humans never fill it
  if (b.accept !== true) fail(400, 'กรุณายอมรับเงื่อนไขการใช้บริการ');
  const ip = c.request.headers.get('cf-connecting-ip') || 'local';
  const att = await c.db.prepare('SELECT * FROM signup_attempts WHERE ip=?').bind(ip).first();
  const windowStart = utcPlus(-3600);
  if (att && att.window_start > windowStart && att.count >= SIGNUP_PER_HOUR) fail(429, 'สมัครหลายครั้งเกินไป กรุณาลองใหม่ภายหลัง');
  await c.db
    .prepare(
      `INSERT INTO signup_attempts(ip,count,window_start) VALUES(?,1,datetime('now'))
       ON CONFLICT(ip) DO UPDATE SET
         count = CASE WHEN window_start > ? THEN count+1 ELSE 1 END,
         window_start = CASE WHEN window_start > ? THEN window_start ELSE datetime('now') END`
    )
    .bind(ip, windowStart, windowStart)
    .run();
  const { tenant, user } = await createTenant(c, b, 'signup');
  later(c, notify(c.env, c.db, PLATFORM, { kind: 'signup', pref: true, title: `🆕 ร้านใหม่สมัคร: ${tenant.name}`, body: `/t/${tenant.slug}/${tenant.phone ? ' · ' + tenant.phone : ''}` }));
  // log the new owner straight in
  return issueSession(c, tenant, user, { slug: tenant.slug, url: `/t/${tenant.slug}/` });
});

on('PUT', '/api/platform/tenants/:id', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const status = b.status ? (['active', 'suspended'].includes(b.status) ? b.status : fail(400, 'สถานะไม่ถูกต้อง')) : null;
  const name = b.name !== undefined ? str(b.name, { field: 'ชื่อร้าน', required: true, max: 100 }) : null;
  await c.db
    .prepare('UPDATE tenants SET status=COALESCE(?,status), name=COALESCE(?,name) WHERE id=?')
    .bind(status, name, id)
    .run();
  if (status === 'suspended') await c.db.prepare('DELETE FROM sessions WHERE tenant_id=?').bind(id).run();
  return {};
}, { platform: true });

// ------------------------------------------------------------------ auth
on('GET', '/api/t/:slug/info', async (c) => ({ shop: shopPublic(c.tenant) }), T);

const shopPublic = (t) => ({ name: t.name, slug: t.slug, phone: t.phone, logo_version: t.logo_version || 0, icon_version: t.icon_version || 0, icon_sig: t.icon_sig || '', theme: parseTheme(t.theme) });

// ---------- shop theme: only known values are stored, so nothing user-typed ever reaches CSS
const THEME_PRESETS = ['rose', 'minimal', 'ocean', 'sage', 'gold', 'blush', 'lavender', 'midnight', 'noir'];
const THEME_FONTS = ['IBM Plex Sans Thai', 'Prompt', 'Kanit', 'Sarabun', 'Noto Sans Thai', 'Mitr', 'Chakra Petch', 'Noto Serif Thai'];
const THEME_CORNERS = ['sharp', 'round', 'soft'];
function parseTheme(raw) {
  try {
    const t = raw ? JSON.parse(raw) : {};
    return {
      preset: THEME_PRESETS.includes(t.preset) ? t.preset : 'rose',
      brand: /^#[0-9a-f]{6}$/i.test(t.brand || '') ? t.brand.toLowerCase() : '',
      font: THEME_FONTS.includes(t.font) ? t.font : 'IBM Plex Sans Thai',
      corners: THEME_CORNERS.includes(t.corners) ? t.corners : 'round',
    };
  } catch {
    return parseTheme('');
  }
}

on('POST', '/api/t/:slug/login', async (c, b) => {
  const username = str(b.username, { field: 'ชื่อผู้ใช้', required: true, max: 40 }).toLowerCase();
  const password = (b.password ?? '').toString();
  const tid = c.tenant.id;
  const att = await c.db.prepare('SELECT * FROM login_attempts WHERE tenant_id=? AND username=?').bind(tid, username).first();
  if (att?.locked_until && att.locked_until > utcPlus(0)) fail(429, `ลองผิดหลายครั้ง กรุณารอ ${LOCK_MINUTES} นาทีแล้วลองใหม่`);

  const u = await c.db.prepare('SELECT * FROM users WHERE tenant_id=? AND username=? AND active=1').bind(tid, username).first();
  const check = await hashPassword(password, u?.password_salt || 'AAAAAAAAAAAAAAAAAAAAAA==');
  if (!u || !safeEqual(check.hash, u.password_hash)) {
    const fails = (att?.fails || 0) + 1;
    await c.db
      .prepare(
        `INSERT INTO login_attempts(tenant_id,username,fails,locked_until) VALUES(?,?,?,?)
         ON CONFLICT(tenant_id,username) DO UPDATE SET fails=excluded.fails, locked_until=excluded.locked_until`
      )
      .bind(tid, username, fails >= MAX_LOGIN_FAILS ? 0 : fails, fails >= MAX_LOGIN_FAILS ? utcPlus(LOCK_MINUTES * 60) : null)
      .run();
    fail(401, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  await c.db.prepare('DELETE FROM login_attempts WHERE tenant_id=? AND username=?').bind(tid, username).run();
  return issueSession(c, c.tenant, u);
}, T);

async function issueSession(c, tenant, u, extra = {}) {
  const token = randomToken();
  await c.db.batch([
    c.db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')"),
    c.db
      .prepare('INSERT INTO sessions(token_hash,user_id,tenant_id,expires_at) VALUES(?,?,?,?)')
      .bind(await sha256(token), u.id, tenant.id, utcPlus(SESSION_DAYS * 86400)),
  ]);
  const secure = c.url.protocol === 'https:' ? '; Secure' : '';
  return json(
    { ok: true, ...extra, user: { id: u.id, username: u.username, display_name: u.display_name, role: u.role } },
    200,
    { 'set-cookie': `${cookieName}=${token}; Path=${cookiePath(tenant.slug)}; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure}` }
  );
}

on('POST', '/api/t/:slug/logout', async (c) => {
  const token = parseCookies(c.request.headers.get('cookie'))[cookieName];
  if (token) await c.db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256(token)).run();
  return json({ ok: true }, 200, { 'set-cookie': `${cookieName}=; Path=${cookiePath(c.tenant.slug)}; HttpOnly; SameSite=Strict; Max-Age=0` });
}, T);

on('GET', '/api/t/:slug/me', async (c) => ({
  user: c.user,
  shop: shopPublic(c.tenant),
  subscription: subState(c.tenant),
  today: bkkToday(),
}), AX);

on('PUT', '/api/t/:slug/me/password', async (c, b) => {
  const u = await c.db.prepare('SELECT * FROM users WHERE id=?').bind(c.user.id).first();
  const check = await hashPassword((b.current_password ?? '').toString(), u.password_salt);
  if (!safeEqual(check.hash, u.password_hash)) fail(400, 'รหัสผ่านเดิมไม่ถูกต้อง');
  const { hash, salt } = await hashPassword(checkPasswordStrength(b.new_password));
  await c.db.batch([
    c.db.prepare('UPDATE users SET password_hash=?, password_salt=? WHERE id=?').bind(hash, salt, u.id),
    c.db.prepare('DELETE FROM sessions WHERE user_id=?').bind(u.id),
  ]);
  return {};
}, AX);

// ------------------------------------------------------------------ shop & users (owner)
on('PUT', '/api/t/:slug/shop', async (c, b) => {
  await c.db
    .prepare('UPDATE tenants SET name=?, phone=? WHERE id=?')
    .bind(str(b.name, { field: 'ชื่อร้าน', required: true, max: 100 }), phone(b.phone), c.tenant.id)
    .run();
  return {};
}, O);

on('GET', '/api/t/:slug/users', async (c) => {
  const { results } = await c.db
    .prepare('SELECT id,username,display_name,role,active,created_at FROM users WHERE tenant_id=? ORDER BY role DESC, id')
    .bind(c.tenant.id)
    .all();
  return { users: results };
}, O);

on('POST', '/api/t/:slug/users', async (c, b) => {
  const username = str(b.username, { field: 'ชื่อผู้ใช้', required: true, max: 40 }).toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) fail(400, 'ชื่อผู้ใช้ใช้ได้เฉพาะ a-z, 0-9, . _ - (3–40 ตัว)');
  const role = b.role === 'owner' ? 'owner' : 'staff';
  const { hash, salt } = await hashPassword(checkPasswordStrength(b.password));
  const dup = await c.db.prepare('SELECT 1 FROM users WHERE tenant_id=? AND username=?').bind(c.tenant.id, username).first();
  if (dup) fail(409, 'ชื่อผู้ใช้นี้มีอยู่แล้ว');
  await c.db.batch([
    c.db
      .prepare('INSERT INTO users(tenant_id,username,display_name,role,password_hash,password_salt) VALUES(?,?,?,?,?,?)')
      .bind(c.tenant.id, username, str(b.display_name, { field: 'ชื่อที่แสดง', max: 80 }) || username, role, hash, salt),
    audit(c, 'user.create', username),
  ]);
  return {};
}, O);

on('PUT', '/api/t/:slug/users/:id', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const u = await c.db.prepare('SELECT * FROM users WHERE id=? AND tenant_id=?').bind(id, c.tenant.id).first();
  if (!u) fail(404, 'ไม่พบผู้ใช้');
  if (id === c.user.id && (b.active === false || b.role === 'staff')) fail(400, 'ไม่สามารถปิดใช้งานหรือลดสิทธิ์บัญชีตัวเองได้');
  const stmts = [];
  if (b.password) {
    const { hash, salt } = await hashPassword(checkPasswordStrength(b.password));
    stmts.push(c.db.prepare('UPDATE users SET password_hash=?, password_salt=? WHERE id=?').bind(hash, salt, id));
    stmts.push(c.db.prepare('DELETE FROM sessions WHERE user_id=?').bind(id));
  }
  stmts.push(
    c.db
      .prepare('UPDATE users SET display_name=COALESCE(?,display_name), role=COALESCE(?,role), active=COALESCE(?,active) WHERE id=?')
      .bind(
        b.display_name !== undefined ? str(b.display_name, { field: 'ชื่อที่แสดง', required: true, max: 80 }) : null,
        b.role ? (b.role === 'owner' ? 'owner' : 'staff') : null,
        b.active === undefined ? null : b.active ? 1 : 0,
        id
      )
  );
  if (b.active === false) stmts.push(c.db.prepare('DELETE FROM sessions WHERE user_id=?').bind(id));
  stmts.push(audit(c, 'user.update', { id, fields: Object.keys(b).filter((k) => k !== 'password') }));
  await c.db.batch(stmts);
  return {};
}, O);

// ------------------------------------------------------------------ billing (subscription + TrueMoney via Opn Payments)
async function trialDays(db) {
  const v = await db.prepare("SELECT value FROM platform_settings WHERE key='trial_days'").first('value');
  return Math.max(0, Number(v ?? 14) || 0);
}

const provider = (env) => (env.PAYMENT_PROVIDER || (env.OMISE_SECRET_KEY ? 'omise' : '')).toLowerCase();

async function omise(env, method, path, form) {
  if (!env.OMISE_SECRET_KEY) fail(503, 'ยังไม่ได้ตั้งค่า OMISE_SECRET_KEY');
  const res = await fetch((env.OMISE_API_BASE || 'https://api.omise.co') + path, {
    method,
    headers: {
      authorization: 'Basic ' + btoa(env.OMISE_SECRET_KEY + ':'),
      'content-type': 'application/x-www-form-urlencoded',
      'omise-version': '2019-05-29',
    },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || d.object === 'error') {
    console.error('omise error', res.status, d);
    fail(502, `ระบบชำระเงินขัดข้อง${d.message ? ': ' + d.message : ''} กรุณาลองใหม่`);
  }
  return d;
}

// Add the paid days exactly once, however many times success is reported (webhook + return page + retries).
async function applyPayment(c, pay, status, failureMessage = null) {
  if (status === 'successful') {
    const claim = await c.db
      .prepare("UPDATE payments SET status='successful', applied=1, paid_at=datetime('now') WHERE id=? AND applied=0")
      .bind(pay.id)
      .run();
    if (!claim.meta.changes) return;
    // new period starts at whichever is later: now, end of current paid period, end of trial
    const t = await c.db
      .prepare(
        `UPDATE tenants SET paid_until = datetime(max(datetime('now'), COALESCE(paid_until,''), COALESCE(trial_ends_at,'')), '+' || ? || ' days')
         WHERE id=? RETURNING paid_until`
      )
      .bind(pay.days, pay.tenant_id)
      .first();
    await c.db.batch([
      c.db
        .prepare(`UPDATE payments SET period_end=?, period_start=datetime(?, '-' || days || ' days') WHERE id=?`)
        .bind(t.paid_until, t.paid_until, pay.id),
      c.db.prepare('INSERT INTO audit_log(tenant_id,action,detail) VALUES(?,?,?)').bind(pay.tenant_id, 'billing.paid', `${pay.provider} #${pay.id} ${pay.amount}฿ +${pay.days}d → ${t.paid_until}`),
    ]);
    const shop = await c.db.prepare('SELECT name FROM tenants WHERE id=?').bind(pay.tenant_id).first('name');
    later(c, Promise.all([
      notify(c.env, c.db, pay.tenant_id, { kind: 'payment', title: 'ชำระค่าแพ็กเกจสำเร็จ', body: `${pay.plan_name} · ใช้งานได้ถึง ${t.paid_until.slice(0, 10)}`, link: '#billing' }),
      notify(c.env, c.db, PLATFORM, { kind: 'payment', pref: true, title: `💰 ${shop} ชำระ ${pay.amount.toLocaleString()} บาท`, body: `${pay.plan_name} (${pay.provider})` }),
    ]));
  } else if (status === 'failed' || status === 'expired') {
    await c.db
      .prepare("UPDATE payments SET status=?, failure_message=? WHERE id=? AND status='pending'")
      .bind(status, failureMessage, pay.id)
      .run();
  }
}

// ask the provider for the real status (never trust a webhook body or a redirect alone)
async function refreshPayment(c, pay) {
  // also re-check payments we marked expired locally: the customer may still have paid in the TrueMoney app
  if (pay.applied || !pay.charge_id) return;
  if (pay.provider === 'omise') {
    const ch = await omise(c.env, 'GET', `/charges/${encodeURIComponent(pay.charge_id)}`);
    if (ch.metadata?.payment_id && String(ch.metadata.payment_id) !== String(pay.id)) fail(409, 'ข้อมูลการชำระเงินไม่ตรงกัน');
    if (ch.status === 'successful' && ch.paid && Number(ch.amount) === pay.amount * 100 && String(ch.currency).toUpperCase() === 'THB') {
      await applyPayment(c, pay, 'successful');
    } else if (ch.status === 'failed' || ch.status === 'expired' || ch.status === 'reversed') {
      await applyPayment(c, pay, ch.status === 'reversed' ? 'failed' : ch.status, ch.failure_message || ch.failure_code || null);
    }
  }
}

const PAYMENT_COLS = 'id, plan_code, plan_name, amount, days, provider, method, status, period_start, period_end, failure_message, note, created_at, paid_at, slip_status, slip_note';

on('GET', '/api/t/:slug/billing', async (c) => {
  const [plans, pays] = await Promise.all([
    c.db.prepare('SELECT code, name, price, days FROM plans WHERE active=1 ORDER BY sort_order, price').all(),
    c.db.prepare(`SELECT ${PAYMENT_COLS} FROM payments WHERE tenant_id=? ORDER BY id DESC LIMIT 24`).bind(c.tenant.id).all(),
  ]);
  const qr = await qrSettings(c.db);
  return {
    subscription: subState(c.tenant), plans: plans.results, payments: pays.results,
    checkout_enabled: !!provider(c.env),
    qr_enabled: qr.enabled, qr_name: qr.enabled ? qr.name : '',
  };
}, OX);

on('POST', '/api/t/:slug/billing/checkout', async (c, b) => {
  if (b.method === 'qr') return qrCheckout(c, b);
  const prov = provider(c.env);
  if (!prov) fail(503, 'ยังไม่เปิดรับชำระเงินออนไลน์ กรุณาติดต่อผู้ให้บริการ');
  if (prov === 'mock' && !/^(localhost|127\.0\.0\.1)$/.test(c.url.hostname) && c.env.ALLOW_MOCK_PAYMENTS !== 'true') {
    fail(503, 'โหมดทดสอบการชำระเงินใช้ได้เฉพาะในเครื่องทดสอบ');
  }
  const plan = await c.db.prepare('SELECT * FROM plans WHERE code=? AND active=1').bind(str(b.plan_code, { field: 'แพ็กเกจ', required: true, max: 40 })).first();
  if (!plan) fail(400, 'ไม่พบแพ็กเกจ');
  // don't stack many open checkouts: expire this shop's older pending ones first
  await expireOpenCheckouts(c);
  const pay = await c.db
    .prepare('INSERT INTO payments(tenant_id,plan_code,plan_name,amount,days,provider,method) VALUES(?,?,?,?,?,?,?) RETURNING *')
    .bind(c.tenant.id, plan.code, plan.name, plan.price, plan.days, prov, 'truemoney')
    .first();
  const returnUri = `${c.url.origin}/t/${c.tenant.slug}/#billing?pay=${pay.id}`;
  let chargeId, authorizeUri;
  if (prov === 'omise') {
    const ch = await omise(c.env, 'POST', '/charges', {
      amount: String(plan.price * 100), // satang
      currency: 'THB',
      'source[type]': 'truemoney_jumpapp',
      return_uri: returnUri,
      description: `SalonDesk ${plan.name} - ${c.tenant.name}`.slice(0, 255),
      'metadata[payment_id]': String(pay.id),
      'metadata[tenant]': c.tenant.slug,
    });
    chargeId = ch.id;
    authorizeUri = ch.authorize_uri;
  } else if (prov === 'mock') {
    chargeId = `mock_${pay.id}_${randomToken(4)}`;
    authorizeUri = `${c.url.origin}/api/billing/mock/${pay.id}?return=${encodeURIComponent(returnUri)}`;
  } else fail(503, `ไม่รู้จักผู้ให้บริการชำระเงิน "${prov}"`);
  if (!authorizeUri) fail(502, 'ระบบชำระเงินไม่ส่งลิงก์ชำระเงินกลับมา');
  await c.db.prepare('UPDATE payments SET charge_id=? WHERE id=?').bind(chargeId, pay.id).run();
  return { payment_id: pay.id, authorize_uri: authorizeUri };
}, OX);

on('GET', '/api/t/:slug/billing/payments/:id', async (c) => {
  const pay = await c.db.prepare('SELECT * FROM payments WHERE id=? AND tenant_id=?').bind(int(c.params.id, { field: 'id', min: 1 }), c.tenant.id).first();
  if (!pay) fail(404, 'ไม่พบรายการชำระเงิน');
  await refreshPayment(c, pay);
  const [p, t] = await Promise.all([
    c.db.prepare(`SELECT ${PAYMENT_COLS} FROM payments WHERE id=?`).bind(pay.id).first(),
    c.db.prepare('SELECT * FROM tenants WHERE id=?').bind(c.tenant.id).first(),
  ]);
  return { payment: p, subscription: subState(t) };
}, OX);

// Opn Payments (Omise) webhook — set https://<your-domain>/api/billing/webhook/omise in the Opn dashboard
on('POST', '/api/billing/webhook/omise', async (c, b) => {
  const chargeId = b?.data?.object === 'charge' ? b.data.id : null;
  if (!chargeId || !/^chrg_[a-z0-9_]+$/i.test(chargeId)) return { ignored: true };
  const pay = await c.db.prepare("SELECT * FROM payments WHERE provider='omise' AND charge_id=?").bind(chargeId).first();
  if (!pay) return { ignored: true };
  await refreshPayment(c, pay); // re-fetches the charge from Opn with our secret key
  return {};
});

// Local test provider: simulates the TrueMoney approval page. Only when PAYMENT_PROVIDER=mock.
on('GET', '/api/billing/mock/:id', async (c) => {
  if (provider(c.env) !== 'mock') fail(404, 'ไม่พบ API นี้');
  const id = int(c.params.id, { field: 'id', min: 1 });
  const pay = await c.db.prepare("SELECT * FROM payments WHERE id=? AND provider='mock'").bind(id).first();
  if (!pay) fail(404, 'ไม่พบรายการ');
  const back = c.url.searchParams.get('return') || '/';
  if (!back.startsWith(c.url.origin + '/')) fail(400, 'return ไม่ถูกต้อง');
  const result = c.url.searchParams.get('result');
  if (result) {
    await applyPayment(c, pay, result === 'success' ? 'successful' : 'failed', result === 'success' ? null : 'ผู้ใช้ยกเลิกการชำระเงิน (ทดสอบ)');
    return Response.redirect(back, 302);
  }
  const link = (r) => `/api/billing/mock/${id}?result=${r}&return=${encodeURIComponent(back)}`;
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TrueMoney (ทดสอบ)</title>
     <body style="font-family:system-ui;background:#ff8300;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0">
     <div style="background:#fff;color:#222;padding:28px;border-radius:18px;max-width:340px;text-align:center">
     <p style="color:#ff8300;font-weight:700;margin:0">TrueMoney · โหมดทดสอบ</p><h2>${pay.plan_name}</h2><p style="font-size:32px;margin:6px 0">${pay.amount.toLocaleString()} ฿</p>
     <a href="${link('success')}" style="display:block;background:#ff8300;color:#fff;padding:12px;border-radius:10px;text-decoration:none;margin-top:16px">ยืนยันชำระเงิน</a>
     <a href="${link('fail')}" style="display:block;color:#888;margin-top:12px">ยกเลิก</a></div></body>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }
  );
});

// ---------- pay by QR (PromptPay / TrueMoney) + slip check
// payments waiting on a slip under review are kept; other unfinished checkouts are closed
function expireOpenCheckouts(c) {
  return c.db
    .prepare("UPDATE payments SET status='expired', failure_message='เริ่มชำระรายการใหม่แทน' WHERE tenant_id=? AND status='pending' AND slip_status IS NULL")
    .bind(c.tenant.id)
    .run();
}

async function qrSettings(db) {
  const { results } = await db.prepare("SELECT key, value FROM platform_settings WHERE key LIKE 'qr_%'").all();
  const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
  return {
    enabled: m.qr_enabled === '1' && !!m.qr_payload,
    payload: m.qr_payload || '',
    name: m.qr_name || '',
    match: (m.qr_receiver_match || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
  };
}

async function qrCheckout(c, b) {
  const qr = await qrSettings(c.db);
  if (!qr.enabled) fail(503, 'ยังไม่เปิดรับชำระผ่าน QR');
  const plan = await c.db.prepare('SELECT * FROM plans WHERE code=? AND active=1').bind(str(b.plan_code, { field: 'แพ็กเกจ', required: true, max: 40 })).first();
  if (!plan) fail(400, 'ไม่พบแพ็กเกจ');
  await expireOpenCheckouts(c);
  const pay = await c.db
    .prepare("INSERT INTO payments(tenant_id,plan_code,plan_name,amount,days,provider,method) VALUES(?,?,?,?,?,'qr','promptpay') RETURNING id")
    .bind(c.tenant.id, plan.code, plan.name, plan.price, plan.days)
    .first();
  return { payment_id: pay.id, method: 'qr' };
}

on('GET', '/api/t/:slug/billing/payments/:id/qr.svg', async (c) => {
  const pay = await c.db
    .prepare("SELECT * FROM payments WHERE id=? AND tenant_id=? AND provider='qr'")
    .bind(int(c.params.id, { field: 'id', min: 1 }), c.tenant.id)
    .first();
  if (!pay || pay.status !== 'pending') fail(404, 'ไม่พบรายการที่รอชำระ');
  const qr = await qrSettings(c.db);
  if (!qr.payload) fail(503, 'ยังไม่ได้ตั้งค่า QR รับเงิน');
  const code = qrcode(0, 'M');
  code.addData(withAmount(qr.payload, pay.amount));
  code.make();
  return new Response(code.createSvgTag({ cellSize: 8, margin: 4, scalable: true }), {
    headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'" },
  });
}, OX);

const SLIP_MAX_BYTES = 1_500_000;

function slipProvider(env) {
  return (env.SLIP_PROVIDER || (env.EASYSLIP_API_KEY ? 'easyslip' : '')).toLowerCase();
}

// Returns { found, amount (satang), ref, receiver (lower-case text), date (ms|null), duplicate, error }
async function readSlip(c, bytes, mime, pay) {
  const prov = slipProvider(c.env);
  if (prov === 'mock') {
    // local testing only: pretend the slip shows the exact amount; the same image always has the same ref
    return { found: true, amount: pay.amount * 100, ref: 'MOCK' + (await sha256(String.fromCharCode(...bytes.slice(0, 4096)))).slice(0, 16), receiver: 'mock ' + (c.env.MOCK_RECEIVER || ''), date: Date.now(), duplicate: false };
  }
  if (prov !== 'easyslip') return { found: false, error: 'ยังไม่ได้ตั้งค่าระบบตรวจสลิป' };
  const base = c.env.EASYSLIP_API_BASE || 'https://api.easyslip.com/v2';
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const body = JSON.stringify({ base64: `data:${mime};base64,${btoa(bin)}`, checkDuplicate: true });
  for (const path of ['/verify/bank', '/verify/truewallet']) {
    let res, d;
    try {
      res = await fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${c.env.EASYSLIP_API_KEY}`, 'content-type': 'application/json' }, body });
      d = await res.json();
    } catch (e) {
      return { found: false, error: 'เชื่อมต่อระบบตรวจสลิปไม่ได้' };
    }
    const code = d?.error?.code || d?.message;
    if (!res.ok || d.success === false || (d.status && d.status !== 200)) {
      if (/SLIP_NOT_FOUND|slip_not_found|not.?found|invalid_payload/i.test(String(code))) continue; // try the TrueMoney slip check next
      return { found: false, error: `ระบบตรวจสลิปตอบกลับ: ${String(d?.error?.message || code || res.status).slice(0, 120)}` };
    }
    const x = d.data || {};
    const raw = x.rawSlip || x;
    const amt = Number(x.amountInSlip ?? raw.amount?.amount ?? raw.amount ?? x.amount?.amount ?? NaN);
    const when = raw.date || raw.transDate || x.date || null;
    return {
      found: true,
      amount: Number.isFinite(amt) ? Math.round(amt * 100) : null,
      ref: raw.transRef || raw.transactionId || x.transRef || x.transactionId || null,
      receiver: JSON.stringify(raw.receiver || x.receiver || {}).toLowerCase(),
      date: when && !Number.isNaN(Date.parse(when)) ? Date.parse(when) : null,
      duplicate: !!(x.isDuplicate ?? raw.isDuplicate),
    };
  }
  return { found: false, error: 'อ่านสลิปไม่ได้ (ไม่พบ QR ตรวจสอบบนสลิป)' };
}

on('POST', '/api/t/:slug/billing/payments/:id/slip', async (c) => {
  const pay = await c.db
    .prepare("SELECT * FROM payments WHERE id=? AND tenant_id=? AND provider='qr'")
    .bind(int(c.params.id, { field: 'id', min: 1 }), c.tenant.id)
    .first();
  if (!pay) fail(404, 'ไม่พบรายการชำระเงิน');
  if (pay.status !== 'pending' || (pay.slip_status && pay.slip_status !== 'review')) fail(409, 'รายการนี้ปิดไปแล้ว กรุณาเริ่มชำระใหม่');
  const bytes = new Uint8Array(await c.request.arrayBuffer());
  if (!bytes.length) fail(400, 'ไม่พบไฟล์สลิป');
  if (bytes.length > SLIP_MAX_BYTES) fail(413, 'ไฟล์สลิปใหญ่เกินไป');
  const mime = sniffImage(bytes) || fail(400, 'รองรับเฉพาะรูป PNG, JPG หรือ WebP');
  await c.db
    .prepare(`INSERT INTO payment_slips(payment_id,mime,data) VALUES(?,?,?) ON CONFLICT(payment_id) DO UPDATE SET mime=excluded.mime, data=excluded.data, created_at=datetime('now')`)
    .bind(pay.id, mime, bytes)
    .run();

  const r = await readSlip(c, bytes, mime, pay);
  const qr = await qrSettings(c.db);
  const toReview = async (why) => {
    await c.db.prepare("UPDATE payments SET slip_status='review', slip_note=?, slip_amount=? WHERE id=?").bind(why, r.amount ?? null, pay.id).run();
    await c.db.prepare('INSERT INTO audit_log(tenant_id,action,detail) VALUES(?,?,?)').bind(pay.tenant_id, 'billing.slip_review', `#${pay.id} ${why}`).run();
    later(c, notify(c.env, c.db, PLATFORM, { kind: 'slip_review', pref: true, dedupe: `slip:${pay.id}`, title: `🧾 สลิปรอตรวจ: ${c.tenant.name} ${pay.amount.toLocaleString()} บาท`, body: why }));
    return { result: 'review', message: 'ได้รับสลิปแล้ว รอผู้ให้บริการตรวจสอบ ปกติไม่เกิน 1 วันทำการ' };
  };
  const reject = async (why) => {
    await c.db
      .prepare("UPDATE payments SET slip_status='rejected', status='failed', failure_message=?, slip_note=? WHERE id=? AND status='pending'")
      .bind(why, why, pay.id)
      .run();
    return { result: 'rejected', message: why };
  };

  if (!r.found) return toReview(r.error || 'ตรวจสลิปอัตโนมัติไม่ได้');
  if (r.duplicate) return reject('สลิปนี้ถูกใช้ไปแล้ว');
  if (r.ref) {
    const used = await c.db.prepare('SELECT id FROM payments WHERE slip_ref=? AND id<>?').bind(r.ref, pay.id).first();
    if (used) return reject('สลิปนี้ถูกใช้ไปแล้ว');
  }
  if (r.amount !== pay.amount * 100) return toReview(`ยอดในสลิป ${r.amount === null ? 'อ่านไม่ได้' : (r.amount / 100).toLocaleString() + ' บาท'} ไม่ตรงกับ ${pay.amount.toLocaleString()} บาท`);
  if (!r.ref) return toReview('ไม่พบเลขอ้างอิงรายการในสลิป');
  if (qr.match.length && !qr.match.some((t) => r.receiver.includes(t))) return toReview('ผู้รับเงินในสลิปไม่ตรงกับบัญชีรับเงิน');
  const created = Date.parse(pay.created_at.replace(' ', 'T') + 'Z');
  if (r.date && r.date < created - 15 * 60_000) return toReview('สลิปโอนก่อนเริ่มรายการชำระเงิน');

  try {
    await c.db.prepare("UPDATE payments SET slip_status='verified', slip_ref=?, slip_amount=? WHERE id=?").bind(r.ref, r.amount, pay.id).run();
  } catch (e) {
    if (/UNIQUE/.test(String(e?.message))) return reject('สลิปนี้ถูกใช้ไปแล้ว');
    throw e;
  }
  await applyPayment(c, pay, 'successful');
  return { result: 'paid', message: 'ชำระเงินสำเร็จ' };
}, OX);

// ---------- platform admin: QR settings & slip review
on('GET', '/api/platform/qr', async (c) => {
  const qr = await qrSettings(c.db);
  let info = null;
  try { info = qr.payload ? inspectQR(qr.payload) : null; } catch (e) { info = { error: e.message }; }
  const { results: review } = await c.db
    .prepare(
      `SELECT p.id, p.plan_name, p.amount, p.slip_note, p.slip_amount, p.created_at, t.name AS shop_name, t.slug
       FROM payments p JOIN tenants t ON t.id=p.tenant_id WHERE p.slip_status='review' AND p.status='pending' ORDER BY p.id`
    )
    .all();
  return { ...qr, match: qr.match.join(', '), info, slip_provider: slipProvider(c.env) || null, review };
}, { platform: true });

on('PUT', '/api/platform/qr', async (c, b) => {
  const payload = str(b.payload, { field: 'ข้อมูล QR', max: 512 }).replace(/\s+/g, '');
  let info = null;
  if (payload) {
    try { info = inspectQR(payload); } catch (e) { fail(400, `QR ใช้ไม่ได้: ${e.message}`); }
  }
  const enabled = b.enabled === true && !!payload;
  const rows = [
    ['qr_enabled', enabled ? '1' : '0'],
    ['qr_payload', payload],
    ['qr_name', str(b.name, { field: 'ชื่อบัญชีรับเงิน', max: 100 })],
    ['qr_receiver_match', str(b.match, { field: 'คำที่ใช้ตรวจผู้รับ', max: 200 })],
  ];
  await c.db.batch(rows.map(([k, v]) => c.db.prepare('INSERT INTO platform_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(k, v)));
  return { info };
}, { platform: true });

on('GET', '/api/platform/payments/:id/slip', async (c) => {
  const row = await c.db.prepare('SELECT mime, data FROM payment_slips WHERE payment_id=?').bind(int(c.params.id, { field: 'id', min: 1 })).first();
  if (!row) fail(404, 'ไม่พบสลิป');
  return new Response(new Uint8Array(row.data), { headers: { 'content-type': row.mime, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}, { platform: true });

on('POST', '/api/platform/payments/:id/review', async (c, b) => {
  const pay = await c.db.prepare("SELECT * FROM payments WHERE id=? AND provider='qr'").bind(int(c.params.id, { field: 'id', min: 1 })).first();
  if (!pay) fail(404, 'ไม่พบรายการ');
  if (pay.status !== 'pending') fail(409, 'รายการนี้ปิดไปแล้ว');
  if (b.decision === 'approve') {
    await c.db.prepare("UPDATE payments SET slip_status='approved', slip_note=COALESCE(?,slip_note) WHERE id=?").bind(str(b.note, { field: 'หมายเหตุ', max: 300 }) || null, pay.id).run();
    await applyPayment(c, pay, 'successful');
  } else if (b.decision === 'reject') {
    const why = str(b.note, { field: 'เหตุผล', required: true, max: 300 });
    await c.db.prepare("UPDATE payments SET slip_status='rejected', status='failed', failure_message=?, slip_note=? WHERE id=? AND status='pending'").bind(why, why, pay.id).run();
  } else fail(400, 'กรุณาเลือกอนุมัติหรือปฏิเสธ');
  return {};
}, { platform: true });

// ---------- platform admin: plans, trial, manual payments
on('GET', '/api/platform/billing', async (c) => {
  const [plans, recent] = await Promise.all([
    c.db.prepare('SELECT * FROM plans ORDER BY sort_order, price').all(),
    c.db
      .prepare(`SELECT p.${PAYMENT_COLS.split(', ').join(', p.')}, t.name AS shop_name, t.slug FROM payments p JOIN tenants t ON t.id=p.tenant_id ORDER BY p.id DESC LIMIT 50`)
      .all(),
  ]);
  return { trial_days: await trialDays(c.db), plans: plans.results, payments: recent.results, provider: provider(c.env) || null };
}, { platform: true });

on('PUT', '/api/platform/settings', async (c, b) => {
  const days = int(b.trial_days, { field: 'จำนวนวันทดลองใช้', min: 0, max: 365 });
  await c.db.prepare("INSERT INTO platform_settings(key,value) VALUES('trial_days',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(days)).run();
  return { trial_days: days };
}, { platform: true });

on('PUT', '/api/platform/plans/:code', async (c, b) => {
  const code = c.params.code.toLowerCase();
  if (!/^[a-z0-9_-]{2,40}$/.test(code)) fail(400, 'รหัสแพ็กเกจใช้ได้เฉพาะ a-z 0-9 _ -');
  await c.db
    .prepare(
      `INSERT INTO plans(code,name,price,days,active,sort_order) VALUES(?,?,?,?,?,?)
       ON CONFLICT(code) DO UPDATE SET name=excluded.name, price=excluded.price, days=excluded.days, active=excluded.active, sort_order=excluded.sort_order`
    )
    .bind(
      code,
      str(b.name, { field: 'ชื่อแพ็กเกจ', required: true, max: 80 }),
      int(b.price, { field: 'ราคา', min: 20, max: 100_000 }),
      int(b.days, { field: 'จำนวนวัน', min: 1, max: 3650 }),
      b.active === false ? 0 : 1,
      int(b.sort_order ?? 0, { field: 'ลำดับ', min: 0, max: 999 })
    )
    .run();
  return {};
}, { platform: true });

on('POST', '/api/platform/tenants/:id/trial', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const days = int(b.days, { field: 'จำนวนวัน', min: 1, max: 3650 });
  // extend from whichever is later: now or the current trial end
  const t = await c.db
    .prepare(
      `UPDATE tenants SET trial_ends_at = datetime(max(datetime('now'), COALESCE(trial_ends_at,'')), '+' || ? || ' days')
       WHERE id=? RETURNING trial_ends_at`
    )
    .bind(days, id)
    .first();
  if (!t) fail(404, 'ไม่พบร้าน');
  await c.db.prepare('INSERT INTO audit_log(tenant_id,action,detail) VALUES(?,?,?)').bind(id, 'billing.trial', `+${days}d → ${t.trial_ends_at}`).run();
  return { trial_ends_at: t.trial_ends_at };
}, { platform: true });

// record a payment received outside the system (bank transfer, cash) and extend the shop
on('POST', '/api/platform/tenants/:id/payments', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const t = await c.db.prepare('SELECT id FROM tenants WHERE id=?').bind(id).first();
  if (!t) fail(404, 'ไม่พบร้าน');
  const pay = await c.db
    .prepare("INSERT INTO payments(tenant_id,plan_code,plan_name,amount,days,provider,method,note) VALUES(?,?,?,?,?,'manual',?,?) RETURNING *")
    .bind(
      id, null,
      str(b.plan_name, { field: 'รายการ', max: 80 }) || 'ชำระนอกระบบ',
      int(b.amount ?? 0, { field: 'จำนวนเงิน', min: 0, max: 1_000_000 }),
      int(b.days, { field: 'จำนวนวัน', min: 1, max: 3650 }),
      ['transfer', 'cash', 'other'].includes(b.method) ? b.method : 'transfer',
      str(b.note, { field: 'หมายเหตุ', max: 300 })
    )
    .first();
  await applyPayment(c, pay, 'successful');
  return { id: pay.id };
}, { platform: true });

on('GET', '/api/platform/tenants/:id/payments', async (c) => {
  const { results } = await c.db
    .prepare(`SELECT ${PAYMENT_COLS} FROM payments WHERE tenant_id=? ORDER BY id DESC LIMIT 50`)
    .bind(int(c.params.id, { field: 'id', min: 1 }))
    .all();
  return { payments: results };
}, { platform: true });

on('PUT', '/api/t/:slug/theme', async (c, b) => {
  if (b.preset !== undefined && !THEME_PRESETS.includes(b.preset)) fail(400, 'ไม่พบธีมนี้');
  if (b.brand && !/^#[0-9a-f]{6}$/i.test(b.brand)) fail(400, 'รหัสสีไม่ถูกต้อง (ต้องเป็น #RRGGBB)');
  if (b.font !== undefined && !THEME_FONTS.includes(b.font)) fail(400, 'ไม่รองรับฟอนต์นี้');
  if (b.corners !== undefined && !THEME_CORNERS.includes(b.corners)) fail(400, 'รูปแบบมุมไม่ถูกต้อง');
  const theme = parseTheme(JSON.stringify(b));
  await c.db.batch([
    c.db.prepare('UPDATE tenants SET theme=? WHERE id=?').bind(JSON.stringify(theme), c.tenant.id),
    audit(c, 'shop.theme', theme),
  ]);
  return { theme };
}, O);

// ------------------------------------------------------------------ notifications & LINE
async function afterAppointmentCreated(c, id) {
  const a = await c.db.prepare(`${APPT_SELECT} WHERE a.id=?`).bind(id).first();
  if (!a) return;
  await notify(c.env, c.db, c.tenant.id, {
    kind: 'appt_new', pref: 'owner_new_appt', link: `#appointments?date=${a.appt_date}`,
    title: `📅 นัดใหม่: ${a.full_name}`,
    body: `${a.appt_date} ${a.start_time} น. · ${a.services || '-'}${a.staff_name ? ' · ช่าง' + a.staff_name : ''} (บันทึกโดย ${c.user.display_name})`,
  });
  const cust = await c.db.prepare('SELECT line_user_id FROM customers WHERE id=?').bind(a.customer_id).first('line_user_id');
  if (!cust) return;
  const ch = await getChannel(c.env, c.db, c.tenant.id);
  if (ch?.prefs.cust_confirm) await pushLine(c.env, c.db, c.tenant.id, cust, apptConfirmText(c.tenant.name, a), 'appt_confirm', `appt:${a.id}:confirm`, ch);
}

async function checkLowStock(c, ids) {
  const uniq = [...new Set(ids)].filter(Boolean);
  if (!uniq.length) return;
  const { results } = await c.db
    .prepare(`SELECT id, name, stock, unit, base_unit, pack_size, reorder_level FROM products WHERE tenant_id=? AND active=1 AND stock <= reorder_level * pack_size AND id IN (${uniq.map(() => '?').join(',')})`)
    .bind(c.tenant.id, ...uniq)
    .all();
  for (const p of results) {
    const left = p.pack_size > 1 ? `${Math.floor(p.stock / p.pack_size)} ${p.unit} ${p.stock % p.pack_size} ${p.base_unit}` : `${p.stock} ${p.unit}`;
    await notify(c.env, c.db, c.tenant.id, {
      kind: 'low_stock', pref: 'owner_low_stock', dedupe: `low:${p.id}:${bkkToday()}`, link: '#stock?f=low',
      title: `📦 ${p.stock ? 'ใกล้หมด' : 'หมดแล้ว'}: ${p.name}`, body: `เหลือ ${left} (สั่งเมื่อเหลือ ${p.reorder_level} ${p.unit})`,
    });
  }
}

async function listNotifications(c, tenantId) {
  const limit = Math.min(100, Math.max(1, Number(c.url.searchParams.get('limit')) || 50));
  const [{ results }, unread] = await Promise.all([
    c.db.prepare('SELECT id, kind, title, body, link, created_at, read_at FROM notifications WHERE tenant_id=? ORDER BY id DESC LIMIT ?').bind(tenantId, limit).all(),
    c.db.prepare('SELECT COUNT(*) n FROM notifications WHERE tenant_id=? AND read_at IS NULL').bind(tenantId).first('n'),
  ]);
  return { notifications: results, unread };
}
async function markRead(c, tenantId, b) {
  if (b.all) await c.db.prepare("UPDATE notifications SET read_at=datetime('now') WHERE tenant_id=? AND read_at IS NULL").bind(tenantId).run();
  else {
    const ids = (Array.isArray(b.ids) ? b.ids : []).slice(0, 200).map((x) => int(x, { field: 'id', min: 1, max: 2 ** 31 }));
    if (ids.length) await c.db.prepare(`UPDATE notifications SET read_at=datetime('now') WHERE tenant_id=? AND read_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`).bind(tenantId, ...ids).run();
  }
  return {};
}
on('GET', '/api/t/:slug/notifications', (c) => listNotifications(c, c.tenant.id), AX);
on('POST', '/api/t/:slug/notifications/read', (c, b) => markRead(c, c.tenant.id, b), AX);
on('GET', '/api/platform/notifications', (c) => listNotifications(c, PLATFORM), { platform: true });
on('POST', '/api/platform/notifications/read', (c, b) => markRead(c, PLATFORM, b), { platform: true });

// ---- LINE OA settings (shared by shops and the platform owner)
const chatUrl = (basicId, text) => `https://line.me/R/oaMessage/${encodeURIComponent(basicId)}/?${encodeURIComponent(text)}`;
const webhookUrl = (c, slug) => `${c.url.origin}/api/line/webhook/${slug}`;

async function lineSettings(c, tenantId, slug) {
  const row = await c.db.prepare('SELECT basic_id, bot_name, prefs, updated_at FROM line_channels WHERE tenant_id=?').bind(tenantId).first();
  const { results: recipients } = await c.db
    .prepare('SELECT r.line_user_id, r.display_name, r.created_at, u.display_name AS app_user FROM line_recipients r LEFT JOIN users u ON u.id=r.user_id WHERE r.tenant_id=? ORDER BY r.created_at')
    .bind(tenantId)
    .all();
  const month = await c.db
    .prepare("SELECT COUNT(*) n FROM line_messages WHERE tenant_id=? AND status='sent' AND created_at >= datetime('now','start of month')")
    .bind(tenantId)
    .first('n');
  let quota = null;
  const ch = row ? await getChannel(c.env, c.db, tenantId) : null;
  if (row && !ch) quota = { error: 'อ่านข้อมูล LINE ที่บันทึกไว้ไม่ได้ (รหัสแอดมินอาจถูกเปลี่ยน) กรุณาบันทึก Channel secret และ token ใหม่' };
  if (ch) {
    try {
      const [q, used] = await Promise.all([lineCall(c.env, ch.token, 'GET', '/v2/bot/message/quota'), lineCall(c.env, ch.token, 'GET', '/v2/bot/message/quota/consumption')]);
      quota = { type: q.type, limit: q.value ?? null, used: used.totalUsage ?? null };
    } catch (e) { quota = { error: e.message }; }
  }
  return {
    configured: !!row, basic_id: row?.basic_id || '', bot_name: row?.bot_name || '',
    prefs: { ...DEFAULT_PREFS, ...JSON.parse(row?.prefs || '{}') },
    webhook_url: webhookUrl(c, slug), recipients, sent_this_month: month, quota,
  };
}

async function saveLine(c, tenantId, b) {
  const secret = str(b.channel_secret, { field: 'Channel secret', max: 100 });
  const token = str(b.channel_access_token, { field: 'Channel access token', max: 400 });
  const existing = await getChannel(c.env, c.db, tenantId);
  if (!existing && (!secret || !token)) fail(400, 'กรุณากรอก Channel secret และ Channel access token');
  if (secret && !/^[0-9a-f]{32}$/i.test(secret)) fail(400, 'Channel secret ต้องเป็นตัวอักษร 0-9 a-f ยาว 32 ตัว');
  const useToken = token || existing.token;
  let info;
  try { info = await lineCall(c.env, useToken, 'GET', '/v2/bot/info'); }
  catch (e) { fail(400, `เชื่อมต่อ LINE ไม่สำเร็จ: ${e.message} — ตรวจสอบ Channel access token อีกครั้ง`); }
  await c.db
    .prepare(
      `INSERT INTO line_channels(tenant_id,secret_enc,token_enc,basic_id,bot_name,updated_at) VALUES(?,?,?,?,?,datetime('now'))
       ON CONFLICT(tenant_id) DO UPDATE SET secret_enc=excluded.secret_enc, token_enc=excluded.token_enc, basic_id=excluded.basic_id, bot_name=excluded.bot_name, updated_at=excluded.updated_at`
    )
    .bind(tenantId, await seal(c.env, secret || existing.secret), await seal(c.env, useToken), info.basicId || '', info.displayName || '')
    .run();
  return { basic_id: info.basicId || '', bot_name: info.displayName || '' };
}

async function linkCode(c, tenantId, kind, refId) {
  const ch = await c.db.prepare('SELECT basic_id FROM line_channels WHERE tenant_id=?').bind(tenantId).first();
  if (!ch) fail(400, 'ยังไม่ได้ตั้งค่า LINE OA');
  const code = await createLinkCode(c.db, tenantId, kind, refId);
  return { code, basic_id: ch.basic_id, chat_url: ch.basic_id ? chatUrl(ch.basic_id, `เชื่อมบัญชี ${code}`) : '' };
}

on('GET', '/api/t/:slug/line', (c) => lineSettings(c, c.tenant.id, c.tenant.slug), O);
on('PUT', '/api/t/:slug/line', (c, b) => saveLine(c, c.tenant.id, b), O);
on('PUT', '/api/t/:slug/line/prefs', async (c, b) => {
  const prefs = Object.fromEntries(Object.keys(DEFAULT_PREFS).map((k) => [k, b[k] === undefined ? DEFAULT_PREFS[k] : !!b[k]]));
  const r = await c.db.prepare('UPDATE line_channels SET prefs=? WHERE tenant_id=?').bind(JSON.stringify(prefs), c.tenant.id).run();
  if (!r.meta.changes) fail(400, 'ยังไม่ได้ตั้งค่า LINE OA');
  return { prefs };
}, O);
on('DELETE', '/api/t/:slug/line', async (c) => {
  await c.db.batch([
    c.db.prepare('DELETE FROM line_channels WHERE tenant_id=?').bind(c.tenant.id),
    c.db.prepare('DELETE FROM line_recipients WHERE tenant_id=?').bind(c.tenant.id),
    c.db.prepare('UPDATE customers SET line_user_id=NULL WHERE tenant_id=?').bind(c.tenant.id),
    audit(c, 'line.disconnect', ''),
  ]);
  return {};
}, O);
on('POST', '/api/t/:slug/line/link-owner', (c) => linkCode(c, c.tenant.id, 'owner', c.user.id), O);
on('DELETE', '/api/t/:slug/line/recipients/:uid', async (c) => {
  await c.db.prepare('DELETE FROM line_recipients WHERE tenant_id=? AND line_user_id=?').bind(c.tenant.id, c.params.uid).run();
  return {};
}, O);
on('POST', '/api/t/:slug/line/test', async (c) => {
  const { results } = await c.db.prepare('SELECT line_user_id FROM line_recipients WHERE tenant_id=?').bind(c.tenant.id).all();
  if (!results.length) fail(400, 'ยังไม่มี LINE ที่เชื่อมรับแจ้งเตือน');
  let ok = 0;
  for (const r of results) if (await pushLine(c.env, c.db, c.tenant.id, r.line_user_id, `🔔 ทดสอบการแจ้งเตือนจาก ${c.tenant.name}\nระบบ SalonDesk เชื่อมต่อ LINE เรียบร้อยแล้ว`, 'test')) ok++;
  if (!ok) fail(502, 'ส่งไม่สำเร็จ ตรวจสอบ Channel access token หรือโควตาข้อความของ LINE OA');
  return { sent: ok };
}, O);
on('POST', '/api/t/:slug/customers/:id/line-link', async (c) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const cu = await c.db.prepare('SELECT id FROM customers WHERE id=? AND tenant_id=? AND active=1').bind(id, c.tenant.id).first();
  if (!cu) fail(404, 'ไม่พบลูกค้า');
  return linkCode(c, c.tenant.id, 'customer', id);
}, A);
on('DELETE', '/api/t/:slug/customers/:id/line', async (c) => {
  await c.db.prepare("UPDATE customers SET line_user_id=NULL, updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(int(c.params.id, { field: 'id', min: 1 }), c.tenant.id).run();
  return {};
}, A);
// QR that opens the shop's LINE chat with the link code already typed
on('GET', '/api/t/:slug/line/qr.svg', async (c) => {
  const code = (c.url.searchParams.get('code') || '').toUpperCase();
  if (!/^SD[A-F0-9]{6}$/.test(code)) fail(400, 'รหัสไม่ถูกต้อง');
  const link = await c.db.prepare('SELECT 1 FROM line_link_codes WHERE code=? AND tenant_id=?').bind(code, c.tenant.id).first();
  const ch = await c.db.prepare('SELECT basic_id FROM line_channels WHERE tenant_id=?').bind(c.tenant.id).first();
  if (!link || !ch?.basic_id) fail(404, 'ไม่พบรหัส');
  const q = qrcode(0, 'M');
  q.addData(chatUrl(ch.basic_id, `เชื่อมบัญชี ${code}`));
  q.make();
  return new Response(q.createSvgTag({ cellSize: 6, margin: 4, scalable: true }), { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' } });
}, A);

// LINE webhooks: one per shop, plus one for the platform owner's own OA
on('POST', '/api/line/webhook/:slug', async (c) => {
  if (c.params.slug === '_platform') return handleWebhook(c.env, c.db, PLATFORM, c.request, 'SalonDesk');
  const t = await c.db.prepare('SELECT id, name FROM tenants WHERE slug=?').bind(c.params.slug).first();
  if (!t) return new Response('not found', { status: 404 });
  return handleWebhook(c.env, c.db, t.id, c.request, t.name);
}, { raw: true });

on('GET', '/api/platform/line', (c) => lineSettings(c, PLATFORM, '_platform'), { platform: true });
on('PUT', '/api/platform/line', (c, b) => saveLine(c, PLATFORM, b), { platform: true });
on('POST', '/api/platform/line/link', (c) => linkCode(c, PLATFORM, 'owner', null), { platform: true });
on('POST', '/api/platform/line/test', async (c) => {
  const { results } = await c.db.prepare('SELECT line_user_id FROM line_recipients WHERE tenant_id=?').bind(PLATFORM).all();
  if (!results.length) fail(400, 'ยังไม่มี LINE ที่เชื่อมรับแจ้งเตือน');
  let ok = 0;
  for (const r of results) if (await pushLine(c.env, c.db, PLATFORM, r.line_user_id, '🔔 ทดสอบการแจ้งเตือนผู้ดูแล SalonDesk', 'test')) ok++;
  return { sent: ok };
}, { platform: true });
on('DELETE', '/api/platform/line/recipients/:uid', async (c) => {
  await c.db.prepare('DELETE FROM line_recipients WHERE tenant_id=? AND line_user_id=?').bind(PLATFORM, c.params.uid).run();
  return {};
}, { platform: true });

// ------------------------------------------------------------------ home-screen app icon & manifest
// The owner's browser renders the icon (brand colours + logo) to PNG and uploads it; we only store
// and serve it. iOS reads apple-touch-icon from the HTML, so /t/:slug/ gets per-shop head tags.
const DEFAULT_BRAND = '#7a3e48';
const ICON_MAX_BYTES = 600 * 1024;
const htmlAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
async function withShopHead(env, slug, page) {
  let t = null;
  try {
    await ensureSchema(env.DB);
    t = await env.DB.prepare("SELECT name, slug, icon_version, theme FROM tenants WHERE slug=? AND status='active'").bind(slug).first();
  } catch {}
  if (!t) return page;
  const base = `/api/t/${t.slug}`;
  const brand = parseTheme(t.theme).brand || DEFAULT_BRAND;
  const head = `<link rel="manifest" href="${base}/manifest.webmanifest">` +
    `<link rel="apple-touch-icon" href="${base}/icon.png?v=${t.icon_version || 0}">` +
    `<meta name="apple-mobile-web-app-title" content="${htmlAttr(t.name.slice(0, 30))}">`;
  return new HTMLRewriter()
    .on('link[rel=manifest], link[rel=apple-touch-icon], meta[name=apple-mobile-web-app-title]', { element: (e) => e.remove() })
    .on('meta[name=theme-color]', { element: (e) => e.setAttribute('content', brand) })
    .on('title', { element: (e) => e.setInnerContent(t.name) })
    .on('head', { element: (e) => e.append(head, { html: true }) })
    .transform(page);
}

on('GET', '/api/t/:slug/manifest.webmanifest', async (c) => {
  const t = c.tenant, base = `/t/${t.slug}/`;
  const brand = parseTheme(t.theme).brand || DEFAULT_BRAND;
  const icon = t.icon_version
    ? [{ src: `/api/t/${t.slug}/icon.png?v=${t.icon_version}`, sizes: '512x512', type: 'image/png', purpose: 'any' },
       { src: `/api/t/${t.slug}/icon.png?v=${t.icon_version}`, sizes: '512x512', type: 'image/png', purpose: 'maskable' }]
    : [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
       { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
       { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }];
  const m = {
    id: base, name: t.name, short_name: [...t.name].slice(0, 12).join(''), lang: 'th',
    start_url: `${base}#home`, scope: base, display: 'standalone', orientation: 'portrait',
    background_color: '#ffffff', theme_color: brand, icons: icon,
  };
  return new Response(JSON.stringify(m), { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'public, max-age=300' } });
}, T);

on('GET', '/api/t/:slug/icon.png', async (c) => {
  const row = await c.db.prepare("SELECT data FROM tenant_assets WHERE tenant_id=? AND kind='icon'").bind(c.tenant.id).first();
  if (!row) return Response.redirect(new URL('/icons/apple-touch-icon.png', c.url), 302);
  return new Response(new Uint8Array(row.data), {
    headers: {
      'content-type': 'image/png', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'",
      'cache-control': c.url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    },
  });
}, T);

on('PUT', '/api/t/:slug/icon', async (c) => {
  const buf = new Uint8Array(await c.request.arrayBuffer());
  if (!buf.length || buf.length > ICON_MAX_BYTES) fail(400, 'ไฟล์ไอคอนไม่ถูกต้อง');
  if (sniffImage(buf) !== 'image/png') fail(400, 'ไอคอนต้องเป็น PNG');
  const sig = (c.url.searchParams.get('sig') || '').slice(0, 80);
  await c.db.batch([
    c.db.prepare(`INSERT INTO tenant_assets(tenant_id,kind,mime,data,updated_at) VALUES(?,'icon','image/png',?,datetime('now'))
      ON CONFLICT(tenant_id,kind) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`).bind(c.tenant.id, buf),
    c.db.prepare('UPDATE tenants SET icon_version=icon_version+1, icon_sig=? WHERE id=?').bind(sig, c.tenant.id),
  ]);
  const v = await c.db.prepare('SELECT icon_version FROM tenants WHERE id=?').bind(c.tenant.id).first('icon_version');
  return { icon_version: v, icon_sig: sig };
}, O);

// ------------------------------------------------------------------ shop logo
const LOGO_MAX_BYTES = 300 * 1024;
function sniffImage(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null; // SVG and anything else refused (SVG can carry scripts)
}

on('PUT', '/api/t/:slug/logo', async (c) => {
  const buf = new Uint8Array(await c.request.arrayBuffer());
  if (!buf.length) fail(400, 'ไม่พบไฟล์รูป');
  if (buf.length > LOGO_MAX_BYTES) fail(413, 'ไฟล์โลโก้ใหญ่เกิน 300KB');
  const mime = sniffImage(buf) || fail(400, 'รองรับเฉพาะไฟล์ PNG, JPG หรือ WebP');
  await c.db.batch([
    c.db
      .prepare(
        `INSERT INTO tenant_assets(tenant_id,kind,mime,data,updated_at) VALUES(?,'logo',?,?,datetime('now'))
         ON CONFLICT(tenant_id,kind) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=excluded.updated_at`
      )
      .bind(c.tenant.id, mime, buf),
    c.db.prepare('UPDATE tenants SET logo_version=logo_version+1 WHERE id=?').bind(c.tenant.id),
    audit(c, 'shop.logo', `${mime} ${buf.length}B`),
  ]);
  const v = await c.db.prepare('SELECT logo_version FROM tenants WHERE id=?').bind(c.tenant.id).first('logo_version');
  return { logo_version: v };
}, O);

on('DELETE', '/api/t/:slug/logo', async (c) => {
  await c.db.batch([
    c.db.prepare("DELETE FROM tenant_assets WHERE tenant_id=? AND kind='logo'").bind(c.tenant.id),
    c.db.prepare('UPDATE tenants SET logo_version=0 WHERE id=?').bind(c.tenant.id),
  ]);
  return { logo_version: 0 };
}, O);

on('GET', '/api/t/:slug/logo', async (c) => {
  const row = await c.db.prepare("SELECT mime, data FROM tenant_assets WHERE tenant_id=? AND kind='logo'").bind(c.tenant.id).first();
  if (!row) return new Response('not found', { status: 404 });
  const versioned = c.url.searchParams.has('v');
  return new Response(new Uint8Array(row.data), {
    headers: {
      'content-type': row.mime,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'cache-control': versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    },
  });
}, T);

// ------------------------------------------------------------------ inventory
// Stock is stored in base units (ml, g, pieces). pack_size = base units per purchase unit (e.g. 1000 ml per bottle).
const PRODUCT_KINDS = ['retail', 'supply'];
const LOW_SQL = 'stock <= reorder_level * pack_size';
const costPerBase = (p) => (p.cost || 0) / (p.pack_size || 1);

function productFields(b, current = null) {
  const pack = int(b.pack_size ?? current?.pack_size ?? 1, { field: 'ขนาดบรรจุ', min: 1, max: 1_000_000 });
  const unit = str(b.unit, { field: 'หน่วย', max: 20 }) || 'ชิ้น';
  return {
    kind: PRODUCT_KINDS.includes(b.kind) ? b.kind : fail(400, 'กรุณาเลือกประเภทสินค้า'),
    sku: str(b.sku, { field: 'รหัสสินค้า', max: 40 }),
    name: str(b.name, { field: 'ชื่อสินค้า', required: true, max: 120 }),
    brand: str(b.brand, { field: 'แบรนด์', max: 60 }),
    category: str(b.category, { field: 'หมวดหมู่', max: 60 }),
    unit,
    cost: int(b.cost ?? 0, { field: 'ราคาทุน', min: 0, max: 1_000_000 }),
    price: b.kind === 'retail' ? int(b.price, { field: 'ราคาขาย', min: 0, max: 1_000_000 }) : int(b.price ?? 0, { field: 'ราคาขาย', min: 0, max: 1_000_000 }),
    reorder_level: int(b.reorder_level ?? 0, { field: 'จุดสั่งซื้อ', min: 0, max: 100_000 }),
    active: b.active === false ? 0 : 1,
    pack_size: pack,
    base_unit: pack > 1 ? str(b.base_unit, { field: 'หน่วยย่อย', required: true, max: 20 }) : '',
  };
}

on('GET', '/api/t/:slug/products', async (c) => {
  const sp = c.url.searchParams;
  const kind = PRODUCT_KINDS.includes(sp.get('kind')) ? sp.get('kind') : null;
  const q = (sp.get('q') || '').trim().replace(/[%_]/g, '');
  const where = ['tenant_id=?'];
  const args = [c.tenant.id];
  if (sp.get('all') !== '1') where.push('active=1');
  if (kind) { where.push('kind=?'); args.push(kind); }
  if (sp.get('low') === '1') where.push(LOW_SQL);
  if (q) { where.push('(name LIKE ? OR sku LIKE ? OR brand LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const { results } = await c.db
    .prepare(`SELECT * FROM products WHERE ${where.join(' AND ')} ORDER BY kind, category, name LIMIT 500`)
    .bind(...args)
    .all();
  const summary = await c.db
    .prepare(
      `SELECT COUNT(*) items, COALESCE(SUM(${LOW_SQL}),0) low, COALESCE(SUM(stock*cost*1.0/pack_size),0) stock_value
       FROM products WHERE tenant_id=? AND active=1`
    )
    .bind(c.tenant.id)
    .first();
  const open = await c.db.prepare("SELECT id FROM stock_counts WHERE tenant_id=? AND status='open'").bind(c.tenant.id).first('id');
  return { products: results, summary: { ...summary, stock_value: Math.round(summary.stock_value) }, open_count_id: open || null };
}, A);

on('POST', '/api/t/:slug/products', async (c, b) => {
  const f = productFields(b);
  const openingPacks = int(b.opening_stock ?? 0, { field: 'จำนวนตั้งต้น', min: 0, max: 1_000_000 });
  const opening = openingPacks * f.pack_size;
  const row = await c.db
    .prepare(
      `INSERT INTO products(tenant_id,kind,sku,name,brand,category,unit,cost,price,reorder_level,active,pack_size,base_unit,stock)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`
    )
    .bind(c.tenant.id, f.kind, f.sku, f.name, f.brand, f.category, f.unit, f.cost, f.price, f.reorder_level, f.active, f.pack_size, f.base_unit, opening)
    .first();
  if (opening) {
    await c.db
      .prepare('INSERT INTO stock_movements(tenant_id,product_id,type,qty,balance,unit_cost,cost_value,note,created_by) VALUES(?,?,?,?,?,?,?,?,?)')
      .bind(c.tenant.id, row.id, 'open', opening, opening, f.cost, openingPacks * f.cost, 'ยอดตั้งต้น', c.user.id)
      .run();
  }
  return { id: row.id };
}, O);

on('PUT', '/api/t/:slug/products/:id', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const cur = await c.db.prepare('SELECT * FROM products WHERE id=? AND tenant_id=?').bind(id, c.tenant.id).first();
  if (!cur) fail(404, 'ไม่พบสินค้า');
  const f = productFields(b, cur);
  if (f.pack_size !== cur.pack_size) {
    const counting = await c.db
      .prepare("SELECT 1 FROM stock_count_items i JOIN stock_counts k ON k.id=i.count_id WHERE k.status='open' AND i.product_id=?")
      .bind(id)
      .first();
    if (counting) fail(409, 'สินค้านี้อยู่ในรอบนับสต็อกที่ยังไม่ปิด กรุณาปิดรอบนับก่อนเปลี่ยนขนาดบรรจุ');
  }
  // changing pack size keeps the same number of packs on hand (stock is rescaled to the new base unit)
  const stmts = [
    c.db
      .prepare(
        `UPDATE products SET kind=?,sku=?,name=?,brand=?,category=?,unit=?,cost=?,price=?,reorder_level=?,active=?,pack_size=?,base_unit=?,
           stock=CAST(stock * ? / pack_size AS INTEGER), updated_at=datetime('now') WHERE id=? AND tenant_id=?`
      )
      .bind(f.kind, f.sku, f.name, f.brand, f.category, f.unit, f.cost, f.price, f.reorder_level, f.active, f.pack_size, f.base_unit, f.pack_size, id, c.tenant.id),
  ];
  if (f.pack_size !== cur.pack_size) {
    stmts.push(audit(c, 'product.pack_size', `${cur.name}: ${cur.pack_size} → ${f.pack_size}`));
    // recipes were written in the old base unit; scale them too
    stmts.push(
      c.db
        .prepare('UPDATE service_materials SET qty=MAX(1, CAST(qty * ? / ? AS INTEGER)) WHERE product_id=? AND tenant_id=?')
        .bind(f.pack_size, cur.pack_size, id, c.tenant.id)
    );
  }
  await c.db.batch(stmts);
  return {};
}, O);

on('GET', '/api/t/:slug/products/:id', async (c) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const p = await c.db.prepare('SELECT * FROM products WHERE id=? AND tenant_id=?').bind(id, c.tenant.id).first();
  if (!p) fail(404, 'ไม่พบสินค้า');
  const [moves, used] = await Promise.all([
    c.db
      .prepare(
        `SELECT m.*, u.display_name AS by_name, s.sale_number FROM stock_movements m
         LEFT JOIN users u ON u.id=m.created_by LEFT JOIN sales s ON s.id=m.sale_id
         WHERE m.product_id=? AND m.tenant_id=? ORDER BY m.id DESC LIMIT 100`
      )
      .bind(id, c.tenant.id)
      .all(),
    c.db
      .prepare('SELECT sv.id, sv.name, m.qty FROM service_materials m JOIN services sv ON sv.id=m.service_id WHERE m.product_id=? AND m.tenant_id=? ORDER BY sv.name')
      .bind(id, c.tenant.id)
      .all(),
  ]);
  return { product: p, movements: moves.results, used_in: used.results };
}, A);

// receive (รับเข้า, in packs), use (เบิกใช้, packs or base units), adjust (ปรับยอดนับจริง, base units)
on('POST', '/api/t/:slug/products/:id/stock', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const type = ['receive', 'use', 'adjust'].includes(b.type) ? b.type : fail(400, 'ประเภทรายการไม่ถูกต้อง');
  if (type === 'adjust' && c.user.role !== 'owner') fail(403, 'การปรับยอดสต็อกทำได้เฉพาะเจ้าของร้าน');
  const p = await c.db.prepare('SELECT * FROM products WHERE id=? AND tenant_id=?').bind(id, c.tenant.id).first();
  if (!p) fail(404, 'ไม่พบสินค้า');
  const note = str(b.note, { field: 'หมายเหตุ', max: 300 });
  let delta;
  if (type === 'adjust') {
    const counted = int(b.counted, { field: 'จำนวนที่นับได้', min: 0, max: 1_000_000_000 });
    delta = counted - p.stock;
    if (delta === 0) fail(400, 'จำนวนที่นับได้เท่ากับยอดในระบบแล้ว');
    if (!note) fail(400, 'กรุณาระบุเหตุผลการปรับยอด');
  } else {
    const qty = int(b.qty, { field: 'จำนวน', min: 1, max: 1_000_000_000 });
    const base = type === 'receive' || b.unit === 'pack' ? qty * p.pack_size : qty;
    delta = type === 'receive' ? base : -base;
  }
  const unitCost = type === 'receive' && b.unit_cost !== undefined && b.unit_cost !== ''
    ? int(b.unit_cost, { field: 'ราคาทุนต่อหน่วย', min: 0, max: 1_000_000 }) : null;
  const costBase = (unitCost ?? p.cost) / p.pack_size;
  const stmts = [
    // stock >= 0 CHECK makes an over-withdrawal fail the whole batch
    c.db.prepare("UPDATE products SET stock=stock+?, updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(delta, id, c.tenant.id),
    c.db
      .prepare(
        `INSERT INTO stock_movements(tenant_id,product_id,type,qty,balance,unit_cost,cost_value,note,created_by)
         VALUES(?,?,?,?,(SELECT stock FROM products WHERE id=?),?,?,?,?)`
      )
      .bind(c.tenant.id, id, type, delta, id, unitCost, delta * costBase, note, c.user.id),
  ];
  if (unitCost !== null) stmts.push(c.db.prepare('UPDATE products SET cost=? WHERE id=?').bind(unitCost, id));
  await c.db.batch(stmts);
  const stock = await c.db.prepare('SELECT stock FROM products WHERE id=?').bind(id).first('stock');
  if (delta < 0) later(c, checkLowStock(c, [id]));
  return { stock };
}, A);

// ---------- service recipes (วัสดุที่ใช้ต่อบริการ)
on('GET', '/api/t/:slug/services/:id/materials', async (c) => {
  const { results } = await c.db
    .prepare(
      `SELECT m.product_id, m.qty, p.name, p.unit, p.base_unit, p.pack_size, p.cost, p.active
       FROM service_materials m JOIN products p ON p.id=m.product_id
       WHERE m.service_id=? AND m.tenant_id=? ORDER BY p.name`
    )
    .bind(int(c.params.id, { field: 'id', min: 1 }), c.tenant.id)
    .all();
  return { materials: results.map((r) => ({ ...r, cost_value: r.qty * costPerBase(r) })) };
}, A);

on('PUT', '/api/t/:slug/services/:id/materials', async (c, b) => {
  const sid = int(c.params.id, { field: 'id', min: 1 });
  const svc = await c.db.prepare('SELECT id FROM services WHERE id=? AND tenant_id=?').bind(sid, c.tenant.id).first();
  if (!svc) fail(404, 'ไม่พบบริการ');
  const list = Array.isArray(b.materials) ? b.materials : [];
  if (list.length > 30) fail(400, 'วัสดุต่อบริการได้ไม่เกิน 30 รายการ');
  const seen = new Set();
  const rows = list.map((m) => {
    const pid = int(m.product_id, { field: 'สินค้า', min: 1, max: 2 ** 31 });
    if (seen.has(pid)) fail(400, 'มีสินค้าซ้ำในสูตร');
    seen.add(pid);
    return [pid, int(m.qty, { field: 'ปริมาณที่ใช้', min: 1, max: 1_000_000 })];
  });
  if (rows.length) {
    const { results } = await c.db
      .prepare(`SELECT id FROM products WHERE tenant_id=? AND id IN (${rows.map(() => '?').join(',')})`)
      .bind(c.tenant.id, ...rows.map((r) => r[0]))
      .all();
    if (results.length !== rows.length) fail(400, 'มีสินค้าที่ไม่พบในร้าน');
  }
  await c.db.batch([
    c.db.prepare('DELETE FROM service_materials WHERE service_id=? AND tenant_id=?').bind(sid, c.tenant.id),
    ...rows.map(([pid, qty]) => c.db.prepare('INSERT INTO service_materials(tenant_id,service_id,product_id,qty) VALUES(?,?,?,?)').bind(c.tenant.id, sid, pid, qty)),
  ]);
  return {};
}, O);

// ---------- stock counts (นับสต็อก)
async function getCount(c, id) {
  const cnt = await c.db.prepare('SELECT * FROM stock_counts WHERE id=? AND tenant_id=?').bind(id, c.tenant.id).first();
  if (!cnt) fail(404, 'ไม่พบรอบนับสต็อก');
  return cnt;
}

on('GET', '/api/t/:slug/stock-counts', async (c) => {
  const { results } = await c.db
    .prepare(
      `SELECT k.*, u.display_name AS by_name, (SELECT COUNT(*) FROM stock_count_items i WHERE i.count_id=k.id) AS items
       FROM stock_counts k LEFT JOIN users u ON u.id=k.created_by WHERE k.tenant_id=? ORDER BY k.id DESC LIMIT 30`
    )
    .bind(c.tenant.id)
    .all();
  return { counts: results };
}, A);

on('POST', '/api/t/:slug/stock-counts', async (c, b) => {
  const scope = ['all', 'retail', 'supply'].includes(b.scope) ? b.scope : 'all';
  const exists = await c.db.prepare("SELECT id FROM stock_counts WHERE tenant_id=? AND status='open'").bind(c.tenant.id).first('id');
  if (exists) fail(409, 'มีรอบนับสต็อกที่ยังไม่ปิดอยู่', { count_id: exists });
  const cnt = await c.db
    .prepare('INSERT INTO stock_counts(tenant_id,scope,note,created_by) VALUES(?,?,?,?) RETURNING id')
    .bind(c.tenant.id, scope, str(b.note, { field: 'หมายเหตุ', max: 200 }), c.user.id)
    .first();
  await c.db
    .prepare(
      `INSERT INTO stock_count_items(count_id,product_id,expected)
       SELECT ?, id, stock FROM products WHERE tenant_id=? AND active=1 ${scope === 'all' ? '' : 'AND kind=?'}`
    )
    .bind(cnt.id, c.tenant.id, ...(scope === 'all' ? [] : [scope]))
    .run();
  return { id: cnt.id };
}, O);

on('GET', '/api/t/:slug/stock-counts/:id', async (c) => {
  const cnt = await getCount(c, int(c.params.id, { field: 'id', min: 1 }));
  const { results } = await c.db
    .prepare(
      `SELECT i.*, p.name, p.kind, p.brand, p.sku, p.category, p.unit, p.base_unit, p.pack_size, p.cost, p.stock AS current_stock
       FROM stock_count_items i JOIN products p ON p.id=i.product_id WHERE i.count_id=? ORDER BY p.kind, p.category, p.name`
    )
    .bind(cnt.id)
    .all();
  return { count: cnt, items: results };
}, A);

// save counted numbers (staff can count; only the owner can finish)
on('PUT', '/api/t/:slug/stock-counts/:id/items', async (c, b) => {
  const cnt = await getCount(c, int(c.params.id, { field: 'id', min: 1 }));
  if (cnt.status !== 'open') fail(409, 'รอบนับนี้ปิดไปแล้ว');
  const items = Array.isArray(b.items) ? b.items.slice(0, 1000) : [];
  await c.db.batch(
    items.map((it) =>
      c.db
        .prepare('UPDATE stock_count_items SET counted=? WHERE count_id=? AND product_id=?')
        .bind(
          it.counted === null || it.counted === '' || it.counted === undefined ? null : int(it.counted, { field: 'จำนวนที่นับ', min: 0, max: 1_000_000_000 }),
          cnt.id,
          int(it.product_id, { field: 'สินค้า', min: 1, max: 2 ** 31 })
        )
    )
  );
  return {};
}, A);

on('POST', '/api/t/:slug/stock-counts/:id/finish', async (c) => {
  const cnt = await getCount(c, int(c.params.id, { field: 'id', min: 1 }));
  if (cnt.status !== 'open') fail(409, 'รอบนับนี้ปิดไปแล้ว');
  const { results } = await c.db
    .prepare(
      `SELECT i.product_id, i.counted, p.stock, p.cost, p.pack_size FROM stock_count_items i JOIN products p ON p.id=i.product_id
       WHERE i.count_id=? AND i.counted IS NOT NULL`
    )
    .bind(cnt.id)
    .all();
  if (!results.length) fail(400, 'ยังไม่ได้กรอกจำนวนที่นับ');
  let total = 0;
  const stmts = [];
  for (const r of results) {
    const variance = r.counted - r.stock; // against the stock at the moment of finishing
    const value = variance * costPerBase(r);
    total += value;
    stmts.push(c.db.prepare('UPDATE stock_count_items SET variance=?, cost_value=? WHERE count_id=? AND product_id=?').bind(variance, value, cnt.id, r.product_id));
    if (variance !== 0) {
      stmts.push(
        c.db.prepare("UPDATE products SET stock=?, updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(r.counted, r.product_id, c.tenant.id),
        c.db
          .prepare(
            `INSERT INTO stock_movements(tenant_id,product_id,type,qty,balance,cost_value,source,ref_id,note,created_by)
             VALUES(?,?,'adjust',?,?,?,'count',?,?,?)`
          )
          .bind(c.tenant.id, r.product_id, variance, r.counted, value, cnt.id, `นับสต็อก #${cnt.id}`, c.user.id)
      );
    }
  }
  stmts.push(
    c.db
      .prepare("UPDATE stock_counts SET status='done', items_counted=?, variance_value=?, finished_by=?, finished_at=datetime('now') WHERE id=? AND status='open'")
      .bind(results.length, total, c.user.id, cnt.id),
    audit(c, 'stock.count', { id: cnt.id, items: results.length, variance_value: Math.round(total) })
  );
  await c.db.batch(stmts);
  return { items_counted: results.length, variance_value: Math.round(total) };
}, O);

on('POST', '/api/t/:slug/stock-counts/:id/cancel', async (c) => {
  const cnt = await getCount(c, int(c.params.id, { field: 'id', min: 1 }));
  if (cnt.status !== 'open') fail(409, 'รอบนับนี้ปิดไปแล้ว');
  await c.db.prepare("UPDATE stock_counts SET status='cancelled', finished_by=?, finished_at=datetime('now') WHERE id=?").bind(c.user.id, cnt.id).run();
  return {};
}, O);

// ---------- inventory report
on('GET', '/api/t/:slug/stock-report', async (c) => {
  const sp = c.url.searchParams;
  const from = isoDate(sp.get('from') || bkkToday().slice(0, 8) + '01', { field: 'วันที่เริ่ม' });
  const to = isoDate(sp.get('to') || bkkToday(), { field: 'วันที่สิ้นสุด' });
  if (to < from) fail(400, 'ช่วงวันที่ไม่ถูกต้อง');
  const tid = c.tenant.id;
  const inRange = "date(m.created_at,'+7 hours') BETWEEN ? AND ?";
  const [value, moves, retail, cogs, services, shortfalls, counts] = await Promise.all([
    c.db
      .prepare(
        `SELECT kind, COUNT(*) items, SUM(stock*cost*1.0/pack_size) value, SUM(${LOW_SQL}) low
         FROM products WHERE tenant_id=? AND active=1 GROUP BY kind`
      )
      .bind(tid)
      .all(),
    c.db
      .prepare(
        `SELECT p.id, p.name, p.kind, p.unit, p.base_unit, p.pack_size, p.stock, p.cost,
           SUM(CASE WHEN m.type IN ('open','receive') THEN m.qty ELSE 0 END) received,
           SUM(CASE WHEN m.type='use' AND m.source<>'service' THEN -m.qty ELSE 0 END) used_manual,
           SUM(CASE WHEN m.type='use' AND m.source='service' THEN -m.qty ELSE 0 END) used_service,
           SUM(CASE WHEN m.type='sale' THEN -m.qty WHEN m.type='sale_cancel' AND m.source<>'service' THEN -m.qty ELSE 0 END) sold,
           SUM(CASE WHEN m.type='sale_cancel' AND m.source='service' THEN -m.qty ELSE 0 END) service_returned,
           SUM(CASE WHEN m.type='adjust' THEN m.qty ELSE 0 END) adjusted,
           SUM(CASE WHEN m.type='adjust' THEN COALESCE(m.cost_value, m.qty*p.cost*1.0/p.pack_size) ELSE 0 END) adjusted_value,
           SUM(CASE WHEN m.type='use' THEN COALESCE(-m.cost_value, -m.qty*p.cost*1.0/p.pack_size) WHEN m.type='sale_cancel' AND m.source='service' THEN -COALESCE(m.cost_value, m.qty*p.cost*1.0/p.pack_size) ELSE 0 END) used_value
         FROM stock_movements m JOIN products p ON p.id=m.product_id
         WHERE m.tenant_id=? AND ${inRange} GROUP BY p.id ORDER BY p.kind, p.name`
      )
      .bind(tid, from, to)
      .all(),
    c.db
      .prepare(
        `SELECT i.product_id, i.name, SUM(i.qty) qty, SUM(i.line_total) revenue
         FROM sale_items i JOIN sales s ON s.id=i.sale_id
         WHERE s.tenant_id=? AND s.status='completed' AND i.product_id IS NOT NULL AND date(s.created_at,'+7 hours') BETWEEN ? AND ?
         GROUP BY i.product_id ORDER BY revenue DESC`
      )
      .bind(tid, from, to)
      .all(),
    c.db
      .prepare(
        `SELECT m.product_id, SUM(COALESCE(-m.cost_value, -m.qty*p.cost*1.0/p.pack_size)) cogs
         FROM stock_movements m JOIN sales s ON s.id=m.sale_id JOIN products p ON p.id=m.product_id
         WHERE m.tenant_id=? AND m.type='sale' AND s.status='completed' AND date(s.created_at,'+7 hours') BETWEEN ? AND ?
         GROUP BY m.product_id`
      )
      .bind(tid, from, to)
      .all(),
    c.db
      .prepare(
        `SELECT i.service_id, i.name, SUM(i.qty) qty, SUM(i.line_total) revenue,
           (SELECT SUM(sm.qty*p.cost*1.0/p.pack_size) FROM service_materials sm JOIN products p ON p.id=sm.product_id WHERE sm.service_id=i.service_id) unit_material_cost
         FROM sale_items i JOIN sales s ON s.id=i.sale_id
         WHERE s.tenant_id=? AND s.status='completed' AND i.service_id IS NOT NULL AND date(s.created_at,'+7 hours') BETWEEN ? AND ?
         GROUP BY i.service_id ORDER BY revenue DESC`
      )
      .bind(tid, from, to)
      .all(),
    c.db
      .prepare(`SELECT COUNT(*) n FROM stock_movements m WHERE m.tenant_id=? AND m.source='service' AND m.note LIKE 'ในระบบไม่พอ%' AND ${inRange}`)
      .bind(tid, from, to)
      .first('n'),
    c.db
      .prepare(`SELECT id, scope, items_counted, variance_value, finished_at FROM stock_counts WHERE tenant_id=? AND status='done' AND date(finished_at,'+7 hours') BETWEEN ? AND ? ORDER BY id DESC`)
      .bind(tid, from, to)
      .all(),
  ]);
  const cogsMap = new Map(cogs.results.map((r) => [r.product_id, r.cogs]));
  const retailRows = retail.results.map((r) => {
    const cost = Math.round(cogsMap.get(r.product_id) || 0);
    return { ...r, cogs: cost, profit: r.revenue - cost };
  });
  const svcRows = services.results.map((r) => {
    const mat = Math.round((r.unit_material_cost || 0) * r.qty);
    return { ...r, material_cost: mat, unit_material_cost: Math.round((r.unit_material_cost || 0) * 100) / 100, margin: r.revenue - mat };
  });
  return {
    from, to,
    stock_value: value.results.map((v) => ({ ...v, value: Math.round(v.value || 0) })),
    movements: moves.results.map((m) => ({ ...m, adjusted_value: Math.round(m.adjusted_value || 0), used_value: Math.round(m.used_value || 0) })),
    retail: retailRows,
    services: svcRows,
    shortfalls,
    counts: counts.results.map((k) => ({ ...k, variance_value: Math.round(k.variance_value) })),
  };
}, O);

// ------------------------------------------------------------------ staff (stylists)
on('GET', '/api/t/:slug/staff', async (c) => {
  const { results } = await c.db
    .prepare('SELECT * FROM staff WHERE tenant_id=? ORDER BY active DESC, name')
    .bind(c.tenant.id)
    .all();
  return { staff: results };
}, A);

function staffFields(b) {
  return [
    str(b.name, { field: 'ชื่อพนักงาน', required: true, max: 80 }),
    str(b.role_title, { field: 'ตำแหน่ง', max: 60 }),
    phone(b.phone),
    b.active === false ? 0 : 1,
  ];
}
on('POST', '/api/t/:slug/staff', async (c, b) => {
  const r = await c.db
    .prepare('INSERT INTO staff(tenant_id,name,role_title,phone,active) VALUES(?,?,?,?,?)')
    .bind(c.tenant.id, ...staffFields(b))
    .run();
  return { id: r.meta.last_row_id };
}, O);
on('PUT', '/api/t/:slug/staff/:id', async (c, b) => {
  const r = await c.db
    .prepare('UPDATE staff SET name=?, role_title=?, phone=?, active=? WHERE id=? AND tenant_id=?')
    .bind(...staffFields(b), int(c.params.id, { field: 'id', min: 1 }), c.tenant.id)
    .run();
  if (!r.meta.changes) fail(404, 'ไม่พบพนักงาน');
  return {};
}, O);

// ------------------------------------------------------------------ services
on('GET', '/api/t/:slug/services', async (c) => {
  const all = c.url.searchParams.get('all') === '1';
  const { results } = await c.db
    .prepare(
      `SELECT s.*, (SELECT SUM(m.qty*p.cost*1.0/p.pack_size) FROM service_materials m JOIN products p ON p.id=m.product_id WHERE m.service_id=s.id) AS material_cost,
        (SELECT COUNT(*) FROM service_materials m WHERE m.service_id=s.id) AS material_count
       FROM services s WHERE s.tenant_id=? ${all ? '' : 'AND s.active=1'} ORDER BY s.category, s.sort_order, s.name`
    )
    .bind(c.tenant.id)
    .all();
  return { services: results };
}, A);

function serviceFields(b) {
  const mode = b.price_mode === 'range' ? 'range' : 'fixed';
  const min = int(b.price_min, { field: 'ราคา', min: 0, max: 1_000_000 });
  const max = mode === 'range' ? int(b.price_max, { field: 'ราคาสูงสุด', min: 0, max: 1_000_000 }) : min;
  if (max < min) fail(400, 'ราคาสูงสุดต้องไม่น้อยกว่าราคาต่ำสุด');
  if (mode === 'range' && max === min) fail(400, 'ถ้าราคาต่ำสุดเท่ากับสูงสุด ให้เลือกแบบราคาคงที่');
  return [
    str(b.category, { field: 'หมวดหมู่', max: 60 }) || 'ทั่วไป',
    str(b.name, { field: 'ชื่อบริการ', required: true, max: 100 }),
    mode,
    min,
    max,
    int(b.duration_min, { field: 'ระยะเวลา (นาที)', min: 5, max: 720 }),
    b.active === false ? 0 : 1,
    int(b.sort_order ?? 0, { field: 'ลำดับ', min: 0, max: 9999 }),
  ];
}
on('POST', '/api/t/:slug/services', async (c, b) => {
  const r = await c.db
    .prepare('INSERT INTO services(tenant_id,category,name,price_mode,price_min,price_max,duration_min,active,sort_order) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(c.tenant.id, ...serviceFields(b))
    .run();
  return { id: r.meta.last_row_id };
}, O);
on('PUT', '/api/t/:slug/services/:id', async (c, b) => {
  const r = await c.db
    .prepare('UPDATE services SET category=?,name=?,price_mode=?,price_min=?,price_max=?,duration_min=?,active=?,sort_order=? WHERE id=? AND tenant_id=?')
    .bind(...serviceFields(b), int(c.params.id, { field: 'id', min: 1 }), c.tenant.id)
    .run();
  if (!r.meta.changes) fail(404, 'ไม่พบบริการ');
  return {};
}, O);

// ------------------------------------------------------------------ customers
const CUSTOMER_STATS = `
  (SELECT COUNT(*) FROM sales s WHERE s.customer_id=c.id AND s.status='completed') AS visits,
  (SELECT COALESCE(SUM(total),0) FROM sales s WHERE s.customer_id=c.id AND s.status='completed') AS total_spend,
  (SELECT MAX(created_at) FROM sales s WHERE s.customer_id=c.id AND s.status='completed') AS last_visit`;

on('GET', '/api/t/:slug/customers', async (c) => {
  const q = (c.url.searchParams.get('q') || '').trim();
  const limit = Math.min(100, Math.max(1, Number(c.url.searchParams.get('limit')) || 30));
  const offset = Math.max(0, Number(c.url.searchParams.get('offset')) || 0);
  const like = `%${q.replace(/[%_]/g, '')}%`;
  const where = `c.tenant_id=? AND c.active=1 ${q ? 'AND (c.full_name LIKE ? OR c.phone LIKE ? OR c.code LIKE ?)' : ''}`;
  const args = q ? [c.tenant.id, like, like, like] : [c.tenant.id];
  const [{ results }, total] = await Promise.all([
    c.db.prepare(`SELECT c.*, ${CUSTOMER_STATS} FROM customers c WHERE ${where} ORDER BY c.id DESC LIMIT ? OFFSET ?`).bind(...args, limit, offset).all(),
    c.db.prepare(`SELECT COUNT(*) n FROM customers c WHERE ${where}`).bind(...args).first('n'),
  ]);
  return { customers: results, total, limit, offset };
}, A);

function customerFields(b) {
  return [
    str(b.full_name, { field: 'ชื่อลูกค้า', required: true, max: 100 }),
    phone(b.phone),
    isoDate(b.birthday, { field: 'วันเกิด', required: false }),
    str(b.note, { field: 'หมายเหตุ', max: 1000 }),
  ];
}
on('POST', '/api/t/:slug/customers', async (c, b) => {
  const f = customerFields(b);
  const seq = await c.db
    .prepare('UPDATE tenants SET customer_seq=customer_seq+1 WHERE id=? RETURNING customer_seq')
    .bind(c.tenant.id)
    .first('customer_seq');
  const code = 'C' + String(seq).padStart(5, '0');
  const r = await c.db
    .prepare('INSERT INTO customers(tenant_id,code,full_name,phone,birthday,note) VALUES(?,?,?,?,?,?)')
    .bind(c.tenant.id, code, ...f)
    .run();
  return { id: r.meta.last_row_id, code };
}, A);

on('GET', '/api/t/:slug/customers/:id', async (c) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const cust = await c.db.prepare(`SELECT c.*, ${CUSTOMER_STATS} FROM customers c WHERE c.id=? AND c.tenant_id=?`).bind(id, c.tenant.id).first();
  if (!cust) fail(404, 'ไม่พบลูกค้า');
  const [sales, appts] = await Promise.all([
    c.db
      .prepare(
        `SELECT s.id, s.sale_number, s.total, s.status, s.payment_method, s.created_at, s.note,
          (SELECT GROUP_CONCAT(name, ', ') FROM sale_items i WHERE i.sale_id=s.id) AS items
         FROM sales s WHERE s.customer_id=? AND s.tenant_id=? ORDER BY s.id DESC LIMIT 50`
      )
      .bind(id, c.tenant.id)
      .all(),
    c.db
      .prepare(
        `SELECT a.*, st.name AS staff_name,
          (SELECT GROUP_CONCAT(sv.name, ', ') FROM appointment_services x JOIN services sv ON sv.id=x.service_id WHERE x.appointment_id=a.id) AS services
         FROM appointments a LEFT JOIN staff st ON st.id=a.staff_id
         WHERE a.customer_id=? AND a.tenant_id=? ORDER BY a.appt_date DESC, a.start_time DESC LIMIT 30`
      )
      .bind(id, c.tenant.id)
      .all(),
  ]);
  return { customer: cust, sales: sales.results, appointments: appts.results };
}, A);

on('PUT', '/api/t/:slug/customers/:id', async (c, b) => {
  const r = await c.db
    .prepare("UPDATE customers SET full_name=?, phone=?, birthday=?, note=?, updated_at=datetime('now') WHERE id=? AND tenant_id=? AND active=1")
    .bind(...customerFields(b), int(c.params.id, { field: 'id', min: 1 }), c.tenant.id)
    .run();
  if (!r.meta.changes) fail(404, 'ไม่พบลูกค้า');
  return {};
}, A);

on('DELETE', '/api/t/:slug/customers/:id', async (c) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  await c.db.batch([
    c.db.prepare("UPDATE customers SET active=0, updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(id, c.tenant.id),
    audit(c, 'customer.delete', String(id)),
  ]);
  return {};
}, O);

// ------------------------------------------------------------------ appointments
const APPT_SELECT = `
  SELECT a.*, cu.full_name, cu.phone, st.name AS staff_name,
    (SELECT GROUP_CONCAT(sv.name, ', ') FROM appointment_services x JOIN services sv ON sv.id=x.service_id WHERE x.appointment_id=a.id) AS services,
    (SELECT json_group_array(x.service_id) FROM appointment_services x WHERE x.appointment_id=a.id) AS service_ids,
    (SELECT s.id FROM sales s WHERE s.appointment_id=a.id AND s.status='completed') AS sale_id
  FROM appointments a
  JOIN customers cu ON cu.id=a.customer_id
  LEFT JOIN staff st ON st.id=a.staff_id`;

on('GET', '/api/t/:slug/appointments', async (c) => {
  const sp = c.url.searchParams;
  const date = isoDate(sp.get('date') || bkkToday(), { field: 'วันที่' });
  const month = /^\d{4}-\d{2}$/.test(sp.get('month') || '') ? sp.get('month') : date.slice(0, 7);
  const [counts, list] = await Promise.all([
    c.db
      .prepare(
        `SELECT appt_date, COUNT(*) total FROM appointments
         WHERE tenant_id=? AND appt_date LIKE ? AND status NOT IN ('cancelled') GROUP BY appt_date`
      )
      .bind(c.tenant.id, month + '-%')
      .all(),
    c.db.prepare(`${APPT_SELECT} WHERE a.tenant_id=? AND a.appt_date=? ORDER BY a.start_time, a.id`).bind(c.tenant.id, date).all(),
  ]);
  return {
    month,
    date,
    day_counts: counts.results,
    appointments: list.results.map((a) => ({ ...a, service_ids: JSON.parse(a.service_ids || '[]') })),
  };
}, A);

on('GET', '/api/t/:slug/appointments/:id', async (c) => {
  const a = await c.db
    .prepare(`${APPT_SELECT} WHERE a.id=? AND a.tenant_id=?`)
    .bind(int(c.params.id, { field: 'id', min: 1 }), c.tenant.id)
    .first();
  if (!a) fail(404, 'ไม่พบนัดหมาย');
  return { appointment: { ...a, service_ids: JSON.parse(a.service_ids || '[]') } };
}, A);

async function validateAppointment(c, b, excludeId = null) {
  const customerId = optId(b.customer_id, 'ลูกค้า') ?? fail(400, 'กรุณาเลือกลูกค้า');
  const cust = await c.db.prepare('SELECT id FROM customers WHERE id=? AND tenant_id=? AND active=1').bind(customerId, c.tenant.id).first();
  if (!cust) fail(400, 'ไม่พบลูกค้า');
  const staffId = optId(b.staff_id, 'ช่าง');
  if (staffId) {
    const s = await c.db.prepare('SELECT id FROM staff WHERE id=? AND tenant_id=? AND active=1').bind(staffId, c.tenant.id).first();
    if (!s) fail(400, 'ไม่พบช่าง');
  }
  const date = isoDate(b.appt_date, { field: 'วันที่นัด' });
  const start = hhmm(b.start_time, 'เวลานัด');
  const serviceIds = [...new Set((Array.isArray(b.service_ids) ? b.service_ids : []).map((x) => int(x, { field: 'บริการ', min: 1, max: 2 ** 31 })))];
  if (!serviceIds.length) fail(400, 'กรุณาเลือกบริการอย่างน้อย 1 รายการ');
  const { results: svcs } = await c.db
    .prepare(`SELECT id, duration_min FROM services WHERE tenant_id=? AND active=1 AND id IN (${serviceIds.map(() => '?').join(',')})`)
    .bind(c.tenant.id, ...serviceIds)
    .all();
  if (svcs.length !== serviceIds.length) fail(400, 'มีบริการที่ไม่พบหรือถูกปิดใช้งาน');
  const duration = svcs.reduce((s, x) => s + x.duration_min, 0);
  const endMin = toMinutes(start) + duration;
  if (endMin > 24 * 60 - 1) fail(400, 'เวลารวมของบริการเกินเที่ยงคืน');
  const end = fromMinutes(endMin);

  if (staffId) {
    const clash = await c.db
      .prepare(
        `SELECT a.start_time, a.end_time, cu.full_name FROM appointments a JOIN customers cu ON cu.id=a.customer_id
         WHERE a.tenant_id=? AND a.staff_id=? AND a.appt_date=? AND a.status IN ('confirmed','arrived')
           AND a.start_time < ? AND a.end_time > ? ${excludeId ? 'AND a.id<>?' : ''} LIMIT 1`
      )
      .bind(c.tenant.id, staffId, date, end, start, ...(excludeId ? [excludeId] : []))
      .first();
    if (clash && !b.allow_overlap) {
      fail(409, `ช่างคนนี้มีคิว ${clash.full_name} เวลา ${clash.start_time}–${clash.end_time} ทับกัน`, { overlap: true });
    }
  }
  return { customerId, staffId, date, start, end, serviceIds, note: str(b.note, { field: 'หมายเหตุ', max: 500 }) };
}

on('POST', '/api/t/:slug/appointments', async (c, b) => {
  const v = await validateAppointment(c, b);
  const a = await c.db
    .prepare('INSERT INTO appointments(tenant_id,customer_id,staff_id,appt_date,start_time,end_time,note,created_by) VALUES(?,?,?,?,?,?,?,?) RETURNING id')
    .bind(c.tenant.id, v.customerId, v.staffId, v.date, v.start, v.end, v.note, c.user.id)
    .first();
  try {
    await c.db.batch(v.serviceIds.map((sid) => c.db.prepare('INSERT INTO appointment_services(appointment_id,service_id) VALUES(?,?)').bind(a.id, sid)));
  } catch (e) {
    await c.db.prepare('DELETE FROM appointments WHERE id=?').bind(a.id).run();
    throw e;
  }
  later(c, afterAppointmentCreated(c, a.id));
  return { id: a.id, end_time: v.end };
}, A);

on('PUT', '/api/t/:slug/appointments/:id', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const cur = await c.db.prepare('SELECT * FROM appointments WHERE id=? AND tenant_id=?').bind(id, c.tenant.id).first();
  if (!cur) fail(404, 'ไม่พบนัดหมาย');
  if (cur.status === 'completed') fail(409, 'นัดหมายนี้ชำระเงินแล้ว แก้ไขไม่ได้ (ยกเลิกบิลก่อนหากต้องแก้)');
  const v = await validateAppointment(c, b, id);
  await c.db.batch([
    c.db
      .prepare("UPDATE appointments SET customer_id=?, staff_id=?, appt_date=?, start_time=?, end_time=?, note=?, updated_at=datetime('now') WHERE id=?")
      .bind(v.customerId, v.staffId, v.date, v.start, v.end, v.note, id),
    c.db.prepare('DELETE FROM appointment_services WHERE appointment_id=?').bind(id),
    ...v.serviceIds.map((sid) => c.db.prepare('INSERT INTO appointment_services(appointment_id,service_id) VALUES(?,?)').bind(id, sid)),
  ]);
  return { end_time: v.end };
}, A);

on('POST', '/api/t/:slug/appointments/:id/status', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  if (!APPT_STATUSES.includes(b.status)) fail(400, 'สถานะไม่ถูกต้อง (สถานะ "เสร็จสิ้น" จะตั้งให้อัตโนมัติเมื่อชำระเงินที่ POS)');
  const cur = await c.db.prepare('SELECT status FROM appointments WHERE id=? AND tenant_id=?').bind(id, c.tenant.id).first();
  if (!cur) fail(404, 'ไม่พบนัดหมาย');
  if (cur.status === 'completed') fail(409, 'นัดหมายนี้ชำระเงินแล้ว ต้องยกเลิกบิลก่อนจึงจะเปลี่ยนสถานะได้');
  await c.db.prepare("UPDATE appointments SET status=?, updated_at=datetime('now') WHERE id=?").bind(b.status, id).run();
  if (b.status === 'cancelled' || b.status === 'no_show') {
    later(c, (async () => {
      const a = await c.db.prepare(`${APPT_SELECT} WHERE a.id=?`).bind(id).first();
      await notify(c.env, c.db, c.tenant.id, { kind: 'appt_' + b.status, title: `${b.status === 'cancelled' ? 'ยกเลิกนัด' : 'ลูกค้าไม่มาตามนัด'}: ${a.full_name}`, body: `${a.appt_date} ${a.start_time} · โดย ${c.user.display_name}`, link: `#appointments?date=${a.appt_date}` });
    })());
  }
  return {};
}, A);

// ------------------------------------------------------------------ POS / sales
function saleNumber() {
  const d = bkkToday().replace(/-/g, '').slice(2);
  return `${d}-${randomToken(3).toUpperCase()}`;
}

on('POST', '/api/t/:slug/sales', async (c, b) => {
  const tid = c.tenant.id;
  const idem = b.idempotency_key ? str(b.idempotency_key, { field: 'idempotency_key', max: 80 }) : null;
  if (idem) {
    const prev = await c.db.prepare('SELECT id, sale_number FROM sales WHERE tenant_id=? AND idempotency_key=?').bind(tid, idem).first();
    if (prev) return { id: prev.id, sale_number: prev.sale_number, duplicate: true };
  }

  const walkin = b.walkin === true;
  let customerId = walkin ? null : optId(b.customer_id, 'ลูกค้า');
  if (!walkin && !customerId) fail(400, 'กรุณาเลือกลูกค้า หรือเลือก "ลูกค้าทั่วไป (walk-in)"');
  if (customerId) {
    const ok = await c.db.prepare('SELECT 1 FROM customers WHERE id=? AND tenant_id=? AND active=1').bind(customerId, tid).first();
    if (!ok) fail(400, 'ไม่พบลูกค้า');
  }

  const appointmentId = optId(b.appointment_id, 'นัดหมาย');
  if (appointmentId) {
    if (walkin) fail(400, 'บิลจากนัดหมายต้องผูกกับลูกค้าของนัดนั้น ใช้ walk-in ไม่ได้');
    const ap = await c.db.prepare('SELECT * FROM appointments WHERE id=? AND tenant_id=?').bind(appointmentId, tid).first();
    if (!ap) fail(400, 'ไม่พบนัดหมาย');
    if (ap.customer_id !== customerId) fail(400, 'ลูกค้าในบิลไม่ตรงกับลูกค้าของนัดหมาย');
    if (ap.status === 'cancelled') fail(409, 'นัดหมายนี้ถูกยกเลิกแล้ว');
    if (ap.status === 'completed') fail(409, 'นัดหมายนี้มีบิลที่ชำระแล้ว ไม่สามารถเปิดบิลซ้ำได้');
  }

  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) fail(400, 'ยังไม่มีรายการในบิล');
  if (items.length > 50) fail(400, 'รายการในบิลมากเกินไป');
  const inList = (arr) => arr.map(() => '?').join(',');
  const svcIds = [...new Set(items.filter((i) => !i.product_id).map((i) => int(i.service_id, { field: 'บริการ', min: 1, max: 2 ** 31 })))];
  const prodIds = [...new Set(items.filter((i) => i.product_id).map((i) => int(i.product_id, { field: 'สินค้า', min: 1, max: 2 ** 31 })))];
  const svc = new Map();
  const prod = new Map();
  if (svcIds.length) {
    const { results } = await c.db.prepare(`SELECT * FROM services WHERE tenant_id=? AND active=1 AND id IN (${inList(svcIds)})`).bind(tid, ...svcIds).all();
    results.forEach((x) => svc.set(x.id, x));
  }
  if (prodIds.length) {
    const { results } = await c.db
      .prepare(`SELECT * FROM products WHERE tenant_id=? AND active=1 AND kind='retail' AND id IN (${inList(prodIds)})`)
      .bind(tid, ...prodIds)
      .all();
    results.forEach((x) => prod.set(x.id, x));
  }
  const staffIds = [...new Set(items.map((i) => optId(i.staff_id, 'ช่าง')).filter(Boolean))];
  if (staffIds.length) {
    const { results } = await c.db
      .prepare(`SELECT id FROM staff WHERE tenant_id=? AND id IN (${inList(staffIds)})`)
      .bind(tid, ...staffIds)
      .all();
    if (results.length !== staffIds.length) fail(400, 'มีช่างที่ไม่พบในร้าน');
  }

  let subtotal = 0;
  let itemDiscount = 0;
  const needQty = new Map();
  const lines = items.map((it, idx) => {
    let price, qty, name, serviceId = null, productId = null;
    if (it.product_id) {
      const p = prod.get(Number(it.product_id)) || fail(400, `รายการที่ ${idx + 1}: ไม่พบสินค้า หรือไม่ใช่สินค้าสำหรับขาย`);
      price = p.price;
      qty = int(it.qty ?? 1, { field: `จำนวน "${p.name}"`, min: 1, max: 999 });
      name = p.name;
      productId = p.id;
      needQty.set(p.id, (needQty.get(p.id) || 0) + qty * p.pack_size);
      if (needQty.get(p.id) > p.stock) fail(409, `สต็อก "${p.name}" เหลือ ${Math.floor(p.stock / p.pack_size)} ${p.unit} ไม่พอขาย`);
    } else {
      const s = svc.get(Number(it.service_id)) || fail(400, `รายการที่ ${idx + 1}: ไม่พบบริการหรือบริการถูกปิด`);
      if (s.price_mode === 'fixed') price = s.price_min;
      else {
        price = int(it.unit_price, { field: `ราคา "${s.name}"`, min: 0, max: 1_000_000 });
        if (price < s.price_min || price > s.price_max) {
          fail(400, `ราคา "${s.name}" ต้องอยู่ระหว่าง ${s.price_min.toLocaleString()}–${s.price_max.toLocaleString()} บาท (ใช้ช่องส่วนลดหากต้องการลดราคา)`);
        }
      }
      qty = int(it.qty ?? 1, { field: 'จำนวน', min: 1, max: 99 });
      name = s.name;
      serviceId = s.id;
    }
    const disc = int(it.discount ?? 0, { field: `ส่วนลด "${name}"`, min: 0, max: price * qty });
    subtotal += price * qty;
    itemDiscount += disc;
    return { serviceId, productId, name, price, qty, disc, total: price * qty - disc, staffId: optId(it.staff_id, 'ช่าง') };
  });
  const billDiscount = int(b.bill_discount ?? 0, { field: 'ส่วนลดท้ายบิล', min: 0, max: subtotal - itemDiscount });
  const total = subtotal - itemDiscount - billDiscount;
  const method = PAYMENT_METHODS.includes(b.payment_method) ? b.payment_method : fail(400, 'กรุณาเลือกวิธีชำระเงิน');
  if (b.expected_total !== undefined && Number(b.expected_total) !== total) {
    fail(409, `ยอดรวมไม่ตรงกับที่คำนวณได้ (${total.toLocaleString()} บาท) กรุณาตรวจสอบรายการอีกครั้ง`);
  }

  // supplies used up by the services in this bill (from each service's recipe)
  const svcQty = new Map();
  for (const l of lines) if (l.serviceId) svcQty.set(l.serviceId, (svcQty.get(l.serviceId) || 0) + l.qty);
  const matNeed = new Map();
  if (svcQty.size) {
    const ids = [...svcQty.keys()];
    const { results } = await c.db
      .prepare(`SELECT service_id, product_id, qty FROM service_materials WHERE tenant_id=? AND service_id IN (${ids.map(() => '?').join(',')})`)
      .bind(tid, ...ids)
      .all();
    for (const m of results) matNeed.set(m.product_id, (matNeed.get(m.product_id) || 0) + m.qty * svcQty.get(m.service_id));
  }

  const number = saleNumber();
  const saleIdSql = '(SELECT id FROM sales WHERE tenant_id=? AND sale_number=?)';
  const stmts = [
    c.db
      .prepare(
        `INSERT INTO sales(tenant_id,sale_number,customer_id,is_walkin,appointment_id,subtotal,item_discount,bill_discount,total,payment_method,note,created_by,idempotency_key)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .bind(tid, number, customerId, walkin ? 1 : 0, appointmentId, subtotal, itemDiscount, billDiscount, total, method,
        str(b.note, { field: 'หมายเหตุ', max: 1000 }), c.user.id, idem),
    ...lines.map((l) =>
      c.db
        .prepare(
          `INSERT INTO sale_items(tenant_id,sale_id,service_id,product_id,item_type,name,unit_price,qty,discount,line_total,staff_id)
           VALUES(?,${saleIdSql},?,?,?,?,?,?,?,?,?)`
        )
        .bind(tid, tid, number, l.serviceId, l.productId, l.productId ? 'product' : 'service', l.name, l.price, l.qty, l.disc, l.total, l.staffId)
    ),
    // stock out; the stock >= 0 CHECK aborts the whole bill if another device sold the last unit first
    ...[...needQty].flatMap(([pid, q]) => [
      c.db.prepare("UPDATE products SET stock=stock-?, updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(q, pid, tid),
      c.db
        .prepare(
          `INSERT INTO stock_movements(tenant_id,product_id,type,qty,balance,sale_id,source,cost_value,created_by)
           SELECT ?, id, 'sale', ?, stock, ${saleIdSql}, 'sale', -? * cost * 1.0 / pack_size, ? FROM products WHERE id=?`
        )
        .bind(tid, -q, tid, number, q, c.user.id, pid),
    ]),
    // supplies: never block a bill because the system count is off — take what is on record,
    // note the shortfall (a hint to count stock), and value the full recipe at cost
    ...[...matNeed].flatMap(([pid, q]) => [
      c.db
        .prepare(
          `INSERT INTO stock_movements(tenant_id,product_id,type,qty,balance,sale_id,source,cost_value,note,created_by)
           SELECT ?, id, 'use', -MIN(stock, ?), stock - MIN(stock, ?), ${saleIdSql}, 'service', -? * cost * 1.0 / pack_size,
             CASE WHEN stock < ? THEN 'ในระบบไม่พอ ขาด ' || CAST(? - stock AS INTEGER) || ' ' || CASE WHEN base_unit <> '' THEN base_unit ELSE unit END ELSE 'ใช้ตามสูตรบริการ' END, ?
           FROM products WHERE id=? AND tenant_id=?`
        )
        .bind(tid, q, q, tid, number, q, q, q, c.user.id, pid, tid),
      c.db.prepare("UPDATE products SET stock=stock-MIN(stock, ?), updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(q, pid, tid),
    ]),
  ];
  if (appointmentId) {
    stmts.push(
      c.db.prepare("UPDATE appointments SET status='completed', updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(appointmentId, tid)
    );
  }
  stmts.push(audit(c, 'sale.create', { number, total }));
  await c.db.batch(stmts); // atomic: all or nothing
  const row = await c.db.prepare('SELECT id FROM sales WHERE tenant_id=? AND sale_number=?').bind(tid, number).first();
  later(c, checkLowStock(c, [...needQty.keys(), ...matNeed.keys()]));
  return { id: row.id, sale_number: number, total };
}, A);

on('GET', '/api/t/:slug/sales', async (c) => {
  const sp = c.url.searchParams;
  const from = isoDate(sp.get('from') || bkkToday(), { field: 'วันที่เริ่ม' });
  const to = isoDate(sp.get('to') || from, { field: 'วันที่สิ้นสุด' });
  const { results } = await c.db
    .prepare(
      `SELECT s.*, cu.full_name,
        (SELECT GROUP_CONCAT(name, ', ') FROM sale_items i WHERE i.sale_id=s.id) AS items
       FROM sales s LEFT JOIN customers cu ON cu.id=s.customer_id
       WHERE s.tenant_id=? AND date(s.created_at,'+7 hours') BETWEEN ? AND ?
       ORDER BY s.id DESC LIMIT 500`
    )
    .bind(c.tenant.id, from, to)
    .all();
  return { sales: results };
}, A);

on('GET', '/api/t/:slug/sales/:id', async (c) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const sale = await c.db
    .prepare('SELECT s.*, cu.full_name, cu.phone, u.display_name AS cashier FROM sales s LEFT JOIN customers cu ON cu.id=s.customer_id LEFT JOIN users u ON u.id=s.created_by WHERE s.id=? AND s.tenant_id=?')
    .bind(id, c.tenant.id)
    .first();
  if (!sale) fail(404, 'ไม่พบบิล');
  const { results } = await c.db
    .prepare('SELECT i.*, st.name AS staff_name FROM sale_items i LEFT JOIN staff st ON st.id=i.staff_id WHERE i.sale_id=?')
    .bind(id)
    .all();
  return { sale, items: results };
}, A);

on('POST', '/api/t/:slug/sales/:id/cancel', async (c, b) => {
  const id = int(c.params.id, { field: 'id', min: 1 });
  const reason = str(b.reason, { field: 'เหตุผลการยกเลิก', required: true, max: 300 });
  const sale = await c.db.prepare('SELECT * FROM sales WHERE id=? AND tenant_id=?').bind(id, c.tenant.id).first();
  if (!sale) fail(404, 'ไม่พบบิล');
  if (sale.status !== 'completed') fail(409, 'บิลนี้ถูกยกเลิกไปแล้ว');
  const stmts = [
    c.db
      .prepare("UPDATE sales SET status='cancelled', cancel_reason=?, cancelled_by=?, cancelled_at=datetime('now') WHERE id=? AND status='completed'")
      .bind(reason, c.user.id, id),
  ];
  // put the appointment back so it can be billed again correctly
  if (sale.appointment_id) {
    stmts.push(
      c.db
        .prepare("UPDATE appointments SET status='arrived', updated_at=datetime('now') WHERE id=? AND status='completed'")
        .bind(sale.appointment_id)
    );
  }
  // put back exactly what this bill took out (sold products and supplies used by its services)
  const { results: back } = await c.db
    .prepare(
      `SELECT product_id, CASE WHEN type='use' THEN 'service' ELSE 'sale' END AS src, -SUM(qty) q, -SUM(COALESCE(cost_value,0)) v
       FROM stock_movements WHERE sale_id=? AND tenant_id=? AND type IN ('sale','use') GROUP BY product_id, src`
    )
    .bind(id, c.tenant.id)
    .all();
  for (const l of back) {
    if (l.q <= 0) continue;
    stmts.push(
      c.db.prepare("UPDATE products SET stock=stock+?, updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(l.q, l.product_id, c.tenant.id),
      c.db
        .prepare(
          `INSERT INTO stock_movements(tenant_id,product_id,type,qty,balance,sale_id,source,cost_value,note,created_by)
           VALUES(?,?,'sale_cancel',?,(SELECT stock FROM products WHERE id=?),?,?,?,?,?)`
        )
        .bind(c.tenant.id, l.product_id, l.q, l.product_id, id, l.src, l.v, reason, c.user.id)
    );
  }
  stmts.push(audit(c, 'sale.cancel', { number: sale.sale_number, reason }));
  later(c, notify(c.env, c.db, c.tenant.id, { kind: 'bill_cancel', pref: 'owner_bill_cancel', title: `⚠️ ยกเลิกบิล ${sale.sale_number} (${sale.total.toLocaleString()} บาท)`, body: `เหตุผล: ${reason} · โดย ${c.user.display_name}`, link: `#sale/${id}` }));
  await c.db.batch(stmts);
  return {};
}, O);

// ------------------------------------------------------------------ dashboard & reports
on('GET', '/api/t/:slug/dashboard', async (c) => {
  const tid = c.tenant.id;
  const today = bkkToday();
  const [sales, appts, custs, low] = await Promise.all([
    c.db
      .prepare(
        `SELECT COUNT(*) bills, COALESCE(SUM(total),0) revenue,
          COUNT(DISTINCT customer_id) customers, SUM(is_walkin) walkins
         FROM sales WHERE tenant_id=? AND status='completed' AND date(created_at,'+7 hours')=?`
      )
      .bind(tid, today)
      .first(),
    c.db.prepare(`${APPT_SELECT} WHERE a.tenant_id=? AND a.appt_date=? AND a.status<>'cancelled' ORDER BY a.start_time`).bind(tid, today).all(),
    c.db.prepare('SELECT COUNT(*) n FROM customers WHERE tenant_id=? AND active=1').bind(tid).first('n'),
    c.db
      .prepare('SELECT id, name, kind, stock, unit, base_unit, pack_size, reorder_level FROM products WHERE tenant_id=? AND active=1 AND stock <= reorder_level * pack_size ORDER BY stock*1.0/pack_size LIMIT 10')
      .bind(tid)
      .all(),
  ]);
  return {
    today,
    revenue: sales.revenue,
    bills: sales.bills,
    customers_served: sales.customers + (sales.walkins || 0),
    walkins: sales.walkins || 0,
    total_customers: custs,
    appointments: appts.results.map((a) => ({ ...a, service_ids: JSON.parse(a.service_ids || '[]') })),
    low_stock: low.results,
  };
}, A);

on('GET', '/api/t/:slug/reports', async (c) => {
  const sp = c.url.searchParams;
  const from = isoDate(sp.get('from') || bkkToday(), { field: 'วันที่เริ่ม' });
  const to = isoDate(sp.get('to') || from, { field: 'วันที่สิ้นสุด' });
  if (to < from) fail(400, 'ช่วงวันที่ไม่ถูกต้อง');
  const tid = c.tenant.id;
  const range = `s.tenant_id=? AND date(s.created_at,'+7 hours') BETWEEN ? AND ?`;
  const args = [tid, from, to];
  const [sum, cancelled, byPay, bySvc, byStaff, daily] = await Promise.all([
    c.db
      .prepare(
        `SELECT COUNT(*) bills, COALESCE(SUM(subtotal),0) gross, COALESCE(SUM(item_discount+bill_discount),0) discount,
          COALESCE(SUM(total),0) net, COUNT(DISTINCT customer_id) members, COALESCE(SUM(is_walkin),0) walkins
         FROM sales s WHERE ${range} AND s.status='completed'`
      )
      .bind(...args)
      .first(),
    c.db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total),0) amount FROM sales s WHERE ${range} AND s.status='cancelled'`).bind(...args).first(),
    c.db.prepare(`SELECT payment_method, COUNT(*) bills, SUM(total) amount FROM sales s WHERE ${range} AND s.status='completed' GROUP BY payment_method`).bind(...args).all(),
    c.db
      .prepare(
        `SELECT i.item_type, i.name, SUM(i.qty) qty, SUM(i.line_total) amount FROM sale_items i JOIN sales s ON s.id=i.sale_id
         WHERE ${range} AND s.status='completed' GROUP BY i.item_type, i.name ORDER BY amount DESC`
      )
      .bind(...args)
      .all(),
    c.db
      .prepare(
        `SELECT COALESCE(st.name,'ไม่ระบุช่าง') name, COUNT(*) items, SUM(i.line_total) amount
         FROM sale_items i JOIN sales s ON s.id=i.sale_id LEFT JOIN staff st ON st.id=i.staff_id
         WHERE ${range} AND s.status='completed' GROUP BY i.staff_id ORDER BY amount DESC`
      )
      .bind(...args)
      .all(),
    c.db
      .prepare(
        `SELECT date(s.created_at,'+7 hours') d, COUNT(*) bills, SUM(total) amount FROM sales s
         WHERE ${range} AND s.status='completed' GROUP BY d ORDER BY d`
      )
      .bind(...args)
      .all(),
  ]);
  return {
    from,
    to,
    summary: { ...sum, customers_served: sum.members + sum.walkins },
    cancelled,
    by_payment: byPay.results,
    by_service: bySvc.results.filter((x) => x.item_type !== 'product'),
    by_product: bySvc.results.filter((x) => x.item_type === 'product'),
    by_type: {
      service: bySvc.results.filter((x) => x.item_type !== 'product').reduce((a, x) => a + x.amount, 0),
      product: bySvc.results.filter((x) => x.item_type === 'product').reduce((a, x) => a + x.amount, 0),
    },
    by_staff: byStaff.results,
    daily: daily.results,
  };
}, O);
