/**
 * Dec 4, 2026 — sign-in security: two-factor sign-in (authenticator app) and Admin's controls
 * (require 2FA, reset 2FA, temporary password that must be changed).
 * Every account made here uses the `sec-test-` email prefix and is removed in afterAll.
 */
const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../src/app');
const db = require('../src/db/database');
const totp = require('../src/services/totp');

const PREFIX = 'sec-test-';
let adminToken;
let seq = 0;

async function makeUser(extra = {}) {
  seq += 1;
  const email = `${PREFIX}${Date.now()}-${seq}@getmeds.ph`;
  await db.prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)')
    .run(`Sec Test ${seq}`, email, bcrypt.hashSync('first-pass-1', 4), 'medrep');
  const u = await db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  for (const [k, v] of Object.entries(extra)) await db.prepare(`UPDATE users SET ${k} = ? WHERE id = ?`).run(v, u.id);
  return { ...u, email };
}
const login = (email, password = 'first-pass-1') => request(app).post('/api/auth/login').send({ email, password });
const as = (token) => ({
  get: (url) => request(app).get(url).set('Authorization', `Bearer ${token}`),
  post: (url, body = {}) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body),
  patch: (url, body = {}) => request(app).patch(url).set('Authorization', `Bearer ${token}`).send(body)
});
/** A code for the secret, `offset` steps from now. */
const codeFor = (secret, offset = 0) => totp.codeAt(secret.replace(/\s/g, ''), totp.stepNow() + offset);

/** Turns 2FA on for a user through the API; returns the plain secret. */
async function enable(token) {
  const setup = await as(token).get('/api/auth/2fa/setup');
  expect(setup.status).toBe(200);
  expect(setup.body.data.qr).toMatch(/^data:image\/png;base64,/);
  const secret = setup.body.data.secret.replace(/\s/g, '');
  const on = await as(token).post('/api/auth/2fa/enable', { code: codeFor(secret) });
  expect(on.status).toBe(200);
  return secret;
}

beforeAll(async () => {
  adminToken = (await login('admin@getmeds.ph', 'demo123')).body.data.token;
});
afterAll(async () => {
  await db.prepare('DELETE FROM users WHERE email LIKE ?').run(`${PREFIX}%`);
});

test('TOTP matches RFC 6238 and refuses a used code', () => {
  const s = totp._base32Encode(Buffer.from('12345678901234567890'));
  expect(totp.codeAt(s, 1)).toBe('287082');
  expect(totp.codeAt(s, Math.floor(1111111109 / 30))).toBe('081804');
  const step = totp.stepNow();
  expect(totp.verify(s, totp.codeAt(s, step))).toBe(step);
  expect(totp.verify(s, totp.codeAt(s, step), { lastStep: step })).toBeNull();
  expect(totp.verify(s, '12345')).toBeNull();
  expect(totp.decrypt(totp.encrypt('SECRET'))).toBe('SECRET');
});

test('with 2FA on, the password alone is not a session; password + code is', async () => {
  const u = await makeUser();
  const token = (await login(u.email)).body.data.token;
  const secret = await enable(token);
  const stored = await db.prepare('SELECT totp_secret, totp_enabled FROM users WHERE id = ?').get(u.id);
  expect(Number(stored.totp_enabled)).toBe(1);
  expect(stored.totp_secret).not.toContain(secret); // encrypted

  const first = await login(u.email);
  expect(first.status).toBe(200);
  expect(first.body.data.mfa_required).toBe(true);
  expect(first.body.data.token).toBeUndefined();
  // The half-way ticket is not a session.
  expect((await as(first.body.data.mfa_token).get('/api/auth/me')).status).toBe(401);

  const wrong = await request(app).post('/api/auth/login/2fa').send({ mfa_token: first.body.data.mfa_token, code: '000000' });
  expect(wrong.status).toBe(401);
  expect(wrong.body.error.code).toBe('INVALID_CODE');

  const ok = await request(app).post('/api/auth/login/2fa').send({ mfa_token: first.body.data.mfa_token, code: codeFor(secret, 1) });
  expect(ok.status).toBe(200);
  const me = await as(ok.body.data.token).get('/api/auth/me');
  expect(me.status).toBe(200);
  expect(me.body.data.user.totp_enabled).toBe(true);

  // The same code cannot be used again.
  const again = await login(u.email);
  const replay = await request(app).post('/api/auth/login/2fa').send({ mfa_token: again.body.data.mfa_token, code: codeFor(secret, 1) });
  expect(replay.status).toBe(401);
});

