/**
 * Dec 6, 2026 — org change requests from Heads, approved by Admin (services/orgChangeService.js).
 *
 *   - a Head sees and changes only the teams they head; anyone else cannot request
 *   - nothing changes until Admin approves; approving applies it and the moved person's Team Lead follows
 *   - a request that no longer fits the org cannot be approved; a rejection needs a reason
 */
const db = require('../src/db/database');
const svc = require('../src/services/orgChangeService');

const stamp = Date.now();
const ids = { users: [], channels: [] };
let head, lead1, lead2, outsideLead, rep, admin, ch, ch2, m1, m2, m3, t1;

async function user(label, role) {
  const r = await db.prepare('INSERT INTO users (name, email, password_hash, role, approval_status) VALUES (?, ?, ?, ?, ?)')
    .run(`Org ${label} ${stamp}`, `org-${label}-${stamp}@getmeds.ph`, 'x', role, 'approved');
  ids.users.push(r.lastInsertRowid);
  return { id: r.lastInsertRowid, role, name: `Org ${label} ${stamp}` };
}

beforeAll(async () => {
  head = await user('head', 'team_lead');
  lead1 = await user('lead1', 'team_lead');
  lead2 = await user('lead2', 'team_lead');
  outsideLead = await user('outlead', 'team_lead');
  rep = await user('rep', 'medrep');
  const a = await db.prepare("SELECT id, name FROM users WHERE email = 'admin@getmeds.ph'").get();
  admin = { id: a.id, role: 'admin', name: a.name };
  ch = (await db.prepare('INSERT INTO sales_channels (name, head_name, head_user_id, sort_order) VALUES (?, ?, ?, 98)').run(`ORGT ${stamp}`, 'Head', head.id)).lastInsertRowid;
  ch2 = (await db.prepare('INSERT INTO sales_channels (name, head_name, sort_order) VALUES (?, ?, 99)').run(`ORGX ${stamp}`, 'Other')).lastInsertRowid;
  ids.channels.push(ch, ch2);
  const mgr = async (c, u, n) => (await db.prepare('INSERT INTO sales_managers (channel_id, name, user_id, acts_as_head, sort_order) VALUES (?, ?, ?, false, 1)').run(c, n, u)).lastInsertRowid;
  m1 = await mgr(ch, lead1.id, `L1 ${stamp}`);
  m2 = await mgr(ch, lead2.id, `L2 ${stamp}`);
  m3 = await mgr(ch2, outsideLead.id, `L3 ${stamp}`);
  t1 = (await db.prepare('INSERT INTO sales_territories (manager_id, zoho_salesperson, person_label) VALUES (?, ?, ?)').run(m1, `ORG | ${stamp}`, 'ORG | REP')).lastInsertRowid;
  await db.prepare('INSERT INTO user_salespersons (user_id, salesperson, is_primary) VALUES (?, ?, 1)').run(rep.id, `ORG | ${stamp}`);
  await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(lead1.id, rep.id);
});

afterAll(async () => {
  await db.prepare('DELETE FROM org_change_requests WHERE requester_id = ANY(?)').run([ids.users]);
  await db.prepare('DELETE FROM notifications WHERE recipient_id = ANY(?)').run([ids.users]);
  await db.prepare("DELETE FROM notifications WHERE payload LIKE '%ORG_CHANGE%'").run();
  await db.prepare('DELETE FROM sales_territories WHERE manager_id IN (SELECT id FROM sales_managers WHERE channel_id = ANY(?))').run([ids.channels]);
  await db.prepare('DELETE FROM sales_managers WHERE channel_id = ANY(?)').run([ids.channels]);
  await db.prepare('DELETE FROM sales_channels WHERE id = ANY(?)').run([ids.channels]);
  await db.prepare('DELETE FROM user_salespersons WHERE user_id = ANY(?)').run([ids.users]);
  await db.prepare('UPDATE users SET team_lead_id = NULL WHERE id = ANY(?)').run([ids.users]);
  await db.prepare('DELETE FROM users WHERE id = ANY(?)').run([ids.users]);
});

const managerOf = async (t) => (await db.prepare('SELECT manager_id FROM sales_territories WHERE id = ?').get(t)).manager_id;

test('a Head sees only the teams they head; others are not heads', async () => {
  const org = await svc.myOrg(head);
  expect(org.is_head).toBe(true);
  expect(org.teams.map((c) => c.id)).toEqual([ch]);
  expect((await svc.myOrg(lead1)).is_head).toBe(false);
  await expect(svc.submit(lead1, { changes: [{ kind: 'move_person', territory_id: t1, to_manager_id: m2 }] })).rejects.toMatchObject({ code: 'NOT_A_HEAD' });
});

