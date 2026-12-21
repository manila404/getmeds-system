const express = require('express');
const router = express.Router();
const { requireAuth, requireRole, blockMedrepWritesOnImported, requireOrderScope } = require('../middleware/auth');
const c = require('../controllers/orders.controller');

// All orders routes require authentication
router.use(requireAuth);

// Sep 11, 2026 (Phase C): a division-scoped manager may only reach orders in
// their own divisions — on EVERY route that names one.
//
// Attached to the `:id` parameter rather than listed route by route, so this
// holds for the routes below and for any added later. The per-route version
// works exactly as well until somebody adds `/:id/something` and does not
// think about scope; here, forgetting is not an option, and an exemption has
// to be written down on purpose.
//
// Runs after requireAuth, so req.user is populated. Everyone who is not a
// scoped manager passes straight through — see the middleware.
router.param('id', (req, res, next) => requireOrderScope(req, res, next));

// Meta endpoints (customers + products for dropdowns)
router.get('/meta/customers', c.getCustomers);
router.get('/meta/products', c.getProducts);
// Sep 2, 2026: does Zoho know this MedRep's Salesperson name? Zoho has
// Salesperson as a mandatory Sales Order field in this org and matches it by
// name, so the order form checks before the MedRep fills anything in. Any
// authenticated role — an admin submitting on a rep's behalf wants the same
// answer. Read-only towards Zoho.
router.get('/meta/salesperson', c.getSalespersonStatus);
// Sep 2, 2026: the MedRep an admin can raise an order for, in TEST_MODE.
// Returns an empty, disabled list for everyone else — the server decides who
// gets the picker, since the server is what honours `medrep_id` on create.
router.get('/meta/medreps', c.getMedreps);

// Sep 9, 2026: bulk import of every Sales Order that exists in Zoho, with
// each one's trail rebuilt from Zoho's own record (see
// services/zohoOrderImportService.js). Read-only towards Zoho.
//
// Registered ABOVE `/:id` deliberately. Express matches in declaration order,
// so `/import-from-zoho/status` declared after `GET /:id` would be swallowed
// by it and read as "the order whose id is import-from-zoho" — a 404 that
// looks like a missing feature rather than a routing mistake.
//
// Admin/management only: this can create orders and customers in bulk, which
// is not a MedRep's or Finance's decision to make.
router.post('/import-from-zoho/start', requireRole('admin', 'management'), c.startImportJob);
router.get('/import-from-zoho/status', requireRole('admin', 'management'), c.getImportStatus);

