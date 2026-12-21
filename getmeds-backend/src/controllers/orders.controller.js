const db = require('../db/database');
const stateMachine = require('../workflow/stateMachine');
const { paymentOnRecord } = require('../services/paymentOnRecord');
const deletedDraftPurge = require('../services/deletedDraftPurge');
const stockCheckService = require('../services/stockCheckService');
const { generateOrderId } = require('../services/orderIdService');
const { logEvent, resolveActor } = require('../services/auditService');
const { notify, getUserIdsByRole } = require('../services/notificationService');
const zoho = require('../integrations/zoho');
const { zohoWriteMode } = require('../services/zohoWriteGuard');
const { applyB1T1, activeB1T1ProductIds } = require('../services/promoService');
const zohoRetryService = require('../services/zohoRetryService');
const { pushUnsyncedAttachments } = require('../services/zohoAttachmentSync');
const { isDryRunMode, getTestCustomerZohoIds } = require('../services/zohoTestFlags');
const cancelRequestService = require('../services/cancelRequestService');
// Sep 12, 2026: under this switch a direct order also stops at so_created, for
// Finance's Confirm order. See services/workflowV2Service.js.
// Sep 1, 2026: syncFromZoho below is the manual mirror of every webhook
// branch, so it uses the same two services the live handler does — status
// writes through the state machine, and one shared shipped-AND-paid rule.
// These used to be two hand-copied blocks that drifted apart.
const { setOrderStatus, advanceTo } = require('../services/orderStatusService');
const { evaluateCompletion } = require('../services/orderCompletionService');
// Sep 1, 2026 (3): the Zoho reconcile moved to its own service so the manual
// button, the refresh-on-open below, and the background poller all run one
// implementation instead of three copies. See zohoReconcileService.js.
const { reconcileOrder, reconcileOrderFully } = require('../services/zohoReconcileService');
const { reconcileSplitOrders } = require('../services/zohoSplitReconcileService');
const { shouldRefreshOnOpen, markRefreshed } = require('../services/zohoAutoSyncService');
// Sep 10, 2026 (2c): the raw event list turned into a ten-stage pipeline, with
// everything that is not a stage collapsed underneath the stage it follows.
// See services/orderTimelineService.js.
const { buildTimeline, tierOf } = require('../services/orderTimelineService');
// Sep 9, 2026: the bulk "pull every Sales Order Zoho has" import, and the
// per-order mirror of Zoho's own Comments & History log. See
// services/zohoOrderImportService.js for why the trail needs both halves.
const { importSalesOrders, ingestSalesOrderLogs, IMPORT_MAX } = require('../services/zohoOrderImportService');
// Sep 11, 2026: division-scoped manager visibility. Read and write paths
// both consult this — see services/orderScopeService.js.
const { canAccessOrder } = require('../services/orderScopeService');
// Sep 21, 2026: Team Lead visibility — a different, person-based shape of
// scope. See services/teamScopeService.js.
const teamScopeService = require('../services/teamScopeService');
const { paidTermsRefusal } = require('../services/paidTermsGuard');
const refundRequestService = require('../services/refundRequestService');
// Sep 22, 2026: split-invoicing orders — one order, two Zoho Sales Orders.
// See services/orderSplitService.js.
const { groupItemsByInvoicingFrom, createSplitSalesOrder, getSplitsForOrder, pushItemsToSplit, voidSplitSalesOrder, isActiveSplit } = require('../services/orderSplitService');
const syncJobs = require('../services/syncJobs');
const { getSyncState } = require('../services/syncState');
// Sep 9, 2026: the Master Form collects a TIN, and Zoho refuses a Sales Order
// for a business-subtype contact without one — so a TIN typed here has to
// reach the contact, not just the order. Shared with the Clients page.
const { setCustomerTin } = require('../services/customerTinService');
const { noteZohoMissingInfo } = require('../services/zohoMissingInfo');
// Sep 2, 2026: the MedRep -> Zoho Salesperson mapping ("<division> | <display
// name>", from sign-up) and the read-only check that Zoho actually knows that
// name. Zoho has Salesperson as a mandatory Sales Order field here.
const salespersonService = require('../services/salespersonService');
const { divisionForSalesperson } = require('../services/salespersonDivision');
const { returnToFinanceIfHeld, isFinanceHold } = require('../services/financeHoldService');
const { rxStatusForOrder } = require('../services/prescriptionService');
// Sep 19, 2026: rebuilds a Sales Order payload fresh from the order's
// current database state — already used to re-send a queued retry with
// whatever was last corrected (see that file's header note); reused here
// so a Management edit pushed to an already-synced Zoho Sales Order sends
// exactly the order's current state, not a hand-assembled subset of it.
const { buildZohoSalesOrderPayload } = require('../services/zohoPayloadBuilder');
const { isTestModeEnabled } = require('../middleware/testMode');
const { computeLine, parseInclusiveTax } = require('../services/lineAmounts');
const { hasColumn, tableExists } = require('../services/schemaColumns');
const { normalizeEntityKey } = require('../services/orderClassificationService');
const { CATERED_SUBQUERY } = require('../services/dispatchCater');

// Sep 5, 2026 (3): mirrors auth.controller.js's SUB_DIVISIONS_BY_DIVISION
// exactly — see that file's comment for why only these four Divisions have
// a fixed Sub-division list. Needed here, separately from the account-level
// version, because Sub-division is now something the person RAISING the
// order can type/pick per order (see create() below) rather than only ever
// being read from the ordering MedRep's account — so a value submitted on
// an order has to be checked against the SAME list a moment before it goes
// to Zoho, not just once at sign-up/profile-save time.
const SUB_DIVISIONS_BY_DIVISION = {
  'B&B': ['CEBU', 'DAVAO', 'E. RODRIGUEZ', 'EAST AVE', 'NCL', 'SOUTH LUZON', 'TAFT'],
  HOS: [
    'GENSAN',
    'PALAWAN',
    'BAGUIO',
    'BICOL',
    'CABANATUAN',
    'CAMANAVA',
    'CAVITE',
    'CDO',
    'COMMONWEALTH',
    'DAVAO NORTH',
    'DAVAO SOUTH',
    'ILOILO',
    'LAGUNA',
    'LAS PINAS',
    'MANILA VACANT',
    'MARIKINA',
    'NORTH CEBU',
    'PAMPANGA',
    'PARANAQUE',
    'PASAY',
    'QUEZON PROVINCE',
    'SOUTH CEBU',
    'TUGUEGARAO',
    'ZAMBOANGA',
  ],
  STC: ['CEBU', 'COMMONWEALTH', 'DAVAO', 'KALAW', 'NCL', 'SOUTH LUZON', 'TMC ORTIGAS'],
  URO: ['CEBU', 'COMMONWEALTH', 'DAVAO', 'KALAW', 'NCL', 'SOUTH LUZON', 'TMC ORTIGAS'],
};

// Sep 5, 2026 (4): mirrors auth.controller.js's DIVISIONS exactly. Needed
// here, separately from the account-level version, for the same reason
// SUB_DIVISIONS_BY_DIVISION above is duplicated: Division can now also be
// typed manually ON AN ORDER — but only by Management (see create()'s
// effectiveDivision) — so a value submitted on an order has to be checked
// against the same 15-item list a moment before it goes to Zoho, not just
// once at sign-up/profile-save time.
// Sep 9, 2026: '2MG Incorporated', 'Office of the President', 'PCSO', 'DSWD'
// and 'GrabMart' removed at the user's request. Verified against the live
// database first: no user and no order carried any of the five, so nothing
// existing is stranded on a value this list no longer accepts.
//
// That check matters because `division` has no CHECK constraint — the column
// keeps whatever was written to it, and validation happens only on the way in
// (auth.controller.js at sign-up/profile, orders.controller.js at create and
// at PATCH /:id/details). A row already holding a removed value would keep
// working everywhere except the next save, which would then refuse it with
// "division must be one of ..." for a value the account already has.
// Sep 10, 2026: 'TeleSales', 'MD Telesales' and 'PS' added.
//
// Not new business units — they were already in use in Zoho and always had
// been. Found while auditing the 171 distinct Salesperson strings on the
// 60,817 imported Sales Orders: 'TeleSales | ...' accounts for 1,041 of them,
// 'MD Telesales l ...' for 26 and 'PS | ...' for 6. Reps in those divisions
// could sign up under no Division at all, or under a wrong one, which would
// then be the Division their orders carried to Zoho.
//
// Ordered after the ten that were already here rather than alphabetically, so
// the diff reads as "three added" rather than a reshuffle.
const DIVISIONS = [
  'B&B',
  'B2B',
  'B2C',
  'BID',
  'CLIDP',
  'HOS',
  'MSA',
  'STC',
  'TeleSales Anesthesia',
  'URO',
  'TeleSales',
  'MD Telesales',
  'PS',
  // Oct 30, 2026: Modern Trade. Zoho's Division field is free text; Nicka's MT | 1 orders went as CLIDP.
  'MT',
];

/**
 * Which MedRep is this order actually FOR?
 *
 * Sep 2, 2026. Normally: whoever is logged in.
 *
 * Sep 5, 2026: Management role (production) can name a MedRep with
 * `medrep_id` in the body. In TEST_MODE, admin can also do this for
 * testing. Both require three conditions (in addition to the role check):
 *   - the id names a real, active user;
 *   - whose role is medrep;
 *   - valid format (not null, not empty string).
 *
 * For anyone else, `medrep_id` is IGNORED rather than refused — a stray
 * field from an old client must never silently move an order onto someone
 * else's name. A bad id from someone who IS allowed to use it is a 400,
 * because there the caller meant something specific and got it wrong.
 *
 * Sep 5, 2026 (4): the Sep 5 (2) requirement below — that Management MUST
 * name a MedRep — is REVERSED. Selecting one is optional again, same as
 * everyone else. When Management leaves it blank, `fallback` (below)
 * already attributes the order to the MANAGEMENT ACCOUNT ITSELF —
 * resolveActor only ever remaps an ADMIN's actor onto a seeded stand-in, so
 * for a Management user it just returns `user` unchanged. That used to be
 * exactly the silent mis-attribution this function guarded against; it no
 * longer is, because Division and Salesperson can now ALSO be typed
 * manually for that same case (see create()'s effectiveDivision /
 * effectiveSalesperson) — Management's own account becomes a legitimate,
 * visible owner of the order (with whatever Division/Salesperson they typed
 * on it) rather than an accidental one with someone else's values leaking
 * onto it.
 *
 * Returns { actor, onBehalf } or { error }.
 */
async function resolveOrderMedrep(user, requestedMedrepId) {
  const fallback = await resolveActor(user, 'medrep');
  const asked = requestedMedrepId !== undefined && requestedMedrepId !== null && requestedMedrepId !== '';

  const isAdmin = (user.role || '').toLowerCase() === 'admin';
  const isManagement = (user.role || '').toLowerCase() === 'management';

  if (!asked) return { actor: fallback, onBehalf: false };

  // Management can always select a medrep (production use for pilot).
  //
  // Sep 9, 2026: so can Admin, in normal mode — it used to be TEST_MODE only.
  // The restriction made sense while admin had no order form at all; now that
  // it does, an admin who cannot name the MedRep would raise every order
  // against their OWN account, which has no Division and no Salesperson, and
  // Zoho rejects a Sales Order with no Salesperson outright. So the form would
  // exist and produce nothing but failures.
  //
  // Anyone else: medrep_id is ignored, not refused — same belt-and-braces
  // reasoning as division/salesperson below.
  // Sep 11, 2026: a MedRep can raise an order for another MedRep.
  //
  // Asked for directly: a rep covering for a colleague — on leave, out on
  // call, sharing a territory — was otherwise stuck. Their only options were
  // to raise it under their OWN name, which puts the order and its commission
  // against the wrong person in Zoho, or to wait.
  //
  // It IS an expansion of authority: any rep can now create an order
  // attributed to any other. What makes that acceptable is that it is not
  // anonymous — an on-behalf order records raisedByUserId and raisedByName on
  // its trail (see the metadata below), so "who actually typed this" always
  // has an answer even though the order belongs to someone else.
  const isMedrep = (user.role || '').toLowerCase() === 'medrep';
  // Sep 22, 2026: a team lead may raise an order for one of their OWN team's
  // MedReps — same shape as a MedRep covering a colleague, but scoped (see
  // below) instead of open to anyone. See teamScopeService.js.
  const isTeamLead = (user.role || '').toLowerCase() === 'team_lead';
  const canSelectMedrep = isManagement || isAdmin || isMedrep || isTeamLead;
  if (!canSelectMedrep) return { actor: fallback, onBehalf: false };

  const target = await db
    .prepare('SELECT id, name, email, role, salesperson FROM users WHERE id = ? AND is_active = 1')
    .get(requestedMedrepId);

  // Oct 6, 2026 (sales structure, sheet 12.13): an order may also be FOR a Leader or
  // Team Leader (role team_lead), when the person raising it is above them (Honey for
  // Shiela) or is Management/Admin. A MedRep still raises only for MedReps, and a
  // team lead never for someone beside or above them: the team check below only
  // contains people under them.
  const targetRole = (target && target.role || '').toLowerCase();
  // Oct 10, 2026: a MedRep may raise for a Leader / Team Leader too (Mitzi, a Leader, could not be
  // found in a MedRep's picker). Same openness as raising for another MedRep: the order is
  // recorded as raised by the MedRep, so who typed it in is never in doubt.
  const targetAllowed = targetRole === 'medrep' || targetRole === 'team_lead';
  if (!target || !targetAllowed) {
    return {
      error: {
        code: 'INVALID_MEDREP',
        message: `medrep_id ${requestedMedrepId} is not an active MedRep account.`
      }
    };
  }

  // Sep 22, 2026: unlike management/admin/a covering MedRep above — all
  // deliberately unrestricted, see this function's own module comment —
  // a team lead's pick is checked against their actual team. teamScopeService
  // is the single source of truth for "whose team is this" (also used by
  // requireOrderScope for VIEWING), so a team lead can never raise for
  // someone outside their team, whatever the client sends.
  if (isTeamLead && target.id === user.id) return { actor: target, onBehalf: false }; // their own order

  if (isTeamLead) {
    const teamIds = await teamScopeService.teamMedrepIds(user.id);
    if (!teamIds.includes(target.id)) {
      return {
        error: {
          code: 'INVALID_MEDREP',
          message: `${target.name} is not on your team.`
        }
      };
    }
  }

  return { actor: target, onBehalf: target.id !== user.id };
}

// How long GET /api/orders/:id will wait on Zoho before giving up and serving
// the order as it stands. Deliberately short — this is a page load, and the
// background poller will catch anything this misses.
const OPEN_REFRESH_TIMEOUT_MS = parseInt(process.env.ZOHO_OPEN_REFRESH_TIMEOUT_MS, 10) || 4000;

// ─── ZOHO TEST-CUSTOMER SAFETY GATE (Aug 27, 2026) ────────────────────────────
//
// While ZOHO_TEST_CUSTOMER_IDS is set (one or more Zoho contact ids), this
// app refuses to create a Zoho Sales Order for any customer other than one
// of those local rows — server-side, not just a filtered dropdown, so a
// direct API call can't bypass it either. Leave the env var unset to
// disable the gate entirely (all customers usable, as before).
//
// Aug 31, 2026 (6): widened from one customer to a list (TEST-CUSTOMER_1/
// 2/3) — testing needed more than one, e.g. to exercise both 'credit' and
// 'direct' customer_type paths side by side, without loosening the gate to
// "everyone" (see zohoTestFlags.js).
//
// Bypassed entirely while ZOHO_DRY_RUN is on: dry run mode never calls
// Zoho for ANY customer (see buildDryRunSalesOrder below), so there is
// nothing for this gate to protect against — restricting it would only
// get in the way of testing broadly against real customers pulled in via
// sync-from-zoho.
function checkTestCustomerGate(customer) {
  if (isDryRunMode()) return null; // dry run: no Zoho call happens for anyone, gate is moot
  const testZohoIds = getTestCustomerZohoIds();
  if (!testZohoIds.length) return null; // gate disabled
  if (testZohoIds.includes(customer.zoho_contact_id)) return null; // one of the allowed customers
  return {
    code: 'TEST_CUSTOMER_ONLY',
    message: `Order creation is currently restricted to the designated TEST customers only ` +
      `(safety gate while testing against the real company Zoho). "${customer.name}" is not one of them.`
  };
}

// ─── ZOHO DRY RUN (Aug 27, 2026) ───────────────────────────────────────────────
//
// While ZOHO_DRY_RUN=true, create/submit below skip the real
// zoho.createSalesOrder() call completely — no HTTP request is made, so it
// is structurally impossible for a dry-run order to write anything to
// Zoho, regardless of customer or ZOHO_MODE. This function fabricates a
// response shaped exactly like a real one (same fields the rest of this
// controller and the frontend already read: salesorder_id,
// salesorder_number, notes, line_items, ...) so the whole local flow —
// state machine, notifications, audit trail — runs precisely as it would
// against a real Zoho response. The fabricated id/number are prefixed
// DRYRUN- so nothing downstream could ever mistake one for a real Zoho
// Sales Order id.
function buildDryRunSalesOrder(payload) {
  const fakeId = `DRYRUN-${payload.getmeds_order_id}`;
  return {
    code: 0,
    message: 'Sales order NOT sent to Zoho — ZOHO_DRY_RUN is enabled',
    salesorder: {
      salesorder_id: fakeId,
      salesorder_number: fakeId,
      status: 'draft',
      customer_id: payload.zoho_customer_id || null,
      customer_name: payload.customer_name,
      total: payload.total_amount,
      reference_number: payload.getmeds_order_id,
      notes: `[DRY RUN — nothing was sent to Zoho] Order No.: ${payload.getmeds_order_id}`,
      date: new Date().toISOString().slice(0, 10),
      line_items: (payload.items || []).map((item) => ({
        item_id: item.zoho_item_id || null,
        name: item.name,
        quantity: item.quantity,
        rate: item.unit_price,
        item_total: item.subtotal
      })),
      created_time: new Date().toISOString(),
      _dry_run: true
    }
  };
}

// ─── META ──────────────────────────────────────────────────────────────────────

