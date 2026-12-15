const express = require('express');
const router = express.Router();
const c = require('../controllers/customers.controller');
const { requireAuth, requireRole } = require('../middleware/auth');

// Admin/management overview of local customers (the Clients Directory),
// tagged with Zoho origin, Credit/Direct type, local category, and which
// one (if any) is the designated TEST customer. Not used by the MedRep
// order form (that uses /api/orders/meta/customers instead), so it's safe
// to restrict to admin/management.
// Nov 12, 2026: MedReps and Team Leads can read the directory too (read-only). The controller
// narrows what they get back: active clients only, no TIN / Zoho id / credit figures, and an
// optional ?mine=1 that limits it to customers on orders in their own scope. Every write,
// sync and detail route below stays admin/management.
// Nov 14, 2026: Dispatch (Pharmacy included) reads it too, read-only, the same way.
router.get('/', requireAuth, requireRole('medrep', 'team_lead', 'dispatch', 'admin', 'management'), c.getCustomersOverview);

// Nov 14, 2026: one client's order history with each order's prescription state, for Pharmacy to
// backtrack it. Dispatch / Management / Admin only (they can open any order already). Registered
// here, before any '/:id' route, so it is matched first. See controllers/customerOrders.controller.js.
router.get('/:id/orders', requireAuth, requireRole('dispatch', 'admin', 'management'), require('../controllers/customerOrders.controller').getCustomerOrders);

// Sep 11, 2026: create a customer that does not exist in Zoho yet.
//
// MedRep as well as admin/management, and that is the point of the feature: a
// rep taking an order from a new pharmacy could not place it at all, because
// createSalesOrder needs a Zoho contact id and there was no way to get one.
// Finance and Dispatch are left out — they work orders, they do not open
// accounts.
// Oct 9, 2026: a Team Lead raises orders for their team, so they open new customers too
// (the New Customer button was there but the server answered "Access restricted").
router.post('/', requireAuth, requireRole('medrep', 'team_lead', 'admin', 'management'), c.createCustomer);

// Sep 18, 2026: "does a customer that looks like this already exist in
// Zoho?" — asked from the New Customer modal BEFORE the POST / above would
// otherwise create one. Read-only; same roles as creating, since this is
// only ever a step ahead of it. Declared here (a literal segment, not
// `/:id`) so it is unambiguous regardless of where the `/:id/...` routes
// below sit.
router.post('/check-duplicates', requireAuth, requireRole('medrep', 'team_lead', 'admin', 'management'), c.checkDuplicates);

// Sep 11, 2026: customers saved here that Zoho has not accepted yet.
//
// Declared ABOVE any '/:id' route — Express matches in declaration order, so
// '/pending' below one of those would be read as "the customer whose id is
// pending". Admin/management only: pushing to Zoho is not a MedRep's call,
// even though creating the held customer was.
router.get('/pending', requireAuth, requireRole('admin', 'management'), c.listPendingCustomers);
router.post('/pending/sync', requireAuth, requireRole('admin', 'management'), c.syncPendingCustomers);
// Put a customer wrongly marked 'Needs attention' back in the queue.
router.post('/:id/retry', requireAuth, requireRole('admin', 'management'), c.retryPendingCustomer);
// Oct 8, 2026: correct the email of a waiting customer (Zoho refuses "n/A") and requeue it.
router.post('/:id/pending-email', requireAuth, requireRole('admin', 'management'), c.updatePendingEmail);
// Sep 14, 2026: a waiting customer that looks like one Zoho already has is
// held back from the push. Push it as new anyway, use the Zoho customer
// instead (its orders move across), or delete the waiting copy. Nothing here
// deletes or edits anything in Zoho.
router.post('/:id/push', requireAuth, requireRole('admin', 'management'), c.pushPendingCustomer);
router.post('/:id/link', requireAuth, requireRole('admin', 'management'), c.linkPendingCustomer);
// The same review, read live from Zoho — the local copy of a Zoho customer
// lacks its TIN, licence and address. Read-only.
router.get('/:id/zoho-compare', requireAuth, requireRole('admin', 'management'), c.getZohoComparison);
router.delete('/:id/pending', requireAuth, requireRole('admin', 'management'), c.discardPendingCustomer);
// Oct 8, 2026: open a waiting customer in Management's edit form, and save the corrections.
// Dec 15, 2026: also the MedRep / Team Lead of an open order for this customer (checked
// in the controller), so a customer Management sent back can be completed by the rep.
router.get('/:id/pending', requireAuth, requireRole('admin', 'management', 'medrep', 'team_lead'), c.getPendingCustomer);
router.patch('/:id/pending', requireAuth, requireRole('admin', 'management', 'medrep', 'team_lead'), c.updatePendingCustomer);
// Dec 15, 2026: Management sends a new customer back to the rep + Team Lead to complete its
// details; the rep sends it back when done. See services/heldCustomerRequestService.js.
router.post('/:id/request-details', requireAuth, requireRole('admin', 'management'), c.requestCustomerDetails);
router.post('/:id/details-provided', requireAuth, requireRole('admin', 'management', 'medrep', 'team_lead'), c.customerDetailsProvided);

