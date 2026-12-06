/**
 * Dec 7, 2026 — org creation on Org change requests (services/orgChangeService.js):
 * Heads add, rename, move and remove teams in their own divisions; removing a team moves everyone
 * in it (to another team, or directly under the division: "STC goes, its people are RX's").
 * Admin's own changes are applied at once.
 */
const db = require('../src/db/database');
const svc = require('../src/services/orgChangeService');

const stamp = Date.now();
const D = `Q${String(stamp).slice(-6)}`; // a division of our own
const ids = { users: [] };
let head, lead1, rep, admin, alpha, beta, other, m1, t1, tHead;

async function user(label, role) {
  const r = await db.prepare('INSERT INTO users (name, email, password_hash, role, approval_status) VALUES (?, ?, ?, ?, ?)')
    .run(`Team ${label} ${stamp}`, `team-${label}-${stamp}@getmeds.ph`, 'x', role, 'approved');
  ids.users.push(r.lastInsertRowid);
  return { id: r.lastInsertRowid, role, name: `Team ${label} ${stamp}` };
}
const channel = async (name, h) => (await db.prepare('INSERT INTO sales_channels (name, head_name, head_user_id, sort_order) VALUES (?, ?, ?, 97)')
  .run(name, h ? h.name : 'Someone', h ? h.id : null)).lastInsertRowid;
const byName = (name) => db.prepare('SELECT * FROM sales_channels WHERE name = ?').get(name);

beforeAll(async () => {
  head = await user('head', 'team_lead');
  lead1 = await user('lead1', 'team_lead');
  rep = await user('rep', 'medrep');
  const a = await db.prepare("SELECT id, name FROM users WHERE email = 'admin@getmeds.ph'").get();
  admin = { id: a.id, role: 'admin', name: a.name };
  alpha = await channel(`${D} · Alpha`, head);
  beta = await channel(`${D} · Beta`, head);
  other = await channel(`X${D} · Other`, null);
  m1 = (await db.prepare('INSERT INTO sales_managers (channel_id, name, user_id, acts_as_head, sort_order) VALUES (?, ?, ?, false, 1)').run(alpha, lead1.name, lead1.id)).lastInsertRowid;
  const mh = (await db.prepare('INSERT INTO sales_managers (channel_id, name, user_id, acts_as_head, sort_order) VALUES (?, ?, ?, true, 0)').run(alpha, head.name, head.id)).lastInsertRowid;
  t1 = (await db.prepare('INSERT INTO sales_territories (manager_id, zoho_salesperson, person_label) VALUES (?, ?, ?)').run(m1, `${D} | REP ${stamp}`, 'REP')).lastInsertRowid;
  tHead = (await db.prepare('INSERT INTO sales_territories (manager_id, zoho_salesperson, person_label, is_vacant) VALUES (?, ?, ?, true)').run(mh, `${D} | VACANT ${stamp}`, 'VACANT')).lastInsertRowid;
  await db.prepare('INSERT INTO user_salespersons (user_id, salesperson, is_primary) VALUES (?, ?, 1)').run(rep.id, `${D} | REP ${stamp}`);
  await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(lead1.id, rep.id);
  await db.prepare("INSERT INTO ma_route_steps (department, step_order, label, kind) VALUES (?, 1, 'Team lead', 'team_lead')").run(`team:${alpha}`);
});

