'use strict';

/**
 * Target clients of a Marketing Activity, each with its own commitment (Dec 7, 2026).
 *
 * The MedRep tags the clients the expected return (fund × 10) is to come from and, for each one,
 * commits to an amount and a date ("commitment date"). The amounts add up to the expected return.
 * The Team Lead and Head approve them with the form; if they don't agree, they return the form to
 * the MedRep, who changes them. Once the MKTG is approved they are fixed.
 *
 * One client = one cycle per MKTG:
 *   window    from the day Finance releases the fund (advance_posted_at) to the commitment date;
 *   sales     the client's Zoho invoices in the window, each tied to this MKTG by its Reference#
 *             (SO / GM order) until the target is reached, less their credit notes (as invoiced, VAT
 *             included; drafts and voids not counted). See "Tying" below. The client is found through
 *             its Zoho customer id (customers.zoho_contact_id);
 *   status    not_released  the fund is not released yet (or the MKTG is still waiting for approval)
 *             in_progress   released, before the commitment date, not reached yet
 *             reached       its sales reached its own target: the cycle is complete and the client
 *                           can be funded again
 *             missed        the commitment date passed without reaching the target
 *             not_linked    the customer has no Zoho id, so its invoices can't be found
 *             no_commitment tagged before Dec 7, 2026 with no amount or date
 *   Each client counts up to its own target only, so one big buyer cannot hide the others.
 *
 * Warning (never a block): when a client is tagged again while an earlier cycle of theirs is not
 * reached, the form and the approvers see it. It's on the Team Lead and Head to approve or not.
 *
 * Alerts only on the commitment date set in the form: when it passes unreached, the requester and
 * the approvers are told once; when a client reaches its target, the requester is told once.
 */

const db = require('../db/database');
const C = require('../constants/marketingActivities');

class TargetError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new TargetError(status, code, message); };

const MAX_TARGETS = 50;
const CLOSED = ['rejected', 'withdrawn'];
const BEFORE_RELEASE = ['pending_approval', 'returned', 'for_finance'];
const COUNTED = "deleted_at IS NULL AND lower(coalesce(status, '')) NOT IN ('draft', 'void')";

const manilaDate = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(d);
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const json = (v, d) => { if (!v) return d; try { return JSON.parse(v); } catch { return d; } };
const mktgNo = (n) => `MKTG-${String(n).padStart(4, '0')}`;

