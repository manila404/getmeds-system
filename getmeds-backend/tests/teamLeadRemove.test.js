/**
 * Dec 5, 2026 — removing a team lead who still has people under them.
 *
 * It used to stop at "Move or delete this manager's territories first." with no way to do that
 * from the same place. Now Remove can name another team lead (move_to): everyone moves there,
 * then the lead is removed. Without move_to it still refuses, and says how many people are left.
 */
const db = require('../src/db/database');
const svc = require('../src/services/salesStructureService');

const stamp = Date.now();
let channelId, leadA, leadB;

beforeAll(async () => {
  const ch = await svc.saveChannel(null, { name: `TLR ${stamp}`, head_name: 'Head' }, null);
  channelId = ch.id;
  leadA = (await svc.saveManager(null, { channel_id: channelId, name: `Lead A ${stamp}` }, null)).id;
  leadB = (await svc.saveManager(null, { channel_id: channelId, name: `Lead B ${stamp}` }, null)).id;
  for (const n of [1, 2]) {
    const t = await svc.saveTerritory(null, { manager_id: leadA, zoho_salesperson: `TLR | ${stamp} ${n}` }, null);
    expect(t.error).toBeUndefined();
  }
});

afterAll(async () => {
  await db.prepare('DELETE FROM sales_territories WHERE manager_id IN (SELECT id FROM sales_managers WHERE channel_id = ?)').run(channelId);
  await db.prepare('DELETE FROM sales_managers WHERE channel_id = ?').run(channelId);
  await db.prepare('DELETE FROM sales_channels WHERE id = ?').run(channelId);
});

const countUnder = async (id) => Number((await db.prepare('SELECT COUNT(*) AS n FROM sales_territories WHERE manager_id = ?').get(id)).n);

test('without move_to it refuses, and says how many people are left', async () => {
  const out = await svc.deleteManager(leadA);
  expect(out.error.code).toBe('HAS_TERRITORIES');
  expect(out.error.message).toMatch(/2 people/);
  expect(await countUnder(leadA)).toBe(2);
});

test('move_to must be another existing team lead', async () => {
  expect((await svc.deleteManager(leadA, { moveTo: leadA })).error.code).toBe('VALIDATION_ERROR');
  expect((await svc.deleteManager(leadA, { moveTo: 999999999 })).error.code).toBe('VALIDATION_ERROR');
  expect(await countUnder(leadA)).toBe(2);
});

test('with move_to everyone moves there, then the lead is removed', async () => {
  const out = await svc.deleteManager(leadA, { moveTo: String(leadB) });
  expect(out.error).toBeUndefined();
  expect(out.moved).toBe(2);
  expect(await countUnder(leadB)).toBe(2);
  expect(await db.prepare('SELECT id FROM sales_managers WHERE id = ?').get(leadA)).toBeFalsy();
});

test('a lead with nobody under them is removed without move_to', async () => {
  const lone = (await svc.saveManager(null, { channel_id: channelId, name: `Lone ${stamp}` }, null)).id;
  const out = await svc.deleteManager(lone);
  expect(out.error).toBeUndefined();
  expect(out.moved).toBe(0);
});