test('changes outside their teams are refused', async () => {
  await expect(svc.submit(head, { changes: [{ kind: 'move_person', territory_id: t1, to_manager_id: m3 }] })).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
});

test('nothing changes until Admin approves; then the person moves and their Team Lead follows', async () => {
  const req = await svc.submit(head, { note: 'Rep now reports to L2', changes: [{ kind: 'move_person', territory_id: t1, to_manager_id: m2 }] });
  expect(req.status).toBe('pending');
  expect(req.changes[0]).toMatch(new RegExp(`Move Org rep ${stamp} .* to Org lead2 ${stamp}`));
  expect(await managerOf(t1)).toBe(m1);
  // Admin sees who moves, under whom they are now (stored, and worked out again while it waits).
  expect(req.details[0]).toEqual([{ under: `Org lead1 ${stamp} · team lead in ORGT ${stamp}`, people: [{ name: rep.name, zoho: `ORG | ${stamp}` }] }]);
  expect((await svc.list(admin, { status: 'pending' })).find((x) => x.id === req.id).details[0][0].people[0].name).toBe(rep.name);

  const done = await svc.approve(admin, req.id, 'ok');
  expect(done.status).toBe('approved');
  expect(await managerOf(t1)).toBe(m2);
  expect((await db.prepare('SELECT team_lead_id FROM users WHERE id = ?').get(rep.id)).team_lead_id).toBe(lead2.id);
  await expect(svc.approve(admin, req.id)).rejects.toMatchObject({ code: 'NOT_PENDING' });
});

test('a request that no longer fits the org cannot be approved; a rejection needs a reason', async () => {
  const req = await svc.submit(head, { changes: [{ kind: 'move_person', territory_id: t1, to_manager_id: m1 }] });
  // Meanwhile Admin moved them already.
  await db.prepare('UPDATE sales_territories SET manager_id = ? WHERE id = ?').run(m1, t1);
  await expect(svc.approve(admin, req.id)).rejects.toMatchObject({ code: 'STALE' });
  expect((await svc.get(admin, req.id)).status).toBe('pending');
  await expect(svc.reject(admin, req.id, '')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect((await svc.reject(admin, req.id, 'Already done')).status).toBe('rejected');
});

test('a Head can change who leads a team and cancel their own request', async () => {
  const req = await svc.submit(head, { changes: [{ kind: 'set_lead', manager_id: m1, user_id: lead2.id }] });
  expect(req.changes[0]).toMatch(/leads .* team \(was Org lead1/);
  expect((await svc.cancel(head, req.id)).status).toBe('cancelled');
  expect(await svc.list(head)).toEqual(expect.arrayContaining([expect.objectContaining({ id: req.id, status: 'cancelled' })]));
  await expect(svc.get(lead1, req.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('HTTP: anyone signed in gets their status; only Admin approves', async () => {
  const request = require('supertest');
  const app = require('../src/app');
  const login = async (email) => (await request(app).post('/api/auth/login').send({ email, password: 'demo123' })).body.data.token;
  const medrep = await login('medrep@getmeds.ph');
  const st = await request(app).get('/api/org-changes/status').set('Authorization', `Bearer ${medrep}`);
  expect(st.status).toBe(200);
  expect(st.body.data).toEqual({ is_head: false, can_edit: false, pending: 0 });
  const no = await request(app).post('/api/org-changes/1/approve').set('Authorization', `Bearer ${medrep}`).send({});
  expect(no.status).toBe(403);
}, 30000); // loads the whole app cold

test("Dec 7, 2026: someone under a lead the org chart does not show keeps that lead when their row moves", async () => {
  // Like Antonette (RX | CEBU NORTH) under Emman, while the row she sits in is Honey's.
  const sub = await user('sublead', 'team_lead');
  const rep2 = await user('rep2', 'medrep');
  const t2 = (await db.prepare('INSERT INTO sales_territories (manager_id, zoho_salesperson) VALUES (?, ?)').run(m1, `ORG2 | ${stamp}`)).lastInsertRowid;
  await db.prepare('INSERT INTO user_salespersons (user_id, salesperson, is_primary) VALUES (?, ?, 1)').run(rep2.id, `ORG2 | ${stamp}`);
  await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(sub.id, rep2.id);
  const req = await svc.submit(head, { changes: [{ kind: 'move_person', territory_id: t2, to_manager_id: m2 }] });
  await svc.approve(admin, req.id);
  expect(await managerOf(t2)).toBe(m2);
  expect((await db.prepare('SELECT team_lead_id FROM users WHERE id = ?').get(rep2.id)).team_lead_id).toBe(sub.id);
});
