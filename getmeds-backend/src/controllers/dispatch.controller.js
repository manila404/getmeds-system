const db = require('../db/database');
const zoho = require('../integrations/zoho');
const { loadScope, scopeSql } = require('../services/orderScopeService');
const { importedSql, originSql } = require('../services/orderOrigin');
const { isWorkflowV2Enabled, isDrWorkflowEnabled } = require('../services/workflowFlags');
const dispatchBatchService = require('../services/dispatchBatchService');
const { DispatchBatchError } = dispatchBatchService;
const workflow = require('../services/workflowV2Service');
const { workflowAction } = require('./workflowAction');
const { logEvent, resolveActor } = require('../services/auditService');
const notificationService = require('../services/notificationService');
const { CATERED_SUBQUERY } = require('../services/dispatchCater');
const { warehouseOf, warehouseSql } = require('../services/dispatchWarehouses');
const { rxSummaries, rxBadge, rxBlocks } = require('../services/prescriptionService');
const { hasColumn } = require('../services/schemaColumns');
const { classifyOrder, normalizeEntityKey } = require('../services/orderClassificationService');
const zohoQuotaGuard = require('../services/zohoQuotaGuard');
const cancelRequestService = require('../services/cancelRequestService');

/**
 * Load line items, gl proof flags, and split Sales Orders in flat queries
 * (zero N+1 queries) so Dispatch views carry SI/DR/CSP, entity classifications,
 * and every split SO number right from initial queue / Finance-Confirmed load.
 */
async function attachClassifications(orderRows) {
  if (!orderRows || !orderRows.length) return { classifications: new Map(), splitsByOrder: new Map() };
  const ids = Array.from(new Set(orderRows.map((o) => o.id).filter(Boolean)));
  const prodHasCsp = await hasColumn('products', 'is_csp');
  const itemRows = ids.length
    ? await db.prepare(`
        SELECT oi.id, oi.order_id, oi.product_id, oi.invoicing_from,
               p.name AS product_name${prodHasCsp ? ', p.is_csp' : ''}
          FROM order_items oi
          LEFT JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = ANY(?)
      `).all([ids])
    : [];
  const glProofRows = ids.length
    ? await db.prepare(`
        SELECT DISTINCT order_id FROM payment_proofs
         WHERE order_id = ANY(?) AND lower(file_type) = 'gl'
      `).all([ids])
    : [];
  const splitRows = ids.length
    ? await db.prepare(`
        SELECT id, order_id, invoicing_from, zoho_so_id, zoho_so_number, zoho_so_status,
               zoho_sync_status, zoho_sync_error, zoho_invoice_id, zoho_invoice_number,
               zoho_invoiced_status, zoho_package_id, zoho_package_number,
               zoho_shipment_id, zoho_shipment_number, zoho_shipped_status, payment_status
          FROM order_split_sales_orders
         WHERE order_id = ANY(?) AND COALESCE(zoho_so_status, '') NOT IN ('cancelled', 'deleted')
         ORDER BY id
      `).all([ids])
    : [];

  const itemsByOrder = new Map();
  for (const it of itemRows) {
    if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
    itemsByOrder.get(it.order_id).push(it);
  }
  const hasGlOrderIds = new Set(glProofRows.map((r) => r.order_id));
  const splitsByOrder = new Map();
  for (const s of splitRows) {
    if (!splitsByOrder.has(s.order_id)) splitsByOrder.set(s.order_id, []);
    splitsByOrder.get(s.order_id).push(s);
  }

  const classifications = new Map();
  for (const o of orderRows) {
    classifications.set(o.id, classifyOrder({
      order: o,
      customer: { category: o.customer_category },
      items: itemsByOrder.get(o.id) || [],
      paymentProofs: hasGlOrderIds.has(o.id) ? [{ file_type: 'gl' }] : [],
      splits: splitsByOrder.get(o.id) || []
    }));
  }
  return { classifications, splitsByOrder };
}

// ─── Confirmed for delivery (Sep 15, 2026) ─────────────────────────────────
// Dispatch prints the delivery slip, checks the address, and confirms the
// order is going out to it. Confirmed with the business: it RECORDS that and
// nothing else — no status change, nothing sent to Zoho; packing and shipping
// carry on exactly as before.
//
// Kept as an order event rather than a column, so it needs no migration and
// the timeline shows it for free. The address confirmed goes in the event's
// metadata: an address edited afterwards shows as "changed since confirmed"
// instead of a stale tick.

// Finance has confirmed these and the parcel has not left: the orders
// Dispatch can confirm for delivery, and the "Confirmed by Finance" list.
const FINANCE_CONFIRMED = ['ready_for_draft_invoice', 'ready_for_invoice_sent', 'ready_for_dispatch', 'picking_packing'];
// Where "Confirm for delivery" is accepted: Finance's confirmation until the
// order is done — including once Zoho has shipped it (dispatched, tracking
// shared). Sep 15, 2026: GM-20260915-0028 was at "tracking shared" with a
// Lalamove shipment and no number, and confirming it with the number was
// refused because it had "shipped". Confirming is record-only (it changes no
// status and writes nothing to Zoho), so that is exactly when it is useful.
const DELIVERY_CONFIRMABLE = [...FINANCE_CONFIRMED, 'dispatched', 'tracking_shared'];

// The latest confirmation for each order row.
const CONFIRMATION_JOIN = `
      LEFT JOIN LATERAL (
        SELECT e.actor_name AS delivery_confirmed_by, e.created_at AS delivery_confirmed_at,
               e.metadata AS delivery_confirmed_meta
          FROM order_events e
         WHERE e.order_id = o.id AND e.event_type = 'DELIVERY_CONFIRMED'
         ORDER BY e.id DESC LIMIT 1
      ) dc ON TRUE`;

// ─── Tracking number on hold (Sep 15, 2026) ────────────────────────────────
// Confirmed for delivery, but the tracking number is not there yet — waiting
// for the waybill, say. Dispatch records the reason so the MedRep (notified)
// and everyone else can see why, instead of chasing a number nobody has.
// Record-only like the confirmation: no status change, nothing sent to Zoho.
// Lifted by "Tracking ready", and treated as lifted the moment the order has
// a tracking number, however it got one (this app's Ship, or Zoho's webhook).
const TRACKING_HOLDABLE = [...FINANCE_CONFIRMED, 'dispatched'];
// Sep 15, 2026: a tracking number can be added or corrected a little longer
// than it can be held — an order Zoho already marked "tracking shared" or
// complete can still be missing the number (GM-20260914-0020: Lalamove, no
// number), and Dispatch is who has it.
const TRACKING_EDITABLE = [...TRACKING_HOLDABLE, 'tracking_shared', 'completed'];

// The latest hold-related entry decides whether the tracking is on hold: a
// hold, its release, or Dispatch adding the number (which ends a hold). And,
// separately, the latest tracking number Dispatch added (Sep 15, 2026).
const TRACKING_HOLD_JOIN = `
      LEFT JOIN LATERAL (
        SELECT th.event_type AS tracking_hold_event, th.actor_name AS tracking_hold_by,
               th.created_at AS tracking_hold_at, th.metadata AS tracking_hold_meta
          FROM order_events th
         WHERE th.order_id = o.id
           AND th.event_type IN ('TRACKING_ON_HOLD', 'TRACKING_HOLD_RELEASED', 'DISPATCH_TRACKING_ADDED')
         ORDER BY th.id DESC LIMIT 1
      ) th ON TRUE
      LEFT JOIN LATERAL (
        SELECT et.actor_name AS entered_tracking_by, et.created_at AS entered_tracking_at,
               et.metadata AS entered_tracking_meta
          FROM order_events et
         WHERE et.order_id = o.id AND et.event_type = 'DISPATCH_TRACKING_ADDED'
         ORDER BY et.id DESC LIMIT 1
      ) et ON TRUE
      LEFT JOIN LATERAL (
        SELECT ce.event_type AS cater_event, ce.actor_id AS cater_by_id,
               ce.actor_name AS cater_by, ce.created_at AS cater_at
          FROM order_events ce
         WHERE ce.order_id = o.id AND ce.event_type IN ('DISPATCH_CATERED', 'DISPATCH_RELEASED')
         ORDER BY ce.id DESC LIMIT 1
      ) ce ON TRUE
      LEFT JOIN LATERAL (
        SELECT dh.event_type AS dispatch_hold_event, dh.actor_name AS dispatch_hold_by,
               dh.created_at AS dispatch_hold_at, dh.metadata AS dispatch_hold_meta
          FROM order_events dh
         WHERE dh.order_id = o.id AND dh.event_type IN ('DISPATCH_HOLD', 'DISPATCH_HOLD_LIFTED')
         ORDER BY dh.id DESC LIMIT 1
      ) dh ON TRUE
      LEFT JOIN LATERAL (
        SELECT cr.event_type AS cancel_req_event, cr.actor_id AS cancel_req_by_id,
               cr.actor_name AS cancel_req_by, cr.created_at AS cancel_req_at,
               cr.notes AS cancel_req_notes, cr.metadata AS cancel_req_meta
          FROM order_events cr
         WHERE cr.order_id = o.id
           AND cr.event_type IN ('DISPATCH_CANCEL_REQUESTED', 'MEDREP_CANCEL_REQUESTED', 'CANCEL_REQUEST_DECLINED', 'ORDER_CANCELLED')
         ORDER BY cr.id DESC LIMIT 1
      ) cr ON TRUE`;
