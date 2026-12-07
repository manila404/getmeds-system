/**
 * Dec 7, 2026 — a Head's assistant (services/headAssistantService.js): Kate Cagoyong for Javed.
 *
 *   - Admin names the assistant; only active Team Lead / Management accounts, only for a Head
 *   - the assistant sees the Head's team (and the Head) as the Head does
 *   - decides MKTG steps waiting on the Head, recorded "Assistant for Head", and the Head is told
 *   - sends org change requests for the Head's teams; the Head sees them
 */
const db = require('../src/db/database');
const assistants = require('../src/services/headAssistantService');
const team = require('../src/services/teamScopeService');
const ma = require('../src/services/marketingActivityService');
const org = require('../src/services/orgChangeService');

const stamp = Date.now();
const ids = { users: [] };
let head, helper, lead, rep, other, admin, ch, mLead, mHead, t1, maId;

async function user(label, role) {
  const r = await db.prepare('INSERT INTO users (name, email, password_hash, role, approval_status) VALUES (?, ?, ?, ?, ?)')
    .run(`HA ${label} ${stamp}`, `ha-${label}-${stamp}@getmeds.ph`, 'x', role, 'approved');
  ids.users.push(r.lastInsertRowid);
  return { id: r.lastInsertRowid, role, name: `HA ${label} ${stamp}`, email: `ha-${label}-${stamp}@getmeds.ph` };
}

beforeAll(async () => {
  head = await user('head', 'team_lead');
  helper = await user('kate', 'team_lead');
  lead = await user('lead', 'team_lead');
  rep = await user('rep', 'medrep');
  other = await user('other', 'medrep');
  const a = await db.prepare("SELECT id, name, email FROM users WHERE email = 'admin@getmeds.ph'").get();
  admin = { ...a, role: 'admin' };
  ch = (await db.prepare('INSERT INTO sales_channels (name, head_name, head_user_id, sort_order) VALUES (?, ?, ?, 96)').run(`HA ${stamp}`, head.name, head.id)).lastInsertRowid;
  mLead = (await db.prepare('INSERT INTO sales_managers (channel_id, name, user_id, acts_as_head, sort_order) VALUES (?, ?, ?, false, 1)').run(ch, lead.name, lead.id)).lastInsertRowid;
  mHead = (await db.prepare('INSERT INTO sales_managers (channel_id, name, user_id, acts_as_head, sort_order) VALUES (?, ?, ?, true, 0)').run(ch, head.name, head.id)).lastInsertRowid;
  t1 = (await db.prepare('INSERT INTO sales_territories (manager_id, zoho_salesperson) VALUES (?, ?)').run(mLead, `HA | ${stamp}`)).lastInsertRowid;
  await db.prepare('INSERT INTO user_salespersons (user_id, salesperson, is_primary) VALUES (?, ?, 1)').run(rep.id, `HA | ${stamp}`);
  await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(lead.id, rep.id);

  const n = (await db.prepare('SELECT COALESCE(MAX(ma_number), 0) + 1 AS n FROM ma_requests').get()).n;
  maId = (await db.prepare(
    `INSERT INTO ma_requests (ma_number, status, requester_id, department, activity_types, title, purpose, description, target_client, target_location, start_date, end_date, total_requested)
     VALUES (?, 'pending_approval', ?, 'MSA', '["Dinner"]', ?, 'p', 'd', 'c', 'l', '2026-12-10', '2026-12-10', 1000)`
  ).run(n, rep.id, `HA test ${stamp}`)).lastInsertRowid;
  await db.prepare(
    `INSERT INTO ma_approval_steps (ma_id, round, step_order, label, approver_name, approver_email, approver_user_id, status)
     VALUES (?, (SELECT round FROM ma_requests WHERE id = ?), 1, 'Head', ?, ?, ?, 'pending')`
  ).run(maId, maId, head.name, head.email, head.id);
});

