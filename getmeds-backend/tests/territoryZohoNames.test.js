/**
 * Dec 7, 2026 — territories follow Zoho's Salesperson names (services/zohoSalespersonSync.js).
 *
 * Zoho renamed "B&B | EAST AVE" to "RX | EAST AVE" (same Zoho id) before this app kept a copy of
 * Zoho's list, so the territory kept the old name and Sales Performance put its sales under "not on
 * the structure". The sync finds the id on the invoices carrying the old name and gives the
 * territory today's name, keeping the old one as its alias so earlier months still count.
 */
const db = require('../src/db/database');
const sync = require('../src/services/zohoSalespersonSync');

const stamp = Date.now();
const OLD = `TST | OLD ${stamp}`;
const NEW = `TST | NEW ${stamp}`;
const ZID = `T${stamp}`;
let ch, mgr, terr, terr2;

beforeAll(async () => {
  ch = (await db.prepare("INSERT INTO sales_channels (name, head_name, sort_order) VALUES (?, 'H', 99)").run(`ZN ${stamp}`)).lastInsertRowid;
  mgr = (await db.prepare("INSERT INTO sales_managers (channel_id, name, sort_order) VALUES (?, 'M', 1)").run(ch)).lastInsertRowid;
  terr = (await db.prepare('INSERT INTO sales_territories (manager_id, zoho_salesperson, person_label) VALUES (?, ?, ?)').run(mgr, OLD, 'TST | REP')).lastInsertRowid;
  const now = new Date().toISOString();
  await db.prepare('INSERT INTO zoho_salespersons (zoho_salesperson_id, name, is_active, first_seen_at, last_seen_at) VALUES (?, ?, 1, ?, ?)').run(ZID, NEW, now, now);
  await db.prepare("INSERT INTO zoho_invoices (invoice_id, date, salesperson_id, salesperson_name, total) VALUES (?, '2026-09-10', ?, ?, 100)").run(`I1-${stamp}`, ZID, OLD);
  await db.prepare("INSERT INTO zoho_invoices (invoice_id, date, salesperson_id, salesperson_name, total) VALUES (?, '2026-12-01', ?, ?, 200)").run(`I2-${stamp}`, ZID, NEW);
});

afterAll(async () => {
  await db.prepare('DELETE FROM zoho_invoices WHERE invoice_id LIKE ?').run(`%-${stamp}`);
  await db.prepare('DELETE FROM zoho_salespersons WHERE zoho_salesperson_id LIKE ?').run(`T${stamp}%`);
  await db.prepare('DELETE FROM sales_territories WHERE manager_id = ?').run(mgr);
  await db.prepare('DELETE FROM sales_managers WHERE id = ?').run(mgr);
  await db.prepare('DELETE FROM sales_channels WHERE id = ?').run(ch);
});

const row = (id) => db.prepare('SELECT zoho_salesperson, zoho_alias FROM sales_territories WHERE id = ?').get(id);

test('a territory under a name Zoho no longer uses takes the current one by Zoho id; the old one stays its alias', async () => {
  const preview = (await sync.syncTerritoryNames({ apply: false })).find((c) => c.territory_id === terr);
  expect(preview).toMatchObject({ from: OLD, to: NEW, zoho_salesperson_id: ZID, invoices: 1, status: 'would_rename' });
  expect((await row(terr)).zoho_salesperson).toBe(OLD);

  const done = (await sync.syncTerritoryNames({ apply: true })).find((c) => c.territory_id === terr);
  expect(done.status).toBe('renamed');
  expect(await row(terr)).toEqual({ zoho_salesperson: NEW, zoho_alias: OLD });
  // Nothing left to do for it.
  expect((await sync.syncTerritoryNames({ apply: false })).find((c) => c.territory_id === terr)).toBeUndefined();
});

test('a rename Zoho reports later reaches the territory too; a name another territory has is left alone', async () => {
  const NEXT = `TST | NEXT ${stamp}`;
  const moved = await sync.renameEverywhere(NEW, NEXT);
  expect(moved.territories).toBe(1);
  expect(await row(terr)).toEqual({ zoho_salesperson: NEXT, zoho_alias: NEW });

  terr2 = (await db.prepare('INSERT INTO sales_territories (manager_id, zoho_salesperson) VALUES (?, ?)').run(mgr, `TST | OTHER ${stamp}`)).lastInsertRowid;
  expect(await sync.renameTerritory(`TST | OTHER ${stamp}`, NEXT)).toBe('clash');
  expect((await row(terr2)).zoho_salesperson).toBe(`TST | OTHER ${stamp}`);
});