// Also carries who caters the order (services/dispatchCater.js) and
// Dispatch's own hold on it (see holdOrder below) — Sep 15, 2026.
const TRACKING_HOLD_COLUMNS =
  'th.tracking_hold_event, th.tracking_hold_by, th.tracking_hold_at, th.tracking_hold_meta, ' +
  'et.entered_tracking_by, et.entered_tracking_at, et.entered_tracking_meta, ' +
  'ce.cater_event, ce.cater_by_id, ce.cater_by, ce.cater_at, ' +
  'dh.dispatch_hold_event, dh.dispatch_hold_by, dh.dispatch_hold_at, dh.dispatch_hold_meta, ' +
  'cr.cancel_req_event, cr.cancel_req_by_id, cr.cancel_req_by, cr.cancel_req_at, cr.cancel_req_notes, cr.cancel_req_meta';

/**
 * Midnight today in the Philippines, as the UTC ISO string the timestamps are
 * stored in (text, ISO, UTC — so a string comparison is a time comparison).
 * Manila is UTC+8 all year; no daylight saving to account for.
 */
function manilaTodayStartIso(now = new Date()) {
  const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
  const manila = new Date(now.getTime() + MANILA_OFFSET_MS);
  const midnightManilaAsUtc = Date.UTC(manila.getUTCFullYear(), manila.getUTCMonth(), manila.getUTCDate());
  return new Date(midnightManilaAsUtc - MANILA_OFFSET_MS).toISOString();
}

const parseJson = (text) => {
  try {
    return JSON.parse(text || 'null');
  } catch {
    return null;
  }
};

/**
 * The confirmation and the tracking hold as the page reads them — including
 * whether the address moved since it was confirmed.
 */
function withConfirmation(row) {
  const {
    delivery_confirmed_meta: meta,
    tracking_hold_event: holdEvent,
    tracking_hold_by: holdBy,
    tracking_hold_at: holdAt,
    tracking_hold_meta: holdMeta,
    entered_tracking_by: enteredBy,
    entered_tracking_at: enteredAt,
    entered_tracking_meta: enteredMeta,
    cater_event: caterEvent,
    cater_by_id: caterById,
    cater_by: caterBy,
    cater_at: caterAt,
    dispatch_hold_event: dispatchHoldEvent,
    dispatch_hold_by: dispatchHoldBy,
    dispatch_hold_at: dispatchHoldAt,
    dispatch_hold_meta: dispatchHoldMeta,
    cancel_req_event: cancelReqEvent,
    cancel_req_by_id: cancelReqById,
    cancel_req_by: cancelReqBy,
    cancel_req_at: cancelReqAt,
    cancel_req_notes: cancelReqNotes,
    cancel_req_meta: cancelReqMeta,
    ...rest
  } = row;
  const confirmedAddress = parseJson(meta)?.delivery_address ?? null;
  const hold = parseJson(holdMeta) || {};
  const entered = parseJson(enteredMeta);
  const cancelRequest = cancelRequestService.cancelRequestFromEvent(row.status, cancelReqEvent ? {
    event_type: cancelReqEvent,
    actor_id: cancelReqById,
    actor_name: cancelReqBy,
    created_at: cancelReqAt,
    notes: cancelReqNotes,
    metadata: cancelReqMeta,
  } : null);
  return {
    // Sep 15, 2026: which of the three warehouses it belongs to, by division.
    warehouse: warehouseOf(row.division, row.intake_source),
    // Sep 15, 2026: Dispatch's hold — a flag, the order keeps its place.
    dispatch_hold:
      dispatchHoldEvent === 'DISPATCH_HOLD'
        ? { reason: parseJson(dispatchHoldMeta)?.reason || null, by: dispatchHoldBy, at: dispatchHoldAt }
        : null,
    cancel_request: cancelRequest,
    // Sep 15, 2026: which Dispatch person caters it (services/dispatchCater.js).
    catered: caterEvent === 'DISPATCH_CATERED' ? { by: caterBy, by_id: caterById, at: caterAt } : null,
    // Sep 15, 2026: the tracking number Dispatch typed in (record-only — Zoho
    // still gets its shipment the way it does today).
    entered_tracking: entered
      ? { courier: entered.courier || null, tracking_number: entered.tracking_number || null, by: enteredBy, at: enteredAt }
      : null,
    ...rest,
    delivery_confirmed_address: confirmedAddress,
    delivery_address_changed:
      Boolean(row.delivery_confirmed_at) && confirmedAddress !== null &&
      String(confirmedAddress).trim() !== String(row.delivery_address || '').trim(),
    tracking_hold:
      holdEvent === 'TRACKING_ON_HOLD' && !row.tracking_number
        ? { reason: hold.reason || null, note: hold.note || null, by: holdBy, at: holdAt }
        : null
  };
}

// ─── Dispatch queue ────────────────────────────────────────────────────────
// Until Sep 12, 2026 this page was read-only: picking, packing, dispatch and
// tracking status came FROM Zoho Inventory (Package created → picking_packing,
// Shipment created → dispatched → tracking_shared — see webhook.controller.js)
// and nobody pressed anything here.
//
// With GETMEDS_WORKFLOW_V2 on, Dispatch does that work here instead — create
// and send the invoice, mark packed, ship, mark delivered — and each button
// makes the matching change in Zoho (services/workflowV2Service.js). The
// webhooks still run, and recognise those changes as already recorded.
// With the switch off, this is exactly the read-only queue it was.

// Where each v2 step starts. The page groups rows by these.
const V2_STEPS = {
  needs_invoice: ['ready_for_draft_invoice', 'ready_for_invoice_sent'],
  ready_to_pack: ['ready_for_dispatch'],
  ready_to_ship: ['picking_packing'],
  // 'completed' too: shipped AND already paid closes the order the moment it
  // ships, but the parcel is still on the road. Only orders shipped from this
  // app qualify (the query requires the Zoho shipment id Ship records) — every
  // order completed before the switch has no delivery to mark.
  awaiting_delivery: ['dispatched', 'tracking_shared', 'completed']
};
const V2_STATUSES = Object.values(V2_STEPS).flat().filter((s) => s !== 'completed');

