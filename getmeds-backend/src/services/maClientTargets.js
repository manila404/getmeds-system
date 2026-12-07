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
 *   sales     the client's Zoho invoices in the window, less its credit notes (as invoiced, VAT
 *             included; drafts and voids not counted). The client is found through its Zoho
 *             customer id (customers.zoho_contact_id);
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
const MAX_DAYS_AFTER_END = 731; // a commitment up to two years after the activity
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

/**
 * The tagged clients as filed: [{ customer_id, target_amount, commitment_date }] (a plain id is read
 * as a client with no amount or date yet, which fails). Each must be in Customers; the amounts must
 * add up to the expected return; each commitment date is on or after the start date.
 * Returns [{ customer_id, name, category, target_amount: "0.00", commitment_date }].
 */
async function parse(v, { fund, start_date: start, end_date: end }) {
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
    rows.push({ id, amount: o.target_amount, date: o.commitment_date });
  }
  if (!rows.length) return [];
  const found = await db.prepare('SELECT id, name, category FROM customers WHERE id = ANY(?)').all([rows.map((r) => r.id)]);
  const byId = new Map(found.map((r) => [r.id, r]));
  if (rows.some((r) => !byId.has(r.id))) fail(400, 'VALIDATION_ERROR', 'A tagged client is not in Customers any more. Remove it and tag again.');
  const out = [];
  let sum = 0;
  for (const r of rows) {
    const c = byId.get(r.id);
    const cents = toCents(r.amount);
    if (!(cents > 0)) fail(400, 'VALIDATION_ERROR', `${c.name}: enter the amount you commit this client to (more than ₱0).`);
    if (!isYmd(r.date)) fail(400, 'VALIDATION_ERROR', `${c.name}: enter the commitment date.`);
    if (start && r.date < start) fail(400, 'VALIDATION_ERROR', `${c.name}: the commitment date is before the activity starts.`);
    if (end && daysBetween(end, r.date) > MAX_DAYS_AFTER_END) fail(400, 'VALIDATION_ERROR', `${c.name}: the commitment date is more than two years after the activity.`);
    sum += cents;
    out.push({ customer_id: c.id, name: c.name, category: c.category || null, target_amount: fromCents(cents), commitment_date: r.date });
  }
  const expected = expectedCents(fund);
  if (expected !== null && sum !== expected) {
    fail(400, 'VALIDATION_ERROR',
      `The clients' targets add up to ${peso(sum)}; the expected return is ${peso(expected)} (fund × ${C.ROI_TARGET_MULTIPLIER}). Make them add up to it.`);
  }
  return out;
}

/** The day the fund was released (Manila), or null. */
const releaseDate = (ma) => (ma.advance_posted_at && !BEFORE_RELEASE.includes(ma.status) ? manilaDate(new Date(ma.advance_posted_at)) : null);

/**
 * Sales (centavos) for Zoho customer `zid` from `from` to `to`, both inclusive. Every salesperson's
 * sales count (Dec 7, 2026: a client ordering through another MedRep in the window is still a return
 * on the activity); `by` says whose Zoho name they came in under.
 */
async function salesOf(zid, from, to) {
  const inv = await db.prepare(
    `SELECT coalesce(salesperson_name, '') AS sp, COALESCE(SUM(total), 0) AS t, COUNT(*) AS n FROM zoho_invoices
      WHERE customer_id = ? AND date >= ? AND date <= ? AND ${COUNTED} GROUP BY 1`
  ).all(zid, from, to);
  const cn = await db.prepare(
    `SELECT coalesce(salesperson_name, '') AS sp, COALESCE(SUM(total), 0) AS t FROM zoho_credit_notes
      WHERE customer_id = ? AND date >= ? AND date <= ? AND ${COUNTED} GROUP BY 1`
  ).all(zid, from, to);
  const by = new Map();
  let invoiced = 0; let credited = 0; let invoices = 0;
  for (const r of inv) {
    const c = Math.round(Number(r.t) * 100);
    invoiced += c; invoices += Number(r.n);
    by.set(r.sp, (by.get(r.sp) || 0) + c);
  }
  for (const r of cn) {
    const c = Math.round(Number(r.t) * 100);
    credited += c;
    by.set(r.sp, (by.get(r.sp) || 0) - c);
  }
  return { invoiced, credited, invoices, net: invoiced - credited, by };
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
  const zids = await db.prepare('SELECT id, zoho_contact_id FROM customers WHERE id = ANY(?)').all([tags.map((t) => t.customer_id)]);
  const zidOf = new Map(zids.map((r) => [r.id, r.zoho_contact_id || null]));
  const released = releaseDate(ma);
  const own = await namesOf(ma.requester_id);
  const rows = [];
  for (const t of tags) {
    const target = toCents(t.target_amount);
    const zid = zidOf.get(t.customer_id) || null;
    const row = {
      customer_id: t.customer_id, name: t.name, category: t.category || null,
      target_amount: fromCents(target), commitment_date: t.commitment_date || null,
      window_from: released, window_to: null, zoho_linked: Boolean(zid),
      invoiced: null, credited: null, invoices: 0, achieved: null, counted: null, pct: null, remaining: null, status: null
    };
    if (!target || !t.commitment_date) row.status = 'no_commitment';
    else if (CLOSED.includes(ma.status)) row.status = 'cancelled';
    else if (!released) row.status = 'not_released';
    else if (!zid) row.status = 'not_linked';
    else {
      const to = t.commitment_date < today ? t.commitment_date : today;
      row.window_to = to;
      const s = to >= released ? await salesOf(zid, released, to) : { invoiced: 0, credited: 0, invoices: 0, net: 0, by: new Map() };
      const net = Math.max(0, s.net);
      const counted = Math.min(net, target);
      const by = [...s.by.entries()].filter(([, c]) => c !== 0)
        .map(([name, c]) => ({ salesperson: name || null, amount: fromCents(c), requester: own.has(String(name).toLowerCase()) }))
        .sort((a, b) => Number(b.amount) - Number(a.amount));
      const mine = by.filter((x) => x.requester).reduce((a, x) => a + (toCents(x.amount) || 0), 0);
      Object.assign(row, {
        invoiced: fromCents(s.invoiced), credited: fromCents(s.credited), invoices: s.invoices,
        by_salesperson: by, by_requester: fromCents(Math.max(0, mine)), by_others: fromCents(Math.max(0, s.net - Math.max(0, mine))),
        achieved: fromCents(net), counted: fromCents(counted), remaining: fromCents(target - counted),
        pct: Math.round((net / target) * 1000) / 10
      });
      if (net >= target) row.status = 'reached';
      else if (t.commitment_date < today) row.status = 'missed';
      else row.status = 'in_progress';
      row.days_left = row.status === 'in_progress' ? daysBetween(today, t.commitment_date) : null;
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
    reached: c('reached'), in_progress: c('in_progress'), missed: c('missed'), not_released: c('not_released'),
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
          `${r.name} did not reach its ${no} target by the commitment date ${r.commitment_date}: ₱${Number(r.achieved).toLocaleString('en-PH', { minimumFractionDigits: 2 })} of ₱${Number(r.target_amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}.`);
      }
      sent += 1;
    }
  }
  return { sent };
}

module.exports = { parse, progress, openCycles, tracker, runAlerts, TargetError, _toCents: toCents, expectedCents };