/** "1,234.5" / 1234.5 → 123450 (centavos), or null. */
function toCents(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  let c = Number(w) * 100 + Number((f + '00').slice(0, 2));
  if (Number(f[2] || 0) >= 5) c += 1;
  return Number.isSafeInteger(c) ? c : null;
}
const fromCents = (c) => (c === null || c === undefined ? null : (c / 100).toFixed(2));
const peso = (c) => `₱${(Number(c || 0) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The expected return in centavos: fund × ROI_TARGET_MULTIPLIER. */
const expectedCents = (fund) => {
  const f = toCents(fund);
  return f === null ? null : f * C.ROI_TARGET_MULTIPLIER;
};

// ─── Commitment period (Dec 7, 2026) ────────────────────────────────────────
// The MedRep no longer types a commitment date: it is the activity's end date + N months, N set by
// Admin per Department ('*' for every other Department), 3 when nothing is set.

const ANY_DEPARTMENT = '*';

/** "2026-11-30" + 3 months → "2027-02-28" (the last day of a shorter month). */
function addMonths(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

async function settingsRows() {
  try {
    return await db.prepare('SELECT department, commitment_months, grace_days FROM ma_department_settings ORDER BY department').all();
  } catch (err) {
    if (/ma_department_settings/.test(err.message)) return []; // table not made yet (first boot)
    throw err;
  }
}

/**
 * { default_months, departments: { [department]: months },
 *   default_grace_days, grace_departments: { [department]: days } }
 * Dec 11, 2026: the grace period: days after the commitment date during which the MKTG still has
 * first claim on the client's invoices (it was released before any later MKTG); then it is final.
 */
const DEFAULT_GRACE_DAYS = 30;
async function commitmentSettings() {
  const rows = await settingsRows();
  const any = rows.find((r) => r.department === ANY_DEPARTMENT);
  const departments = {};
  const grace = {};
  for (const r of rows) {
    if (r.department === ANY_DEPARTMENT) continue;
    departments[r.department] = Number(r.commitment_months);
    if (r.grace_days !== null && r.grace_days !== undefined) grace[r.department] = Number(r.grace_days);
  }
  return {
    default_months: any ? Number(any.commitment_months) : C.DEFAULT_COMMITMENT_MONTHS, departments,
    default_grace_days: any && any.grace_days !== null && any.grace_days !== undefined ? Number(any.grace_days) : DEFAULT_GRACE_DAYS,
    grace_departments: grace
  };
}
const graceFor = (s, department) => s.grace_departments[department] ?? s.default_grace_days;

async function commitmentMonths(department) {
  const s = await commitmentSettings();
  return s.departments[department] ?? s.default_months;
}

/**
 * Admin: the commitment months and grace days for a Department ('*' = the default). Send either or
 * both; `months: null` (with no grace_days) removes a Department's own numbers, `grace_days: null`
 * makes a Department use the default grace.
 */
async function setCommitmentMonths(user, { department, months, grace_days: graceDays } = {}) {
  const dept = String(department || '').trim().slice(0, 100);
  if (!dept) fail(400, 'VALIDATION_ERROR', 'Choose a Department.');
  const blank = (v) => v === null || v === '';
  if (blank(months) && graceDays === undefined) {
    if (dept === ANY_DEPARTMENT) fail(400, 'VALIDATION_ERROR', 'The default needs a number of months.');
    await db.prepare('DELETE FROM ma_department_settings WHERE department = ?').run(dept);
    return commitmentSettings();
  }
  const s = await commitmentSettings();
  const existing = (await settingsRows()).find((r) => r.department === dept);
  let m = existing ? Number(existing.commitment_months) : (s.departments[dept] ?? s.default_months);
  if (months !== undefined && !blank(months)) {
    m = Number(months);
    if (!Number.isInteger(m) || m < 1 || m > 24) fail(400, 'VALIDATION_ERROR', 'Enter 1 to 24 months.');
  }
  let g = existing && existing.grace_days !== null && existing.grace_days !== undefined ? Number(existing.grace_days) : null;
  if (graceDays !== undefined) {
    if (blank(graceDays)) {
      if (dept === ANY_DEPARTMENT) fail(400, 'VALIDATION_ERROR', 'The default needs a number of grace days (0 for none).');
      g = null;
    } else {
      g = Number(graceDays);
      if (!Number.isInteger(g) || g < 0 || g > 365) fail(400, 'VALIDATION_ERROR', 'Enter 0 to 365 grace days.');
    }
  }
  await db.prepare(
    `INSERT INTO ma_department_settings (department, commitment_months, grace_days, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (department) DO UPDATE SET commitment_months = EXCLUDED.commitment_months, grace_days = EXCLUDED.grace_days,
       updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`
  ).run(dept, m, g, user.id, new Date().toISOString());
  return commitmentSettings();
}

/** "2026-03-03" + 30 days → "2026-04-02". */
function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Dec 11, 2026: the invoice dates a client's cycle counts.
 *   from   the fund's release, or the date set by the Head / assistant / Management / Admin
 *   end    the commitment date + the Department's grace days, or the date they set
 *   to     `end`, or today if that is earlier
 * Returns null while the fund is not released.
 */
function windowOf(ma, t, settings, today) {
  const released = releaseDate(ma);
  if (!released || !t.commitment_date) return null;
  const grace = graceFor(settings, ma.department);
  const from = t.count_from || released;
  const end = t.count_until || addDays(t.commitment_date, grace);
  return { from, end, to: end < today ? end : today, grace, custom: Boolean(t.count_from || t.count_until) };
}

/**
 * The tagged clients as filed: [{ customer_id, target_amount }] (a plain id is read as a client with
 * no amount yet, which fails). Each must be in Customers; the amounts must add up to the expected
 * return. Dec 7, 2026: the commitment date is set here, not typed: end date + the Department's months.
 * Returns [{ customer_id, name, category, target_amount: "0.00", commitment_date }].
 */
async function parse(v, { fund, end_date: end, department = null }) {
  if (v === undefined || v === null || v === '') return [];
  if (!Array.isArray(v)) fail(400, 'VALIDATION_ERROR', 'Target clients must be a list.');
  if (v.length > MAX_TARGETS) fail(400, 'VALIDATION_ERROR', `Tag up to ${MAX_TARGETS} target clients.`);
  const seen = new Set();
  const rows = [];
  for (const x of v) {
    const o = x && typeof x === 'object' ? x : { customer_id: x };
    const id = Number(o.customer_id ?? o.id);
    if (!Number.isInteger(id) || id <= 0) fail(400, 'VALIDATION_ERROR', 'Choose target clients from Customers.');
    if (seen.has(id)) fail(400, 'VALIDATION_ERROR', 'A client is tagged twice. Tag each client once.');
    seen.add(id);
    rows.push({ id, amount: o.target_amount });
  }
  if (!rows.length) return [];
  const found = await db.prepare('SELECT id, name, category FROM customers WHERE id = ANY(?)').all([rows.map((r) => r.id)]);
  const byId = new Map(found.map((r) => [r.id, r]));
  if (rows.some((r) => !byId.has(r.id))) fail(400, 'VALIDATION_ERROR', 'A tagged client is not in Customers any more. Remove it and tag again.');
  if (!isYmd(end)) fail(400, 'VALIDATION_ERROR', "Enter the activity's end date first.");
  const commitment = addMonths(end, await commitmentMonths(department));
  // Dec 7, 2026: no amounts sent at all → the expected return is split evenly (one client takes it all).
  const expectedAll = expectedCents(fund);
  if (expectedAll !== null && rows.every((r) => toCents(r.amount) === null)) {
    evenSplit(expectedAll, rows.length).forEach((c, i) => { rows[i].amount = fromCents(c); });
  }
  const out = [];
  let sum = 0;
  for (const r of rows) {
    const c = byId.get(r.id);
    const cents = toCents(r.amount);
    if (!(cents > 0)) fail(400, 'VALIDATION_ERROR', `${c.name}: enter the amount you commit this client to (more than ₱0).`);
    sum += cents;
    out.push({ customer_id: c.id, name: c.name, category: c.category || null, target_amount: fromCents(cents), commitment_date: commitment });
  }
  const expected = expectedCents(fund);
  // Within a few centavos: a fund set from the clients' total (÷ 10, rounded up) can't always hit it exactly.
  if (expected !== null && Math.abs(sum - expected) >= C.ROI_TARGET_MULTIPLIER) {
    fail(400, 'VALIDATION_ERROR',
      `The clients' targets add up to ${peso(sum)}; the expected return is ${peso(expected)} (fund × ${C.ROI_TARGET_MULTIPLIER}). Make them add up to it.`);
  }
  return out;
}

