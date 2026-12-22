'use strict';

const svc = require('../services/marketingActivityService');
const { buildMarketingExportWorkbook } = require('../services/maExportXlsx');

/**
 * Marketing Activities (Dec 3, 2026). Thin HTTP layer over services/marketingActivityService.js;
 * every rule lives there. Off (404 FEATURE_OFF) unless GETMEDS_MARKETING_ACTIVITIES=true.
 */
const wrap = (fn) => async (req, res, next) => {
  if (!svc.isEnabled()) {
    return res.status(404).json({ success: false, error: { code: 'FEATURE_OFF', message: 'Marketing Activities is not switched on.' } });
  }
  try {
    const data = await fn(req);
    res.json({ success: true, data });
  } catch (err) {
    if (err instanceof svc.MaError) {
      return res.status(err.status).json({ success: false, error: { code: err.code, message: err.message } });
    }
    // Dec 4, 2026: anything unexpected goes to the app's error handler, which saves the real problem in
    // the Error log and shows the person only a plain sentence and a reference (middleware/errorHandler.js).
    next(err);
  }
};

const body = (req) => req.body || {};
const id = (req) => Number(req.params.id);

// Logged in
exports.options = wrap((req) => svc.formOptions(req.user));
exports.financeOptions = wrap(() => svc.financeOptions());
exports.team = wrap((req) => svc.teamOptions(req.user));
// Dec 4, 2026: ROMI. Live preview while filling the form (same arithmetic as everywhere else), and
// Finance recording the actual sales after the liquidation.
exports.romiPreview = wrap((req) => svc.romiPreview(req.user, body(req)));
exports.recordActuals = wrap((req) => svc.recordActuals(req.user, id(req), body(req)));
// Dec 5, 2026: tag the target clients (hospitals, doctors …) from Customers.
exports.setTargets = wrap((req) => svc.setTargets(req.user, id(req), body(req)));
// Dec 11, 2026: the invoice dates counted for one tagged client (Head, assistant, Management, Admin).
exports.setTargetRange = wrap((req) => svc.setTargetRange(req.user, id(req), Number(req.params.customerId), body(req)));
// Dec 7, 2026: the Head edits the request while it waits on them, with the reason.
exports.headEdit = wrap((req) => svc.headEdit(req.user, id(req), body(req)));
// Dec 7, 2026: how long after the activity a client's commitment date falls (per department).
exports.commitmentSettings = wrap(() => svc.commitmentSettings());
exports.setCommitmentMonths = wrap((req) => svc.setCommitmentMonths(req.user, body(req)));
// Dec 7, 2026: earlier unreached cycles of clients being tagged (a warning), and the tracker.
exports.targetCheck = wrap((req) => svc.targetCheck(req.user, String(req.query.ids || '').split(',').map(Number).filter(Boolean), req.query.exclude));
exports.clientTargets = wrap((req) => svc.clientTargets(req.user));
// Dec 11, 2026: one client's invoices and GM orders behind its figure on an MKTG.
exports.clientActivity = wrap((req) => svc.clientActivity(req.user, Number(req.params.maId), Number(req.params.customerId)));
exports.list = wrap((req) => svc.list(req.user, { scope: String(req.query.scope || 'mine'), status: req.query.status }));
exports.create = wrap((req) => svc.create(req.user, body(req)));
exports.detail = wrap((req) => svc.detail(req.user, id(req)));
exports.waitingCount = wrap((req) => svc.waitingCount(req.user));
exports.liveStamp = wrap(() => svc.liveStamp());
// Dec 3, 2026: the signed-in approver decides on screen (same rules as the emailed link).
exports.decideInApp = wrap((req) => svc.decideInApp(req.user, id(req), {
  decision: body(req).decision,
  note: body(req).note,
  approved_amount: body(req).approved_amount,
  ip: req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip
}));
exports.withdraw = wrap((req) => svc.withdraw(req.user, id(req), body(req).note));
// Dec 4, 2026: returned for revision → the requester edits and sends it again; Finance can return before releasing.
exports.resubmit = wrap((req) => svc.resubmit(req.user, id(req), body(req)));
exports.financeReturn = wrap((req) => svc.financeReturn(req.user, id(req), body(req).note));
exports.resend = wrap((req) => svc.resend(req.user, id(req)));
exports.uploadUrl = wrap((req) => svc.uploadUrl(req.user, id(req), body(req)));
exports.attachFile = wrap((req) => svc.attachFile(req.user, id(req), body(req)));
exports.fileUrl = wrap((req) => svc.fileUrl(req.user, id(req), req.params.fileId, { download: req.query.download === '1' }));
exports.deleteFile = wrap((req) => svc.deleteFile(req.user, id(req), req.params.fileId));
exports.submitLiquidation = wrap((req) => svc.submitLiquidation(req.user, id(req), body(req)));
exports.returnLiquidation = wrap((req) => svc.returnLiquidation(req.user, id(req), body(req).note));
exports.postAdvance = wrap((req) => svc.postAdvance(req.user, id(req), body(req)));
exports.postLiquidation = wrap((req) => svc.postLiquidation(req.user, id(req), body(req)));
exports.getRoutes = wrap(() => svc.getRoutes());
exports.setRoute = wrap((req) => svc.setRoute(req.user, body(req).department, body(req).steps));
// Dec 4, 2026: department → sub-division match, a preview of who approves, and people to preview with.
exports.setDepartmentMap = wrap((req) => svc.setDepartmentMap(req.user, body(req).department, body(req).sub_division_id));
// Dec 6, 2026: a team's locked Department (MA mapping settings).
exports.setTeamDepartment = wrap((req) => svc.setTeamDepartment(req.user, body(req).channel_id, body(req).department));
exports.previewRoute = wrap((req) => svc.previewRoute(req.query.department, req.query.user_id));
exports.routePeople = wrap(() => svc.routePeople());

// Dec 22, 2026: export the filtered list as a formatted Excel file, one row per target client.
exports.exportXlsx = async (req, res, next) => {
  if (!svc.isEnabled()) return res.status(404).json({ success: false, error: { code: 'FEATURE_OFF', message: 'Marketing Activities is not switched on.' } });
  try {
    const rows = await svc.list(req.user, { scope: String(req.query.scope || 'all'), status: req.query.status });
    const groups = await svc.exportGroups(req.user, rows);
    const file = await buildMarketingExportWorkbook(groups);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="marketing-activities.xlsx"',
      'Cache-Control': 'no-store'
    });
    res.send(file);
  } catch (err) {
    if (err instanceof svc.MaError) return res.status(err.status).json({ success: false, error: { code: err.code, message: err.message } });
    next(err);
  }
};

// The emailed link — no login; the token is the credential.
exports.approvalView = wrap((req) => svc.approvalView(req.params.token));
exports.decide = wrap((req) => svc.decide(req.params.token, {
  decision: body(req).decision,
  note: body(req).note,
  approved_amount: body(req).approved_amount,
  ip: req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip
}));