afterAll(async () => {
  const chans = (await db.prepare('SELECT id FROM sales_channels WHERE name LIKE ? OR name LIKE ? OR name LIKE ?').all(`${D}%`, `X${D}%`, `N${String(stamp).slice(-6)}%`)).map((c) => c.id);
  await db.prepare('DELETE FROM ma_route_steps WHERE department = ANY(?)').run([chans.map((c) => `team:${c}`)]);
  await db.prepare('DELETE FROM sales_territories WHERE manager_id IN (SELECT id FROM sales_managers WHERE channel_id = ANY(?))').run([chans]);
  await db.prepare('DELETE FROM sales_managers WHERE channel_id = ANY(?)').run([chans]);
  await db.prepare('DELETE FROM sales_channel_approvers WHERE channel_id = ANY(?)').run([chans]);
  await db.prepare('DELETE FROM sales_channels WHERE id = ANY(?)').run([chans]);
  await db.prepare('DELETE FROM org_change_requests WHERE requester_id = ANY(?) OR summary LIKE ?').run([ids.users], `%${D}%`);
  await db.prepare('DELETE FROM notifications WHERE recipient_id = ANY(?)').run([ids.users]);
  await db.prepare("DELETE FROM notifications WHERE payload LIKE '%ORG_CHANGE%' AND message LIKE ?").run(`%${stamp}%`);
  await db.prepare('DELETE FROM user_salespersons WHERE user_id = ANY(?)').run([ids.users]);
  await db.prepare('UPDATE users SET team_lead_id = NULL WHERE id = ANY(?)').run([ids.users]);
  await db.prepare('DELETE FROM users WHERE id = ANY(?)').run([ids.users]);
});

const requestAndApprove = async (changes) => {
  const req = await svc.submit(head, { changes });
  expect(req.status).toBe('pending');
  return svc.approve(admin, req.id);
};

