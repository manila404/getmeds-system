'use strict';

/**
 * A Head's assistant (Dec 7, 2026): Kate Cagoyong for Javed.
 *
 * Admin names one or more assistants for a Head (User Management). Always on until Admin removes
 * them. An assistant acts for the Head, in the Head's name, and keeps their own account:
 *   - sees the Head's org and KPIs:        teamScopeService.teamMedrepIds adds the Head's team
 *   - decides MKTG steps waiting on the Head: marketingActivityService (recorded "Kate Cagoyong for
 *                                           Javed Shaikh"; the Head is told)
 *   - sends org change requests for the Head's teams: orgChangeService.headScope (Admin approves)
 * Orders are approved by Management, not by Heads, so there is nothing of the Head's to act on there.
 *
 * Only active Team Lead / Management accounts can be assistants; a Head is someone heading a team
 * (sales_channels.head_user_id, or a team-lead row marked "acts as head").
 */

const db = require('../db/database');
const { hasColumn } = require('./schemaColumns');

const ready = () => hasColumn('head_assistants', 'assistant_user_id');
const ASSISTANT_ROLES = ['team_lead', 'management'];

/** The Heads this account assists: [{ id, name, email }] (active Heads only). */
async function headsOf(userId) {
  if (!userId || !(await ready())) return [];
  return db.prepare(
    `SELECT u.id, u.name, u.email FROM head_assistants a JOIN users u ON u.id = a.head_user_id
      WHERE a.assistant_user_id = ? AND u.is_active = 1 ORDER BY u.name`
  ).all(userId);
}

/** This Head's assistants: [{ id, name, email, role }]. */
async function assistantsOf(headId) {
  if (!headId || !(await ready())) return [];
  return db.prepare(
    `SELECT u.id, u.name, u.email, u.role FROM head_assistants a JOIN users u ON u.id = a.assistant_user_id
      WHERE a.head_user_id = ? AND u.is_active = 1 ORDER BY u.name`
  ).all(headId);
}

/** Every Head (account heading a team) with their assistants, for Admin. */
async function overview() {
  const heads = await db.prepare(
    `SELECT DISTINCT u.id, u.name, u.email, u.role FROM users u
      WHERE u.is_active = 1 AND (u.id IN (SELECT head_user_id FROM sales_channels WHERE head_user_id IS NOT NULL)
         OR u.id IN (SELECT user_id FROM sales_managers WHERE acts_as_head = true AND user_id IS NOT NULL))
      ORDER BY u.name`
  ).all();
  const teams = await db.prepare(
    `SELECT head_user_id AS uid, name FROM sales_channels WHERE head_user_id IS NOT NULL
     UNION SELECT m.user_id, c.name FROM sales_managers m JOIN sales_channels c ON c.id = m.channel_id WHERE m.acts_as_head = true AND m.user_id IS NOT NULL`
  ).all();
  const out = [];
  for (const h of heads) {
    out.push({ ...h, teams: [...new Set(teams.filter((t) => t.uid === h.id).map((t) => t.name))], assistants: await assistantsOf(h.id) });
  }
  const candidates = await db.prepare(
    `SELECT id, name, email, role FROM users WHERE is_active = 1 AND role IN ('team_lead', 'management') ORDER BY name`
  ).all();
  return { ready: await ready(), heads: out, candidates };
}

class AssistantError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** Admin sets a Head's assistants (the whole list). */
async function setAssistants(admin, headId, assistantIds) {
  if (!(await ready())) throw new AssistantError(503, 'NOT_READY', 'Head assistants are being set up. Try again in a minute.');
  const ov = await overview();
  const head = ov.heads.find((h) => h.id === Number(headId));
  if (!head) throw new AssistantError(400, 'NOT_A_HEAD', 'That account heads no team in User Management.');
  const ids = [...new Set((assistantIds || []).map(Number).filter(Boolean))];
  if (ids.includes(head.id)) throw new AssistantError(400, 'VALIDATION_ERROR', 'A Head cannot be their own assistant.');
  for (const id of ids) {
    const u = await db.prepare('SELECT id, role, is_active FROM users WHERE id = ?').get(id);
    if (!u || Number(u.is_active) !== 1 || !ASSISTANT_ROLES.includes(u.role)) {
      throw new AssistantError(400, 'VALIDATION_ERROR', 'An assistant must be an active Team Lead or Management account.');
    }
  }
  await db.transaction(async () => {
    await db.prepare('DELETE FROM head_assistants WHERE head_user_id = ?').run(head.id);
    for (const id of ids) {
      await db.prepare('INSERT INTO head_assistants (head_user_id, assistant_user_id, created_by) VALUES (?, ?, ?)').run(head.id, id, admin.id);
    }
  })();
  console.log(`[HEAD_ASSISTANTS] admin #${admin.id} set ${head.name}'s assistants: ${ids.join(', ') || 'none'}`);
  return { head_id: head.id, assistants: await assistantsOf(head.id) };
}

module.exports = { headsOf, assistantsOf, overview, setAssistants, AssistantError };
