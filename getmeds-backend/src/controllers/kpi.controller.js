'use strict';

/**
 * The KPI page (Aaron sheet 13.1.2). Oct 5, 2026.
 *
 * Phase 1 and 2, shipped together: the monthly KPIs for every person, team lead, head and
 * channel (read-only, the SAME calculation as scripts/kpi-export-month.js — see
 * services/kpiService.js), plus monthly targets per person with a change log.
 *
 * Load: the KPI read is a few queries (~57 ms measured on live data) and runs only when
 * someone opens the page — nothing scheduled, nothing precomputed. It runs in a READ ONLY
 * transaction with a 10-second limit, so it can never write and never hold a connection long.
 */

const db = require('../db/database');
const { buildExport, monthRange, currentMonth, prevMonth, allowedFor, restrictToChannels, invoicedOrders, territoryOwners, creditToTerritory } = require('../services/kpiService');
const { viewerChannels } = require('../services/splitPeopleService');
const { buildSalesPerformance } = require('../services/salesPerformanceService');
const { buildSalesPerformanceWorkbook } = require('../services/salesPerformanceXlsx');
const adminOverview = require('./adminOverview.controller');
const {
  canSetTarget, canSetAnyTarget, canViewAllKpis, canSeeOwnKpisNow, TARGET_ROLES,
  salesVisibility, setSalesVisibility, salesVisibilityChange, VISIBILITY
} = require('../services/kpiPermissions');
const { teamMedrepIds, teamGroups } = require('../services/teamScopeService');

const MAX_TARGET = 1e11; // ₱100 billion — anything larger is a typo
const bad = (res, message) => res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message } });
const q = (sql, params) => db._rawQuery(sql, params);

function parseMonth(value) {
  try { monthRange(String(value || '')); return String(value); } catch { return null; }
}

/** A target from the form: '' or null clears it; otherwise a peso amount (commas and ₱ allowed). */
function parseTarget(value) {
  if (value === null || value === undefined || String(value).trim() === '') return { clear: true };
  const n = Number(String(value).replace(/[₱,\s]/g, ''));
  if (!Number.isFinite(n) || n < 0 || n > MAX_TARGET) return { error: true };
  return { value: Math.round(n * 100) / 100 };
}

/**
 * The month's KPIs for everyone, read once and kept briefly. Oct 6, 2026: since every
 * salesperson now sees their own KPIs (My Own / My Team KPI), many people open them; without
 * this each page open would recalculate the whole company. Kept 60 seconds for the running
 * month and 10 minutes for a closed one, per server instance, and dropped whenever a target
 * changes. The read itself stays READ ONLY with a 10-second limit.
 */
