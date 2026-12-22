const express = require('express');
const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const c = require('../controllers/marketing.controller');

/**
 * Marketing Activities (Dec 3, 2026). See services/marketingActivityService.js.
 * Who may do what (the service re-checks ownership and the MA's status):
 *   file, withdraw, upload, liquidate   the requester (MedRep, Team Lead, Management, Admin)
 *   see                                 the requester, its approvers, Finance, Management, Admin
 *   post journals, return liquidation   Finance, Admin
 *   approval routes                     Admin
 * Approvers decide through the emailed link (routes/maApprovals.routes.js, no login) or, when they
 * have a Getmeds account, on screen: POST /:id/decide. Any signed-in role may be an approver, so
 * the approver's routes take every role (the service checks who may see and decide).
 */
router.use(requireAuth);

const ALL = ['medrep', 'team_lead', 'management', 'admin', 'finance'];
const ANY = [...ALL, 'dispatch'];

router.get('/options', requireRole(...ALL), c.options);
router.get('/team', requireRole(...ALL), c.team);
router.post('/romi-preview', requireRole(...ALL), c.romiPreview);
router.get('/finance-options', requireRole('finance', 'admin'), c.financeOptions);
router.get('/routes', requireRole('admin'), c.getRoutes);
// Dec 5, 2026: a changed approval route also re-checks the MAs still waiting for approval.
const reroute = (req, res, next) => {
  res.on('finish', () => { if (res.statusCode < 400) require('../services/marketingActivityService').scheduleReroute(); });
  next();
};
router.put('/routes', requireRole('admin'), reroute, c.setRoute);
router.put('/routes/department-map', requireRole('admin'), reroute, c.setDepartmentMap);
router.put('/routes/team-department', requireRole('admin'), c.setTeamDepartment);
router.get('/routes/preview', requireRole('admin'), c.previewRoute);
router.get('/routes/people', requireRole('admin'), c.routePeople);

router.get('/waiting-count', requireRole(...ANY), c.waitingCount);
// Dec 4, 2026: "has anything changed?" for live screens (a short hash, nothing else).
router.get('/stamp', requireRole(...ANY), c.liveStamp);
router.get('/settings/commitment', requireRole(...ANY), c.commitmentSettings);
router.put('/settings/commitment', requireRole('admin'), c.setCommitmentMonths);
router.get('/client-targets/check', requireRole(...ALL), c.targetCheck);
router.get('/client-targets', requireRole(...ANY), c.clientTargets);
router.get('/client-targets/:maId/:customerId/activity', requireRole(...ANY), c.clientActivity);
router.get('/export', requireRole(...ANY), c.exportXlsx);
router.get('/', requireRole(...ANY), c.list);
router.post('/', requireRole('medrep', 'team_lead', 'management', 'admin'), c.create);
router.get('/:id', requireRole(...ANY), c.detail);
router.post('/:id/decide', requireRole(...ANY), c.decideInApp);
router.post('/:id/withdraw', requireRole(...ALL), c.withdraw);
// Dec 4, 2026: return for revision. Approvers return through /decide (or the emailed link) with decision 'return'.
router.put('/:id/resubmit', requireRole(...ALL), c.resubmit);
router.post('/:id/return', requireRole('finance', 'admin'), c.financeReturn);
router.post('/:id/resend-approval', requireRole(...ALL), c.resend);

router.post('/:id/files/upload-url', requireRole(...ALL), c.uploadUrl);
router.post('/:id/files', requireRole(...ALL), c.attachFile);
router.get('/:id/files/:fileId/url', requireRole(...ALL), c.fileUrl);
router.delete('/:id/files/:fileId', requireRole(...ALL), c.deleteFile);

router.post('/:id/liquidation', requireRole(...ALL), c.submitLiquidation);
router.post('/:id/liquidation/return', requireRole('finance', 'admin'), c.returnLiquidation);
router.post('/:id/post-advance', requireRole('finance', 'admin'), c.postAdvance);
router.post('/:id/post-liquidation', requireRole('finance', 'admin'), c.postLiquidation);
router.put('/:id/actuals', requireRole('finance', 'admin'), c.recordActuals);
router.put('/:id/targets', requireRole(...ALL), c.setTargets);
router.put('/:id/targets/:customerId/range', requireRole(...ANY), c.setTargetRange);
router.put('/:id/head-edit', requireRole(...ANY), c.headEdit);

module.exports = router;
