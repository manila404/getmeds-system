'use strict';

/**
 * Error log (Dec 4, 2026).
 *
 * Users are not technical. When something unexpected breaks (HTTP 500+), they see one plain sentence and
 * a short reference — "ERR-7K3F9Q" — and the real problem is saved here for Admin, who reads it on the
 * Error log page (Administration → Error log) and can mark it resolved.
 *
 * What is saved: when, the action (method + path), who was signed in, the status, the error's code,
 * message and stack. What is NOT saved: request bodies (they can hold passwords) and query strings.
 * Before saving, anything that looks like a secret is masked: connection-string passwords, bearer tokens,
 * API keys / secrets / passwords written as key=value, and the one-time tokens some paths carry.
 *
 * record() never throws and always returns a reference: if the database itself is what failed, the
 * error still goes to the server log under the same reference, so it can be found either way.
 */

const crypto = require('crypto');
const db = require('../db/database');

const KEEP_DAYS = 180;
// No 0/O/1/I/L, so a reference read out over the phone cannot be misheard.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

function newRef() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return `ERR-${out}`;
}

/** Mask secrets in free text before it is stored. */
function scrub(text) {
  if (text === null || text === undefined) return text;
  return String(text)
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/gi, '$1****@')
    .replace(/(Bearer|Zoho-oauthtoken)\s+[A-Za-z0-9._~+/=-]+/g, '$1 ****')
    .replace(/((?:password|passwd|secret|token|api[_-]?key|refresh_token|client_secret)["']?\s*[:=]\s*["']?)[^"'\s,;&]+/gi, '$1****')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '****jwt****');
}

/** The path without its query string, with one-time tokens masked. */
function cleanPath(url) {
  return String(url || '')
    .split('?')[0]
    .replace(/(\/ma-approvals\/)[^/]+/, '$1****')
    .replace(/(\/attachment-view\/)[^/]+/, '$1****')
    .slice(0, 300);
}

let lastPurge = 0;
async function purgeOld() {
  if (Date.now() - lastPurge < 6 * 3600 * 1000) return;
  lastPurge = Date.now();
  const before = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();
  await db.prepare('DELETE FROM error_logs WHERE created_at < ?').run(before);
}

/**
 * Save one unexpected error. Returns its reference. Never throws.
 * @param {Error} err
 * @param {import('express').Request} [req]
 * @param {number} [status]
 */
async function record(err, req, status = 500) {
  const ref = newRef();
  const user = (req && req.user) || {};
  const message = scrub(err && err.message ? err.message : String(err));
  const stack = scrub(err && err.stack ? String(err.stack).slice(0, 8000) : null);
  const path = req ? cleanPath(req.originalUrl || req.url) : null;
  const method = req ? req.method : null;
  console.error(`[ERROR] ${ref} ${method || ''} ${path || ''} → ${status}: ${message}`);
  try {
    await db.prepare(
      `INSERT INTO error_logs (ref, created_at, method, path, status, code, message, stack, user_id, user_name, user_email, user_role, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      ref, new Date().toISOString(), method, path, status, err && err.code ? String(err.code).slice(0, 60) : null,
      message ? message.slice(0, 2000) : null, stack, user.id || null, user.name || null, user.email || null,
      user.role || null, req && req.headers ? String(req.headers['user-agent'] || '').slice(0, 300) : null
    );
    purgeOld().catch(() => {});
  } catch (saveErr) {
    // The database may be the very thing that failed. The console line above still carries the reference.
    console.error(`[ERROR] ${ref} could not be saved to error_logs: ${saveErr.message}`);
  }
  return ref;
}

/** The sentence a person sees. */
const friendlyMessage = (ref) =>
  `Something went wrong on our side. Please try again. If it keeps happening, give your Admin this reference: ${ref}.`;

// ─── Admin ──────────────────────────────────────────────────────────────────

class ErrorLogError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function list({ q, state = 'open', limit = 100, offset = 0 } = {}) {
  const where = [];
  const params = [];
  if (state === 'open') where.push('e.resolved_at IS NULL');
  else if (state === 'resolved') where.push('e.resolved_at IS NOT NULL');
  const term = String(q || '').trim();
  if (term) {
    where.push('(e.ref ILIKE ? OR e.message ILIKE ? OR e.path ILIKE ? OR e.user_email ILIKE ? OR e.user_name ILIKE ?)');
    const like = `%${term}%`;
    params.push(like, like, like, like, like);
  }
  const sqlWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const off = Math.max(Number(offset) || 0, 0);
  const rows = await db.prepare(
    `SELECT e.id, e.ref, e.created_at, e.method, e.path, e.status, e.code, e.message, e.user_name, e.user_email, e.user_role,
            e.resolved_at, r.name AS resolved_by_name, e.resolution_note
       FROM error_logs e LEFT JOIN users r ON r.id = e.resolved_by ${sqlWhere}
      ORDER BY e.id DESC LIMIT ${lim} OFFSET ${off}`
  ).all(...params);
  const counts = await db.prepare(
    `SELECT COUNT(*) FILTER (WHERE resolved_at IS NULL) AS open,
            COUNT(*) FILTER (WHERE resolved_at IS NULL AND created_at >= ?) AS open_today,
            COUNT(*) AS total
       FROM error_logs`
  ).get(new Date(Date.now() - 86400000).toISOString());
  return {
    errors: rows,
    counts: { open: Number(counts.open), last_24h_open: Number(counts.open_today), total: Number(counts.total) }
  };
}

async function get(ref) {
  const row = await db.prepare(
    `SELECT e.*, r.name AS resolved_by_name FROM error_logs e LEFT JOIN users r ON r.id = e.resolved_by WHERE upper(e.ref) = upper(?)`
  ).get(String(ref || '').trim());
  if (!row) throw new ErrorLogError(404, 'NOT_FOUND', 'No error with that reference.');
  return row;
}

async function resolve(user, ref, note) {
  const row = await get(ref);
  const text = String(note || '').trim().slice(0, 1000) || null;
  await db.prepare('UPDATE error_logs SET resolved_at = ?, resolved_by = ?, resolution_note = ? WHERE id = ?')
    .run(new Date().toISOString(), user.id, text, row.id);
  return get(row.ref);
}

async function reopen(ref) {
  const row = await get(ref);
  await db.prepare('UPDATE error_logs SET resolved_at = NULL, resolved_by = NULL, resolution_note = NULL WHERE id = ?').run(row.id);
  return get(row.ref);
}

module.exports = { record, friendlyMessage, list, get, resolve, reopen, ErrorLogError, _scrub: scrub, _cleanPath: cleanPath, _newRef: newRef };
