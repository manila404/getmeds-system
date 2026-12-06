'use strict';

/**
 * Who approves a Marketing Activity, worked out from the team structure in User Management
 * (Dec 4, 2026). Used by services/marketingActivityService.js when a request is filed.
 *
 * The structure (sales_* tables, Admin > User Management) is Division > Sub-division (a "channel"),
 * each with a Head, Team Leads under the head, and salespeople holding territories. A requester is
 * placed in it by:
 *   1. a territory they hold (through their Zoho salesperson name), whose Team Lead is the manager
 *      of that territory;
 *   2. being a Team Lead (manager) of a sub-division;
 *   3. being the Head of a sub-division.
 *
 * Steps a route can use ("auto" steps are filled in per requester):
 *   team_lead   the requester's Team Lead: their account's Team Lead setting first (what orders use),
 *               else the Team Lead over the territory they hold
 *   head        the Head of the requester's sub-division; when the requester is not in the structure,
 *               the Head of the sub-division their DEPARTMENT maps to (below)
 *   division_approver  Dec 4, 2026: the requester's sub-division approver from User Management's
 *               "Management (Approval)" (who approves that sub-division's orders); first with an account
 *   fixed       a named person (name + email)
 * Each step can be limited to who files (LEVELS): a MedRep (salesperson), a Team Lead, a Head, or
 * anyone else; steps for other levels are left out of that request entirely.
 * A step that would be the requester themselves, or repeats an earlier approver, is skipped
 * (marketingActivityService.buildSteps), so a Team Lead filing skips the Team Lead step, and so on.
 *
 * Department → sub-division ("smart mapping"): Zoho's journal Departments are matched to sub-divisions
 * by name (STC → RX · STC, MODERN TRADE → MT, Bidding → BID …). Admin can change a match, or set
 * "none", on the Marketing approvers page (ma_department_channels).
 */

const db = require('../db/database');

const lower = (s) => String(s || '').trim().toLowerCase();
const norm = (s) => String(s || '').toUpperCase().replace(/^RX\s*·\s*/, '').replace(/[^A-Z0-9&]/g, '');
/**
 * Dec 6, 2026: the division a sub-division ("team") belongs to, as User Management groups them
 * (components/admin/AccountsByTeam.jsx divisionOf): HOSP / TELESALES -> HOS, "RX · STC" -> RX,
 * "B2B · CRR" -> B2B, the plain "B2B" channel -> B2B, anything else is its own division.
 */
function divisionOf(channelName) {
  const n = String(channelName || '').trim();
  if (/^hosp?$/i.test(n)) return { div: 'HOS', sub: 'Field Representatives' };
  if (/^telesales$/i.test(n)) return { div: 'HOS', sub: 'Telesales' };
  const m = n.match(/^(.+?)\s*·\s*(.+)$/);
  if (m) {
    const div = m[1].trim().toUpperCase() === 'HOSP' ? 'HOS' : m[1].trim().toUpperCase();
    const sub = m[2].trim();
    return { div, sub: sub === 'B&B' ? 'BNB' : sub };
  }
  if (/^b2b$/i.test(n)) return { div: 'B2B', sub: 'NBD' };
  return { div: n.toUpperCase(), sub: null };
}
const DIVISION_NAME = { HOS: 'Hospital', RX: 'RX Business', B2B: 'Business to Business', BID: 'Bidding', CLIDP: 'CLIDP', MT: 'Modern Trade' };

/** Department names that differ from the sub-division's own name. */
const ALIASES = {
  MODERNTRADE: 'MT', BIDDING: 'BID', CLIP: 'CLIDP', B2BCRR: 'B2B', B2BNBD: 'B2B', MDTELESALES: 'TELESALES',
  BNB: 'B&B', HOSPITAL: 'HOSP', HOS: 'HOSP'
};
/** How a sub-division is shown (same as the User Management page). */
const channelLabel = (n) => String(n || '').replace(/^RX · /, '').replace('HOSP', 'HOS').replace('TELESALES', 'Telesales');

const person = (u) => (u && u.email && (u.is_active === 1 || u.is_active === true || u.is_active === undefined)
  ? { user_id: u.id, name: u.name, email: lower(u.email) } : null);

