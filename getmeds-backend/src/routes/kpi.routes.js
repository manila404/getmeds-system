const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { isKpiPageEnabled, canViewAllKpis, canViewOwnKpis, canSeeOwnKpisNow, canSetAnyTarget } = require('../services/kpiPermissions');
const c = require('../controllers/kpi.controller');

/**
 * Oct 5, 2026: the KPI page (Aaron sheet 13.1.2) — see controllers/kpi.controller.js.
 *
 * Off by default: while GETMEDS_KPI_PAGE is not "true" every route here is a plain 404, as
 * if it did not exist. Who may do what is decided only in services/kpiPermissions.js
 * (Admin only for now), so letting Management or Team Leads in later is a change there.
 */
router.use((req, res, next) => {
  if (isKpiPageEnabled()) return next();
  return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.originalUrl} not found` } });
});
router.use(requireAuth);

const allow = (check) => (req, res, next) =>
  check(req.user) ? next() : res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have access to KPIs' } });

router.get('/status', allow((u) => canViewAllKpis(u) || canViewOwnKpis(u)), c.getStatus);
// Oct 6, 2026: My Own KPI and My Team KPI for every salesperson and team lead (sheet 12.13).
// Oct 9, 2026: only once Admin has turned KPIs on for the sales teams (see kpiPermissions).
const allowAsync = (check) => async (req, res, next) => {
  try {
    if (await check(req.user)) return next();
    return res.status(403).json({ success: false, error: { code: 'KPI_NOT_OPEN', message: 'KPIs are not open to sales teams yet' } });
  } catch (err) { return next(err); }
};
router.get('/me', allowAsync(canSeeOwnKpisNow), c.getMyKpis);
// Nov 9, 2026: Team performance — each member's KPI and dashboard, for whoever has people under them.
router.get('/team-performance', allowAsync(canSeeOwnKpisNow), c.getTeamPerformance);
router.get('/team-performance/:userId', allowAsync(canSeeOwnKpisNow), c.getTeamMember);
// Oct 9, 2026: Admin decides when the sales teams see their KPIs ("In progress" until then)
router.get('/settings', allow(canViewAllKpis), c.getSettings);
router.put('/settings', allow(canViewAllKpis), c.putSettings);
router.get('/', allow(canViewAllKpis), c.getKpis);
// Oct 20, 2026: the sales team's sheet as a page (Aaron sheet 13.6.6). Read-only; Admin for now.
router.get('/sales-performance', allow(canViewAllKpis), c.getSalesPerformance);
router.get('/sales-performance/export', allow(canViewAllKpis), c.exportSalesPerformance);
// Dec 7, 2026: territories take Zoho's current Salesperson names (Admin).
router.post('/sales-performance/sync-zoho-names', allow((u) => u.role === 'admin'), c.syncZohoNames);
router.get('/targets', allow(canSetAnyTarget), c.getTargets);
router.put('/targets/:month', allow(canSetAnyTarget), c.putTargets);
router.post('/targets/:month/copy', allow(canSetAnyTarget), c.copyTargets);
// Oct 8, 2026: pre-fill from the sales sheet's per-territory targets (preview first, then apply)
router.post('/targets/:month/from-structure', allow(canSetAnyTarget), c.targetsFromStructure);
router.get('/target-changes', allow(canSetAnyTarget), c.getTargetChanges);

module.exports = router;