/** `total` centavos split evenly over `n`, to the centavo; the last one takes what is left. */
function evenSplit(total, n) {
  if (!n) return [];
  const each = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? total - each * (n - 1) : each));
}

/** The day the fund was released (Manila), or null. */
const releaseDate = (ma) => (ma.advance_posted_at && !BEFORE_RELEASE.includes(ma.status) ? manilaDate(new Date(ma.advance_posted_at)) : null);

// ─── Counting a client's sales for its MKTGs: fill the first, carry the balance (Dec 11, 2026) ─
//
// A client can be on several MKTGs at once (overlapping windows). Its Zoho invoices are counted in
// date order, and each invoice fills the MKTGs in the order their funds were released:
//   - the first MKTG takes what it still needs to reach its target;
//   - the balance of that invoice goes on to the next MKTG whose window the invoice falls in, and so
//     on, so overlapping MKTGs reach their goals together instead of one invoice being wasted on one;
//   - what is left once every open MKTG is full is shown as "beyond target" on the last one;
//   - only invoices inside an MKTG's own window (its release → its commitment date) count for it.
// Credit notes take back from the MKTGs that counted the invoice they refer to (the latest first),
// or, with no invoice to refer to, from the MKTGs open on that date; the room they free is filled by
// later invoices. Every invoice of the client counts, whoever the salesperson.
//
// Worked out again in full each time (at most once a minute), from the invoices as Zoho has them
// now: a voided invoice simply drops out. Earlier MKTGs fill first, so a newer MKTG never takes
// anything away from an older one. Stored in ma_target_allocations (one row per document and MKTG,
// with the part counted there, its Reference# and the GM order behind it) and ma_target_cycles.
// Zoho is not touched: Reference# stays the GM / SO number the ordering needs.

const LIVE = (a) => `${a}.deleted_at IS NULL AND lower(coalesce(${a}.status, '')) NOT IN ('draft', 'void')`;
const cents = (n) => Math.round(Number(n || 0) * 100);