// Aug 27, 2026: while ZOHO_TEST_CUSTOMER_IDS is set, this app is restricted
// to the designated TEST customer(s) for creating live Zoho Sales Orders
// (safety gate for testing against the real company Zoho — see
// customers.controller.js and the hard server-side check in create/submit
// below). The order-creation dropdown only ever shows those customers
// while the gate is on, so a MedRep never picks one that will be rejected.
// Leave ZOHO_TEST_CUSTOMER_IDS unset to see/select every local customer, as
// before.
//
// Aug 31, 2026 (6): widened from one id to a list — see checkTestCustomerGate.
exports.getCustomers = async (req, res, next) => {
  try {
    const dryRun = isDryRunMode();
    // Dry run bypasses the gate everywhere (see checkTestCustomerGate), so
    // the dropdown shows every customer too — no point filtering it down
    // when no order created here can ever reach Zoho anyway.
    const testZohoIds = dryRun ? [] : getTestCustomerZohoIds();

    // Sep 2, 2026: active customers by default, with ?include_inactive=true
    // to see the rest — the same shape getProducts already uses for inactive
    // items, and for the same reason: "this client exists and is inactive in
    // Zoho" is far more useful to a MedRep than the client simply not
    // appearing and them assuming they mistyped the name. Inactive rows are
    // returned labelled (is_active = 0) and the form refuses to select one,
    // since Zoho rejects a Sales Order raised against an inactive contact.
    const includeInactive = req.query.include_inactive === 'true';

    // Sep 2, 2026 (2): SEARCH AND LIMIT, server-side.
    //
    // This used to return every customer, unbounded. That was survivable at
    // a few hundred and became unusable the moment the real org synced in:
    // ~95,000 rows of SELECT * shipped to the browser on page load, then
    // re-filtered in JavaScript on every keystroke, then rendered as
    // however many thousand <li> a one-letter query matches. The order
    // form's customer box lagged for exactly that reason.
    //
    // The Clients Directory already solved this — its suggestion dropdown
    // is a small `limit`-bounded server query (see customers.controller.js's
    // getCustomersOverview). This brings the order form in line.
    const search = (req.query.search || '').trim();
    const category = (req.query.category || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 25));

    const where = [];
    const params = [];
    if (!includeInactive) where.push('is_active = 1');
    if (testZohoIds.length) {
      where.push(`zoho_contact_id IN (${testZohoIds.map(() => '?').join(',')})`);
      params.push(...testZohoIds);
    }
    if (search) {
      where.push('(name LIKE ? OR contact_person LIKE ? OR contact_number LIKE ? OR email LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like, like, like);
    }
    if (category) {
      where.push('category = ?');
      params.push(category);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    // Active first, so the ones a MedRep can actually order for are never
    // buried under inactive ones with alphabetically earlier names.
    const customers = await db
      .prepare(`SELECT * FROM customers ${whereSql} ORDER BY is_active DESC, name LIMIT ?`)
      .all(...params, limit);

    // So the UI can say "showing 25 of 1,240" rather than implying the list
    // is everything there is.
    const totalMatching = (await db
      .prepare(`SELECT COUNT(*) c FROM customers ${whereSql}`)
      .get(...params)).c;

    // How many the toggle would add, counted under the same gate so the
    // number always matches what turning it on actually shows.
    const inactiveWhere = ['is_active = 0'];
    if (testZohoIds.length) {
      inactiveWhere.push(`zoho_contact_id IN (${testZohoIds.map(() => '?').join(',')})`);
    }
    const inactiveCount = (await db
      .prepare(`SELECT COUNT(*) c FROM customers WHERE ${inactiveWhere.join(' AND ')}`)
      .get(...testZohoIds)).c;

    res.json({
      success: true,
      data: {
        customers,
        total_matching: totalMatching,
        limit,
        inactive_count: inactiveCount,
        includes_inactive: includeInactive,
        test_customer_gate_enabled: testZohoIds.length > 0,
        zoho_dry_run_enabled: dryRun
      }
    });
  } catch (err) { next(err); }
};

exports.getProducts = async (req, res, next) => {
  try {
    // Sep 1, 2026 (7): inactive products are returned too, so the order form
    // can LABEL them rather than silently omitting them. They are not
    // selectable there (Zoho rejects an inactive item on a Sales Order — see
    // the validation in create/submit), but "this medicine exists and is
    // deactivated in Zoho" is far more useful to a MedRep than the product
    // not appearing at all and them assuming they mistyped the name.
    const products = await db.prepare('SELECT * FROM products ORDER BY is_active DESC, name').all();
    res.json({ success: true, data: { products } });
  } catch (err) { next(err); }
};

/**
 * GET /api/orders/meta/salesperson — is the caller's Salesperson real?
 *
 * Sep 2, 2026. Zoho has "Salesperson" as a MANDATORY field on Sales Orders
 * in this org and matches it by name, so an order naming a Salesperson Zoho
 * has never heard of is rejected on submit — after the MedRep has filled in
 * the whole form. The order form asks this on open and warns instead.
 *
 * Read-only towards Zoho (listSalespersons), and answers cached for a few
 * minutes in salespersonService so re-opening the form doesn't re-read.
 *
 * Never fails the request: "could not reach Zoho" comes back as
 * checked:false rather than a 5xx, because not being able to check is not
 * the same as the name being wrong, and the form should say so precisely.
 */
/**
 * GET /api/orders/meta/medreps — who can this order be raised for?
 *
 * Sep 2, 2026. Only ever non-empty for an admin in TEST_MODE; everyone else
 * gets `{ enabled: false, medreps: [] }`. Deliberately a 200 with an empty
 * list rather than a 403: the order form calls this unconditionally and uses
 * `enabled` to decide whether to render the picker at all, so the BACKEND
 * decides who sees it. The alternative — the frontend checking
 * VITE_TEST_MODE — would put the same decision in two places that can drift,
 * and the one that matters is the server's, since it is the server that
 * honours or ignores `medrep_id` on create.
 *
 * `salesperson` comes along so the form can show what each choice would put
 * on the Zoho Sales Order without a second call per rep.
 *
 * Sep 5, 2026 (4): also hands back `salespersons` — Zoho's own known
 * Salesperson names — for the same gated group. Management (or admin in
 * Test Mode) can now type a Division/Salesperson manually instead of
 * picking a MedRep (medrep_id is optional again — see resolveOrderMedrep),
 * and the only safe way to let them type a Salesperson is to suggest names
 * Zoho already recognizes (same reasoning as salespersonService's module
 * comment) — create() independently re-verifies whatever is actually
 * submitted, so this list is a UI convenience, not the enforcement point.
 */
exports.getMedreps = async (req, res, next) => {
  try {
    const isAdmin = (req.user.role || '').toLowerCase() === 'admin';
    const isManagement = (req.user.role || '').toLowerCase() === 'management';
    // Sep 5, 2026: Management role (production) can pick a medrep.
    // Sep 9, 2026: so can Admin, in normal mode — see resolveOrderMedrep's
    // note for why the TEST_MODE-only restriction stopped making sense once
    // admin got the order form.
    // Sep 11, 2026: and a MedRep, so one rep can cover for another. Finance
    // and Dispatch stay disabled — they work orders, they do not raise them.
    const isMedrep = (req.user.role || '').toLowerCase() === 'medrep';
    // Sep 22, 2026: a team lead gets this picker too, but — unlike every
    // other role above, all deliberately unrestricted — scoped to their own
    // team below, not every MedRep in the system. See teamScopeService.js.
    const isTeamLead = (req.user.role || '').toLowerCase() === 'team_lead';
    const enabled = isManagement || isAdmin || isMedrep || isTeamLead;
    if (!enabled) {
      return res.json({ success: true, data: { enabled: false, medreps: [], salespersons: [] } });
    }
    const teamFilterIds = isTeamLead ? await teamScopeService.teamMedrepIds(req.user.id) : null;
    // A team lead with no MedReps assigned gets an empty (not unfiltered)
    // list — same fail-closed rule teamScopeService already applies to what
    // they can SEE.
    if (teamFilterIds && !teamFilterIds.length) {
      return res.json({ success: true, data: { enabled: true, medreps: [], salespersons: [] } });
    }
    // Oct 6, 2026: Leaders below a team lead (and, for Management/Admin, any Leader) can be
    // picked too — see resolveOrderMedrep. Oct 10, 2026: and by a MedRep, who could not find a
    // Leader (Mitzi) in the list. A team lead's own picker is still only their team (above).
    const medrepRows = await db
      .prepare(
        `SELECT id, name, email, display_name, division, sub_division, salesperson, role
         FROM users
         WHERE LOWER(role) IN ('medrep', 'team_lead') AND is_active = 1
           ${teamFilterIds ? `AND id IN (${teamFilterIds.map(() => '?').join(', ')})` : ''}
         ORDER BY COALESCE(NULLIF(TRIM(display_name), ''), name)`
      )
      .all(...(teamFilterIds || []));
    // Sep 11, 2026: each rep's whole Salesperson list, primary first
    // (`salesperson` above stays their primary), so the form can offer the
    // right ones when an order is raised for a rep who covers several.
    const lists = await salespersonService.listsByUser();
    const medreps = medrepRows.map((m) => ({ ...m, salespersons: salespersonService.salespersonsOf(lists, m) }));

    let salespersons = [];
    try {
      const names = await salespersonService.loadNames();
      salespersons = names.map((s) => s.salesperson_name).filter(Boolean);
    } catch (err) {
      // ── Zoho unreachable: fall back to the local copy ────────────────────
      //
      // Sep 11, 2026. This used to ship an empty list, on the reasoning that
      // "typing still works". It does not any more — the field is a PICKER
      // now, precisely because Zoho CREATES a Salesperson it does not
      // recognise rather than rejecting it, so free text quietly adds junk to
      // the org. An empty picker is simply an unusable field.
      //
      // And empty was never necessary: zoho_salespersons holds a copy of the
      // whole list, refreshed on every successful read (see
      // services/zohoSalespersonSync.js). Today it holds 198 names while Zoho
      // itself is rate-limited — exactly the situation the fallback is for.
      //
      // Inactive ones are included. They are real Salespersons Zoho already
      // has, an order may legitimately belong under one, and the alternative
      // is a rep unable to file an order because the colleague they are
      // covering for has left.
      console.warn('[SALESPERSONS] Zoho unreachable, using the local copy:', err.message);
      try {
        const rows = await db
          .prepare(
            `SELECT name FROM zoho_salespersons
              WHERE removed_at IS NULL AND TRIM(COALESCE(name, '')) <> ''
              ORDER BY is_active DESC, name`
          )
          .all();
        salespersons = rows.map((r) => r.name);
      } catch (dbErr) {
        // The copy is a convenience, not a guarantee. If it cannot be read
        // either, the picker is empty and says so on screen.
        console.error('[SALESPERSONS] local copy unreadable:', dbErr.message);
        salespersons = [];
      }
    }

    // Nov 16, 2026 (Aaron): the added departments this account is in, so the form can start a PAP
    // member's order as a Patient Assistance Program order. Never blocks the picker.
    let myDepartments = [];
    try { myDepartments = await require('../services/departmentsService').namesFor(req.user.id); } catch { myDepartments = []; }
    res.json({ success: true, data: { enabled: true, medreps, salespersons, my_departments: myDepartments } });
  } catch (err) { next(err); }
};

exports.getSalespersonStatus = async (req, res, next) => {
  try {
    const status = await salespersonService.statusForUser(req.user.id, {
      force: req.query.refresh === 'true'
    });
    res.json({ success: true, data: status });
  } catch (err) { next(err); }
};

// ─── LIST / GET ────────────────────────────────────────────────────────────────

/**
 * Whether a MedRep may see and act on an order.
 *
 * Sep 12, 2026. An order has TWO people with a claim to it once a rep can
 * raise one for a colleague:
 *
 *   medrep_id     who it BELONGS to  - whose numbers it counts toward, whose
 *                                      Salesperson goes to Zoho
 *   raised_by_id  who FILLED IT IN   - NULL unless those differ
 *
 * Both get the same access, and the reason is that anything less is
 * incoherent: the raiser typed every field, so they are the one who notices
 * the wrong quantity, chases the sync, and holds the receipt that has to be
 * attached. An order you can create but not submit is not a feature.
 *
 * Written once, here, because the comparison it replaces was inlined at seven
 * call sites plus a variant in paymentProof.controller.js. The attachment one
 * was missed when on-behalf ordering shipped, so an order saved while its file
 * was silently refused (GM-20260911-0003). Seven copies is seven chances to
 * miss it again.
 *
 * Roles that already see everything never reach this - callers checked
 * `role === 'medrep'` first - but it returns true for them anyway, so it is
 * safe to call unguarded.
 */
function canActOnOrder(user, order) {
  if (!user || !order) return false;
  if ((user.role || '').toLowerCase() !== 'medrep') return true;
  if (order.medrep_id != null && Number(order.medrep_id) === Number(user.id)) return true;
  return Boolean(order.raised_by_id) && Number(order.raised_by_id) === Number(user.id);
}

/**
 * Whether a user may CHANGE an order's contents, as opposed to look at it.
 *
 * Sep 12, 2026. canActOnOrder above answers "is this order yours", which was
 * the only question worth asking while the only people who could reach these
 * endpoints were the MedRep who owned the order and the roles that run the
 * process. It returns true for every non-MedRep role, so Finance and Dispatch
 * were free to edit any order that had not yet reached Zoho -- a draft's
 * delivery notes, its line items, or submitting it on the rep's behalf.
 *
 * Nothing in the UI offered them that, so it never happened. But Finance's
 * screen now lists every order at every stage, and a page that shows someone
 * an order should not be one permission bug away from letting them rewrite
 * it. Finance's one power over an order is confirming the customer's account,
 * which lives in finance.controller.js's verifyAccount and is unaffected.
 *
 * Reads still use canActOnOrder: seeing is not acting, and widening what
 * Finance can see was the whole point of the change that exposed this.
 */
function canEditOrder(user, order) {
  if (!canActOnOrder(user, order)) return false;
  const role = (user.role || '').toLowerCase();
  // Sep 22, 2026: 'team_lead' added. Sep 24, 2026: and narrowed. The Sep 22
  // version returned true for every Team Lead who got past requireOrderScope,
  // on the reasoning that scope had already limited them to their own team's
  // orders. That confused two different questions: scope answers "may you SEE
  // this order" (every order raised by anyone on your team), not "may you
  // CHANGE it". It let a Team Lead rewrite the details and line items of any
  // team member's order that hadn't reached Zoho yet — a role built to be
  // view-only on other people's orders. A Team Lead edits only what is theirs:
  // an order they raised, or one that is theirs outright. See
  // isTeamLeadsOwnOrder.
  if (role === 'team_lead') return isTeamLeadsOwnOrder(user, order);
  return role === 'medrep' || role === 'admin' || role === 'management';
}

/**
 * Sep 24, 2026: is this order the Team Lead's own to act on?
 *
 * Two ways it can be: they raised it for a team member (raised_by_id — the
 * same "who filled it in" field a MedRep raising for a colleague uses), or
 * they raised it for themselves (medrep_id is them, and raised_by_id stays
 * NULL because the two don't differ — see canActOnOrder's own note). Anything
 * else on their team is visible to them and nothing more.
 */
function isTeamLeadsOwnOrder(user, order) {
  if (!user || !order) return false;
  return (order.raised_by_id != null && Number(order.raised_by_id) === Number(user.id)) ||
    (order.medrep_id != null && Number(order.medrep_id) === Number(user.id));
}

exports.getAll = async (req, res, next) => {
  try {
    const { status, customer_type, page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = [];
    let params = [];

    // Sep 5, 2026: MedReps only see their own orders. Management sees all.
    // Other roles (finance, dispatch, admin) already see all (no filter).
    //
    // Sep 12, 2026: "their own" means owned OR raised. An order a rep raised
    // for a colleague appears for BOTH of them - it is the colleague's order,
    // but the rep who typed it in has to be able to find it again. Served by
    // idx_orders_raised_by, so the OR does not turn this into a scan.
    if (req.user.role === 'medrep') {
      where.push('(o.medrep_id = ? OR o.raised_by_id = ?)');
      params.push(req.user.id, req.user.id);
    }
    // Oct 10, 2026: a Team Lead sees their own team's orders (and their own), not every order.
    // The list never applied the scope the order page and My Team already use, so a Team Lead
    // fell through as "sees all". Fails closed: no team means only their own.
    if (req.user.role === 'team_lead') {
      const scope = await teamScopeService.teamScopeSql(req.user.id, 'o');
      where.push(scope.sql);
      params.push(...scope.params);
    }
    // Oct 3, 2026: a draft cancelled by Management is hidden from the back office;
    // only the people who raise orders (and see it as Cancelled) still list it.
    if (!['medrep', 'team_lead'].includes(req.user.role)) where.push('o.draft_cancelled_at IS NULL');
    // Oct 8, 2026: a deleted draft stays in their list for one day at most, even if the
    // daily cron has not erased it yet.
    else { where.push(`NOT ${deletedDraftPurge.EXPIRED_SQL}`); params.push(deletedDraftPurge.cutoff()); }
    if (status) {
      const statuses = String(status).split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.length > 1) {
        where.push('o.status = ANY(?)');
        params.push(statuses);
      } else if (statuses.length === 1) {
        where.push('o.status = ?');
        params.push(statuses[0]);
      }
    }
    if (req.query.dispatch_history === 'true' || req.query.dispatch_history === '1') {
      where.push("(o.status IN ('dispatched', 'tracking_shared', 'completed') OR COALESCE(d.tracking_number, '') <> '')");
    }
    if (customer_type) { where.push('o.customer_type = ?'); params.push(customer_type); }
    // Sep 15, 2026: Dispatch's "My orders" — the ones they cater. See
    // services/dispatchCater.js.
    if (req.query.catered === 'mine') {
      where.push(`o.id IN (${CATERED_SUBQUERY} AND last.actor_id = ?)`);
      params.push(req.user.id);
    }

    // Sep 25, 2026: free-text search across what a person recognises an order
    // by: its id, the customer, the Zoho Sales Order number, and the RECEIVER
    // (the name or contact number of whoever the delivery is for). Added for the
    // Dispatch "My Catered Orders" table, where a caller phones with a name and
    // no order id. Case-insensitive (db/pg.js turns LIKE into ILIKE), capped at
    // 100 characters, and %, _ and \ typed by the user are matched literally.
    const search = String(req.query.search || '').trim().slice(0, 100);
    if (search) {
      const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      // Dec 14, 2026: also the doctor and the products on the order (My Orders
      // filters). The product match is an EXISTS on order_items (indexed by
      // order_id) — ~1 ms inside one MedRep's orders.
      where.push(
        `(o.getmeds_order_id LIKE ? OR c.name LIKE ? OR o.zoho_so_number LIKE ?
          OR o.intake_receiver LIKE ? OR o.intake_contact_no LIKE ? OR o.intake_doctor LIKE ?
          OR EXISTS (SELECT 1 FROM order_items si JOIN products sp ON sp.id = si.product_id
                      WHERE si.order_id = o.id AND sp.name LIKE ?))`
      );
      params.push(like, like, like, like, like, like, like);
    }

    // Dec 14, 2026: date range on the order's created date, as Manila days
    // (YYYY-MM-DD). created_at is UTC ISO text, so each day is turned into its
    // UTC start; served by idx_orders_medrep_created / idx_orders_created_at.
    const manilaDayStart = (d) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) return null;
      const t = Date.parse(`${d}T00:00:00+08:00`);
      return Number.isFinite(t) ? new Date(t).toISOString() : null;
    };
    const fromIso = manilaDayStart(req.query.date_from);
    if (fromIso) { where.push('o.created_at >= ?'); params.push(fromIso); }
    const toStart = manilaDayStart(req.query.date_to);
    if (toStart) { where.push('o.created_at < ?'); params.push(new Date(Date.parse(toStart) + 86400000).toISOString()); }

    // Dec 14, 2026: sort (whitelisted — never interpolated from the request).
    const ORDER_BY = {
      newest: 'o.created_at DESC, o.id DESC',
      oldest: 'o.created_at ASC, o.id ASC',
      amount_desc: 'o.total_amount DESC NULLS LAST, o.id DESC',
      amount_asc: 'o.total_amount ASC NULLS LAST, o.id DESC'
    };
    const orderBy = ORDER_BY[req.query.sort] || ORDER_BY.newest;

    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const rawOrders = await db.prepare(`
      SELECT o.*, c.name as customer_name, c.type as customer_type_detail, c.category as customer_category,
             u.name as medrep_name,
             p.status as payment_status,
             r.name as raised_by_name,
             d.status as dispatch_status, d.tracking_number, d.courier,
             mc.mgmt_cater_event, mc.mgmt_cater_by_id, mc.mgmt_cater_by, mc.mgmt_cater_at
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      -- Sep 12, 2026: the raiser's name, so a rep who sees a colleague's order
      -- in their own list is told WHY it is there rather than left to wonder.
      -- NULL for the ordinary order, which is what the UI keys off.
      LEFT JOIN users r ON o.raised_by_id = r.id
      LEFT JOIN payments p ON o.id = p.order_id
      LEFT JOIN dispatch_records d ON o.id = d.order_id
      LEFT JOIN LATERAL (
        SELECT m.event_type AS mgmt_cater_event, m.actor_id AS mgmt_cater_by_id,
               m.actor_name AS mgmt_cater_by, m.created_at AS mgmt_cater_at
          FROM order_events m
         WHERE m.order_id = o.id AND m.event_type IN ('MANAGEMENT_CATERED', 'MANAGEMENT_RELEASED')
         ORDER BY m.id DESC LIMIT 1
      ) mc ON TRUE
      ${whereClause}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...params, parseInt(limit), offset);
    const orders = rawOrders.map(({
      mgmt_cater_event: mcEv, mgmt_cater_by_id: mcById, mgmt_cater_by: mcBy, mgmt_cater_at: mcAt,
      ...o
    }) => ({
      ...o,
      management_catered: mcEv === 'MANAGEMENT_CATERED' ? { by: mcBy, by_id: mcById, at: mcAt } : null
    }));

    // Joins customers as well now: the search clause filters on c.name, and a
    // count over `orders o` alone would fail the moment anyone typed a search.
    const totalRow = await db.prepare(
      `SELECT COUNT(*) as total FROM orders o LEFT JOIN customers c ON o.customer_id = c.id LEFT JOIN dispatch_records d ON o.id = d.order_id ${whereClause}`
    ).get(...params);

    res.json({
      success: true,
      data: {
        orders,
        pagination: {
          total: totalRow.total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(totalRow.total / parseInt(limit))
        }
      }
    });
  } catch (err) { next(err); }
};

exports.getById = async (req, res, next) => {
  try {
    const loadOrder = async () => await db.prepare(`
      SELECT o.*, c.name as customer_name, c.contact_person, c.contact_number,
             c.address as customer_address,
             -- Dec 15, 2026: a NEW customer (not in Zoho yet) is shown as such on the order page.
             c.zoho_contact_id as customer_zoho_contact_id, c.zoho_sync_status as customer_zoho_sync_status,
             COALESCE(NULLIF(TRIM(c.tin), ''), NULLIF(TRIM(o.intake_tin), '')) as tin,
             c.lto_license_number,
             u.name as medrep_name, u.email as medrep_email, u.salesperson as salesperson_name,
             r.name as raised_by_name
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      LEFT JOIN users r ON o.raised_by_id = r.id
      WHERE o.id = ?
    `).get(req.params.id);

    let order = await loadOrder();

    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    // Sep 5, 2026: MedReps can only see their own orders. Management can
    // see any medrep's order. Other roles can see all orders.
    if (!canActOnOrder(req.user, order)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }

    // Sep 11, 2026: a division-scoped manager can only open an order in their
    // own divisions.
    //
    // This check is the reason the feature is not just a filter on the orders
    // list. A list filter hides rows from a table and stops there — the URL
    // still works, and /orders/41207 would happily render a division the
    // viewer has no business seeing. Anyone who has ever pasted an order link
    // into a chat would find it.
    //
    // Sep 21, 2026: a Team Lead's rule is person-based (their assigned
    // MedReps), not division-based, so it gets its own check — same reasoning
    // as requireOrderScope's duplicate of this check in middleware/auth.js.
    if (req.user.role === 'team_lead') {
      if (!(await teamScopeService.canAccessOrder(req.user, order))) {
        return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
      }
    } else if (!(await canAccessOrder(req.user, order))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }

    // Sep 1, 2026 (3): pull this order's current state from Zoho before
    // answering, so the trail a human is looking at is up to date without
    // them clicking "Sync from Zoho" first. Throttled by
    // orders.last_reconciled_at (see zohoAutoSyncService) — the frontend
    // re-fetches on a timer, and without a cooldown one open Order Detail
    // page would produce a continuous stream of Zoho reads for one order.
    //
    // Deliberately best-effort: reconcileOrder never throws, and a failure is
    // ignored here. Zoho being unreachable must not turn viewing an order
    // into an error page — the poller will catch it up shortly, and the
    // reason is in the server log either way.
    //
    // Sep 1, 2026 (4): the whole block is wrapped, and bounded by a timeout.
    // The first version was neither, and it broke this page the same day: the
    // stamp write threw "no such column: last_reconciled_at" on a database
    // that hadn't been migrated yet, the exception escaped, and Order Detail
    // showed "Failed to load order" — a convenience feature taking down the
    // page whose entire job is displaying the order.
    //
    // The rule now: showing the order is the contract, refreshing it is a
    // bonus. NOTHING in here — a missing column, a Zoho outage, a slow
    // response — may prevent the order from being returned. The timeout
    // matters as much as the catch: a Zoho call that hangs for 30 seconds
    // would otherwise leave the user staring at a spinner. If we stop waiting,
    // the reconcile still finishes in the background and its results show up
    // on the next load; the poller is the backstop either way.
    try {
      if (await shouldRefreshOnOpen(order)) {
        const reconcile = reconcileOrderFully({
          orderId: order.id,
          actorId: req.user?.id || null,
          actorName: `${req.user?.name || 'User'} (opened the order)`,
          source: 'page_open'
        });
        const timeout = new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), OPEN_REFRESH_TIMEOUT_MS));
        const outcome = await Promise.race([reconcile, timeout]);

        if (outcome?.timedOut) {
          console.warn(`[ORDER_OPEN] Zoho refresh for order ${order.id} exceeded ${OPEN_REFRESH_TIMEOUT_MS}ms — serving what we have.`);
          // Stamp anyway once it eventually lands, so a permanently slow Zoho
          // doesn't make every page load start another overlapping call.
          reconcile.then(async () => await markRefreshed(order.id)).catch(() => {});
        } else {
          await markRefreshed(order.id);
        }
        order = (await loadOrder()) || order;
      }
    } catch (err) {
      console.warn(`[ORDER_OPEN] Zoho refresh for order ${order.id} failed (order still served): ${err.message}`);
    }

    const items = await db.prepare(`
      SELECT oi.*, p.name as product_name, p.sku, p.unit
      FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
    `).all(order.id);

    if (items.length && (await hasColumn('order_item_batches', 'order_item_id'))) {
      const batchRows = await db.prepare(
        'SELECT order_item_id, batch_number, expiry_date, quantity FROM order_item_batches WHERE order_id = ? ORDER BY id'
      ).all(order.id);
      const byItem = new Map();
      for (const b of batchRows || []) {
        if (!byItem.has(b.order_item_id)) byItem.set(b.order_item_id, []);
        byItem.get(b.order_item_id).push(b);
      }
      for (const it of items) {
        it.batches = byItem.get(it.id) || [];
      }
    }

    const payment = await db.prepare(`
      SELECT p.*, u.name as verified_by_name
      FROM payments p
      LEFT JOIN users u ON p.verified_by = u.id
      WHERE p.order_id = ?
    `).get(order.id);

    const dispatch = await db.prepare(`
      SELECT d.*, u.name as dispatched_by_name
      FROM dispatch_records d
      LEFT JOIN users u ON d.dispatched_by = u.id
      WHERE d.order_id = ?
    `).get(order.id);

    const events = await db.prepare(
      'SELECT * FROM order_events WHERE order_id = ? ORDER BY created_at ASC, id ASC'
    ).all(order.id);

    // Sep 10, 2026 (2c): `events` is unchanged — anything already reading it
    // keeps working — and `timeline` is the derived pipeline view beside it.
    // Derived on read rather than stored, so re-tiering an event type later is
    // one edit to SPINE and every existing order re-reads correctly.
    // Sep 15, 2026: whether the order page offers "Re-submit for
    // verification" — only on a hold Finance put on. The endpoint checks the
    // same thing again; this only decides whether to show the button.
    // Sep 19, 2026: widened from "only a Finance hold" — resubmit now also
    // covers a hold or exception Management put on, resolved the same way
    // "Resume order" resolves one (statusBeforeHold, right below) rather than
    // returning to Finance specifically. True whenever the MedRep's own
    // resubmit would actually succeed: a genuine Finance hold, or any other
    // hold/exception whose prior stage the trail can name.
    const isFinHold = order.status === 'on_hold' ? await isFinanceHold(order) : false;
    // Sep 15, 2026: where "Resume order" would take a held order back to.
    const resumeTo = ['on_hold', 'exception'].includes(order.status) ? await statusBeforeHold(order.id) : null;
    const resubmittable = isFinHold || (['on_hold', 'exception'].includes(order.status) && resumeTo != null);

    // Sep 15, 2026: the tracking number Dispatch typed in (the latest one),
    // for the Dispatch tab — Zoho's own number is on `dispatch` above.
    const lastTracking = [...events].reverse().find((e) => e.event_type === 'DISPATCH_TRACKING_ADDED');
    let enteredTracking = null;
    if (lastTracking) {
      try {
        const m = JSON.parse(lastTracking.metadata || '{}');
        enteredTracking = { courier: m.courier || null, tracking_number: m.tracking_number || null, by: lastTracking.actor_name, at: lastTracking.created_at };
      } catch {
        enteredTracking = null;
      }
    }

    // Sep 15, 2026: Dispatch's hold on the order (a flag — see
    // dispatch.controller.js holdOrder), so the MedRep sees why and what to fix.
    const lastDispatchHold = [...events].reverse().find((e) => ['DISPATCH_HOLD', 'DISPATCH_HOLD_LIFTED'].includes(e.event_type));
    let dispatchHold = null;
    if (lastDispatchHold && lastDispatchHold.event_type === 'DISPATCH_HOLD') {
      let reason = null;
      try {
        reason = JSON.parse(lastDispatchHold.metadata || '{}').reason || null;
      } catch {
        reason = null;
      }
      dispatchHold = { reason, by: lastDispatchHold.actor_name, at: lastDispatchHold.created_at };
    }

    // Sep 15, 2026: the last time Management sent this order back — who and
    // why — for the order page's "Sent back by Management · Veronica" and,
    // once resubmitted, Management's "this is a resubmission" note.
    const lastSentBack = [...events].reverse().find((e) => e.event_type === 'MANAGEMENT_SENT_BACK');
    let sentBackInfo = null;
    if (lastSentBack) {
      let reason = null;
      try {
        reason = JSON.parse(lastSentBack.metadata || '{}').reason || null;
      } catch {
        reason = null;
      }
      sentBackInfo = { by: lastSentBack.actor_name, at: lastSentBack.created_at, reason: reason || order.exception_reason || null };
    }

    // Sep 22, 2026: a split-invoicing order's SECOND Sales Order(s) — see
    // services/orderSplitService.js. Empty array for every order without
    // one, which is the overwhelming default and needs the frontend to
    // change nothing.
    // Dec 21, 2026: a voided split Sales Order is not part of the order any more, so `splits` stays
    // the live ones (Finance, Dispatch and the print read it); the page lists voided ones apart.
    const { rows: allSplits } = await getSplitsForOrder(order.id, { includeRemoved: true });
    const splits = allSplits.filter(isActiveSplit);
    const voidedSplits = allSplits.filter((s) => !isActiveSplit(s));

    // Dec 3, 2026: which Management user is currently catering this order.
    const lastMgmtCater = [...events].reverse().find((e) => ['MANAGEMENT_CATERED', 'MANAGEMENT_RELEASED'].includes(e.event_type));
    const managementCatered = lastMgmtCater && lastMgmtCater.event_type === 'MANAGEMENT_CATERED'
      ? { by: lastMgmtCater.actor_name, by_id: lastMgmtCater.actor_id, at: lastMgmtCater.created_at }
      : null;

    res.json({
      success: true,
      data: {
        order: { ...order, finance_hold: isFinHold, resubmittable, resume_to: resumeTo, entered_tracking: enteredTracking, sent_back: sentBackInfo, dispatch_hold: dispatchHold, management_catered: managementCatered, cancel_request: await cancelRequestService.latestCancelRequest(order), rx: await rxStatusForOrder(order), refund_request: await refundRequestService.latestForOrder(order.id).catch(() => null) },
        items,
        payment,
        dispatch,
        splits,
        voided_splits: voidedSplits,
        events: events.map((e) => ({ ...e, tier: tierOf(e.event_type) })),
        timeline: buildTimeline(order, events, splits)
      }
    });
  } catch (err) { next(err); }
};

// Best-effort printable SO payload: returns Hub order/items/splits and, when
// Zoho is reachable, enriches each entity's Sales Order with live Zoho fields
// (Strength, Medicine Form, Terms & Conditions, Status, exact line items).
exports.getPrintableSalesOrders = async (req, res, next) => {
  try {
    const order = await db.prepare(`
      SELECT o.*, c.name as customer_name, c.contact_person, c.contact_number,
             c.address as customer_address,
             COALESCE(NULLIF(TRIM(c.tin), ''), NULLIF(TRIM(o.intake_tin), '')) as tin,
             c.lto_license_number,
             u.name as medrep_name, u.email as medrep_email, u.salesperson as salesperson_name
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      WHERE o.id = ?
    `).get(req.params.id);

    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (!canActOnOrder(req.user, order)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }
    if (req.user.role === 'team_lead') {
      if (!(await teamScopeService.canAccessOrder(req.user, order))) {
        return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
      }
    } else if (!(await canAccessOrder(req.user, order))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }

    const items = await db.prepare(`
      SELECT oi.*, p.name as product_name, p.sku, p.unit, p.zoho_item_id, p.tax_name, p.tax_percentage
      FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
      ORDER BY oi.id ASC
    `).all(order.id);
    const { rows: splits } = await getSplitsForOrder(order.id);

    const primaryKey = normalizeEntityKey(order.invoicing_from) || 'GPI';
    const soTargets = [];
    if (order.zoho_so_id && !String(order.zoho_so_id).startsWith('DRYRUN-')) {
      soTargets.push({ entityKey: primaryKey, zohoSoId: order.zoho_so_id });
    }
    for (const s of splits || []) {
      const k = normalizeEntityKey(s.invoicing_from);
      if (k && s.zoho_so_id && !String(s.zoho_so_id).startsWith('DRYRUN-')) {
        soTargets.push({ entityKey: k, zohoSoId: s.zoho_so_id });
      }
    }

    const zohoSalesOrdersByEntity = {};
    if (soTargets.length > 0 && typeof zoho?.getSalesOrder === 'function') {
      const customFieldVal = (list, apiName) => {
        if (!Array.isArray(list)) return '';
        const found = list.find((f) => f && f.api_name === apiName);
        return String(found?.value_formatted ?? found?.value ?? '').trim();
      };
      const fetchOne = async ({ entityKey, zohoSoId }) => {
        try {
          const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 4000));
          const resSo = await Promise.race([zoho.getSalesOrder(zohoSoId), timeout]);
          const so = resSo?.salesorder;
          if (!so) return;
          zohoSalesOrdersByEntity[entityKey] = {
            salesorder_id: so.salesorder_id,
            salesorder_number: so.salesorder_number,
            template_name: so.template_name || null,
            status: so.status || null,
            date: so.date || null,
            shipment_date: so.shipment_date || null,
            reference_number: so.reference_number || null,
            payment_terms_label: so.payment_terms_label || null,
            delivery_method: so.delivery_method || null,
            salesperson_name: so.salesperson_name || null,
            customer_name: so.customer_name || null,
            doctor_name: customFieldVal(so.custom_fields, 'cf_doctor_name') || null,
            notes: so.notes || null,
            terms: so.terms || null,
            is_inclusive_tax: so.is_inclusive_tax,
            sub_total: so.sub_total,
            tax_total: so.tax_total,
            taxes: Array.isArray(so.taxes) ? so.taxes : [],
            total: so.total,
            line_items: Array.isArray(so.line_items)
              ? so.line_items.map((li) => ({
                  line_item_id: li.line_item_id,
                  item_id: li.item_id || null,
                  sku: li.sku || null,
                  name: li.name,
                  description: li.description || '',
                  strength: customFieldVal(li.item_custom_fields, 'cf_strength') || '',
                  medicine_form: customFieldVal(li.item_custom_fields, 'cf_medicine_form_1') || '',
                  quantity: Number(li.quantity || 0),
                  unit: li.unit || 'pcs',
                  rate: Number(li.rate || 0),
                  item_total: Number(li.item_total || 0),
                  tax_name: li.tax_name || '',
                  tax_percentage: Number(li.tax_percentage || 0)
                }))
              : []
          };
        } catch {
          // Best-effort only: print still succeeds from Hub DB data
        }
      };
      await Promise.all(soTargets.map(fetchOne));
    }

    res.json({
      success: true,
      data: {
        order,
        items,
        splits,
        zoho_sales_orders_by_entity: zohoSalesOrdersByEntity
      }
    });
  } catch (err) { next(err); }
};

// ─── ZOHO RECONCILE (manual fallback for a missed webhook) ────────────────────
//
// The webhook in webhook.controller.js is the primary way this app hears
// "the Sales Order was confirmed in Zoho" — but it only arrives if the
// backend + ngrok tunnel were actually running and reachable at the exact
// moment Finance clicked Confirm. If they weren't (dev server restarted,
// ngrok's free-tier URL rotated, whatever), Zoho does not retry, and the
// confirmation silently never reaches this app — the order's audit trail
// just stops at "ORDER SUBMITTED" even though Zoho itself shows Confirmed.
//
// This endpoint is the fallback: it asks Zoho directly for this order's
// Sales Order right now and, if Zoho reports it Confirmed/Open (or
// Void/Cancelled) but that hasn't been logged yet, backfills the exact same
// audit trail entry + notification the webhook would have written — same
// event type, same status transition, just stamped with the current time
// (Zoho's API doesn't expose *when* the SO was confirmed, only its current
// state, so "the moment this was noticed" is the closest available
// timestamp). Idempotent — safe to call repeatedly.
exports.syncFromZoho = async (req, res, next) => {
  try {
    // Sep 1, 2026 (3): the reconcile logic that used to live here now lives in
    // services/zohoReconcileService.js, so the background poller and the
    // refresh-on-open path run the exact same code as this button rather than
    // a second copy that would drift. All that is left here is what is
    // genuinely HTTP: who is allowed to ask, and what the response looks like.
    const owner = await db.prepare('SELECT medrep_id, raised_by_id FROM orders WHERE id = ?').get(req.params.id);
    if (!owner) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    // Sep 5, 2026: MedReps can sync only their own orders. Management can sync any.
    if (!canActOnOrder(req.user, owner)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }
    // Sep 24, 2026: a Team Lead can SEE their team's orders but only act on
    // their own — this writes to the order, so it follows the edit rule.
    if ((req.user.role || '').toLowerCase() === 'team_lead' && !isTeamLeadsOwnOrder(req.user, owner)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }

    const result = await reconcileOrder({
      orderId: req.params.id,
      actorId: req.user?.id || null,
      actorName: `${req.user?.name || 'User'} (manual Zoho sync)`,
      source: 'manual_reconcile'
    });

    if (!result.ok) {
      const status = result.code === 'NOT_FOUND' ? 404 : result.code === 'NO_ZOHO_SO' ? 400 : 502;
      return res.status(status).json({ success: false, error: { code: result.code, message: result.message } });
    }

    // Sep 26, 2026: a split-invoicing order has a SECOND Sales Order that the
    // reconcile above never looked at. Pull it too: its items and total, invoice,
    // package and shipment. No-op (one query) for an order that is not split.
    const splitResult = await reconcileSplitOrders({
      orderId: req.params.id,
      actorName: `${req.user?.name || 'User'} (manual Zoho sync)`,
      source: 'manual_reconcile'
    });
    if (splitResult.changed) result.order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);

    // Sep 9, 2026: also mirror Zoho's OWN history log for this Sales Order.
    //
    // The reconcile above is inference — it compares Zoho's current state
    // against the local row and records the differences, which gives the
    // milestones but never their timestamps or the people behind them (the
    // comment on this endpoint has said as much since Sep 1: "Zoho's API
    // doesn't expose *when* the SO was confirmed"). It does, in a different
    // endpoint: the Sales Order's Comments & History. This pulls it.
    //
    // Best-effort and idempotent by Zoho's comment id, so a failure here
    // never turns a successful sync into an error response, and pressing the
    // button repeatedly does not grow duplicate entries.
    const logsAdded = await ingestSalesOrderLogs({
      orderId: req.params.id,
      salesorderId: result.order?.zoho_so_id,
      source: 'manual_reconcile'
    });
    // Sep 10, 2026: this now writes CLASSIFIED milestones with Zoho's own
    // timestamps and the real person's name, rather than a generic copy of
    // every line — see services/zohoHistoryService.js.

    // Re-read only when the log actually added something — the events array
    // reconcileOrder already returned is otherwise still current.
    const events = logsAdded || splitResult.changed
      ? await db.prepare('SELECT * FROM order_events WHERE order_id = ? ORDER BY created_at ASC, id ASC').all(req.params.id)
      : result.events;

    res.json({
      success: true,
      data: {
        action: result.action,
        zoho_status: result.zohoStatus,
        order: result.order,
        events,
        splits: splitResult.splits,
        zoho_log_entries_added: logsAdded || 0
      }
    });
  } catch (err) { next(err); }
};

// ─── BULK IMPORT: every Sales Order that exists in Zoho ───────────────────────
//
// Sep 9, 2026. The reconcile above answers "is this order up to date with
// Zoho". These two answer the bigger question behind it: can this app show
// EVERY order, including the ones raised directly in Zoho, with the history
// Zoho has for each. See services/zohoOrderImportService.js.
//
// Read-only toward Zoho — three GETs (list, detail, comments) and no write of
// any kind, same as every other pull in this app.

/**
 * POST /api/orders/import-from-zoho/start?mode=quick|full
 *
 * Starts the import in the background and returns a job id immediately (202),
 * exactly like the Clients Directory and Inventory pulls — poll progress at
 * GET /api/sync-jobs/:jobId. Blocking the request was never an option here:
 * one order costs two Zoho round trips plus the local writes, so even a
 * few hundred of them runs for minutes.
 */
exports.startImportJob = async (req, res) => {
  const mode = String(req.query.mode || '').toLowerCase();
  if (mode !== 'quick' && mode !== 'full') {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_MODE', message: 'Query param "mode" must be "quick" or "full".' }
    });
  }

  const job = syncJobs.createJob({ type: 'salesorders', mode });

  // No `total` estimate seeded from the previous run, unlike the customers
  // job — deliberately, and it is worth saying why, because copying that
  // pattern here produces a visibly wrong bar.
  //
  // There, every contact fetched is a contact written, so the count found by
  // the walk IS the total. Here it is not: the walk finds however many Sales
  // Orders the org has, and only the first IMPORT_MAX of them are processed.
  // An org with 5,000 Sales Orders and a 500 cap would seed a total from the
  // fetched count and then pin the bar at 99% for the entire run.
  //
  // So the two phases are reported differently instead of being forced onto
  // one scale: the walk has no total and shows an indeterminate "N found so
  // far" (see SyncProgressIndicator), and the real total is set once the
  // number actually being processed is known.
  res.status(202).json({ success: true, data: { job_id: job.id, mode } });

  // Fire-and-forget — the response above has already gone out. Everything
  // below only updates the in-memory job and the local database.
  (async () => {
    try {
      const result = await importSalesOrders({
        mode,
        // Phase 1, the list walk: a running count, no total.
        onFetched: (n) => syncJobs.updateProgress(job.id, { processed: n }),
        // Phase 2: the count that matters is now known, so this is a real
        // percentage of real work rather than a fraction of an estimate.
        onProgress: (done, total) => syncJobs.updateProgress(job.id, { processed: done, total })
      });
      syncJobs.finishJob(job.id, result);
    } catch (err) {
      console.error('[ORDERS] Zoho Sales Order import job failed:', err);
      syncJobs.failJob(job.id, err);
    }
  })();
};

/**
 * GET /api/orders/import-from-zoho/status
 *
 * What the last import did, so the button can say when it last ran and how
 * much of the Orders list came from Zoho rather than from this app. Pure
 * local read — makes no Zoho calls at all, so it is free to poll.
 */
exports.getImportStatus = async (req, res, next) => {
  try {
    const adopted = await db
      .prepare("SELECT COUNT(*) AS c FROM orders WHERE getmeds_order_id LIKE 'ZOHO-%'").get();
    // Sep 10, 2026: counted by ORIGIN, not by event type. Zoho history entries
    // used to all be a generic 'ZOHO_LOG'; they are now classified into the
    // same milestone types the reconcile writes (see zohoHistoryService), so
    // the only thing that distinguishes one is that it came from a Zoho
    // comment — which is exactly what zohoCommentId records.
    const logged = await db
      .prepare(`SELECT COUNT(*) AS c FROM order_events WHERE metadata LIKE '%"zohoCommentId"%'`).get();
    // The two-tier import's backlog: orders that are here and correct, but so
    // far only from Zoho's list summary — no line items, no history yet. Not
    // an error state; see schema.pg.sql's zoho_detail_synced_at comment.
    const awaiting = await db
      .prepare('SELECT COUNT(*) AS c FROM orders WHERE zoho_so_id IS NOT NULL AND zoho_detail_synced_at IS NULL')
      .get();

    res.json({
      success: true,
      data: {
        imported_orders: adopted?.c || 0,
        zoho_log_entries: logged?.c || 0,
        awaiting_detail: awaiting?.c || 0,
        last_full_import_at: await getSyncState('salesorders_last_full_sync_at'),
        last_full_import_total: parseInt(await getSyncState('salesorders_last_full_total'), 10) || null,
        per_run_limit: IMPORT_MAX,
        zoho_mode: zoho.mode
      }
    });
  } catch (err) { next(err); }
};

// Manual, on-demand PUSH of a failed Zoho Sales Order sync — the opposite
// direction from syncFromZoho above (which pulls). Added Aug 30, 2026 when
// the automatic 30s background retry loop (zohoRetryService.start(), see
// server.js) was switched off by default: a failed sync used to keep
// retrying itself forever, filling the audit timeline with repeats while a
// real problem was being diagnosed. This is the replacement — a single
// explicit retry per click, with no backoff window to wait out (unlike the
// background loop, it ignores zoho_sync_queue.next_attempt_at and
// zoho_sync_queue.status entirely, so it works even on a row already
// marked 'failed_permanent' after exhausting its automatic attempts).
/**
 * Nov 13, 2026: Retry Zoho Sync on an order whose Sales Order already exists but whose
 * CONFIRM failed at Finance's verify (Zoho refused with "You are not authorized to perform
 * this operation" — a cancelled access token, see LiveZohoAdapter._fetchAuthed). It used to
 * answer "nothing to create again — confirm it in Zoho Books", so Dispatch had to go into Zoho
 * for it. Now it confirms it: only once Finance has verified the order, reading Zoho first,
 * and only calling confirm while the Sales Order is still a draft there.
 * `split` = an order_split_sales_orders row, or null for the primary Sales Order.
 */
const FINANCE_CLEARED = ['ready_for_draft_invoice', 'ready_for_invoice_sent', 'ready_for_dispatch', 'picking_packing', 'dispatched', 'tracking_shared'];
async function confirmExistingSalesOrder(req, res, order, split = null) {
  const soId = split ? split.zoho_so_id : order.zoho_so_id;
  const soNumber = (split ? split.zoho_so_number : order.zoho_so_number) || soId;
  const label = split ? `${soNumber} (${split.invoicing_from})` : soNumber;
  if (!FINANCE_CLEARED.includes(order.status)) {
    return res.status(409).json({
      success: false,
      error: { code: 'NOT_VERIFIED', message: `Sales Order ${label} is confirmed when Finance verifies this order, and that has not happened yet.` }
    });
  }
  const cust = await db.prepare('SELECT zoho_contact_id FROM customers WHERE id = ?').get(order.customer_id);
  const guard = zohoWriteMode(cust && cust.zoho_contact_id);
  if (guard && guard.mode === 'blocked') {
    return res.status(409).json({ success: false, error: { code: 'ZOHO_WRITE_BLOCKED', message: guard.message } });
  }

  let already = false;
  if (!(guard && guard.mode === 'dry-run')) {
    try {
      const so = (await zoho.getSalesOrder(soId))?.salesorder;
      const st = String(so?.status || '').toLowerCase();
      if (['void', 'cancelled'].includes(st)) {
        return res.status(409).json({ success: false, error: { code: 'SO_VOID', message: `Sales Order ${label} is ${st} in Zoho, so it cannot be confirmed.` } });
      }
      if (st && st !== 'draft') already = true;
      else already = Boolean((await zoho.confirmSalesOrder(soId))?.alreadyConfirmed);
    } catch (err) {
      return res.status(502).json({ success: false, error: { code: 'ZOHO_CONFIRM_FAILED', message: `Zoho did not confirm Sales Order ${label}: ${err.message}` } });
    }
  }

  const now = new Date().toISOString();
  if (split) {
    await db.prepare("UPDATE order_split_sales_orders SET zoho_so_status = 'confirmed', zoho_sync_status = 'synced', zoho_sync_error = NULL, updated_at = ? WHERE id = ?").run(now, split.id);
  } else {
    await db.prepare("UPDATE orders SET zoho_so_status = 'confirmed', zoho_sync_status = 'synced', updated_at = ? WHERE id = ?").run(now, order.id);
  }
  await db.prepare("UPDATE zoho_sync_queue SET status = 'succeeded', updated_at = ? WHERE order_id = ? AND status = 'pending' AND invoicing_from IS NOT DISTINCT FROM ?")
    .run(now, order.id, split ? split.invoicing_from : null);
  await logEvent({
    orderId: order.id, eventType: 'ZOHO_SO_CONFIRMED', oldStatus: order.status, newStatus: order.status,
    actorId: req.user.id, actorName: req.user.name || req.user.email,
    notes: already
      ? `Sales Order ${label} was already confirmed in Zoho; marked as synced by Retry Zoho Sync.`
      : `Sales Order ${label} confirmed in Zoho by Retry Zoho Sync (the confirm at Finance's verify had failed).`,
    metadata: { zohoSalesOrderId: soId, invoicingFrom: split ? split.invoicing_from : null, alreadyConfirmed: already, via: 'retry_zoho_sync' }
  });
  const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
  const updatedSplit = split ? await db.prepare('SELECT * FROM order_split_sales_orders WHERE id = ?').get(split.id) : undefined;
  return res.json({ success: true, data: { order: updatedOrder, split: updatedSplit, result: { outcome: already ? 'already_confirmed' : 'confirmed' } } });
}

