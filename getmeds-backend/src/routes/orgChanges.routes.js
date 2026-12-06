const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const c = require('../controllers/orgChange.controller');

/**
 * Org change requests (Dec 6, 2026). Heads (set as head of a team in User Management) see their own
 * teams and request changes; Admin approves or rejects. The service checks who is a head and
 * which teams are theirs on every call.
 */
router.use(requireAuth);
router.get('/status', c.status);
router.get('/my-org', c.myOrg);
router.get('/pending-count', c.pendingCount);
router.get('/', c.list);
router.get('/:id', c.get);
router.post('/', c.submit);
router.post('/:id/cancel', c.cancel);
router.post('/:id/approve', c.approve);
router.post('/:id/reject', c.reject);

module.exports = router;