/** Every sub-division with its Head (the head's account, else a manager marked as head). */
async function channels() {
  const rows = await db.prepare(
    `SELECT c.id, c.name, c.head_name, c.head_user_id, h.id AS hid, h.name AS hname, h.email AS hemail, h.is_active AS hactive
       FROM sales_channels c LEFT JOIN users h ON h.id = c.head_user_id ORDER BY c.sort_order, c.id`
  ).all();
  const actingHeads = await db.prepare(
    `SELECT m.channel_id, u.id, u.name, u.email, u.is_active FROM sales_managers m JOIN users u ON u.id = m.user_id
      WHERE m.acts_as_head = true ORDER BY m.sort_order, m.id`
  ).all();
  return rows.map((c) => {
    const head = person(c.hid ? { id: c.hid, name: c.hname, email: c.hemail, is_active: c.hactive } : null)
      || person(actingHeads.find((m) => m.channel_id === c.id));
    const d = divisionOf(c.name);
    return { id: c.id, name: c.name, label: channelLabel(c.name), head_name: c.head_name, head, division: d.div, team: d.sub || d.div };
  });
}

/** Where a person sits in the structure: their sub-division and the Team Lead over them, or null. */
async function placement(userId, chans) {
  const list = chans || await channels();
  const byId = new Map(list.map((c) => [c.id, c]));
  // 1. A territory they hold (their primary salesperson name first).
  const t = await db.prepare(
    `SELECT m.channel_id, m.acts_as_head, tl.id AS tlid, tl.name AS tlname, tl.email AS tlemail, tl.is_active AS tlactive
       FROM user_salespersons us
       JOIN sales_territories t ON lower(t.zoho_salesperson) = lower(us.salesperson) OR lower(t.zoho_alias) = lower(us.salesperson)
       JOIN sales_managers m ON m.id = t.manager_id
       LEFT JOIN users tl ON tl.id = m.user_id
      WHERE us.user_id = ? ORDER BY us.is_primary DESC, t.sort_order, t.id LIMIT 1`
  ).get(userId);
  if (t && byId.has(t.channel_id)) {
    const lead = t.acts_as_head ? null : person(t.tlid ? { id: t.tlid, name: t.tlname, email: t.tlemail, is_active: t.tlactive } : null);
    return { channel: byId.get(t.channel_id), team_lead: lead, as: 'salesperson' };
  }
  // 2. A Team Lead (manager) of a sub-division.
  const m = await db.prepare('SELECT channel_id FROM sales_managers WHERE user_id = ? ORDER BY acts_as_head, sort_order, id LIMIT 1').get(userId);
  if (m && byId.has(m.channel_id)) return { channel: byId.get(m.channel_id), team_lead: null, as: 'team_lead' };
  // 3. The Head of a sub-division.
  const h = list.find((c) => c.head && c.head.user_id === userId);
  if (h) return { channel: h, team_lead: null, as: 'head' };
  return null;
}

/** Who is filing, for steps limited to a level: salesperson / team_lead / head / other. */
const LEVELS = ['salesperson', 'team_lead', 'head', 'other'];
function levelOf(requester, place) {
  if (place) return place.as;
  if (lower(requester.role) === 'team_lead') return 'team_lead';
  if (lower(requester.role) === 'medrep') return 'salesperson';
  return 'other';
}

/** The sub-division's approver (Management (Approval) in User Management), first with an account. */
async function divisionApproverFor(requester, department, place, chans) {
  let channel = place ? place.channel : null;
  if (!channel) {
    const map = await departmentMap([department], chans);
    const m = map[department];
    channel = m && m.channel_id ? (chans || await channels()).find((x) => x.id === m.channel_id) : null;
  }
  if (!channel) return { missing: `The requester is not in the team structure and ${department} is not matched to a sub-division.` };
  const rows = await db.prepare(
    `SELECT a.name AS aname, u.id, u.name, u.email, u.is_active FROM sales_channel_approvers a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.channel_id = ? ORDER BY a.sort_order, a.id`
  ).all(channel.id);
  const found = rows.map((r) => person(r.id ? r : null)).find(Boolean);
  if (found) return { ...found, source: `Approver of ${channel.label} (Management)` };
  return { missing: rows.length ? `${channel.label}'s approver (${rows[0].aname}) has no Getmeds account.` : `${channel.label} has no approver set in User Management.` };
}

