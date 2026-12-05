'use strict';

/**
 * Two-factor sign-in with an authenticator app (Dec 4, 2026): TOTP, RFC 6238.
 * The same 6-digit, 30-second codes as Google / Microsoft Authenticator.
 *
 * The secret is kept encrypted (AES-256-GCM) with TOTP_ENC_KEY, else a key derived from JWT_SECRET,
 * so a copy of the users table alone cannot produce codes.
 * A code is accepted one step (30 s) either side of now for clock drift, and never twice
 * (users.totp_last_step), so a code someone saw cannot be replayed.
 */

const crypto = require('crypto');

const ISSUER = 'Getmeds Hub';
const STEP = 30;
const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** A new random secret (160 bits), base32 as the apps expect. */
const generateSecret = () => base32Encode(crypto.randomBytes(20));

function codeAt(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}

const stepNow = (now = Date.now()) => Math.floor(now / 1000 / STEP);

/**
 * The step the code matches (now ±1), or null. A step at or before `lastStep` is refused (used already).
 */
function verify(secret, code, { lastStep = null, now = Date.now() } = {}) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c) || !secret) return null;
  const s = stepNow(now);
  for (const st of [s, s - 1, s + 1]) {
    if (lastStep != null && st <= Number(lastStep)) continue;
    const a = Buffer.from(codeAt(secret, st));
    if (crypto.timingSafeEqual(a, Buffer.from(c))) return st;
  }
  return null;
}

/** What the app scans: otpauth://totp/Getmeds Hub:email?secret=…&issuer=Getmeds Hub */
const otpauthUrl = (secret, account) =>
  `otpauth://totp/${encodeURIComponent(`${ISSUER}:${account}`)}?secret=${secret}&issuer=${encodeURIComponent(ISSUER)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;

const key = () => crypto.createHash('sha256')
  .update(process.env.TOTP_ENC_KEY || `totp:${process.env.JWT_SECRET || 'getmeds_secret_change_in_production'}`).digest();

function encrypt(secret) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}

function decrypt(stored) {
  if (!stored) return null;
  const [v, iv, tag, body] = String(stored).split(':');
  if (v !== 'v1') return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null; // the key changed: the user sets 2FA up again (Admin can reset it)
  }
}

module.exports = { generateSecret, verify, otpauthUrl, encrypt, decrypt, codeAt, stepNow, ISSUER, _base32Encode: base32Encode };