test('a Head adds a team in their division, headed by them; not in another division', async () => {
  const done = await requestAndApprove([{ kind: 'add_team', division: D, name: 'Gamma' }]);
  expect(done.changes[0]).toBe(`New team ${D} · Gamma, headed by ${head.name}`);
  const g = await byName(`${D} · Gamma`);
  expect(g.head_user_id).toBe(head.id);
  expect(await db.prepare('SELECT acts_as_head FROM sales_managers WHERE channel_id = ?').get(g.id)).toEqual({ acts_as_head: true });
  expect((await svc.myOrg(head)).teams.map((c) => c.id)).toContain(g.id);

  await expect(svc.submit(head, { changes: [{ kind: 'add_team', division: `X${D}`, name: 'Nope' }] })).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
  await expect(svc.submit(head, { changes: [{ kind: 'add_team', division: D, name: 'Gamma' }] })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(svc.submit(head, { changes: [{ kind: 'add_team', division: D, name: 'A · B' }] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
});

test('a team lead moves to another team with everyone under them', async () => {
  const done = await requestAndApprove([{ kind: 'move_lead', manager_id: m1, to_channel_id: beta }]);
  expect(done.changes[0]).toMatch(new RegExp(`Move team lead ${lead1.name} and their 1 person from ${D} · Alpha to ${D} · Beta`));
  expect((await db.prepare('SELECT channel_id FROM sales_managers WHERE id = ?').get(m1)).channel_id).toBe(beta);
  expect((await db.prepare('SELECT manager_id FROM sales_territories WHERE id = ?').get(t1)).manager_id).toBe(m1);
  await expect(svc.submit(head, { changes: [{ kind: 'move_lead', manager_id: m1, to_channel_id: other }] })).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
});

test('removing a team moves its people directly under the division (the unit is made, headed by the Head)', async () => {
  // Back in Alpha, so Alpha has a team lead and a person directly under the Head.
  await db.prepare('UPDATE sales_managers SET channel_id = ? WHERE id = ?').run(alpha, m1);
  const req = await svc.submit(head, { changes: [{ kind: 'remove_team', channel_id: alpha, to_division: true }] });
  expect(req.changes[0]).toBe(`Remove team ${D} · Alpha; its 1 team lead and 2 people move to ${D} (new; directly under ${head.name})`);
  expect(await byName(`${D} · Alpha`)).toBeTruthy();
  await svc.approve(admin, req.id);

  expect(await byName(`${D} · Alpha`)).toBeUndefined();
  const unit = await byName(D);
  expect(unit.head_user_id).toBe(head.id);
  expect((await db.prepare('SELECT channel_id FROM sales_managers WHERE id = ?').get(m1)).channel_id).toBe(unit.id);
  const vacantNow = await db.prepare('SELECT m.channel_id, m.acts_as_head FROM sales_territories t JOIN sales_managers m ON m.id = t.manager_id WHERE t.id = ?').get(tHead);
  expect(vacantNow).toEqual({ channel_id: unit.id, acts_as_head: true });
  expect(await db.prepare('SELECT id FROM ma_route_steps WHERE department = ?').get(`team:${alpha}`)).toBeUndefined();
  // The person's Team Lead is unchanged: their team lead came with them.
  expect((await db.prepare('SELECT team_lead_id FROM users WHERE id = ?').get(rep.id)).team_lead_id).toBe(lead1.id);
  // The division's own unit cannot be removed "into the division".
  await expect(svc.submit(head, { changes: [{ kind: 'remove_team', channel_id: unit.id, to_division: true }] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
});

test('a team is renamed; the division unit keeps its name', async () => {
  await requestAndApprove([{ kind: 'rename_team', channel_id: beta, name: 'Bravo' }]);
  expect((await db.prepare('SELECT name FROM sales_channels WHERE id = ?').get(beta)).name).toBe(`${D} · Bravo`);
  const unit = await byName(D);
  await expect(svc.submit(head, { changes: [{ kind: 'rename_team', channel_id: unit.id, name: 'X' }] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
});

test('Admin changes any team, applied at once; a Head removing into a team not theirs is refused', async () => {
  await expect(svc.submit(head, { changes: [{ kind: 'remove_team', channel_id: beta, move_to_channel_id: other }] })).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
  const done = await svc.submit(admin, { changes: [{ kind: 'remove_team', channel_id: beta, move_to_channel_id: other }] });
  expect(done.status).toBe('approved');
  expect(await db.prepare('SELECT id FROM sales_channels WHERE id = ?').get(beta)).toBeUndefined();
  // Admin's request that does not fit is refused and not left waiting.
  const before = await svc.pendingCount();
  await expect(svc.submit(admin, { changes: [{ kind: 'move_lead', manager_id: m1, to_channel_id: (await byName(D)).id }] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(await svc.pendingCount()).toBe(before);
});

test('a Head removes their whole division into a new division made in the same request; nobody is left without a team', async () => {
  // The Head's division D now has its own unit (people from Alpha) and Gamma.
  const N = `N${String(stamp).slice(-6)}`;
  const changes = [
    { kind: 'add_team', division: N, name: 'Main', ref: 'new:main' },
    { kind: 'remove_division', division: D, move_to_channel_id: 'new:main' },
  ];
  const before = (await db.prepare('SELECT COUNT(*) AS n FROM sales_channels').get()).n;
  const req = await svc.submit(head, { note: 'D becomes N', changes });
  // Tried in full and rolled back: nothing changed yet.
  expect((await db.prepare('SELECT COUNT(*) AS n FROM sales_channels').get()).n).toBe(before);
  expect(req.changes[0]).toBe(`New team ${N} · Main (new division ${N}), headed by ${head.name}`);
  expect(req.changes[1]).toMatch(new RegExp(`^Remove division ${D} \(.*\); its 1 team lead and 2 people move to ${N} · Main$`));

  await svc.approve(admin, req.id);
  const main = await byName(`${N} · Main`);
  expect(main.head_user_id).toBe(head.id);
  expect((await db.prepare('SELECT COUNT(*) AS n FROM sales_channels WHERE name LIKE ?').get(`${D}%`)).n).toBe(0);
  expect((await db.prepare('SELECT channel_id FROM sales_managers WHERE id = ?').get(m1)).channel_id).toBe(main.id);
  const where = async (t) => (await db.prepare('SELECT m.channel_id FROM sales_territories t JOIN sales_managers m ON m.id = t.manager_id WHERE t.id = ?').get(t)).channel_id;
  expect(await where(t1)).toBe(main.id);
  expect(await where(tHead)).toBe(main.id);

  // A change naming a new team no earlier change makes is refused.
  await expect(svc.submit(head, { changes: [{ kind: 'move_lead', manager_id: m1, to_channel_id: 'new:nope' }] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  // A division with a team headed by someone else cannot be removed whole.
  await expect(svc.submit(head, { changes: [{ kind: 'remove_division', division: `X${D}`, move_to_channel_id: main.id }] })).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
});