// Sep 10, 2026: `blockMedrepWritesOnImported` on every route below that
// CHANGES an order. A MedRep owns their imported Zoho history so they can read
// it; editing it here would silently diverge from the Zoho record everyone
// else works from. Management and admin are unaffected — see the middleware.
//
// Deliberately NOT on the GETs, and not on /sync-from-zoho, which only pulls
// Zoho's own state back down and is how a rep refreshes what they are looking
// at.
// Order CRUD
router.get('/', c.getAll);
// Sep 5, 2026: Both medreps and management can create orders.
// MedReps create their own. Management specifies via medrep_id.
// Sep 9, 2026: 'admin' added. Admin is a superset of management everywhere
// else in this app — approvals, exceptions, the Clients Directory, the Zoho
// import all accept both — and order creation was the one thing it was shut
// out of, with no reason behind it beyond nobody having asked yet.
// Sep 22, 2026: 'team_lead' added — same shape as a MedRep covering a
// colleague, but scoped to their OWN team (see teamScopeService.js and
// resolveOrderMedrep's team_lead branch) instead of picking anyone.
router.post('/', requireRole('medrep', 'management', 'admin', 'team_lead'), c.create);
router.get('/:id', c.getById);
router.get('/:id/printable-so', c.getPrintableSalesOrders);
router.get('/:id/events', c.getEvents);
// Sep 5, 2026: Both medreps and management can submit orders.
// Sep 9, 2026: 'admin' added alongside create above. Creating an order you
// then cannot submit is not access to the form, it is a dead end — a draft
// nobody can move.
// Sep 22, 2026: 'team_lead' added alongside create above, same reasoning.
router.post('/:id/submit', requireRole('medrep', 'management', 'admin', 'team_lead'), blockMedrepWritesOnImported, c.submit);
// Sep 7, 2026: a MedRep's submit() stops at 'pending_management_approval'
// instead of reaching Zoho — Management approves or rejects it here before
// it syncs. See orders.controller.js's submit()/approve()/reject(). An
// order Management/admin submitted themselves never reaches this status, so
// these only ever act on a MedRep-raised order.
router.post('/:id/approve', requireRole('management', 'admin'), c.approve);
// Oct 9, 2026: stock of each line in each Zoho warehouse, for Management's approval screen.
router.get('/:id/stock-check', requireRole('management', 'admin'), c.stockCheck);
router.post('/:id/reject', requireRole('management', 'admin'), c.reject);
// Sep 7, 2026 (2): a third outcome — send it back to 'draft' (reason
// required) instead of on hold, so the MedRep (or Management) can fix it
// with updateDetails/updateItems below and resubmit through the gate again.
router.post('/:id/send-back', requireRole('management', 'admin'), c.sendBack);
// Sep 15, 2026: the MedRep sends a Finance-held order back to Finance, with a
// reason ("Proof of payment uploaded", or typed). Who may, and which holds,
// is checked in the controller — see resubmit().
router.post('/:id/resubmit', blockMedrepWritesOnImported, c.resubmit);
// Nov 27, 2026: a message in the order's conversation (Conversation panel).
router.post('/:id/messages', require('../controllers/orderMessages.controller').postMessage);
// Nov 10, 2026: MedRep/Team Lead/Management confirms delivery and completes an order at tracking_shared
router.post('/:id/complete', blockMedrepWritesOnImported, c.completeOrder);
// Nov 10, 2026: MedRep/Team Lead/Management cancels and archives an order on hold when it cannot proceed
router.post('/:id/cancel-held', blockMedrepWritesOnImported, c.cancelHeld);
// Dec 2, 2026: Two-way cancel confirmation between MedRep and Dispatch
router.post('/:id/cancel-request', blockMedrepWritesOnImported, c.requestCancel);
router.post('/:id/cancel-confirm', blockMedrepWritesOnImported, c.confirmCancel);
router.post('/:id/cancel-decline', blockMedrepWritesOnImported, c.declineCancel);
// Sep 26, 2026: the MedRep answers a PHARMACY rejection of the prescription. Goes to
// Pharmacy only; Finance's track is untouched. Who may is checked in the controller.
router.post('/:id/resubmit-prescription', blockMedrepWritesOnImported, require('../controllers/pharmacy.controller').resubmitPrescription);
// Sep 7, 2026 (2): edit order-level fields (delivery/intake info, Division,
// Sub-division, Salesperson) — the non-items counterpart to PATCH
// /:id/items below. No requireRole here either — same as that route, the
// ownership check (MedRep can only edit their own order) lives inside the
// controller, and the "only before Zoho exists" precondition does too.
router.patch('/:id/details', blockMedrepWritesOnImported, c.updateDetails);
// Manual fallback: pull this order's current Sales Order status straight
// from Zoho and backfill the audit trail if a webhook was missed (backend
// or ngrok not running at the moment Finance confirmed it in Zoho).
router.post('/:id/sync-from-zoho', c.syncFromZoho);
// Aug 30, 2026: manual PUSH of a failed Zoho Sales Order sync, on demand.
// The automatic 30s background retry loop is off by default now (see
// server.js) — this is how a failed sync gets retried instead, one click
// at a time, so failures don't spam the audit timeline while an issue is
// being diagnosed.
router.post('/:id/retry-zoho-sync', blockMedrepWritesOnImported, c.retryZohoSync);
// Oct 2, 2026: Management corrects an order linked to a customer Zoho has as a
// vendor — see relinkCustomer in orders.controller.js.
router.post('/:id/relink-customer', requireRole('management', 'admin'), c.relinkCustomer);
// Oct 5, 2026: the business is new to Zoho as a customer — create it there and point the customer at it.
router.post('/:id/relink-customer/new', requireRole('management', 'admin'), c.relinkToNewZohoCustomer);
// Oct 3, 2026: Management/Admin cancel a draft (reason required); hidden from the back office.
router.post('/:id/cancel-draft', requireRole('management', 'admin'), c.cancelDraft);
// Oct 12, 2026: bring a cancelled draft back, straight to Management approval.
router.post('/:id/restore-draft', requireRole('management', 'admin'), c.restoreDraft);
// Oct 12, 2026: a draft waiting for stock (instead of cancelling it), and "Stock is back".
router.post('/:id/stock-hold', requireRole('management', 'admin'), c.stockHold);
router.post('/:id/stock-release', c.stockRelease);
router.get('/:id/payment-on-record', requireRole('management', 'admin'), c.paymentOnRecord);
// Oct 8, 2026: Management/Admin permanently delete an unpaid draft that never reached Zoho.
router.post('/:id/delete-draft', requireRole('management', 'admin'), c.deleteDraft);
// Oct 5, 2026: Finance/Admin record the refund for a paid draft that was cancelled and kept on record.
router.post('/:id/refund', requireRole('finance', 'admin'), require('../controllers/refunds.controller').record);
router.patch('/:id/exception', requireRole('management', 'admin'), c.setException);
// Sep 15, 2026: take an order off Exception / On Hold so it can continue.
router.post('/:id/resume', requireRole('management', 'admin'), c.resume);
// Aug 31, 2026: fix a failed Zoho sync caused by a bad line item (e.g. a
// product Zoho has since marked inactive) — see orders.controller.js's
// updateItems for why this only works before order.zoho_so_id is set.
router.patch('/:id/items', blockMedrepWritesOnImported, c.updateItems);
// Dec 21, 2026: "this order should not be split" — the split Sales Order's lines go to the main
// one and the split one is voided in Zoho. Management only.
router.post('/:id/splits/:splitId/merge', requireRole('management', 'admin'), c.mergeSplitIntoPrimary);

