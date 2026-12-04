// Notifications: in-app centre + LINE Messaging API (push to shop owners and customers),
// LINE webhook for linking accounts, and the scheduled job (reminders, summaries).
import { bkkToday, utcPlus, randomToken } from './lib.js';

export const PLATFORM = 0; // tenant_id used for the platform owner's own notifications

export const DEFAULT_PREFS = {
  owner_new_appt: true,      // นัดหมายใหม่
  owner_bill_cancel: true,   // บิลถูกยกเลิก
  owner_low_stock: true,     // ของใกล้หมด
  owner_daily_summary: true, // สรุปยอดปิดร้าน 21:00
  owner_subscription: true,  // แพ็กเกจใกล้หมดอายุ
  cust_confirm: true,        // ยืนยันนัดให้ลูกค้า
  cust_remind_1d: true,      // เตือนลูกค้าก่อนนัด 1 วัน
  cust_remind_2h: true,      // เตือนลูกค้าก่อนนัด 2 ชั่วโมง
  cust_birthday: true,       // อวยพรวันเกิด 09:00
};

// ---------------------------------------------------------------- secrets at rest
async function aesKey(env) {
  if (!env.PLATFORM_ADMIN_KEY) throw new Error('PLATFORM_ADMIN_KEY is required to store LINE credentials');
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${env.PLATFORM_ADMIN_KEY}:salondesk-line-v1`));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const b64e = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
const b64d = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), new TextEncoder().encode(text)));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64e(out);
}
export async function unseal(env, enc) {
  const all = b64d(enc);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await aesKey(env), all.slice(12));
  return new TextDecoder().decode(pt);
}

// ---------------------------------------------------------------- LINE API
const lineBase = (env) => env.LINE_API_BASE || 'https://api.line.me';
export async function lineCall(env, token, method, path, body) {
  const res = await fetch(lineBase(env) + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* not json */ }
  if (!res.ok) {
    const err = new Error(data.message || `LINE ${res.status}`);
    err.status = res.status;
    err.details = data.details;
    throw err;
  }
  return data;
}

export async function getChannel(env, db, tenantId) {
  const row = await db.prepare('SELECT * FROM line_channels WHERE tenant_id=?').bind(tenantId).first();
  if (!row) return null;
  try {
    return {
      token: await unseal(env, row.token_enc),
      secret: await unseal(env, row.secret_enc),
      basic_id: row.basic_id,
      bot_name: row.bot_name,
      prefs: { ...DEFAULT_PREFS, ...JSON.parse(row.prefs || '{}') },
    };
  } catch (e) {
    console.error('line channel unreadable', tenantId, e);
    return null;
  }
}

// Sends one text message. With a dedupe key it goes out at most once per recipient.
export async function pushLine(env, db, tenantId, to, text, kind, dedupeKey = null, channel = null) {
  const ch = channel || (await getChannel(env, db, tenantId));
  if (!ch || !to) return false;
  let logId;
  try {
    const row = await db
      .prepare('INSERT INTO line_messages(tenant_id,kind,to_id,dedupe_key) VALUES(?,?,?,?) RETURNING id')
      .bind(tenantId, kind, to, dedupeKey)
      .first();
    logId = row.id;
  } catch (e) {
    if (/UNIQUE/.test(String(e?.message))) return false; // already sent
    throw e;
  }
  try {
    await lineCall(env, ch.token, 'POST', '/v2/bot/message/push', { to, messages: [{ type: 'text', text: text.slice(0, 4900) }] });
    return true;
  } catch (e) {
    await db.prepare("UPDATE line_messages SET status='failed', error=? WHERE id=?").bind(String(e.message).slice(0, 300), logId).run();
    return false;
  }
}

// In-app notification (+ LINE to the shop's linked owners when the pref is on).
export async function notify(env, db, tenantId, { kind, title, body = '', link = '', dedupe = null, pref = null }) {
  try {
    await db
      .prepare('INSERT INTO notifications(tenant_id,kind,title,body,link,dedupe_key) VALUES(?,?,?,?,?,?)')
      .bind(tenantId, kind, title, body, link, dedupe)
      .run();
  } catch (e) {
    if (/UNIQUE/.test(String(e?.message))) return; // already notified
    throw e;
  }
  if (!pref) return;
  const ch = await getChannel(env, db, tenantId);
  if (!ch || (pref !== true && !ch.prefs[pref])) return;
  const { results } = await db.prepare('SELECT line_user_id FROM line_recipients WHERE tenant_id=?').bind(tenantId).all();
  for (const r of results) await pushLine(env, db, tenantId, r.line_user_id, body ? `${title}\n${body}` : title, kind, dedupe, ch);
}

// Run work after the response is sent; never let a notification failure break the request.
export function later(c, promise) {
  const p = Promise.resolve(promise).catch((e) => console.error('notify failed', e));
  if (c.ctx?.waitUntil) c.ctx.waitUntil(p);
  return p;
}

// ---------------------------------------------------------------- formatting
const TH_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
export const thDate = (iso) => { const [y, m, d] = iso.slice(0, 10).split('-').map(Number); return `${d} ${TH_MONTHS[m - 1]} ${y + 543}`; };
export const money = (n) => Number(n || 0).toLocaleString('en-US');
const apptEpoch = (a) => Date.parse(`${a.appt_date}T${a.start_time}:00+07:00`);
const bkkNow = () => new Date(Date.now() + 7 * 3600e3);

export function apptConfirmText(shop, a) {
  return `✅ ยืนยันนัดหมาย ${shop}\nคุณ${a.full_name}\n📅 ${thDate(a.appt_date)} เวลา ${a.start_time} น.\n✂️ ${a.services || '-'}${a.staff_name ? `\n💇 ช่าง${a.staff_name}` : ''}\n\nหากต้องการเลื่อนนัด กรุณาตอบกลับข้อความนี้`;
}

// ---------------------------------------------------------------- link codes
export async function createLinkCode(db, tenantId, kind, refId) {
  const code = 'SD' + randomToken(4).toUpperCase().slice(0, 6);
  await db.batch([
    db.prepare("DELETE FROM line_link_codes WHERE expires_at < datetime('now') OR (tenant_id=? AND kind=? AND ref_id=? AND used_at IS NULL)").bind(tenantId, kind, refId),
    db.prepare('INSERT INTO line_link_codes(code,tenant_id,kind,ref_id,expires_at) VALUES(?,?,?,?,?)').bind(code, tenantId, kind, refId, utcPlus(7 * 86400)),
  ]);
  return code;
}

// ---------------------------------------------------------------- webhook
async function hmacBase64(secret, body) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64e(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))));
}

export async function handleWebhook(env, db, tenantId, request, shopName) {
  const ch = await getChannel(env, db, tenantId);
  if (!ch) return new Response('not configured', { status: 404 });
  const raw = await request.text();
  const sig = request.headers.get('x-line-signature') || '';
  const expected = await hmacBase64(ch.secret, raw);
  if (sig.length !== expected.length || sig !== expected) return new Response('bad signature', { status: 401 });
  let body;
  try { body = JSON.parse(raw); } catch { return new Response('bad json', { status: 400 }); }
  for (const ev of body.events || []) {
    const uid = ev.source?.userId;
    const reply = (text) => ev.replyToken && lineCall(env, ch.token, 'POST', '/v2/bot/message/reply', { replyToken: ev.replyToken, messages: [{ type: 'text', text }] }).catch(() => {});
    if (ev.type === 'follow' && uid) {
      await reply(`ขอบคุณที่เพิ่มเพื่อน ${shopName} 🙏\nถ้าได้รับรหัสเชื่อมต่อจากร้าน (ขึ้นต้นด้วย SD) พิมพ์ส่งมาได้เลยค่ะ`);
      continue;
    }
    if (ev.type !== 'message' || ev.message?.type !== 'text' || !uid) continue;
    const m = /\bSD[A-F0-9]{6}\b/i.exec(ev.message.text || '');
    if (!m) continue;
    const code = m[0].toUpperCase();
    const link = await db
      .prepare("SELECT * FROM line_link_codes WHERE code=? AND tenant_id=? AND used_at IS NULL AND expires_at > datetime('now')")
      .bind(code, tenantId)
      .first();
    if (!link) { await reply('รหัสนี้ไม่ถูกต้องหรือหมดอายุแล้ว กรุณาขอรหัสใหม่จากร้าน'); continue; }
    let name = '';
    try { name = (await lineCall(env, ch.token, 'GET', `/v2/bot/profile/${encodeURIComponent(uid)}`)).displayName || ''; } catch { /* optional */ }
    if (link.kind === 'owner') {
      await db.batch([
        db
          .prepare('INSERT INTO line_recipients(tenant_id,line_user_id,user_id,display_name) VALUES(?,?,?,?) ON CONFLICT(tenant_id,line_user_id) DO UPDATE SET user_id=excluded.user_id, display_name=excluded.display_name')
          .bind(tenantId, uid, link.ref_id, name),
        db.prepare("UPDATE line_link_codes SET used_at=datetime('now') WHERE code=?").bind(code),
      ]);
      await reply(`เชื่อมต่อสำเร็จ ✅\nLINE นี้จะได้รับการแจ้งเตือนของ ${shopName}`);
    } else {
      await db.batch([
        db.prepare('UPDATE customers SET line_user_id=NULL WHERE tenant_id=? AND line_user_id=?').bind(tenantId, uid),
        db.prepare("UPDATE customers SET line_user_id=?, updated_at=datetime('now') WHERE id=? AND tenant_id=?").bind(uid, link.ref_id, tenantId),
        db.prepare("UPDATE line_link_codes SET used_at=datetime('now') WHERE code=?").bind(code),
      ]);
      await reply(`เชื่อมต่อสำเร็จ ✅\nคุณจะได้รับการยืนยันและแจ้งเตือนนัดหมายจาก ${shopName} ทาง LINE นี้ค่ะ`);
    }
    await notify(env, db, tenantId, { kind: 'line_linked', title: link.kind === 'owner' ? `เชื่อม LINE แจ้งเตือนแล้ว${name ? ': ' + name : ''}` : `ลูกค้าเชื่อม LINE แล้ว${name ? ': ' + name : ''}`, link: link.kind === 'customer' ? `#customer/${link.ref_id}` : '#settings' });
  }
  return new Response('ok');
}

