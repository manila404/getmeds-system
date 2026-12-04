/**
 * Error log (Dec 4, 2026): an unexpected error shows the user a plain sentence and a reference; the real
 * problem is saved for Admin, with secrets masked; Admin can find, read and resolve it. Expected errors
 * (below 500) are untouched.
 */
const request = require('supertest');
const express = require('express');
const app = require('../src/app');
const db = require('../src/db/database');
const errorHandler = require('../src/middleware/errorHandler');
const errorLog = require('../src/services/errorLogService');

async function loginAs(email) {
  const res = await request(app).post('/api/auth/login').send({ email, password: 'demo123' });
  if (res.status !== 200) throw new Error(`Login failed for ${email}`);
  return res.body.data.token;
}
const auth = (t) => ({ Authorization: `Bearer ${t}` });

/** A tiny app whose routes throw, behind the real error handler. */
function throwingApp(user) {
  const a = express();
  a.use((req, _res, next) => { req.user = user; next(); });
  a.get('/boom', () => {
    throw new Error('connect ECONNREFUSED postgres://admin:hunter2@db.internal:5432/app password=hunter2 Bearer abc.def.ghi');
  });
  a.get('/ma-approvals/:token', () => { throw Object.assign(new Error('relation "x" does not exist'), { code: '42P01' }); });
  a.get('/zoho', () => { throw Object.assign(new Error('Zoho Books refused'), { status: 502, code: 'ZOHO_SCOPE_MISSING' }); });
  a.get('/expected', () => { throw Object.assign(new Error('Choose a department from the list.'), { status: 400, code: 'VALIDATION_ERROR' }); });
  a.use(errorHandler);
  return a;
}

describe('error log', () => {
  let admin, medrep, adminUser;

  beforeAll(async () => {
    [admin, medrep] = await Promise.all([loginAs('admin@getmeds.ph'), loginAs('medrep@getmeds.ph')]);
    adminUser = await db.prepare("SELECT id, name, email, role FROM users WHERE email = 'medrep@getmeds.ph'").get();
  });
  afterAll(async () => { await db.prepare('DELETE FROM error_logs').run(); });

  it('the user sees a plain sentence and a reference — nothing technical', async () => {
    const res = await request(throwingApp(adminUser)).get('/boom?token=secret123');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(res.body.error.ref).toMatch(/^ERR-[2-9A-HJ-NP-Z]{6}$/);
    expect(res.body.error.message).toBe(`Something went wrong on our side. Please try again. If it keeps happening, give your Admin this reference: ${res.body.error.ref}.`);
    expect(JSON.stringify(res.body)).not.toMatch(/ECONN|postgres|hunter2|stack/i);
  });

  it('Admin finds the real problem under that reference, with secrets masked and who it happened to', async () => {
    const res = await request(throwingApp(adminUser)).get('/boom?token=secret123');
    const ref = res.body.error.ref;
    const row = (await request(app).get(`/api/admin/error-logs/${ref.toLowerCase()}`).set(auth(admin))).body.data;
    expect(row.ref).toBe(ref);
    expect(row).toEqual(expect.objectContaining({ method: 'GET', path: '/boom', status: 500, user_email: 'medrep@getmeds.ph', user_role: 'medrep' }));
    expect(row.message).toMatch(/ECONNREFUSED/);          // the real problem is there…
    expect(row.message).not.toMatch(/hunter2/);           // …but not the secrets
    expect(row.message).toMatch(/postgres:\/\/admin:\*\*\*\*@/);
    expect(row.message).toMatch(/password=\*\*\*\*/);
    expect(row.message).toMatch(/Bearer \*\*\*\*/);
    expect(row.stack).toMatch(/Error: connect ECONNREFUSED/);
    expect(row.path).not.toMatch(/secret123/);            // query strings are never stored
  });

  it('one-time tokens in a path are masked; database codes are not shown to the user', async () => {
    const res = await request(throwingApp(null)).get('/ma-approvals/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
    expect(res.body.error.code).toBe('INTERNAL_ERROR'); // not '42P01'
    const row = await errorLog.get(res.body.error.ref);
    expect(row.path).toBe('/ma-approvals/****');
    expect(row.code).toBe('42P01');
    expect(row.user_id).toBeNull();
  });

  it('a 5xx with an app code keeps the code (the screen may react to it), still with a plain message', async () => {
    const res = await request(throwingApp(adminUser)).get('/zoho');
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('ZOHO_SCOPE_MISSING');
    expect(res.body.error.message).toMatch(/^Something went wrong on our side/);
  });

  it('expected errors (below 500) are passed through as before and not logged', async () => {
    const before = Number((await db.prepare('SELECT COUNT(*) AS n FROM error_logs').get()).n);
    const res = await request(throwingApp(adminUser)).get('/expected');
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual(expect.objectContaining({ code: 'VALIDATION_ERROR', message: 'Choose a department from the list.' }));
    expect(Number((await db.prepare('SELECT COUNT(*) AS n FROM error_logs').get()).n)).toBe(before);
  });

  it('Admin lists, searches, resolves and reopens; nobody else can', async () => {
    const ref = (await request(throwingApp(adminUser)).get('/boom')).body.error.ref;
    expect((await request(app).get('/api/admin/error-logs').set(auth(medrep))).status).toBe(403);

    let list = (await request(app).get('/api/admin/error-logs').set(auth(admin))).body.data;
    expect(list.errors.some((e) => e.ref === ref)).toBe(true);
    expect(list.counts.open).toBeGreaterThan(0);
    const found = (await request(app).get(`/api/admin/error-logs?q=${ref.slice(4)}`).set(auth(admin))).body.data;
    expect(found.errors.map((e) => e.ref)).toEqual([ref]);

    const done = await request(app).post(`/api/admin/error-logs/${ref}/resolve`).set(auth(admin)).send({ note: 'Database restarted' });
    expect(done.body.data).toEqual(expect.objectContaining({ resolution_note: 'Database restarted', resolved_by_name: 'Admin User' }));
    list = (await request(app).get('/api/admin/error-logs?state=open').set(auth(admin))).body.data;
    expect(list.errors.some((e) => e.ref === ref)).toBe(false);
    list = (await request(app).get('/api/admin/error-logs?state=resolved').set(auth(admin))).body.data;
    expect(list.errors.some((e) => e.ref === ref)).toBe(true);

    const again = await request(app).post(`/api/admin/error-logs/${ref}/reopen`).set(auth(admin));
    expect(again.body.data.resolved_at).toBeNull();
    expect((await request(app).get('/api/admin/error-logs/ERR-NOPE22').set(auth(admin))).status).toBe(404);
  });

  it('still answers with a reference when the error log itself cannot be saved', async () => {
    const spy = jest.spyOn(db, 'prepare').mockImplementation(() => { throw new Error('database is down'); });
    const ref = await errorLog.record(new Error('x'), { method: 'GET', originalUrl: '/x', headers: {} });
    spy.mockRestore();
    expect(ref).toMatch(/^ERR-/);
  });
});
