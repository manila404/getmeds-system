'use strict';

/**
 * Scan to fill (Dec 9, 2026): Getmeds' side of the shared Bishnoi OCR service
 * (separate repo: bishnoi-ocr-service). A person picks a receipt, deposit slip, ID, PO or
 * prescription on a form; it goes from here, with Getmeds' company key, to the OCR service; the
 * fields that come back fill the form, and the person checks and edits them.
 *
 *   OCR_URL   e.g. http://bishnoi-ocr:8080 (internal Docker network; never public)
 *   OCR_KEY   Getmeds' company key on the OCR service
 * Without both, scanning is simply off (the buttons don't show).
 *
 * Security: only signed-in users reach this; each scan is recorded with who sent it, and only
 * they can read its result. The document is deleted from the OCR service as soon as its fields
 * are read (the original stays wherever the form attaches it).
 * Getmeds adds what only it knows: order lines matched to its products, and existing customers
 * with the same name or TIN.
 */
const db = require('../db/database');

const PROFILES = ['receipt', 'payment_proof', 'customer', 'order'];
const MAX_BYTES = 15 * 1024 * 1024;

class OcrError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new OcrError(status, code, message); };

const base = () => String(process.env.OCR_URL || '').replace(/\/+$/, '');
const isEnabled = () => Boolean(base() && process.env.OCR_KEY);

