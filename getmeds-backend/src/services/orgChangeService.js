'use strict';

/**
 * Org change requests from Heads (Dec 6, 2026).
 *
 * A Head knows the moves in their own teams before anyone else, so they can propose them; Admin
 * reviews and approves, and only then does the org in User Management change.
 *
 * ── Whose org ───────────────────────────────────────────────────────────────
 * A Head's org is every team (sales channel) they are set as head of in User Management:
 * sales_channels.head_user_id, or a team-lead row marked "acts as head" linked to their account.
 * They see and can change only those teams; every change is checked against that again when Admin
 * approves (the org may have moved in between).
 *
 * ── What can be requested (operations) ──────────────────────────────────────
 *   move_person   { territory_id, to_manager_id }     a salesperson (their territory) to another team lead
 *   set_lead      { manager_id, user_id }             who leads a team (the team-lead row's account)
 *   add_lead      { channel_id, user_id }             a new team lead in a team
 *   remove_lead   { manager_id, move_to }             remove a team lead; their people move to move_to
 *   set_team_lead { user_id, team_lead_id }           a person's own Team Lead setting (what orders use)
 * After the moves, the Team Lead setting of every salesperson touched follows the team lead they now
 * sit under (salesStructureService.applyTeamLeads, the same rule as User Management's "TL differs").
 *
 * ── Life of a request ───────────────────────────────────────────────────────
 *   pending  → approved (applied in one transaction) | rejected (with a note) | cancelled (by the Head)
 * A request whose change no longer fits the org (someone already moved, an account went inactive)
 * cannot be approved; Admin is told which line and why, and can reject it.
 */

const db = require('../db/database');
const structure = require('./salesStructureService');

const lower = (s) => String(s || '').trim().toLowerCase();
const nowIso = () => new Date().toISOString();
const KINDS = ['move_person', 'set_lead', 'add_lead', 'remove_lead', 'set_team_lead'];
const MAX_OPS = 50;

class OrgChangeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new OrgChangeError(status, code, message); };

/** The team (channel) ids a user is head of. */
async function headScope(userId) {
  const rows = await db.prepare(
    `SELECT id FROM sales_channels WHERE head_user_id = ?
     UNION SELECT channel_id FROM sales_managers WHERE acts_as_head = true AND user_id = ?`
  ).all(userId, userId);
  return new Set(rows.map((r) => Number(r.id)));
}

async function notify(userIds, message, id) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  const payload = JSON.stringify({ link: id ? `/org-changes?id=${id}` : '/org-changes', event_type: 'ORG_CHANGE' });
  const ins = db.prepare("INSERT INTO notifications (order_id, recipient_id, channel, message, payload, sent_at) VALUES (NULL, ?, 'in_app', ?, ?, ?)");
  for (const uid of ids) await ins.run(uid, message, payload, nowIso());
}
const admins = async () => (await db.prepare("SELECT id FROM users WHERE role = 'admin' AND is_active = 1").all()).map((r) => r.id);

// ─── The Head's own org ─────────────────────────────────────────────────────

/** What a Head sees: only the teams they head, from the same structure User Management shows. */
async function myOrg(user) {
  const scope = await headScope(user.id);
  const all = await structure.getStructure();
  const teams = all.heads.flatMap((h) => h.channels).filter((c) => scope.has(Number(c.id)));
  // Accounts a Head can name as a team lead: active Team Lead accounts.
  const leads = await db.prepare(
    "SELECT id, name FROM users WHERE is_active = 1 AND role = 'team_lead' AND (approval_status IS NULL OR approval_status = 'approved') ORDER BY name"
  ).all();
  return { is_head: scope.size > 0, teams, lead_accounts: leads };
}

// ─── Checking one operation against the org as it is now ──────────────────

async function managerRow(id) {
  return db.prepare(
    `SELECT m.id, m.channel_id, m.name, m.user_id, m.acts_as_head, u.name AS user_name
       FROM sales_managers m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?`
  ).get(Number(id));
}
const leadName = (m) => (m ? (m.user_name || m.name) : '—');
async function activeLead(userId) {
  return db.prepare(
    "SELECT id, name FROM users WHERE id = ? AND is_active = 1 AND role = 'team_lead'"
  ).get(Number(userId));
}

/**
 * Checks `op` against the current org and `scope`, and returns it with what is needed to apply it and
 * a sentence for people. `expect` (stored on submit) catches a change made in between.
 */