/** Department → sub-division: Admin's choice where set, else matched by name. */
async function departmentMap(departments, chans) {
  const list = chans || await channels();
  const byKey = new Map(list.map((c) => [norm(c.name), c]));
  const byId = new Map(list.map((c) => [c.id, c]));
  const overrides = new Map((await db.prepare('SELECT department, channel_id FROM ma_department_channels').all())
    .map((r) => [r.department, r.channel_id]));
  const out = {};
  for (const d of departments) {
    if (overrides.has(d)) {
      const c = overrides.get(d) == null ? null : byId.get(overrides.get(d)) || null;
      out[d] = { channel_id: c ? c.id : null, label: c ? c.label : null, head_name: c ? (c.head ? c.head.name : c.head_name) : null, auto: false };
      continue;
    }
    const key = ALIASES[norm(d)] || norm(d);
    const c = byKey.get(key) || null;
    out[d] = { channel_id: c ? c.id : null, label: c ? c.label : null, head_name: c ? (c.head ? c.head.name : c.head_name) : null, auto: true };
  }
  return out;
}

async function setDepartmentChannel(department, channelId, actorId) {
  if (channelId === 'auto') {
    await db.prepare('DELETE FROM ma_department_channels WHERE department = ?').run(department);
    return;
  }
  const id = channelId === null || channelId === '' || channelId === 'none' ? null : Number(channelId);
  if (id !== null) {
    const c = await db.prepare('SELECT id FROM sales_channels WHERE id = ?').get(id);
    if (!c) return { error: 'That sub-division is not in User Management.' };
  }
  await db.prepare(
    `INSERT INTO ma_department_channels (department, channel_id, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (department) DO UPDATE SET channel_id = EXCLUDED.channel_id, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`
  ).run(department, id, actorId || null, new Date().toISOString());
  return null;
}

/** The requester's Team Lead: the account's own setting first (as orders use), else the structure. */
async function teamLeadFor(requester, place) {
  const tl = await db.prepare(
    'SELECT tl.id, tl.name, tl.email, tl.is_active FROM users u JOIN users tl ON tl.id = u.team_lead_id WHERE u.id = ? AND tl.is_active = 1'
  ).get(requester.id);
  if (tl) return { ...person(tl), source: 'Team Lead set on the account' };
  if (place && place.team_lead) return { ...place.team_lead, source: `Team Lead in ${place.channel.label}` };
  return null;
}

/** The requester's Head: their own sub-division's, else the one their department maps to. */
async function headFor(requester, department, place, chans) {
  if (place) {
    if (place.channel.head) return { ...place.channel.head, source: `Head of ${place.channel.label}` };
    return { missing: `${place.channel.label}'s head${place.channel.head_name ? ` (${place.channel.head_name})` : ''} has no Getmeds account.` };
  }
  const map = await departmentMap([department], chans);
  const m = map[department];
  if (!m || !m.channel_id) return { missing: `The requester is not in the team structure and ${department} is not matched to a sub-division.` };
  const c = (chans || await channels()).find((x) => x.id === m.channel_id);
  if (c && c.head) return { ...c.head, source: `Head of ${c.label} (from the department)` };
  return { missing: `${m.label}'s head has no Getmeds account.` };
}

/** Dec 6, 2026: every team's locked Department (Admin's mapping settings), as Map(channel_id -> name). */
async function teamDepartments() {
  return new Map((await db.prepare('SELECT channel_id, department FROM ma_team_departments').all()).map((r) => [r.channel_id, r.department]));
}

/**
 * Dec 6, 2026: the Department a person's MKTGs are filed under, when their team has one set:
 * { department, team } or null. The form shows it locked; the server files under it.
 */
async function lockedDepartmentFor(userId, chans) {
  const list = chans || await channels();
  const place = await placement(userId, list);
  if (!place) return null;
  const dept = (await teamDepartments()).get(place.channel.id);
  return dept ? { department: dept, team: place.channel.label, channel_id: place.channel.id } : null;
}

/** The department a person most likely files under: their team's set one, else one matched to their sub-division. */
async function suggestedDepartment(userId, departments) {
  const chans = await channels();
  const place = await placement(userId, chans);
  if (!place) return null;
  const set = (await teamDepartments()).get(place.channel.id);
  if (set && departments.includes(set)) return set;
  const map = await departmentMap(departments, chans);
  return departments.find((d) => map[d].channel_id === place.channel.id) || null;
}

module.exports = {
  LEVELS, channels, placement, levelOf, departmentMap, setDepartmentChannel, teamLeadFor, headFor, divisionApproverFor,
  suggestedDepartment, channelLabel, divisionOf, DIVISION_NAME, teamDepartments, lockedDepartmentFor
};