exports.retryZohoSync = async (req, res, next) => {
  try {
    const order = await db.prepare(`
      SELECT o.*, c.name as customer_name, u.name as medrep_name, u.email as medrep_email, u.id as medrep_user_id
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      WHERE o.id = ?
    `).get(req.params.id);

    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    // Sep 5, 2026: MedReps can retry only their own orders. Management can retry any.
    if (!canActOnOrder(req.user, order)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }
    // Sep 24, 2026: this one creates a real Sales Order in Zoho, so a Team
    // Lead gets it only on an order that is theirs (see isTeamLeadsOwnOrder).
    if ((req.user.role || '').toLowerCase() === 'team_lead' && !isTeamLeadsOwnOrder(req.user, order)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Access denied' } });
    }
    const requestedInvoicingFrom = (req.body?.invoicing_from || req.query?.invoicing_from || '').trim() || null;

    // Oct 27, 2026: If a split entity was requested, retry that split entity
    if (requestedInvoicingFrom) {
      const split = await db.prepare(
        "SELECT * FROM order_split_sales_orders WHERE order_id = ? AND invoicing_from = ? AND COALESCE(zoho_so_status, '') NOT IN ('cancelled', 'deleted')"
      ).get(order.id, requestedInvoicingFrom);

      if (!split) {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: `No split Sales Order record found for ${requestedInvoicingFrom}` }
        });
      }

      // Nov 13, 2026: it exists, so what is left to do is confirm it.
      if (split.zoho_so_id) return confirmExistingSalesOrder(req, res, order, split);

      let row = await db.prepare(`
        SELECT * FROM zoho_sync_queue WHERE order_id = ? AND invoicing_from = ? ORDER BY created_at DESC LIMIT 1
      `).get(order.id, requestedInvoicingFrom);

      if (!row) {
        await zohoRetryService.enqueue({ orderId: order.id, payload: {}, error: 'Manual retry queued', invoicingFrom: requestedInvoicingFrom });
        row = await db.prepare(`
          SELECT * FROM zoho_sync_queue WHERE order_id = ? AND invoicing_from = ? ORDER BY created_at DESC LIMIT 1
        `).get(order.id, requestedInvoicingFrom);
      }

      const result = await zohoRetryService.processOne(row);
      const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
      const updatedSplit = await db.prepare('SELECT * FROM order_split_sales_orders WHERE id = ?').get(split.id);

      return res.json({ success: true, data: { order: updatedOrder, split: updatedSplit, result } });
    }

    // Oct 27, 2026: If no specific invoicing_from was requested, but the PRIMARY
    // Sales Order already exists in Zoho and a SPLIT Sales Order is unsynced or failed,
    // automatically target the unsynced split entity instead of rejecting with ALREADY_IN_ZOHO.
    if (order.zoho_so_id) {
      const unsyncedSplit = await db.prepare(
        "SELECT * FROM order_split_sales_orders WHERE order_id = ? AND (zoho_so_id IS NULL OR zoho_sync_status = 'failed') AND COALESCE(zoho_so_status, '') NOT IN ('cancelled', 'deleted') ORDER BY id ASC LIMIT 1"
      ).get(order.id);

      // Nov 13, 2026: a split that has its Sales Order failed at the confirm, not the create.
      if (unsyncedSplit && unsyncedSplit.zoho_so_id) return confirmExistingSalesOrder(req, res, order, unsyncedSplit);
      if (unsyncedSplit) {
        let row = await db.prepare(`
          SELECT * FROM zoho_sync_queue WHERE order_id = ? AND invoicing_from = ? ORDER BY created_at DESC LIMIT 1
        `).get(order.id, unsyncedSplit.invoicing_from);

        if (!row) {
          await zohoRetryService.enqueue({ orderId: order.id, payload: {}, error: 'Manual retry queued', invoicingFrom: unsyncedSplit.invoicing_from });
          row = await db.prepare(`
            SELECT * FROM zoho_sync_queue WHERE order_id = ? AND invoicing_from = ? ORDER BY created_at DESC LIMIT 1
          `).get(order.id, unsyncedSplit.invoicing_from);
        }

        const result = await zohoRetryService.processOne(row);
        const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
        const updatedSplit = await db.prepare('SELECT * FROM order_split_sales_orders WHERE id = ?').get(unsyncedSplit.id);

        return res.json({ success: true, data: { order: updatedOrder, split: updatedSplit, result } });
      }

      // Nov 13, 2026: nothing to create again; confirm it instead of sending people to Zoho Books.
      return confirmExistingSalesOrder(req, res, order, null);
    }

    // Oct 12, 2026: an order whose customer was not in Zoho yet stays 'pending' with a queued row,
    // and the background retry is off, so nothing ever created its Sales Order. Once the customer
    // is registered it can be created by hand, same as a failed one.
    let retryable = order.zoho_sync_status === 'failed';
    if (!retryable && order.zoho_sync_status === 'pending' && !order.zoho_so_id && order.status !== 'draft') {
      const cust = await db.prepare('SELECT zoho_contact_id FROM customers WHERE id = ?').get(order.customer_id);
      if (!cust || !cust.zoho_contact_id) {
        return res.status(409).json({
          success: false,
          error: { code: 'CUSTOMER_NOT_IN_ZOHO', message: 'This order is waiting for its customer to be registered in Zoho first. Open the customer under Pending Customers and push it, then retry.' }
        });
      }
      retryable = true;
    }
    if (!retryable) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NOTHING_TO_RETRY',
          message: `This order's Zoho sync status is '${order.zoho_sync_status}', not 'failed' — there is nothing queued to retry.`
        }
      });
    }

    // Most recent PRIMARY queue row for this order, regardless of its own
    // status — deliberately not filtered to status='pending' so a row that
    // already hit 'failed_permanent' (5 automatic attempts exhausted) can
    // still be retried manually here.
    //
    // Sep 22, 2026: filtered to invoicing_from IS NULL — this button (and
    // the guard checks above it, which read order.zoho_sync_status/
    // zoho_so_id) is about the PRIMARY entity only.
    const row = await db.prepare(`
      SELECT * FROM zoho_sync_queue WHERE order_id = ? AND invoicing_from IS NULL ORDER BY created_at DESC LIMIT 1
    `).get(order.id);

    if (!row) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_QUEUED', message: 'No Zoho sync record was found queued for this order.' }
      });
    }

    const result = await zohoRetryService.processOne(row);
    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);

    res.json({ success: true, data: { order: updatedOrder, result } });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/relink-customer  { customer_id, note? }  — Management / Admin.
 *
 * Oct 2, 2026. Zoho only takes a Sales Order for a contact of type "customer".
 * The customer sync copies every Zoho contact into `customers` with no type
 * filter, so a business Zoho also holds as a VENDOR can be saved here, picked
 * on an order, and rejected by Zoho with "Make sure that you have selected a
 * contact of the correct contact type (customer/vendor)" — the order then sits
 * at a failed sync with nothing the rep or Finance can do about it.
 *
 * This is the correction Management makes: point the order at the customer
 * record that really is a customer in Zoho. Nothing is written to Zoho, and
 * neither customer row is changed — only which one the order uses.
 *
 * Only while no Sales Order exists. Once Zoho has one, the customer on it is
 * Zoho's to change, and moving the order here would leave the two disagreeing.
 *
 * The target is checked against Zoho first, live: it is a customer, and active.
 * Without that this would simply let someone link an order to another vendor
 * copy and get the same error again. If Zoho can't be reached nothing is
 * changed, and the answer says so.
 *
 * Retry Zoho Sync is a separate click afterwards. The retry rebuilds its
 * payload from the live order and customer on every attempt
 * (zohoRetryService.processOne), so it picks up the new link by itself.
 */
/**
 * POST /api/orders/:id/cancel-draft — Management or Admin cancels a DRAFT.
 *
 * Oct 3, 2026. A draft that should never go through (a duplicate, a mistake, a
 * test) used to sit in Finance's "Not yet with Finance" and in every total.
 * Cancelling it marks it (draft_cancelled_at), which every back-office list and
 * count leaves out, while the owning MedRep still sees it as Cancelled with the
 * reason. Any draft can be cancelled, including one the MedRep is still editing.
 * A reason is required. An order that already has a Zoho Sales Order is refused:
 * that is a Zoho process, not a draft.
 */
exports.cancelDraft = async (req, res, next) => {
  try {
    const reason = String((req.body || {}).reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'A reason is required — the MedRep sees it.' } });
    }
    const order = await db.prepare(`
      SELECT o.*, u.email AS medrep_email, c.name AS customer_name
      FROM orders o LEFT JOIN users u ON o.medrep_id = u.id LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.id = ?`).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (order.status !== 'draft') {
      return res.status(409).json({ success: false, error: { code: 'NOT_A_DRAFT', message: `Only a draft can be cancelled this way. This order is "${order.status}".` } });
    }
    if (order.zoho_so_id) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_IN_ZOHO', message: 'This order already has a Zoho Sales Order, so it cannot be cancelled here.' } });
    }
    if (!stateMachine.canTransition(order.status, 'cancelled')) {
      return res.status(409).json({ success: false, error: { code: 'INVALID_TRANSITION', message: 'Cannot cancel this order.' } });
    }

    // Oct 5, 2026: two kinds of cancel. 'discard' = no money involved (it will be deleted later);
    // 'keep_record' = paid in advance, never deleted, Finance tracks the refund. A draft with any
    // payment on record can ONLY be kept: refused here, not just hidden in the dialog.
    const money = await paymentOnRecord(order.id, order);
    const asked = (req.body || {}).kind;
    if (asked !== undefined && !['discard', 'keep_record'].includes(asked)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Cancel kind must be discard or keep_record.' } });
    }
    const kind = asked || (money.has ? 'keep_record' : 'discard');
    if (kind === 'discard' && money.has) {
      return res.status(409).json({ success: false, error: { code: 'PAYMENT_ON_RECORD', message: `This draft has a payment on record (${money.reasons.join('; ')}), so it can only be cancelled and kept on record, for a refund to be arranged.` } });
    }

    const actor = await resolveActor(req.user, 'management');
    const now = new Date().toISOString();
    await db.transaction(async () => {
      await setOrderStatus(order.id, order.status, 'cancelled', now);
      await db.prepare('UPDATE orders SET draft_cancelled_at = ?, draft_cancelled_by = ?, draft_cancel_reason = ?, draft_cancel_kind = ?, refund_status = ?, updated_at = ? WHERE id = ?')
        .run(now, actor.id, reason, kind, kind === 'keep_record' ? 'pending' : null, now, order.id);
      if (order.stock_hold_at) {
        await db.prepare('UPDATE orders SET stock_hold_at = NULL, stock_hold_by = NULL, stock_hold_reason = NULL, stock_hold_item = NULL, stock_hold_reminded_at = NULL WHERE id = ?').run(order.id);
      }
      // Oct 27, 2026: if a refund was already requested by the MedRep, sync it so it doesn't collide in Refund Requests vs Refunds Owed
      if (await tableExists('refund_requests')) {
        if (kind === 'keep_record') {
          await db.prepare(
            `UPDATE refund_requests
                SET status = 'queued', queued_by = ?, queued_at = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
              WHERE order_id = ? AND status IN ('requested', 'approved')`
          ).run(actor.id, now, actor.id, now, reason, now, order.id);
        } else {
          await db.prepare(
            `UPDATE refund_requests
                SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
              WHERE order_id = ? AND status IN ('requested', 'approved')`
          ).run(actor.id, now, `Draft cancelled without refund: ${reason}`, now, order.id);
        }
      }
      await logEvent({
        orderId: order.id,
        eventType: 'DRAFT_CANCELLED',
        oldStatus: 'draft',
        newStatus: 'cancelled',
        actorId: actor.id,
        actorName: actor.name,
        notes: `Draft cancelled by ${actor.name}${kind === 'keep_record' ? ' (kept on record — refund to be arranged)' : ''}: ${reason}`,
        metadata: { reason, kind, payment_reasons: money.reasons }
      });
      if (kind === 'keep_record') {
        const finance = (await getUserIdsByRole('finance', 'admin')).filter((id) => id !== actor.id);
        await notify({
          orderId: order.id,
          recipientIds: finance,
          message: `Paid draft ${order.getmeds_order_id} (₱${Number(order.total_amount).toLocaleString('en-PH')}) was cancelled — a refund may be due. Reason: ${reason}`,
          eventType: 'DRAFT_CANCELLED_PAID',
          orderData: { getmeds_order_id: order.getmeds_order_id, customer_name: order.customer_name, status: 'cancelled', medrep_email: order.medrep_email }
        });
      }
      await notify({
        orderId: order.id,
        recipientIds: [order.medrep_id, order.raised_by_id].filter(Boolean),
        message: kind === 'keep_record'
          ? `Draft ${order.getmeds_order_id} was cancelled: ${reason}. Payment is on record — Finance will arrange the refund; you will see the status on the order.`
          : `Draft ${order.getmeds_order_id} was cancelled: ${reason}.`,
        eventType: 'DRAFT_CANCELLED',
        orderData: { getmeds_order_id: order.getmeds_order_id, customer_name: order.customer_name, status: 'cancelled', medrep_email: order.medrep_email }
      });
    })();
    const updated = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({ success: true, data: { order: updated } });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/stock-hold — Management / Admin put a DRAFT on hold because an item is
 * out of stock. Oct 12, 2026. The alternative to cancelling it: a paid draft that is cancelled
 * starts a refund; this keeps the order and its payment exactly as they are.
 *
 * The order stays a draft (nothing else in the system changes); stock_hold_* mark it. The MedRep
 * is told; a reminder goes out every 3 days (services/stockHoldService.js).
 */
exports.stockHold = async (req, res, next) => {
  try {
    const reason = String((req.body || {}).reason || '').trim();
    const item = String((req.body || {}).item || '').trim().slice(0, 200) || null;
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'A reason is required, e.g. "HYDROXYGET out of stock". The MedRep sees it.' } });
    }
    if (reason.length > 500) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'The reason is too long (500 characters at most).' } });
    }
    if (!(await hasColumn('orders', 'stock_hold_at'))) {
      return res.status(503).json({ success: false, error: { code: 'MIGRATION_PENDING', message: 'Waiting for stock needs a database update that has not been run yet.' } });
    }
    const order = await db.prepare(`
      SELECT o.*, u.email AS medrep_email, c.name AS customer_name
      FROM orders o LEFT JOIN users u ON o.medrep_id = u.id LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.id = ?`).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (order.status !== 'draft' || order.draft_cancelled_at) {
      return res.status(409).json({ success: false, error: { code: 'NOT_A_DRAFT', message: `Only a draft can wait for stock. This order is "${order.status}".` } });
    }
    if (order.zoho_so_id) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_IN_ZOHO', message: 'This order already has a Zoho Sales Order.' } });
    }
    if (order.stock_hold_at) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_HELD', message: 'This draft is already waiting for stock.' } });
    }

    const actor = await resolveActor(req.user, 'management');
    const now = new Date().toISOString();
    let moved = 0;
    await db.transaction(async () => {
      const r = await db.prepare(`
        UPDATE orders SET stock_hold_at = ?, stock_hold_by = ?, stock_hold_reason = ?, stock_hold_item = ?,
                          stock_hold_reminded_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'draft' AND stock_hold_at IS NULL AND zoho_so_id IS NULL`).run(now, actor.id, reason, item, now, order.id);
      moved = r.changes ?? r.rowCount ?? 0;
      if (!moved) return;
      await logEvent({
        orderId: order.id,
        eventType: 'STOCK_HOLD',
        oldStatus: 'draft',
        newStatus: 'draft',
        actorId: actor.id,
        actorName: actor.name,
        notes: `Put on hold, waiting for stock, by ${actor.name}${item ? ` (${item})` : ''}: ${reason}`,
        metadata: { reason, item }
      });
    })();
    if (!moved) {
      return res.status(409).json({ success: false, error: { code: 'NOT_MOVED', message: 'The order could not be put on hold. Refresh the page and try again.' } });
    }
    await notify({
      orderId: order.id,
      recipientIds: [order.medrep_id, order.raised_by_id].filter((id) => id && id !== actor.id),
      message: `Order ${order.getmeds_order_id} is waiting for stock${item ? ` (${item})` : ''}: ${reason}. It was not cancelled; Management will release it when the stock is back. You can also press "Stock is back".`,
      eventType: 'STOCK_HOLD',
      orderData: { getmeds_order_id: order.getmeds_order_id, customer_name: order.customer_name, status: 'draft', medrep_email: order.medrep_email }
    });
    const updated = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({ success: true, data: { order: updated } });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/stock-release — "Stock is back". Management / Admin, or the person who
 * owns or raised the draft, release a held draft; it goes straight to Management approval
 * (where the stock check shows live Zoho stock). Oct 12, 2026.
 */
exports.stockRelease = async (req, res, next) => {
  try {
    const note = String((req.body || {}).note || '').trim().slice(0, 500);
    if (!(await hasColumn('orders', 'stock_hold_at'))) {
      return res.status(503).json({ success: false, error: { code: 'MIGRATION_PENDING', message: 'Waiting for stock needs a database update that has not been run yet.' } });
    }
    const order = await db.prepare(`
      SELECT o.*, u.email AS medrep_email, u.name AS medrep_name, c.name AS customer_name
      FROM orders o LEFT JOIN users u ON o.medrep_id = u.id LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.id = ?`).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    const role = String(req.user?.role || '').toLowerCase();
    const allowed = role === 'management' || role === 'admin' ||
      (role === 'medrep' && canActOnOrder(req.user, order)) ||
      (role === 'team_lead' && isTeamLeadsOwnOrder(req.user, order));
    if (!allowed) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Only the person who owns or raised this order, or Management, can release it.' } });
    }
    if (order.status !== 'draft' || !order.stock_hold_at || order.draft_cancelled_at) {
      return res.status(409).json({ success: false, error: { code: 'NOT_HELD', message: 'This draft is not waiting for stock.' } });
    }
    if (order.zoho_so_id) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_IN_ZOHO', message: 'This order already has a Zoho Sales Order.' } });
    }

    const actor = await resolveActor(req.user, role === 'medrep' || role === 'team_lead' ? role : 'management');
    const now = new Date().toISOString();
    const heldDays = Math.max(0, Math.floor((Date.parse(now) - Date.parse(order.stock_hold_at)) / 86400000));
    let moved = 0;
    await db.transaction(async () => {
      const r = await db.prepare(`
        UPDATE orders
           SET status = 'pending_management_approval', submitted_at = ?, updated_at = ?,
               stock_hold_at = NULL, stock_hold_by = NULL, stock_hold_reason = NULL, stock_hold_item = NULL, stock_hold_reminded_at = NULL
         WHERE id = ? AND status = 'draft' AND stock_hold_at IS NOT NULL AND zoho_so_id IS NULL`).run(now, now, order.id);
      moved = r.changes ?? r.rowCount ?? 0;
      if (!moved) return;
      await logEvent({
        orderId: order.id,
        eventType: 'STOCK_RELEASED',
        oldStatus: 'draft',
        newStatus: 'pending_management_approval',
        actorId: actor.id,
        actorName: actor.name,
        notes: `Stock is back, released by ${actor.name} after ${heldDays} day${heldDays === 1 ? '' : 's'}${note ? `: ${note}` : ''} — waiting for Management approval.`,
        metadata: { held_reason: order.stock_hold_reason, held_item: order.stock_hold_item, held_days: heldDays, note: note || null }
      });
    })();
    if (!moved) {
      return res.status(409).json({ success: false, error: { code: 'NOT_MOVED', message: 'The order could not be released. Refresh the page and try again.' } });
    }

    const orderData = { getmeds_order_id: order.getmeds_order_id, customer_name: order.customer_name, status: 'pending_management_approval', medrep_email: order.medrep_email };
    const management = (await getUserIdsByRole('management')).filter((id) => id !== actor.id);
    await notify({
      orderId: order.id,
      recipientIds: management,
      message: `Order ${order.getmeds_order_id} (${order.customer_name}) is back from waiting for stock${order.stock_hold_item ? ` (${order.stock_hold_item})` : ''} and is ready for your approval.`,
      eventType: 'ORDER_RESUBMITTED',
      orderData
    });
    await notify({
      orderId: order.id,
      recipientIds: [order.medrep_id, order.raised_by_id].filter((id) => id && id !== actor.id),
      message: `Order ${order.getmeds_order_id} was released by ${actor.name}: stock is back. It is with Management for approval.`,
      eventType: 'ORDER_RESUBMITTED',
      orderData
    });
    const updated = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({ success: true, data: { order: updated, status: updated.status } });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/restore-draft — Management or Admin brings back a draft that was
 * cancelled, straight to Management approval. Oct 12, 2026.
 *
 * The case: a paid draft was cancelled "out of stock" and a refund was started; the stock came
 * back. Cancelled is terminal everywhere else, so this is the ONE narrow way out, and only for
 * a draft cancelled through cancelDraft that never reached Zoho. Its items, customer, payment
 * proof and attachments were never touched by the cancel, so they are all still there.
 *
 * Money first:
 *   refund 'done'     -> refused (the customer was already paid back; raise a new order).
 *   refund 'pending'  -> closed, Finance told to stop it, gone from their Refund queue.
 *   'not_due' / none  -> nothing to undo.
 * The cancellation stays on the timeline; nothing is erased.
 */
exports.restoreDraft = async (req, res, next) => {
  try {
    const reason = String((req.body || {}).reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'A reason is required, e.g. "Stock is available again".' } });
    }
    if (reason.length > 500) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'The reason is too long (500 characters at most).' } });
    }
    const order = await db.prepare(`
      SELECT o.*, u.email AS medrep_email, u.name AS medrep_name, c.name AS customer_name
      FROM orders o LEFT JOIN users u ON o.medrep_id = u.id LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.id = ?`).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    if (order.status !== 'cancelled' || !order.draft_cancelled_at || !['discard', 'keep_record'].includes(order.draft_cancel_kind)) {
      return res.status(409).json({ success: false, error: { code: 'NOT_A_CANCELLED_DRAFT', message: `Only a draft that was cancelled here can be restored. This order is "${order.status}".` } });
    }
    if (order.zoho_so_id) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_IN_ZOHO', message: 'This order already has a Zoho Sales Order, so it cannot be restored here.' } });
    }
    const split = await db.prepare('SELECT COUNT(*) AS n FROM order_split_sales_orders WHERE order_id = ? AND zoho_so_id IS NOT NULL').get(order.id);
    if (Number(split?.n) > 0) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_IN_ZOHO', message: 'Part of this order already has a Zoho Sales Order, so it cannot be restored here.' } });
    }
    const queued = await db.prepare("SELECT COUNT(*) AS n FROM zoho_sync_queue WHERE order_id = ? AND status = 'pending'").get(order.id);
    if (Number(queued?.n) > 0) {
      return res.status(409).json({ success: false, error: { code: 'ZOHO_SYNC_PENDING', message: 'This order is waiting to be sent to Zoho, so it cannot be restored.' } });
    }
    if (order.refund_status === 'done') {
      const ref = order.refund_reference ? `, ref ${order.refund_reference}` : '';
      return res.status(409).json({
        success: false,
        error: {
          code: 'REFUND_ALREADY_PAID',
          message: `₱${Number(order.refund_amount || 0).toLocaleString('en-PH')} was already refunded${ref}, so the customer has to pay again. Raise a new order instead.`
        }
      });
    }

    const actor = await resolveActor(req.user, 'management');
    const now = new Date().toISOString();
    const hadRefundPending = order.refund_status === 'pending';
    const before = {
      kind: order.draft_cancel_kind, reason: order.draft_cancel_reason, cancelled_at: order.draft_cancelled_at,
      refund_status: order.refund_status || null
    };

    // The same conditions again in the UPDATE, so a refund recorded, or a second click, between
    // the checks above and here leaves the order alone.
    let moved = 0;
    await db.transaction(async () => {
      const r = await db.prepare(`
        UPDATE orders
           SET status = 'pending_management_approval', submitted_at = ?, updated_at = ?,
               draft_cancelled_at = NULL, draft_cancelled_by = NULL, draft_cancel_reason = NULL, draft_cancel_kind = NULL,
               refund_status = NULL, refund_received_amount = NULL, refund_amount = NULL, refund_reference = NULL,
               refund_at = NULL, refund_note = NULL, refund_by = NULL, refund_updated_at = NULL
         WHERE id = ? AND status = 'cancelled' AND zoho_so_id IS NULL
           AND (refund_status IS NULL OR refund_status <> 'done')`).run(now, now, order.id);
      moved = r.changes ?? r.rowCount ?? 0;
      if (!moved) return;
      await logEvent({
        orderId: order.id,
        eventType: 'DRAFT_RESTORED',
        oldStatus: 'cancelled',
        newStatus: 'pending_management_approval',
        actorId: actor.id,
        actorName: actor.name,
        notes: `Restored by ${actor.name}: ${reason}${hadRefundPending ? ' (the pending refund was closed)' : ''} — back with Management for approval.`,
        metadata: { reason, was: before }
      });
    })();
    if (!moved) {
      return res.status(409).json({ success: false, error: { code: 'NOT_MOVED', message: 'The order could not be restored. Refresh the page and try again.' } });
    }

    const orderData = { getmeds_order_id: order.getmeds_order_id, customer_name: order.customer_name, status: 'pending_management_approval', medrep_email: order.medrep_email };
    if (hadRefundPending) {
      const finance = (await getUserIdsByRole('finance', 'admin')).filter((id) => id !== actor.id);
      await notify({
        orderId: order.id,
        recipientIds: finance,
        message: `Order ${order.getmeds_order_id} was restored by ${actor.name}, so its refund is no longer due. Please do not pay it out. Reason: ${reason}`,
        eventType: 'REFUND_CANCELLED',
        orderData
      });
    }
    const management = (await getUserIdsByRole('management')).filter((id) => id !== actor.id);
    await notify({
      orderId: order.id,
      recipientIds: management,
      message: `Order ${order.getmeds_order_id} (${order.customer_name}) was restored by ${actor.name} and is ready for your approval. Reason: ${reason}`,
      eventType: 'ORDER_RESUBMITTED',
      orderData
    });
    await notify({
      orderId: order.id,
      recipientIds: [order.medrep_id, order.raised_by_id].filter((id) => id && id !== actor.id),
      message: `Order ${order.getmeds_order_id} was restored by ${actor.name}: ${reason}. It is back with Management for approval.`,
      eventType: 'ORDER_RESUBMITTED',
      orderData
    });

    const updated = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({ success: true, data: { order: updated, status: updated.status } });
  } catch (err) { next(err); }
};

/** GET /api/orders/:id/payment-on-record — the Cancel dialog asks this to default and disable its options. */
exports.paymentOnRecord = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT id, intake_payment_terms FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    res.json({ success: true, data: await paymentOnRecord(order.id, order) });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/delete-draft — Management or Admin permanently deletes a draft.
 *
 * Oct 8, 2026. Replaces "Cancel and discard" in the Cancel dialog: a draft with no
 * money involved that never reached Zoho is deleted. A draft already cancelled as
 * 'discard' can be deleted the same way. A paid draft is never deleted: it can only be
 * cancelled and kept on record so Finance can refund it.
 *
 * Two steps. This marks the draft Deleted: the back office stops seeing it at once, and
 * the MedRep keeps it in My Orders until they read the notification, or for one day.
 * Then services/deletedDraftPurge.js erases it with its items, attachment rows, history
 * and notifications (every child table cascades).
 *
 * The caller must type the order id to confirm, and give a reason (the MedRep is told).
 * The order's history goes with it, so the deletion is written to the server log.
 * Attachment files in Sanity / Supabase are left in place; nothing links to them after.
 */
