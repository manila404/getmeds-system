/**
 * Dec 7, 2026 — each tagged client of a Marketing Activity against its own target and commitment
 * date (services/maClientTargets.js).
 *
 *   - sales count from the fund's release to the commitment date, less credit notes, drafts/voids out
 *   - each client counts up to its own target: a big buyer does not hide a client with no sales
 *   - a client tagged again while an earlier cycle is not reached → a warning; reached → none
 *   - alerts only when the commitment date passes (missed) or the target is reached, once each
 */
const db = require('../src/db/database');
const targets = require('../src/services/maClientTargets');
const ma = require('../src/services/marketingActivityService');

const stamp = Date.now();
const ZA = `ZA${stamp}`;
const ZB = `ZB${stamp}`;
let rep, cA, cB, cC, ma1, ma2;

// Dec 11, 2026: these tests' own Department, with no grace period (the grace tests set their own).
const DEPT = `CT${stamp}`;
const GRACE_DEPT = `CTG${stamp}`;
async function insertMa(fields) {
  const n = (await db.prepare('SELECT COALESCE(MAX(ma_number), 0) + 1 AS n FROM ma_requests').get()).n;
  const r = await db.prepare(
    `INSERT INTO ma_requests (ma_number, status, requester_id, department, activity_types, title, purpose, description, target_client, target_location,
       start_date, end_date, total_requested, advance_posted_at, target_customers)
     VALUES (?, ?, ?, ?, '["Dinner"]', ?, 'p', 'd', 'c', 'l', '2026-11-01', '2026-11-02', ?, ?, ?)`
  ).run(n, fields.status, rep, fields.department || DEPT, `CT ${stamp}`, fields.fund, fields.released || null, JSON.stringify(fields.tags));
  return r.lastInsertRowid;
}
const inv = (id, zid, date, total, status = 'paid', sp = null) => db.prepare(
  'INSERT INTO zoho_invoices (invoice_id, date, customer_id, status, total, salesperson_name) VALUES (?, ?, ?, ?, ?, ?)'
).run(`${id}-${stamp}`, date, zid, status, total, sp);

beforeAll(async () => {
  await db.prepare('INSERT INTO ma_department_settings (department, commitment_months, grace_days, updated_at) VALUES (?, 3, 0, ?)').run(DEPT, new Date().toISOString());
  rep = (await db.prepare("INSERT INTO users (name, email, password_hash, role, approval_status) VALUES (?, ?, 'x', 'medrep', 'approved')")
    .run(`CT rep ${stamp}`, `ct-${stamp}@getmeds.ph`)).lastInsertRowid;
  cA = (await db.prepare("INSERT INTO customers (name, type, category, zoho_contact_id) VALUES (?, 'credit', 'hospital', ?)").run(`CT Big Hospital ${stamp}`, ZA)).lastInsertRowid;
  cB = (await db.prepare("INSERT INTO customers (name, type, category, zoho_contact_id) VALUES (?, 'credit', 'doctor', ?)").run(`CT Quiet Doctor ${stamp}`, ZB)).lastInsertRowid;
  cC = (await db.prepare("INSERT INTO customers (name, type, category) VALUES (?, 'credit', 'hospital')").run(`CT No Zoho ${stamp}`)).lastInsertRowid;
  // Released Nov 3 (Manila); fund 30,000 → expected 300,000.
  ma1 = await insertMa({
    status: 'closed', fund: 30000, released: '2026-11-03T02:00:00.000Z',
    tags: [
      { customer_id: cA, name: 'A', category: 'hospital', target_amount: '200000.00', commitment_date: '2026-11-30' },
      { customer_id: cB, name: 'B', category: 'doctor', target_amount: '80000.00', commitment_date: '2026-11-30' },
      { customer_id: cC, name: 'C', category: 'hospital', target_amount: '20000.00', commitment_date: '2027-01-31' }
    ]
  });
  await inv('before', ZA, '2026-11-01', 999999);    // before the release: not counted
  await inv('a1', ZA, '2026-11-10', 400000, 'paid', `CT | REP ${stamp}`);
  await inv('a3', ZA, '2026-11-11', 50000, 'paid', `CT | OTHER ${stamp}`); // after A reached its target: left for A's next MKTG
  await db.prepare('UPDATE zoho_invoices SET invoice_number = ?, reference_number = ? WHERE invoice_id = ?').run(`INV-A1-${stamp}`, `SO-A1-${stamp}`, `a1-${stamp}`);
  await inv('a2', ZA, '2026-11-20', 50000, 'void');  // void: not counted
  await db.prepare('INSERT INTO user_salespersons (user_id, salesperson, is_primary) VALUES (?, ?, 1)').run(rep, `CT | REP ${stamp}`);
  await db.prepare("INSERT INTO zoho_invoices (invoice_id, date, customer_id, status, total, salesperson_name) VALUES (?, '2026-11-11', ?, 'paid', 0, ?)").run(`zero-${stamp}`, ZB, `CT | REP ${stamp}`);
  await inv('b1', ZB, '2026-11-12', 30000);
  await inv('b2', ZB, '2026-12-02', 90000);          // after B's commitment date: not counted
  await db.prepare("INSERT INTO zoho_credit_notes (creditnote_id, date, customer_id, status, total) VALUES (?, '2026-11-15', ?, 'open', 5000)").run(`cn-${stamp}`, ZB);
});

