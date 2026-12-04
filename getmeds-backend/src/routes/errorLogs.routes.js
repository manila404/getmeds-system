const express = require('express');
const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const svc = require('../services/errorLogService');

/**
 * Error log (Dec 4, 2026), Admin only: the real problem behind each ERR-XXXXXX reference a user was shown.
 * See services/errorLogService.js.
 */
router.use(requireAuth, requireRole('admin'));

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (err) {
    if (err instanceof svc.ErrorLogError) {
      return res.status(err.status).json({ success: false, error: { code: err.code, message: err.message } });
    }
    next(err);
  }
};

router.get('/', wrap((req) => svc.list({ q: req.query.q, state: req.query.state, limit: req.query.limit, offset: req.query.offset })));
router.get('/:ref', wrap((req) => svc.get(req.params.ref)));
router.post('/:ref/resolve', wrap((req) => svc.resolve(req.user, req.params.ref, (req.body || {}).note)));
router.post('/:ref/reopen', wrap((req) => svc.reopen(req.params.ref)));

module.exports = router;
