// Thai QR Payment (EMVCo) helpers: read the shop owner's static PromptPay / TrueMoney QR
// and turn it into a one-time QR that already carries the amount.

export function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function parseTLV(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const tag = s.slice(i, i + 2);
    const len = Number(s.slice(i + 2, i + 4));
    if (!/^\d{2}$/.test(tag) || !Number.isInteger(len) || i + 4 + len > s.length) throw new Error('bad TLV');
    out.push({ tag, value: s.slice(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  return out;
}

const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;

// Validates a payload and describes where the money goes.
export function inspect(payload) {
  const p = String(payload || '').trim();
  if (!/^000201/.test(p) || p.length < 30 || p.length > 512) throw new Error('ไม่ใช่ Thai QR Payment');
  if (crc16(p.slice(0, -4)) !== p.slice(-4).toUpperCase()) throw new Error('QR ไม่สมบูรณ์ (CRC ไม่ตรง)');
  const top = parseTLV(p);
  const get = (t) => top.find((x) => x.tag === t)?.value;
  if (get('53') !== '764') throw new Error('QR นี้ไม่ใช่สกุลเงินบาท');
  if (get('54')) throw new Error('QR นี้มียอดเงินฝังอยู่แล้ว กรุณาใช้ QR รับเงินแบบไม่ระบุยอด');
  const pp = get('29');
  const bill = get('30');
  if (pp) {
    const sub = Object.fromEntries(parseTLV(pp).map((x) => [x.tag, x.value]));
    if (sub['01']) return { kind: 'promptpay', label: 'พร้อมเพย์ (เบอร์โทร)', id: sub['01'] };
    if (sub['02']) return { kind: 'promptpay', label: 'พร้อมเพย์ (เลขประจำตัว)', id: sub['02'] };
    if (sub['03']) return { kind: 'promptpay', label: 'พร้อมเพย์ (e-Wallet ID)', id: sub['03'] };
    throw new Error('ไม่พบเลขพร้อมเพย์ใน QR');
  }
  if (bill) {
    const sub = Object.fromEntries(parseTLV(bill).map((x) => [x.tag, x.value]));
    return { kind: 'billpayment', label: 'QR ร้านค้า (Bill Payment)', id: sub['01'], ref1: sub['02'], ref2: sub['03'] };
  }
  throw new Error('QR นี้ไม่ใช่ QR รับเงินพร้อมเพย์หรือร้านค้า');
}

// Same QR, marked dynamic (01=12) and with the amount (tag 54) inserted, CRC recomputed.
export function withAmount(payload, baht) {
  inspect(payload);
  const amount = Number(baht).toFixed(2);
  const fields = parseTLV(payload.trim()).filter((x) => x.tag !== '63' && x.tag !== '54');
  let body = '';
  for (const f of fields) {
    if (f.tag === '01') body += tlv('01', '12');
    else if (f.tag === '58') body += tlv('54', amount) + tlv('58', f.value);
    else body += tlv(f.tag, f.value);
  }
  if (!fields.some((f) => f.tag === '58')) body += tlv('54', amount);
  body += '6304';
  return body + crc16(body);
}