afterAll(async () => {
  await db.prepare('DELETE FROM ma_department_settings WHERE department IN (?, ?)').run(DEPT, GRACE_DEPT);
  await db.prepare('DELETE FROM ma_requests WHERE requester_id = ?').run(rep);
  await db.prepare('DELETE FROM zoho_invoices WHERE invoice_id LIKE ?').run(`%-${stamp}`);
  await db.prepare('DELETE FROM zoho_credit_notes WHERE creditnote_id LIKE ?').run(`%-${stamp}`);
  await db.prepare('DELETE FROM notifications WHERE recipient_id = ?').run(rep);
  await db.prepare('DELETE FROM customers WHERE id = ANY(?)').run([[cA, cB, cC]]);
  await db.prepare('DELETE FROM user_salespersons WHERE user_id = ?').run(rep);
  await db.prepare('DELETE FROM users WHERE id = ?').run(rep);
});

test('the amounts must add up to fund × 10, each with a commitment date on or after the start', async () => {
  const ctx = { fund: 30000, start_date: '2026-11-01', end_date: '2026-11-02' };
  const ok = await targets.parse([{ customer_id: cA, target_amount: '250,000', commitment_date: '2027-01-31' }, { customer_id: cB, target_amount: 50000, commitment_date: '2027-01-31' }], ctx);
  expect(ok.map((t) => t.target_amount)).toEqual(['250000.00', '50000.00']);
  await expect(targets.parse([{ customer_id: cA, target_amount: '250000', commitment_date: '2027-01-31' }], ctx)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  // A fund set from the clients' total ÷ 10 (rounded up): 100.05 → fund 10.01 → expected 100.10, close enough.
  expect(await targets.parse([{ customer_id: cA, target_amount: '100.05', commitment_date: '2027-01-31' }], { ...ctx, fund: 10.01 })).toHaveLength(1);
  await expect(targets.parse([{ customer_id: cA, target_amount: '100.00', commitment_date: '2027-01-31' }], { ...ctx, fund: 10.01 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  // The commitment date is the end date + 3 months, whatever is sent; the last day of a short month.
  expect(ok.map((t) => t.commitment_date)).toEqual(['2027-02-02', '2027-02-02']);
  expect(targets.addMonths('2026-11-30', 3)).toBe('2027-02-28');
  // No amounts sent: split evenly; one client takes it all.
  expect((await targets.parse([{ customer_id: cA }], ctx)).map((t) => t.target_amount)).toEqual(['300000.00']);
  expect((await targets.parse([cA, cB, cC], { ...ctx, fund: 10000 })).map((t) => t.target_amount)).toEqual(['33333.33', '33333.33', '33333.34']);
  // Some amounts but not all: still asked for.
  await expect(targets.parse([{ customer_id: cA, target_amount: '100' }, { customer_id: cB }], ctx)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(targets.addMonths('2026-12-31', 2)).toBe('2027-02-28');
});

test('a fund changed on approval scales each client to the new expected return, in the same shares', () => {
  const out = targets.rescale([{ customer_id: 1, target_amount: '100000.00' }, { customer_id: 2, target_amount: '80000.00' }], 5000);
  expect(out.map((t) => t.target_amount)).toEqual(['27777.77', '22222.23']);
});

test('each client against its own target, from the release to its commitment date', async () => {
  const ma = await db.prepare('SELECT * FROM ma_requests WHERE id = ?').get(ma1);
  await targets.tieAll({ today: '2026-12-07' });
  const { rows, summary } = await targets.progress(ma, { today: '2026-12-07' });
  const by = Object.fromEntries(rows.map((r) => [r.customer_id, r]));
  // A: the 400,000 invoice fills its 200,000 target; with no other MKTG open for A, the rest (and the
  // 50,000 after it) is beyond its target.
  expect(by[cA]).toMatchObject({ status: 'reached', achieved: '200000.00', counted: '200000.00', invoices: 1, window_from: '2026-11-03', window_to: '2026-11-30',
    carried_in: '0.00', beyond_target: '250000.00' });
  expect(by[cA].docs).toEqual([{
    type: 'invoice', number: `INV-A1-${stamp}`, reference: `SO-A1-${stamp}`, getmeds_order_id: null, order_id: null,
    date: '2026-11-10', salesperson: `CT | REP ${stamp}`, amount: '200000.00', document_total: '400000.00', carried: false, counted: true
  }]);
  expect(by[cB]).toMatchObject({ status: 'missed', invoiced: '30000.00', credited: '5000.00', achieved: '25000.00', remaining: '55000.00' });
  expect(by[cA]).toMatchObject({ by_requester: '200000.00', by_others: '0.00' });
  // B: its credit note (no reference) comes off this cycle; a ₱0 invoice counts for nothing.
  expect(by[cB].docs.map((d) => d.type).sort()).toEqual(['credit_note', 'invoice']);
  expect(by[cC]).toMatchObject({ status: 'not_linked', zoho_linked: false });
  // The big buyer counts only up to its own 200,000: 200,000 + 25,000, not 475,000.
  expect(summary).toMatchObject({ reached: 1, missed: 1, not_linked: 1, counted_total: '225000.00', expected_return: '300000.00' });
});

test('tagging a client again warns while its earlier cycle is not reached; a reached one does not', async () => {
  const w = await targets.openCycles([cA, cB]);
  expect(w[cA]).toBeUndefined();
  expect(w[cB].map((x) => [x.ma_id, x.status])).toEqual([[ma1, 'missed']]);

  // A second MKTG for B, not released yet: B's earlier missed cycle shows on it.
  ma2 = await insertMa({ status: 'pending_approval', fund: 10000, tags: [{ customer_id: cB, name: 'B', category: 'doctor', target_amount: '100000.00', commitment_date: '2027-03-31' }] });
  const onMa2 = await targets.openCycles([cB], { excludeMaId: ma2, beforeMaId: ma2 });
  expect(onMa2[cB].map((x) => x.ma_id)).toEqual([ma1]);
  // A third request for B now sees both open cycles.
  expect((await targets.openCycles([cB]))[cB].map((x) => x.ma_id)).toEqual([ma1, ma2]);
});

test("the tracker names the requester's team (null when not placed)", async () => {
  const ma = await db.prepare('SELECT m.*, u.name AS requester_name FROM ma_requests m JOIN users u ON u.id = m.requester_id WHERE m.id = ?').get(ma1);
  const rows = await targets.tracker([ma], { today: '2026-12-07' });
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({ ma_id: ma1, requester: `CT rep ${stamp}`, division: null, team: null });
});

test('alerts go once: reached to the requester, missed to the requester and approvers', async () => {
  const told = [];
  const tell = async (ma, ids, subject) => { told.push([ma.id, ids, subject]); };
  await targets.runAlerts(tell, new Date('2026-12-07T04:00:00Z'));
  const mine = told.filter((t) => t[0] === ma1);
  expect(mine.map((t) => t[2]).sort()).toEqual([
    `${'MKTG-'}${String((await db.prepare('SELECT ma_number FROM ma_requests WHERE id = ?').get(ma1)).ma_number).padStart(4, '0')}: B missed its commitment date`,
    `${'MKTG-'}${String((await db.prepare('SELECT ma_number FROM ma_requests WHERE id = ?').get(ma1)).ma_number).padStart(4, '0')}: A reached its target`
  ].sort());
  expect(mine.every((t) => t[1].includes(rep))).toBe(true);
  told.length = 0;
  await targets.runAlerts(tell, new Date('2026-12-08T04:00:00Z'));
  expect(told.filter((t) => t[0] === ma1)).toEqual([]);
});

test('overlapping MKTGs: the first released fills first, and the balance of the same invoice goes to the next', async () => {
  const ma3 = await insertMa({
    status: 'advance_posted', fund: 4000, released: '2026-11-05T02:00:00.000Z',
    tags: [{ customer_id: cA, name: 'A', category: 'hospital', target_amount: '40000.00', commitment_date: '2026-11-30' }]
  });
  await targets.tieAll({ today: '2026-12-07' });
  const ma = await db.prepare('SELECT * FROM ma_requests WHERE id = ?').get(ma3);
  const [row] = (await targets.progress(ma, { today: '2026-12-07' })).rows;
  // a1 (₱400,000, Nov 10): ma1 (released Nov 3) takes its 200,000, the balance fills ma3's 40,000.
  expect(row).toMatchObject({ status: 'reached', achieved: '40000.00', carried_in: '40000.00', by_requester: '40000.00' });
  expect(row.docs).toEqual([expect.objectContaining({ number: `INV-A1-${stamp}`, amount: '40000.00', document_total: '400000.00', carried: true })]);
  const parts = await db.prepare('SELECT ma_id, amount FROM ma_target_allocations WHERE doc_id = ? ORDER BY ma_id').all(`a1-${stamp}`);
  expect(parts.map((r) => [r.ma_id, Number(r.amount)])).toEqual([[ma1, 200000], [ma3, 40000]]);
  // ma1 is unchanged by the newer MKTG; what is left over shows on the last one open.
  const first = (await targets.progress(await db.prepare('SELECT * FROM ma_requests WHERE id = ?').get(ma1), { today: '2026-12-07' })).rows.find((r) => r.customer_id === cA);
  expect(first).toMatchObject({ achieved: '200000.00', beyond_target: '0.00' });
  expect(row.beyond_target).toBe('210000.00'); // 160,000 left of a1 + a3's 50,000
});

test('a credit note takes back from the MKTG that counted its invoice, and a later invoice fills the room again', async () => {
  const ZD = `ZD${stamp}`;
  const cD = (await db.prepare("INSERT INTO customers (name, type, category, zoho_contact_id) VALUES (?, 'credit', 'hospital', ?)").run(`CT D ${stamp}`, ZD)).lastInsertRowid;
  try {
    const m1 = await insertMa({ status: 'advance_posted', fund: 1000, released: '2026-11-01T02:00:00.000Z',
      tags: [{ customer_id: cD, name: 'D', category: 'hospital', target_amount: '10000.00', commitment_date: '2026-11-30' }] });
    const m2 = await insertMa({ status: 'advance_posted', fund: 1000, released: '2026-11-02T02:00:00.000Z',
      tags: [{ customer_id: cD, name: 'D', category: 'hospital', target_amount: '10000.00', commitment_date: '2026-11-30' }] });
    await inv('d1', ZD, '2026-11-05', 15000);
    await db.prepare('UPDATE zoho_invoices SET invoice_number = ? WHERE invoice_id = ?').run(`INV-D1-${stamp}`, `d1-${stamp}`);
    await db.prepare("INSERT INTO zoho_credit_notes (creditnote_id, date, customer_id, status, total, reference_number) VALUES (?, '2026-11-06', ?, 'open', 6000, ?)").run(`cnd-${stamp}`, ZD, `INV-D1-${stamp}`);
    await inv('d2', ZD, '2026-11-07', 4000);
    await targets.tieAll({ today: '2026-12-07' });
    const at = async (id) => (await targets.progress(await db.prepare('SELECT * FROM ma_requests WHERE id = ?').get(id), { today: '2026-12-07' })).rows[0];
    // d1 15,000 → m1 10,000 + m2 5,000; the 6,000 credit note comes off m2 first (5,000) then m1 (1,000);
    // d2 4,000 then refills m1 (1,000) and m2 (3,000).
    expect((await at(m1)).achieved).toBe('10000.00');
    expect((await at(m2)).achieved).toBe('3000.00');
  } finally {
    await db.prepare('DELETE FROM customers WHERE id = ?').run(cD);
  }
});

describe('grace period and counting dates (Dec 11, 2026)', () => {
  const ZG = `ZG${stamp}`;
  let cG, g1, g2;
  const admin = { id: 0, role: 'admin', name: 'CT Admin' };
  const at = async (id, today) => (await targets.progress(await db.prepare('SELECT * FROM ma_requests WHERE id = ?').get(id), { today })).rows[0];

  beforeAll(async () => {
    admin.id = (await db.prepare("SELECT id FROM users WHERE email = 'admin@getmeds.ph'").get()).id;
    await targets.setCommitmentMonths(admin, { department: GRACE_DEPT, months: 3, grace_days: 10 });
    cG = (await db.prepare("INSERT INTO customers (name, type, category, zoho_contact_id) VALUES (?, 'credit', 'hospital', ?)").run(`CT G ${stamp}`, ZG)).lastInsertRowid;
    // g1: commitment Nov 20 (+10 days grace → Nov 30). g2: released later, commitment in March.
    g1 = await insertMa({ department: GRACE_DEPT, status: 'advance_posted', fund: 1000, released: '2026-11-01T02:00:00.000Z',
      tags: [{ customer_id: cG, name: 'G', category: 'hospital', target_amount: '10000.00', commitment_date: '2026-11-20' }] });
    g2 = await insertMa({ department: GRACE_DEPT, status: 'advance_posted', fund: 1000, released: '2026-11-15T02:00:00.000Z',
      tags: [{ customer_id: cG, name: 'G', category: 'hospital', target_amount: '10000.00', commitment_date: '2027-03-01' }] });
    await inv('g-a', ZG, '2026-11-10', 4000);
  });
  afterAll(async () => { await db.prepare('DELETE FROM customers WHERE id = ?').run(cG); });

  test('the grace days come from the Department settings (default 30)', async () => {
    const s = await targets.commitmentSettings();
    expect(s.grace_departments[GRACE_DEPT]).toBe(10);
    expect(s.default_grace_days).toBeGreaterThanOrEqual(0);
    await expect(targets.setCommitmentMonths(admin, { department: GRACE_DEPT, grace_days: 400 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  test('after the commitment date it is "in grace", and keeps first claim on new invoices over a later MKTG', async () => {
    await targets.tieAll({ today: '2026-11-25' });
    expect(await at(g1, '2026-11-25')).toMatchObject({ status: 'grace', achieved: '4000.00', window_end: '2026-11-30', days_left: 5 });
    await inv('g-b', ZG, '2026-11-26', 9000); // in g1's grace: g1 takes 6,000 first, the balance 3,000 goes to g2
    await targets.tieAll({ today: '2026-11-28' });
    expect(await at(g1, '2026-11-28')).toMatchObject({ status: 'reached', achieved: '10000.00' });
    expect(await at(g2, '2026-11-28')).toMatchObject({ status: 'in_progress', achieved: '3000.00', carried_in: '3000.00' });
  });

  test('after the grace period it is final: missed, and later invoices go to the next MKTG', async () => {
    await db.prepare('DELETE FROM zoho_invoices WHERE invoice_id = ?').run(`g-b-${stamp}`);
    await inv('g-c', ZG, '2026-12-03', 5000); // after Nov 30
    await targets.tieAll({ today: '2026-12-05' });
    expect(await at(g1, '2026-12-05')).toMatchObject({ status: 'missed', achieved: '4000.00' });
    expect(await at(g2, '2026-12-05')).toMatchObject({ achieved: '5000.00' });
  });

  test('the Head / Management / Admin can set the counting dates, with a reason; the requester cannot', async () => {
    const medrep = await db.prepare('SELECT id, name, role FROM users WHERE id = ?').get(rep);
    await expect(ma.setTargetRange(medrep, g1, cG, { count_until: '2026-12-10', note: 'x' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(ma.setTargetRange(admin, g1, cG, { count_until: '2026-12-10' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(ma.setTargetRange(admin, g1, cG, { count_from: '2026-12-10', count_until: '2026-12-01', note: 'x' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await ma.setTargetRange(admin, g1, cG, { count_until: '2026-12-10', note: 'The hospital pays end of month.' });
    await targets.tieAll({ today: '2026-12-05' });
    // g1 counts again until Dec 10, first: the Dec 3 invoice fills it (4,000 + 5,000 = 9,000), g2 gets nothing of it.
    const r = await at(g1, '2026-12-05');
    expect(r).toMatchObject({ status: 'grace', achieved: '9000.00', window_end: '2026-12-10' });
    expect(r.custom_range).toMatchObject({ until: '2026-12-10', note: 'The hospital pays end of month.' });
    expect((await at(g2, '2026-12-05')).achieved).toBe('0.00');
    const ev = await db.prepare("SELECT note FROM ma_events WHERE ma_id = ? AND action = 'target_range_changed'").get(g1);
    expect(ev.note).toMatch(/Invoices counted for G: the release to 2026-12-10 \(was the release to the commitment date \+ grace\)\. Why: The hospital pays end of month\./);
    // Back to the default: blank dates.
    await ma.setTargetRange(admin, g1, cG, { note: 'Back to normal' });
    const tag = JSON.parse((await db.prepare('SELECT target_customers FROM ma_requests WHERE id = ?').get(g1)).target_customers)[0];
    expect(tag.count_until).toBeUndefined();
  });

  test('re-tagging keeps the counting dates set by hand', () => {
    const kept = targets.keepRanges([{ customer_id: 1, target_amount: '5.00' }], [{ customer_id: 1, count_until: '2027-01-01', range_note: 'n' }]);
    expect(kept[0]).toMatchObject({ target_amount: '5.00', count_until: '2027-01-01', range_note: 'n' });
  });
});

test("the basis behind a client's figure: its invoices with what counted here, elsewhere, or why not", async () => {
  const admin = { ...(await db.prepare("SELECT id, name FROM users WHERE email = 'admin@getmeds.ph'").get()), role: 'admin' };
  await targets.tieAll({ today: '2026-12-07' });
  const act = await ma.clientActivity(admin, ma1, cA);
  const by = Object.fromEntries(act.invoices.map((i) => [i.invoice_number || i.total, i]));
  expect(by[`INV-A1-${stamp}`]).toMatchObject({ counted_here: '200000.00', date: '2026-11-10', total: '400000.00' });
  const before = act.invoices.find((i) => i.total === '999999.00');
  expect(before.why).toMatch(/^Before counting started/);
  const voided = act.invoices.find((i) => i.status === 'void');
  expect(voided.why).toMatch(/^Void/);
  expect(act.counting).toMatchObject({ from: '2026-11-03' });
});
