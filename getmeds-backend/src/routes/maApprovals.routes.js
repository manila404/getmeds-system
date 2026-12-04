const express = require('express');
const router = express.Router();
const c = require('../controllers/marketing.controller');

/**
 * Marketing Activity approval by email (Dec 3, 2026). Mounted WITHOUT requireAuth, like
 * attachmentView: the one-time token in the link is the credential (see
 * services/marketingActivityService.js). GET only shows; only POST decides, because mail
 * scanners open links by themselves.
 */
router.get('/:token', c.approvalView);
router.post('/:token', c.decide);

module.exports = router;