exports.deleteDraft = async (req, res, next) => {
  try {
    const reason = String((req.body || {}).reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'A reason is required — the MedRep sees it.' } });
    }
    const order = await db.prepare(`
      SELECT o.*, u.email AS medrep_email, c.name AS customer_name
      FROM orders o LEFT JOIN users u ON o.medrep_id = u.id LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.id = ?`).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (String((req.body || {}).confirm || '').trim() !== order.getmeds_order_id) {
      return res.status(400).json({ success: false, error: { code: 'CONFIRM_MISMATCH', message: `Type ${order.getmeds_order_id} exactly to confirm the deletion.` } });
    }
    const deletable = order.status === 'draft' || (order.status === 'cancelled' && order.draft_cancel_kind === 'discard');
    if (!deletable) {
      return res.status(409).json({ success: false, error: { code: 'NOT_DELETABLE', message: `Only a draft, or a draft cancelled as discard, can be deleted. This order is "${order.status}".` } });
    }
    if (order.zoho_so_id) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_IN_ZOHO', message: 'This order already has a Zoho Sales Order, so it cannot be deleted here.' } });
    }
    const split = await db.prepare('SELECT COUNT(*) AS n FROM order_split_sales_orders WHERE order_id = ? AND zoho_so_id IS NOT NULL').get(order.id);
    if (Number(split?.n) > 0) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_IN_ZOHO', message: 'Part of this order already has a Zoho Sales Order, so it cannot be deleted here.' } });
    }
    // Oct 29, 2026: a pending Zoho retry row used to block this. On a draft it is always a
    // leftover (queued when the customer was registered, then sent back to draft by
    // Management) and the retry job no longer sends an unapproved order, so it goes with
    // the delete (below) instead of blocking it.
    const money = await paymentOnRecord(order.id, order);
    if (money.has) {
      return res.status(409).json({ success: false, error: { code: 'PAYMENT_ON_RECORD', message: `This draft has a payment on record (${money.reasons.join('; ')}), so it cannot be deleted. Cancel it and keep the record, for a refund to be arranged.` } });
    }

    const actor = await resolveActor(req.user, 'management');
    const now = new Date().toISOString();
    // The same conditions again in the UPDATE itself, so an order submitted or sent to
    // Zoho between the checks above and this line is left alone.
    const marked = await db.prepare(`
      UPDATE orders
         SET status = 'deleted', draft_cancelled_at = ?, draft_cancelled_by = ?, draft_cancel_reason = ?,
             draft_cancel_kind = 'deleted', refund_status = NULL, updated_at = ?
       WHERE id = ? AND zoho_so_id IS NULL
         AND (status = 'draft' OR (status = 'cancelled' AND draft_cancel_kind = 'discard'))`)
      .run(now, actor.id, reason, now, order.id);
    if (!marked.changes) {
      return res.status(409).json({ success: false, error: { code: 'ORDER_CHANGED', message: 'This order changed while you were deleting it. Reload and check it.' } });
    }
    await db.prepare("DELETE FROM zoho_sync_queue WHERE order_id = ? AND status = 'pending'").run(order.id);
    console.log(`[ORDERS] draft ${order.getmeds_order_id} (#${order.id}, ₱${order.total_amount}) permanently deleted by ${actor.name} (#${actor.id}): ${reason}`);

    // No orderId: the notification must outlive the order. Its payload names the order,
    // so reading it erases the order (notifications.controller.js).
    const recipients = [order.medrep_id, order.raised_by_id].filter((rid) => rid && rid !== actor.id);
    await notify({
      orderId: null,
      recipientIds: recipients,
      message: `Draft ${order.getmeds_order_id}${order.customer_name ? ` (${order.customer_name})` : ''} was deleted by ${actor.name}: ${reason}. ` +
        'It leaves your list when you mark this as read, or after one day.',
      eventType: 'DRAFT_DELETED',
      payload: { deleted_order_id: order.id },
      orderData: { getmeds_order_id: order.getmeds_order_id, customer_name: order.customer_name, status: 'deleted', medrep_email: order.medrep_email }
    });
    // Nobody else to tell (the person deleting is the MedRep on it): nothing to wait for.
    if (!recipients.length) await deletedDraftPurge.purgeOrder(order.id);
    res.json({ success: true, data: { deleted: order.getmeds_order_id } });
  } catch (err) { next(err); }
};

exports.relinkCustomer = async (req, res, next) => {
  try {
    const targetId = parseInt(req.body?.customer_id, 10);
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (!targetId) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Choose the customer to link this order to.' } });
    }

    const order = await db.prepare(`
      SELECT o.id, o.getmeds_order_id, o.status, o.customer_id, o.zoho_so_id, o.zoho_so_number,
             c.name AS customer_name, c.zoho_contact_id AS customer_zoho_contact_id, c.type AS customer_type
        FROM orders o
        LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?
    `).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    if (order.zoho_so_id) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'ALREADY_IN_ZOHO',
          message: `This order already has Sales Order ${order.zoho_so_number || order.zoho_so_id} in Zoho, so its customer can't be changed here. Change it in Zoho.`
        }
      });
    }
    if (['cancelled', 'completed'].includes(order.status)) {
      return res.status(409).json({ success: false, error: { code: 'ORDER_CLOSED', message: `This order is ${order.status}, so its customer can't be changed.` } });
    }
    if (order.customer_id === targetId) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'This order is already linked to that customer.' } });
    }

    const target = await db.prepare('SELECT id, name, type, zoho_contact_id, is_active FROM customers WHERE id = ?').get(targetId);
    if (!target) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'That customer was not found.' } });
    if (!target.is_active) {
      return res.status(409).json({ success: false, error: { code: 'CUSTOMER_INACTIVE', message: `${target.name} is inactive. Choose an active customer.` } });
    }
    if (!target.zoho_contact_id) {
      return res.status(409).json({
        success: false,
        error: { code: 'NOT_IN_ZOHO', message: `${target.name} is not in Zoho yet, so an order can't be sent to Zoho for it. Finish it in Pending Customers first.` }
      });
    }

    let zohoContact;
    try {
      const result = await zoho.getContact(target.zoho_contact_id);
      zohoContact = result && result.contact;
    } catch (zohoErr) {
      console.warn(`[RELINK] could not check ${target.zoho_contact_id} in Zoho:`, zohoErr.message);
      return res.status(502).json({
        success: false,
        error: { code: 'ZOHO_UNREACHABLE', message: `Could not check ${target.name} in Zoho right now. Nothing was changed — try again in a moment.` }
      });
    }
    if (!zohoContact) {
      return res.status(422).json({
        success: false,
        error: { code: 'NOT_IN_ZOHO', message: `Zoho has no contact for ${target.name} (id ${target.zoho_contact_id}). Choose another customer.` }
      });
    }
    const contactType = String(zohoContact.contact_type || '').toLowerCase();
    if (contactType && contactType !== 'customer') {
      return res.status(422).json({
        success: false,
        error: {
          code: 'WRONG_CONTACT_TYPE',
          message: `Zoho has "${target.name}" as a ${contactType}, not a customer, so it would be rejected the same way. Choose the customer record for this business.`
        }
      });
    }
    if (String(zohoContact.status || 'active').toLowerCase() === 'inactive') {
      return res.status(422).json({ success: false, error: { code: 'CUSTOMER_INACTIVE', message: `${target.name} is inactive in Zoho. Choose an active customer.` } });
    }

    const now = new Date().toISOString();
    await db.transaction(async () => {
      await db.prepare('UPDATE orders SET customer_id = ?, updated_at = ? WHERE id = ?').run(target.id, now, order.id);
      await logEvent({
        orderId: order.id,
        eventType: 'ORDER_CUSTOMER_RELINKED',
        oldStatus: order.status,
        newStatus: order.status,
        actorId: req.user.id,
        actorName: req.user.name || req.user.email,
        actorRole: (req.user.role || '').toLowerCase(),
        notes:
          `Customer changed from "${order.customer_name || 'none'}" to "${target.name}" so the Zoho Sales Order goes to a customer-type contact.` +
          (note ? ` Note: ${note}` : ''),
        metadata: {
          from_customer_id: order.customer_id,
          from_zoho_contact_id: order.customer_zoho_contact_id || null,
          to_customer_id: target.id,
          to_zoho_contact_id: target.zoho_contact_id,
          from_type: order.customer_type || null,
          to_type: target.type || null
        }
      });
    })();

    const updated = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({ success: true, data: { order: updated, customer: { id: target.id, name: target.name } } });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/relink-customer/new — "this is a NEW customer". Oct 5, 2026.
 *
 * Fix customer link could only point an order at a customer record that already
 * exists. When the business is genuinely new to Zoho as a CUSTOMER (Zoho only has it
 * as a vendor, e.g. a hospital we also buy from), Management needs to say so. This
 * creates a new Zoho contact typed "customer" with the same name and points this
 * customer record at it, so this order — and every later order for the same customer
 * — syncs. Nothing in Zoho is edited or deleted: the vendor contact stays as it is.
 *
 * Refused when the order already has a Sales Order, is closed, or when Zoho says the
 * current contact is already a customer (then the normal relink applies).
 */
exports.relinkToNewZohoCustomer = async (req, res, next) => {
  try {
    const bad = (http, code, message) => res.status(http).json({ success: false, error: { code, message } });
    const note = String(req.body?.note || '').trim().slice(0, 500);
    const order = await db.prepare(
      `SELECT o.*, c.name AS customer_name, c.zoho_contact_id AS customer_zoho_contact_id, c.contact_number AS customer_contact_number,
              c.email AS customer_email, c.tin AS customer_tin, c.address AS customer_address
         FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?`
    ).get(req.params.id);
    if (!order) return bad(404, 'NOT_FOUND', 'Order not found');
    if (order.zoho_so_id) return bad(409, 'ALREADY_IN_ZOHO', 'This order already has a Zoho Sales Order, so its customer cannot be changed here.');
    if (['cancelled', 'completed', 'deleted'].includes(order.status)) return bad(409, 'ORDER_CLOSED', `This order is ${order.status}.`);

    const contactNumber = String(req.body?.contact_number || order.customer_contact_number || order.intake_contact_no || '').trim();
    if (!contactNumber) return bad(400, 'VALIDATION_ERROR', 'Enter a contact number for the new customer (Zoho requires one).');

    // What does Zoho have now? Only replace a link that is NOT already a customer.
    // Nov 12, 2026 (GM-20261112-0065, Marcelito Marcelo): the contact can also be GONE — deleted in
    // Zoho after the customer sync copied it ("The Contact is not accessible", code 1002). That is
    // a reason to create it again, not "Zoho is unreachable".
    let contactGone = false;
    if (order.customer_zoho_contact_id) {
      let current = null;
      try { current = (await zoho.getContact(order.customer_zoho_contact_id))?.contact || null; }
      catch (err) {
        const code = err && err.zohoResponse && err.zohoResponse.code;
        const msg = String((err && err.message) || '').toLowerCase();
        contactGone = (err && err.httpStatus === 404) || code === 1002 || code === 5 || msg.includes('not accessible') || msg.includes('does not exist');
        if (!contactGone) return bad(502, 'ZOHO_UNREACHABLE', `Could not check this customer in Zoho right now. Nothing was changed — try again. (${err.message})`);
      }
      if (current && String(current.contact_type || 'customer').toLowerCase() === 'customer') {
        return bad(409, 'ALREADY_A_CUSTOMER', 'Zoho already has this contact as a customer, so a new one is not needed. Use Retry Zoho Sync, or pick another customer.');
      }
    }

    let created;
    try {
      const out = await zoho.createContact({
        display_name: order.customer_name,
        contact_number: contactNumber,
        customer_sub_type: 'business',
        email: order.customer_email || undefined,
        tin: order.customer_tin || undefined,
        billing_address: order.customer_address ? { address: order.customer_address } : undefined
      });
      created = out?.contact;
    } catch (err) {
      return bad(502, 'ZOHO_CREATE_FAILED', `Zoho did not create the customer: ${err.message}. Nothing was changed.`);
    }
    if (!created?.contact_id) return bad(502, 'ZOHO_CREATE_FAILED', 'Zoho did not return the new customer. Nothing was changed.');

    const actorRole = (req.user.role || '').toLowerCase();
    const now = new Date().toISOString();
    await db.transaction(async () => {
      await db.prepare(
        `UPDATE customers SET zoho_contact_id = ?, contact_number = COALESCE(NULLIF(contact_number, ''), ?), source = 'zoho', last_synced_at = ? WHERE id = ?`
      ).run(created.contact_id, contactNumber, now, order.customer_id);
      await logEvent({
        orderId: order.id,
        eventType: 'ORDER_CUSTOMER_RELINKED',
        actorId: req.user.id,
        actorName: req.user.name || req.user.email,
        actorRole,
        notes: `${order.customer_name} created in Zoho as a NEW customer by ${req.user.name || req.user.email} ` +
          `(${contactGone ? 'its old Zoho contact was deleted' : 'Zoho had it only as a vendor'}).${note ? ' ' + note : ''}`,
        metadata: { customer_id: order.customer_id, from_zoho_contact_id: order.customer_zoho_contact_id, to_zoho_contact_id: created.contact_id, created_new: true, old_contact_gone: contactGone }
      });
    })();

    res.json({ success: true, data: { customer: { id: order.customer_id, name: order.customer_name, zoho_contact_id: created.contact_id } } });
  } catch (err) { next(err); }
};

exports.getEvents = async (req, res, next) => {
  try {
    const events = await db.prepare(
      'SELECT * FROM order_events WHERE order_id = ? ORDER BY created_at ASC, id ASC'
    ).all(req.params.id);
    res.json({ success: true, data: { events } });
  } catch (err) { next(err); }
};

// ─── CREATE (DRAFT) ───────────────────────────────────────────────────────────

