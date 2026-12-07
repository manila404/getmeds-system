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
 * Dec 7, 2026: the teams themselves (org creation):
 *   add_team      { division, name }                  a new team "<division> · <name>" headed by the requester;
 *                                                     no name = the division's own unit ("RX"), for people
 *                                                     directly under the Head
 *   rename_team   { channel_id, name, division? }     rename a "<division> · <name>" team, or move it to another division
 *   move_lead     { manager_id, to_channel_id }       a team lead, with everyone under them, to another team
 *   remove_team   { channel_id, move_to_channel_id }  remove a team; its team leads and people move to the other
 *                 { channel_id, to_division: true }   team, or directly under the division ("STC goes, its people
 *                                                     are RX's directly"), that unit made when there is none
 *   remove_division { division, move_to_channel_id }  every team of a division the requester heads all of, its
 *                                                     people to one team elsewhere (made earlier in the same request,
 *                                                     so "remove RX, make ONC · Main, everyone goes there" is one request)
 * A change can name a team made earlier in the same request: add_team carries `ref` ("new:1") and
 * later changes use that ref where a team id goes. A request is tried in full before it is sent
 * (applied in a transaction that is then rolled back), so it cannot leave people without a team.
 * A Head may start a new division (a code nobody uses yet); in an existing division, only one they
 * head a team in.
 * Teams stay named "<division> · <name>": the division is read from the name everywhere (KPI, order
 * access, MKTG approvals), so a team moved or made here lands in the right division with no other setting.
 * Zoho salesperson names ("STC | NOEL") and the orders' division do not change.
 *
 * Admin can use the same changes for any team; Admin's own requests are applied at once.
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
const KINDS = ['move_person', 'set_lead', 'add_lead', 'remove_lead', 'set_team_lead', 'add_team', 'rename_team', 'move_lead', 'remove_team', 'remove_division'];
const chain = require('./maApprovalChain');
const MAX_OPS = 50;

class OrgChangeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new OrgChangeError(status, code, message); };

/**
 * The team (channel) ids a user is head of. Dec 7, 2026: and those of every Head they assist (Kate
 * for Javed, services/headAssistantService.js): an assistant requests changes in the Head's teams.
 */
async function headScope(userId) {
  const heads = await require('./headAssistantService').headsOf(userId);
  const ids = [userId, ...heads.map((h) => h.id)];
  const rows = await db.prepare(
    `SELECT id FROM sales_channels WHERE head_user_id = ANY(?)
     UNION SELECT channel_id FROM sales_managers WHERE acts_as_head = true AND user_id = ANY(?)`
  ).all(ids, ids);
  return new Set(rows.map((r) => Number(r.id)));
}

/** Whose requests this user may see and cancel: their own, their assistants', their Head's. */
async function related(user) {
  const svc = require('./headAssistantService');
  return [user.id, ...(await svc.assistantsOf(user.id)).map((a) => a.id), ...(await svc.headsOf(user.id)).map((h) => h.id)];
}

/** The Heads an assistant is acting for in this request (none when they head teams themselves). */
async function actingFor(user) {
  if (user.role === 'admin') return [];
  const own = await db.prepare(
    `SELECT 1 FROM sales_channels WHERE head_user_id = ? UNION SELECT 1 FROM sales_managers WHERE acts_as_head = true AND user_id = ?`
  ).get(user.id, user.id);
  return own ? [] : require('./headAssistantService').headsOf(user.id);
}