const cache = new Map(); // `${basis}|${month}` -> { at, ttl, result }
// Nov 9, 2026 (Aaron): basis 'invoiced' (My KPI, My Team KPI, Team performance: an order counts on its first
// Zoho invoice date) or 'booked' (the Admin Sales KPIs page: when Finance verified it). Cached separately.
async function monthKpis(month, basis = 'booked') {
  const key = `${basis}|${month}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.result;
  const result = await db.transaction(async () => {
    await q('SET TRANSACTION READ ONLY');
    await q('SET LOCAL statement_timeout = 10000');
    const out = await buildExport({ query: async (sql, params) => ({ rows: await q(sql, params) }) }, month, undefined, { basis });
    return { ...out, vacant: await vacantTargets(month) };
  })();
  cache.set(key, { at: Date.now(), ttl: result.partial ? 60_000 : 600_000, result });
  return result;
}

/**
 * Nov 9, 2026 (Aaron): one day's invoiced orders (the day filter on My KPI and Team performance), by
 * invoice date, without VAT. Kept 60 seconds (the invoice copy refreshes every 15 minutes).
 */
const dayCache = new Map();
async function dayInvoiced(day) {
  const hit = dayCache.get(day);
  if (hit && Date.now() - hit.at < 60_000) return hit.rows;
  const rows = await db.transaction(async () => {
    await q('SET TRANSACTION READ ONLY');
    await q('SET LOCAL statement_timeout = 10000');
    const client = { query: async (sql, params) => ({ rows: await q(sql, params) }) };
    // Nov 19, 2026: credited to the territory's MedRep, the same as the month figures
    return creditToTerritory(await invoicedOrders(client, day, day), await territoryOwners(client));
  })();
  dayCache.set(day, { at: Date.now(), rows });
  return rows;
}
const parseDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? String(v) : null);
/** { date, net_php, orders: [...] } for one person (or several) on one day. */
function daySummary(rows, ids, day) {
  const set = new Set(ids);
  const mine = rows.filter((o) => set.has(o.medrep_id));
  const net = (o) => (o.net_amount === null || o.net_amount === undefined ? Number(o.total_amount) || 0 : Number(o.net_amount) || 0);
  return {
    date: day,
    net_php: Math.round(mine.reduce((a, o) => a + net(o), 0) * 100) / 100,
    orders: mine.map((o) => ({ id: o.id, order_no: o.getmeds_order_id, invoice_numbers: o.invoice_numbers, customer: o.customer || '', invoice_date: o.invoice_date, net_php: Math.round(net(o) * 100) / 100, user_id: o.medrep_id }))
      .sort((a, b) => b.net_php - a.net_php)
  };
}
const clearKpiCache = () => cache.clear();

/**
 * Oct 29, 2026 (Aaron): the targets of vacant territories, for My Team KPI. Same rule as the Overview
 * (adminOverview.controller): a territory_targets row counts while its territory is flagged vacant or no
 * account holds it. Each is credited to the territory's manager, or to the channel head when the
 * manager has no account, so a Team Lead's team target includes the vacancies under them.
 * [] when the table is not there yet.
 */
async function vacantTargets(month) {
  const has = (await q("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'territory_targets'")).length > 0;
  if (!has) return [];
  return q(
    `SELECT COALESCE(m.user_id, c.head_user_id) AS user_id, tt.label, tt.target_php
       FROM territory_targets tt
       JOIN sales_territories t ON t.id = tt.territory_id
       LEFT JOIN sales_managers m ON m.id = t.manager_id
       LEFT JOIN sales_channels c ON c.id = m.channel_id
      WHERE tt.month = $1
        AND (t.is_vacant OR NOT EXISTS (
              SELECT 1 FROM user_salespersons us
               WHERE LOWER(TRIM(us.salesperson)) IN (LOWER(TRIM(t.zoho_salesperson)), LOWER(TRIM(COALESCE(t.zoho_alias, ''))))))`,
    [month]
  );
}

/**
 * Sums people rows (from buildExport) into one figure set, for My KPI. Oct 29, 2026 (Aaron):
 * booked_net_php is the same orders without VAT and % of target uses it (My KPI only; the Admin pages
 * keep their figures). `vacant` (team only) adds the targets of vacant territories credited to anyone
 * in `ids`.
 */
function summarize(rows, ids, vacant = []) {
  const set = new Set(ids);
  const mine = rows.filter((p) => set.has(p.user_id));
  const sum = (k) => Math.round(mine.reduce((a, p) => a + (Number(p[k]) || 0), 0) * 100) / 100;
  const withTarget = mine.filter((p) => p.target_php !== '');
  const vac = vacant.filter((v) => set.has(v.user_id));
  const vacantTarget = Math.round(vac.reduce((a, v) => a + (Number(v.target_php) || 0), 0) * 100) / 100;
  const target = Math.round((withTarget.reduce((a, p) => a + Number(p.target_php), 0) + vacantTarget) * 100) / 100;
  const booked = sum('booked_php');
  const bookedNet = sum('booked_net_php');
  return {
    people: set.size, people_with_target: withTarget.length, target_php: target, booked_php: booked,
    booked_net_php: bookedNet, vat_php: Math.round((booked - bookedNet) * 100) / 100,
    vacant_target_php: vacantTarget, vacant_territories: vac.map((v) => v.label),
    pct_of_target: target > 0 ? Math.round((bookedNet / target) * 1000) / 10 : null,
    booked_orders: sum('booked_orders'), delivered_php: sum('delivered_php'), orders: sum('orders'), orders_held: sum('orders_held'),
    new_customers: sum('new_customers'),
    waiting_invoice_orders: sum('waiting_invoice_orders'), waiting_invoice_php: sum('waiting_invoice_php')
  };
}

/**
 * GET /api/kpi/me?month=YYYY-MM&team_group=… — My Own KPI and, for anyone with people under
 * them, My Team KPI (Aaron, Oct 6, 2026). Own = the orders the person owns, so an order Shiela
 * entered for Antonnete is on Antonnete's own KPI; Shiela's team KPI includes it, and her
 * 'entered for others' figure shows what she entered. Team = the person plus everyone below
 * them in the Team Lead chain, or one My Team tab when team_group is given. Nothing is counted
 * twice inside a total.
 */
async function getMyKpis(req, res, next) {
  try {
    const thisMonth = currentMonth();
    const month = req.query.month ? parseMonth(req.query.month) : thisMonth;
    if (!month) return bad(res, 'month must look like 2026-09');
    if (month > thisMonth) return bad(res, 'That month has not started yet');

    const result = await monthKpis(month, 'invoiced');
    const me = req.user.id;
    const row = result.people.find((p) => p.user_id === me);
    const own = {
      ...summarize(result.people, [me]),
      entered_for_others_php: row ? row.raised_for_others_info_php : 0,
      entered_for_me_by_others_php: row ? row.booked_raised_by_others_php : 0
    };

    // Oct 30, 2026: someone on the team who sells in two divisions (Nicka: CLIDP and MT) counts
    // only in the divisions this viewer covers (see services/splitPeopleService.js).
    if (row && row.by_channel) own.by_channel = row.by_channel;
    let team = null, group = null;
    const below = await teamMedrepIds(me);
    if (below.length) {
      const mine = await viewerChannels(me);
      const teamRows = result.people.map((p) => (p.by_channel && p.user_id !== me ? restrictToChannels(p, allowedFor(p, mine)) : p));
      const key = typeof req.query.team_group === 'string' ? req.query.team_group.trim() : '';
      if (key) {
        group = (await teamGroups(me)).find((g) => g.key === key) || null;
        team = { ...summarize(teamRows, group ? group.ids : [], result.vacant), label: group ? group.label : 'Unknown team' };
      } else {
        team = { ...summarize(teamRows, [me, ...below], result.vacant), label: 'My team' };
      }
    }
    // Nov 9, 2026: the day filter (?day=YYYY-MM-DD): that day's invoiced orders, own and team.
    let day = null;
    if (req.query.day) {
      const d = parseDay(req.query.day);
      if (!d) return bad(res, 'day must look like 2026-11-09');
      const dayRows = await dayInvoiced(d);
      day = { own: daySummary(dayRows, [me], d), team: below.length ? daySummary(dayRows, group ? group.ids : [me, ...below], d) : null };
    }
    res.json({ success: true, data: { month, partial: result.partial, currentMonth: thisMonth, generatedAt: new Date().toISOString(), basis: 'invoiced', own, team, day } });
  } catch (err) { next(err); }
}

/**
 * TEAM PERFORMANCE (Nov 9, 2026, Aaron): the Team Lead's own page, from the approved mock
 * (getmeds-documents/getmeds-system-mock/team-lead-member-performance-mock.html). Each member's
 * KPI exactly as the member sees it on My KPI (same summarize, same numbers), the team's KPI per
 * My Team tab, and one member's dashboard. View only; only people under the viewer (teamMedrepIds),
 * the same reach as My Team. Read-only: the KPI read is the cached My KPI read; the order counts
 * are two small READ ONLY queries.
 */
const PIPELINE = {
  draft: ['draft'],
  pending: ['submitted', 'validating', 'pending_management_approval', 'so_pending', 'ready_for_finance_verified'],
  fulfil: ['so_created', 'ready_for_draft_invoice', 'ready_for_invoice_sent', 'ready_for_dispatch', 'picking_packing', 'dispatched', 'tracking_shared'],
  done: ['completed'],
  flagged: ['on_hold', 'exception']
};

/**
 * "Daniel Andrew Cruz" -> "Daniel", unless the account has a short name set (users.short_name, for
 * two-word first names: "Jim Lord"). Optional column: checked directly (no warning in the logs) and
 * the first word is used until it exists.
 */
async function shortNames(ids) {
  const col = (await q("SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'short_name'")).length > 0;
  const rows = ids.length ? await q(`SELECT id, name${col ? ', short_name' : ''} FROM users WHERE id = ANY($1)`, [ids]) : [];
  return new Map(rows.map((u) => [u.id, (col && u.short_name && String(u.short_name).trim()) || String(u.name || '').trim().split(/\s+/)[0]]));
}

async function teamScope(me) {
  const below = await teamMedrepIds(me);
  return below.length ? [me, ...below] : [];
}

/** GET /api/kpi/team-performance?month=YYYY-MM — every member's KPI card and each team's KPI. */
async function getTeamPerformance(req, res, next) {
  try {
    const thisMonth = currentMonth();
    const month = req.query.month ? parseMonth(req.query.month) : thisMonth;
    if (!month) return bad(res, 'month must look like 2026-09');
    if (month > thisMonth) return bad(res, 'That month has not started yet');
    const me = req.user.id;
    const ids = await teamScope(me);
    if (!ids.length) return res.json({ success: true, data: { month, currentMonth: thisMonth, partial: false, members: [], groups: [], team: null } });

    const result = await monthKpis(month, 'invoiced');
    const mine = await viewerChannels(me);
    const rows = result.people.map((p) => (p.by_channel && p.user_id !== me ? restrictToChannels(p, allowedFor(p, mine)) : p));
    const byId = new Map(rows.map((p) => [p.user_id, p]));
    const flagged = await db.transaction(async () => {
      await q('SET TRANSACTION READ ONLY');
      return q('SELECT medrep_id AS id, COUNT(*)::int AS n FROM orders WHERE medrep_id = ANY($1) AND status = ANY($2) GROUP BY medrep_id', [ids, PIPELINE.flagged]);
    })();
    const flaggedOf = new Map(flagged.map((r) => [r.id, r.n]));
    const users = await q('SELECT id, name, role FROM users WHERE id = ANY($1)', [ids]);
    const members = users.map((u) => {
      const p = byId.get(u.id);
      return {
        user_id: u.id, name: u.name, role: u.role, channel: p ? p.channel : '',
        kpi: summarize(rows, [u.id]), flagged: flaggedOf.get(u.id) || 0
      };
    }).sort((a, b) => (b.kpi.pct_of_target ?? -1) - (a.kpi.pct_of_target ?? -1) || b.kpi.booked_net_php - a.kpi.booked_net_php);

    const leaderIds = [];
    const groups = (await teamGroups(me)).map((g) => {
      const lead = /^lead:(\d+)$/.exec(g.key);
      if (lead) leaderIds.push(Number(lead[1]));
      return { key: g.key, label: g.label, lead_id: lead ? Number(lead[1]) : null, ids: g.ids };
    });
    const short = await shortNames(leaderIds);
    for (const g of groups) {
      if (g.lead_id && short.has(g.lead_id)) g.label = `${short.get(g.lead_id)}'s team`;
      g.kpi = summarize(rows, g.ids, result.vacant);
      g.flagged = g.ids.reduce((a, id) => a + (flaggedOf.get(id) || 0), 0);
    }
    const team = { ...summarize(rows, ids, result.vacant), flagged: ids.reduce((a, id) => a + (flaggedOf.get(id) || 0), 0) };
    // Nov 9, 2026: the day filter: each member's invoiced sales that day, with the orders behind it.
    let day = null;
    if (req.query.day) {
      const d = parseDay(req.query.day);
      if (!d) return bad(res, 'day must look like 2026-11-09');
      const dayRows = await dayInvoiced(d);
      day = { date: d, members: ids.map((id) => ({ user_id: id, ...daySummary(dayRows, [id], d) })), total: daySummary(dayRows, ids, d) };
    }
    res.json({ success: true, data: { month, currentMonth: thisMonth, partial: result.partial, generatedAt: new Date().toISOString(), basis: 'invoiced', team, groups, members, day } });
  } catch (err) { next(err); }
}