exports.create = async (req, res, next) => {
  try {
    const {
      customer_id, items, delivery_address, delivery_notes, customer_type, status: requestedStatus,
      // Aug 27, 2026: optional order-intake fields matching the MedRep's
      // paper/spreadsheet order form (see schema.sql's `orders` table
      // comment). Purely informational — never required, and never part of
      // the Zoho payload built below (zohoPayload only ever carries
      // customer/items/address/total). courier/hospital_name/patient_name/
      // mode_of_payment/pls_give_note are kept accepted here for backward
      // compatibility (tests/orderIntakeFields.test.js, and any older
      // client) even though the Aug 30, 2026 order form redesign no longer
      // collects them.
      courier, doctor_name, hospital_name, patient_name, mode_of_payment,
      receiver_name, receiver_contact_no, order_source, pls_give_note,
      // Aug 30, 2026: "Create New Order" form redesign — see schema.sql's
      // `orders`/`order_items` comments and ZOHO_SALES_ORDER_FIELD_MAPPING.md.
      // All optional server-side (so older clients / the tests above keep
      // working unchanged) even though the new form marks Source and
      // Invoicing From as required — that's a client-side UX guarantee, not
      // a data-integrity one this endpoint should enforce by rejecting
      // requests from anything else that talks to this API.
      delivery_method, terms, invoicing_from,
      // Sep 4, 2026: why this order has no proof of payment. The order form
      // requires one of these OR a staged file before it will submit; this
      // endpoint does not, because the proof uploads AFTER create (it needs
      // the order id for its storage path) so requiring it here would reject
      // every order that is about to get one. The CHECK constraint still
      // rejects a value that is not one of the four.
      no_payment_proof_reason, no_payment_proof_note,
      // Sep 29, 2026: why a MedRep in an Rx-required channel (URO, STC, B&B,
      // B2C) submitted without a prescription. Free text, optional server-side
      // (an older client never sends it), stored so Pharmacy can see the reason
      // on the All Orders tab.
      no_rx_reason,
      // Aug 30, 2026 (2): Payment Terms — mirrors the same-named field on
      // Zoho's own Sales Order screen (Net 15 / 30 days / 45 Day /
      // BPO WALLET / 60 Day / DSWD/PCSO, or a custom typed value). Same
      // "optional, free text, not wired into the Zoho payload yet" pattern
      // as delivery_method/terms above.
      payment_terms,
      // Sep 5, 2026 (3): Sub-division is now editable AT ORDER CREATION,
      // by whoever is raising the order (medrep or management) — see
      // SUB_DIVISIONS_BY_DIVISION above. Optional: omitted, it falls back
      // to the ordering MedRep's own account default exactly as it always
      // has (see medrepProfile below), so an older client that never sends
      // this field behaves unchanged.
      sub_division,
      // Sep 14, 2026: Headquarter — Zoho's cf_head_quarter, a plain text
      // field on this org's Sales Order. Optional; blank is not sent.
      headquarter,
      // Oct 2, 2026: Patient Assistance Program name (DSWD, PCSO, ...), recorded on
      // the order's timeline. Not a column and not sent to Zoho.
      pap_program,
      // Sep 5, 2026 (4): Division and Salesperson, manually typed — see
      // effectiveDivision/effectiveSalesperson below. Honored ONLY when
      // req.user is Management (checked there, not here) — for a MedRep,
      // these are ignored exactly like medrep_id is for a non-privileged
      // caller: a stray field from an old client must never silently
      // override values that already come from the ordering MedRep's own
      // account.
      division, salesperson,
      // ── Sep 9, 2026: the "Master Form" fields ────────────────────────────
      //
      // All optional here, like every intake_* field before them, even though
      // the form marks most of them required. That is a client-side UX
      // guarantee; making it a server-side one would reject every other
      // caller of this endpoint, including the tests and any older client.
      // Values that ARE supplied still have to be valid — see the checks
      // below — because a bad enum reaching a CHECK constraint fails as a
      // database error rather than a message anyone can act on.
      expected_shipment_date, gl_number, receiver_type, is_doctor,
      // The customer's TIN. Written through to the customer record (and to
      // Zoho's cf_tin, best-effort) rather than only onto the order, because
      // the contact is what Zoho validates against.
      customer_tin,
      // Sep 2, 2026: TEST_MODE + admin only — raise this order for a named
      // MedRep instead of the seeded stand-in. See resolveOrderMedrep above
      // for the four conditions and why it is ignored rather than refused
      // everywhere else.
      medrep_id,
      // Sep 18, 2026: the MedRep's note when they proceeded past the order
      // form's warning that an item in this order has an open Dispatch stock
      // announcement (out of stock / low stock) — see the block right before
      // this order is returned below. Optional and never validated here: an
      // order with no flagged item simply has nothing to log it against, so
      // a stray note from an older client or a since-resolved announcement
      // is silently ignored rather than rejected.
      stock_warning_note
    } = req.body;
    const clean = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null;

    const medrepChoice = await resolveOrderMedrep(req.user, medrep_id);
    if (medrepChoice.error) {
      return res.status(400).json({ success: false, error: medrepChoice.error });
    }
    const effectiveActor = medrepChoice.actor;
    const onBehalfOf = medrepChoice.onBehalf;
    // Salesperson + Division + Sub-division, from the MedRep the order is
    // FOR (not whoever is clicking) — one read, so they cannot disagree.
    const medrepProfile = await salespersonService.profileForUser(effectiveActor.id);

    // Sep 9, 2026: renamed from isBackOfficeOrder and widened to include
    // admin. It gates the two manual overrides below, and an admin needs both
    // for the same reason management does: their own account has no Division
    // and no Salesperson to fall back to, and Zoho rejects a Sales Order
    // without a Salesperson. Naming it after the ROLE was always slightly
    // wrong — what it actually means is "raised from the back office, not by
    // the MedRep whose account the order belongs to".
    const isBackOfficeOrder = ['management', 'admin'].includes((req.user.role || '').toLowerCase());

    // Sep 5, 2026 (4): Division — normally always the ordering MedRep's own
    // account value (medrepProfile.division), because it also drives their
    // Salesperson. The ONE exception is Management: they can now type a
    // Division manually for THIS order, since a Management account
    // typically has no Division of its own to fall back to (see
    // resolveOrderMedrep's Sep 5 (4) note — medrep_id is optional again).
    // Strict against the same 15-entry list DIVISIONS validates at
    // sign-up/Profile Settings — a BRAND NEW order has no "legacy value" to
    // protect, same reasoning as Sub-division below.
    const cleanDivision = (typeof division === 'string' && division.trim()) ? division.trim() : null;
    let effectiveDivision = medrepProfile.division;
    // Oct 2, 2026: a MedRep may change Division for their own order too. Only
    // this order changes (their account is untouched). An unchanged account
    // value that is no longer in DIVISIONS is still accepted, so a legacy
    // account is not locked out of ordering.
    if (cleanDivision !== null) {
      if (!DIVISIONS.includes(cleanDivision) && !(cleanDivision === medrepProfile.division && !isBackOfficeOrder)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: `division must be one of: ${DIVISIONS.join(', ')}` }
        });
      }
      effectiveDivision = cleanDivision;
    }

    // Sep 5, 2026 (4): Salesperson — same exception, same reason. Unlike
    // Division, this is checked against Zoho's LIVE Salesperson list rather
    // than a fixed local one, because Zoho is the one that will reject an
    // unrecognized name outright (see salespersonService's module comment
    // and the Sep 2 incident it documents) — a typo here must be caught
    // before it reaches Zoho, not after. Fails OPEN when Zoho itself can't
    // be reached (verification.checked === false): we cannot confirm the
    // name either way, and blocking order creation on a Zoho outage would
    // be worse than letting a possibly-bad name through to the same
    // fail-safe retry queue every other Zoho call here already has.
    const cleanSalesperson = (typeof salesperson === 'string' && salesperson.trim()) ? salesperson.trim() : null;
    let effectiveSalesperson = medrepProfile.salesperson;
    if (isBackOfficeOrder && cleanSalesperson !== null) {
      const verification = await salespersonService.verify(cleanSalesperson);
      if (verification.checked && !verification.exists) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `"${cleanSalesperson}" is not a Salesperson Zoho recognizes. Pick one from the suggestions list.`
          }
        });
      }
      // Send Zoho's own canonical spelling when a match was found (the
      // comparison is case/whitespace-insensitive — see verify()'s comment)
      // so what actually reaches Zoho always exactly matches what it has.
      effectiveSalesperson = (verification.checked && verification.matchedName) ? verification.matchedName : cleanSalesperson;
    }

    // Sep 11, 2026: an account can cover several Zoho Salespersons (see
    // user_salespersons in schema.pg.sql). A MedRep raising their OWN order
    // picks which one it goes out under; blank means their primary, which is
    // what medrepProfile already holds.
    //
    // Only their own are accepted. This used to be ignored for a MedRep, and
    // is now REFUSED instead: a name that is not theirs would file the order
    // under another rep in Zoho, and silently sending the primary instead
    // would send something the rep did not choose.
    // Oct 2, 2026: in B&B, URO and STC reps raise orders for each other and the
    // Salesperson follows the Headquarter ("STC | KALAW"), so any name Zoho
    // itself recognizes is accepted there, not only the acting account's own.
    // Every other Division keeps the own-list rule below.
    if (!isBackOfficeOrder && cleanSalesperson !== null && ['B&B', 'URO', 'STC'].includes(effectiveDivision)) {
      const verification = await salespersonService.verify(cleanSalesperson);
      if (verification.checked && !verification.exists) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: `"${cleanSalesperson}" is not a Salesperson Zoho recognizes. Pick one from the list.` }
        });
      }
      effectiveSalesperson = (verification.checked && verification.matchedName) ? verification.matchedName : cleanSalesperson;
    } else if (!isBackOfficeOrder && cleanSalesperson !== null) {
      let choice = await salespersonService.resolveForUser(effectiveActor.id, cleanSalesperson);
      // Oct 10, 2026: raising an order for someone else, the Salesperson may be one of the
      // RAISER's own as well as the owner's (a MedRep covering a Leader files it under their own).
      if (choice.error && onBehalfOf) {
        const own = await salespersonService.resolveForUser(req.user.id, cleanSalesperson);
        if (!own.error) choice = own;
      }
      if (choice.error) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: choice.error } });
      }
      effectiveSalesperson = choice.salesperson;
    }

    // Oct 30, 2026: no Division sent, so it follows the Zoho Salesperson on the order —
    // "MT | 1" makes an MT order even for an account whose own Division is CLIDP. The
    // account's primary name keeps the account's Division. See salespersonDivision.js.
    let divisionFromSalesperson = false;
    if (cleanDivision === null) {
      const derived = divisionForSalesperson({
        salesperson: effectiveSalesperson,
        primarySalesperson: medrepProfile.salesperson,
        accountDivision: effectiveDivision,
        divisions: DIVISIONS
      });
      if (derived && derived !== effectiveDivision) {
        effectiveDivision = derived;
        divisionFromSalesperson = true;
      }
    }

    // Sep 5, 2026 (3): resolve the Sub-division that will actually be used
    // on THIS order.
    //
    // Sep 9, 2026: no longer validated against SUB_DIVISIONS_BY_DIVISION.
    // Sub-division is free text now, and may name more than one, matching the
    // change made at sign-up and in Profile Settings (see
    // auth.controller.js's register for the reasoning).
    //
    // Relaxing it HERE as well is not optional — leaving this strict while the
    // account is free text produces the worst possible split: an account whose
    // sub-division is "GENSAN, BAGUIO" would have every order it raises
    // rejected for a value the account is required to hold. The two have to
    // agree, and free text is the side that reflects how reps actually work.
    //
    // Sent to Zoho's cf_sub_division as typed — a plain text custom field, so
    // several comma-separated names are as valid there as one.
    const cleanSubDivision = (typeof sub_division === 'string' && sub_division.trim()) ? sub_division.trim() : null;
    // Not sent — fall back to the ordering account's own value, exactly the
    // behavior this endpoint had before Sub-division became editable here.
    // Oct 30, 2026: not the account's own either when the Division came from another
    // division's Salesperson (above): it belongs to the account's Division, not this one.
    const effectiveSubDivision = cleanSubDivision !== null ? cleanSubDivision : (divisionFromSalesperson ? null : medrepProfile.sub_division);
    // Sep 14, 2026: Headquarter is per order, with no account default.
    const cleanHeadquarter = (typeof headquarter === 'string' && headquarter.trim()) ? headquarter.trim() : null;

    const ALLOWED_INVOICING_FROM = ['2mg Incorporated', 'Getmeds Philippines Inc.'];

    // Validation
    if (!customer_id) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'customer_id is required' } });
    if (!items || !Array.isArray(items) || items.length === 0) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'At least one order item is required' } });
    if (!delivery_address) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'delivery_address is required' } });
    // Sep 9, 2026: the two new enums. Checked here so a bad value comes back
    // as a VALIDATION_ERROR naming the allowed set, rather than as a Postgres
    // CHECK violation surfacing through the 500 handler.
    const ALLOWED_RECEIVER_TYPES = ['patient', 'representative'];
    const cleanReceiverType = clean(receiver_type) ? clean(receiver_type).toLowerCase() : null;
    if (cleanReceiverType && !ALLOWED_RECEIVER_TYPES.includes(cleanReceiverType)) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `receiver_type must be one of: ${ALLOWED_RECEIVER_TYPES.join(', ')}`
        }
      });
    }

    // Oct 16, 2026: "Paid" is Finance's call, not the MedRep's. See paidTermsRefusal.
    const paidRefusal = paidTermsRefusal(req.user.role, payment_terms, null);
    if (paidRefusal) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: paidRefusal } });
    }

    // Accepts a real boolean, and the strings a form or query string produces.
    // Anything else is left NULL ("not answered") rather than being coerced —
    // `Boolean('false')` is true, and silently recording the opposite of what
    // someone said is worse than recording nothing.
    let cleanIsDoctor = null;
    if (is_doctor === true || is_doctor === 1 || is_doctor === 'true' || is_doctor === '1') cleanIsDoctor = 1;
    else if (is_doctor === false || is_doctor === 0 || is_doctor === 'false' || is_doctor === '0') cleanIsDoctor = 0;

    // 'YYYY-MM-DD' — the shape <input type="date"> produces and the shape Zoho
    // wants for shipment_date. Rejected rather than passed through, since Zoho
    // refuses the whole Sales Order over a malformed date and the error it
    // gives back names neither the field nor the value.
    const cleanTin = clean(customer_tin);
    const cleanShipmentDate = clean(expected_shipment_date);
    if (cleanShipmentDate && !/^\d{4}-\d{2}-\d{2}$/.test(cleanShipmentDate)) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'expected_shipment_date must be YYYY-MM-DD' }
      });
    }

    if (invoicing_from != null && clean(invoicing_from) && !ALLOWED_INVOICING_FROM.includes(clean(invoicing_from))) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `invoicing_from must be one of: ${ALLOWED_INVOICING_FROM.join(', ')}`
        }
      });
    }

    // Sep 22, 2026: a line item may override the order's own invoicing_from
    // — the trigger for a split-invoicing order (two Zoho Sales Orders
    // instead of one, see services/orderSplitService.js). Same enum, same
    // "reject a bad value early" reasoning as the order-level check above.
    // Absent/blank is fine — it means "follow the order", every item's
    // default.
    const badItemInvoicingFrom = items.find(
      (it) => it.invoicing_from != null && clean(it.invoicing_from) && !ALLOWED_INVOICING_FROM.includes(clean(it.invoicing_from))
    );
    if (badItemInvoicingFrom) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Each item's invoicing_from must be one of: ${ALLOWED_INVOICING_FROM.join(', ')}`
        }
      });
    }

    // Verify customer exists
    const customer = await db.prepare('SELECT * FROM customers WHERE id = ? AND is_active = 1').get(customer_id);
    if (!customer) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Customer not found' } });

    const gateError = checkTestCustomerGate(customer);
    if (gateError) return res.status(403).json({ success: false, error: gateError });

    const resolvedCustomerType = customer.type || customer_type || 'direct';
    // Sep 14, 2026: Zoho's "Item Tax Preference". Absent means INCLUSIVE.
    // Read back from the live org: every Sales Order this app has created was
    // priced by Zoho with VAT inside the rate, so an order that does not say
    // otherwise is priced the way the customer is actually billed.
    const taxPref = req.body.is_inclusive_tax;
    const isInclusiveTax = taxPref === undefined || taxPref === null || taxPref === ''
      ? true
      : parseInclusiveTax(taxPref);

    // Calculate totals and validate products
    let total_amount = 0;
    const resolvedItems = [];
    for (const item of items) {
      if (!item.product_id || !item.quantity || item.quantity <= 0) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Each item needs product_id and quantity > 0' } });
      }
      // Sep 1, 2026 (7): tell the difference between "no such product" and
      // "that product is deactivated in Zoho". Both used to answer NOT_FOUND,
      // which was actively misleading now that the order form lists inactive
      // items — a MedRep would see the medicine on screen and be told it does
      // not exist. Zoho rejects an inactive item on a Sales Order
      // ("Inactive items cannot be added to the sales order"), so this is the
      // same refusal, just made early and in words that explain it.
      const product = await db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
      if (!product) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `Product ${item.product_id} not found` } });
      if (!product.is_active) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'PRODUCT_INACTIVE',
            message: `"${product.name}" is marked Inactive in Zoho and cannot be added to a Sales Order. Reactivate it in Zoho, run an inventory sync, then try again.`
          }
        });
      }

      // Aug 30, 2026: Rate is now an editable line-item field on the order
      // form (matching a Zoho Sales Order line item, which always allows
      // overriding the catalog rate) — falls back to the product's catalog
      // price when not sent, so every existing caller that never sent a
      // rate (older frontend, the tests above) behaves exactly as before.
      const rate = (item.rate !== undefined && item.rate !== null && item.rate !== '')
        ? Math.max(0, Number(item.rate))
        : product.unit_price;
      const subtotal = rate * item.quantity;

      // Per-line Discount (flat currency amount) and Tax (simple flat-rate
      // preset, e.g. "VAT 12%") — both default to zero/none, so an item
      // that doesn't send them produces line_total === subtotal, unchanged
      // from before this field existed.
      // Sep 14, 2026: one helper for both create and updateItems, so the
      // Tax Inclusive / Exclusive rule cannot drift between them.
      // Sep 14, 2026 (2): the tax used to be the ITEM'S OWN unconditionally —
      // Zoho applies the item's configured tax to a Sales Order line whatever
      // the app sends, so a per-line pick could only disagree with what the
      // customer is actually billed.
      // Sep 18, 2026: reversed on request — tax is now editable per line for
      // EVERY item, not just one not yet pulled from Zoho, and what the
      // client sends now wins whenever it sends one. This is a deliberate,
      // known trade: it prices and stores what the client picked, and Zoho
      // will still apply the item's own tax on sync regardless — so this
      // order's total here can diverge from the eventual Zoho invoice for a
      // product with a configured tax. The order form and item editor both
      // say so next to the control. Falls back to the item's own Zoho tax
      // only when the client sends none at all (older/other callers).
      const clientTaxPercent = item.tax_percent !== undefined && item.tax_percent !== null && item.tax_percent !== ''
        ? Number(item.tax_percent)
        : null;
      const { discountAmount, taxPercent, lineTotal } = computeLine({
        subtotal,
        discount: item.discount,
        taxPercent: clientTaxPercent != null ? clientTaxPercent : product.tax_percentage,
        inclusive: isInclusiveTax
      });

      // Sep 18, 2026: the MedRep's own note on this line's pricing — why a
      // discount was given, why the rate differs from the product's own.
      // Capped, same 300-char convention as stock_announcements' message.
      const priceRemark = clean(item.price_remark)?.slice(0, 300) || null;

      total_amount += lineTotal;
      resolvedItems.push({
        product_id: item.product_id,
        quantity: item.quantity,
        unit_price: rate,
        subtotal,
        discount_amount: discountAmount,
        tax_percent: taxPercent,
        // Same reversal as taxPercent just above — the client's label wins
        // when it sends one.
        tax_label: clean(item.tax_label) || (product.tax_name ? clean(product.tax_name) : null),
        line_total: lineTotal,
        sku: product.sku,
        name: product.name,
        zoho_item_id: product.zoho_item_id,
        unit: product.unit,
        price_remark: priceRemark,
        // Sep 22, 2026: null for every item that follows the order (still
        // the overwhelming default) — see services/orderSplitService.js.
        invoicing_from: clean(item.invoicing_from) || null
      });
    }

    // Nov 14, 2026: Buy 1 Take 1. Each product on an open promo gets the same quantity again,
    // free, whatever the form sent (see services/promoService.js). Free lines are ₱0, so the
    // total does not change.
    const promo = applyB1T1(resolvedItems, await activeB1T1ProductIds());
    if (promo.added.length) resolvedItems.splice(0, resolvedItems.length, ...promo.lines);

    // Sep 22, 2026: split off any items explicitly set to the OTHER
    // invoicing_from entity — see services/orderSplitService.js. splitItems
    // is null for every order that doesn't do this (still the overwhelming
    // default), and primaryItems is then just resolvedItems unchanged.
    const { primaryItems, splitItems, splitInvoicingFrom, primaryInvoicingFrom } = groupItemsByInvoicingFrom(resolvedItems, clean(invoicing_from));
    const effectiveInvoicingFrom = primaryInvoicingFrom || clean(invoicing_from);

    // 1. Generate unique Getmeds Order ID (GM-YYYYMMDD-XXXX)
    const getmedsOrderId = await generateOrderId();
    const isDraft = requestedStatus === 'draft';
    // Sep 7, 2026: THIS single call is the entire "Create New Order" flow —
    // the frontend never calls a separate submit() (see that function's own
    // header comment below for why, and why its own copy of this same gate
    // is effectively unreachable from the app). So the MedRep-approval gate
    // ("the order will not sync to zoho unless management checks it") has
    // to live HERE too, or every MedRep order keeps reaching Zoho
    // immediately through this path exactly as it always did — which is
    // exactly the bug this line fixes. Management/admin — including an
    // admin raising an order "on behalf of" a MedRep in TEST_MODE, where
    // req.user is still admin — is unaffected: this checks req.user's OWN
    // role, not the order's medrep_id/effectiveActor.
    // Sep 22, 2026: 'team_lead' added — a team lead is a limited-privilege
    // role (view-only everywhere else in this app), not a Management-level
    // one, so their own orders wait for Management approval the same way a
    // MedRep's do — whether raised for themselves or for one of their team.
    // This is req.user's OWN role, same as the medrep case: it does not
    // matter whether the order is on behalf of someone else.
    const isMedRepDirectSubmit = !isDraft && ['medrep', 'team_lead'].includes((req.user.role || '').toLowerCase());
    // Sep 8, 2026 (3): widened per Faith's request — the management-review
    // gate now also fires for ANY B2B order, not only ones a MedRep submits
    // directly. isMedRepDirectSubmit keeps its original narrow meaning
    // (whether req.user themselves is a medrep); requiresManagementApproval
    // is what everything below actually gates on, so a Management-raised
    // B2B order now also waits for a (different) Management approval before
    // it reaches Zoho, same as a MedRep's own order always has.
    const requiresManagementApproval = isMedRepDirectSubmit || (!isDraft && effectiveDivision === 'B2B');
    const isCredit = resolvedCustomerType === 'credit';
    // Sep 1, 2026: same change as submit() below — a credit order stops at
    // 'so_created' until Zoho confirms the Sales Order, instead of landing
    // in the Dispatch queue while the SO is still an unconfirmed Draft. This
    // path (create-and-submit in one call) had its own copy of the rule, so
    // it had to be fixed in both places or the two entry points would
    // disagree about where a credit order starts.
    const finalStatus = isDraft
      ? 'draft'
      // Sep 12, 2026: a credit order goes to FINANCE, not to a waiting room.
      //
      // It used to stop at 'so_created' until somebody confirmed the Sales
      // Order by hand in Zoho Books; only then did it reach Finance. That made
      // Finance's verification a record-keeping act that changed nothing,
      // while the step which actually released the order happened in another
      // system with no connection between the two -- and an order nobody
      // thought to confirm in Zoho simply sat there (GM-20260912-0003).
      //
      // Now Finance verifies first and the app confirms the Sales Order in
      // Zoho on their behalf. See finance.controller.js's verifyAccount.
      //
      // Sep 14, 2026: under GETMEDS_WORKFLOW_V2 a direct order goes to Finance
      // too. Dispatch invoices from this app under that switch, so this is
      // the one place anybody checks the price and the proof of payment
      // before the invoice is raised — and every order needs that.
      //
      // Sep 14, 2026 (2): EVERY order goes to Finance now, switch or not. With
      // the switch off, a direct order went straight to 'ready_for_draft_invoice'
      // and nobody checked it after Management approved it (GM-20260914-0006).
      // Approval is Management's decision about the order; Finance's check is
      // about the customer's account and payment. Neither stands in for the
      // other, so neither can be skipped.
      : (requiresManagementApproval ? 'pending_management_approval' : 'ready_for_finance_verified');
    const now = new Date().toISOString();
    // "Sales Order Date (Automatic Today)" on the form — always set here,
    // server-side, to today's date. There is no client override; a
    // sales_order_date sent in the request body (there isn't one — the
    // frontend never sends it) would be ignored regardless.
    const salesOrderDate = now.slice(0, 10);

    // Sep 8, 2026 (3): the order form's "Admin" field shows whoever is
    // logged in creating this order, explicitly labeled "not sent to
    // Zoho" — until now. Per the user's request, that identity now goes to
    // Zoho's "GM Lead ID" custom field (cf_gm_lead_id, confirmed live on
    // this org — see LiveZohoAdapter.js). Only set when the creator is NOT
    // the order's own MedRep: a MedRep creating their own order has no
    // separate "admin" to report (the form doesn't even show that field
    // then — see OrderForm.jsx's canPickMedrep-gated "Admin" pill); their
    // identity is already the Salesperson. Persisted on the order (below)
    // so submit()/zohoPayloadBuilder.js's retry rebuild send the same
    // value later, rather than re-deriving it from whoever happens to be
    // submitting or retrying at that later moment.
    const gmLeadId = (req.user.role || '').toLowerCase() !== 'medrep' ? req.user.name : null;

    // Sep 9, 2026: the TIN, written to the CONTACT before the Sales Order is
    // created — and that order matters.
    //
    // Zoho refuses to create a Sales Order for a "business" sub-type contact
    // whose cf_tin is empty (see ZohoAdapter.updateContactTin, added Sep 8 for
    // exactly this). So a MedRep who supplies the missing TIN on the order
    // form has to have it reach the contact BEFORE the createSalesOrder call
    // below, or the order they just fixed still fails on the same complaint.
    //
    // Soft-gated, like every other Zoho write in this app: setCustomerTin
    // never throws, a Zoho-side failure leaves the local value saved, and
    // nothing here can stop the order being raised. It is also a no-op when
    // the value is unchanged, which is the common case — the form sends back
    // whatever it was shown.
    let tinResult = null;
    if (cleanTin) {
      tinResult = await setCustomerTin(customer.id, cleanTin);
      if (tinResult?.zohoError) {
        console.warn(`[ORDERS] TIN for customer ${customer.id} saved locally but not pushed to Zoho: ${tinResult.zohoError}`);
      }
    }

    // 2. Create Zoho SO *before* opening the DB transaction below.
    let zohoResult = null;
    let zohoSyncStatus = 'pending';
    let zohoError = null;
    const zohoPayload = {
      getmeds_order_id: getmedsOrderId,
      customer_name: customer.name,
      customer_type: resolvedCustomerType,
      customer_master_type: customer.type,
      zoho_customer_id: customer.zoho_contact_id || null,
      total_amount,
      delivery_address,
      // Sep 22, 2026: only the PRIMARY entity's items — see
      // groupItemsByInvoicingFrom above. Every order without a split has
      // primaryItems === resolvedItems (every item followed the order), so
      // this Sales Order still gets every line exactly as before this
      // feature existed. A split's own items go to their own Sales Order
      // separately, after the order row exists — see below.
      items: primaryItems,
      // Sep 14, 2026: the order's tax preference, so Zoho puts the item's VAT
      // inside the rate or on top of it exactly as this app priced it.
      is_inclusive_tax: isInclusiveTax,
      // Aug 30, 2026 (3): wired to Zoho's "Doctor Name" / "Source" custom
      // fields on the Sales Order (see LiveZohoAdapter.createSalesOrder —
      // confirmed live via ZohoInventory_get_sales_order that this org
      // already has both configured, with matching customfield_ids).
      doctor_name: clean(doctor_name),
      order_source: clean(order_source),
      // Aug 30, 2026 (4): wired to Zoho's "Invoicing From" custom field —
      // same discovery as Doctor Name/Source: this org already has
      // cf_invoicing_from configured (not a separate Zoho organization, as
      // ZOHO_SALES_ORDER_FIELD_MAPPING.md previously assumed before this
      // was checked live).
      invoicing_from: effectiveInvoicingFrom,
      // Sep 2, 2026: the ordering MedRep's own Salesperson —
      // "<division> | <display name>" from their sign-up, generated in the
      // database (users.salesperson).
      //
      // Keyed off effectiveActor, NOT req.user: in TEST_MODE an admin can
      // raise the order for a named MedRep (see resolveOrderMedrep), and the
      // Sales Order has to carry that rep's Salesperson — attributing it to
      // the admin would defeat the entire point of being able to choose.
      // Same row that goes into orders.medrep_id below, so the two can never
      // disagree.
      //
      // NULL for an account created before sign-up collected a division
      // (the seeded logins), in which case LiveZohoAdapter falls back to
      // the TEST | MEDREP stand-in for TestGM- orders and to nothing for a
      // real one — see the note there.
      //
      // Sep 5, 2026 (4): sends `effectiveSalesperson`, not
      // `medrepProfile.salesperson` directly — the two only differ when
      // Management typed a Salesperson manually for this order (see above).
      salesperson_name: effectiveSalesperson,
      // Sep 2, 2026: Division / Sub-division — this org's own Sales Order
      // custom fields (cf_division / cf_sub_division), read from the same
      // user row as the Salesperson above so all three agree.
      //
      // Sep 5, 2026 (3): Sub-division sends `effectiveSubDivision` (this
      // order's own value, whether typed on the form or defaulted from the
      // account above) rather than the account's value directly, since it
      // can legitimately differ from `medrepProfile.sub_division` for this
      // one order.
      //
      // Sep 5, 2026 (4): Division now works the same way — sends
      // `effectiveDivision`, which is `medrepProfile.division` unless
      // Management typed a different one for this order (see above). Only
      // Management can make the two disagree; a MedRep's own Division still
      // always comes straight from their account.
      division: effectiveDivision,
      sub_division: effectiveSubDivision,
      headquarter: cleanHeadquarter,
      // Sep 8, 2026: Delivery Method and Terms — collected on the form and
      // stored locally (intake_delivery_method/intake_terms) since Aug 30,
      // but never forwarded to Zoho until now. Both are plain top-level
      // fields on Zoho's own Sales Order (confirmed against the live Sales
      // Order field list, and already read back the same way by
      // zohoEditDiffService.js's TRACKED_FIELDS for the edit trail) — no
      // custom-field mapping needed, unlike Doctor Name/Source/Invoicing
      // From above.
      delivery_method: clean(delivery_method),
      terms: clean(terms),
      // Sep 8, 2026 (2): Payment Terms. Confirmed live on SO-67174 (created
      // with this field unwired, then hand-edited in Zoho) that Zoho's real
      // Sales Order shape is `payment_terms` (day-count integer) PLUS
      // `payment_terms_label` (display string) together — that edit came
      // back as payment_terms:30, payment_terms_label:"30 days". Sending
      // just the raw local string here; LiveZohoAdapter.js does the
      // label -> {payment_terms, payment_terms_label} split, same division
      // of labor as Salesperson (name resolved to an id at the adapter
      // layer, not here).
      payment_terms: clean(payment_terms),
      // Sep 9, 2026: Expected Shipment Date -> Zoho's own `shipment_date`.
      // A plain top-level field on the Sales Order, like delivery_method and
      // terms above — no custom-field mapping, and no invented
      // customfield_id, which is what makes it the only one of the five new
      // Master Form fields that goes to Zoho at all. GL Number, Receiver
      // Type and Is-Doctor have no field on this org's Sales Order, so they
      // stay local; the TIN goes on the CONTACT, not the order.
      expected_shipment_date: cleanShipmentDate,
      // Sep 8, 2026 (3): see the gmLeadId note above — wired to Zoho's
      // "GM Lead ID" custom field.
      gm_lead_id: gmLeadId
    };
    // Aug 30, 2026: each line's discount/tax are still not added to this
    // payload. See ZOHO_SALES_ORDER_FIELD_MAPPING.md for exactly which Zoho
    // Sales Order field each remaining one is meant to land on.
    //
    // Only ever creates the Zoho Sales Order (as a plain Draft — nothing
    // here confirms it). Confirming, invoicing, and recording payment all
    // happen directly in Zoho by Finance now, never through this app.
    //
    // Sep 7, 2026: skipped entirely when requiresManagementApproval — nothing
    // reaches Zoho until Management approves it (see approve() in
    // syncOrderToZohoAndFinalize's section below, which makes this exact
    // call later). zohoResult stays null and zohoSyncStatus stays 'pending',
    // which is the correct, honest state for "not sent yet". (Sep 8, 2026
    // (3): this now also covers a Management-raised B2B order, not only a
    // MedRep's own submission — see requiresManagementApproval above.)
    // Sep 11, 2026: an order for a customer Zoho has not accepted yet.
    //
    // The customer was created here while Zoho's token could not create
    // contacts (see services/customerCreateService.js), so it has no
    // zoho_contact_id. createSalesOrder refuses an unmapped customer loudly
    // and by design, so calling it would fail, queue a retry, and keep failing
    // on every pass until a human intervenes.
    //
    // Skipping the call is not "ignoring the sync": the order is still
    // created, still submittable, still approvable. It just cannot reach Zoho
    // until its customer does, and says so rather than sitting in an outbox
    // looking like a transient network problem.
    // Read off the customer row already fetched above rather than querying
    // again — and off `customer`, which is the variable that actually exists
    // here. (`customerId` does not; the request field is `customer_id`.)
    const customerHeld = customer.zoho_sync_status === 'pending';

    if (customerHeld) {
      zohoSyncStatus = 'pending';
      zohoError = 'Customer is not in Zoho yet — this order will sync once the customer does.';
    } else if (!isDraft && !requiresManagementApproval) {
      if (isDryRunMode()) {
        // ZOHO_DRY_RUN=true — no HTTP call to Zoho is made at all.
        zohoResult = buildDryRunSalesOrder(zohoPayload);
        zohoSyncStatus = 'skipped';
      } else {
        try {
          zohoResult = await zoho.createSalesOrder(zohoPayload);
          zohoSyncStatus = 'synced';
        } catch (err) {
          zohoSyncStatus = 'failed';
          zohoError = err.message;
          console.error(`[ZOHO] createSalesOrder failed for ${getmedsOrderId} — order will still be created and queued for automatic retry:`, err.message);
        }
      }
    }

    const createOrderTxn = db.transaction(async () => {
      const result = await db.prepare(`
        INSERT INTO orders (
          getmeds_order_id, customer_id, medrep_id, raised_by_id, status, customer_type, total_amount,
          delivery_address, delivery_notes,
          intake_courier, intake_doctor, intake_hospital, intake_patient, intake_mop,
          intake_receiver, intake_contact_no, intake_source, intake_pls_give,
          sales_order_date, intake_delivery_method, intake_terms, intake_payment_terms, invoicing_from,
          no_payment_proof_reason, no_payment_proof_note, no_rx_reason, sub_division,
          division, salesperson, gm_lead_id,
          -- Sep 9, 2026: the Master Form fields. See schema.pg.sql.
          intake_expected_shipment_date, intake_gl_number, intake_receiver_type,
          intake_is_doctor, intake_tin,
          zoho_so_id, zoho_so_number, zoho_so_status, zoho_sync_status,
          created_at, submitted_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        getmedsOrderId,
        customer_id,
        effectiveActor.id,
        // Sep 12, 2026: who filled the form in, when that is not the owner
        // above. NULL for the ordinary case rather than a copy of
        // effectiveActor.id — see schema.pg.sql. Every ownership check and
        // the orders list read this alongside medrep_id, which is what makes
        // an on-behalf order appear for BOTH people.
        onBehalfOf ? req.user.id : null,
        finalStatus,
        resolvedCustomerType,
        total_amount,
        delivery_address,
        delivery_notes || null,
        clean(courier),
        clean(doctor_name),
        clean(hospital_name),
        clean(patient_name),
        clean(mode_of_payment),
        clean(receiver_name),
        clean(receiver_contact_no),
        clean(order_source),
        clean(pls_give_note),
        salesOrderDate,
        clean(delivery_method),
        clean(terms),
        clean(payment_terms),
        effectiveInvoicingFrom,
        clean(no_payment_proof_reason),
        clean(no_payment_proof_note),
        clean(no_rx_reason),
        effectiveSubDivision,
        effectiveDivision,
        effectiveSalesperson,
        clean(gmLeadId),
        cleanShipmentDate,
        clean(gl_number),
        cleanReceiverType,
        cleanIsDoctor,
        cleanTin,
        zohoResult ? zohoResult.salesorder.salesorder_id : null,
        zohoResult ? zohoResult.salesorder.salesorder_number : null,
        // Sep 1, 2026: seed the Zoho-side status ('draft' as Zoho creates
        // it). Without this baseline the first "Confirm" in Zoho had nothing
        // to diff against and logged "no change detected in the fields this
        // app tracks" instead of "confirmed" — see submit() below.
        zohoResult ? (zohoResult.salesorder.status || 'draft') : null,
        zohoSyncStatus,
        now,
        isDraft ? null : now,
        now
      );

      const orderId = result.lastInsertRowid;

      // Sep 14, 2026: the column is DEFAULT 0 (exclusive — how every order
      // before this was priced here), so only an inclusive order needs the
      // write. Guarded on the column existing, because this runs inside the
      // order's transaction: in Postgres a failed statement aborts the whole
      // transaction even when caught, so a deploy that lands before the
      // migration must SKIP this write rather than attempt it. See
      // services/schemaColumns.js.
      if (isInclusiveTax && (await hasColumn('orders', 'is_inclusive_tax'))) {
        await db.prepare('UPDATE orders SET is_inclusive_tax = 1 WHERE id = ?').run(orderId);
      }
      // Sep 14, 2026: Headquarter — same guard, same reason. Before the
      // migration it still reaches Zoho (the payload above carries it); it is
      // only not kept here.
      if (cleanHeadquarter && (await hasColumn('orders', 'headquarter'))) {
        await db.prepare('UPDATE orders SET headquarter = ? WHERE id = ?').run(cleanHeadquarter, orderId);
      }

      // Insert line items
      // Sep 18, 2026: price_remark — same guard as headquarter/is_inclusive_tax
      // just above, checked once rather than per item. Before the migration,
      // a remark a MedRep typed is simply not kept, same as headquarter above.
      const canWriteRemark = await hasColumn('order_items', 'price_remark');
      // Sep 22, 2026: invoicing_from — same guard, same reason. Before the
      // migration a per-line entity override is simply not kept, and every
      // item quietly follows the order (today's only behavior) until it is.
      const canWriteItemInvoicingFrom = await hasColumn('order_items', 'invoicing_from');
      const itemColumns = ['order_id', 'product_id', 'quantity', 'unit_price', 'subtotal', 'discount_amount', 'tax_percent', 'tax_label', 'line_total'];
      if (canWriteRemark) itemColumns.push('price_remark');
      if (canWriteItemInvoicingFrom) itemColumns.push('invoicing_from');
      const insItem = db.prepare(
        `INSERT INTO order_items (${itemColumns.join(', ')}) VALUES (${itemColumns.map(() => '?').join(', ')})`
      );
      for (const ri of resolvedItems) {
        const values = [
          orderId, ri.product_id, ri.quantity, ri.unit_price, ri.subtotal,
          ri.discount_amount, ri.tax_percent, ri.tax_label, ri.line_total
        ];
        if (canWriteRemark) values.push(ri.price_remark);
        if (canWriteItemInvoicingFrom) values.push(ri.invoicing_from);
        await insItem.run(...values);
      }

      // Oct 2, 2026: which Patient Assistance Program, kept on the timeline.
      if (typeof pap_program === 'string' && pap_program.trim()) {
        await logEvent({
          orderId,
          eventType: 'PAP_PROGRAM_SET',
          actorId: effectiveActor.id,
          actorName: effectiveActor.name,
          notes: `Patient Assistance Program: ${pap_program.trim().slice(0, 80)}`
        });
      }

      // 2. Evaluate Workflow Gate & Create Child Records
      if (isDraft) {
        await logEvent({
          orderId,
          eventType: 'ORDER_CREATED',
          newStatus: 'draft',
          actorId: effectiveActor.id,
          actorName: effectiveActor.name,
          // Sep 7, 2026 (3): Management raising an order for a named MedRep
          // (the normal, production "Create this order for" picker — not
          // just the admin/TEST_MODE case below) gets its own plain-English
          // line instead of the TEST_MODE-flavored one, since it happens
          // every day in production and "(admin, Test Mode)" is simply
          // wrong for it.
          notes: onBehalfOf
            ? (isBackOfficeOrder
                ? `${req.user.name} created an order for ${effectiveActor.name}.`
                : `Draft order created — raised by ${req.user.name} (admin, Test Mode) on behalf of ${effectiveActor.name}`)
            : 'Draft order created',
          metadata: onBehalfOf
            ? { onBehalfOf: true, raisedByUserId: req.user.id, raisedByName: req.user.name }
            : undefined
        });
      } else if (requiresManagementApproval) {
        // Sep 7, 2026: stops here — no child record, no Zoho retry queueing
        // (nothing was sent), no ORDER_SUBMITTED. Those all happen later,
        // inside syncOrderToZohoAndFinalize(), when Management approves.
        // Sep 8, 2026 (3): notes text no longer hardcodes "MedRep" — this
        // branch is now also reached by a Management user raising a B2B
        // order themselves, where "submitted by MedRep" would be wrong.
        await logEvent({
          orderId,
          eventType: 'STATUS_CHANGE',
          oldStatus: 'draft',
          newStatus: 'pending_management_approval',
          actorId: effectiveActor.id,
          actorName: effectiveActor.name,
          notes: onBehalfOf
            // Sep 11, 2026: name the person who actually raised it.
            //
            // This branch is where a MedRep's order lands — their orders are
            // force-routed to management approval, so the draft branch above
            // (which has carried onBehalfOf metadata since Sep 7) never runs
            // for them. When a rep could only raise their OWN orders that made
            // no difference. Now that a rep can raise one for a colleague, an
            // order arriving in the approval queue attributed to someone who
            // never touched it, with nothing recording who did, is exactly the
            // thing that makes the feature unsafe.
            ? `${req.user.name} submitted this order for ${effectiveActor.name} — waiting for Management approval before syncing to Zoho.`
            : isMedRepDirectSubmit
              ? 'Submitted by MedRep — waiting for Management approval before syncing to Zoho.'
              : `Submitted by ${req.user.name} — B2B order, waiting for Management approval before syncing to Zoho.`,
          metadata: onBehalfOf
            ? { onBehalfOf: true, raisedByUserId: req.user.id, raisedByName: req.user.name }
            : undefined
        });
      } else {
        if (isCredit) {
          await db.prepare("INSERT INTO dispatch_records (order_id, status, created_at) VALUES (?, 'queued', datetime('now'))").run(orderId);
        } else {
          await db.prepare("INSERT INTO payments (order_id, status, created_at) VALUES (?, 'pending', datetime('now'))").run(orderId);
        }

        // 3. Trigger Audit Trail (ORDER_SUBMITTED in the same transaction)
        await logEvent({
          orderId,
          eventType: 'ORDER_SUBMITTED',
          oldStatus: 'draft',
          newStatus: finalStatus,
          actorId: effectiveActor.id,
          actorName: effectiveActor.name,
          // Sep 2, 2026: an order raised by an admin FOR a MedRep is
          // attributed to that MedRep everywhere else, which is what makes
          // the Zoho Salesperson right — so the trail has to say who
          // actually clicked, or the attribution becomes untraceable.
          //
          // Sep 7, 2026 (3): Management doing this in production (the
          // normal "Create this order for" picker) gets a plain
          // "[Manager] created an order for [MedRep]" line instead of the
          // "(admin, Test Mode)" phrasing, which only actually applies to
          // the admin/TEST_MODE case.
          notes: onBehalfOf
            ? (isBackOfficeOrder
                ? `${req.user.name} created an order for ${effectiveActor.name} — ${customer.name} (${isCredit ? 'Credit Fast-Track' : 'Direct Patient Payment Queue'}).`
                : `Order submitted for ${customer.name} (${isCredit ? 'Credit Fast-Track' : 'Direct Patient Payment Queue'}) — raised by ${req.user.name} (admin, Test Mode) on behalf of ${effectiveActor.name}`)
            : `Order submitted for ${customer.name} (${isCredit ? 'Credit Fast-Track' : 'Direct Patient Payment Queue'})`,
          metadata: onBehalfOf
            ? { onBehalfOf: true, raisedByUserId: req.user.id, raisedByName: req.user.name }
            : undefined
        });

        if (zohoSyncStatus === 'failed') {
          await zohoRetryService.enqueue({ orderId, payload: zohoPayload, error: zohoError });
          await logEvent({
            orderId,
            eventType: 'ZOHO_SYNC_FAILED',
            oldStatus: finalStatus,
            newStatus: finalStatus,
            actorName: 'System',
            notes: `Zoho sync failed, order proceeds normally and sync is queued for automatic retry: ${zohoError}`
          });
          await noteZohoMissingInfo(orderId, zohoError);
        }
      }

      return { orderId, getmedsOrderId, finalStatus, isCredit, zohoResult };
    });

    const { orderId } = await createOrderTxn();

    // Sep 22, 2026: the split entity's own Sales Order — created only when
    // groupItemsByInvoicingFrom found a line tagged for the OTHER entity,
    // and only at the exact same moment the primary was actually attempted
    // (real or dry-run) above, not while it's deliberately being held back
    // (customerHeld / a draft / awaiting Management approval — those cases
    // reach Zoho later, from syncOrderToZohoAndFinalize below, which does
    // the same check there). Outside the transaction, same reasoning as
    // the primary's own Zoho call: no network call belongs inside an open
    // Postgres transaction holding a connection and row locks.
    if (splitItems && !customerHeld && !isDraft && !requiresManagementApproval) {
      await createSplitSalesOrder({ orderId, getmedsOrderId, primaryPayload: zohoPayload, splitItems, splitInvoicingFrom });
    }

    // Trigger Notifications outside transaction
    if (requiresManagementApproval) {
      const orderDataForNotif = {
        getmeds_order_id: getmedsOrderId,
        customer_name: customer.name,
        status: finalStatus,
        medrep_email: req.user.email
      };

      await notify({
        orderId,
        recipientIds: [effectiveActor.id],
        message: `Your order ${getmedsOrderId} for ${customer.name} has been submitted and is waiting for Management approval before it syncs to Zoho.`,
        eventType: 'ORDER_SUBMITTED',
        orderData: orderDataForNotif
      });

      const managementIds = await getUserIdsByRole('management');
      await notify({
        orderId,
        recipientIds: managementIds,
        message: `Order ${getmedsOrderId} from ${effectiveActor.name} needs your approval before it syncs to Zoho.`,
        eventType: 'MANAGEMENT_APPROVAL_REQUIRED',
        orderData: orderDataForNotif
      });
    } else if (!isDraft) {
      /**
       * Sep 12, 2026: record the approval that raising the order already was.
       *
       * requiresManagementApproval is false here, so nothing was ever going to
       * the approval queue. But the timeline's "Management Approved" stage
       * fills only from a MANAGEMENT_APPROVED event, and this path emitted
       * none — so the stage sat unticked forever and the order read as though
       * it were still waiting on somebody (GM-20260912-0003).
       *
       * WHICH event depends on who raised it, and the distinction is real:
       *
       *   management / admin  -> MANAGEMENT_APPROVED. A manager raising an
       *       order IS the management decision. There is no second person to
       *       route it to, and asking them to approve their own order would be
       *       a rubber stamp with an audit trail.
       *
       *   anyone else         -> APPROVAL_NOT_REQUIRED. Nobody approved this;
       *       the order simply never needed it. Claiming a management approval
       *       that no manager made would be a lie in the one record that
       *       exists to say who decided what.
       *
       * Either satisfies the timeline stage. Only the pair tells the truth.
       */
      const raiserRole = (req.user.role || '').toLowerCase();
      const raiserIsManagement = raiserRole === 'management' || raiserRole === 'admin';

      await logEvent({
        orderId,
        eventType: raiserIsManagement ? 'MANAGEMENT_APPROVED' : 'APPROVAL_NOT_REQUIRED',
        oldStatus: finalStatus,
        newStatus: finalStatus,
        actorId: req.user.id,
        actorName: req.user.name,
        notes: raiserIsManagement
          ? `Approved on creation — raised by ${req.user.name} (${raiserRole}), so no separate approval step applies.`
          : `Raised by ${req.user.name} (${raiserRole}) — no Management approval required for this order.`,
        metadata: { raisedByRole: raiserRole, approvedOnCreation: raiserIsManagement }
      });

      const orderDataForNotif = {
        getmeds_order_id: getmedsOrderId,
        customer_name: customer.name,
        status: finalStatus,
        medrep_email: req.user.email
      };

      await notify({
        orderId,
        recipientIds: [req.user.id],
        message: `Your order ${getmedsOrderId} for ${customer.name} has been submitted (${isCredit ? 'Sales Order drafted in Zoho — awaiting confirmation' : 'Waiting for Finance Payment Verification'}).`,
        eventType: 'ORDER_SUBMITTED',
        orderData: orderDataForNotif
      });

      if (!isCredit) {
        const financeIds = await getUserIdsByRole('finance');
        await notify({ orderId, recipientIds: financeIds, message: `New direct patient order ${getmedsOrderId} requires payment verification.`, eventType: 'PAYMENT_VERIFICATION_REQUIRED', orderData: orderDataForNotif });
      } else {
        const dispatchIds = await getUserIdsByRole('dispatch');
        await notify({ orderId, recipientIds: dispatchIds, message: `New credit order ${getmedsOrderId} is ready for dispatch.`, eventType: 'ORDER_READY_FOR_DISPATCH', orderData: orderDataForNotif });
      }
    }

    // ─── STOCK WARNING ACKNOWLEDGED (Sep 18, 2026) ───────────────────────────
    //
    // The order form warns a MedRep when an item they're ordering has an open
    // Dispatch stock announcement (out of stock / low stock) and asks them to
    // say why they're proceeding anyway — see components/orders/OrderForm.jsx
    // and components/orders/StockWarningModal.jsx. "A warning, never a block"
    // (stockAnnouncements.controller.js): nothing here refuses the order for
    // being flagged, or for arriving with no note. This only records what
    // happened, for Dispatch and Management's benefit — so an order that
    // shows up against an item Dispatch already said was out isn't a mystery.
    //
    // Recomputed from the CURRENT open announcements rather than trusting
    // whatever the client saw when the form was filled — stock can change in
    // the time it takes to submit, and a note attached to an item that is no
    // longer flagged (or was never flagged, from a stale/other client) would
    // misdescribe the order. A note with nothing currently open to attach it
    // to is simply not logged; the item(s) it WAS about, not the free text
    // alone, are what makes it worth a trail entry at all.
    try {
      if (await tableExists('stock_announcements')) {
        const productIds = (items || []).map((i) => parseInt(i.product_id, 10)).filter(Boolean);
        const flagged = productIds.length
          ? await db
              .prepare(
                `SELECT a.kind, p.name AS product_name
                   FROM stock_announcements a
                   JOIN products p ON p.id = a.product_id
                  WHERE a.resolved_at IS NULL AND a.kind IN ('out_of_stock','low_stock')
                    AND a.product_id IN (${productIds.map(() => '?').join(',')})`
              )
              .all(...productIds)
          : [];

        if (flagged.length) {
          const describe = (f) => `${f.product_name} (${f.kind === 'out_of_stock' ? 'out of stock' : 'low stock'})`;
          const note = String(stock_warning_note || '').trim();
          await logEvent({
            orderId,
            eventType: 'STOCK_WARNING_ACKNOWLEDGED',
            oldStatus: finalStatus,
            newStatus: finalStatus,
            actorId: req.user.id,
            actorName: req.user.name,
            notes: `Raised despite Dispatch's stock warning on ${flagged.map(describe).join(', ')}.` +
              (note ? ` MedRep's note: ${note}` : ' No note given.'),
            metadata: { flagged: flagged.map((f) => ({ product_name: f.product_name, kind: f.kind })), note: note || null }
          });

          const recipients = new Set([...(await getUserIdsByRole('dispatch')), ...(await getUserIdsByRole('management'))]);
          await notify({
            orderId,
            recipientIds: [...recipients],
            message: `Order ${getmedsOrderId} was raised despite a stock warning on ${flagged.map(describe).join(', ')}.` +
              (note ? ` Note: ${note}` : ''),
            eventType: 'STOCK_WARNING_ACKNOWLEDGED',
            orderData: { getmeds_order_id: getmedsOrderId, customer_name: customer.name, status: finalStatus }
          });
        }
      }
    } catch (warnErr) {
      // The order itself already exists and is synced (or queued) by this
      // point — a failure recording the acknowledgement must never read back
      // as the order having failed.
      console.error(`[STOCK_WARNING] could not log acknowledgement for order ${orderId}:`, warnErr.message);
    }

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    res.status(201).json({ success: true, data: { order } });
  } catch (err) { next(err); }
};