/** Admin may change any team. Anyone else: the teams they head. */
const ALL = { all: true, size: Infinity, has: () => true };
async function scopeFor(user) {
  if (user && user.role === 'admin') return ALL;
  return headScope(user.id);
}
async function userRow(id) {
  return db.prepare('SELECT id, name, role FROM users WHERE id = ?').get(Number(id));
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
  const scope = await scopeFor(user);
  const all = await structure.getStructure();
  const teams = all.heads.flatMap((h) => h.channels).filter((c) => scope.has(Number(c.id)))
    .map((c) => ({ ...c, division: chain.divisionOf(c.name).div, team: chain.divisionOf(c.name).sub }));
  // Accounts a Head can name as a team lead: active Team Lead accounts.
  const leads = await db.prepare(
    "SELECT id, name FROM users WHERE is_active = 1 AND role = 'team_lead' AND (approval_status IS NULL OR approval_status = 'approved') ORDER BY name"
  ).all();
  const heads = user.role === 'admin'
    ? await db.prepare("SELECT id, name FROM users WHERE is_active = 1 AND role IN ('team_lead', 'management', 'admin') ORDER BY name").all()
    : [];
  return { is_head: scope.size > 0, is_admin: Boolean(scope.all), teams, lead_accounts: leads, head_accounts: heads };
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

// ─── Teams (Dec 7, 2026) ────────────────────────────────────────────────────

const DIV_RE = /^[A-Z0-9&]{1,12}$/;
const divOf = (name) => chain.divisionOf(name).div;
/** The division's own unit: the team named just the division ("RX"; for HOS, HOSP). */
const isDivisionUnit = (c, div) => lower(c.name) === lower(div) || (div === 'HOS' && lower(c.name) === 'hosp');
async function allChannels() {
  return db.prepare('SELECT id, name, head_name, head_user_id FROM sales_channels ORDER BY sort_order, id').all();
}
async function channelRow(id) {
  return db.prepare('SELECT id, name, head_name, head_user_id FROM sales_channels WHERE id = ?').get(Number(id));
}
/** A team's name part, checked: what people read after "RX · ". */
function teamName(v) {
  const n = String(v || '').replace(/\s+/g, ' ').trim();
  if (n.length > 40) fail(400, 'VALIDATION_ERROR', 'Keep the team name to 40 characters.');
  if (/[·|]/.test(n)) fail(400, 'VALIDATION_ERROR', 'A team name cannot contain "·" or "|".');
  return n;
}
function divisionCode(v) {
  const d = String(v || '').trim().toUpperCase();
  if (!DIV_RE.test(d)) fail(400, 'VALIDATION_ERROR', 'Division is a short code like RX or HOS.');
  return d;
}
/** The divisions a scope covers (a Head may add teams only in a division they already head a team in). */
async function scopeDivisions(scope, chans) {
  return new Set((chans || await allChannels()).filter((c) => scope.has(Number(c.id))).map((c) => divOf(c.name)));
}
/**
 * Who heads a new unit of `div`: the requester when a Head asks; for Admin, the person heading most
 * of that division's teams (Javed for RX), else `fallback`.
 */
function headFor(who, scope, div, chans, fallback) {
  if (!scope.all) return { head_user_id: who.id, head_name: who.name };
  const tally = new Map();
  for (const c of chans) if (divOf(c.name) === div && c.head_name) {
    const k = `${c.head_user_id || ''}|${c.head_name}`;
    tally.set(k, (tally.get(k) || 0) + 1);
  }
  const best = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
  if (best) { const [id, name] = best[0].split('|'); return { head_user_id: id ? Number(id) : null, head_name: name }; }
  return fallback;
}
async function peopleIn(where, param) {
  return (await db.prepare(`SELECT t.id FROM sales_territories t JOIN sales_managers m ON m.id = t.manager_id WHERE ${where}`).all(param)).map((r) => r.id);
}
const nPeople = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

/**
 * Checks `op` against the current org and `scope`, and returns it with what is needed to apply it and
 * a sentence for people. `expect` (stored on submit) catches a change made in between.
 */
async function check(op, scope, who = {}) {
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

  if (kind === 'add_team') {
    const chans = await allChannels();
    const div = divisionCode(op.division);
    const name = teamName(op.name);
    const divExists = chans.some((c) => divOf(c.name) === div);
    if (!scope.all && divExists && !(await scopeDivisions(scope, chans)).has(div)) fail(403, 'OUT_OF_SCOPE', `${div} is headed by someone else; add teams in your own divisions or start a new one.`);
    if (op.ref != null && !/^new:[\w-]{1,40}$/.test(String(op.ref))) fail(400, 'VALIDATION_ERROR', 'Bad reference for a new team.');
    if (!scope.all && !(who && who.id)) fail(403, 'OUT_OF_SCOPE', 'Only a Head can add teams.');
    const full = name ? `${div} · ${name}` : (div === 'HOS' ? 'HOSP' : div);
    if (chans.some((c) => lower(c.name) === lower(full) || (!name && isDivisionUnit(c, div)))) fail(409, 'CONFLICT', `There is already a team called ${full}.`);
    let head = null;
    if (scope.all && op.head_user_id) {
      const u = await db.prepare('SELECT id, name FROM users WHERE id = ? AND is_active = 1').get(Number(op.head_user_id));
      if (!u) fail(400, 'VALIDATION_ERROR', 'Choose an active account to head the team.');
      head = { head_user_id: u.id, head_name: u.name };
    }
    head = head || headFor(who, scope, div, chans, { head_user_id: who.id || null, head_name: who.name || 'Admin' });
    return {
      op: { kind, division: div, name, head_user_id: head.head_user_id, head_name: head.head_name, ...(op.ref ? { ref: String(op.ref) } : {}) },
      text: name ? `New team ${full}${divExists ? '' : ` (new division ${div})`}, headed by ${head.head_name}` : `New unit ${full} for people directly under the Head (${head.head_name})`,
      territories: []
    };
  }

  if (kind === 'rename_team') {
    const c = await channelRow(op.channel_id);
    if (!c || !scope.has(c.id)) fail(403, 'OUT_OF_SCOPE', 'That team is not in your teams.');
    const parts = String(c.name).match(/^(.+?)\s*·\s*(.+)$/);
    if (!parts) fail(400, 'VALIDATION_ERROR', `${c.name} is a division's own unit; its name is used by KPI and order access. Ask Admin.`);
    const chans = await allChannels();
    const fromDiv = divOf(c.name);
    const div = op.division ? divisionCode(op.division) : fromDiv;
    const name = teamName(op.name !== undefined ? op.name : parts[2]);
    if (!name) fail(400, 'VALIDATION_ERROR', 'Give the team a name.');
    if (div !== fromDiv && !scope.all && chans.some((x) => divOf(x.name) === div) && !(await scopeDivisions(scope, chans)).has(div)) fail(403, 'OUT_OF_SCOPE', `${div} is headed by someone else; move teams into your own divisions or a new one.`);
    const full = `${div} · ${name}`;
    if (full === c.name) fail(400, 'VALIDATION_ERROR', `${c.name} already has that name.`);
    if (chans.some((x) => x.id !== c.id && lower(x.name) === lower(full))) fail(409, 'CONFLICT', `There is already a team called ${full}.`);
    if (op.expect_name !== undefined && op.expect_name !== c.name) fail(409, 'STALE', `${op.expect_name} was renamed since this was requested.`);
    return {
      op: { kind, channel_id: c.id, division: div, name, expect_name: c.name },
      text: div !== fromDiv ? `Move team ${c.name} to ${div} as ${full}` : `Rename team ${c.name} to ${full}`,
      territories: []
    };
  }

  if (kind === 'move_lead') {
    const m = await managerRow(op.manager_id);
    if (!m || !inScope(m.channel_id)) fail(403, 'OUT_OF_SCOPE', 'That team lead is not in your teams.');
    if (m.acts_as_head) fail(400, 'VALIDATION_ERROR', 'The Head\'s own people move with "Remove team" or one by one.');
    const to = await channelRow(op.to_channel_id);
    if (!to || !inScope(to.id)) fail(403, 'OUT_OF_SCOPE', 'Move team leads only to your teams.');
    if (to.id === m.channel_id) fail(400, 'VALIDATION_ERROR', `${leadName(m)} is already in ${to.name}.`);
    if (op.expect_channel != null && Number(op.expect_channel) !== m.channel_id) fail(409, 'STALE', `${leadName(m)} was moved since this was requested.`);
    const from = await channelRow(m.channel_id);
    const terrs = await peopleIn('t.manager_id = ?', m.id);
    return {
      op: { kind, manager_id: m.id, to_channel_id: to.id, expect_channel: m.channel_id },
      text: `Move team lead ${leadName(m)} and their ${nPeople(terrs.length)} from ${from.name} to ${to.name}`,
      territories: terrs
    };
  }

  if (kind === 'remove_team') {
    const c = await channelRow(op.channel_id);
    if (!c || !scope.has(c.id)) fail(403, 'OUT_OF_SCOPE', 'That team is not in your teams.');
    const chans = await allChannels();
    const div = divOf(c.name);
    let to = null;
    let make = null;
    if (op.to_division) {
      to = chans.find((x) => x.id !== c.id && isDivisionUnit(x, div)) || null;
      if (!to) {
        if (isDivisionUnit(c, div)) fail(400, 'VALIDATION_ERROR', `${c.name} is ${div}'s own unit; choose a team for its people.`);
        make = { division: div, ...headFor(who, scope, div, chans.filter((x) => x.id !== c.id), { head_user_id: c.head_user_id, head_name: c.head_name }) };
      }
    } else {
      to = await channelRow(op.move_to_channel_id);
      if (!to || to.id === c.id) fail(400, 'VALIDATION_ERROR', `Choose where ${c.name}'s people go.`);
    }
    if (to && !scope.has(to.id)) fail(403, 'OUT_OF_SCOPE', `${to.name} is not in your teams; choose one of yours.`);
    const leads = Number((await db.prepare('SELECT COUNT(*) AS n FROM sales_managers WHERE channel_id = ? AND acts_as_head = false').get(c.id)).n);
    const terrs = await peopleIn('m.channel_id = ?', c.id);
    const dest = to ? to.name : `${div} (new; directly under ${make.head_name})`;
    return {
      op: { kind, channel_id: c.id, ...(to ? { move_to_channel_id: to.id } : { to_division: true }) },
      text: `Remove team ${c.name}; its ${leads} team ${leads === 1 ? 'lead' : 'leads'} and ${nPeople(terrs.length)} move to ${dest}`,
      territories: terrs,
      make
    };
  }

  if (kind === 'remove_division') {
    const chans = await allChannels();
    const div = divisionCode(op.division);
    const list = chans.filter((x) => divOf(x.name) === div);
    if (!list.length) fail(400, 'STALE', `There is no division ${div}.`);
    const notMine = list.filter((x) => !scope.has(x.id));
    if (notMine.length) fail(403, 'OUT_OF_SCOPE', `${div} has teams headed by someone else (${notMine.map((x) => x.name).join(', ')}); remove your own teams one by one.`);
    const to = await channelRow(op.move_to_channel_id);
    if (!to || divOf(to.name) === div) fail(400, 'VALIDATION_ERROR', `Choose a team outside ${div} for its people.`);
    if (!scope.has(to.id)) fail(403, 'OUT_OF_SCOPE', `${to.name} is not in your teams; choose one of yours.`);
    const ids = list.map((x) => x.id);
    const leads = Number((await db.prepare('SELECT COUNT(*) AS n FROM sales_managers WHERE channel_id = ANY(?) AND acts_as_head = false').get([ids])).n);
    const terrs = await peopleIn('m.channel_id = ANY(?)', [ids]);
    return {
      op: { kind, division: div, move_to_channel_id: to.id },
      text: `Remove division ${div} (${list.map((x) => x.name).join(', ')}); its ${leads} team ${leads === 1 ? 'lead' : 'leads'} and ${nPeople(terrs.length)} move to ${to.name}`,
      territories: terrs,
      channels: ids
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

// ─── Requests ───────────────────────────────────────────────────────────────

/**
 * Who a change moves (Dec 7, 2026), so Admin sees the people, not only a count: the people it
 * touches, grouped under the team lead they are under now. [{ under, people: [{ name, zoho }] }]
 */
async function describe(c) {
  const ids = c.territories || [];
  if (!ids.length) return [];
  const rows = await db.prepare(
    `SELECT t.id, t.zoho_salesperson, t.zoho_alias, t.person_label, t.is_vacant, m.id AS mid, m.name AS mname,
            m.acts_as_head, u.name AS uname, ch.name AS cname
       FROM sales_territories t JOIN sales_managers m ON m.id = t.manager_id
       JOIN sales_channels ch ON ch.id = m.channel_id LEFT JOIN users u ON u.id = m.user_id
      WHERE t.id = ANY(?) ORDER BY ch.sort_order, m.acts_as_head DESC, m.sort_order, t.sort_order, t.id`
  ).all([ids]);
  const names = [...new Set(rows.flatMap((t) => [t.zoho_salesperson, t.zoho_alias]).filter(Boolean).map(lower))];
  const holders = new Map();
  for (const a of await db.prepare(
    `SELECT lower(us.salesperson) AS sp, u.name FROM user_salespersons us JOIN users u ON u.id = us.user_id
      WHERE u.is_active = 1 AND lower(us.salesperson) = ANY(?) ORDER BY u.name`
  ).all([names])) {
    if (!holders.has(a.sp)) holders.set(a.sp, []);
    if (!holders.get(a.sp).includes(a.name)) holders.get(a.sp).push(a.name);
  }
  const groups = new Map();
  for (const t of rows) {
    const who = [...new Set([...(holders.get(lower(t.zoho_salesperson)) || []), ...(holders.get(lower(t.zoho_alias)) || [])])];
    const key = t.mid;
    if (!groups.has(key)) {
      groups.set(key, { under: `${t.uname || t.mname} · ${t.acts_as_head ? 'Head' : 'team lead'} in ${t.cname}`, people: [] });
    }
    groups.get(key).people.push({ name: who.length ? who.join(', ') : (t.is_vacant ? 'Vacant' : (t.person_label || 'No account')), zoho: t.zoho_salesperson });
  }
  return [...groups.values()];
}

const shape = (r) => ({
  id: r.id, status: r.status, note: r.note, decision_note: r.decision_note, created_at: r.created_at, decided_at: r.decided_at,
  requester: { id: r.requester_id, name: r.requester_name }, acting_for: r.acting_for || null, decided_by: r.decider_name || null,
  // summary: one sentence per change (before Dec 7, 2026), or { text, details } with who it moves.
  changes: JSON.parse(r.summary || '[]').map((x) => (typeof x === 'string' ? x : x.text)),
  details: JSON.parse(r.summary || '[]').map((x) => (typeof x === 'string' ? null : x.details || [])),
  error: r.error || null
});

/**
 * A request still waiting, as it would apply to the org NOW (tried, then rolled back): who each
 * change moves today, and whether it still fits. What Admin reviews is never out of date.
 */
async function preview(r) {
  const out = shape(r);
  if (r.status !== 'pending') return out;
  const DRY = new Error('dry run');
  try {
    const requester = await userRow(r.requester_id);
    await db.transaction(async () => {
      const { checked } = await runOps(JSON.parse(r.operations || '[]'), requester, requester, (err, i) => fail(err.status, err.code, `Change ${i + 1}: ${err.message}`));
      out.details = checked.map((c) => c.details);
      throw DRY;
    })();
  } catch (err) {
    if (err !== DRY) {
      if (!(err instanceof OrgChangeError)) throw err;
      out.problem = `${err.message} It no longer fits the org as it is now.`;
    }
  }
  return out;
}
const SELECT = `SELECT r.*, u.name AS requester_name, d.name AS decider_name FROM org_change_requests r
  JOIN users u ON u.id = r.requester_id LEFT JOIN users d ON d.id = r.decided_by`;

async function submit(user, body) {
  const scope = await scopeFor(user);
  if (!scope.size) fail(403, 'NOT_A_HEAD', 'Only a Head can request org changes (set as head in User Management).');
  // Tried in full, then rolled back: what is sent is known to apply, in order, to the org as it is.
  const DRY = new Error('dry run');
  let checked;
  try {
    await db.transaction(async () => {
      ({ checked } = await runOps((body || {}).changes, user, user, (err, i) => fail(err.status, err.code, `Change ${i + 1}: ${err.message}`)));
      throw DRY;
    })();
  } catch (err) {
    if (err !== DRY) throw err;
  }
  const note = String((body || {}).note || '').trim().slice(0, 1000) || null;
  const r = await db.prepare(
    `INSERT INTO org_change_requests (requester_id, status, note, operations, summary, created_at)
     VALUES (?, 'pending', ?, ?, ?, ?)`
  ).run(user.id, note, JSON.stringify(checked.map((c) => c.op)), JSON.stringify(checked.map((c) => ({ text: c.text, details: c.details }))), nowIso());
  // Dec 7, 2026: sent by a Head's assistant: said so, and the Head is told.
  const forHeads = await actingFor(user);
  if (forHeads.length && await require('./schemaColumns').hasColumn('org_change_requests', 'acting_for')) {
    await db.prepare('UPDATE org_change_requests SET acting_for = ? WHERE id = ?').run(forHeads.map((h) => h.name).join(', '), r.lastInsertRowid);
    await notify(forHeads.map((h) => h.id), `${user.name} sent an org change request for your teams (${checked.length} change${checked.length === 1 ? '' : 's'}).`, r.lastInsertRowid);
  }
  // Dec 7, 2026: Admin's own changes need nobody's approval; they are applied now.
  if (scope.all) return approve(user, r.lastInsertRowid, 'Applied by Admin', { quiet: true });
  await notify(await admins(), `Org change request from ${user.name}${forHeads.length ? ` for ${forHeads.map((h) => h.name).join(', ')}` : ''}: ${checked.length} change${checked.length === 1 ? '' : 's'} to review.`, r.lastInsertRowid);
  return get(user, r.lastInsertRowid);
}

async function get(user, id) {
  const r = await db.prepare(`${SELECT} WHERE r.id = ?`).get(Number(id));
  if (!r || (user.role !== 'admin' && !(await related(user)).includes(r.requester_id))) fail(404, 'NOT_FOUND', 'Request not found.');
  return preview(r);
}

async function list(user, { status } = {}) {
  const where = [];
  const params = [];
  if (user.role !== 'admin') {
    // Dec 7, 2026: a Head also sees what their assistants sent for them; an assistant, what the Head sent.
    const assistants = (await require('./headAssistantService').assistantsOf(user.id)).map((a) => a.id);
    const heads = (await require('./headAssistantService').headsOf(user.id)).map((h) => h.id);
    where.push('r.requester_id = ANY(?)'); params.push([user.id, ...assistants, ...heads]);
  }
  if (status) { where.push('r.status = ?'); params.push(String(status)); }
  const rows = await db.prepare(`${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.id DESC LIMIT 200`).all(params); // one array: the list of parameters (db.flatten)
  const out = [];
  for (const r of rows) out.push(await preview(r));
  return out;
}

async function pendingCount() {
  return Number((await db.prepare("SELECT COUNT(*) AS n FROM org_change_requests WHERE status = 'pending'").get()).n);
}

async function cancel(user, id) {
  const r = await db.prepare('SELECT * FROM org_change_requests WHERE id = ?').get(Number(id));
  if (!r || !(await related(user)).includes(r.requester_id)) fail(404, 'NOT_FOUND', 'Request not found.');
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

/** Applies one checked change. */
async function applyOne(c, actor, i) {
  const op = c.op;
  let res = null;
  const created = [];
  if (op.kind === 'move_person') res = await structure.saveTerritory(op.territory_id, { manager_id: op.to_manager_id }, actor.id);
  else if (op.kind === 'set_lead') {
    const u = op.user_id ? await db.prepare('SELECT name FROM users WHERE id = ?').get(op.user_id) : null;
    res = await structure.saveManager(op.manager_id, { user_id: op.user_id, ...(u ? { name: u.name } : {}) }, actor.id);
  } else if (op.kind === 'add_lead') {
    const u = await db.prepare('SELECT name FROM users WHERE id = ?').get(op.user_id);
    res = await structure.saveManager(null, { channel_id: op.channel_id, user_id: op.user_id, name: u.name }, actor.id);
  } else if (op.kind === 'remove_lead') res = await structure.deleteManager(op.manager_id, { moveTo: op.move_to });
  else if (op.kind === 'set_team_lead') await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(op.team_lead_id, op.user_id);
  else if (op.kind === 'add_team') {
    res = await structure.saveChannel(null, { name: op.name ? `${op.division} · ${op.name}` : (op.division === 'HOS' ? 'HOSP' : op.division), head_name: op.head_name, head_user_id: op.head_user_id }, actor.id);
    if (!res.error) { await structure.headRow(res.id, actor.id); created.push(res.id); }
  } else if (op.kind === 'rename_team') res = await structure.saveChannel(op.channel_id, { name: `${op.division} · ${op.name}` }, actor.id);
  else if (op.kind === 'move_lead') res = await structure.moveManager(op.manager_id, op.to_channel_id, actor.id);
  else if (op.kind === 'remove_team') {
    let to = op.move_to_channel_id;
    if (!to) {
      const made = await structure.saveChannel(null, { name: c.make.division === 'HOS' ? 'HOSP' : c.make.division, head_name: c.make.head_name, head_user_id: c.make.head_user_id }, actor.id);
      if (made.error) res = made; else { to = made.id; created.push(made.id); }
    }
    if (to) res = await structure.removeChannel(op.channel_id, to, actor.id);
  } else if (op.kind === 'remove_division') {
    for (const id of c.channels) {
      res = await structure.removeChannel(id, op.move_to_channel_id, actor.id);
      if (res.error) break;
    }
  }
  if (res && res.error) fail(res.error.status === 404 ? 409 : res.error.status, 'STALE', `Change ${i + 1}: ${res.error.message}`);
  return { created, channel_id: op.kind === 'add_team' ? created[0] : null };
}

const REF_FIELDS = ['channel_id', 'to_channel_id', 'move_to_channel_id'];
const EXPECT_FIELDS = ['expect_from', 'expect_channel', 'expect_user'];
const isRef = (v) => typeof v === 'string' && v.startsWith('new:');

/**
 * Checks and applies changes in order (inside the caller's transaction). A team made by an earlier
 * change is reachable by its ref; what is stored keeps the ref, so approving later makes it again.
 * `onError(err, i)` turns a failed check into the right message for submitting or approving.
 */
async function runOps(raws, requester, actor, onError) {
  if (!Array.isArray(raws) || !raws.length) fail(400, 'VALIDATION_ERROR', 'Add at least one change.');
  if (raws.length > MAX_OPS) fail(400, 'VALIDATION_ERROR', `At most ${MAX_OPS} changes in one request.`);
  const refs = new Map();
  const created = new Set();
  const touched = new Set();
  const out = [];
  for (const [i, raw] of raws.entries()) {
    // The scope is read again before each change: a team made earlier in the request is theirs.
    const scope = await scopeFor(requester);
    const op = { ...raw };
    for (const f of REF_FIELDS) {
      if (!isRef(op[f])) continue;
      if (!refs.has(op[f])) fail(400, 'VALIDATION_ERROR', `Change ${i + 1} names a new team that no earlier change makes.`);
      op[f] = refs.get(op[f]);
    }
    let c;
    try { c = await check(op, scope, requester); } catch (err) {
      if (err instanceof OrgChangeError) onError(err, i);
      throw err;
    }
    c.territories.forEach((t) => touched.add(t));
    const details = await describe(c);
    const res = await applyOne(c, actor, i);
    res.created.forEach((id) => created.add(id));
    if (c.op.kind === 'add_team' && c.op.ref) {
      if (refs.has(c.op.ref)) fail(400, 'VALIDATION_ERROR', `Change ${i + 1}: two new teams share one reference.`);
      refs.set(c.op.ref, res.channel_id);
    }
    const stored = { ...c.op };
    for (const f of REF_FIELDS) if (isRef(raw[f])) stored[f] = raw[f];
    for (const f of EXPECT_FIELDS) if (f === 'expect_channel' && created.has(stored[f])) delete stored[f];
    out.push({ op: stored, text: c.text, details });
  }
  return { checked: out, touched };
}

/** Admin approves: re-checked against the org now (in order), applied in one go, then Team Leads follow. */
async function approve(admin, id, note, { quiet = false } = {}) {
  const r = await db.prepare('SELECT * FROM org_change_requests WHERE id = ?').get(Number(id));
  if (!r) fail(404, 'NOT_FOUND', 'Request not found.');
  if (r.status !== 'pending') fail(409, 'NOT_PENDING', 'This request was already decided.');
  const requester = await userRow(r.requester_id);
  const ops = JSON.parse(r.operations || '[]');
  let touched = new Set();
  // Dec 7, 2026: who led each territory before (its row's account), to know whose Team Lead was
  // simply following the row; see below.
  const leadBefore = new Map((await db.prepare(
    'SELECT t.id, m.user_id FROM sales_territories t JOIN sales_managers m ON m.id = t.manager_id'
  ).all()).map((x) => [x.id, x.user_id || null]));

  try {
    await db.transaction(async () => {
      ({ touched } = await runOps(ops, requester, admin, (err, i) => {
        if (quiet) fail(err.status, err.code, `Change ${i + 1}: ${err.message}`);
        fail(err.status === 403 ? 409 : err.status, 'STALE', `Change ${i + 1} no longer fits the org: ${err.message} Reject it and ask for a new one.`);
      }));
      await db.prepare("UPDATE org_change_requests SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?")
        .run(admin.id, nowIso(), String(note || '').trim().slice(0, 1000) || null, r.id);
    })();
  } catch (err) {
    // Admin's own request that cannot be applied is not left waiting on Admin.
    if (quiet) await db.prepare('DELETE FROM org_change_requests WHERE id = ? AND status = ?').run(r.id, 'pending');
    throw err;
  }

  // The people touched now report to the team lead they sit under (outside the transaction: a miss
  // here shows as "TL differs" in User Management, it does not undo the approved change).
  try {
    if (touched.size) {
      const s = await structure.getStructure();
      // Dec 7, 2026: only people who followed the row they moved with (their Team Lead was that row's
      // lead) or had none. Someone under a lead the org chart does not show (Antonette under Emman,
      // while the row says Honey) keeps their Team Lead: on Dec 7 three RX approvals re-pointed four
      // such people to Honey, and their leads lost them.
      const ids = s.heads.flatMap((h) => h.channels).flatMap((c) => c.managers).flatMap((m) => m.territories)
        .filter((t) => touched.has(t.id))
        .flatMap((t) => t.accounts.filter((a) => a.role === 'medrep' && (!a.team_lead_id || a.team_lead_id === leadBefore.get(t.id))))
        .map((a) => a.id);
      if (ids.length) await structure.applyTeamLeads([...new Set(ids)], admin.id);
    }
  } catch (err) {
    console.error(`[ORG_CHANGE] Team Leads not updated after request #${r.id}: ${err.message}`);
  }
  require('./marketingActivityService').scheduleReroute();
  if (!quiet) await notify([r.requester_id], 'Your org change request was approved and is now in User Management.', r.id);
  console.log(`[ORG_CHANGE] admin #${admin.id} applied request #${r.id} from user #${r.requester_id} (${ops.length} changes)`);
  return get(admin, r.id);
}

module.exports = { OrgChangeError, headScope, scopeFor, myOrg, submit, list, get, cancel, approve, reject, pendingCount, KINDS };