test('5 wrong codes lock code entry', async () => {
  const u = await makeUser();
  await enable((await login(u.email)).body.data.token);
  const { mfa_token: t } = (await login(u.email)).body.data;
  let last;
  for (let i = 0; i < 5; i += 1) last = await request(app).post('/api/auth/login/2fa').send({ mfa_token: t, code: '000000' });
  expect(last.status).toBe(429);
  expect(last.body.error.code).toBe('MFA_LOCKED');
});

test('Admin requires 2FA: the user can do nothing else until it is set up, and cannot turn it off', async () => {
  const u = await makeUser();
  const res = await as(adminToken).patch(`/api/admin/users/${u.id}/require-2fa`, { required: true });
  expect(res.status).toBe(200);
  expect(res.body.data.user.totp_required).toBe(true);

  const s = await login(u.email);
  expect(s.body.data.user.totp_required).toBe(true);
  const token = s.body.data.token;
  const blocked = await as(token).get('/api/orders');
  expect(blocked.status).toBe(403);
  expect(blocked.body.error.code).toBe('MFA_SETUP_REQUIRED');
  expect((await as(token).get('/api/auth/me')).status).toBe(200);

  const secret = await enable(token);
  expect((await as(token).get('/api/orders')).status).not.toBe(403);
  const off = await as(token).post('/api/auth/2fa/disable', { password: 'first-pass-1', code: codeFor(secret, 1) });
  expect(off.status).toBe(403);
  expect(off.body.error.code).toBe('MFA_REQUIRED_BY_ADMIN');

  // The list shows it.
  const list = await as(adminToken).get('/api/admin/users');
  const row = list.body.data.find((x) => x.id === u.id);
  expect(row.totp_required).toBe(true);
  expect(row.totp_enabled).toBe(true);
});

test('Admin resets 2FA (lost phone): signed out, and signs in with the password again', async () => {
  const u = await makeUser();
  const token = (await login(u.email)).body.data.token;
  await enable(token);
  const r = await as(adminToken).post(`/api/admin/users/${u.id}/reset-2fa`);
  expect(r.status).toBe(200);
  expect(r.body.data.user.totp_enabled).toBe(false);
  const me = await as(token).get('/api/auth/me');
  expect(me.status).toBe(401);
  expect(me.body.error.code).toBe('SESSION_REVOKED');
  const s = await login(u.email);
  expect(s.body.data.token).toBeTruthy();
});

test('Admin temporary password: old sessions end, the user must change it, then is free', async () => {
  const u = await makeUser();
  const oldToken = (await login(u.email)).body.data.token;
  const r = await as(adminToken).post(`/api/admin/users/${u.id}/temp-password`, {});
  expect(r.status).toBe(200);
  const temp = r.body.data.password;
  expect(temp).toMatch(/^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/);
  expect((await as(oldToken).get('/api/auth/me')).status).toBe(401);
  expect((await login(u.email)).status).toBe(401); // the old password is gone

  const s = await login(u.email, temp);
  expect(s.body.data.user.must_change_password).toBe(true);
  const t = s.body.data.token;
  const blocked = await as(t).get('/api/orders');
  expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

  const ch = await as(t).patch('/api/auth/password', { current_password: temp, new_password: 'my-own-pass-9' });
  expect(ch.status).toBe(200);
  expect(ch.body.data.user.must_change_password).toBe(false);
  expect((await as(t).get('/api/auth/me')).status).toBe(401); // that token is replaced
  expect((await as(ch.body.data.token).get('/api/orders')).status).not.toBe(403);
});

test('Admin-only, typed password checked, own account refused', async () => {
  const u = await makeUser();
  const medrep = (await login('medrep@getmeds.ph', 'demo123')).body.data.token;
  expect((await as(medrep).post(`/api/admin/users/${u.id}/temp-password`)).status).toBe(403);
  const short = await as(adminToken).post(`/api/admin/users/${u.id}/temp-password`, { password: 'short' });
  expect(short.status).toBe(400);
  const admin = await db.prepare("SELECT id FROM users WHERE email = 'admin@getmeds.ph'").get();
  expect((await as(adminToken).post(`/api/admin/users/${admin.id}/temp-password`)).status).toBe(400);
});
