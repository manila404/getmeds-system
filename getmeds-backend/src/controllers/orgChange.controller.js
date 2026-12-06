'use strict';

/** Org change requests from Heads (Dec 6, 2026). See services/orgChangeService.js. */
const svc = require('../services/orgChangeService');

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (err instanceof svc.OrgChangeError) {
      return res.status(err.status).json({ success: false, error: { code: err.code, message: err.message } });
    }
    return next(err);
  }
};
const isAdmin = (req) => req.user.role === 'admin';
const adminOnly = (req) => { if (!isAdmin(req)) throw new svc.OrgChangeError(403, 'FORBIDDEN', 'Admin only.'); };

exports.myOrg = wrap((req) => svc.myOrg(req.user));
// For the menu: is this account a Head (My org), and how many requests wait on Admin.
exports.status = wrap(async (req) => ({
  is_head: (await svc.headScope(req.user.id)).size > 0,
  // Dec 7, 2026: Admin edits any team from the same page (applied at once).
  can_edit: isAdmin(req) || (await svc.headScope(req.user.id)).size > 0,
  pending: isAdmin(req) ? await svc.pendingCount() : 0
}));
exports.list = wrap((req) => svc.list(req.user, { status: req.query.status }));
exports.pendingCount = wrap(async (req) => ({ count: isAdmin(req) ? await svc.pendingCount() : 0 }));
exports.get = wrap((req) => svc.get(req.user, req.params.id));
exports.submit = wrap((req) => svc.submit(req.user, req.body));
exports.cancel = wrap((req) => svc.cancel(req.user, req.params.id));
exports.approve = wrap((req) => { adminOnly(req); return svc.approve(req.user, req.params.id, (req.body || {}).note); });
exports.reject = wrap((req) => { adminOnly(req); return svc.reject(req.user, req.params.id, (req.body || {}).note); });