// ─── SUBMIT ───────────────────────────────────────────────────────────────────

// ─── Shared: push an order's Sales Order to Zoho and finalize its status ──
//
// Sep 7, 2026: extracted out of submit() (unchanged below) so the exact same
// Zoho-sync + finalize logic can be reused by approve() further down. A
// MedRep-submitted order no longer runs this at submit() time — it waits at
// 'pending_management_approval' until Management approves it (see the gate
// inside submit()), and only then does this run — exactly as it always ran
// immediately for a Management/admin submission. Nothing about what this
// does changed in this split, only who calls it and when.
//
// `pipelineActor` is who the audit-trail STATUS_CHANGE hops (submitted ->
// validating -> so_pending -> so_created/ready_for_draft_invoice) are
// attributed to. `notifyRecipientId` is who gets the "your order was
// submitted" notification. For a direct Management/admin submission these
// are both the submitting user (unchanged behavior). For an approve() call
// they are instead the order's own MedRep — those hops represent that
// MedRep's original submission, now released, not the Management user who
// happened to click Approve (that action is logged separately, see
// approve() below).
async function syncOrderToZohoAndFinalize({ order, items, getmedsOrderId, pipelineActor, notifyRecipientId }) {
  const now = new Date().toISOString();
  // If the order already has a submitted_at (set when it entered
  // 'pending_management_approval' at the original MedRep submit), keep it —
  // that is the real submission moment. Otherwise (a direct Management/
  // admin submission, which never visits that gate) this is the first time
  // submitted_at is set, exactly as before this split.
  const submittedAt = order.submitted_at || now;

  // Sep 22, 2026: split off any items explicitly set to the OTHER
  // invoicing_from entity — see services/orderSplitService.js. Same
  // grouping create() does; splitItems is null for every order that
  // doesn't do this.
  const { primaryItems, splitItems, splitInvoicingFrom, primaryInvoicingFrom } = groupItemsByInvoicingFrom(items, order.invoicing_from);
  const effectiveInvoicingFrom = primaryInvoicingFrom || order.invoicing_from;
  if (effectiveInvoicingFrom && effectiveInvoicingFrom !== order.invoicing_from) {
    await db.prepare('UPDATE orders SET invoicing_from = ? WHERE id = ?').run(effectiveInvoicingFrom, order.id);
    order.invoicing_from = effectiveInvoicingFrom;
  }

  // Oct 27, 2026: push intake_tin to the Zoho contact before creating the
  // Sales Order — mirrors exactly what create() does at lines 2467–2487.
  // Without this, orders that go through the management-approval gate never
  // push the TIN, so Zoho rejects the SO creation with "Please Add Customer
  // TIN". Soft-gated: a Zoho failure here never blocks the submission.
  if (order.intake_tin && order.customer_id) {
    const tinResult = await setCustomerTin(order.customer_id, order.intake_tin);
    if (tinResult?.zohoError) {
      console.warn(`[ORDERS] TIN for customer ${order.customer_id} saved locally but not pushed to Zoho (sync path): ${tinResult.zohoError}`);
    }
  }

  const zohoPayload = {
    getmeds_order_id: getmedsOrderId,
    customer_name: order.customer_name,
    customer_type: order.customer_type,
    customer_master_type: order.customer_master_type,
    zoho_customer_id: order.customer_zoho_contact_id || null,
    total_amount: order.total_amount,
    delivery_address: order.delivery_address,
    // Sep 22, 2026: only the PRIMARY entity's items — see
    // groupItemsByInvoicingFrom above and create()'s matching note.
    items: primaryItems,
    // Sep 14, 2026: the stored preference. Unknown (no column yet) is sent as
    // nothing at all, so Zoho falls back to VAT inside the rate — which is
    // also this app's default, so the two still agree.
    is_inclusive_tax: order.is_inclusive_tax == null ? undefined : Boolean(Number(order.is_inclusive_tax)),
    // Same wiring as `create` above — pulled from the draft row this
    // order was created from rather than req.body, since this acts
    // on an already-stored draft.
    doctor_name: order.intake_doctor,
    order_source: order.intake_source,
    invoicing_from: order.invoicing_from,
    // Sep 2, 2026: the Salesperson of the MedRep the ORDER belongs to
    // (order.medrep_id), not whoever is submitting/approving it — an admin
    // or Management user acting on someone's behalf must not have the
    // Sales Order attributed to them. Comes from the users join in the
    // caller's query.
    //
    // Sep 5, 2026 (4): `order.salesperson`/`order.division` (this draft
    // row's own columns) win when set — set only when Management typed a
    // manual override at create() (see effectiveDivision/
    // effectiveSalesperson there) — falling back to the account join
    // otherwise, same pattern as sub_division just below. A draft from
    // before this column existed has it NULL, so it falls through to the
    // account join exactly as it always did.
    salesperson_name: order.salesperson || order.medrep_salesperson || null,
    division: order.division || order.medrep_division || null,
    // Sep 5, 2026 (3): Sub-division now comes from the DRAFT ROW
    // (`order.sub_division`, set at create() — see the long note there),
    // not from the account join, because create() already resolved
    // whatever was typed/picked on the form (or the account default) into
    // that column, and this must send exactly what was decided then.
    // Falls back to the account join only for a draft that predates this
    // column (`order.sub_division` is NULL on any row from before the
    // migration that added it).
    sub_division: order.sub_division || order.medrep_sub_division || null,
    // Sep 14, 2026: the draft row's own Headquarter (undefined before the
    // migration adds the column, and then simply not sent).
    headquarter: order.headquarter || null,
    // Sep 8, 2026: same wiring as `create` above — pulled from the draft
    // row's own intake columns, since this acts on an already-stored draft.
    delivery_method: order.intake_delivery_method || null,
    terms: order.intake_terms || null,
    // Sep 8, 2026 (2): Payment Terms — see the matching note in `create`
    // above for why this is the raw local string, translated at the
    // LiveZohoAdapter layer rather than here.
    payment_terms: order.intake_payment_terms || null,
    // Sep 9, 2026: Expected Shipment Date -> Zoho's `shipment_date`. Present
    // in all three places a payload is built (here, create() above, and
    // services/zohoPayloadBuilder.js for retries) — a field wired into only
    // some of them silently disappears depending on which path sent the order.
    expected_shipment_date: order.intake_expected_shipment_date || null,
    // Sep 8, 2026 (3): GM Lead ID — set once at create() time (see the
    // gmLeadId note there) and simply carried through here, not
    // re-derived from whoever is submitting/approving now.
    gm_lead_id: order.gm_lead_id || null,
    // Oct 9, 2026: the warehouse Management chose at approval; absent = Zoho's main one.
    warehouse_id: order.fulfil_warehouse_id || null
  };
  let zohoResult = null;
  let zohoSyncStatus = 'pending';
  let zohoError = null;
  // Sep 25, 2026: an order that ALREADY has a Sales Order in Zoho must not get
  // another one. It arrives here again when it has been through a hold or a
  // send-back after its first approval and Management approves it a second
  // time: approve, then On Hold, then Resume or Resubmit lands it back at
  // 'pending_management_approval' with its zoho_so_id still set. This function
  // used to call createSalesOrder regardless, so GM-20260925-0042 collected five
  // extra Draft Sales Orders in Zoho (SO-67944 to SO-67948), one per approve
  // click, while the database step below failed each time on a duplicate
  // dispatch_records row and the order never moved.
  //
  // Reusing the recorded one is right, not just safe: edits to an order already
  // in Zoho are pushed to that Sales Order as they are made (updateItems /
  // updateDetails), and attachments added since are pushed below.
  const existingSoId = order.zoho_so_id || null;
  // Only creates the Zoho Sales Order (as a plain Draft — nothing
  // here confirms it). Confirming, invoicing, and recording payment all
  // happen directly in Zoho by Finance now, never through this app.
  if (existingSoId) {
    zohoResult = {
      salesorder: {
        salesorder_id: existingSoId,
        salesorder_number: order.zoho_so_number,
        status: order.zoho_so_status || 'draft'
      }
    };
    zohoSyncStatus = 'synced';
    console.log(`[ORDERS] ${getmedsOrderId} already has Zoho Sales Order ${order.zoho_so_number || existingSoId}; reusing it instead of creating another.`);
  } else if (isDryRunMode()) {
    // ZOHO_DRY_RUN=true — no HTTP call to Zoho is made at all.
    zohoResult = buildDryRunSalesOrder(zohoPayload);
    zohoSyncStatus = 'skipped';
  } else {
    try {
      const existingManual = (typeof zoho.findSalesOrdersByReference === 'function' && !splitItems)
        ? await zoho.findSalesOrdersByReference(getmedsOrderId).then((r) => (r?.salesorders || [])[0] || null)
        : null;
      if (existingManual) {
        zohoResult = { salesorder: existingManual };
        zohoSyncStatus = 'synced';
        console.log(`[ZOHO] Adopted existing Zoho Sales Order ${existingManual.salesorder_number} for ${getmedsOrderId} instead of creating a duplicate.`);
      } else {
        zohoResult = await zoho.createSalesOrder(zohoPayload);
        zohoSyncStatus = 'synced';
      }
    } catch (err) {
      zohoSyncStatus = 'failed';
      zohoError = err.message;
      console.error(`[ZOHO] createSalesOrder failed for ${getmedsOrderId} — order will still be submitted and queued for automatic retry:`, err.message);
    }
  }

  const submitTxn = db.transaction(async () => {
    // Determine next status based on customer type.
    //
    // Sep 1, 2026: a CREDIT order now stops at 'so_created' instead of
    // running straight through to a dispatch-ready state. All this app has
    // done at this point is create a DRAFT Sales Order in Zoho — nobody
    // has confirmed it, and Finance may still void or edit it. Sending it
    // to ready_for_dispatch here put orders in the Dispatch queue that no
    // one had approved, and it also meant the later salesorder.confirmed
    // webhook found the order already past every status it knows how to
    // advance, so confirming in Zoho changed nothing. Credit orders are
    // now released by that webhook (see webhook.controller.js).
    //
    // (Until Sep 14, 2026 a DIRECT order went to 'ready_for_draft_invoice'
    // here and skipped Finance. It now goes to Finance like every order.)
    const isCredit = (order.customer_type === 'credit' || order.customer_master_type === 'credit');
    // Sep 12, 2026: matches the create path above — a credit order goes
    // straight to Finance rather than waiting for someone to confirm the Sales
    // Order in Zoho. Two copies of this rule, and they have to agree.
    //
    // Sep 14, 2026 (2): every order, direct or credit, switch or not — see the
    // create path above. A direct order Management approved used to skip
    // straight to invoicing here with no Finance check at all.
    const finalStatus = 'ready_for_finance_verified';

    // Seed the Zoho-side status as 'draft'. Sep 1, 2026: without this
    // baseline, the first time anyone confirmed the SO in Zoho the
    // "edited in Zoho" handler had a null previous value to compare
    // against, treated it as "just learning the baseline", and logged a
    // bland "no change detected in the fields this app tracks" instead of
    // "Sales Order confirmed in Zoho (draft → confirmed)". It only started
    // reading correctly from the SECOND status change onward.
    const initialZohoStatus = zohoResult ? (zohoResult.salesorder.status || 'draft') : null;

    await db.prepare(`
      UPDATE orders SET
        getmeds_order_id = ?, customer_type = ?, status = ?, submitted_at = ?, updated_at = ?,
        zoho_so_id = ?, zoho_so_number = ?, zoho_so_status = ?, zoho_sync_status = ?
      WHERE id = ?
    `).run(getmedsOrderId, isCredit ? 'credit' : 'direct', finalStatus, submittedAt, now,
      zohoResult ? zohoResult.salesorder.salesorder_id : null,
      zohoResult ? zohoResult.salesorder.salesorder_number : null,
      initialZohoStatus,
      zohoSyncStatus,
      order.id);

    if (zohoSyncStatus === 'failed') {
      await zohoRetryService.enqueue({ orderId: order.id, payload: zohoPayload, error: zohoError });
    }

    // If direct patient, create payment record for Finance queue.
    //
    // Sep 25, 2026: DO NOTHING when one exists. payments and dispatch_records
    // are one-row-per-order (UNIQUE order_id), and an order approved a second
    // time -- after a hold or a send-back -- already has its row from the first
    // approval. The plain INSERT threw 'duplicate key value violates unique
    // constraint "dispatch_records_order_id_key"' and rolled back the whole
    // approval. Keeping the existing row is also correct: it may have moved on
    // (a payment verified, a dispatch step started) and must not be reset.
    if (!isCredit) {
      await db.prepare(`
        INSERT INTO payments (order_id, status, created_at)
        VALUES (?, 'pending', datetime('now'))
        ON CONFLICT (order_id) DO NOTHING
      `).run(order.id);
    }

    // If credit customer, create dispatch record immediately
    if (isCredit) {
      await db.prepare(`
        INSERT INTO dispatch_records (order_id, status, created_at)
        VALUES (?, 'queued', datetime('now'))
        ON CONFLICT (order_id) DO NOTHING
      `).run(order.id);
    }

    // Audit trail — log all status hops. Sep 1, 2026: the credit path now
    // ends at so_created; ready_for_dispatch is logged later, by the
    // salesorder.confirmed webhook that actually earns it.
    // Every order now ends these hops at so_created and is written straight to
    // 'ready_for_finance_verified' above; the old branch that also logged a
    // 'ready_for_draft_invoice' hop belonged to the direct path that skipped
    // Finance, and went with it.
    const statusPath = ['submitted', 'validating', 'so_pending', 'so_created'];

    // Sep 7, 2026: the hop BEFORE this one is either 'draft' (a direct
    // Management/admin submission) or 'pending_management_approval' (a
    // MedRep order Management just approved) — logEvent's oldStatus on the
    // first hop should say which actually happened, not always claim 'draft'.
    let prev = order.status;
    for (const s of statusPath) {
      await logEvent({ orderId: order.id, eventType: 'STATUS_CHANGE', oldStatus: prev, newStatus: s, actorId: pipelineActor.id, actorName: pipelineActor.name,
        notes: s === 'so_created'
          ? (zohoResult
              ? (existingSoId
                  ? `Approved again — its existing Zoho Sales Order ${zohoResult.salesorder.salesorder_number || existingSoId} was kept (no new one created)`
                  : `Zoho SO created: ${zohoResult.salesorder.salesorder_number}`)
              : `Zoho sync failed, queued for automatic retry: ${zohoError}`)
          : undefined });
      prev = s;
    }
    if (!zohoResult && zohoError) await noteZohoMissingInfo(order.id, zohoError);

    // Notify
    const orderDataForNotif = { getmeds_order_id: getmedsOrderId, customer_name: order.customer_name, status: finalStatus, medrep_email: order.medrep_email };

    // Notify the order's MedRep
    await notify({
      orderId: order.id,
      recipientIds: [notifyRecipientId],
      message: `Your order ${getmedsOrderId} for ${order.customer_name} has been submitted (${isCredit ? 'Sales Order drafted in Zoho — awaiting confirmation' : 'Waiting for Finance Payment Verification'}).`,
      eventType: 'ORDER_SUBMITTED',
      orderData: orderDataForNotif
    });

    // Route notification based on customer type
    if (order.customer_type === 'direct') {
      const financeIds = await getUserIdsByRole('finance');
      await notify({ orderId: order.id, recipientIds: financeIds, message: `New direct patient order ${getmedsOrderId} requires payment verification.`, eventType: 'PAYMENT_VERIFICATION_REQUIRED', orderData: orderDataForNotif });
    } else {
      // Sep 1, 2026: Dispatch is told the order exists, not that it's
      // ready — it isn't until Zoho confirms the Sales Order. The
      // ORDER_READY_FOR_DISPATCH notification now fires from the
      // salesorder.confirmed webhook instead.
      const dispatchIds = await getUserIdsByRole('dispatch');
      await notify({ orderId: order.id, recipientIds: dispatchIds, message: `New credit order ${getmedsOrderId} drafted in Zoho — will reach dispatch once Finance confirms the Sales Order.`, eventType: 'ORDER_SUBMITTED', orderData: orderDataForNotif });
    }

    return { getmedsOrderId, finalStatus, zohoResult, zohoSyncStatus };
  });

  const result = await submitTxn();

  // Sep 22, 2026: the split entity's own Sales Order — see create()'s
  // matching call and services/orderSplitService.js. Unlike create(), this
  // function is only ever reached once the order is actually being synced
  // for real (the caller already resolved the draft/pending-approval gate
  // before calling this), so no extra condition is needed here beyond
  // splitItems existing at all.
  //
  // Sep 25, 2026: not again for an order that already had its Sales Order --
  // its split one was made with it the first time.
  if (splitItems && !existingSoId) {
    await createSplitSalesOrder({ orderId: order.id, getmedsOrderId, primaryPayload: zohoPayload, splitItems, splitInvoicingFrom });
  }

  // Sep 21, 2026: the Sales Order just went from not-existing to existing —
  // catch up every attachment the order already has (proof of payment
  // attached while it was still a MedRep draft, most commonly) onto it now.
  // See zohoAttachmentSync.js for why this can't just be "attach on upload".
  if (result.zohoResult) {
    try {
      await pushUnsyncedAttachments(order.id, result.zohoResult.salesorder.salesorder_id);
    } catch (err) {
      console.warn(`[ZOHO] pushUnsyncedAttachments failed for order ${order.id}:`, err.message);
    }
  }

  return result;
}

exports.submit = async (req, res, next) => {
  try {
    const order = await db.prepare(`
      SELECT o.*, c.name as customer_name, c.type as customer_master_type, c.contact_number, c.zoho_contact_id as customer_zoho_contact_id, u.name as medrep_name, u.email as medrep_email, u.salesperson as medrep_salesperson, u.division as medrep_division, u.sub_division as medrep_sub_division
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      WHERE o.id = ?
    `).get(req.params.id);

    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    // Sep 5, 2026: MedReps can submit only their own orders. Management can submit any.
    // Nov 10, 2026: Team Leaders and Leaders can also submit/resubmit orders on behalf of their salespersons.
    const role = (req.user.role || '').toLowerCase();
    const isTeamLeadAllowed = role === 'team_lead' && (
      isTeamLeadsOwnOrder(req.user, order) || (await teamScopeService.canAccessOrder(req.user, order))
    );
    if (!canEditOrder(req.user, order) && !isTeamLeadAllowed) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Not your order' } });
    }
    if (order.status !== 'draft') {
      return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `Order is already ${order.status}, cannot submit` } });
    }
    const gateError = checkTestCustomerGate({ name: order.customer_name, zoho_contact_id: order.customer_zoho_contact_id });
    if (gateError) return res.status(403).json({ success: false, error: gateError });

    // Oct 12, 2026: submitting a draft that was waiting for stock ends the wait.
    if (order.stock_hold_at) {
      await db.prepare('UPDATE orders SET stock_hold_at = NULL, stock_hold_by = NULL, stock_hold_reason = NULL, stock_hold_item = NULL, stock_hold_reminded_at = NULL WHERE id = ?').run(order.id);
    }

    // ─── Sep 7, 2026: MedRep orders wait for Management approval ──────────
    //
    // "When medrep creates an order, the order will not sync to zoho unless
    // the management checks it." Applies to every order a MedRep submits —
    // credit and direct patient alike. It does NOT apply here: when
    // Management (or admin) submits — their own order, or one raised on a
    // MedRep's behalf via medrep_id at create() — nothing changes, the order
    // still syncs to Zoho immediately below, exactly as it always has.
    //
    // Sep 8, 2026 (3): widened, same as create()'s requiresManagementApproval
    // above — ANY B2B order also waits for Management approval here, even
    // one Management raised and is submitting themselves. order.division is
    // this order's own resolved value (set at create() — see the Sep 5 (4)
    // divisions doc); order.medrep_division is the fallback for a draft that
    // predates that column.
    //
    // The order gets its real getmeds_order_id now, at this gate, not later
    // at approval — so it is identifiable in the Management approval queue
    // (GET /api/management/orders?status=pending_management_approval)
    // immediately. See approve()/reject() further down for what happens
    // next.
    const effectiveDivisionForApprovalGate = order.division || order.medrep_division;
    // Sep 22, 2026: 'team_lead' added, same reasoning as create()'s own copy
    // of this gate above.
    const requiresManagementApproval = ['medrep', 'team_lead'].includes(req.user.role) || effectiveDivisionForApprovalGate === 'B2B';
    if (requiresManagementApproval) {
      // Sep 7, 2026 (2): a draft already has a getmeds_order_id — create()
      // assigns one immediately, even to a draft (see the top of create()
      // above). Reuse it here instead of minting a second one: without this,
      // a resubmit after Management's Send Back (pending_management_approval
      // -> draft -> back through this same branch) would silently orphan
      // the order's original id from the approval-queue/audit-trail history
      // it already accumulated under that id.
      const getmedsOrderId = order.getmeds_order_id || await generateOrderId();
      const now = new Date().toISOString();

      await db.prepare(`
        UPDATE orders SET getmeds_order_id = ?, status = ?, submitted_at = ?, updated_at = ? WHERE id = ?
      `).run(getmedsOrderId, 'pending_management_approval', now, now, order.id);

      // Sep 15, 2026: a RESUBMISSION after Management sent the order back.
      // Said so on the trail and to Management, with what they asked to fix,
      // so whoever approves knows to check that it was — an ordinary "needs
      // your approval" read like a brand-new order.
      const sentBack = await db
        .prepare(
          `SELECT actor_name, metadata FROM order_events
            WHERE order_id = ? AND event_type = 'MANAGEMENT_SENT_BACK'
            ORDER BY id DESC LIMIT 1`
        )
        .get(order.id);
      let sentBackReason = null;
      if (sentBack) {
        try {
          sentBackReason = JSON.parse(sentBack.metadata || '{}').reason || null;
        } catch {
          sentBackReason = null;
        }
        sentBackReason = sentBackReason || order.exception_reason || null;
      }

      await logEvent({
        orderId: order.id,
        eventType: 'STATUS_CHANGE',
        oldStatus: 'draft',
        newStatus: 'pending_management_approval',
        actorId: req.user.id,
        actorName: req.user.name,
        notes: sentBack
          ? `Resubmitted by ${req.user.name} after Management (${sentBack.actor_name}) sent it back` +
            `${sentBackReason ? ` for: ${sentBackReason}` : ''} — waiting for Management to re-check before syncing to Zoho.`
          : req.user.role === 'medrep'
            ? 'Submitted by MedRep — waiting for Management approval before syncing to Zoho.'
            : req.user.role === 'team_lead' && isTeamLeadAllowed && Number(order.medrep_id) !== Number(req.user.id)
              ? `Submitted by ${req.user.name} (Team Lead) on behalf of ${order.medrep_name || 'MedRep'} — waiting for Management approval before syncing to Zoho.`
              : `Submitted by ${req.user.name} — B2B order, waiting for Management approval before syncing to Zoho.`,
        metadata: sentBack
          ? { resubmission: true, sent_back_by: sentBack.actor_name, sent_back_reason: sentBackReason }
          : undefined
      });

      const orderDataForNotif = { getmeds_order_id: getmedsOrderId, customer_name: order.customer_name, status: 'pending_management_approval', medrep_email: order.medrep_email };

      const submitterRecipientIds = [req.user.id];
      if (order.medrep_id && Number(order.medrep_id) !== Number(req.user.id)) {
        submitterRecipientIds.push(order.medrep_id);
      }
      await notify({
        orderId: order.id,
        recipientIds: submitterRecipientIds,
        message: Number(order.medrep_id) === Number(req.user.id)
          ? `Your order ${getmedsOrderId} for ${order.customer_name} has been submitted and is waiting for Management approval before it syncs to Zoho.`
          : `Order ${getmedsOrderId} for ${order.customer_name} has been submitted by ${req.user.name} and is waiting for Management approval before it syncs to Zoho.`,
        eventType: 'ORDER_SUBMITTED',
        orderData: orderDataForNotif
      });

      const managementIds = await getUserIdsByRole('management');
      await notify({
        orderId: order.id,
        recipientIds: managementIds,
        message: sentBack
          ? `Order ${getmedsOrderId} from ${order.medrep_name} was RESUBMITTED after being sent back` +
            `${sentBackReason ? ` (${sentBackReason})` : ''} — ready for your re-check.`
          : `Order ${getmedsOrderId} from ${order.medrep_name} needs your approval before it syncs to Zoho.`,
        eventType: sentBack ? 'ORDER_RESUBMITTED' : 'MANAGEMENT_APPROVAL_REQUIRED',
        orderData: orderDataForNotif
      });

      const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
      return res.json({
        success: true,
        data: { order: updatedOrder, zoho: null, zoho_sync_status: 'pending', pending_management_approval: true }
      });
    }

    // Management / admin submitting: unchanged from before this gate existed.
    const items = await db.prepare(`
      SELECT oi.*, p.name as name, p.sku, p.zoho_item_id, p.unit FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id WHERE oi.order_id = ?
    `).all(order.id);
    const getmedsOrderId = await generateOrderId();
    const effectiveActor = await resolveActor(req.user, 'medrep');

    const result = await syncOrderToZohoAndFinalize({
      order, items, getmedsOrderId,
      pipelineActor: effectiveActor,
      notifyRecipientId: effectiveActor.id
    });

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    res.json({
      success: true,
      data: {
        order: updatedOrder,
        zoho: result.zohoResult ? result.zohoResult.salesorder : null,
        zoho_sync_status: result.zohoSyncStatus
      }
    });
  } catch (err) { next(err); }
};

// ─── MANAGEMENT APPROVAL (Sep 7, 2026) ─────────────────────────────────────
//
// "New update: When medrep creates an order, the order will not sync to
// zoho unless the management checks it." A MedRep-submitted order stops at
// 'pending_management_approval' (see the gate inside submit() above)
// instead of reaching Zoho immediately. Management (or admin) approves or
// rejects it here — mirrors finance.controller.js's verifyAccount exactly:
// an explicit decision, with a reason required on rejection, so the trail
// names who decided and why. Orders Management/admin submitted themselves
// never reach this status, so these two actions only ever act on a
// MedRep-raised order.
/**
 * GET /api/orders/:id/stock-check?warehouse_id= — Management / Admin: stock of each line in each
 * Zoho warehouse, measured against the chosen one. Read-only and advisory (never blocks).
 * Oct 9, 2026. See services/stockCheckService.js.
 */
exports.stockCheck = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT id FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const data = await stockCheckService.checkOrderStock(order.id, req.query.warehouse_id || null);
    res.json({ success: true, data });
  } catch (err) { next(err); }
};

exports.approve = async (req, res, next) => {
  try {
    const order = await db.prepare(`
      SELECT o.*, c.name as customer_name, c.type as customer_master_type, c.contact_number, c.zoho_contact_id as customer_zoho_contact_id, u.name as medrep_name, u.email as medrep_email, u.salesperson as medrep_salesperson, u.division as medrep_division, u.sub_division as medrep_sub_division
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      WHERE o.id = ?
    `).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    if (order.status !== 'pending_management_approval') {
      return res.status(409).json({
        success: false,
        error: { code: 'NOT_AWAITING_APPROVAL', message: `This order is at "${order.status}", not awaiting Management approval.` }
      });
    }

    // Dec 5, 2026: a cancellation is waiting on this order — approving would
    // create the Zoho Sales Order for an order about to be cancelled. Confirm
    // the cancellation, or keep the order, first.
    const pendingCancel = await cancelRequestService.latestCancelRequest(order);
    if (pendingCancel) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'CANCEL_REQUEST_PENDING',
          message: `Cancellation was requested on this order (${pendingCancel.reason || 'no reason given'}). Confirm the cancellation or keep the order before approving.`
        }
      });
    }

    const items = await db.prepare(`
      SELECT oi.*, p.name as name, p.sku, p.zoho_item_id, p.unit FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id WHERE oi.order_id = ?
    `).all(order.id);

    const approver = await resolveActor(req.user, 'management');

    // Oct 9, 2026: Management may choose the warehouse the order is sent from. The server
    // re-checks the stock itself (a screen can be stale), refuses a warehouse Zoho does not
    // list, and refuses one that cannot fill the order unless Management acknowledged it.
    // Without a warehouse_id this is exactly the approval it always was.
    const wantedWarehouse = String((req.body || {}).warehouse_id || '').trim();
    let warehouseNote = '';
    let approvalMeta = null;
    if (wantedWarehouse) {
      const check = await stockCheckService.checkOrderStock(order.id, wantedWarehouse);
      if (!check.available) {
        return res.status(503).json({
          success: false,
          error: { code: 'STOCK_CHECK_UNAVAILABLE', message: `${check.reason} Try again, or approve without choosing a warehouse.` }
        });
      }
      const chosen = check.warehouses.find((w) => w.id === wantedWarehouse);
      if (!chosen) {
        return res.status(400).json({ success: false, error: { code: 'INVALID_WAREHOUSE', message: 'That warehouse is not one Zoho lists for these items.' } });
      }
      const shortLines = check.lines.filter((l) => l.status === 'short');
      if (shortLines.length && (req.body || {}).stock_ack !== true) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'STOCK_SHORT',
            message: `${chosen.name} cannot fill ${shortLines.length} line${shortLines.length === 1 ? '' : 's'} of this order (${shortLines.map((l) => l.name).join(', ')}). Choose another warehouse, or approve anyway after acknowledging it.`
          },
          data: { warehouse: chosen.name, short: shortLines.map((l) => ({ name: l.name, needed: l.needed_total, short_by: l.short_by })) }
        });
      }
      await db.prepare('UPDATE orders SET fulfil_warehouse_id = ?, fulfil_warehouse_name = ? WHERE id = ?').run(chosen.id, chosen.name, order.id);
      order.fulfil_warehouse_id = chosen.id;
      order.fulfil_warehouse_name = chosen.name;
      warehouseNote = ` Warehouse: ${chosen.name}` + (shortLines.length ? ` (short on ${shortLines.map((l) => l.name).join(', ')}; acknowledged).` : '.');
      // Dec 12, 2026: kept on the event too, so the Conversation (and Dispatch,
      // who fills the order) shows the warehouse and the short lines plainly.
      approvalMeta = {
        warehouse_id: chosen.id,
        warehouse_name: chosen.name,
        short_stock: shortLines.map((l) => ({ name: l.name, sku: l.sku || null, needed: l.needed_total, short_by: l.short_by }))
      };
    }

    // Logged BEFORE the Zoho-sync pipeline runs, and separately from its own
    // STATUS_CHANGE hops — this is the record of WHO approved it, distinct
    // from the pipeline hops that follow (attributed to the order's own
    // MedRep, since those represent the original submission being released,
    // not this approval action itself).
    await logEvent({
      orderId: order.id,
      eventType: 'MANAGEMENT_APPROVED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: approver.id,
      actorName: approver.name,
      notes: 'Approved by Management — syncing to Zoho.' + warehouseNote,
      ...(approvalMeta ? { metadata: approvalMeta } : {})
    });

    const pipelineActor = { id: order.medrep_id, name: order.medrep_name };
    const result = await syncOrderToZohoAndFinalize({
      order, items,
      getmedsOrderId: order.getmeds_order_id,
      pipelineActor,
      notifyRecipientId: order.medrep_id
    });

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    res.json({
      success: true,
      data: {
        order: updatedOrder,
        zoho: result.zohoResult ? result.zohoResult.salesorder : null,
        zoho_sync_status: result.zohoSyncStatus
      }
    });
  } catch (err) { next(err); }
};