afterAll(async () => {
  await db.prepare('DELETE FROM ma_requests WHERE id = ?').run(maId);
  await db.prepare('DELETE FROM head_assistants WHERE head_user_id = ANY(?) OR assistant_user_id = ANY(?)').run([ids.users], [ids.users]);
  await db.prepare('DELETE FROM org_change_requests WHERE requester_id = ANY(?)').run([ids.users]);
  await db.prepare('DELETE FROM notifications WHERE recipient_id = ANY(?)').run([ids.users]);
  await db.prepare('DELETE FROM sales_territories WHERE manager_id IN (SELECT id FROM sales_managers WHERE channel_id = ?)').run(ch);
  await db.prepare('DELETE FROM sales_managers WHERE channel_id = ?').run(ch);
  await db.prepare('DELETE FROM sales_channels WHERE id = ?').run(ch);
  await db.prepare('DELETE FROM user_salespersons WHERE user_id = ANY(?)').run([ids.users]);
  await db.prepare('UPDATE users SET team_lead_id = NULL WHERE id = ANY(?)').run([ids.users]);
  await db.prepare('DELETE FROM users WHERE id = ANY(?)').run([ids.users]);
});

test('Admin names an assistant for a Head; only a Head, only Team Lead / Management accounts', async () => {
  await expect(assistants.setAssistants(admin, lead.id, [helper.id])).rejects.toMatchObject({ code: 'NOT_A_HEAD' });
  await expect(assistants.setAssistants(admin, head.id, [other.id])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(assistants.setAssistants(admin, head.id, [head.id])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  const res = await assistants.setAssistants(admin, head.id, [helper.id]);
  expect(res.assistants.map((a) => a.id)).toEqual([helper.id]);
  expect((await assistants.headsOf(helper.id)).map((h) => h.id)).toEqual([head.id]);
});

test("the assistant sees the Head's team, and the Head", async () => {
  const seen = await team.teamMedrepIds(helper.id);
  expect(seen).toEqual(expect.arrayContaining([rep.id, lead.id, head.id]));
  expect(seen).not.toContain(other.id);
});

test('the assistant decides the MKTG step waiting on the Head, named as the assistant for the Head; the Head is told', async () => {
  expect((await ma.waitingCount(helper)).count).toBeGreaterThanOrEqual(1);
  expect((await ma.list(helper, { scope: 'waiting' })).map((x) => x.id)).toContain(maId);
  const view = await ma.detail(helper, maId);
  expect(view.my_step).toMatchObject({ label: 'Head', for_head: head.name });

  await ma.decideInApp(helper, maId, { decision: 'approve' });
  const step = await db.prepare('SELECT status, approver_user_id FROM ma_approval_steps WHERE ma_id = ?').get(maId);
  expect(step).toEqual({ status: 'approved', approver_user_id: head.id });
  const ev = await db.prepare("SELECT actor_name FROM ma_events WHERE ma_id = ? AND actor_user_id = ? ORDER BY id DESC LIMIT 1").get(maId, helper.id);
  expect(ev.actor_name).toBe(`${helper.name} for ${head.name}`);
  const told = await db.prepare('SELECT message FROM notifications WHERE recipient_id = ? ORDER BY id DESC LIMIT 1').get(head.id);
  expect(told.message).toMatch(/approved .* for you, as your assistant/);
  // Someone who assists nobody cannot.
  expect((await ma.waitingCount(lead)).count).toBe(0);
});

test("the assistant sends org change requests for the Head's teams; the Head sees them", async () => {
  expect((await org.myOrg(helper)).teams.map((c) => c.id)).toContain(ch);
  const req = await org.submit(helper, { changes: [{ kind: 'move_person', territory_id: t1, to_manager_id: mHead }] });
  expect(req.acting_for).toBe(head.name);
  expect((await org.list(head)).map((r) => r.id)).toContain(req.id);
  expect((await org.get(head, req.id)).requester.id).toBe(helper.id);

  // Removed: the assistant no longer reaches the Head's teams.
  await assistants.setAssistants(admin, head.id, []);
  expect((await org.myOrg(helper)).is_head).toBe(false);
  expect(await team.teamMedrepIds(helper.id)).not.toContain(rep.id);
});