/** The open cycles (MKTG × client) to fill, grouped by the client's Zoho id, oldest release first. */
async function openCyclesByClient(today) {
  const mas = await db.prepare(
    `SELECT * FROM ma_requests WHERE target_customers IS NOT NULL AND advance_posted_at IS NOT NULL
        AND status NOT IN ('rejected', 'withdrawn', 'pending_approval', 'returned', 'for_finance')
      ORDER BY advance_posted_at, id`
  ).all();
  const byZid = new Map();
  const settings = await commitmentSettings();
  for (const ma of mas) {
    const tags = json(ma.target_customers, []).filter((x) => toCents(x.target_amount) && x.commitment_date);
    if (!releaseDate(ma) || !tags.length) continue;
    const zids = await db.prepare('SELECT id, zoho_contact_id FROM customers WHERE id = ANY(?)').all([tags.map((x) => x.customer_id)]);
    const zidOf = new Map(zids.map((r) => [r.id, r.zoho_contact_id || null]));
    for (const x of tags) {
      const zid = zidOf.get(x.customer_id);
      const w = windowOf(ma, x, settings, today);
      if (!zid || !w || w.to < w.from) continue;
      const list = byZid.get(zid) || [];
      list.push({ maId: ma.id, customerId: x.customer_id, from: w.from, to: w.to, target: toCents(x.target_amount), alloc: 0, carriedIn: 0, beyond: 0 });
      byZid.set(zid, list);
    }
  }
  return byZid;
}

/** Fill one client's cycles from its invoices and credit notes; returns the allocation rows. */
async function fillClient(zid, cycles) {
  const from = cycles.reduce((m, c) => (c.from < m ? c.from : m), cycles[0].from);
  const to = cycles.reduce((m, c) => (c.to > m ? c.to : m), cycles[0].to);
  const invoices = await db.prepare(
    `SELECT 'invoice' AS kind, invoice_id AS id, invoice_number AS number, reference_number AS reference, date, total, salesperson_name AS sp
       FROM zoho_invoices i WHERE customer_id = ? AND date >= ? AND date <= ? AND ${LIVE('i')}`
  ).all(zid, from, to);
  const credits = await db.prepare(
    `SELECT 'credit_note' AS kind, creditnote_id AS id, creditnote_number AS number, reference_number AS reference, date, total, salesperson_name AS sp
       FROM zoho_credit_notes c WHERE customer_id = ? AND date >= ? AND ${LIVE('c')}`
  ).all(zid, from);
  // By date; on the same day invoices first, then by number, so the order never changes between runs.
  const events = [...invoices, ...credits].sort((a, b) => String(a.date).localeCompare(String(b.date))
    || (a.kind === b.kind ? 0 : a.kind === 'invoice' ? -1 : 1) || String(a.number || '').localeCompare(String(b.number || '')) || String(a.id).localeCompare(String(b.id)));
  const rows = [];
  const held = new Map(); // invoice number → [{ cycle, amount }] in the order they were filled
  const add = (ev, c, amount, carried) => rows.push({
    doc_type: ev.kind, doc_id: ev.id, ma_id: c.maId, customer_id: c.customerId, amount,
    doc_total: cents(ev.total), doc_number: ev.number || null, reference_number: ev.reference || null,
    doc_date: ev.date, salesperson: ev.sp || null, carried: carried ? 1 : 0
  });
  for (const ev of events) {
    const amount = cents(ev.total);
    if (amount <= 0) continue;
    const open = cycles.filter((c) => c.from <= ev.date && ev.date <= c.to);
    if (ev.kind === 'invoice') {
      if (!open.length) continue;
      let left = amount;
      let used = 0;
      for (const c of open) {
        const room = c.target - c.alloc;
        if (room <= 0 || left <= 0) continue;
        const take = Math.min(left, room);
        c.alloc += take;
        left -= take;
        if (used > 0) c.carriedIn += take; // the balance of an invoice an earlier MKTG also counted
        add(ev, c, take, used > 0);
        const list = held.get(ev.number) || [];
        list.push({ c, amount: take });
        held.set(ev.number, list);
        used += 1;
      }
      if (left > 0) open[open.length - 1].beyond += left;
    } else {
      // Take back from the invoice it refers to (latest MKTG first), else from what is open that day.
      const from_ = held.get(ev.reference) ? [...held.get(ev.reference)].reverse() : open.filter((c) => c.alloc > 0).reverse().map((c) => ({ c, amount: c.alloc }));
      let left = amount;
      for (const h of from_) {
        if (left <= 0) break;
        const give = Math.min(left, h.amount, h.c.alloc);
        if (give <= 0) continue;
        h.c.alloc -= give;
        h.amount -= give;
        left -= give;
        add(ev, h.c, -give, false);
      }
    }
  }
  return rows;
}

