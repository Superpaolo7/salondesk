// Shared helpers: responses, validation, crypto, time.

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const fail = (status, message, extra) => {
  throw new HttpError(status, message, extra);
};

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

export async function readJson(request) {
  if (!request.headers.get('content-type')?.includes('application/json')) return {};
  try {
    const text = await request.text();
    if (!text.trim()) return {}; // e.g. POST /finish with no body
    const body = JSON.parse(text);
    return body && typeof body === 'object' ? body : {};
  } catch {
    fail(400, 'รูปแบบข้อมูลไม่ถูกต้อง');
  }
}

// ---------- validation ----------
export function str(v, { field, max = 200, required = false } = {}) {
  const s = (v ?? '').toString().trim();
  if (required && !s) fail(400, `กรุณากรอก${field}`);
  if (s.length > max) fail(400, `${field}ยาวเกิน ${max} ตัวอักษร`);
  return s;
}

export function int(v, { field, min = 0, max = 10_000_000, required = true } = {}) {
  if ((v === null || v === undefined || v === '') && !required) return null;
  const n = Number(v);
  if (!Number.isInteger(n)) fail(400, `${field}ต้องเป็นจำนวนเต็ม`);
  if (n < min || n > max) fail(400, `${field}ต้องอยู่ระหว่าง ${min.toLocaleString()}–${max.toLocaleString()}`);
  return n;
}

export function optId(v, field) {
  if (v === null || v === undefined || v === '') return null;
  return int(v, { field, min: 1, max: 2 ** 31 });
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export function isoDate(v, { field, required = true } = {}) {
  const s = (v ?? '').toString().trim();
  if (!s) {
    if (required) fail(400, `กรุณาระบุ${field}`);
    return null;
  }
  const m = DATE_RE.exec(s);
  if (!m) fail(400, `${field}ต้องเป็นรูปแบบ YYYY-MM-DD`);
  const y = +m[1];
  // Guard against Buddhist-era years (พ.ศ.) being saved as ค.ศ.
  if (y > 2400) fail(400, `${field}: กรุณาใช้ปี ค.ศ. (ระบบได้รับปี ${y} ซึ่งน่าจะเป็น พ.ศ.)`);
  if (y < 1900 || y > 2200) fail(400, `${field}: ปีไม่ถูกต้อง`);
  const d = new Date(Date.UTC(y, +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) fail(400, `${field}ไม่มีอยู่จริง`);
  return s;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
export function hhmm(v, field) {
  const s = (v ?? '').toString().trim();
  if (!TIME_RE.test(s)) fail(400, `กรุณาระบุ${field} (ชั่วโมง:นาที)`);
  return s;
}

export const toMinutes = (t) => +t.slice(0, 2) * 60 + +t.slice(3, 5);
export const fromMinutes = (m) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export function phone(v) {
  const s = (v ?? '').toString().replace(/[\s-]/g, '');
  if (s && !/^\+?\d{9,15}$/.test(s)) fail(400, 'เบอร์โทรไม่ถูกต้อง');
  return s;
}

export function slugOk(s) {
  return /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(s);
}

// ---------- time (Asia/Bangkok, UTC+7, no DST) ----------
export function bkkToday() {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
}
export function utcPlus(seconds) {
  return new Date(Date.now() + seconds * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

// ---------- crypto ----------
const enc = new TextEncoder();
export const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
export function randomToken(bytes = 32) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function sha256(text) {
  return b64(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}
export async function hashPassword(password, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 }, key, 256);
  return { hash: b64(bits), salt: b64(salt) };
}
export function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
export function checkPasswordStrength(pw) {
  const s = (pw ?? '').toString();
  if (s.length < 8) fail(400, 'รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร');
  if (s.length > 128) fail(400, 'รหัสผ่านยาวเกินไป');
  return s;
}

export function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