exports.reject = async (req, res, next) => {
  try {
    const { reason } = req.body || {};
    // A rejection without a reason is useless to the MedRep who has to act
    // on it — same rule as Finance's verifyAccount.
    if (!String(reason || '').trim()) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'A reason is required when rejecting — it is what the MedRep acts on.' }
      });
    }

    const order = await db.prepare(`
      SELECT o.*, u.name as medrep_name, u.email as medrep_email
      FROM orders o
      LEFT JOIN users u ON o.medrep_id = u.id
      WHERE o.id = ?
    `).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    if (order.status !== 'pending_management_approval') {
      return res.status(409).json({
        success: false,
        error: { code: 'NOT_AWAITING_APPROVAL', message: `This order is at "${order.status}", not awaiting Management approval.` }
      });
    }

    const target = 'on_hold';
    if (!stateMachine.canTransition(order.status, target)) {
      return res.status(409).json({
        success: false,
        error: { code: 'INVALID_TRANSITION', message: `Cannot move from ${order.status} to ${target}` }
      });
    }

    const rejecter = await resolveActor(req.user, 'management');
    const now = new Date().toISOString();
    let newStatus = order.status;

    await db.transaction(async () => {
      const moved = await setOrderStatus(order.id, order.status, target, now);
      newStatus = moved.status;

      await db.prepare('UPDATE orders SET exception_reason = ?, updated_at = ? WHERE id = ?')
        .run(String(reason).trim(), now, order.id);

      await logEvent({
        orderId: order.id,
        eventType: 'MANAGEMENT_REJECTED',
        oldStatus: order.status,
        newStatus,
        actorId: rejecter.id,
        actorName: rejecter.name,
        notes: `Rejected by Management: ${String(reason).trim()}`,
        metadata: { reason: String(reason).trim() }
      });

      await notify({
        orderId: order.id,
        recipientIds: [order.medrep_id].filter(Boolean),
        message: `Order ${order.getmeds_order_id} was rejected by Management: ${String(reason).trim()}`,
        eventType: 'MANAGEMENT_REJECTED',
        orderData: { getmeds_order_id: order.getmeds_order_id, customer_name: order.customer_name, status: newStatus, medrep_email: order.medrep_email }
      });
    })();

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    res.json({ success: true, data: { order: updatedOrder, status: newStatus } });
  } catch (err) { next(err); }
};

// ─── SEND BACK FOR RESUBMISSION (Sep 7, 2026) ──────────────────────────────
//
// A third outcome alongside approve()/reject() above: the order isn't wrong
// enough to reject outright, it just needs a fix (wrong division, a typo'd
// address, a bad line item) — so instead of putting it on hold indefinitely,
// Management sends it back to 'draft'. The order keeps its
// getmeds_order_id; the MedRep (or Management, via updateDetails/updateItems
// below) edits it and resubmits, which runs it through this exact approval
// gate again from the top. Reason is required for the same reason it's
// required on reject() — it's what the MedRep acts on.
exports.sendBack = async (req, res, next) => {
  try {
    const { reason } = req.body || {};
    if (!String(reason || '').trim()) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'A reason is required — it tells the MedRep what to fix.' }
      });
    }

    const order = await db.prepare(`
      SELECT o.*, u.name as medrep_name, u.email as medrep_email
      FROM orders o
      LEFT JOIN users u ON o.medrep_id = u.id
      WHERE o.id = ?
    `).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    if (order.status !== 'pending_management_approval') {
      return res.status(409).json({
        success: false,
        error: { code: 'NOT_AWAITING_APPROVAL', message: `This order is at "${order.status}", not awaiting Management approval.` }
      });
    }

    const target = 'draft';
    if (!stateMachine.canTransition(order.status, target)) {
      return res.status(409).json({
        success: false,
        error: { code: 'INVALID_TRANSITION', message: `Cannot move from ${order.status} to ${target}` }
      });
    }

    const sender = await resolveActor(req.user, 'management');
    const now = new Date().toISOString();
    let newStatus = order.status;

    await db.transaction(async () => {
      const moved = await setOrderStatus(order.id, order.status, target, now);
      newStatus = moved.status;

      // Sep 7, 2026: reuses exception_reason as the "what needs fixing" note
      // — same column reject() writes to, same reasoning: one obvious place
      // to look on the order for why it isn't moving forward. Cleared
      // automatically the next time this order is submitted (see submit()'s
      // gate and create()'s isMedRepDirectSubmit branch — neither writes
      // exception_reason, so a resubmit doesn't carry a stale reason
      // forward once Management approves it).
      await db.prepare('UPDATE orders SET exception_reason = ?, updated_at = ? WHERE id = ?')
        .run(String(reason).trim(), now, order.id);

      await logEvent({
        orderId: order.id,
        eventType: 'MANAGEMENT_SENT_BACK',
        oldStatus: order.status,
        newStatus,
        actorId: sender.id,
        actorName: sender.name,
        notes: `Sent back for resubmission by Management: ${String(reason).trim()}`,
        metadata: { reason: String(reason).trim() }
      });

      await notify({
        orderId: order.id,
        recipientIds: [order.medrep_id].filter(Boolean),
        message: `Order ${order.getmeds_order_id} was sent back by Management for changes: ${String(reason).trim()}`,
        eventType: 'MANAGEMENT_SENT_BACK',
        orderData: { getmeds_order_id: order.getmeds_order_id, customer_name: order.customer_name, status: newStatus, medrep_email: order.medrep_email }
      });
    })();

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    res.json({ success: true, data: { order: updatedOrder, status: newStatus } });
  } catch (err) { next(err); }
};

// ─── RE-SUBMIT A HELD OR EXCEPTION ORDER (Sep 15, 2026; widened Sep 19, 2026) ──
//
// Finance holds an order ("overdue invoices", "no proof of payment"); the
// MedRep sorts it out. An upload or an edit already sends a Finance hold back
// (services/financeHoldService.js), but a fix that happened OUTSIDE the order —
// the customer paid the overdue balance, Finance's remittance shows the money —
// changes nothing on it, so nothing sent it back: GM-20260915-0001 was held
// twice and returned only when Finance reopened it themselves.
//
// This is the MedRep saying so, with the reason: picked ("Proof of payment
// uploaded") or typed.
//
// Sep 19, 2026: widened from "only a Finance hold". Until now a hold or
// exception Management put on had no MedRep-facing way back at all — only
// "Resume order" (management/admin-only) could move it, and the reason given
// was "attach the fix from the Attachments tab", which existed but nothing on
// the order page ever told a MedRep it was there, or invited a reason
// alongside it. A Finance hold still goes back to Finance specifically
// (unchanged, below); anything else resolves to the stage the trail says the
// order was at right before the hold — the same default exports.resume uses —
// and is refused, naming Management, only when that stage cannot be told.
exports.resubmit = async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Say why it is ready again, e.g. "Proof of payment uploaded".' }
      });
    }
    if (reason.length > 500) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'The reason is too long (500 characters at most).' } });
    }

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    // The order's MedRep (or the colleague who raised it), and Management —
    // not Finance (they have Reopen) and not Dispatch.
    //
    // Oct 9, 2026: a Team Lead / Leader too, for an order that is theirs (they are its
    // MedRep, or they raised it). Oct 28, 2026: also for any MedRep on their team.
    const role = String(req.user?.role || '').toLowerCase();
    const isTeamLeadAllowed = role === 'team_lead' && (
      isTeamLeadsOwnOrder(req.user, order) || (await teamScopeService.canAccessOrder(req.user, order))
    );
    const allowed = role === 'management' || role === 'admin' ||
      (role === 'medrep' && canActOnOrder(req.user, order)) ||
      isTeamLeadAllowed;
    if (!allowed) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Only the person who owns or raised this order, or Management, can re-submit it.' }
      });
    }
    if (!['on_hold', 'exception'].includes(order.status)) {
      return res.status(409).json({
        success: false,
        error: { code: 'NOT_ON_HOLD', message: `This order is not on hold or in exception — it is at "${order.status}".` }
      });
    }

    const actor = await resolveActor(req.user, ['medrep', 'team_lead'].includes(role) ? 'medrep' : 'management');

    // The Finance-hold path — unchanged since Sep 15, 2026: goes back to
    // Finance specifically, via the same helper an attachment or an edit
    // triggers automatically while under this exact kind of hold.
    if (order.status === 'on_hold' && (await isFinanceHold(order))) {
      const moved = await returnToFinanceIfHeld(order, actor, {
        reason,
        notes: `Re-submitted for verification by ${actor.name}: ${reason}`,
        notifyMessage: `Order ${order.getmeds_order_id} was re-submitted by ${actor.name}: ${reason} — ready for your re-check.`
      });
      if (!moved) {
        return res.status(409).json({
          success: false,
          error: { code: 'NOT_MOVED', message: 'The order could not be sent back to Finance. Refresh the page and try again.' }
        });
      }
      const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
      return res.json({
        success: true,
        data: { order: updatedOrder, status: updatedOrder.status, message: 'Re-submitted — back with Finance for verification.' }
      });
    }

    // Sep 19, 2026: a hold or exception Management put on — the MedRep's own
    // way back, alongside attaching whatever fixes it (a corrected file, a
    // replacement document). Resolved exactly the way exports.resume resolves
    // it by default: the stage the trail says the order was at right before
    // this hold, not a stage the MedRep gets to pick.
    const target = await statusBeforeHold(order.id);
    if (!target) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'CANNOT_RESUBMIT',
          message: 'Could not tell which stage this order was at before the hold — ask Management to release it.'
        }
      });
    }

    const txn = db.transaction(async () => {
      await db.prepare("UPDATE orders SET status = ?, exception_reason = NULL, updated_at = datetime('now') WHERE id = ?")
        .run(target, order.id);
      await logEvent({
        orderId: order.id,
        eventType: 'ORDER_RESUBMITTED',
        oldStatus: order.status,
        newStatus: target,
        actorId: actor.id,
        actorName: actor.name,
        notes: `Re-submitted by ${actor.name}: ${reason}${order.exception_reason ? ` (was held for: ${order.exception_reason})` : ''}`
      });
    });
    await txn();

    const stageRole = FINANCE_STAGES.includes(target) ? 'finance' : DISPATCH_STAGES.includes(target) ? 'dispatch' : null;
    const recipients = new Set([order.medrep_id, order.raised_by_id, ...(await getUserIdsByRole('management'))]);
    if (stageRole) (await getUserIdsByRole(stageRole)).forEach((uid) => recipients.add(uid));
    recipients.delete(actor.id);
    recipients.delete(null);
    recipients.delete(undefined);
    await notify({
      orderId: order.id,
      recipientIds: [...recipients],
      message: `Order ${order.getmeds_order_id} was re-submitted by ${actor.name} and continues at ${target}. Reason: ${reason}`,
      eventType: 'ORDER_RESUBMITTED',
      orderData: order
    });

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({
      success: true,
      data: { order: updatedOrder, status: updatedOrder.status, message: `Re-submitted — continues at ${target}.` }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/complete — MedRep, Team Lead, or Management confirms customer delivery
 * and marks an order at 'tracking_shared' (or 'dispatched') as 'completed'.
 */
exports.completeOrder = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    }

    const role = String(req.user?.role || '').toLowerCase();
    const isTeamLeadAllowed = role === 'team_lead' && (
      isTeamLeadsOwnOrder(req.user, order) || (await teamScopeService.canAccessOrder(req.user, order))
    );
    const allowed = role === 'management' || role === 'admin' ||
      (role === 'medrep' && canActOnOrder(req.user, order)) ||
      isTeamLeadAllowed;
    if (!allowed) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'You do not have permission to complete this order.' }
      });
    }

    if (!['tracking_shared', 'dispatched'].includes(order.status)) {
      return res.status(409).json({
        success: false,
        error: { code: 'INVALID_STATUS', message: `Only orders with tracking shared or dispatched can be marked as complete. This order is "${order.status}".` }
      });
    }

    const receiverName = String(req.body?.receiver_name || order.intake_receiver || '').trim();
    const deliveryDate = String(req.body?.delivery_date || '').trim() || new Date().toISOString().slice(0, 10);
    const notes = String(req.body?.notes || '').trim();

    const now = new Date().toISOString();
    const actor = await resolveActor(req.user, ['medrep', 'team_lead'].includes(role) ? 'medrep' : 'management');

    await db.transaction(async () => {
      await setOrderStatus(order.id, order.status, 'completed', now);

      await logEvent({
        orderId: order.id,
        eventType: 'ORDER_COMPLETED',
        oldStatus: order.status,
        newStatus: 'completed',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        notes: `Delivery confirmed by ${actor.name} (${actor.role}). Received on ${deliveryDate} by: ${receiverName || 'Customer'}${notes ? `. Notes: ${notes}` : ''}`,
        metadata: {
          receiver_name: receiverName,
          delivery_date: deliveryDate,
          delivery_notes: notes,
          confirmed_by: actor.name,
          confirmed_role: actor.role
        }
      });
    })();

    const management = await getUserIdsByRole('management');
    const recipients = new Set([order.medrep_id, order.raised_by_id, ...management]);
    recipients.delete(actor.id);
    recipients.delete(null);
    recipients.delete(undefined);

    await notify({
      orderId: order.id,
      recipientIds: [...recipients],
      message: `Order ${order.getmeds_order_id} was marked as Completed by ${actor.name}. Received by: ${receiverName || 'Customer'}.`,
      eventType: 'ORDER_COMPLETED',
      orderData: order
    });

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({
      success: true,
      data: {
        order: updatedOrder,
        status: 'completed',
        message: 'Order marked as completed.'
      }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/cancel-held — MedRep, Team Lead, or Management cancels and archives
 * an order currently on hold or exception when it cannot proceed.
 */
exports.cancelHeld = async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'A reason is required to cancel and archive this order.' }
      });
    }

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    }

    const role = String(req.user?.role || '').toLowerCase();
    const isTeamLeadAllowed = role === 'team_lead' && (
      isTeamLeadsOwnOrder(req.user, order) || (await teamScopeService.canAccessOrder(req.user, order))
    );
    const allowed = role === 'management' || role === 'admin' ||
      (role === 'medrep' && canActOnOrder(req.user, order)) ||
      isTeamLeadAllowed;
    if (!allowed) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'You do not have permission to cancel this order.' }
      });
    }

    if (!['on_hold', 'exception'].includes(order.status)) {
      return res.status(409).json({
        success: false,
        error: { code: 'NOT_ON_HOLD', message: `Only orders on hold or exception can be cancelled this way. This order is "${order.status}".` }
      });
    }

    const needsRefund = req.body?.needs_refund === true || req.body?.has_refund === true;
    const kind = 'keep_record';
    const refundStatus = needsRefund ? 'pending' : 'not_due';
    const refundNote = needsRefund ? null : 'No refund due (specified on cancellation)';

    const actor = await resolveActor(req.user, ['medrep', 'team_lead'].includes(role) ? 'medrep' : 'management');
    const now = new Date().toISOString();

    await db.transaction(async () => {
      await setOrderStatus(order.id, order.status, 'cancelled', now);
      await db.prepare(`
        UPDATE orders 
        SET draft_cancelled_at = ?, draft_cancelled_by = ?, draft_cancel_reason = ?, draft_cancel_kind = ?, refund_status = ?, refund_note = ?, updated_at = ?
        WHERE id = ?
      `).run(now, actor.id, reason, kind, refundStatus, refundNote, now, order.id);

      if (await tableExists('refund_requests')) {
        if (needsRefund) {
          await db.prepare(
            `UPDATE refund_requests
                SET status = 'queued', queued_by = ?, queued_at = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
              WHERE order_id = ? AND status IN ('requested', 'approved')`
          ).run(actor.id, now, actor.id, now, reason, now, order.id);
        } else {
          await db.prepare(
            `UPDATE refund_requests
                SET status = 'not_due', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
              WHERE order_id = ? AND status IN ('requested', 'approved', 'queued')`
          ).run(actor.id, now, `Cancelled without refund: ${reason}`, now, order.id);
        }
      }

      await logEvent({
        orderId: order.id,
        eventType: 'ORDER_CANCELLED',
        oldStatus: order.status,
        newStatus: 'cancelled',
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        notes: `Order cancelled & archived by ${actor.name} (${actor.role})${needsRefund ? ' (refund requested)' : ' (no refund needed)'}: ${reason}`,
        metadata: { reason, kind, needs_refund: needsRefund, cancelled_from_status: order.status }
      });
    })();

    if (needsRefund) {
      const finance = (await getUserIdsByRole('finance', 'admin')).filter((id) => id !== actor.id);
      await notify({
        orderId: order.id,
        recipientIds: finance,
        message: `Held order ${order.getmeds_order_id} (₱${Number(order.total_amount).toLocaleString('en-PH')}) was cancelled by ${actor.name} — a refund is requested. Reason: ${reason}`,
        eventType: 'DRAFT_CANCELLED_PAID',
        orderData: order
      });
    }

    const management = await getUserIdsByRole('management');
    const recipients = new Set([order.medrep_id, order.raised_by_id, ...management]);
    recipients.delete(actor.id);
    recipients.delete(null);
    recipients.delete(undefined);

    await notify({
      orderId: order.id,
      recipientIds: [...recipients],
      message: needsRefund
        ? `Order ${order.getmeds_order_id} was cancelled by ${actor.name}. Reason: ${reason}. A refund has been requested from Finance.`
        : `Order ${order.getmeds_order_id} was cancelled & archived by ${actor.name}. Reason: ${reason}.`,
      eventType: 'ORDER_CANCELLED',
      orderData: order
    });

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({
      success: true,
      data: {
        order: updatedOrder,
        status: 'cancelled',
        refund_status: refundStatus,
        message: `Order cancelled and archived${needsRefund ? ' (refund requested)' : ' (no refund needed)'}.`
      }
    });
  } catch (err) { next(err); }
};

async function canMedrepActOnCancel(user, order) {
  const role = String(user?.role || '').toLowerCase();
  if (['management', 'admin'].includes(role)) return true;
  if (role === 'medrep') return canActOnOrder(user, order);
  if (role === 'team_lead') {
    return isTeamLeadsOwnOrder(user, order) || (await teamScopeService.canAccessOrder(user, order));
  }
  return false;
}

/**
 * POST /api/orders/:id/cancel-request { reason, needs_refund? }
 *   MedRep / Team Lead requests to cancel an active order. Alerts Dispatch
 *   (highlighted in red on Dispatch Board) so Dispatch can confirm or decline.
 */
exports.requestCancel = async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'A reason is required to cancel this order.' } });
    }
    if (reason.length > 500) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'The reason is too long (500 characters at most).' } });
    }
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (!(await canMedrepActOnCancel(req.user, order))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have permission to cancel this order.' } });
    }
    if (cancelRequestService.TERMINAL_STATUSES.includes(order.status)) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_TERMINAL', message: `Order is already "${order.status}".` } });
    }

    const existing = await cancelRequestService.latestCancelRequest(order);
    if (existing?.side === 'medrep') {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_REQUESTED', message: 'Cancellation was already requested and is waiting on Dispatch confirmation.' } });
    }
    if (existing?.side === 'dispatch') {
      return res.status(409).json({ success: false, error: { code: 'DISPATCH_REQUESTED', message: 'Dispatch already requested cancellation — confirm it directly instead.' } });
    }

    const role = String(req.user?.role || '').toLowerCase();
    const actor = await resolveActor(req.user, ['medrep', 'team_lead'].includes(role) ? 'medrep' : 'management');
    const needsRefund = req.body?.needs_refund === true;

    await logEvent({
      orderId: order.id,
      eventType: 'MEDREP_CANCEL_REQUESTED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      notes: `MedRep (${actor.name}) requested cancellation: ${reason}`,
      metadata: { reason, needs_refund: needsRefund, initiated_by: 'medrep' }
    });

    // Dec 5, 2026: an order with no Zoho Sales Order yet (e.g. still waiting
    // for Management approval) has nothing for Dispatch to stop — Management
    // confirms it, from the order page, before any Sales Order is made.
    const toManagement = !order.zoho_so_id;
    const confirmerIds = (await getUserIdsByRole(...(toManagement ? ['management', 'admin'] : ['dispatch', 'admin'])))
      .filter((id) => Number(id) !== Number(actor.id));
    if (confirmerIds.length) {
      await notify({
        orderId: order.id,
        recipientIds: confirmerIds,
        message: toManagement
          ? `CANCEL REQUEST from ${actor.name} on ${order.getmeds_order_id}: ${reason}. Not in Zoho yet — please confirm on the order.`
          : `CANCEL REQUEST from ${actor.name} on ${order.getmeds_order_id}: ${reason}. Please confirm on the Dispatch Board.`,
        eventType: 'MEDREP_CANCEL_REQUESTED',
        orderData: order
      });
    }

    const cancel_request = await cancelRequestService.latestCancelRequest(order);
    res.json({
      success: true,
      data: {
        id: order.id,
        cancel_request,
        message: `Cancellation request sent to ${toManagement ? 'Management' : 'Dispatch'} for ${order.getmeds_order_id}.`
      }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/cancel-confirm { needs_refund? }
 *   MedRep confirms a Dispatch-initiated cancel request.
 */
exports.confirmCancel = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (!(await canMedrepActOnCancel(req.user, order))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have permission to confirm cancellation on this order.' } });
    }
    if (cancelRequestService.TERMINAL_STATUSES.includes(order.status)) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_TERMINAL', message: `Order is already "${order.status}".` } });
    }

    const existing = await cancelRequestService.latestCancelRequest(order);
    const role = String(req.user?.role || '').toLowerCase();
    if (!existing && !['admin', 'management'].includes(role)) {
      return res.status(409).json({ success: false, error: { code: 'NO_CANCEL_REQUEST', message: 'No pending Dispatch cancel request on this order.' } });
    }
    if (existing?.side === 'medrep' && !['admin', 'management'].includes(role)) {
      return res.status(409).json({ success: false, error: { code: 'WAITING_DISPATCH', message: 'Waiting for Dispatch to confirm your cancel request.' } });
    }

    const reason = String(req.body?.reason || existing?.reason || 'Confirmed cancellation').trim();
    const needsRefund = req.body?.needs_refund !== undefined ? req.body.needs_refund === true : Boolean(existing?.needs_refund);
    const actor = await resolveActor(req.user, ['medrep', 'team_lead'].includes(role) ? 'medrep' : 'management');

    await cancelRequestService.executeCancelOrder({ order, actor, reason, needsRefund });

    // Dec 5, 2026: Dispatch only when the order reached them (it has a Sales
    // Order); the MedRep who asked, when someone else confirmed it.
    const tellIds = new Set(order.zoho_so_id ? await getUserIdsByRole('dispatch') : []);
    if (existing?.side === 'medrep') { tellIds.add(order.medrep_id); tellIds.add(existing.by_id); }
    [actor.id, null, undefined].forEach((x) => tellIds.delete(x));
    const tellList = [...tellIds].filter((x) => Number(x) !== Number(actor.id));
    if (tellList.length) {
      await notify({
        orderId: order.id,
        recipientIds: tellList,
        message: `${actor.name} confirmed cancellation of ${order.getmeds_order_id}: ${reason}.`,
        eventType: 'ORDER_CANCELLED',
        orderData: order
      });
    }

    res.json({
      success: true,
      data: {
        id: order.id,
        status: 'cancelled',
        cancel_request: null,
        message: `Order ${order.getmeds_order_id} is now cancelled.`
      }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/orders/:id/cancel-decline { reason? }
 *   MedRep declines Dispatch's cancel request (or withdraws MedRep's own request).
 */
exports.declineCancel = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (!(await canMedrepActOnCancel(req.user, order))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have permission to respond on this order.' } });
    }

    const existing = await cancelRequestService.latestCancelRequest(order);
    if (!existing) {
      return res.status(409).json({ success: false, error: { code: 'NO_CANCEL_REQUEST', message: 'There is no pending cancel request on this order.' } });
    }

    const note = String(req.body?.reason || '').trim();
    const role = String(req.user?.role || '').toLowerCase();
    const actor = await resolveActor(req.user, ['medrep', 'team_lead'].includes(role) ? 'medrep' : 'management');
    // Dec 5, 2026: Management answering a MedRep's request keeps the order —
    // it is not the MedRep withdrawing it.
    const byManagement = ['management', 'admin'].includes(role);
    const isWithdraw = existing.side === 'medrep' && !byManagement;
    const managementKept = existing.side === 'medrep' && byManagement;

    await logEvent({
      orderId: order.id,
      eventType: 'CANCEL_REQUEST_DECLINED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      notes: managementKept
        ? `Management (${actor.name}) kept the order active (declined the cancellation request).${note ? ` ${note}` : ''}`
        : isWithdraw
          ? `MedRep (${actor.name}) withdrew cancellation request.${note ? ` ${note}` : ''}`
          : `MedRep (${actor.name}) kept order active (declined Dispatch cancel request).${note ? ` ${note}` : ''}`,
      metadata: { declined_side: existing.side, reason: note || null }
    });

    if (managementKept) {
      const ids = [...new Set([order.medrep_id, existing.by_id])].filter((x) => x && Number(x) !== Number(actor.id));
      if (ids.length) {
        await notify({
          orderId: order.id,
          recipientIds: ids,
          message: `Order ${order.getmeds_order_id}: ${actor.name} (Management) kept the order active — it was not cancelled.${note ? ` (${note})` : ''}`,
          eventType: 'CANCEL_REQUEST_DECLINED',
          orderData: order
        });
      }
    }
    const dispatchIds = order.zoho_so_id || !managementKept
      ? (await getUserIdsByRole('dispatch')).filter((id) => Number(id) !== Number(actor.id))
      : [];
    if (dispatchIds.length && !managementKept) {
      await notify({
        orderId: order.id,
        recipientIds: dispatchIds,
        message: isWithdraw
          ? `Order ${order.getmeds_order_id}: ${actor.name} withdrew the cancel request — keep preparing the order.`
          : `Order ${order.getmeds_order_id}: ${actor.name} did NOT confirm cancellation — keep the order active.${note ? ` (${note})` : ''}`,
        eventType: 'CANCEL_REQUEST_DECLINED',
        orderData: order
      });
    }

    res.json({
      success: true,
      data: {
        id: order.id,
        cancel_request: null,
        message: managementKept ? 'Order kept active — the MedRep was told.' : isWithdraw ? 'Cancel request withdrawn.' : 'Kept order active and notified Dispatch.'
      }
    });
  } catch (err) { next(err); }
};