async function check(op, scope) {
  const kind = op && op.kind;
  if (!KINDS.includes(kind)) fail(400, 'VALIDATION_ERROR', 'Unknown change.');
  const inScope = (channelId) => scope.has(Number(channelId));

  if (kind === 'move_person') {
    const t = await db.prepare('SELECT id, manager_id, zoho_salesperson, zoho_alias, person_label FROM sales_territories WHERE id = ?').get(Number(op.territory_id));
    if (!t) fail(400, 'STALE', 'That person\'s territory is no longer in the org.');
    const from = await managerRow(t.manager_id);
    const to = await managerRow(op.to_manager_id);
    if (!from || !inScope(from.channel_id)) fail(403, 'OUT_OF_SCOPE', `${t.zoho_salesperson} is not in your teams.`);
    if (!to || !inScope(to.channel_id)) fail(403, 'OUT_OF_SCOPE', 'Move people only to a team lead in your teams.');
    if (to.id === from.id) fail(400, 'VALIDATION_ERROR', `${t.zoho_salesperson} is already under ${leadName(to)}.`);
    if (op.expect_from != null && Number(op.expect_from) !== from.id) fail(409, 'STALE', `${t.zoho_salesperson} was moved since this was requested.`);
    const who = (await db.prepare(
      `SELECT string_agg(u.name, ', ') AS n FROM user_salespersons us JOIN users u ON u.id = us.user_id
        WHERE u.is_active = 1 AND (lower(us.salesperson) = lower(?) OR lower(us.salesperson) = lower(COALESCE(?, '')))`
    ).get(t.zoho_salesperson, t.zoho_alias)).n;
    return {
      op: { kind, territory_id: t.id, to_manager_id: to.id, expect_from: from.id },
      text: `Move ${who || t.person_label || t.zoho_salesperson} (${t.zoho_salesperson}) from ${leadName(from)} to ${leadName(to)}`,
      territories: [t.id]
    };
  }

  if (kind === 'set_lead') {
    const m = await managerRow(op.manager_id);
    if (!m || !inScope(m.channel_id)) fail(403, 'OUT_OF_SCOPE', 'That team lead is not in your teams.');
    if (m.acts_as_head) fail(400, 'VALIDATION_ERROR', 'The head row is set by Admin.');
    const u = op.user_id == null || op.user_id === '' ? null : await activeLead(op.user_id);
    if (op.user_id != null && op.user_id !== '' && !u) fail(400, 'VALIDATION_ERROR', 'Choose an active Team Lead account.');
    if (op.expect_user !== undefined && (op.expect_user ?? null) !== (m.user_id ?? null)) fail(409, 'STALE', `${m.name}'s team lead changed since this was requested.`);
    if ((u ? u.id : null) === (m.user_id ?? null)) fail(400, 'VALIDATION_ERROR', `${leadName(m)} already leads that team.`);
    const terrs = (await db.prepare('SELECT id FROM sales_territories WHERE manager_id = ?').all(m.id)).map((r) => r.id);
    return {
      op: { kind, manager_id: m.id, user_id: u ? u.id : null, expect_user: m.user_id ?? null },
      text: u ? `${u.name} leads ${m.name}'s team (was ${leadName(m)})` : `${m.name}'s team has no team lead account (was ${leadName(m)})`,
      territories: terrs
    };
  }

  if (kind === 'add_lead') {
    const c = await db.prepare('SELECT id, name FROM sales_channels WHERE id = ?').get(Number(op.channel_id));
    if (!c || !inScope(c.id)) fail(403, 'OUT_OF_SCOPE', 'Add team leads only in your teams.');
    const u = await activeLead(op.user_id);
    if (!u) fail(400, 'VALIDATION_ERROR', 'Choose an active Team Lead account.');
    const dup = await db.prepare('SELECT id FROM sales_managers WHERE channel_id = ? AND (user_id = ? OR lower(name) = ?)').get(c.id, u.id, lower(u.name));
    if (dup) fail(409, 'CONFLICT', `${u.name} is already a team lead there.`);
    return { op: { kind, channel_id: c.id, user_id: u.id }, text: `Add ${u.name} as a team lead in ${c.name}`, territories: [] };
  }

  if (kind === 'remove_lead') {
    const m = await managerRow(op.manager_id);
    if (!m || !inScope(m.channel_id)) fail(403, 'OUT_OF_SCOPE', 'That team lead is not in your teams.');
    if (m.acts_as_head) fail(400, 'VALIDATION_ERROR', 'The head row is set by Admin.');
    const terrs = (await db.prepare('SELECT id FROM sales_territories WHERE manager_id = ?').all(m.id)).map((r) => r.id);
    let to = null;
    if (terrs.length) {
      to = await managerRow(op.move_to);
      if (!to || !inScope(to.channel_id) || to.id === m.id) fail(400, 'VALIDATION_ERROR', `Choose who takes over ${leadName(m)}'s ${terrs.length} people.`);
    }
    return {
      op: { kind, manager_id: m.id, move_to: to ? to.id : null },
      text: `Remove team lead ${leadName(m)}${to ? `; their ${terrs.length} ${terrs.length === 1 ? 'person moves' : 'people move'} to ${leadName(to)}` : ''}`,
      territories: terrs
    };
  }

  // set_team_lead
  const person = await db.prepare('SELECT id, name, team_lead_id FROM users WHERE id = ? AND is_active = 1').get(Number(op.user_id));
  if (!person) fail(400, 'VALIDATION_ERROR', 'That person is not an active account.');
  const theirs = await db.prepare(
    `SELECT DISTINCT m.channel_id FROM user_salespersons us
       JOIN sales_territories t ON lower(t.zoho_salesperson) = lower(us.salesperson) OR lower(t.zoho_alias) = lower(us.salesperson)
       JOIN sales_managers m ON m.id = t.manager_id WHERE us.user_id = ?`
  ).all(person.id);
  if (!theirs.some((r) => inScope(r.channel_id))) fail(403, 'OUT_OF_SCOPE', `${person.name} is not in your teams.`);
  let lead = null;
  if (op.team_lead_id != null && op.team_lead_id !== '') {
    const m = await db.prepare('SELECT channel_id FROM sales_managers WHERE user_id = ?').all(Number(op.team_lead_id));
    lead = await activeLead(op.team_lead_id);
    if (!lead || !m.some((r) => inScope(r.channel_id))) fail(400, 'VALIDATION_ERROR', 'Choose a team lead from your teams.');
  }
  if ((lead ? lead.id : null) === (person.team_lead_id ?? null)) fail(400, 'VALIDATION_ERROR', `That is already ${person.name}'s Team Lead.`);
  const was = person.team_lead_id ? (await db.prepare('SELECT name FROM users WHERE id = ?').get(person.team_lead_id) || {}).name : null;
  return {
    op: { kind, user_id: person.id, team_lead_id: lead ? lead.id : null },
    text: `${person.name}'s Team Lead: ${lead ? lead.name : 'none'} (was ${was || 'none'})`,
    territories: []
  };
}