exports.getQueue = async (req, res, next) => {
  try {
    // Sep 11, 2026 (Phase C): narrowed to the viewer's divisions.
    //
    // This queue is open to `management` as well as its own role, so without
    // this a division-scoped manager would see every order in it — the same
    // leak the orders list has, on a page nobody thinks of as an orders list.
    // loadScope returns full scope for Dispatch users themselves, so their queue is
    // unchanged.
    const scope = await loadScope(req.user);
    const { sql: scopeClause, params: scopeParams } = scopeSql(scope, 'o');
    const v2 = isWorkflowV2Enabled();

    const select = `
      SELECT o.*, c.name as customer_name, c.contact_number,
             COALESCE(NULLIF(TRIM(c.tin), ''), NULLIF(TRIM(o.intake_tin), '')) as tin, c.lto_license_number, c.category as customer_category,
             u.name as medrep_name,
             d.status as dispatch_status, d.courier, d.tracking_number, d.created_at as dispatch_created_at,
             d.zoho_package_number, d.zoho_shipment_number, d.delivered_at,
             dc.delivery_confirmed_by, dc.delivery_confirmed_at, dc.delivery_confirmed_meta,
             ${TRACKING_HOLD_COLUMNS},
             -- Sep 22, 2026: split-invoicing orders — Dispatch still enters
             -- one tracking number (workflowV2Service.pushDispatchActionToSplits
             -- pushes it to every Sales Order behind the scenes), but a
             -- read-only hint here explains why two Zoho confirmations follow
             -- from that one entry. See orderSplitService.js.
             sso.split_count, sso.split_entities
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      LEFT JOIN dispatch_records d ON o.id = d.order_id${CONFIRMATION_JOIN}${TRACKING_HOLD_JOIN}
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS split_count,
               STRING_AGG(s.invoicing_from, ', ' ORDER BY s.invoicing_from) AS split_entities
          FROM order_split_sales_orders s
         WHERE s.order_id = o.id AND COALESCE(s.zoho_so_status, '') NOT IN ('cancelled', 'deleted')
      ) sso ON TRUE`;

    // Sep 15, 2026: paged (25 by default) and searchable. Unpaged, the
    // read-only list answered with every order at these statuses — 10,108 in
    // production, nearly all history imported from Zoho — in one response.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
    const requestedPage = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const search = String(req.query.search || '').trim().slice(0, 100);
    // 'all' by default here, so the list shows what it always has; the page
    // offers "raised in GetMeds" / "imported from Zoho" to narrow it.
    const origin = ['getmeds', 'zoho', 'all'].includes(req.query.origin) ? req.query.origin : 'all';
    const step = v2 && Object.prototype.hasOwnProperty.call(V2_STEPS, req.query.step) ? req.query.step : null;

    const where = [];
    const params = [];
    if (v2) {
      // Dispatch's work now starts at "needs invoice" and ends when the parcel
      // arrives, so a shipped order stays here until someone marks it
      // delivered. Imported Zoho orders are left out: they are history, and
      // pressing a button on one would write to a Sales Order someone finished
      // in Zoho long ago.
      where.push(
        "(o.status = ANY(?) OR (o.status = 'completed' AND d.zoho_shipment_id IS NOT NULL))",
        'd.delivered_at IS NULL',
        `NOT (${importedSql('o')})`
      );
      params.push(V2_STATUSES);
    } else {
      // Sep 1, 2026 (5): 'ready_for_dispatch' now MEANS "the invoice has been
      // issued, this is yours to pack" — it used to mean "the Sales Order is
      // confirmed". That rename is exactly what this queue wanted: the
      // warehouse sees an order at the point Finance is done with it, and the
      // two finance stages ahead of it (ready_for_draft_invoice,
      // ready_for_invoice_sent) correctly stay out of this list.
      where.push("o.status IN ('ready_for_dispatch', 'picking_packing', 'dispatched')");
      const originClause = originSql(origin, 'o');
      if (originClause) where.push(originClause);
    }
    if (scopeClause) {
      where.push(scopeClause);
      params.push(...scopeParams);
    }
    if (search) {
      // % and _ are matched as themselves, not as wildcards.
      const like = `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      // The tracking number is either Zoho's (dispatch_records) or one
      // Dispatch typed in (a DISPATCH_TRACKING_ADDED event). The events are
      // matched once, as a set, rather than probed for every one of the
      // ~10,000 rows — per-row, a search took 4.4 s against production.
      where.push(`(o.getmeds_order_id ILIKE ? OR o.zoho_so_number ILIKE ? OR c.name ILIKE ? OR u.name ILIKE ?
                   OR d.tracking_number ILIKE ?
                   OR o.id IN (SELECT te.order_id FROM order_events te
                                WHERE te.event_type = 'DISPATCH_TRACKING_ADDED' AND te.metadata ILIKE ?))`);
      params.push(like, like, like, like, like, like);
    }
    // Sep 15, 2026: one of Dispatch's three warehouses (by division).
    const wh = warehouseSql(req.query.warehouse, 'o');
    if (wh) {
      where.push(wh.sql);
      params.push(...wh.params);
    }
    // Sep 15, 2026: whose orders — ?cater=mine (the ones I cater) or
    // ?cater=open (nobody caters them yet). Absent: everyone's.
    if (req.query.cater === 'mine') {
      where.push(`o.id IN (${CATERED_SUBQUERY} AND last.actor_id = ?)`);
      params.push(req.user.id);
    } else if (req.query.cater === 'open') {
      where.push(`o.id NOT IN (${CATERED_SUBQUERY})`);
    }
    const whereSql = where.join(' AND ');

    // Per-status totals over everything that matches — the page's count, and
    // the v2 step tabs' counts — without fetching the rows themselves.
    const counted = await db.prepare(`
      SELECT o.status, COUNT(*) AS n
        FROM orders o
        LEFT JOIN customers c ON o.customer_id = c.id
        LEFT JOIN users u ON o.medrep_id = u.id
        LEFT JOIN dispatch_records d ON o.id = d.order_id
       WHERE ${whereSql}
       GROUP BY o.status
    `).all([...params]);
    const statusCounts = Object.fromEntries(counted.map((r) => [r.status, Number(r.n)]));

    const pageWhere = [whereSql];
    const pageParams = [...params];
    if (step) {
      pageWhere.push('o.status = ANY(?)');
      pageParams.push(V2_STEPS[step]);
    }
    const total = Object.entries(statusCounts)
      .filter(([status]) => !step || V2_STEPS[step].includes(status))
      .reduce((n, [, c]) => n + c, 0);
    const pages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requestedPage, pages);

    // v2 is a work queue, oldest first. The read-only mirror is mostly history,
    // so the newest come first there.
    const orders = await db.prepare(`${select}
       WHERE ${pageWhere.join(' AND ')}
       ORDER BY o.updated_at ${v2 ? 'ASC' : 'DESC'}, o.id DESC
       LIMIT ? OFFSET ?
    `).all([...pageParams, limit, (page - 1) * limit]);

    const { classifications, splitsByOrder } = await attachClassifications(orders);

    res.json({
      success: true,
      data: {
        orders: orders.map((o) => ({
          ...withConfirmation(o),
          splits: splitsByOrder.get(o.id) || [],
          classification: classifications.get(o.id) || null
        })),
        workflow_v2: v2,
        steps: v2 ? V2_STEPS : null,
        pagination: { page, limit, total, pages },
        status_counts: statusCounts,
        origin: v2 ? null : origin
      }
    });
  } catch (err) { next(err); }
};

/**
 * GET /api/dispatch/recent — what is coming Dispatch's way.
 *
 * Sep 15, 2026. The queue above starts once an order is Dispatch's to work,
 * so the orders on their way were invisible here. Four lists, newest first:
 *   new_draft_sos      in Zoho as a draft Sales Order, waiting on Finance —
 *                      a heads-up only
 *   finance_confirmed  Finance has confirmed it, still uncatered (or on hold)
 *   catered_orders     someone in Dispatch has it and it is not on hold
 *   confirmed_orders   Dispatch has confirmed it for delivery — every
 *                      dispatcher's, paged (Sep 28, 2026; see its own comment)
 * Imported Zoho history is left out of the first two, as in the queue.
 */
exports.getRecent = async (req, res, next) => {
  try {
    const scope = await loadScope(req.user);
    const { sql: scopeClause, params: scopeParams } = scopeSql(scope, 'o');
    const scopeAnd = scopeClause ? ` AND ${scopeClause}` : '';
    // Sep 15, 2026: one of Dispatch's three warehouses (by division) — see
    // services/dispatchWarehouses.js. Absent: all of them.
    const wh = warehouseSql(req.query.warehouse, 'o');
    const whAnd = wh ? ` AND ${wh.sql}` : '';
    const whParams = wh ? wh.params : [];
    // Sep 15, 2026: ?period=today — every draft SO created today and every
    // order Finance confirmed today (Philippine time), so Dispatch sees all of
    // today's work in these two lists. Not capped at 20 like "any time".
    const today = req.query.period === 'today' ? manilaTodayStartIso() : null;
    // Never silently cap at 20 on All-time before splitting unconfirmed rows:
    // more than 20 active/confirmed rows caused older uncatered or catered
    // orders to vanish from their cards.
    const listLimit = 500;
    const hasDrColumns = await hasColumn('orders', 'requires_si');
    const drColsSql = hasDrColumns
      ? `, o.requires_si, o.requires_dr, o.is_csp, o.si_override_reason,
           o.dispatch_doctor_name, o.oojeema_si_number, o.oojeema_entity,
           o.slip_printed_by_name, o.slip_printed_at, o.slip_print_count`
      : '';
    const columns = `
        o.id, o.getmeds_order_id, o.status, o.division, o.intake_source, o.invoicing_from,
        o.intake_gl_number, o.intake_payment_terms, o.intake_is_doctor,
        o.fulfil_warehouse_id, o.fulfil_warehouse_name${drColsSql},
        o.total_amount, o.delivery_address, o.delivery_notes,
        o.intake_receiver, o.intake_contact_no, o.intake_delivery_method,
        o.zoho_so_number, o.zoho_so_status, o.zoho_invoice_id, o.zoho_invoice_number, o.created_at, o.updated_at,
        c.name AS customer_name, c.contact_number, COALESCE(NULLIF(TRIM(c.tin), ''), NULLIF(TRIM(o.intake_tin), '')) AS tin, c.lto_license_number, c.category AS customer_category,
        u.name AS medrep_name,
        dc.delivery_confirmed_by, dc.delivery_confirmed_at, dc.delivery_confirmed_meta,
        dr.tracking_number, dr.dispatch_courier, dr.dispatched_at, du.name AS dispatched_by_name,
        dr.zoho_package_id, dr.zoho_package_number, dr.zoho_shipment_id, dr.zoho_shipment_number,
        ${TRACKING_HOLD_COLUMNS}`;
    const from = `
      FROM orders o
      LEFT JOIN customers c ON c.id = o.customer_id
      LEFT JOIN users u ON u.id = o.medrep_id${CONFIRMATION_JOIN}${TRACKING_HOLD_JOIN}
      LEFT JOIN LATERAL (
        SELECT dr.tracking_number, dr.courier AS dispatch_courier, dr.dispatched_by, dr.dispatched_at,
               dr.zoho_package_id, dr.zoho_package_number, dr.zoho_shipment_id, dr.zoho_shipment_number
          FROM dispatch_records dr
         WHERE dr.order_id = o.id
         ORDER BY dr.id DESC LIMIT 1
      ) dr ON TRUE
      LEFT JOIN users du ON du.id = dr.dispatched_by`;

    const hasAnyZohoSo = "(o.zoho_so_id IS NOT NULL OR EXISTS (SELECT 1 FROM order_split_sales_orders s WHERE s.order_id = o.id AND s.zoho_so_id IS NOT NULL AND COALESCE(s.zoho_so_status, '') NOT IN ('cancelled', 'deleted')))";

    // One array argument each: see db/pg.js's flatten().
    const drafts = await db.prepare(`
      SELECT ${columns} ${from}
       WHERE o.status = 'ready_for_finance_verified' AND ${hasAnyZohoSo}
         AND NOT (${importedSql('o')})${scopeAnd}${whAnd}${today ? ' AND o.created_at >= ?' : ''}
       ORDER BY o.created_at DESC
       LIMIT ${listLimit}
    `).all([...scopeParams, ...whParams, ...(today ? [today] : [])]);

    const confirmed = await db.prepare(`
      SELECT ${columns}, fv.finance_confirmed_at, fv.finance_confirmed_by ${from}
      LEFT JOIN LATERAL (
        SELECT fe.created_at AS finance_confirmed_at, fe.actor_name AS finance_confirmed_by
          FROM order_events fe
         WHERE fe.order_id = o.id AND fe.event_type = 'FINANCE_VERIFIED'
         ORDER BY fe.id DESC LIMIT 1
      ) fv ON TRUE
       WHERE o.status = ANY(?)
         AND ${hasAnyZohoSo}
         AND NOT (${importedSql('o')})${scopeAnd}${whAnd}${today ? ' AND fv.finance_confirmed_at >= ?' : ''}
       ORDER BY (CASE WHEN dc.delivery_confirmed_at IS NULL THEN 0 ELSE 1 END), COALESCE(fv.finance_confirmed_at, o.updated_at) DESC
       LIMIT ${listLimit}
    `).all([FINANCE_CONFIRMED, ...scopeParams, ...whParams, ...(today ? [today] : [])]);

    // Sep 25, 2026: what is holding an order up, when it carries a prescription.
    // The board cannot stop a Package or Shipment being made in Zoho itself, so
    // this is how Dispatch learns the order is not clear to go: see
    // services/prescriptionService.js. Orders with no prescription get nothing.
    //
    // Sep 28, 2026: every order Dispatch has confirmed for delivery OR already
    // fulfilled/dispatched/completed, across the whole team — finished orders
    // without a prior green-checkmark confirmation must remain visible here
    // rather than disappearing from all cards once shipped.
    const CONFIRMED_PAGE_SIZE = 15;
    const confirmedPage = Math.max(parseInt(req.query.confirmedPage, 10) || 1, 1);
    const confirmedOffset = (confirmedPage - 1) * CONFIRMED_PAGE_SIZE;
    const rawSearch = String(req.query.confirmedSearch || '').trim();
    const searchPattern = rawSearch ? `%${rawSearch}%` : null;
    const searchAnd = searchPattern
      ? ` AND (
          o.getmeds_order_id ILIKE ? OR o.zoho_so_number ILIKE ? OR c.name ILIKE ?
          OR o.intake_receiver ILIKE ? OR o.division ILIKE ? OR dc.delivery_confirmed_by ILIKE ?
          OR COALESCE(du.name, '') ILIKE ? OR COALESCE(ce.cater_by, '') ILIKE ?
          OR COALESCE(dr.tracking_number, '') ILIKE ? OR COALESCE(dr.zoho_shipment_number, '') ILIKE ?
          OR COALESCE(et.entered_tracking_meta, '') ILIKE ?
        )`
      : '';
    const searchParams = searchPattern ? Array(11).fill(searchPattern) : [];
    const confirmedActivityAt = 'COALESCE(dc.delivery_confirmed_at, dr.dispatched_at, o.updated_at)';
    const confirmedOrdersWhere = `o.status NOT IN ('cancelled', 'deleted') AND (
      dc.delivery_confirmed_at IS NOT NULL
      OR (
        NOT (${importedSql('o')})
        AND (o.status IN ('dispatched', 'tracking_shared', 'completed') OR dr.zoho_shipment_id IS NOT NULL)
      )
    )${scopeAnd}${whAnd}${today ? ` AND ${confirmedActivityAt} >= ?` : ''}${searchAnd}`;
    const confirmedOrdersParams = [...scopeParams, ...whParams, ...(today ? [today] : []), ...searchParams];

    const confirmedOrdersRows = await db.prepare(`
      SELECT ${columns} ${from}
       WHERE ${confirmedOrdersWhere}
       ORDER BY ${confirmedActivityAt} DESC, o.id DESC
       LIMIT ${CONFIRMED_PAGE_SIZE} OFFSET ${confirmedOffset}
    `).all(confirmedOrdersParams);
    const confirmedOrdersTotal = Number(
      (await db.prepare(`SELECT COUNT(*) AS total ${from} WHERE ${confirmedOrdersWhere}`).get(confirmedOrdersParams))?.total || 0
    );

    const allRecentRows = [...drafts, ...confirmed, ...confirmedOrdersRows];
    const [rx, { classifications, splitsByOrder }] = await Promise.all([
      rxSummaries(allRecentRows.map((o) => o.id)),
      attachClassifications(allRecentRows)
    ]);
    const withRx = (financeCleared) => (o) => {
      const s = rx.get(o.id);
      return {
        ...withConfirmation(o),
        rx_state: s.state,
        // Oct 5, 2026: Pharmacy asked the MedRep for a prescription — blocks like a rejected one.
        rx_requested: s.requested || null,
        rx_badge: rxBadge(s.state, financeCleared, s.requested),
        rx_blocking: rxBlocks(s),
        splits: splitsByOrder.get(o.id) || [],
        classification: classifications.get(o.id) || null
      };
    };

    // Sep 28, 2026: three stages, an order in exactly one at a time.
    //   1. Confirmed by Finance   still to claim — uncatered, or on hold (a
    //                             Dispatch hold blocks the next step either way,
    //                             catered or not, so it stays visible here until
    //                             lifted rather than going quiet inside a table
    //                             further down)
    //   2. Catered Orders         someone has it and it is not on hold — the
    //                             active fulfilment list
    //   3. Confirmed Orders       Dispatch has confirmed it for delivery
    // An order confirmed once but whose address then changed needs a fresh
    // confirmation, so it is treated as not confirmed for this split (and
    // still shows up in "Confirmed Orders" too, from confirmedOrdersRows below).
    const awaitingConfirmation = confirmed
      .map(withRx(true))
      .filter((o) => !o.delivery_confirmed_at || o.delivery_address_changed);
    const financeConfirmed = awaitingConfirmation.filter((o) => o.dispatch_hold || !o.catered);
    const cateredOrders = awaitingConfirmation.filter((o) => !o.dispatch_hold && o.catered);

    res.json({
      success: true,
      data: {
        new_draft_sos: drafts.map(withRx(false)),
        finance_confirmed: financeConfirmed,
        catered_orders: cateredOrders,
        confirmed_orders: confirmedOrdersRows.map(withRx(true)),
        confirmed_orders_pagination: {
          page: confirmedPage,
          limit: CONFIRMED_PAGE_SIZE,
          total: confirmedOrdersTotal,
          pages: Math.max(1, Math.ceil(confirmedOrdersTotal / CONFIRMED_PAGE_SIZE))
        }
      }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/dispatch/orders/:id/confirm-delivery — "this is going out, to
 * this address". Records who and when on the order's timeline; changes
 * nothing else. Confirming again (after the address was corrected, say) adds
 * a new entry and the latest one counts.
 */
exports.confirmDelivery = async (req, res, next) => {
  try {
    // Sep 15, 2026: in the same step, the tracking number — added now, or on
    // hold with a reason ("Waiting for waybill"). Optional here; the page asks
    // for one of the two. Checked before anything is written.
    const body = req.body || {};
    const bad = (message) => res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message } });
    if (body.tracking != null && body.hold != null) return bad('Either add the tracking number or put it on hold, not both.');
    const tracking = body.tracking != null ? parseTracking(body.tracking) : null;
    if (tracking?.error) return bad(tracking.error);
    const trackingHold = body.hold != null ? parseHold(body.hold) : null;
    if (trackingHold?.error) return bad(trackingHold.error);

    const order = await db.prepare(`
      SELECT o.*, c.name AS customer_name
        FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
       WHERE o.id = ?
    `).get(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    }
    if (!DELIVERY_CONFIRMABLE.includes(order.status)) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NOT_CONFIRMABLE',
          message:
            'Only an order Finance has confirmed, and that is not completed, can be confirmed for delivery. ' +
            `This one is at "${order.status}".`
        }
      });
    }
    const address = String(order.delivery_address || '').trim();
    if (!address) {
      return res.status(409).json({
        success: false,
        error: { code: 'NO_ADDRESS', message: 'This order has no delivery address to confirm. Ask the MedRep to add one.' }
      });
    }

    if (tracking || trackingHold) {
      const already = trackingAlready(await loadForTracking(order.id));
      if (already) return res.status(409).json({ success: false, error: { code: 'HAS_TRACKING', message: already } });
    }

    const actor = await resolveActor(req.user, 'dispatch');
    const receiver = [order.intake_receiver, order.intake_contact_no].filter(Boolean).join(', ');
    await logEvent({
      orderId: order.id,
      eventType: 'DELIVERY_CONFIRMED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      notes: `Confirmed for delivery to: ${address}${receiver ? ` (receiver: ${receiver})` : ''}.`,
      metadata: {
        delivery_address: address,
        receiver: order.intake_receiver || null,
        contact_no: order.intake_contact_no || null
      }
    });
    if (tracking) await recordTracking(order, actor, tracking);
    if (trackingHold) await recordHold(order, actor, trackingHold);
    const trackingNow = await loadForTracking(order.id);

    const latest = await db.prepare(`
      SELECT actor_name, created_at FROM order_events
       WHERE order_id = ? AND event_type = 'DELIVERY_CONFIRMED'
       ORDER BY id DESC LIMIT 1
    `).get(order.id);
    res.json({
      success: true,
      data: {
        id: order.id,
        delivery_confirmed_by: latest?.actor_name || actor.name,
        delivery_confirmed_at: latest?.created_at || null,
        entered_tracking: trackingNow.entered,
        tracking_hold: trackingNow.hold,
        message:
          `${order.getmeds_order_id} confirmed for delivery to ${address}.` +
          (tracking ? ` Tracking ${tracking.trackingNumber} saved; the MedRep was told.` : '') +
          (trackingHold ? ` Tracking on hold — ${trackingHold.reason}; the MedRep was told.` : '')
      }
    });
  } catch (err) { next(err); }
};

/** The order with its tracking number and current hold, for the two actions below. */
async function loadForTracking(id) {
  const row = await db.prepare(`
    SELECT o.*, d.tracking_number, d.zoho_shipment_id, d.zoho_shipment_number, d.courier AS dispatch_courier, ${TRACKING_HOLD_COLUMNS}
      FROM orders o
      LEFT JOIN dispatch_records d ON d.order_id = o.id${TRACKING_HOLD_JOIN}
     WHERE o.id = ?
  `).get(id);
  if (!row) return null;
  const shaped = withConfirmation(row);
  return { raw: row, hold: shaped.tracking_hold, entered: shaped.entered_tracking };
}

/** Why a tracking number cannot be added or held any more, or null. */
function trackingAlready(loaded) {
  if (loaded.raw.tracking_number) return `This order already has tracking number ${loaded.raw.tracking_number} from Zoho.`;
  if (loaded.entered) return `Dispatch already added tracking number ${loaded.entered.tracking_number} to this order.`;
  return null;
}

function parseTracking(input) {
  const courier = String(input?.courier || '').trim();
  const trackingNumber = String(input?.tracking_number || '').trim();
  if (!courier || !trackingNumber) return { error: 'Enter the courier and the tracking number.' };
  // Up to 500: Lalamove's "tracking number" is a share link
  // (https://share.lalamove.com/?PH…&sign=…), well over the 100 once allowed.
  if (courier.length > 100 || trackingNumber.length > 500) return { error: 'The courier or tracking number is too long.' };
  return { courier, trackingNumber };
}

function parseHold(input) {
  const reason = String(input?.reason || '').trim();
  const note = String(input?.note || '').trim();
  if (!reason) return { error: 'Give a reason, e.g. "Waiting for waybill".' };
  if (reason.length > 200 || note.length > 500) return { error: 'The reason or note is too long.' };
  return { reason, note };
}

/**
 * Sep 15, 2026: the tracking number, typed by Dispatch. Confirmed with the
 * business: saved on the order and sent to the MedRep, and nothing else — no
 * status change, nothing sent to Zoho, whose shipment is still made there.
 * Its own event type, not TRACKING_ENTERED: that one means Zoho's shipment
 * reported a number, and the timeline reads it as the order having shipped.
 */
async function recordTracking(order, actor, { courier, trackingNumber }, previous = null, { syncZoho = true } = {}) {
  // An update is another entry, and the latest one counts; the one it
  // replaces stays on the timeline, named in this one's note.
  const updating = Boolean(previous?.tracking_number);
  let zohoSynced = false;
  let zohoSyncError = null;

  if (syncZoho && order.zoho_shipment_id && !order.tracking_number) {
    try {
      await zoho.updateShipmentTracking(order.zoho_shipment_id, {
        deliveryMethod: courier,
        trackingNumber,
        shipmentNumber: order.zoho_shipment_number || undefined
      });
      await db.prepare(`
        UPDATE dispatch_records
           SET tracking_number = ?, courier = COALESCE(NULLIF(?, ''), courier)
         WHERE order_id = ?
      `).run(trackingNumber, courier, order.id);
      if (order.status === 'dispatched') {
        await db.prepare("UPDATE orders SET status = 'tracking_shared', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(order.id);
      }
      zohoSynced = true;
    } catch (err) {
      zohoSyncError = err.message;
      console.warn(`[DISPATCH] Could not sync tracking to Zoho shipment ${order.zoho_shipment_id} for ${order.getmeds_order_id}:`, err.message);
    }
  }

  await logEvent({
    orderId: order.id,
    eventType: 'DISPATCH_TRACKING_ADDED',
    oldStatus: order.status,
    newStatus: zohoSynced && order.status === 'dispatched' ? 'tracking_shared' : order.status,
    actorId: actor.id,
    actorName: actor.name,
    notes: updating
      ? `Tracking number updated by Dispatch: ${courier} ${trackingNumber} (was ${previous.courier || ''} ${previous.tracking_number}).`
      : `Tracking number added by Dispatch: ${courier} ${trackingNumber}.`,
    metadata: {
      courier,
      tracking_number: trackingNumber,
      ...(zohoSynced ? { zoho_synced: true, zoho_shipment_id: order.zoho_shipment_id } : {}),
      ...(updating ? { previous: { courier: previous.courier, tracking_number: previous.tracking_number } } : {})
    }
  });
  await tellMedrep(
    order,
    updating
      ? `Order ${order.getmeds_order_id}: tracking number updated to ${trackingNumber} (${courier}).`
      : `Order ${order.getmeds_order_id}: tracking number ${trackingNumber} (${courier}).`,
    'DISPATCH_TRACKING_ADDED'
  );
  return { zoho_synced: zohoSynced, zoho_sync_error: zohoSyncError };
}

async function recordHold(order, actor, { reason, note }) {
  await logEvent({
    orderId: order.id,
    eventType: 'TRACKING_ON_HOLD',
    oldStatus: order.status,
    newStatus: order.status,
    actorId: actor.id,
    actorName: actor.name,
    notes: `Tracking number on hold: ${reason}${note ? ` — ${note}` : ''}.`,
    metadata: { reason, note: note || null }
  });
  await tellMedrep(order, `Order ${order.getmeds_order_id}: tracking number on hold — ${reason}.`, 'TRACKING_ON_HOLD');
}

async function tellMedrep(order, message, eventType) {
  // Best-effort: a notification that fails must not undo what was recorded.
  try {
    const recipients = Array.from(new Set([order.medrep_id, order.raised_by_id].filter(Boolean)));
    await notificationService.notify({ orderId: order.id, recipientIds: recipients, message, eventType, orderData: order });
  } catch (err) {
    console.warn(`[DISPATCH] could not notify for ${order.getmeds_order_id}:`, err.message);
  }
}

/**
 * POST /api/dispatch/orders/:id/tracking-hold { reason, note? } — the tracking
 * number is not ready yet, and why. See TRACKING_HOLDABLE above.
 */
exports.holdTracking = async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    const note = String(req.body?.note || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Give a reason, e.g. "Waiting for waybill".' } });
    }
    if (reason.length > 200 || note.length > 500) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'The reason or note is too long.' } });
    }

    const loaded = await loadForTracking(req.params.id);
    if (!loaded) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const order = loaded.raw;
    if (!TRACKING_HOLDABLE.includes(order.status)) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NOT_HOLDABLE',
          message: `Only an order on its way through Dispatch can have its tracking put on hold. This one is at "${order.status}".`
        }
      });
    }
    const already = trackingAlready(loaded);
    if (already) return res.status(409).json({ success: false, error: { code: 'HAS_TRACKING', message: already } });

    const actor = await resolveActor(req.user, 'dispatch');
    await recordHold(order, actor, { reason, note });

    const now = await loadForTracking(order.id);
    res.json({
      success: true,
      data: { id: order.id, tracking_hold: now.hold, message: `${order.getmeds_order_id}: tracking on hold — ${reason}.` }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/dispatch/orders/:id/tracking { courier, tracking_number } — the
 * number Dispatch has, typed in. Ends a hold. See recordTracking.
 */
exports.addTracking = async (req, res, next) => {
  try {
    const t = parseTracking(req.body);
    if (t.error) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: t.error } });

    const loaded = await loadForTracking(req.params.id);
    if (!loaded) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const order = loaded.raw;
    if (!TRACKING_EDITABLE.includes(order.status)) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NOT_HOLDABLE',
          message: `A tracking number can be added once Finance has confirmed the order. This one is at "${order.status}".`
        }
      });
    }
    // Zoho's own number (its shipment) is corrected in Zoho, not overlaid
    // here — two numbers for one parcel would leave the MedRep guessing.
    // One Dispatch typed in earlier CAN be corrected: that is "update".
    if (order.tracking_number) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'HAS_ZOHO_TRACKING',
          message: `This order has tracking number ${order.tracking_number} from its Zoho shipment. Change it in Zoho.`
        }
      });
    }

    const actor = await resolveActor(req.user, 'dispatch');
    const syncResult = await recordTracking(order, actor, t, loaded.entered);
    const now = await loadForTracking(order.id);
    res.json({
      success: true,
      data: {
        id: order.id,
        entered_tracking: now.entered,
        tracking_hold: now.hold,
        zoho_synced: syncResult.zoho_synced,
        zoho_sync_error: syncResult.zoho_sync_error,
        message:
          `${order.getmeds_order_id}: tracking ${t.trackingNumber} (${t.courier}) ${loaded.entered ? 'updated' : 'saved'}` +
          (syncResult.zoho_synced ? ' and synced to Zoho Shipment — the MedRep was told.' : ' — the MedRep was told.')
      }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/dispatch/orders/:id/zoho-tracking { delivery_method, tracking_number }
 * Add or update courier + tracking number directly on an existing Zoho Shipment
 * (for orders shipped with blank tracking or corrected later inside Fulfill).
 */
exports.updateZohoTracking = async (req, res, next) => {
  try {
    const courier = String(req.body?.delivery_method || req.body?.courier || '').trim();
    const trackingNumber = String(req.body?.tracking_number || '').trim();
    if (!courier || !trackingNumber) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Enter both Mode of Delivery and Tracking Number.' }
      });
    }
    if (courier.length > 100 || trackingNumber.length > 500) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'The courier or tracking number is too long.' }
      });
    }

    const loaded = await loadForTracking(req.params.id);
    if (!loaded) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const order = loaded.raw;
    const requestedEntity = req.body?.entity_key ? normalizeEntityKey(req.body.entity_key) : null;
    const primaryEntity = normalizeEntityKey(order.invoicing_from) || 'GPI';
    const splitRow = requestedEntity && requestedEntity !== primaryEntity
      ? await db.prepare('SELECT * FROM order_split_sales_orders WHERE order_id = ?').all(order.id)
          .then((rows) => rows.find((r) => normalizeEntityKey(r.invoicing_from) === requestedEntity) || null)
      : null;

    const targetShipmentId = splitRow ? splitRow.zoho_shipment_id : order.zoho_shipment_id;
    const targetShipmentNumber = splitRow ? splitRow.zoho_shipment_number : order.zoho_shipment_number;
    if (!targetShipmentId) {
      return res.status(409).json({
        success: false,
        error: { code: 'NO_ZOHO_SHIPMENT', message: 'This order does not have a Zoho Shipment yet. Create the Package & Shipment first.' }
      });
    }

    const actor = await resolveActor(req.user, 'dispatch');
    const updated = await zoho.updateShipmentTracking(targetShipmentId, {
      deliveryMethod: courier,
      trackingNumber,
      shipmentNumber: targetShipmentNumber || undefined
    });
    const resolvedShipmentNo = updated?.shipmentorder?.shipment_number || targetShipmentNumber || null;
    const nextStatus = order.status === 'dispatched' ? 'tracking_shared' : order.status;
    if (splitRow) {
      await db.prepare(`
        UPDATE order_split_sales_orders
           SET zoho_shipment_number = COALESCE(?, zoho_shipment_number), updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `).run(resolvedShipmentNo, splitRow.id);
    } else {
      await db.prepare(`
        UPDATE dispatch_records
           SET courier = ?, tracking_number = ?
         WHERE order_id = ?
      `).run(courier, trackingNumber, order.id);
    }
    await db.prepare(`
      UPDATE orders
         SET status = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?
    `).run(nextStatus, order.id);

    await logEvent({
      orderId: order.id,
      eventType: 'DISPATCH_TRACKING_ADDED',
      oldStatus: order.status,
      newStatus: nextStatus,
      actorId: actor.id,
      actorName: actor.name,
      notes: `Zoho shipment tracking updated by Dispatch${requestedEntity ? ` (${requestedEntity})` : ''}: ${courier} ${trackingNumber} (Shipment ${resolvedShipmentNo || targetShipmentId}).`,
      metadata: {
        courier,
        tracking_number: trackingNumber,
        entity_key: requestedEntity || primaryEntity,
        zoho_synced: true,
        zoho_shipment_id: targetShipmentId,
        zoho_shipment_number: resolvedShipmentNo
      }
    });
    await tellMedrep(order, `Order ${order.getmeds_order_id}: tracking number ${trackingNumber} (${courier}) updated in Zoho.`, 'DISPATCH_TRACKING_ADDED');

    res.json({
      success: true,
      data: {
        id: order.id,
        entity_key: requestedEntity || primaryEntity,
        status: nextStatus,
        delivery_method: courier,
        tracking_number: trackingNumber,
        zoho_shipment_id: targetShipmentId,
        zoho_shipment_number: resolvedShipmentNo,
        message: `${order.getmeds_order_id}: Zoho Shipment updated (${trackingNumber}).`
      }
    });
  } catch (err) { next(err); }
};

/** POST /api/dispatch/orders/:id/tracking-hold/release — the tracking number is ready. */
exports.releaseTrackingHold = async (req, res, next) => {
  try {
    const loaded = await loadForTracking(req.params.id);
    if (!loaded) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const order = loaded.raw;
    if (!loaded.hold) {
      return res.status(409).json({ success: false, error: { code: 'NOT_ON_HOLD', message: "This order's tracking is not on hold." } });
    }

    const actor = await resolveActor(req.user, 'dispatch');
    await logEvent({
      orderId: order.id,
      eventType: 'TRACKING_HOLD_RELEASED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      notes: `Tracking hold lifted (was: ${loaded.hold.reason}).`,
      metadata: { previous_reason: loaded.hold.reason }
    });
    await tellMedrep(order, `Order ${order.getmeds_order_id}: the tracking number is on its way — the hold is lifted.`, 'TRACKING_HOLD_RELEASED');

    res.json({ success: true, data: { id: order.id, tracking_hold: null, message: `${order.getmeds_order_id}: tracking hold lifted.` } });
  } catch (err) { next(err); }
};

// ─── Dispatch puts an order on hold (Sep 15, 2026) ─────────────────────────
// "Sometimes it needs to update the items because of out of stock and such."
// Confirmed with the business: a FLAG, not the On Hold status — the order
// keeps its place in Dispatch (they can still prepare it), shows "On hold by
// Dispatch — <reason>", and the MedRep, whoever raised it and Management are
// told so someone fixes it. Lifted by Dispatch when it is sorted. Record-only:
// no status change, nothing to Zoho. DISPATCH_HOLD / DISPATCH_HOLD_LIFTED
// events, the latest one counting.

async function loadForHold(id) {
  const row = await db.prepare(`
    SELECT o.*, ${TRACKING_HOLD_COLUMNS}
      FROM orders o${TRACKING_HOLD_JOIN}
     WHERE o.id = ?
  `).get(id);
  return row ? { raw: row, hold: withConfirmation(row).dispatch_hold } : null;
}

async function tellOrderPeople(order, message, eventType) {
  try {
    const managementIds = await notificationService.getUserIdsByRole('management');
    const recipients = Array.from(new Set([order.medrep_id, order.raised_by_id, ...managementIds].filter(Boolean)));
    await notificationService.notify({ orderId: order.id, recipientIds: recipients, message, eventType, orderData: order });
  } catch (err) {
    console.warn(`[DISPATCH] could not notify for ${order.getmeds_order_id}:`, err.message);
  }
}

/** POST /api/dispatch/orders/:id/hold { reason } — flag the order on hold. */
exports.holdOrder = async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Say why, e.g. "PacliGet 260 out of stock — please update items".' } });
    }
    if (reason.length > 500) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'The reason is too long (500 characters at most).' } });
    }
    const loaded = await loadForHold(req.params.id);
    if (!loaded) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const order = loaded.raw;
    if (!DELIVERY_CONFIRMABLE.includes(order.status)) {
      return res.status(409).json({
        success: false,
        error: { code: 'NOT_HOLDABLE', message: `Only an order in Dispatch can be put on hold by Dispatch. This one is at "${order.status}".` }
      });
    }
    if (loaded.hold) {
      return res.status(409).json({
        success: false,
        error: { code: 'ALREADY_HELD', message: `Already on hold by ${loaded.hold.by}: ${loaded.hold.reason}` }
      });
    }

    const actor = await resolveActor(req.user, 'dispatch');
    await logEvent({
      orderId: order.id,
      eventType: 'DISPATCH_HOLD',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      notes: `On hold by Dispatch: ${reason}`,
      metadata: { reason }
    });
    await tellOrderPeople(order, `Order ${order.getmeds_order_id} is on hold by Dispatch: ${reason}`, 'DISPATCH_HOLD');
    const now = await loadForHold(order.id);
    res.json({ success: true, data: { id: order.id, dispatch_hold: now.hold, message: `${order.getmeds_order_id} is on hold — the MedRep and Management were told.` } });
  } catch (err) { next(err); }
};

/** POST /api/dispatch/orders/:id/hold/lift — sorted; the hold comes off. */
exports.liftHold = async (req, res, next) => {
  try {
    const loaded = await loadForHold(req.params.id);
    if (!loaded) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const order = loaded.raw;
    if (!loaded.hold) {
      return res.status(409).json({ success: false, error: { code: 'NOT_HELD', message: 'This order is not on hold by Dispatch.' } });
    }
    const actor = await resolveActor(req.user, 'dispatch');
    await logEvent({
      orderId: order.id,
      eventType: 'DISPATCH_HOLD_LIFTED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      notes: `Dispatch hold lifted (was: ${loaded.hold.reason}).`,
      metadata: { previous_reason: loaded.hold.reason }
    });
    await tellOrderPeople(order, `Order ${order.getmeds_order_id}: Dispatch lifted its hold — back in preparation.`, 'DISPATCH_HOLD_LIFTED');
    res.json({ success: true, data: { id: order.id, dispatch_hold: null, message: `${order.getmeds_order_id}: hold lifted.` } });
  } catch (err) { next(err); }
};

/**
 * GET /api/dispatch/on-hold — every held order Dispatch should know about:
 * the ones Dispatch flagged, and the ones Finance or Management put On Hold
 * (with their reason and who held it). Confirmed with the business: all
 * held orders, so Dispatch can see what is happening with each. Imported Zoho
 * history left out. ?warehouse= as elsewhere on the page.
 */
exports.getOnHold = async (req, res, next) => {
  try {
    const scope = await loadScope(req.user);
    const { sql: scopeClause, params: scopeParams } = scopeSql(scope, 'o');
    const wh = warehouseSql(req.query.warehouse, 'o');
    const extra = [scopeClause, wh && wh.sql].filter(Boolean).map((s) => ` AND ${s}`).join('');
    const rows = await db.prepare(`
      SELECT o.id, o.getmeds_order_id, o.status, o.division, o.intake_source, o.total_amount,
             o.delivery_address, o.delivery_notes, o.intake_receiver, o.intake_contact_no, o.intake_delivery_method,
             o.zoho_so_number, o.exception_reason, o.medrep_id, o.raised_by_id, o.created_at, o.updated_at,
             c.name AS customer_name, c.contact_number, u.name AS medrep_name,
             dc.delivery_confirmed_by, dc.delivery_confirmed_at, dc.delivery_confirmed_meta,
             (SELECT dr.tracking_number FROM dispatch_records dr WHERE dr.order_id = o.id) AS tracking_number,
             ${TRACKING_HOLD_COLUMNS},
             hs.held_by, hs.held_at
        FROM orders o
        LEFT JOIN customers c ON c.id = o.customer_id
        LEFT JOIN users u ON u.id = o.medrep_id${CONFIRMATION_JOIN}${TRACKING_HOLD_JOIN}
        LEFT JOIN LATERAL (
          SELECT e.actor_name AS held_by, e.created_at AS held_at
            FROM order_events e
           WHERE e.order_id = o.id AND e.new_status = 'on_hold' AND e.old_status <> 'on_hold'
           ORDER BY e.id DESC LIMIT 1
        ) hs ON TRUE
       WHERE (o.status = 'on_hold' OR dh.dispatch_hold_event = 'DISPATCH_HOLD')
         AND NOT (${importedSql('o')})${extra}
       ORDER BY COALESCE(dh.dispatch_hold_at, hs.held_at, o.updated_at) DESC
       LIMIT 200
    `).all([...scopeParams, ...(wh ? wh.params : [])]);

    const orders = rows.map(({ held_by: heldBy, held_at: heldAt, ...row }) => {
      const shaped = withConfirmation(row);
      return {
        ...shaped,
        // On Hold the STATUS — Finance's or Management's hold, not Dispatch's.
        status_hold: row.status === 'on_hold' ? { reason: row.exception_reason || null, by: heldBy || null, at: heldAt || null } : null
      };
    });
    res.json({ success: true, data: { orders } });
  } catch (err) { next(err); }
};

// ─── Catering an order (Sep 15, 2026) ──────────────────────────────────────
// See services/dispatchCater.js. A label, not a lock.

async function loadCater(id) {
  const row = await db.prepare(`
    SELECT o.*, ${TRACKING_HOLD_COLUMNS}
      FROM orders o${TRACKING_HOLD_JOIN}
     WHERE o.id = ?
  `).get(id);
  return row ? { raw: row, catered: withConfirmation(row).catered } : null;
}

const actorOf = (user) => ({ id: user.id, name: user.name || user.email });

/**
 * POST /api/dispatch/orders/:id/cater — "I'm handling this one." Taking over
 * an order someone else caters is allowed (label only), and the trail says
 * from whom. Any order in Dispatch, imported history included.
 */
exports.cater = async (req, res, next) => {
  try {
    const role = String(req.user?.role || '').toLowerCase();
    if (!['dispatch', 'admin'].includes(role)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Only Dispatch staff cater orders.' } });
    }
    const loaded = await loadCater(req.params.id);
    if (!loaded) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const order = loaded.raw;
    // Oct 19, 2026: a draft Sales Order waiting on Finance/Pharmacy can be catered too
    // ("I'll handle this one"), so the label is there before Finance confirms. Nothing
    // moves: the order stays in New draft SOs until Finance confirms it, and the
    // prescription gate is untouched.
    const isWaitingDraft = order.status === 'ready_for_finance_verified' && Boolean(order.zoho_so_id);
    if (!TRACKING_EDITABLE.includes(order.status) && !isWaitingDraft) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NOT_CATERABLE',
          message: `Only a draft Sales Order waiting on Finance, or an order Finance has confirmed, can be catered. This one is at "${order.status}".`
        }
      });
    }

    const me = actorOf(req.user);
    const current = loaded.catered;
    if (current && Number(current.by_id) === Number(me.id)) {
      return res.json({ success: true, data: { id: order.id, catered: current, message: `You are already catering ${order.getmeds_order_id}.` } });
    }

    await logEvent({
      orderId: order.id,
      eventType: 'DISPATCH_CATERED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: me.id,
      actorName: me.name,
      notes: current ? `Catered by ${me.name} — taken over from ${current.by}.` : `Catered by ${me.name}.`,
      metadata: current ? { taken_over_from: { by: current.by, by_id: current.by_id } } : null
    });

    const now = await loadCater(order.id);
    res.json({
      success: true,
      data: {
        id: order.id,
        catered: now.catered,
        message: current
          ? `You are now catering ${order.getmeds_order_id} (taken over from ${current.by}).`
          : `You are now catering ${order.getmeds_order_id}.`
      }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/dispatch/orders/:id/cater/release — put it back for anyone. The
 * person catering it, or Management/admin (someone is off, say).
 */
exports.releaseCater = async (req, res, next) => {
  try {
    const loaded = await loadCater(req.params.id);
    if (!loaded) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    const order = loaded.raw;
    const current = loaded.catered;
    if (!current) {
      return res.status(409).json({ success: false, error: { code: 'NOT_CATERED', message: 'Nobody is catering this order.' } });
    }
    const me = actorOf(req.user);
    const role = String(req.user?.role || '').toLowerCase();
    if (Number(current.by_id) !== Number(me.id) && !['management', 'admin'].includes(role)) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: `Only ${current.by}, or Management, can release it. You can cater it yourself instead.` }
      });
    }

    await logEvent({
      orderId: order.id,
      eventType: 'DISPATCH_RELEASED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: me.id,
      actorName: me.name,
      notes: Number(current.by_id) === Number(me.id)
        ? `Released by ${me.name} — open for anyone in Dispatch.`
        : `Released by ${me.name} (was catered by ${current.by}) — open for anyone in Dispatch.`
    });
    res.json({ success: true, data: { id: order.id, catered: null, message: `${order.getmeds_order_id} released — anyone in Dispatch can cater it.` } });
  } catch (err) { next(err); }
};

/** GET /api/dispatch/orders/:id/slip — everything the printed delivery slip shows. */
exports.getSlip = async (req, res, next) => {
  try {
    const hasDrColumns = await hasColumn('orders', 'requires_si');
    const prodHasCsp = await hasColumn('products', 'is_csp');
    const drColsSql = hasDrColumns
      ? `, o.requires_si, o.requires_dr, o.is_csp, o.si_override_reason,
           o.dispatch_doctor_name, o.oojeema_si_number, o.oojeema_entity,
           o.slip_printed_by_name, o.slip_printed_at, o.slip_print_count`
      : '';
    const order = await db.prepare(`
      SELECT o.id, o.getmeds_order_id, o.status, o.division, o.intake_source, o.invoicing_from,
             o.intake_gl_number, o.intake_payment_terms, o.intake_is_doctor,
             o.fulfil_warehouse_id, o.fulfil_warehouse_name${drColsSql},
             o.zoho_so_number, o.delivery_address, o.delivery_notes,
             o.intake_receiver, o.intake_contact_no, o.intake_delivery_method, o.sales_order_date,
             o.created_at, o.total_amount,
             c.name AS customer_name, c.contact_number, COALESCE(NULLIF(TRIM(c.tin), ''), NULLIF(TRIM(o.intake_tin), '')) AS tin, c.lto_license_number, c.category AS customer_category,
             u.name AS medrep_name,
             dc.delivery_confirmed_by, dc.delivery_confirmed_at, dc.delivery_confirmed_meta
        FROM orders o
        LEFT JOIN customers c ON c.id = o.customer_id
        LEFT JOIN users u ON u.id = o.medrep_id${CONFIRMATION_JOIN}
       WHERE o.id = ?
    `).get(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    }
    const items = await db.prepare(`
      SELECT oi.id, oi.product_id, oi.invoicing_from, oi.fulfil_warehouse_id, oi.fulfil_warehouse_name,
             p.name, p.sku, p.unit${prodHasCsp ? ', p.is_csp' : ''}, oi.quantity
        FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = ?
       ORDER BY oi.id
    `).all(order.id);
    const { classifications, splitsByOrder } = await attachClassifications([order]);
    res.json({
      success: true,
      data: {
        order: {
          ...withConfirmation(order),
          splits: splitsByOrder.get(order.id) || [],
          classification: classifications.get(order.id) || null
        },
        items
      }
    });
  } catch (err) { next(err); }
};

exports.createInvoice = workflowAction((req) =>
  workflow.createInvoice({ orderId: req.params.id, user: req.user }));

exports.markPacked = workflowAction((req) =>
  workflow.markPacked({ orderId: req.params.id, user: req.user }));

exports.ship = workflowAction((req) =>
  workflow.ship({
    orderId: req.params.id,
    user: req.user,
    courier: req.body && req.body.courier,
    trackingNumber: req.body && req.body.trackingNumber
  }));

exports.markDelivered = workflowAction((req) =>
  workflow.markDelivered({ orderId: req.params.id, user: req.user }));

function drWorkflowAction(run) {
  return async (req, res, next) => {
    if (!isDrWorkflowEnabled()) {
      return res.status(404).json({
        success: false,
        error: { code: 'FEATURE_OFF', message: 'DR workflow is not switched on yet (GETMEDS_DR_WORKFLOW).' }
      });
    }
    try {
      const data = await run(req);
      res.json({ success: true, data });
    } catch (err) {
      if (err instanceof DispatchBatchError) {
        return res.status(err.status).json({
          success: false,
          error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) }
        });
      }
      next(err);
    }
  };
}

exports.getOrderBatches = drWorkflowAction((req) =>
  dispatchBatchService.getOrderBatchOptions({
    orderId: req.params.id,
    skipZoho: req.query.check_only === '1' || req.query.skip_zoho === '1',
    forceRefresh: req.query.refresh === '1'
  }));

exports.saveOrderBatches = drWorkflowAction((req) =>
  dispatchBatchService.saveOrderBatchPicks({
    orderId: req.params.id,
    entityKey: req.body?.entity_key || null,
    user: req.user,
    doctorName: req.body?.doctor_name,
    requiresSi: req.body?.requires_si ?? null,
    siOverrideReason: req.body?.si_override_reason ?? null,
    picks: req.body?.picks || [],
    manualFallback: Boolean(req.body?.manual_fallback),
    expectedUpdatedAt: req.body?.expected_updated_at || null,
    expectedCateredBy: req.body?.expected_catered_by ?? null
  }));

exports.recordSlipPrint = drWorkflowAction(async (req) => {
  await dispatchBatchService.assertCanActOnOrder({
    orderId: req.params.id,
    user: req.user,
    expectedUpdatedAt: req.body?.expected_updated_at || null,
    expectedCateredBy: req.body?.expected_catered_by ?? null
  });
  const actor = resolveActor(req.user);
  const now = new Date().toISOString();
  if (await hasColumn('orders', 'slip_printed_at')) {
    await db.prepare(`
      UPDATE orders
         SET slip_printed_by = ?, slip_printed_by_name = ?, slip_printed_at = ?,
             slip_print_count = COALESCE(slip_print_count, 0) + 1
       WHERE id = ?
    `).run(actor.id, actor.name, now, req.params.id);
  }
  await logEvent({
    orderId: req.params.id,
    eventType: 'DISPATCH_SLIP_PRINTED',
    actorId: actor.id,
    actorName: actor.name,
    notes: `Delivery address slip printed by ${actor.name}.`
  });
  return { printed_by_name: actor.name, printed_at: now };
});

exports.saveOrderCompliance = drWorkflowAction((req) =>
  dispatchBatchService.saveOrderCustomerCompliance({
    orderId: req.params.id,
    user: req.user,
    tin: req.body?.tin,
    ltoLicenseNumber: req.body?.lto_license_number,
    expectedUpdatedAt: req.body?.expected_updated_at || null,
    expectedCateredBy: req.body?.expected_catered_by ?? null
  }));

/**
 * GET /api/dispatch/zoho-quota
 * Read-only daily Zoho API call counter (from sync_state — 0 Zoho calls),
 * restricted strictly to Admin and Aaron Dispatch (dispatch@getmeds.ph).
 */
exports.getZohoQuotaUsage = async (req, res, next) => {
  try {
    const role = String(req.user?.role || '').toLowerCase();
    const email = String(req.user?.email || '').trim().toLowerCase();
    if (role !== 'admin' && email !== 'dispatch@getmeds.ph') {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'API usage monitor is restricted to Admin and Aaron Dispatch.' }
      });
    }
    const snapshot = await zohoQuotaGuard.getUsageSnapshot();
    res.json({ success: true, data: snapshot });
  } catch (err) {
    next(err);
  }
};

/**
 * Two-way cancel confirmation (Dispatch <-> MedRep).
 *
 * POST /api/dispatch/orders/:id/cancel-request { reason, needs_refund? }
 *   Dispatch asks to cancel an active order; alerts the MedRep so they can
 *   confirm or decline.
 */
exports.requestCancel = async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'A reason is required to request cancellation.' } });
    }
    if (reason.length > 500) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'The reason is too long (500 characters at most).' } });
    }
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (cancelRequestService.TERMINAL_STATUSES.includes(order.status)) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_TERMINAL', message: `Order is already "${order.status}".` } });
    }

    const existing = await cancelRequestService.latestCancelRequest(order);
    if (existing?.side === 'dispatch') {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_REQUESTED', message: 'Cancellation was already requested by Dispatch and is waiting on the MedRep.' } });
    }
    if (existing?.side === 'medrep') {
      return res.status(409).json({ success: false, error: { code: 'MEDREP_REQUESTED', message: 'MedRep already requested cancellation — confirm it directly instead.' } });
    }

    const needsRefund = req.body?.needs_refund === true;
    const actor = await resolveActor(req.user, 'dispatch');
    await logEvent({
      orderId: order.id,
      eventType: 'DISPATCH_CANCEL_REQUESTED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      notes: `Dispatch requested cancellation: ${reason}`,
      metadata: { reason, needs_refund: needsRefund, initiated_by: 'dispatch' },
    });

    await tellOrderPeople(
      order,
      `Dispatch (${actor.name}) requested to cancel ${order.getmeds_order_id}: ${reason}. Open the order to confirm or keep it active.`,
      'DISPATCH_CANCEL_REQUESTED'
    );

    const cancel_request = await cancelRequestService.latestCancelRequest(order);
    res.json({
      success: true,
      data: {
        id: order.id,
        cancel_request,
        message: `${order.getmeds_order_id}: cancellation request sent to MedRep for confirmation.`,
      },
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/dispatch/orders/:id/cancel-confirm { reason?, needs_refund? }
 *   Dispatch confirms a MedRep-initiated cancellation (or Admin/Management confirms).
 */
exports.confirmCancel = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (cancelRequestService.TERMINAL_STATUSES.includes(order.status)) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_TERMINAL', message: `Order is already "${order.status}".` } });
    }

    const existing = await cancelRequestService.latestCancelRequest(order);
    const role = String(req.user?.role || '').toLowerCase();
    if (!existing && !['admin', 'management'].includes(role)) {
      return res.status(409).json({
        success: false,
        error: { code: 'NO_CANCEL_REQUEST', message: 'No pending MedRep cancellation request on this order. Use Cancel Request first.' }
      });
    }
    if (existing?.side === 'dispatch' && !['admin', 'management'].includes(role)) {
      return res.status(409).json({
        success: false,
        error: { code: 'WAITING_MEDREP', message: 'Waiting for the MedRep to confirm Dispatch’s cancel request.' }
      });
    }

    const reason = String(req.body?.reason || existing?.reason || 'Cancelled by Dispatch').trim();
    const needsRefund = req.body?.needs_refund !== undefined ? req.body.needs_refund === true : Boolean(existing?.needs_refund);
    const actor = await resolveActor(req.user, 'dispatch');

    await cancelRequestService.executeCancelOrder({ order, actor, reason, needsRefund });

    await tellOrderPeople(
      order,
      `Order ${order.getmeds_order_id} cancellation confirmed by Dispatch (${actor.name}): ${reason}.`,
      'ORDER_CANCELLED'
    );

    res.json({
      success: true,
      data: {
        id: order.id,
        status: 'cancelled',
        cancel_request: null,
        message: `${order.getmeds_order_id} is now cancelled.`,
      },
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/dispatch/orders/:id/cancel-decline { reason? }
 *   Dispatch declines a MedRep cancel request (or withdraws Dispatch's own request).
 */
exports.declineCancel = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    const existing = await cancelRequestService.latestCancelRequest(order);
    if (!existing) {
      return res.status(409).json({ success: false, error: { code: 'NO_CANCEL_REQUEST', message: 'There is no pending cancel request on this order.' } });
    }

    const note = String(req.body?.reason || '').trim();
    const actor = await resolveActor(req.user, 'dispatch');
    const isWithdraw = existing.side === 'dispatch';
    await logEvent({
      orderId: order.id,
      eventType: 'CANCEL_REQUEST_DECLINED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      notes: isWithdraw
        ? `Dispatch (${actor.name}) withdrew cancellation request.${note ? ` ${note}` : ''}`
        : `Dispatch (${actor.name}) kept order active (declined cancellation).${note ? ` ${note}` : ''}`,
      metadata: { declined_side: existing.side, reason: note || null },
    });

    await tellOrderPeople(
      order,
      isWithdraw
        ? `Order ${order.getmeds_order_id}: Dispatch withdrew its cancel request — order remains active.`
        : `Order ${order.getmeds_order_id}: Dispatch kept the order active and did not cancel it.${note ? ` (${note})` : ''}`,
      'CANCEL_REQUEST_DECLINED'
    );

    res.json({
      success: true,
      data: {
        id: order.id,
        cancel_request: null,
        message: isWithdraw ? `${order.getmeds_order_id}: cancel request withdrawn.` : `${order.getmeds_order_id}: cancel request declined — order kept active.`,
      },
    });
  } catch (err) { next(err); }
};