// Sep 24, 2026: the Clients Directory's detail modal — the customer read live
// from Zoho, plus its documents (up to 10, 10 MB each). See
// controllers/customerDetails.controller.js.
// Nov 11, 2026: docAccess widened to include medrep and team_lead so mandatory
// documents (BIR 2303, LTO PERMIT, BUS. PERMIT) can be uploaded upon customer creation.
const details = require('../controllers/customerDetails.controller');
const detailsAccess = [requireAuth, requireRole('admin', 'management')];
const docAccess = [requireAuth, requireRole('medrep', 'team_lead', 'admin', 'management')];
router.get('/:id/details', ...detailsAccess, details.getDetails);
router.post('/:id/documents/upload-url', ...docAccess, details.getUploadUrl);
router.post('/:id/documents', ...docAccess, details.attachDocument);
router.get('/:id/documents/:docId/url', ...docAccess, details.getDocumentUrl);
router.delete('/:id/documents/:docId', ...detailsAccess, details.deleteDocument);

// One grouped local query for the Clients Directory's KPI cards
// (Total/Credit/Direct/Uncategorized) — see customers.controller.js's
// getCustomerStats doc comment. Placed ahead of no functional conflict
// with `/:id/...` below since `stats` is a literal segment, but kept near
// the top for readability.
router.get('/stats', requireAuth, requireRole('admin', 'management'), c.getCustomerStats);

// Read-only pull from Zoho (zoho.listContacts()) into the local table.
// Never writes anything to Zoho.
router.post('/sync-from-zoho', requireAuth, requireRole('admin', 'management'), c.syncFromZoho);

// Aug 28, 2026: additive background version of the same pull — starts a
// job (202 + job_id) instead of blocking the request, so the frontend can
// show a live percentage. ?mode=quick (only contacts changed since the
// last run) or ?mode=full (everyone, guaranteed complete). Poll progress
// at GET /api/sync-jobs/:jobId. Still read-only towards Zoho.
router.post('/sync-from-zoho/start', requireAuth, requireRole('admin', 'management'), c.startSyncJob);

// Read-only per-customer detail fetch (zoho.getContact()) — fills in
// billing_address, which the bulk list-based sync above never receives from
// Zoho. Any authenticated role (not just admin/management) since a MedRep
// selecting a customer on the order form is the actual trigger for this.
router.get('/:id/address-from-zoho', requireAuth, c.getZohoAddress);

// Sets/clears a customer's local classification tag (doctor/hospital/
// distributor/pwd). Pure local write — never touches Zoho, never touches
// `type` (credit/direct). Admin/management only.
router.patch('/:id/category', requireAuth, requireRole('admin', 'management'), c.updateCustomerCategory);

// Sep 8, 2026: sets a customer's TIN, and — best-effort, never blocking —
// pushes it to Zoho's cf_tin custom field. This is the one deliberate,
// narrow exception to this app's create-only Zoho write policy; see
// customers.controller.js's updateCustomerTin for the full rationale.
// Admin/management only, same as category above.
router.patch('/:id/tin', requireAuth, requireRole('admin', 'management'), c.updateCustomerTin);

module.exports = router;