async function checkAll(ops, scope) {
  if (!Array.isArray(ops) || !ops.length) fail(400, 'VALIDATION_ERROR', 'Add at least one change.');
  if (ops.length > MAX_OPS) fail(400, 'VALIDATION_ERROR', `At most ${MAX_OPS} changes in one request.`);
  const out = [];
  for (const [i, op] of ops.entries()) {
    try { out.push(await check(op, scope)); } catch (err) {
      if (err instanceof OrgChangeError) { err.message = `Change ${i + 1}: ${err.message}`; }
      throw err;
    }
  }
  return out;
}

// ─── Requests ───────────────────────────────────────────────────────────────

const shape = (r) => ({
  id: r.id, status: r.status, note: r.note, decision_note: r.decision_note, created_at: r.created_at, decided_at: r.decided_at,
  requester: { id: r.requester_id, name: r.requester_name }, decided_by: r.decider_name || null,
  changes: JSON.parse(r.summary || '[]'), error: r.error || null
});
const SELECT = `SELECT r.*, u.name AS requester_name, d.name AS decider_name FROM org_change_requests r
  JOIN users u ON u.id = r.requester_id LEFT JOIN users d ON d.id = r.decided_by`;

async function submit(user, body) {
  const scope = await headScope(user.id);
  if (!scope.size) fail(403, 'NOT_A_HEAD', 'Only a Head can request org changes (set as head in User Management).');
  const checked = await checkAll((body || {}).changes, scope);
  const note = String((body || {}).note || '').trim().slice(0, 1000) || null;
  const r = await db.prepare(
    `INSERT INTO org_change_requests (requester_id, status, note, operations, summary, created_at)
     VALUES (?, 'pending', ?, ?, ?, ?)`
  ).run(user.id, note, JSON.stringify(checked.map((c) => c.op)), JSON.stringify(checked.map((c) => c.text)), nowIso());
  await notify(await admins(), `Org change request from ${user.name}: ${checked.length} change${checked.length === 1 ? '' : 's'} to review.`, r.lastInsertRowid);
  return get(user, r.lastInsertRowid);
}

async function get(user, id) {
  const r = await db.prepare(`${SELECT} WHERE r.id = ?`).get(Number(id));
  if (!r || (user.role !== 'admin' && r.requester_id !== user.id)) fail(404, 'NOT_FOUND', 'Request not found.');
  return shape(r);
}