// ---------------------------------------------------------------- scheduled job (every 15 minutes)
export async function runScheduled(env, db) {
  const now = Date.now();
  const bkk = bkkNow();
  const hour = env.TEST_BKK_HOUR !== undefined ? Number(env.TEST_BKK_HOUR) : bkk.getUTCHours(); // override only for local tests
  const today = bkkToday();
  const tomorrow = new Date(bkk.getTime() + 86400e3).toISOString().slice(0, 10);
  const { results: tenants } = await db.prepare("SELECT * FROM tenants WHERE status='active'").all();

  for (const t of tenants) {
    try {
      // subscription expiry (in-app + LINE), 7 / 3 / 1 days before
      const until = t.paid_until && t.paid_until > utcPlus(0) ? t.paid_until : t.trial_ends_at;
      if (until && hour >= 10) {
        const days = Math.ceil((Date.parse(until.replace(' ', 'T') + 'Z') - now) / 86400e3);
        if ([7, 3, 1].includes(days)) {
          const paid = t.paid_until && t.paid_until > utcPlus(0);
          await notify(env, db, t.id, {
            kind: 'subscription', pref: 'owner_subscription', dedupe: `sub:${until}:${days}`, link: '#billing',
            title: `${paid ? 'แพ็กเกจ' : 'ช่วงทดลองใช้'} SalonDesk จะหมดใน ${days} วัน`,
            body: 'ชำระเงินในเมนู "แพ็กเกจและการชำระเงิน" เพื่อใช้งานต่อเนื่อง ข้อมูลร้านอยู่ครบ',
          });
        }
      }

      const ch = await getChannel(env, db, t.id);
      if (!ch) continue;

      // customer reminders: 1 day and 2 hours before
      if (ch.prefs.cust_remind_1d || ch.prefs.cust_remind_2h) {
        const { results: appts } = await db
          .prepare(
            `SELECT a.*, c.full_name, c.line_user_id, st.name AS staff_name,
               (SELECT GROUP_CONCAT(sv.name, ', ') FROM appointment_services x JOIN services sv ON sv.id=x.service_id WHERE x.appointment_id=a.id) AS services
             FROM appointments a JOIN customers c ON c.id=a.customer_id LEFT JOIN staff st ON st.id=a.staff_id
             WHERE a.tenant_id=? AND a.status IN ('confirmed','arrived') AND a.appt_date BETWEEN ? AND ? AND c.line_user_id IS NOT NULL AND c.active=1`
          )
          .bind(t.id, today, tomorrow)
          .all();
        for (const a of appts) {
          const mins = (apptEpoch(a) - now) / 60000;
          if (mins <= 0) continue;
          if (ch.prefs.cust_remind_2h && mins <= 130) {
            await pushLine(env, db, t.id, a.line_user_id, `⏰ อีกประมาณ 2 ชั่วโมงถึงเวลานัดที่ ${t.name}\nวันนี้ เวลา ${a.start_time} น.\n✂️ ${a.services || '-'}\nแล้วพบกันนะคะ 😊`, 'remind_2h', `appt:${a.id}:${a.appt_date}${a.start_time}:2h`, ch);
          } else if (ch.prefs.cust_remind_1d && mins <= 24 * 60 + 10 && mins > 130) {
            await pushLine(env, db, t.id, a.line_user_id, `📅 แจ้งเตือนนัดหมายพรุ่งนี้ที่ ${t.name}\nคุณ${a.full_name}\n${thDate(a.appt_date)} เวลา ${a.start_time} น.\n✂️ ${a.services || '-'}${a.staff_name ? `\n💇 ช่าง${a.staff_name}` : ''}\n\nหากต้องการเลื่อนนัด กรุณาตอบกลับข้อความนี้`, 'remind_1d', `appt:${a.id}:${a.appt_date}${a.start_time}:1d`, ch);
          }
        }
      }

      // birthday greetings at 09:00
      if (ch.prefs.cust_birthday && hour >= 9 && hour < 20) {
        const { results: bdays } = await db
          .prepare("SELECT id, full_name, line_user_id FROM customers WHERE tenant_id=? AND active=1 AND line_user_id IS NOT NULL AND substr(birthday,6,5)=?")
          .bind(t.id, today.slice(5))
          .all();
        for (const cu of bdays) {
          await pushLine(env, db, t.id, cu.line_user_id, `🎂 สุขสันต์วันเกิดคุณ${cu.full_name} ค่ะ\nขอให้มีความสุขมากๆ ปีนี้สวยปังยิ่งกว่าเดิม 💖\nจาก ${t.name}`, 'birthday', `bday:${cu.id}:${today.slice(0, 4)}`, ch);
        }
      }

      // daily summary to owners at 21:00
      if (ch.prefs.owner_daily_summary && hour >= 21) {
        const [s, nextAppts, low] = await Promise.all([
          db.prepare(`SELECT COUNT(*) bills, COALESCE(SUM(total),0) revenue, COUNT(DISTINCT customer_id) + COALESCE(SUM(is_walkin),0) customers
                      FROM sales WHERE tenant_id=? AND status='completed' AND date(created_at,'+7 hours')=?`).bind(t.id, today).first(),
          db.prepare("SELECT COUNT(*) n FROM appointments WHERE tenant_id=? AND appt_date=? AND status IN ('confirmed','arrived')").bind(t.id, tomorrow).first('n'),
          db.prepare('SELECT COUNT(*) n FROM products WHERE tenant_id=? AND active=1 AND stock <= reorder_level * pack_size').bind(t.id).first('n'),
        ]);
        const { results: rcpt } = await db.prepare('SELECT line_user_id FROM line_recipients WHERE tenant_id=?').bind(t.id).all();
        const text = `📊 สรุปยอดวันนี้ ${t.name}\n${thDate(today)}\n\n💰 ยอดขาย ${money(s.revenue)} บาท (${s.bills} บิล)\n👥 ลูกค้า ${s.customers} คน\n📅 นัดพรุ่งนี้ ${nextAppts} คิว${low ? `\n📦 ของใกล้หมด ${low} รายการ` : ''}`;
        for (const r of rcpt) await pushLine(env, db, t.id, r.line_user_id, text, 'daily_summary', `summary:${today}`, ch);
      }
    } catch (e) {
      console.error('scheduled failed for tenant', t.id, e);
    }
  }
}