async function call(path, { method = 'GET', body, timeoutMs = 70000 } = {}) {
  let res;
  try {
    res = await fetch(`${base()}${path}`, {
      method, body, headers: { Authorization: `Bearer ${process.env.OCR_KEY}` }, signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    console.error(`[OCR] ${method} ${path} could not reach the OCR service: ${err.message}`);
    fail(503, 'OCR_UNAVAILABLE', 'Scanning is not available right now. Type the details in, or try again later.');
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.success === false) {
    const e = json && json.error ? json.error : { code: 'OCR_ERROR', message: `The OCR service answered ${res.status}.` };
    fail(res.status >= 500 ? 502 : res.status === 413 || res.status === 415 || res.status === 429 ? res.status : 400, e.code, e.message);
  }
  return json.data;
}

// ─── Getmeds' own matching ──────────────────────────────────────────────────

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const tokens = (s) => norm(s).split(' ').filter((t) => t.length > 1);
let productCache = { at: 0, rows: [] };
async function products() {
  if (Date.now() - productCache.at < 5 * 60 * 1000) return productCache.rows;
  const rows = await db.prepare('SELECT id, name, sku, unit_price FROM products WHERE is_active = 1').all();
  productCache = { at: Date.now(), rows: rows.map((p) => ({ ...p, _t: new Set(tokens(p.name)) })) };
  return productCache.rows;
}

/**
 * The best product for an order line: words in common, with the strength ("500mg") and the first
 * word (the medicine's name) counting most. A weak match is left for the person to pick.
 */
async function matchProduct(description) {
  const want = tokens(description);
  if (!want.length) return null;
  const strengths = want.filter((t) => /\d/.test(t));
  let best = null;
  for (const p of await products()) {
    let score = 0;
    for (const t of want) if (p._t.has(t)) score += /\d/.test(t) ? 2 : 1;
    if (p._t.has(want[0])) score += 2;
    if (strengths.length && !strengths.some((t) => p._t.has(t))) score -= 1;
    const ratio = score / (want.length + 3);
    if (!best || ratio > best.ratio) best = { ratio, p };
  }
  if (!best || best.ratio < 0.45) return null;
  return { product_id: best.p.id, name: best.p.name, sku: best.p.sku, unit_price: best.p.unit_price, match: Math.min(1, Math.round(best.ratio * 100) / 100) };
}

/** Customers already in Getmeds with this TIN or a very similar name (to pick instead of a duplicate). */
async function similarCustomers(name, tin) {
  const out = [];
  if (tin) out.push(...await db.prepare('SELECT id, name, category, address FROM customers WHERE tin = ? LIMIT 3').all(tin));
  const key = tokens(name).filter((t) => t.length > 2).slice(0, 3);
  if (key.length) {
    const rows = await db.prepare(
      `SELECT id, name, category, address FROM customers WHERE ${key.map(() => 'lower(name) LIKE ?').join(' AND ')} LIMIT 5`
    ).all(...key.map((t) => `%${t}%`));
    for (const r of rows) if (!out.some((o) => o.id === r.id)) out.push(r);
  }
  return out.slice(0, 5);
}

async function enrich(profile, fields) {
  const out = { ...fields };
  if (profile === 'order' && out.items && Array.isArray(out.items.value)) {
    out.items = { ...out.items, value: await Promise.all(out.items.value.map(async (it) => ({ ...it, product: await matchProduct(it.description) }))) };
  }
  if (profile === 'customer' && (out.name || out.tin)) {
    const same = await similarCustomers(out.name && out.name.value, out.tin && out.tin.value);
    if (same.length) out.existing_customers = { value: same, confidence: 1, source: null };
  }
  return out;
}

// ─── Scans ──────────────────────────────────────────────────────────────────

/** What the form gets: status and, when done, the fields (then the document is removed from the OCR service). */
async function settle(row, job) {
  if (job.status === 'done' || job.status === 'failed') {
    const fields = job.status === 'done' ? await enrich(row.profile, job.fields || {}) : null;
    await db.prepare('UPDATE ocr_scans SET status = ?, finished_at = ? WHERE job_id = ?').run(job.status, new Date().toISOString(), row.job_id);
    call(`/v1/jobs/${row.job_id}`, { method: 'DELETE', timeoutMs: 15000 }).catch(() => {}); // the fields are all we keep
    return { id: row.job_id, status: job.status, method: job.method, pages: job.pages, fields, error: job.error || null };
  }
  return { id: row.job_id, status: job.status, fields: null, error: null };
}

/** Send a document; waits up to ~25 s for it, otherwise the form asks again with `result`. */
async function scan(user, { buffer, mime, fileName, profile }) {
  if (!isEnabled()) fail(404, 'OCR_OFF', 'Scanning is not set up.');
  if (!PROFILES.includes(profile)) fail(400, 'VALIDATION_ERROR', `What is being scanned must be one of: ${PROFILES.join(', ')}.`);
  if (!buffer || !buffer.length) fail(400, 'VALIDATION_ERROR', 'Choose a photo, screenshot or PDF to scan.');
  if (buffer.length > MAX_BYTES) fail(413, 'TOO_LARGE', 'The file is over 15 MB. Take a smaller photo or a PDF of only the page needed.');
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime || 'application/octet-stream' }), String(fileName || 'document').slice(0, 150));
  form.append('profile', profile);
  form.append('ref', `user:${user.id}`);
  const job = await call('/v1/jobs?wait=25', { method: 'POST', body: form });
  await db.prepare('INSERT INTO ocr_scans (job_id, user_id, profile, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(job.id, user.id, profile, job.status, new Date().toISOString());
  return settle({ job_id: job.id, profile }, job);
}

/** A scan's result, for the person who sent it only. */
async function result(user, jobId) {
  const row = await db.prepare('SELECT * FROM ocr_scans WHERE job_id = ? AND user_id = ?').get(String(jobId), user.id);
  if (!row) fail(404, 'NOT_FOUND', 'No such scan.');
  if (row.status === 'done' || row.status === 'failed') fail(410, 'GONE', 'This scan was already read. Scan the document again.');
  return settle(row, await call(`/v1/jobs/${row.job_id}`, { timeoutMs: 15000 }));
}

module.exports = { isEnabled, scan, result, matchProduct, similarCustomers, PROFILES, OcrError, _resetCache: () => { productCache = { at: 0, rows: [] }; } };