// ─── EDIT ORDER DETAILS (Sep 7, 2026) ──────────────────────────────────────
//
// updateItems() above already lets the line items be corrected before Zoho
// exists for an order — this is the same idea for everything else on the
// order: delivery/intake fields, Division, Sub-division, Salesperson. Same
// ownership rule as updateItems (a MedRep may edit only their own order;
// Management/admin may edit any).
//
// Once order.zoho_so_id is set a MedRep is refused, same as updateItems —
// editing here would silently desync it from the real Zoho record.
// Sep 19, 2026: Management/admin is the deliberate exception (see the
// zoho_so_id check below) — they CAN edit an order Zoho already has, and
// the edit is pushed to the real Sales Order right after, best-effort, and
// logged in the trail either way.
//
// Deliberately does NOT allow changing customer_id, medrep_id, or
// customer_type here — each has its own cascading implications (Zoho
// contact id, Salesperson/Division resolution, the whole payment-vs-dispatch
// branch) that this endpoint isn't the place to re-derive. Those need a
// fresh order (cancel and recreate), not an edit.
//
// PATCH /api/orders/:id/details — body: any subset of the editable fields
// below. Only fields actually present in the body are validated and
// changed; omitted fields are left alone (partial update, not a full
// replace) — a caller that only wants to fix the Division doesn't have to
// resend everything else.
exports.updateDetails = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    // Sep 7, 2026: same ownership rule as updateItems.
    if (!canEditOrder(req.user, order)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Not your order' } });
    }
    const isManagementCaller = ['management', 'admin'].includes((req.user.role || '').toLowerCase());
    const wasAlreadySynced = Boolean(order.zoho_so_id);
    // Nov 27, 2026: a hold that names what to fix (services/holdItems.js) lets the
    // MedRep change exactly those fields on an order already in Zoho — and only
    // those, only while that hold is open. The edit goes to Zoho like Management's.
    let flaggedFix = false;
    if (wasAlreadySynced && !isManagementCaller) {
      const flagged = await require('../services/holdItems').flaggedEditableFields(db, order);
      const asked = Object.keys(req.body || {}).filter((k) => (req.body || {})[k] !== undefined);
      flaggedFix = flagged.size > 0 && asked.length > 0 && asked.every((k) => flagged.has(k));
    }
    if (wasAlreadySynced && !isManagementCaller && !flaggedFix) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'ALREADY_SYNCED',
          message: 'This order already has a Zoho Sales Order (' + (order.zoho_so_number || order.zoho_so_id) +
            ') — only Management can still edit details on it, since editing here also updates the Zoho record.'
        }
      });
    }
    /**
     * Sep 12, 2026: editable until Zoho has it — the same rule updateItems
     * uses, instead of a narrow list of two statuses.
     *
     * The two endpoints disagreed, and in the worse direction. A held order
     * that had not reached Zoho would accept a change to its LINE ITEMS (the
     * money) and refuse a change to its DETAILS. So a MedRep held with
     * "walang shipment date" could edit the price but not add the shipment
     * date they were being asked for (GM-20260912-0004).
     *
     * The Zoho guard above is the real boundary for a MedRep: once a Sales
     * Order exists, editing here would silently diverge from the record
     * everyone else works from — Management is the one exception, and pushes
     * the edit back to Zoho rather than letting it diverge (see wasAlreadySynced
     * above). Terminal statuses are refused for everyone regardless — cancelled
     * and deleted orders are finished, whatever Zoho knows.
     */
    if (stateMachine.isTerminal(order.status)) {
      return res.status(409).json({
        success: false,
        error: { code: 'CONFLICT', message: `Order is ${order.status} — it can no longer be edited.` }
      });
    }

    const clean = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null;
    // Same value as isManagementCaller above, just named the way the rest
    // of this function already reads it (Division/Salesperson gating below).
    const isManagement = isManagementCaller;
    const ALLOWED_INVOICING_FROM = ['2mg Incorporated', 'Getmeds Philippines Inc.'];
    const body = req.body || {};

    // Column name -> [request field name, validator-or-null]. Only fields
    // actually present in the request body are touched.
    const EDITABLE = {
      delivery_address: 'delivery_address',
      delivery_notes: 'delivery_notes',
      intake_doctor: 'doctor_name',
      intake_receiver: 'receiver_name',
      intake_contact_no: 'receiver_contact_no',
      intake_source: 'order_source',
      intake_delivery_method: 'delivery_method',
      intake_terms: 'terms',
      intake_payment_terms: 'payment_terms',
      invoicing_from: 'invoicing_from',
      sub_division: 'sub_division',
      // Sep 9, 2026: the Master Form fields are editable here too. They have
      // to be: this endpoint is what the send-back flow relies on
      // (Management returns an order to draft, the MedRep fixes it and
      // resubmits — see sendBack), and a GL Number or shipment date that
      // could be entered but never corrected would make that flow useless for
      // exactly the fields most likely to be wrong. Still gated by the same
      // two conditions as everything else here: no Zoho Sales Order yet, and
      // the order is draft or awaiting approval.
      //
      // intake_is_doctor is NOT in this map — it is an integer, and the loop
      // below runs clean() over every value, which would turn 0 into null.
      // It is handled on its own further down.
      intake_expected_shipment_date: 'expected_shipment_date',
      intake_gl_number: 'gl_number',
      intake_receiver_type: 'receiver_type',
      intake_tin: 'customer_tin'
    };

    const updates = {};
    const changedSummary = [];
    // Dec 5, 2026: the edit form sends every field, changed or not, so the
    // trail used to list all of them ("Division: HOS → HOS; …"). Only real
    // changes are recorded now, with readable names, and as a list in the
    // metadata (changed_fields) for the Conversation panel.
    const changedFields = [];
    const FIELD_LABELS = {
      delivery_address: 'Delivery address', delivery_notes: 'Delivery notes', doctor_name: 'Doctor',
      receiver_name: 'Receiver', receiver_contact_no: 'Receiver contact no.', order_source: 'Order source',
      delivery_method: 'Delivery method', terms: 'Remarks', payment_terms: 'Payment terms',
      invoicing_from: 'Invoicing from', expected_shipment_date: 'Expected shipment date', gl_number: 'GL number',
      receiver_type: 'Receiver type', customer_tin: 'Customer TIN', is_doctor: 'Is doctor'
    };
    const noteChange = (label, from, to) => {
      const a = (from === null || from === undefined || String(from).trim() === '') ? null : String(from).trim();
      const b = (to === null || to === undefined || String(to).trim() === '') ? null : String(to).trim();
      if (a === b) return;
      changedFields.push({ field: label, from: a, to: b });
      changedSummary.push(`${label}: ${a || '(none)'} → ${b || '(none)'}`);
    };

    if (Object.prototype.hasOwnProperty.call(body, 'delivery_address') && !clean(body.delivery_address)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'delivery_address cannot be blank' } });
    }
    if (Object.prototype.hasOwnProperty.call(body, 'invoicing_from') && clean(body.invoicing_from) && !ALLOWED_INVOICING_FROM.includes(clean(body.invoicing_from))) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: `invoicing_from must be one of: ${ALLOWED_INVOICING_FROM.join(', ')}` }
      });
    }

    // Sep 9, 2026: same two enums create() validates, checked the same way and
    // for the same reason — a bad value reaching the CHECK constraint fails as
    // a database error rather than a message anyone can act on.
    if (Object.prototype.hasOwnProperty.call(body, 'receiver_type') && clean(body.receiver_type)) {
      const rt = clean(body.receiver_type).toLowerCase();
      if (!['patient', 'representative'].includes(rt)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'receiver_type must be one of: patient, representative' }
        });
      }
      body.receiver_type = rt;
    }
    if (
      Object.prototype.hasOwnProperty.call(body, 'expected_shipment_date') &&
      clean(body.expected_shipment_date) &&
      !/^\d{4}-\d{2}-\d{2}$/.test(clean(body.expected_shipment_date))
    ) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'expected_shipment_date must be YYYY-MM-DD' }
      });
    }

    // Sep 5, 2026 (4)'s rule, unchanged here: Division/Salesperson are only
    // ever settable by Management — a MedRep's own account still drives
    // theirs, exactly like at create(). A MedRep sending these fields is
    // silently ignored rather than refused, same belt-and-braces reasoning
    // create() already uses for medrep_id/division/salesperson.
    let effectiveDivisionForSubDivision = order.division;
    if (isManagement && Object.prototype.hasOwnProperty.call(body, 'division')) {
      const cleanDivision = clean(body.division);
      if (cleanDivision !== null) {
        if (!DIVISIONS.includes(cleanDivision)) {
          return res.status(400).json({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: `division must be one of: ${DIVISIONS.join(', ')}` }
          });
        }
        updates.division = cleanDivision;
        effectiveDivisionForSubDivision = cleanDivision;
        noteChange('Division', order.division, cleanDivision);
      }
    }

    if (isManagement && Object.prototype.hasOwnProperty.call(body, 'salesperson')) {
      const cleanSalesperson = clean(body.salesperson);
      if (cleanSalesperson !== null) {
        const verification = await salespersonService.verify(cleanSalesperson);
        if (verification.checked && !verification.exists) {
          return res.status(400).json({
            success: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: `"${cleanSalesperson}" is not a Salesperson Zoho recognizes. Pick one from the suggestions list.`
            }
          });
        }
        const resolvedSalesperson = (verification.checked && verification.matchedName) ? verification.matchedName : cleanSalesperson;
        updates.salesperson = resolvedSalesperson;
        noteChange('Salesperson', order.salesperson, resolvedSalesperson);
      }
    }

    // Sep 9, 2026: free text, like create() and the account fields — see the
    // note on cleanSubDivision in create() for why all four sites had to move
    // together rather than one at a time.
    if (Object.prototype.hasOwnProperty.call(body, 'sub_division')) {
      const cleanSub = clean(body.sub_division);
      if (cleanSub !== null) {
        updates.sub_division = cleanSub;
        noteChange('Sub-division', order.sub_division, cleanSub);
      }
    }

    // Sep 14, 2026: Headquarter. Can be cleared, unlike Sub-division (which
    // falls back to the account's). Skipped before the migration adds the
    // column — writing to a missing one would fail the whole edit.
    if (Object.prototype.hasOwnProperty.call(body, 'headquarter') && (await hasColumn('orders', 'headquarter'))) {
      const cleanHq = clean(body.headquarter);
      if ((order.headquarter || null) !== cleanHq) {
        updates.headquarter = cleanHq;
        noteChange('Headquarter', order.headquarter, cleanHq);
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, 'payment_terms')) {
      const paidRefusal = paidTermsRefusal(req.user.role, body.payment_terms, order.intake_payment_terms);
      if (paidRefusal) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: paidRefusal } });
      }
    }

    for (const [column, field] of Object.entries(EDITABLE)) {
      if (column === 'invoicing_from' || column === 'sub_division') continue; // handled above
      if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
      const value = clean(body[field]);
      updates[column] = value;
      noteChange(FIELD_LABELS[field] || field, order[column], value);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'invoicing_from')) {
      const value = clean(body.invoicing_from);
      updates.invoicing_from = value;
      noteChange('Invoicing from', order.invoicing_from, value);
    }

    // Sep 9, 2026: is_doctor, on its own because it is an integer. The loop
    // above runs clean() over every value, and clean(0) is null — so routing
    // this through the map would record "not answered" every time somebody
    // answered No.
    if (Object.prototype.hasOwnProperty.call(body, 'is_doctor')) {
      const raw = body.is_doctor;
      let value = null;
      if (raw === true || raw === 1 || raw === 'true' || raw === '1') value = 1;
      else if (raw === false || raw === 0 || raw === 'false' || raw === '0') value = 0;
      updates.intake_is_doctor = value;
      const label = (v) => (v === 1 ? 'Yes' : v === 0 ? 'No' : '(none)');
      noteChange('Is doctor', label(order.intake_is_doctor), label(value));
    }

    if (!Object.keys(updates).length) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'No editable fields were sent' } });
    }

    const now = new Date().toISOString();
    const effectiveActor = await resolveActor(req.user, req.user.role === 'medrep' ? 'medrep' : 'management');

    // Sep 19, 2026: no longer one db.transaction() around the write AND the
    // audit log — same reasoning as updateItems just above: a Zoho push has
    // to happen in between now, and a network call has no business sitting
    // inside an open Postgres transaction. The local write still fully
    // commits on its own first.
    const setClause = Object.keys(updates).map((col) => `${col} = ?`).join(', ');
    await db.prepare(`UPDATE orders SET ${setClause}, updated_at = ? WHERE id = ?`)
      .run(...Object.values(updates), now, order.id);

    // Sep 19, 2026: Management editing details on an order Zoho already has
    // — push the change to the real Sales Order. Best-effort: the local
    // write above has already committed and is never undone by this
    // failing; the outcome is only reported, in the trail and the response.
    let zohoPushed = false;
    let zohoError = null;
    if (wasAlreadySynced) {
      try {
        const freshPayload = await buildZohoSalesOrderPayload(order.id);
        await zoho.updateSalesOrder(order.zoho_so_id, freshPayload);
        zohoPushed = true;
      } catch (err) {
        zohoError = err.message;
      }
    }

    await logEvent({
      orderId: order.id,
      eventType: 'ORDER_DETAILS_EDITED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: effectiveActor.id,
      actorName: effectiveActor.name,
      notes: wasAlreadySynced
        ? `Order details changed by ${effectiveActor.name} after this order was already synced to Zoho ` +
          `(${order.zoho_so_number || order.zoho_so_id}) — ${changedSummary.length ? changedSummary.join('; ') : 'no field values changed'}. ` +
          (zohoPushed ? 'Pushed to the Zoho Sales Order.' : `Could NOT push to Zoho — ${zohoError}`)
        : `Order details changed before this order was sent to Zoho — ${changedSummary.length ? changedSummary.join('; ') : 'no field values changed'}.`,
      metadata: { changes: updates, changed_fields: changedFields, zoho_pushed: zohoPushed, zoho_error: zohoError }
    });

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    res.json({ success: true, data: { order: updatedOrder, zoho_pushed: zohoPushed, zoho_error: zohoError } });
  } catch (err) { next(err); }
};

// ─── EXCEPTION / ON HOLD ──────────────────────────────────────────────────────

exports.setException = async (req, res, next) => {
  try {
    const { reason, status } = req.body;
    const targetStatus = status === 'on_hold' ? 'on_hold' : 'exception';
    const effectiveActor = await resolveActor(req.user, 'management');

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (!stateMachine.canTransition(order.status, targetStatus)) {
      return res.status(409).json({ success: false, error: { code: 'INVALID_TRANSITION', message: `Cannot move from ${order.status} to ${targetStatus}` } });
    }

    const txn = db.transaction(async () => {
      await db.prepare('UPDATE orders SET status = ?, exception_reason = ?, updated_at = datetime(\'now\') WHERE id = ?')
        .run(targetStatus, reason || null, order.id);

      await logEvent({ orderId: order.id, eventType: 'EXCEPTION_SET', oldStatus: order.status, newStatus: targetStatus, actorId: effectiveActor.id, actorName: effectiveActor.name, notes: reason });
    });
    await txn();

    const medrepIds = [order.medrep_id];
    const mgmtIds = await getUserIdsByRole('management');
    await notify({ orderId: order.id, recipientIds: [...medrepIds, ...mgmtIds], message: `Order ${order.getmeds_order_id} is now ${targetStatus}. Reason: ${reason || 'None provided'}`, eventType: 'ORDER_EXCEPTION', orderData: order });

    res.json({ success: true, data: { status: targetStatus } });
  } catch (err) { next(err); }
};

// ─── RESUME A HELD ORDER (Sep 15, 2026) ───────────────────────────────────────
//
// Management can take an order out of Exception / On Hold so it can still be
// processed (GM-20260915-0031 sat at Exception "waiting for additional
// payment" with no way back — exception only led to on_hold or cancelled).
// By default it goes back to the stage it was at before the hold, read from
// the order's own trail; Management may pick another stage instead.
//
// Written directly rather than through the state machine: the machine's
// on_hold/exception edges are for the normal flow (Finance verifying a held
// order, and so on), while this is Management deciding where the order goes.
// The choices are limited to live processing stages. Nothing is sent to Zoho —
// putting an order on hold never touched Zoho either.
const HOLD_STATUSES = ['on_hold', 'exception'];
const FINANCE_STAGES = ['ready_for_finance_verified', 'ready_for_draft_invoice', 'ready_for_invoice_sent'];
const DISPATCH_STAGES = ['ready_for_dispatch', 'picking_packing', 'dispatched', 'tracking_shared'];
const RESUMABLE_TO = ['pending_management_approval', ...FINANCE_STAGES, ...DISPATCH_STAGES];

// The status the order had when it went into its current hold — the entry
// into the hold, so on_hold → exception → … still finds the stage before it.
async function statusBeforeHold(orderId) {
  const row = await db
    .prepare(
      `SELECT old_status FROM order_events
        WHERE order_id = ? AND new_status IN ('on_hold', 'exception')
          AND old_status IS NOT NULL AND old_status NOT IN ('on_hold', 'exception')
        ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    .get(orderId);
  return row && RESUMABLE_TO.includes(row.old_status) ? row.old_status : null;
}

exports.resume = async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'REASON_REQUIRED', message: 'Say why the order can continue.' } });
    }
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (!HOLD_STATUSES.includes(order.status)) {
      return res.status(409).json({ success: false, error: { code: 'NOT_HELD', message: `Order is ${order.status}, not On Hold or Exception.` } });
    }

    const target = req.body?.status || (await statusBeforeHold(order.id));
    if (!target) {
      return res.status(409).json({
        success: false,
        error: { code: 'CHOOSE_STAGE', message: 'Could not tell which stage this order was at before the hold — choose the stage to continue from.' }
      });
    }
    if (!RESUMABLE_TO.includes(target)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_STAGE', message: `Cannot resume an order to ${target}.` } });
    }

    const actor = await resolveActor(req.user, 'management');
    const txn = db.transaction(async () => {
      await db.prepare("UPDATE orders SET status = ?, exception_reason = NULL, updated_at = datetime('now') WHERE id = ?")
        .run(target, order.id);
      await logEvent({
        orderId: order.id, eventType: 'ORDER_RESUMED', oldStatus: order.status, newStatus: target,
        actorId: actor.id, actorName: actor.name,
        notes: `${reason}${order.exception_reason ? ` (was held for: ${order.exception_reason})` : ''}`
      });
    });
    await txn();

    const stageRole = FINANCE_STAGES.includes(target) ? 'finance' : DISPATCH_STAGES.includes(target) ? 'dispatch' : null;
    const recipients = new Set([order.medrep_id, order.raised_by_id, ...(await getUserIdsByRole('management'))]);
    if (stageRole) (await getUserIdsByRole(stageRole)).forEach((uid) => recipients.add(uid));
    recipients.delete(actor.id);
    recipients.delete(null);
    recipients.delete(undefined);
    await notify({
      orderId: order.id,
      recipientIds: [...recipients],
      message: `Order ${order.getmeds_order_id} was taken off ${order.status === 'exception' ? 'Exception' : 'On Hold'} by ${actor.name} and continues at ${target}. Reason: ${reason}`,
      eventType: 'ORDER_RESUMED',
      orderData: order
    });

    res.json({ success: true, data: { status: target } });
  } catch (err) { next(err); }
};
exports.statusBeforeHold = statusBeforeHold;

// ─── EDIT ORDER ITEMS (Aug 31, 2026)──────────────────────────────────────────
//
// Added after TestGM-20260831-0001 failed its Zoho sync with "Inactive
// items cannot be added to the sales order" — the order had already been
// created locally with a product that Zoho had since discontinued, and
// there was no way to fix it short of abandoning the order entirely.
// "Retry Zoho Sync" just resends the exact same (broken) line items, so it
// can never recover on its own from a bad item — only replacing the item
// does.
//
// Originally scoped to ONLY before a real Zoho Sales Order exists
// (order.zoho_so_id null) — a MedRep still can't touch items past that
// point, for exactly the reason this used to apply to everyone: changing
// order_items without also updating the Zoho record would silently desync
// the two. In practice that means it only ever helps a MedRep while
// zoho_sync_status is 'failed' or 'pending' — the case that motivated it.
//
// Sep 19, 2026: Management/admin is the deliberate exception — see the
// zoho_so_id check below. They CAN edit items on an order Zoho already
// has, and the edit is pushed to the real Zoho Sales Order right after
// (best-effort — the local edit is never undone by a Zoho failure, same
// as every other best-effort push in this app), logged in the order's
// trail either way.
//
// PATCH /api/orders/:id/items — body: { items: [{ product_id, quantity,
// rate?, discount?, tax_percent?, tax_label? }, ...] }. Re-validates and
// re-prices every line exactly like `create` above (same active-product
// check, same rate/discount/tax math), replaces order_items wholesale, and
// recomputes total_amount. Logs one ORDER_ITEMS_EDITED audit entry with a
// before/after summary so it's obvious from the trail alone what changed
// and why, without needing to diff raw item rows.
/**
 * POST /api/orders/:id/splits/:splitId/merge — Dec 21, 2026 (Aaron).
 *
 * "This order should not be split": Management moves every line of the split company's Sales
 * Order onto the main Sales Order and the split one is VOIDED in Zoho (GM-20261221-0002 /
 * SO-71976). Order of steps, chosen so a failure can never leave the lines on BOTH Sales Orders:
 *   1. void the split Sales Order (refused if it has an invoice / package / shipment)
 *   2. move its lines to the order's own company (order_items.invoicing_from = NULL)
 *   3. push the main Sales Order with every line
 * If step 3 fails the Hub already holds the right lines, and saving Edit Items again pushes them.
 * Refused while the main Sales Order is invoiced (its invoice would not follow) or the order is
 * closed. Before the order reaches Zoho there is nothing to void: Edit Items does it.
 */
exports.mergeSplitIntoPrimary = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const split = await db.prepare('SELECT * FROM order_split_sales_orders WHERE id = ? AND order_id = ?').get(req.params.splitId, order.id);
    if (!split) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'That Sales Order is not part of this order.' } });
    const fail = (status, code, message) => res.status(status).json({ success: false, error: { code, message } });
    if (!isActiveSplit(split)) return fail(409, 'ALREADY_VOID', `${split.zoho_so_number || 'This Sales Order'} is already voided.`);
    if (stateMachine.isTerminal(order.status)) return fail(409, 'CONFLICT', `Order is ${order.status} — it can no longer be changed.`);
    if (!order.zoho_so_id) return fail(409, 'NO_MAIN_SO', 'The main Sales Order is not in Zoho yet. Use Edit Items to move the lines to one company instead.');
    if (order.zoho_invoice_id || order.zoho_invoice_number) {
      return fail(409, 'MAIN_SO_INVOICED', `The main Sales Order is already invoiced (${order.zoho_invoice_number || 'invoice'}), so lines cannot be added to it. Fix it in Zoho.`);
    }

    const actor = { id: req.user.id, name: req.user.name || req.user.username, role: req.user.role };
    const voided = await voidSplitSalesOrder({ orderId: order.id, split, actor, reason: 'Management moved its lines to the main Sales Order' });
    if (!voided.ok) return fail(409, voided.code || 'NOT_VOIDED', voided.note);

    const moved = await db.prepare(
      'SELECT oi.id, oi.quantity, p.name FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ? AND oi.invoicing_from = ?'
    ).all(order.id, split.invoicing_from);
    await db.prepare('UPDATE order_items SET invoicing_from = NULL WHERE order_id = ? AND invoicing_from = ?').run(order.id, split.invoicing_from);

    let zohoPushed = false;
    let zohoError = null;
    try {
      await zoho.updateSalesOrder(order.zoho_so_id, await buildZohoSalesOrderPayload(order.id));
      zohoPushed = true;
    } catch (err) {
      zohoError = err.message;
    }
    const movedText = moved.map((m) => `${m.quantity}x ${m.name || 'item'}`).join(', ') || 'no lines';
    await logEvent({
      orderId: order.id,
      eventType: 'ORDER_SPLIT_MERGED',
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      notes: `${actor.name} made this order one Sales Order: ${movedText} moved from ${split.invoicing_from} (${split.zoho_so_number || 'split'}, now voided) to ${order.zoho_so_number || 'the main Sales Order'}. ` +
        (zohoPushed ? 'Pushed to Zoho.' : `Could NOT push the main Sales Order to Zoho — ${zohoError}. Open Edit Items and save to push again.`),
      metadata: { splitId: split.id, invoicingFrom: split.invoicing_from, voidedSoNumber: split.zoho_so_number, movedItemIds: moved.map((m) => m.id), zoho_pushed: zohoPushed, zoho_error: zohoError }
    });
    res.json({ success: true, data: { voided: split.zoho_so_number, moved: moved.length, zoho_pushed: zohoPushed, zoho_error: zohoError, note: voided.note } });
  } catch (err) { next(err); }
};

exports.updateItems = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    // Sep 5, 2026: MedReps can edit only their own orders. Management can edit any.
    if (!canEditOrder(req.user, order)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Not your order' } });
    }
    const isManagementCaller = ['management', 'admin'].includes((req.user.role || '').toLowerCase());
    const wasAlreadySynced = Boolean(order.zoho_so_id);
    if (wasAlreadySynced && !isManagementCaller) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'ALREADY_SYNCED',
          message: 'This order already has a Zoho Sales Order (' + (order.zoho_so_number || order.zoho_so_id) +
            ') — only Management can still edit items on it, since editing here also updates the Zoho record.'
        }
      });
    }
    if (stateMachine.isTerminal(order.status)) {
      return res.status(409).json({ success: false, error: { code: 'CONFLICT', message: `Order is ${order.status} — it can no longer be edited.` } });
    }

    const { items } = req.body;
    // Sep 14, 2026: an edit re-prices under the order's OWN preference.
    // Reading it from the request instead would let the first edit quietly
    // put VAT on top of rates that already contained it. With no stored value
    // (a database that has not run the migration) it reads as inclusive, the
    // default — and only an order not yet in Zoho can be edited at all, which
    // in practice means a new one.
    let isInclusiveTax = order.is_inclusive_tax == null ? true : Boolean(Number(order.is_inclusive_tax));
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'At least one order item is required' } });
    }

    // Oct 9, 2026: the tax preference (Exclusive / Inclusive) can be changed from Edit Items,
    // but only before the order reaches Zoho: on an existing Sales Order it changes how Zoho
    // prices every line. Lines are re-priced under the new preference.
    let taxPreferenceChanged = false;
    // Nov 14, 2026 (Aaron): Management can change it on an order already in Zoho too; the edit
    // pushes the setting with every line's tax (zohoPayloadBuilder / LiveZohoAdapter), so Zoho
    // gets exactly what is set here. The lock was there because the push used to leave the setting
    // out and Zoho put the VAT on top. Still refused once Zoho has INVOICED the order: the
    // invoice would not follow, so the two would disagree (fix an invoice in Zoho, with a credit
    // note).
    if (typeof req.body.is_inclusive_tax === 'boolean' && req.body.is_inclusive_tax !== isInclusiveTax) {
      if (wasAlreadySynced && (order.zoho_invoice_id || order.zoho_invoice_number)) {
        return res.status(409).json({
          success: false,
          error: { code: 'TAX_PREFERENCE_LOCKED', message: `This order is already invoiced in Zoho (${order.zoho_invoice_number || 'invoice'}), so its Tax Inclusive / Exclusive setting cannot be changed here. Correct the invoice in Zoho.` }
        });
      }
      isInclusiveTax = req.body.is_inclusive_tax;
      taxPreferenceChanged = true;
    }

    // Oct 9, 2026: a line's own warehouse. Only Management / Admin can set it; for anyone else
    // an existing choice on the same product is kept rather than wiped by this save.
    const keptWarehouse = new Map();
    for (const old of await db.prepare('SELECT product_id, fulfil_warehouse_id, fulfil_warehouse_name FROM order_items WHERE order_id = ?').all(order.id)) {
      if (!keptWarehouse.has(old.product_id)) keptWarehouse.set(old.product_id, old);
    }

    // Same per-line validation/pricing as `create` above, kept in lockstep
    // deliberately (see that function's comments for why each piece exists)
    // — a product must still be active *right now*, so re-picking the exact
    // same now-inactive item is rejected here too, not just at Zoho's end.
    let total_amount = 0;
    const resolvedItems = [];
    for (const item of items) {
      if (!item.product_id || !item.quantity || item.quantity <= 0) {
        return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Each item needs product_id and quantity > 0' } });
      }
      // Sep 1, 2026 (7): tell the difference between "no such product" and
      // "that product is deactivated in Zoho". Both used to answer NOT_FOUND,
      // which was actively misleading now that the order form lists inactive
      // items — a MedRep would see the medicine on screen and be told it does
      // not exist. Zoho rejects an inactive item on a Sales Order
      // ("Inactive items cannot be added to the sales order"), so this is the
      // same refusal, just made early and in words that explain it.
      const product = await db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id);
      if (!product) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: `Product ${item.product_id} not found` } });
      if (!product.is_active) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'PRODUCT_INACTIVE',
            message: `"${product.name}" is marked Inactive in Zoho and cannot be added to a Sales Order. Reactivate it in Zoho, run an inventory sync, then try again.`
          }
        });
      }

      const rate = (item.rate !== undefined && item.rate !== null && item.rate !== '')
        ? Math.max(0, Number(item.rate))
        : product.unit_price;
      const subtotal = rate * item.quantity;

      // Sep 14, 2026: one helper for both create and updateItems, so the
      // Tax Inclusive / Exclusive rule cannot drift between them.
      // Sep 18, 2026: kept in lockstep with create() — see that function's
      // comment for the Sep 18 reversal. The client's tax now wins whenever
      // it sends one; the item's own Zoho tax is only the fallback for a
      // caller that sends none.
      const clientTaxPercent = item.tax_percent !== undefined && item.tax_percent !== null && item.tax_percent !== ''
        ? Number(item.tax_percent)
        : null;
      const { discountAmount, taxPercent, lineTotal } = computeLine({
        subtotal,
        discount: item.discount,
        taxPercent: clientTaxPercent != null ? clientTaxPercent : product.tax_percentage,
        inclusive: isInclusiveTax
      });

      // Sep 18, 2026: same as create()'s price_remark — the MedRep's note on
      // this line's pricing, kept in lockstep with that function.
      const priceRemark = (typeof item.price_remark === 'string' && item.price_remark.trim())
        ? item.price_remark.trim().slice(0, 300)
        : null;

      total_amount += lineTotal;
      resolvedItems.push({
        product_id: item.product_id,
        quantity: item.quantity,
        unit_price: rate,
        subtotal,
        discount_amount: discountAmount,
        tax_percent: taxPercent,
        tax_label: ((typeof item.tax_label === 'string' && item.tax_label.trim()) ? item.tax_label.trim() : null) || product.tax_name || null,
        line_total: lineTotal,
        name: product.name,
        price_remark: priceRemark,
        invoicing_from: (typeof item.invoicing_from === 'string' && item.invoicing_from.trim()) ? item.invoicing_from.trim() : null,
        zoho_item_id: product.zoho_item_id || null,
        fulfil_warehouse_id: isManagementCaller
          ? ((typeof item.warehouse_id === 'string' && item.warehouse_id.trim()) ? item.warehouse_id.trim() : null)
          : (keptWarehouse.get(item.product_id)?.fulfil_warehouse_id || null),
        fulfil_warehouse_name: isManagementCaller
          ? ((typeof item.warehouse_name === 'string' && item.warehouse_name.trim()) ? item.warehouse_name.trim().slice(0, 120) : null)
          : (keptWarehouse.get(item.product_id)?.fulfil_warehouse_name || null)
      });
    }

    if (isManagementCaller) {
      const verdict = await stockCheckService.validateLineWarehouses(resolvedItems.map((r) => ({ zoho_item_id: r.zoho_item_id, warehouse_id: r.fulfil_warehouse_id, name: r.name })));
      if (!verdict.ok && verdict.unavailable) {
        return res.status(503).json({ success: false, error: { code: 'STOCK_CHECK_UNAVAILABLE', message: verdict.unavailable } });
      }
      if (!verdict.ok) {
        return res.status(400).json({ success: false, error: { code: 'INVALID_WAREHOUSE', message: `That warehouse is not one Zoho lists for: ${verdict.bad.join(', ')}.` } });
      }
    }

    // Dec 5, 2026: the price and tax of each line are kept too (item_lines in
    // the metadata), so the Conversation panel can show what changed on each
    // line — before, only "14x Beltro 50mg" was kept, and a price fix left no
    // visible trace.
    // Dec 12, 2026: `from` — the company the line is invoiced under (a line
    // moved to the split entity was otherwise an invisible change).
    // Dec 14, 2026: `wh` — the warehouse the line is sent from (its own, else
    // the order's), so a warehouse change shows in the Conversation too.
    const lineOf = (name, qty, price, tax, from, wh) => ({
      name: name || 'Unknown product', qty: Number(qty) || 0, price: Number(price) || 0, tax: Number(tax) || 0,
      from: from || order.invoicing_from || null,
      wh: wh || order.fulfil_warehouse_name || null
    });
    const oldLines = (await db.prepare(`
      SELECT oi.*, p.name FROM order_items oi LEFT JOIN products p ON oi.product_id = p.id WHERE oi.order_id = ? ORDER BY oi.id
    `).all(order.id)).map((r) => lineOf(r.name, r.quantity, r.unit_price, r.tax_percent, r.invoicing_from, r.fulfil_warehouse_name));
    const newLines = resolvedItems.map((it) => lineOf(it.name, it.quantity, it.unit_price, it.tax_percent, it.invoicing_from, it.fulfil_warehouse_name));
    const lineText = (l) => `${l.qty}x ${l.name} @ ₱${l.price}`;
    const oldItemsSummary = oldLines.map(lineText).join(', ') || 'none';
    const newItemsSummary = newLines.map(lineText).join(', ');

    const now = new Date().toISOString();
    // Sep 19, 2026: no longer one db.transaction() around the write AND the
    // audit log — a Zoho push has to happen between them now (so the trail
    // can say whether it worked), and a slow/failing network call has no
    // business sitting inside an open Postgres transaction holding a
    // connection and row locks. The local write below still fully commits
    // on its own before anything Zoho-related is even attempted.
    await db.transaction(async () => {
      await db.prepare('DELETE FROM order_items WHERE order_id = ?').run(order.id);
      // Sep 18, 2026: price_remark — same guard as create()'s item insert.
      const canWriteRemark = await hasColumn('order_items', 'price_remark');
      // Sep 22, 2026: invoicing_from — same guard, see create()'s own note.
      const canWriteItemInvoicingFrom = await hasColumn('order_items', 'invoicing_from');
      const itemColumns = ['order_id', 'product_id', 'quantity', 'unit_price', 'subtotal', 'discount_amount', 'tax_percent', 'tax_label', 'line_total'];
      if (canWriteRemark) itemColumns.push('price_remark');
      if (canWriteItemInvoicingFrom) itemColumns.push('invoicing_from');
      const canWriteLineWarehouse = await hasColumn('order_items', 'fulfil_warehouse_id');
      if (canWriteLineWarehouse) itemColumns.push('fulfil_warehouse_id', 'fulfil_warehouse_name');
      const insertItem = db.prepare(
        `INSERT INTO order_items (${itemColumns.join(', ')}) VALUES (${itemColumns.map(() => '?').join(', ')})`
      );
      for (const it of resolvedItems) {
        const values = [order.id, it.product_id, it.quantity, it.unit_price, it.subtotal, it.discount_amount, it.tax_percent, it.tax_label, it.line_total];
        if (canWriteRemark) values.push(it.price_remark);
        if (canWriteItemInvoicingFrom) values.push(it.invoicing_from);
        if (canWriteLineWarehouse) values.push(it.fulfil_warehouse_id, it.fulfil_warehouse_name);
        await insertItem.run(...values);
      }
      await db.prepare('UPDATE orders SET total_amount = ?, updated_at = ? WHERE id = ?').run(total_amount, now, order.id);
      if (taxPreferenceChanged) await db.prepare('UPDATE orders SET is_inclusive_tax = ? WHERE id = ?').run(isInclusiveTax ? 1 : 0, order.id);
    })();

    // Sep 19, 2026: Management editing items on an order Zoho already has —
    // push the new items to the real Sales Order. Best-effort, same as
    // every other Zoho push in this app: the local edit above has already
    // committed and is never undone by this failing; the outcome is just
    // reported, in the trail and in the response, rather than blocking
    // anything on it.
    let zohoPushed = false;
    let zohoError = null;
    let splitNote = null;
    if (wasAlreadySynced) {
      try {
        const freshPayload = await buildZohoSalesOrderPayload(order.id);
        await zoho.updateSalesOrder(order.zoho_so_id, freshPayload);
        zohoPushed = true;
        // Oct 16, 2026: a split order's other Sales Order gets its own lines.
        const splitPush = await pushItemsToSplit({
          orderId: order.id, primaryPayload: freshPayload,
          actor: { id: req.user.id, name: req.user.name || req.user.username, role: req.user.role }
        });
        splitNote = splitPush.note;
      } catch (err) {
        zohoError = err.message;
      }
    }

    const actorForLog = await resolveActor(req.user, isManagementCaller ? 'management' : 'medrep');
    await logEvent({
      orderId: order.id,
      eventType: 'ORDER_ITEMS_EDITED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actorForLog.id,
      actorName: actorForLog.name,
      notes: wasAlreadySynced
        ? `Order items changed by ${actorForLog.name} after this order was already synced to Zoho ` +
          `(${order.zoho_so_number || order.zoho_so_id}) — was: ${oldItemsSummary}; now: ${newItemsSummary}. ` +
          `New total: ₱${total_amount.toFixed(2)}. ` +
          (zohoPushed ? 'Pushed to the Zoho Sales Order.' : `Could NOT push to Zoho — ${zohoError}`) +
          (splitNote ? ` ${splitNote}` : '')
        : `Order items changed before this order was sent to Zoho — was: ${oldItemsSummary}; now: ${newItemsSummary}. New total: ₱${total_amount.toFixed(2)}.`,
      metadata: { oldItemsSummary, newItemsSummary, item_lines: { before: oldLines, after: newLines }, old_total: Number(order.total_amount) || 0, total_amount, zoho_pushed: zohoPushed, zoho_error: zohoError }
    });

    const updatedOrder = await db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    const updatedItems = await db.prepare(`
      SELECT oi.*, p.name as product_name, p.sku, p.unit
      FROM order_items oi LEFT JOIN products p ON oi.product_id = p.id WHERE oi.order_id = ?
    `).all(order.id);

    // Sep 12, 2026: re-pricing or re-lining a held order answers whatever
    // Finance asked for, so it goes back to them. Only ever fires for an
    // order still on_hold-by-Finance (checked inside), which an
    // already-synced order past the whole Finance stage will never be —
    // harmless no-op there.
    await returnToFinanceIfHeld(order, req.user, { reason: 'Order items updated' });

    res.json({ success: true, data: { order: updatedOrder, items: updatedItems, zoho_pushed: zohoPushed, zoho_error: zohoError } });
  } catch (err) { next(err); }
};