/** GET /api/kpi/team-performance/:userId?month=YYYY-MM — one member's dashboard, as they see it. */
async function getTeamMember(req, res, next) {
  try {
    const thisMonth = currentMonth();
    const month = req.query.month ? parseMonth(req.query.month) : thisMonth;
    if (!month) return bad(res, 'month must look like 2026-09');
    if (month > thisMonth) return bad(res, 'That month has not started yet');
    const me = req.user.id;
    const id = Number(req.params.userId);
    const ids = await teamScope(me);
    if (!Number.isInteger(id) || !ids.includes(id)) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'That person is not on your team' } });
    }
    const result = await monthKpis(month, 'invoiced');
    const mine = await viewerChannels(me);
    const rows = result.people.map((p) => (p.by_channel && p.user_id !== me ? restrictToChannels(p, allowedFor(p, mine)) : p));
    const [fromUtc, toUtc] = monthRange(month);
    const { user, counts, recent, flagged, flaggedOrders, flaggedNotes } = await db.transaction(async () => {
      await q('SET TRANSACTION READ ONLY');
      await q('SET LOCAL statement_timeout = 10000');
      const [u] = await q('SELECT id, name, role FROM users WHERE id = $1', [id]);
      const c = await q('SELECT status, COUNT(*)::int AS n, SUM(total_amount) AS amount FROM orders WHERE medrep_id = $1 AND created_at >= $2 AND created_at < $3 GROUP BY status', [id, fromUtc, toUtc]);
      const r = await q(
        `SELECT o.id, o.getmeds_order_id, o.status, o.total_amount, o.created_at, c.name AS customer
           FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
          WHERE o.medrep_id = $1 ORDER BY o.created_at DESC LIMIT 5`, [id]);
      const [f] = await q('SELECT COUNT(*)::int AS n FROM orders WHERE medrep_id = $1 AND status = ANY($2)', [id, PIPELINE.flagged]);
      // Nov 9, 2026 (Aaron): the flagged orders themselves, so the Team Lead can see WHY (the reason) and what
      // the MedRep, Finance, Management and Pharmacy wrote on them, and step in. Up to 10 orders; for each,
      // the people's notes from the order history (not Zoho's or the system's own entries), newest first.
      const fo = await q(
        `SELECT o.id, o.getmeds_order_id, o.status, o.total_amount, o.created_at, o.exception_reason, o.stock_hold_reason, c.name AS customer
           FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
          WHERE o.medrep_id = $1 AND o.status = ANY($2) ORDER BY o.created_at DESC LIMIT 10`, [id, PIPELINE.flagged]);
      const notes = fo.length ? await q(
        `SELECT order_id, event_type, new_status, actor_name, actor_role, notes, created_at FROM (
           SELECT e.*, ROW_NUMBER() OVER (PARTITION BY e.order_id ORDER BY e.created_at DESC) AS rn
             FROM order_events e
            WHERE e.order_id = ANY($1) AND e.notes IS NOT NULL AND TRIM(e.notes) <> ''
              AND e.actor_role IS NOT NULL AND e.event_type NOT LIKE 'ZOHO\\_%') x
          WHERE rn <= 8 ORDER BY created_at DESC`, [fo.map((o) => o.id)]) : [];
      return { user: u, counts: c, recent: r, flagged: f ? f.n : 0, flaggedOrders: fo, flaggedNotes: notes };
    })();
    const notesOf = new Map();
    for (const e of flaggedNotes) {
      if (!notesOf.has(e.order_id)) notesOf.set(e.order_id, []);
      notesOf.get(e.order_id).push({ type: e.event_type, by: e.actor_name || '', role: e.actor_role || '', note: e.notes, at: e.created_at });
    }
    const flagged_orders = flaggedOrders.map((o) => {
      const trail = notesOf.get(o.id) || [];
      // the reason: what was set on the order, else the note on the step that flagged it
      const flaggedBy = trail.find((t) => t.type === 'EXCEPTION_SET' || /HOLD|REJECTED|SENT_BACK/.test(t.type));
      return {
        id: o.id, order_no: o.getmeds_order_id, status: o.status, customer: o.customer || '', total_php: Number(o.total_amount) || 0, created_at: o.created_at,
        reason: o.exception_reason || o.stock_hold_reason || (flaggedBy ? flaggedBy.note : '') || '',
        notes: trail
      };
    });
    const n = (keys) => counts.filter((r) => keys.includes(r.status)).reduce((a, r) => a + r.n, 0);
    const pipeline = {
      submissions: counts.reduce((a, r) => a + r.n, 0),
      volume_php: Math.round(counts.filter((r) => r.status !== 'cancelled').reduce((a, r) => a + (Number(r.amount) || 0), 0) * 100) / 100,
      drafts: n(PIPELINE.draft), pending: n(PIPELINE.pending), fulfilment: n(PIPELINE.fulfil), completed: n(PIPELINE.done)
    };
    const p = rows.find((x) => x.user_id === id);
    res.json({
      success: true,
      data: {
        month, currentMonth: thisMonth, partial: result.partial,
        member: { user_id: id, name: user ? user.name : '', role: user ? user.role : '', channel: p ? p.channel : '' },
        kpi: summarize(rows, [id]), pipeline, flagged, flagged_orders,
        recent: recent.map((o) => ({ id: o.id, order_no: o.getmeds_order_id, status: o.status, total_php: Number(o.total_amount) || 0, created_at: o.created_at, customer: o.customer || '' }))
      }
    });
  } catch (err) { next(err); }
}

