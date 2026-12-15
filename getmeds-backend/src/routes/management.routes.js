const express = require('express');
const router = express.Router();
const { requireAuth, requireRole, requireOrderScope } = require('../middleware/auth');
const c = require('../controllers/management.controller');

router.use(requireAuth);
// Sep 21, 2026: 'team_lead' added — read-only, same two GET endpoints,
// scoped to their assigned MedReps instead of a division (see
// management.controller.js / services/teamScopeService.js).
router.use(requireRole('management', 'admin', 'team_lead'));
router.param('id', (req, res, next) => requireOrderScope(req, res, next));

router.get('/summary', c.getSummary);
router.get('/orders', c.getAllOrders);
// Sep 24, 2026: the dashboard's Recent Activity feed — same scoping as the two above.
router.get('/activity', c.getRecentActivity);
// Dec 4, 2026: Management-only floating alerts (on-hold & returned-to-management orders).
router.get('/alerts', requireRole('management', 'admin'), c.getManagementAlerts);

// Dec 3, 2026: Management catering tag (who in Management is handling this order).
router.post('/orders/:id/cater', requireRole('management', 'admin'), c.caterOrder);
router.post('/orders/:id/cater/release', requireRole('management', 'admin'), c.releaseCaterOrder);
// Dec 9, 2026: Shared Approval Queue Kanban lane (queued | later | held_returned).
router.post('/orders/:id/lane', requireRole('management', 'admin'), c.setQueueLane);
// Dec 15, 2026: Repeat-customer & per-medicine price history (local Postgres + capped on-demand Zoho hydrate).
router.get('/orders/:id/price-history', c.getOrderPriceHistory);
router.post('/orders/:id/price-history/hydrate', requireRole('management', 'admin'), c.hydrateOrderPriceHistory);

module.exports = router;