async function list(user, { status } = {}) {
  const where = [];
  const params = [];
  if (user.role !== 'admin') { where.push('r.requester_id = ?'); params.push(user.id); }
  if (status) { where.push('r.status = ?'); params.push(String(status)); }
  const rows = await db.prepare(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.id DESC LIMIT 200`).all(...params);
  return rows.map(shape);
}

async function pendingCount() {
  return Number((await db.prepare("SELECT COUNT(*) AS n FROM org_change_requests WHERE status = 'pending'").get()).n);
}

async function cancel(user, id) {
  const r = await db.prepare('SELECT * FROM org_change_requests WHERE id = ?').get(Number(id));
  if (!r || r.requester_id !== user.id) fail(404, 'NOT_FOUND', 'Request not found.');
  if (r.status !== 'pending') fail(409, 'NOT_PENDING', 'Only a request still waiting can be cancelled.');
  await db.prepare("UPDATE org_change_requests SET status = 'cancelled', decided_at = ? WHERE id = ?").run(nowIso(), r.id);
  return get(user, r.id);
}

async function reject(admin, id, note) {
  const r = await db.prepare('SELECT * FROM org_change_requests WHERE id = ?').get(Number(id));
  if (!r) fail(404, 'NOT_FOUND', 'Request not found.');
  if (r.status !== 'pending') fail(409, 'NOT_PENDING', 'This request was already decided.');
  const why = String(note || '').trim().slice(0, 1000);
  if (!why) fail(400, 'VALIDATION_ERROR', 'Say why, so the Head knows what to change.');
  await db.prepare("UPDATE org_change_requests SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?")
    .run(admin.id, nowIso(), why, r.id);
  await notify([r.requester_id], `Your org change request was not approved: ${why}`, r.id);
  return get(admin, r.id);
}

/** Admin approves: re-checked against the org now, applied in one go, then Team Leads follow. */
async function approve(admin, id, note) {
  const r = await db.prepare('SELECT * FROM org_change_requests WHERE id = ?').get(Number(id));
  if (!r) fail(404, 'NOT_FOUND', 'Request not found.');
  if (r.status !== 'pending') fail(409, 'NOT_PENDING', 'This request was already decided.');
  const scope = await headScope(r.requester_id);
  const ops = JSON.parse(r.operations || '[]');
  const touched = new Set();

  await db.transaction(async () => {
    for (const [i, raw] of ops.entries()) {
      let c;
      try { c = await check(raw, scope); } catch (err) {
        if (err instanceof OrgChangeError) fail(err.status === 403 ? 409 : err.status, 'STALE', `Change ${i + 1} no longer fits the org: ${err.message} Reject it and ask for a new one.`);
        throw err;
      }
      c.territories.forEach((t) => touched.add(t));
      const op = c.op;
      let res = null;
      if (op.kind === 'move_person') res = await structure.saveTerritory(op.territory_id, { manager_id: op.to_manager_id }, admin.id);
      else if (op.kind === 'set_lead') {
        const u = op.user_id ? await db.prepare('SELECT name FROM users WHERE id = ?').get(op.user_id) : null;
        res = await structure.saveManager(op.manager_id, { user_id: op.user_id, ...(u ? { name: u.name } : {}) }, admin.id);
      } else if (op.kind === 'add_lead') {
        const u = await db.prepare('SELECT name FROM users WHERE id = ?').get(op.user_id);
        res = await structure.saveManager(null, { channel_id: op.channel_id, user_id: op.user_id, name: u.name }, admin.id);
      } else if (op.kind === 'remove_lead') res = await structure.deleteManager(op.manager_id, { moveTo: op.move_to });
      else if (op.kind === 'set_team_lead') await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(op.team_lead_id, op.user_id);
      if (res && res.error) fail(res.error.status === 404 ? 409 : res.error.status, 'STALE', `Change ${i + 1}: ${res.error.message}`);
    }
    await db.prepare("UPDATE org_change_requests SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?")
      .run(admin.id, nowIso(), String(note || '').trim().slice(0, 1000) || null, r.id);
  })();

  // The people touched now report to the team lead they sit under (outside the transaction: a miss
  // here shows as "TL differs" in User Management, it does not undo the approved change).
  try {
    if (touched.size) {
      const s = await structure.getStructure();
      const ids = s.heads.flatMap((h) => h.channels).flatMap((c) => c.managers).flatMap((m) => m.territories)
        .filter((t) => touched.has(t.id)).flatMap((t) => t.accounts).filter((a) => a.role === 'medrep').map((a) => a.id);
      if (ids.length) await structure.applyTeamLeads([...new Set(ids)], admin.id);
    }
  } catch (err) {
    console.error(`[ORG_CHANGE] Team Leads not updated after request #${r.id}: ${err.message}`);
  }
  require('./marketingActivityService').scheduleReroute();
  await notify([r.requester_id], 'Your org change request was approved and is now in User Management.', r.id);
  console.log(`[ORG_CHANGE] admin #${admin.id} approved request #${r.id} from user #${r.requester_id} (${ops.length} changes)`);
  return get(admin, r.id);
}

module.exports = { OrgChangeError, headScope, myOrg, submit, list, get, cancel, approve, reject, pendingCount, KINDS };
