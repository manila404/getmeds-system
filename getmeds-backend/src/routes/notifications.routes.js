const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const c = require('../controllers/notifications.controller');

router.use(requireAuth);

router.get('/', c.getAll);
router.get('/unread-count', c.getUnreadCount);
// Nov 27, 2026: orders waiting on this person to approve (the approval sound).
router.get('/attention', c.getAttention);
// Dec 4, 2026: Web Push subscriptions for mobile notification-bar alerts.
router.get('/push/config', c.getPushConfig);
router.post('/push/subscribe', c.subscribePush);
router.post('/push/unsubscribe', c.unsubscribePush);
router.post('/push/test', c.testPush);
router.patch('/:id/read', c.markRead);
router.patch('/mark-all-read', c.markAllRead);

module.exports = router;
