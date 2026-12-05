'use strict';

/**
 * Admin > User Management: sign-in security of an account (Dec 4, 2026).
 *
 *   PATCH /api/admin/users/:id/require-2fa   { required }      must use 2FA (set up at next sign-in)
 *   POST  /api/admin/users/require-2fa-role  { role, required } the same for every active account of a role
 *   POST  /api/admin/users/:id/reset-2fa                        lost phone: 2FA off (set up again if required)
 *   POST  /api/admin/users/:id/temp-password { password? }      a temporary password they must change
 *
 * A reset or temporary password signs the account out everywhere (users.token_version).
 */

const crypto = require('crypto');
const db = require('../db/database');
const bcrypt = require('bcryptjs');
const { clearUserCache } = require('../middleware/auth');
const { MIN_PASSWORD_LENGTH } = require('./auth.controller');
const { isValidRole } = require('../constants/roles');

const { hasColumn } = require('../services/schemaColumns');

const fail = (res, status, code, message) => res.status(status).json({ success: false, error: { code, message } });
const security = (id) => db.prepare(
  'SELECT id, name, email, role, totp_enabled, totp_required, must_change_password FROM users WHERE id = ?'
).get(id);
const shape = (u) => ({
  id: u.id,
  totp_enabled: Number(u.totp_enabled) === 1,
  totp_required: Number(u.totp_required) === 1,
  must_change_password: Number(u.must_change_password) === 1
});
const log = (req, what, u) => console.log(`[admin-security] ${req.user.email} ${what} for user ${u.id} (${u.email})`);

const notReady = (res) => fail(res, 503, 'MIGRATION_PENDING', 'Sign-in security is not set up on the database yet (run migrate:pg).');

/** A readable temporary password: no 0/O/1/l/I. */
function tempPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i += 1) out += chars[bytes[i] % chars.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8)}`;
}

exports.requireTwoFactor = async (req, res, next) => {
  try {
    if (!(await hasColumn('users', 'token_version'))) return notReady(res);
    const u = await security(Number(req.params.id));
    if (!u) return fail(res, 404, 'NOT_FOUND', 'User not found.');
    const on = req.body.required === true || req.body.required === 'true' || req.body.required === 1;
    await db.prepare('UPDATE users SET totp_required = ? WHERE id = ?').run(on ? 1 : 0, u.id);
    clearUserCache();
    log(req, on ? 'required 2FA' : 'stopped requiring 2FA', u);
    res.json({ success: true, data: { user: shape(await security(u.id)) } });
  } catch (err) { next(err); }
};

exports.requireTwoFactorForRole = async (req, res, next) => {
  try {
    if (!(await hasColumn('users', 'token_version'))) return notReady(res);
    const role = String(req.body.role || '');
    if (!isValidRole(role)) return fail(res, 400, 'VALIDATION_ERROR', 'Pick a role.');
    const on = req.body.required === true || req.body.required === 'true' || req.body.required === 1;
    const r = await db.prepare('UPDATE users SET totp_required = ? WHERE role = ? AND is_active = 1').run(on ? 1 : 0, role);
    clearUserCache();
    console.log(`[admin-security] ${req.user.email} ${on ? 'required' : 'stopped requiring'} 2FA for role ${role}`);
    res.json({ success: true, data: { updated: r.changes ?? r.rowCount ?? null } });
  } catch (err) { next(err); }
};

exports.resetTwoFactor = async (req, res, next) => {
  try {
    if (!(await hasColumn('users', 'token_version'))) return notReady(res);
    const u = await security(Number(req.params.id));
    if (!u) return fail(res, 404, 'NOT_FOUND', 'User not found.');
    await db.prepare(
      `UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL,
              mfa_failed = 0, mfa_locked_until = NULL, token_version = token_version + 1 WHERE id = ?`
    ).run(u.id);
    clearUserCache();
    log(req, 'reset 2FA', u);
    res.json({ success: true, data: { user: shape(await security(u.id)) } });
  } catch (err) { next(err); }
};

exports.setTempPassword = async (req, res, next) => {
  try {
    if (!(await hasColumn('users', 'token_version'))) return notReady(res);
    const u = await security(Number(req.params.id));
    if (!u) return fail(res, 404, 'NOT_FOUND', 'User not found.');
    if (u.id === req.user.id) return fail(res, 400, 'OWN_ACCOUNT', 'Change your own password in Profile.');
    const typed = typeof req.body.password === 'string' ? req.body.password.trim() : '';
    if (typed && typed.length < MIN_PASSWORD_LENGTH) {
      return fail(res, 400, 'VALIDATION_ERROR', `The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    const password = typed || tempPassword();
    await db.prepare(
      `UPDATE users SET password_hash = ?, must_change_password = 1, password_changed_at = ?,
              mfa_failed = 0, mfa_locked_until = NULL, token_version = token_version + 1 WHERE id = ?`
    ).run(bcrypt.hashSync(password, 10), new Date().toISOString(), u.id);
    clearUserCache();
    log(req, 'set a temporary password', u);
    // Shown to the admin once, to pass on; it is not kept anywhere readable.
    res.json({ success: true, data: { password, user: shape(await security(u.id)) } });
  } catch (err) { next(err); }
};

exports._tempPassword = tempPassword;