// ─── Attachments: proof of payment, and everything else (Sep 4, generalized Sep 5, 2026) ──
//
// Order-scoped, so they live here rather than on a router of their own — a
// second router mounted at /api carrying /orders/:id/... would sit behind this
// one and depend on requests falling through it, which is fragile for no gain.
//
// No requireRole: attaching a file is gated by ORDERSHIP, not by role (the
// MedRep the order belongs to, an admin, or management), which requireRole
// cannot express. That check is in paymentProof.controller.js's canAttach.
//
// Upload is two calls because the file must not pass through this API —
// Vercel caps request bodies at 4.5 MB and a phone photo is routinely larger.
// The browser PUTs to Supabase directly against the signed URL from step 1.
//
// There is no verify here. Finance approves a proof-type attachment by
// verifying the ORDER at ready_for_finance_verified — see finance.routes.js.
//
// Sep 5, 2026: generalized from a single proof-of-payment slot to a typed,
// multi-file "Attach File(s) to Sales Order" list (mirrors Zoho's Sales Order
// screen). New callers should use /attachments*; the old /payment-proof
// paths are kept below, unchanged, as aliases onto the SAME handlers so
// FinanceQueuePage.jsx and anything else written against the old shape keeps
// working with zero changes.
const proof = require('../controllers/paymentProof.controller');
router.post('/:id/attachments/upload-url', blockMedrepWritesOnImported, proof.getUploadUrl);
router.post('/:id/attachments', blockMedrepWritesOnImported, proof.attach);
router.get('/:id/attachments', proof.list);

// Sep 19, 2026: an attachment is permanent once uploaded (no delete, no
// soft-delete, anywhere before this) — a MedRep can now ASK for one to be
// removed, with a note saying why. request-delete follows the same
// ownership rule as attaching (no requireRole — canAttach checks it inside
// the controller); decide-delete is the one write that can actually remove
// it, and is Management/admin only, same as resume/setException below.
router.post('/:id/attachments/:attachmentId/request-delete', blockMedrepWritesOnImported, proof.requestDelete);
router.post('/:id/attachments/:attachmentId/decide-delete', requireRole('management', 'admin'), proof.decideDelete);
// Sep 28, 2026: Pharmacy fixes a miscategorized upload (a prescription sitting
// under Proof of Payment or Valid ID) without asking for a re-upload — role
// check is inside the controller (dispatch or admin, not requireRole's list
// since it is checked against req.user.role there for the same message shape
// as canAttach's other refusals). See paymentProof.controller.js's retag.
router.post('/:id/attachments/:attachmentId/retag', proof.retag);

// Legacy aliases — do not remove without checking FinanceQueuePage.jsx and
// finance.routes.js's reject route, both of which still call these paths.
router.post('/:id/payment-proof/upload-url', blockMedrepWritesOnImported, proof.getUploadUrl);
router.post('/:id/payment-proof', blockMedrepWritesOnImported, proof.attach);
router.get('/:id/payment-proof', proof.get);

module.exports = router;