/** GET /api/kpi?month=YYYY-MM — the month's KPIs (default: this month, so far). */
async function getKpis(req, res, next) {
  try {
    const thisMonth = currentMonth();
    const month = req.query.month ? parseMonth(req.query.month) : thisMonth;
    if (!month) return bad(res, 'month must look like 2026-09');
    if (month > thisMonth) return bad(res, 'That month has not started yet');

    const result = await monthKpis(month);
    res.json({
      success: true,
      data: { ...result, currentMonth: thisMonth, generatedAt: new Date().toISOString(), canSetTargets: canSetAnyTarget(req.user) }
    });
  } catch (err) { next(err); }
}

/** GET /api/kpi/targets?month=YYYY-MM — every salesperson with their target for the month and last month's. */
async function getTargets(req, res, next) {
  try {
    const month = parseMonth(req.query.month || currentMonth());
    if (!month) return bad(res, 'month must look like 2026-09');
    const prev = prevMonth(month);
    const rows = await q(
      `SELECT u.id AS user_id, u.name, u.email, u.role, u.is_active,
              t.target_php, t.set_at, sb.name AS set_by_name, p.target_php AS prev_target_php
         FROM users u
         LEFT JOIN kpi_targets t ON t.user_id = u.id AND t.month = $1
         LEFT JOIN users sb ON sb.id = t.set_by
         LEFT JOIN kpi_targets p ON p.user_id = u.id AND p.month = $2
        WHERE u.role = ANY($3) AND (u.is_active = 1 OR t.id IS NOT NULL)
        ORDER BY u.name`,
      [month, prev, TARGET_ROLES]
    );
    res.json({
      success: true,
      data: {
        month, prevMonth: prev,
        people: rows.map((r) => ({
          ...r,
          active: Number(r.is_active) === 1,
          target_php: r.target_php === null ? null : Number(r.target_php),
          prev_target_php: r.prev_target_php === null ? null : Number(r.prev_target_php)
        }))
      }
    });
  } catch (err) { next(err); }
}