/** Work out every released cycle again and store it. */
async function tieAll({ today = manilaDate(), now = new Date().toISOString() } = {}) {
  const byZid = await openCyclesByClient(today);
  const rows = [];
  const cycles = [];
  for (const [zid, list] of byZid) {
    rows.push(...await fillClient(zid, list));
    cycles.push(...list);
  }
  await db.transaction(async () => {
    await db.prepare('DELETE FROM ma_target_allocations').run();
    await db.prepare('DELETE FROM ma_target_cycles').run();
    const ins = db.prepare(
      `INSERT INTO ma_target_allocations (doc_type, doc_id, ma_id, customer_id, amount, doc_total, doc_number, reference_number, doc_date, salesperson, carried, computed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (doc_type, doc_id, ma_id, customer_id) DO UPDATE SET amount = ma_target_allocations.amount + EXCLUDED.amount`
    );
    for (const r of rows) {
      await ins.run(r.doc_type, r.doc_id, r.ma_id, r.customer_id, fromCents(r.amount), fromCents(r.doc_total), r.doc_number, r.reference_number, r.doc_date, r.salesperson, r.carried, now);
    }
    const insC = db.prepare('INSERT INTO ma_target_cycles (ma_id, customer_id, counted, carried_in, beyond, computed_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const c of cycles) await insC.run(c.maId, c.customerId, fromCents(c.alloc), fromCents(c.carriedIn), fromCents(c.beyond), now);
  })();
  await linkOrders();
}

/** The GM order behind each counted invoice: by invoice number, SO number (split SOs too) or GM id. */
async function linkOrders() {
  await db.prepare(
    `UPDATE ma_target_allocations a SET order_id = o.id, getmeds_order_id = o.getmeds_order_id FROM orders o
      WHERE a.order_id IS NULL AND a.doc_type = 'invoice'
        AND (o.zoho_invoice_number = a.doc_number OR o.zoho_so_number = a.reference_number OR o.getmeds_order_id = a.reference_number)`
  ).run();
  await db.prepare(
    `UPDATE ma_target_allocations a SET order_id = o.id, getmeds_order_id = o.getmeds_order_id
       FROM order_split_sales_orders s JOIN orders o ON o.id = s.order_id
      WHERE a.order_id IS NULL AND a.doc_type = 'invoice' AND s.zoho_so_number = a.reference_number`
  ).run();
}

// At most once a minute, one at a time (the pages and the daily alerts all call this first).
let tieRun = null;
let tiedAt = 0;
/** Count again on the next look (after counting dates change). */
const invalidate = () => { tiedAt = 0; };

/** Re-tagged clients keep counting dates already set by hand for them. */
const RANGE_KEYS = ['count_from', 'count_until', 'range_note', 'range_by', 'range_at'];
function keepRanges(next, before) {
  const old = new Map((before || []).map((x) => [x.customer_id, x]));
  return (next || []).map((x) => {
    const o = old.get(x.customer_id);
    if (!o) return x;
    const kept = {};
    for (const k of RANGE_KEYS) if (o[k] !== undefined && o[k] !== null) kept[k] = o[k];
    return { ...x, ...kept };
  });
}
async function ensureTied() {
  if (tieRun) return tieRun;
  if (Date.now() - tiedAt < 60 * 1000) return undefined;
  tieRun = tieAll().catch((err) => console.error(`[MA] Counting client sales for MKTGs failed: ${err.message}`))
    .finally(() => { tiedAt = Date.now(); tieRun = null; });
  return tieRun;
}

/** The parts of documents counted for this cycle (a carried part is the balance of an invoice an earlier MKTG also counted). */
async function docsOf(maId, customerId) {
  const rows = await db.prepare(
    `SELECT doc_type, doc_number, reference_number, getmeds_order_id, order_id, doc_date, amount, doc_total, salesperson AS sp, carried
       FROM ma_target_allocations WHERE ma_id = ? AND customer_id = ? ORDER BY doc_date, doc_number`
  ).all(maId, customerId);
  return rows.map((r) => ({ ...r, cents: cents(r.amount), totalCents: cents(r.doc_total), carried: r.carried === true || r.carried === 1 }));
}

async function cycleOf(maId, customerId) {
  return db.prepare('SELECT carried_in, beyond FROM ma_target_cycles WHERE ma_id = ? AND customer_id = ?').get(maId, customerId);
}

/** The requester's own Zoho salesperson names (lower case), to tell their sales from others'. */
async function namesOf(userId) {
  const rows = await db.prepare('SELECT salesperson FROM user_salespersons WHERE user_id = ?').all(userId);
  return new Set(rows.map((r) => String(r.salesperson || '').toLowerCase()));
}

/**
 * Where each tagged client of `ma` stands today (see the statuses above).
 * Returns { rows, summary } with money as "0.00" strings.
 */
async function progress(ma, { today = manilaDate(), only = null } = {}) {
  const tags = json(ma.target_customers, []).filter((t) => !only || only.includes(t.customer_id));
  if (!tags.length) return { rows: [], summary: summarize([], ma) };
  await ensureTied();
  const zids = await db.prepare('SELECT id, zoho_contact_id FROM customers WHERE id = ANY(?)').all([tags.map((t) => t.customer_id)]);
  const zidOf = new Map(zids.map((r) => [r.id, r.zoho_contact_id || null]));
  const released = releaseDate(ma);
  const own = await namesOf(ma.requester_id);
  const settings = await commitmentSettings();
  const rows = [];
  for (const t of tags) {
    const target = toCents(t.target_amount);
    const zid = zidOf.get(t.customer_id) || null;
    const row = {
      customer_id: t.customer_id, name: t.name, category: t.category || null,
      target_amount: fromCents(target), commitment_date: t.commitment_date || null,
      window_from: t.count_from || released, window_to: null, window_end: null, grace_days: graceFor(settings, ma.department),
      // Dec 11, 2026: counting dates set by hand (Head, assistant, Management, Admin), and why.
      custom_range: t.count_from || t.count_until ? { from: t.count_from || null, until: t.count_until || null, note: t.range_note || null, by: t.range_by || null, at: t.range_at || null } : null,
      zoho_linked: Boolean(zid),
      invoiced: null, credited: null, invoices: 0, achieved: null, counted: null, pct: null, remaining: null, status: null
    };
    if (!target || !t.commitment_date) row.status = 'no_commitment';
    else if (CLOSED.includes(ma.status)) row.status = 'cancelled';
    else if (!released) row.status = 'not_released';
    else if (!zid) row.status = 'not_linked';
    else {
      const w = windowOf(ma, t, settings, today);
      Object.assign(row, { window_from: w.from, window_to: w.to, window_end: w.end });
      const docs = await docsOf(ma.id, t.customer_id);
      const cyc = await cycleOf(ma.id, t.customer_id);
      let invoiced = 0; let credited = 0; let invoices = 0;
      const bySp = new Map();
      for (const d of docs) {
        if (d.doc_type === 'invoice') { invoiced += d.cents; invoices += 1; } else credited += -d.cents;
        bySp.set(d.sp || '', (bySp.get(d.sp || '') || 0) + d.cents);
      }
      const net = Math.max(0, invoiced - credited);
      const counted = Math.min(net, target);
      const by = [...bySp.entries()].filter(([, c]) => c !== 0)
        .map(([name, c]) => ({ salesperson: name || null, amount: fromCents(c), requester: own.has(String(name).toLowerCase()) }))
        .sort((a, b) => Number(b.amount) - Number(a.amount));
      const mine = by.filter((x) => x.requester).reduce((a, x) => a + (toCents(x.amount) || 0), 0);
      Object.assign(row, {
        invoiced: fromCents(invoiced), credited: fromCents(credited), invoices,
        by_salesperson: by, by_requester: fromCents(Math.max(0, mine)), by_others: fromCents(Math.max(0, net - Math.max(0, mine))),
        achieved: fromCents(net), counted: fromCents(counted), remaining: fromCents(target - counted),
        pct: Math.round((net / target) * 1000) / 10,
        // Dec 11, 2026: the part of it that is the balance of invoices an earlier MKTG also counted,
        // and the client's sales in this window beyond every open target.
        carried_in: cyc ? fromCents(cents(cyc.carried_in)) : '0.00',
        beyond_target: cyc ? fromCents(cents(cyc.beyond)) : '0.00',
        // Each counted document: the invoice (or credit note), the part counted here, its Reference# and the GM order.
        docs: docs.map((d) => ({
          type: d.doc_type, number: d.doc_number, reference: d.reference_number, getmeds_order_id: d.getmeds_order_id,
          order_id: d.order_id, date: d.doc_date, salesperson: d.sp || null,
          amount: fromCents(Math.abs(d.cents)), document_total: fromCents(d.totalCents), carried: d.carried, counted: true
        }))
      });
      // Dec 11, 2026: past the commitment date but inside the grace period (or a later end set by
      // hand) it is still counting, with first claim on the client's invoices: 'grace'.
      if (net >= target) row.status = 'reached';
      else if (w.end < today) row.status = 'missed';
      else if (t.commitment_date < today) row.status = 'grace';
      else row.status = 'in_progress';
      row.days_left = ['in_progress', 'grace'].includes(row.status) ? daysBetween(today, row.status === 'grace' ? w.end : t.commitment_date) : null;
    }
    rows.push(row);
  }
  return { rows, summary: summarize(rows, ma) };
}

function summarize(rows, ma) {
  const c = (s) => rows.filter((r) => r.status === s).length;
  const target = rows.reduce((t, r) => t + (toCents(r.target_amount) || 0), 0);
  const counted = rows.reduce((t, r) => t + (toCents(r.counted) || 0), 0);
  return {
    clients: rows.length,
    reached: c('reached'), in_progress: c('in_progress'), grace: c('grace'), missed: c('missed'), not_released: c('not_released'),
    not_linked: c('not_linked'), no_commitment: c('no_commitment'),
    target_total: fromCents(target), counted_total: fromCents(counted),
    expected_return: fromCents(expectedCents(ma.total_requested)),
    released_on: releaseDate(ma)
  };
}

/**
 * The earlier cycles of these clients that are not reached, per client: a warning for whoever files
 * or approves a new MKTG for them. A cycle stops counting once a LATER cycle of the same client is
 * reached. `excludeMaId`: the MKTG being looked at (its own cycle is not a warning); `beforeMaId`:
 * only MKTGs filed before it.
 * Returns { [customer_id]: [{ ma_id, number, title, requester, status, target_amount, achieved, commitment_date, ma_status }] }.
 */
async function openCycles(customerIds, { excludeMaId = null, beforeMaId = null, today = manilaDate() } = {}) {
  const ids = [...new Set((customerIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return {};
  const mas = await db.prepare(
    `SELECT m.*, u.name AS requester_name FROM ma_requests m JOIN users u ON u.id = m.requester_id
      WHERE m.target_customers IS NOT NULL AND m.status NOT IN ('rejected', 'withdrawn')
        AND (?::int IS NULL OR m.id <> ?::int) AND (?::int IS NULL OR m.id < ?::int)
      ORDER BY m.id`
  ).all(excludeMaId, excludeMaId, beforeMaId, beforeMaId);
  const out = {};
  for (const ma of mas) {
    const mine = json(ma.target_customers, []).map((t) => t.customer_id).filter((id) => ids.includes(id));
    if (!mine.length) continue;
    const { rows } = await progress(ma, { today, only: mine });
    for (const r of rows) {
      const list = out[r.customer_id] || (out[r.customer_id] = []);
      if (r.status === 'reached') { list.length = 0; continue; } // a later reached cycle clears the earlier ones
      if (r.status === 'no_commitment' || r.status === 'cancelled') continue; // nothing was committed
      list.push({
        ma_id: ma.id, number: mktgNo(ma.ma_number), title: ma.title, requester: ma.requester_name, ma_status: ma.status,
        status: r.status, target_amount: r.target_amount, achieved: r.achieved, commitment_date: r.commitment_date
      });
    }
  }
  for (const k of Object.keys(out)) if (!out[k].length) delete out[k];
  return out;
}

/**
 * Every cycle of the MKTGs in `mas` (the tracker list), newest MKTG first, with the requester's
 * division and team as placed in the sales structure today (Dec 7, 2026: to compare teams).
 */
async function tracker(mas, { today = manilaDate() } = {}) {
  const chain = require('./maApprovalChain');
  const chans = await chain.channels();
  const placed = new Map();
  const teamOf = async (userId) => {
    if (!placed.has(userId)) {
      const p = await chain.placement(userId, chans);
      placed.set(userId, p ? { division: p.channel.division, team: p.channel.label } : { division: null, team: null });
    }
    return placed.get(userId);
  };
  const out = [];
  for (const ma of mas) {
    if (!ma.target_customers || CLOSED.includes(ma.status)) continue;
    const { rows } = await progress(ma, { today });
    const where = await teamOf(ma.requester_id);
    for (const r of rows) {
      out.push({ ...r, ma_id: ma.id, number: mktgNo(ma.ma_number), title: ma.title, requester: ma.requester_name || null, ma_status: ma.status, department: ma.department, ...where });
    }
  }
  return out;
}

/**
 * Daily (with the liquidation reminders): a client whose commitment date passed unreached → the
 * requester and the approvers are told once; a client that reached its target → the requester once.
 * `tell(ma, userIds, subject, text)` sends them.
 */
async function runAlerts(tell, now = new Date()) {
  const today = manilaDate(now);
  await tieAll({ today, now: now.toISOString() });
  const mas = await db.prepare(
    `SELECT * FROM ma_requests WHERE target_customers IS NOT NULL AND advance_posted_at IS NOT NULL
        AND status NOT IN ('rejected', 'withdrawn', 'pending_approval', 'returned', 'for_finance')`
  ).all();
  let sent = 0;
  for (const ma of mas) {
    const sentRows = await db.prepare('SELECT customer_id, kind FROM ma_target_alerts WHERE ma_id = ?').all(ma.id);
    const done = new Set(sentRows.map((r) => `${r.customer_id}:${r.kind}`));
    const pending = json(ma.target_customers, []).filter((t) => !done.has(`${t.customer_id}:reached`) && !done.has(`${t.customer_id}:missed`));
    if (!pending.length) continue;
    const { rows } = await progress(ma, { today, only: pending.map((t) => t.customer_id) });
    for (const r of rows) {
      if (r.status !== 'reached' && r.status !== 'missed') continue;
      const claimed = await db.prepare(
        'INSERT INTO ma_target_alerts (ma_id, customer_id, kind, sent_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'
      ).run(ma.id, r.customer_id, r.status, now.toISOString());
      if (!claimed.changes) continue;
      const no = mktgNo(ma.ma_number);
      if (r.status === 'reached') {
        await tell(ma, [ma.requester_id], `${no}: ${r.name} reached its target`,
          `${r.name} reached its ${no} target: ₱${Number(r.achieved).toLocaleString('en-PH', { minimumFractionDigits: 2 })} of ₱${Number(r.target_amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}. This client can be funded again.`);
      } else {
        const approvers = await db.prepare(
          "SELECT DISTINCT approver_user_id AS id FROM ma_approval_steps WHERE ma_id = ? AND round = ? AND status = 'approved' AND approver_user_id IS NOT NULL"
        ).all(ma.id, ma.round);
        await tell(ma, [ma.requester_id, ...approvers.map((a) => a.id)], `${no}: ${r.name} missed its commitment date`,
          `${r.name} did not reach its ${no} target by the end of its counting period (${r.window_end}; commitment date ${r.commitment_date}): ₱${Number(r.achieved).toLocaleString('en-PH', { minimumFractionDigits: 2 })} of ₱${Number(r.target_amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}.`);
      }
      sent += 1;
    }
  }
  return { sent };
}

/**
 * Dec 7, 2026: the fund changed by the Head on approval → each client's amount scaled to the new
 * expected return (same shares; the last client takes the centavos left over). Dates unchanged.
 */
function rescale(tags, fund) {
  const expected = expectedCents(fund);
  const list = (tags || []).filter((t) => toCents(t.target_amount));
  const sum = list.reduce((a, t) => a + toCents(t.target_amount), 0);
  if (!expected || !sum) return tags;
  let given = 0;
  return tags.map((t) => {
    const c = toCents(t.target_amount);
    if (!c) return t;
    const isLast = t === list[list.length - 1];
    const share = isLast ? expected - given : Math.floor((c * expected) / sum);
    given += share;
    return { ...t, target_amount: fromCents(share) };
  });
}

module.exports = {
  parse, progress, openCycles, tracker, runAlerts, tieAll, rescale, evenSplit, keepRanges, invalidate, addDays, DEFAULT_GRACE_DAYS, commitmentSettings, commitmentMonths, setCommitmentMonths, addMonths,
  TargetError, _toCents: toCents, expectedCents
};