/**
 * PUT /api/kpi/targets/:month  { targets: [{ user_id, target_php }] }
 * Sets (or, with an empty value, clears) targets. Rows whose value did not change are
 * skipped, so saving the whole form only logs what really changed.
 */
async function putTargets(req, res, next) {
  try {
    const month = parseMonth(req.params.month);
    if (!month) return bad(res, 'month must look like 2026-09');
    const list = Array.isArray(req.body?.targets) ? req.body.targets : null;
    if (!list || !list.length) return bad(res, 'targets must be a non-empty list');
    if (list.length > 1000) return bad(res, 'Too many rows at once');

    const ids = [...new Set(list.map((t) => Number(t.user_id)))];
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) return bad(res, 'Every row needs a user_id');
    if (ids.length !== list.length) return bad(res, 'A person appears twice');
    const people = await q('SELECT id, name, role, team_lead_id FROM users WHERE id = ANY($1)', [ids]);
    const byId = new Map(people.map((p) => [p.id, p]));

    const wanted = [];
    for (const t of list) {
      const person = byId.get(Number(t.user_id));
      if (!person || !TARGET_ROLES.includes(person.role)) return bad(res, `User ${t.user_id} is not a salesperson`);
      if (!canSetTarget(req.user, person)) {
        return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: `You cannot set ${person.name}'s target` } });
      }
      const parsed = parseTarget(t.target_php);
      if (parsed.error) return bad(res, `${person.name}: the target must be a peso amount from 0 up to ₱100 billion`);
      wanted.push({ person, ...parsed });
    }

    const actorName = req.user.name || req.user.email || null;
    const changed = await db.transaction(async () => {
      const current = new Map((await q('SELECT user_id, target_php FROM kpi_targets WHERE month = $1 AND user_id = ANY($2) FOR UPDATE', [month, ids]))
        .map((r) => [r.user_id, Number(r.target_php)]));
      let n = 0;
      for (const w of wanted) {
        const old = current.has(w.person.id) ? current.get(w.person.id) : null;
        if (w.clear) {
          if (old === null) continue;
          await q('DELETE FROM kpi_targets WHERE user_id = $1 AND month = $2', [w.person.id, month]);
        } else {
          if (old === w.value) continue;
          await q(
            `INSERT INTO kpi_targets (user_id, month, target_php, set_by, set_at) VALUES ($1, $2, $3, $4, iso_now())
             ON CONFLICT (user_id, month) DO UPDATE SET target_php = EXCLUDED.target_php, set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at`,
            [w.person.id, month, w.value, req.user.id]
          );
        }
        await q(
          `INSERT INTO kpi_target_changes (user_id, month, old_target_php, new_target_php, source, changed_by, changed_by_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [w.person.id, month, old, w.clear ? null : w.value, w.clear ? 'clear' : 'set', req.user.id, actorName]
        );
        n += 1;
      }
      return n;
    })();
    if (changed) clearKpiCache();
    res.json({ success: true, data: { month, changed } });
  } catch (err) { next(err); }
}

/**
 * POST /api/kpi/targets/:month/copy  { from: 'YYYY-MM' }
 * Copies another month's targets to people who have none yet this month. Never overwrites.
 */
async function copyTargets(req, res, next) {
  try {
    const month = parseMonth(req.params.month);
    const from = parseMonth(req.body?.from);
    if (!month || !from) return bad(res, 'month and from must look like 2026-09');
    if (month === from) return bad(res, 'Pick a different month to copy from');

    const actorName = req.user.name || req.user.email || null;
    const result = await db.transaction(async () => {
      const source = await q(
        `SELECT s.user_id, s.target_php, u.role, u.team_lead_id, u.name FROM kpi_targets s JOIN users u ON u.id = s.user_id
          WHERE s.month = $1 AND u.is_active = 1 AND u.role = ANY($2)
            AND NOT EXISTS (SELECT 1 FROM kpi_targets t WHERE t.user_id = s.user_id AND t.month = $3)`,
        [from, TARGET_ROLES, month]
      );
      const allowed = source.filter((s) => canSetTarget(req.user, { id: s.user_id, role: s.role, team_lead_id: s.team_lead_id }));
      let added = 0;
      for (const s of allowed) {
        const ins = await q(
          `INSERT INTO kpi_targets (user_id, month, target_php, set_by, set_at) VALUES ($1, $2, $3, $4, iso_now())
           ON CONFLICT (user_id, month) DO NOTHING RETURNING id`,
          [s.user_id, month, Number(s.target_php), req.user.id]
        );
        if (!ins.length) continue;
        await q(
          `INSERT INTO kpi_target_changes (user_id, month, old_target_php, new_target_php, source, changed_by, changed_by_name)
           VALUES ($1, $2, NULL, $3, 'copy', $4, $5)`,
          [s.user_id, month, Number(s.target_php), req.user.id, actorName]
        );
        added += 1;
      }
      const kept = Number((await q('SELECT COUNT(*)::int AS n FROM kpi_targets WHERE month = $1', [month]))[0].n) - added;
      return { added, kept };
    })();
    if (result.added) clearKpiCache();
    res.json({ success: true, data: { month, from, ...result } });
  } catch (err) { next(err); }
}

/**
 * POST /api/kpi/targets/:month/from-structure  { apply: false | true }
 *
 * Oct 8, 2026 (Aaron): the per-person monthly targets are the official ones. The sales sheet's
 * per-territory targets (sales_territories.target_amount) are used ONCE as a starting point:
 * each territory's target goes to the person who holds its Zoho name, and a person holding
 * several territories gets the sum. apply=false only previews; apply=true fills people who have
 * no target for the month yet (never overwrites) and logs each one as 'structure'.
 * Vacant territories, and territories no account holds, are listed and left unassigned.
 */
async function targetsFromStructure(req, res, next) {
  try {
    const month = parseMonth(req.params.month);
    if (!month) return bad(res, 'month must look like 2026-09');
    const apply = req.body?.apply === true;
    const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const words = (s) => String(s || '').split('|').pop().toUpperCase().split(/\s+/).filter((w) => w.length >= 3);

    const terrs = await q(
      `SELECT t.zoho_salesperson, t.zoho_alias, t.person_label, t.is_vacant, t.target_amount
         FROM sales_territories t WHERE COALESCE(t.target_amount, 0) > 0 ORDER BY t.zoho_salesperson`
    );
    const links = await q(
      `SELECT us.user_id, us.salesperson, us.is_primary, u.name, u.role
         FROM user_salespersons us JOIN users u ON u.id = us.user_id
        WHERE u.is_active = 1 AND u.role = ANY($1)`, [TARGET_ROLES]
    );
    const byPerson = new Map();
    const skipped = [];
    let vacantCount = 0, vacantTotal = 0;
    for (const t of terrs) {
      const amount = Number(t.target_amount) || 0;
      if (t.is_vacant) { vacantCount += 1; vacantTotal += amount; continue; }
      const keys = new Set([norm(t.zoho_salesperson), norm(t.zoho_alias)].filter(Boolean));
      const label = words(t.person_label);
      const score = (h) => [h.role === 'medrep' ? 1 : 0, label.filter((w) => h.name.toUpperCase().includes(w)).length, Number(h.is_primary) === 1 ? 1 : 0];
      const holders = links.filter((l) => keys.has(norm(l.salesperson)))
        .map((h) => ({ ...h, s: score(h) }))
        .sort((a, b) => b.s[0] - a.s[0] || b.s[1] - a.s[1] || b.s[2] - a.s[2]);
      if (!holders.length) { skipped.push({ territory: t.zoho_salesperson, target_php: amount, reason: 'No account holds this Zoho name' }); continue; }
      const [best, second] = holders;
      if (second && second.user_id !== best.user_id && String(second.s) === String(best.s)) {
        skipped.push({ territory: t.zoho_salesperson, target_php: amount, reason: `Held equally by ${best.name} and ${second.name}` });
        continue;
      }
      const p = byPerson.get(best.user_id) || { user_id: best.user_id, name: best.name, target_php: 0, territories: [] };
      p.target_php += amount;
      p.territories.push(t.zoho_salesperson);
      byPerson.set(best.user_id, p);
    }
    const current = new Map((await q('SELECT user_id, target_php FROM kpi_targets WHERE month = $1', [month])).map((r) => [r.user_id, Number(r.target_php)]));
    const proposals = [...byPerson.values()]
      .map((p) => ({ ...p, target_php: Math.round(p.target_php * 100) / 100, current_target_php: current.has(p.user_id) ? current.get(p.user_id) : null }))
      .map((p) => ({ ...p, action: p.current_target_php === null ? 'add' : 'keep' }))
      .sort((a, b) => a.name.localeCompare(b.name));

    let added = 0;
    if (apply) {
      const actorName = req.user.name || req.user.email || null;
      added = await db.transaction(async () => {
        let n = 0;
        for (const p of proposals.filter((x) => x.action === 'add')) {
          if (!canSetTarget(req.user, { id: p.user_id })) continue;
          const ins = await q(
            `INSERT INTO kpi_targets (user_id, month, target_php, set_by, set_at) VALUES ($1, $2, $3, $4, iso_now())
             ON CONFLICT (user_id, month) DO NOTHING RETURNING id`, [p.user_id, month, p.target_php, req.user.id]);
          if (!ins.length) continue;
          await q(
            `INSERT INTO kpi_target_changes (user_id, month, old_target_php, new_target_php, source, changed_by, changed_by_name)
             VALUES ($1, $2, NULL, $3, 'structure', $4, $5)`, [p.user_id, month, p.target_php, req.user.id, actorName]);
          n += 1;
        }
        return n;
      })();
      if (added) clearKpiCache();
    }
    res.json({
      success: true,
      data: {
        month, applied: apply, added, proposals, skipped,
        vacant: { territories: vacantCount, target_php: Math.round(vacantTotal * 100) / 100 },
        to_add: proposals.filter((p) => p.action === 'add').length
      }
    });
  } catch (err) { next(err); }
}

/** GET /api/kpi/target-changes?month=YYYY-MM — who changed which target, and when (newest first). */
async function getTargetChanges(req, res, next) {
  try {
    const month = parseMonth(req.query.month || currentMonth());
    if (!month) return bad(res, 'month must look like 2026-09');
    const rows = await q(
      `SELECT c.id, c.user_id, u.name AS person, c.month, c.old_target_php, c.new_target_php, c.source,
              c.changed_by_name, c.changed_at
         FROM kpi_target_changes c JOIN users u ON u.id = c.user_id
        WHERE c.month = $1 ORDER BY c.changed_at DESC, c.id DESC LIMIT 500`,
      [month]
    );
    res.json({ success: true, data: { month, changes: rows } });
  } catch (err) { next(err); }
}

/** GET /api/kpi/status — lets the menu know the page is on (404 from the router when it is off). */
async function getStatus(req, res, next) {
  try {
    res.json({
      success: true,
      data: {
        enabled: true, canViewAll: canViewAllKpis(req.user), canViewOwn: await canSeeOwnKpisNow(req.user),
        canSetTargets: canSetAnyTarget(req.user), currentMonth: currentMonth()
      }
    });
  } catch (err) { next(err); }
}

/**
 * GET /api/kpi/settings — Admin: is My KPIs shown to the sales teams yet?
 * PUT /api/kpi/settings { sales_visibility: 'admin_only' | 'everyone' } — Admin turns it on/off.
 * Oct 9, 2026 (Aaron): 'admin_only' ("In progress") while the company admins review.
 */
async function getSettings(req, res, next) {
  try {
    res.json({ success: true, data: { sales_visibility: await salesVisibility(), last_change: await salesVisibilityChange() } });
  } catch (err) { next(err); }
}
async function putSettings(req, res, next) {
  try {
    const v = req.body?.sales_visibility;
    if (!VISIBILITY.includes(v)) return bad(res, `sales_visibility must be one of: ${VISIBILITY.join(', ')}`);
    await setSalesVisibility(v, req.user);
    res.json({ success: true, data: { sales_visibility: v, last_change: await salesVisibilityChange() } });
  } catch (err) { next(err); }
}

/**
 * GET /api/kpi/sales-performance?month=YYYY-MM[&fresh=1]  (Aaron sheet 13.6.6, Oct 20, 2026)
 *
 * The sales team's own sheet as a page: one row per Zoho salesperson (territory), grouped
 * Head > channel > manager, with Target, Achieved (Zoho Total Sales with Tax), Balance to target,
 * Today's invoicing and %. See services/salesPerformanceService.js for every rule.
 *
 * Read-only: the structure comes from one READ ONLY transaction (3 small tables, 10-second limit)
 * and the money from Zoho GET requests the Admin Overview already makes (kept 5 minutes per
 * period, so opening the page repeatedly does not re-read Zoho; ?fresh=1 is the Refresh button).
 */
async function loadSalesPerformance(query) {
  const thisMonth = currentMonth();
  const today = adminOverview.manilaToday();
  // Oct 24, 2026 (Aaron): a date range like Zoho's report (?from=2026-10-24&to=2026-10-24), besides a month.
  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
  let range = null;
  if (query.from || query.to) {
    if (!isDay(query.from) || !isDay(query.to)) return { error: 'from and to must look like 2026-10-24' };
    if (query.from > query.to) return { error: 'from must be on or before to' };
    if (query.to > today) return { error: 'to cannot be after today' };
    range = { from: String(query.from), to: String(query.to) };
  }
  const month = range ? range.to.slice(0, 7) : (query.month ? parseMonth(query.month) : thisMonth);
  if (!month) return { error: 'month must look like 2026-09' };
  if (month > thisMonth) return { error: 'That month has not started yet' };
  const [y, m] = month.split('-').map(Number);
  const lastDay = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  const from = range ? range.from : `${month}-01`;
  const to = range ? range.to : (month === thisMonth ? today : lastDay);

  const structure = await db.transaction(async () => {
    await q('SET TRANSACTION READ ONLY');
    await q('SET LOCAL statement_timeout = 10000');
    return {
      channels: await q('SELECT id, name, head_name, sort_order FROM sales_channels'),
      managers: await q('SELECT id, channel_id, name, sort_order FROM sales_managers'),
      territories: await q(
        `SELECT id, manager_id, zoho_salesperson, zoho_alias, person_label, hq, is_vacant, target_month, target_amount, sort_order
           FROM sales_territories`
      ),
      // Oct 24, 2026: the same targets as the Overview (per person, plus vacant territories').
      targets: {
        people: await q('SELECT k.user_id, u.name, k.target_php FROM kpi_targets k LEFT JOIN users u ON u.id = k.user_id WHERE k.month = $1', [month]),
        accounts: await q('SELECT user_id, salesperson, is_primary FROM user_salespersons'),
        territory: (await q("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'territory_targets'")).length
          ? await q('SELECT territory_id, label, target_php FROM territory_targets WHERE month = $1', [month])
          : []
      }
    };
  })();
  // Localhost testing only: scripts/dev-sales-performance.js points this at a saved copy of Zoho's sales
  // (written by scripts/dev-sales-performance-snapshot.js), because the mock Zoho has no invoices.
  // Never honoured when NODE_ENV is "production", so it cannot do anything on the live server.
  const inDates = (r) => String(r.date || '').slice(0, 10) >= from && String(r.date || '').slice(0, 10) <= to;
  const snap = (z) => ({ ...z, invoices: (z.invoices || []).filter(inDates), credit_notes: (z.credit_notes || []).filter(inDates), total_sales_with_tax: undefined, invoice_count: undefined });
  const zoho = process.env.SALES_PERFORMANCE_ZOHO_FILE && process.env.NODE_ENV !== 'production'
    ? snap(JSON.parse(require('fs').readFileSync(process.env.SALES_PERFORMANCE_ZOHO_FILE, 'utf8')))
    : await adminOverview.readZohoSales(from, to, { fresh: query.fresh === '1' });
  const data = buildSalesPerformance({ month, today, zoho, range, ...structure });
  return { data: { ...data, currentMonth: thisMonth, generatedAt: new Date().toISOString() } };
}

async function getSalesPerformance(req, res, next) {
  try {
    const r = await loadSalesPerformance(req.query);
    if (r.error) return bad(res, r.error);
    res.json({ success: true, data: r.data });
  } catch (err) { next(err); }
}

/**
 * POST /api/kpi/sales-performance/sync-zoho-names — Dec 7, 2026. Reads Zoho's Salesperson list now and
 * gives every territory still under a name Zoho no longer uses its current one (the old one kept as
 * alias), by Zoho's id (services/zohoSalespersonSync.js syncTerritoryNames). Also runs on every
 * automatic Zoho sync; this is for "now".
 */
async function syncZohoNames(req, res, next) {
  try {
    const sync = require('../services/zohoSalespersonSync');
    let list = null;
    try { list = await sync.refresh(); } catch (err) { list = { error: err.message }; }
    const changes = await sync.syncTerritoryNames({ apply: true });
    console.log(`[SALES_PERFORMANCE] admin #${req.user.id} synced Zoho names: ${changes.filter((c) => c.status === 'renamed').length} renamed`);
    res.json({ success: true, data: { changes, zoho_list: list } });
  } catch (err) { next(err); }
}

/**
 * GET /api/kpi/sales-performance/export?month=YYYY-MM — the same numbers as the page, as a formatted
 * Excel file (a CSV cannot carry widths, number formats or colours). Oct 20, 2026.
 */
async function exportSalesPerformance(req, res, next) {
  try {
    const r = await loadSalesPerformance(req.query);
    if (r.error) return bad(res, r.error);
    const file = await buildSalesPerformanceWorkbook(r.data);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="sales-performance-${r.data.range ? `${r.data.range.from}_${r.data.range.to}` : r.data.month}.xlsx"`,
      'Cache-Control': 'no-store'
    });
    res.send(file);
  } catch (err) { next(err); }
}

module.exports = { getKpis, getMyKpis, getTeamPerformance, getTeamMember, getSalesPerformance, exportSalesPerformance, syncZohoNames, getTargets, putTargets, copyTargets, targetsFromStructure, getTargetChanges, getStatus, getSettings, putSettings, _test: { parseTarget, parseMonth, clearKpiCache, summarize } };
