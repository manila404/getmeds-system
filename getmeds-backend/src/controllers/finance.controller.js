const db = require('../db/database');
const { loadScope, scopeSql } = require('../services/orderScopeService');
const stateMachine = require('../workflow/stateMachine');
const { setOrderStatus } = require('../services/orderStatusService');
const { logEvent, resolveActor } = require('../services/auditService');
const { notify, getUserIdsByRole } = require('../services/notificationService');
const { markVerifiedWithOrder } = require('./paymentProof.controller');
const { normalizeOrigin, originSql, importedSql } = require('../services/orderOrigin');
const { STAGE_GROUPS, statusesForStage, ACTIONABLE } = require('../services/financeStages');
const zoho = require('../integrations/zoho');
// Sep 14, 2026: GETMEDS_WORKFLOW_V2 (Dispatch works in this app) adds two
// ticks to Verify, and Verify's Zoho call now honours the same dry-run and
// test-customer switches every other write to Zoho does.
const { isWorkflowV2Enabled } = require('../services/workflowFlags');
const { zohoWriteMode } = require('../services/zohoWriteGuard');
const { returnToFinanceIfHeld } = require('../services/financeHoldService');
const { hasColumn } = require('../services/schemaColumns');
// Sep 22, 2026: split-invoicing orders — a second, independent Verify
// action per entity. See services/orderSplitService.js.
const { getSplitsForOrder } = require('../services/orderSplitService');

// Sep 19, 2026: same tiny helper as LiveZohoAdapter.js/MockZohoAdapter.js's
// own manilaTodayDateString — a fixed +8h offset (no DST in the Philippines),
// not worth a shared module for three lines. Used only to default
// getMyConfirmations' date range to "today" when neither end is given.
function manilaTodayDateString(now = new Date()) {
  const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
  return new Date(now.getTime() + MANILA_OFFSET_MS).toISOString().slice(0, 10);
}


// ─── Finance visibility (read-only) ────────────────────────────────────────
//
// Finance verification happens IN ZOHO, not in this app. The real workflow
// is: MedRep submits an order here -> it syncs to Zoho as a Sales Order ->
// Finance confirms the Sales Order in Zoho -> Finance converts it to an
// Invoice in Zoho -> Finance records the Customer Payment in Zoho. Every one
// of those Zoho-side actions calls back to POST /api/webhooks/zoho (see
// webhook.controller.js), which is what actually advances the order's
// status here. This controller no longer writes order/payment status — it
// only reads what the webhooks already wrote, so Finance staff can see
// where each order stands without leaving this app. (The previous
// verify-payment / sync-payment actions that pushed status from this app
// TO Zoho have been retired — Zoho is the system of record for this part
// of the flow now.)

// Orders currently waiting on a Zoho-side finance action: Sales Order
// confirmed but not yet invoiced ('ready_for_draft_invoice'), invoiced in Zoho
// but not yet issued to the customer ('ready_for_invoice_sent'), or issued and
// awaiting payment ('ready_for_dispatch').
//
// Sep 1, 2026: 'ready_for_dispatch' added with the new status. An order stays in
// this queue until the payment is recorded, which is the point Finance's
// involvement actually ends — issuing the invoice is a step along the way,
// not the finish line.
/**
 * The row shape this page renders: the order, who it is for, who raised it,
 * and the latest proof of payment aggregated so a row appears exactly once.
 *
 * Sep 12, 2026: pulled out of getQueue because two queries now need it --
 * the paged list, and the short "needs your confirmation" panel above it.
 * Callers append their own WHERE / ORDER BY / LIMIT. Two copies of a SELECT
 * this long is two places for the columns the page reads to drift apart.
 */
const QUEUE_ROW_SELECT = `
  SELECT o.*, c.name as customer_name, c.contact_number,
         u.name as medrep_name, u.email as medrep_email,
         p.status as payment_status, p.payment_reference, p.amount as payment_amount,
         -- Sep 19, 2026: "add dates when it was confirmed and sync to Zoho" —
         -- neither date lives on orders itself, only in the audit trail, so
         -- both are pulled from order_events the same way dispatch.controller.js
         -- already does for its own "finance confirmed" column.
         --
         -- fc.finance_confirmed_at: the FINANCE_VERIFIED event Finance's own
         -- Confirm button logs (finance.controller.js's verifyOrder below) —
         -- null until this order actually has been confirmed.
         --
         -- zs.zoho_synced_at: the STATUS_CHANGE hop to 'so_created', logged in
         -- the same transaction as the Sales Order create call (orders.
         -- controller.js's submit()) whether or not that call succeeded — so
         -- it only means "synced" when read alongside o.zoho_so_id, which is
         -- null unless the create actually went through.
         fc.finance_confirmed_at, fc.finance_confirmed_by,
         zs.zoho_synced_at,
         -- Sep 19, 2026: "the finance will see the resubmit in [their] queue"
         -- — a MedRep resubmitting a held/exception order already required a
         -- reason (orders.controller.js's resubmit); it just never surfaced
         -- anywhere on this row, only buried in the order's own trail. Two
         -- event types can put an order back here: RETURNED_TO_FINANCE (a
         -- Finance hold specifically, financeHoldService.js) and
         -- ORDER_RESUBMITTED landing at this exact status (a Management
         -- hold/exception the MedRep resolved). Either way rsub.resubmit_note
         -- already reads as a full sentence ("Re-submitted by X: reason") —
         -- nothing here reformats it.
         rsub.resubmitted_at, rsub.resubmit_note,
         -- Sep 4, 2026: the proof of payment rides along, so a row at
         -- ready_for_finance_verified can show it beside the Verify button
         -- without a second request per row. NULL simply means none was
         -- attached — a proof is optional, and Finance decides either way.
         --
         -- Sep 5, 2026: payment_proofs can now hold more than one row per
         -- order (it went from a single UNIQUE-order_id slot to a typed,
         -- multi-row attachment table — see paymentProof.controller.js).
         -- A plain LEFT JOIN here would duplicate the order row once per
         -- matching payment_proof, which is wrong for a queue that must
         -- list each order exactly once. The subquery below aggregates
         -- 'payment_proof'-type rows per order FIRST, then joins once, so
         -- the columns below carry the SAME NAMES and the SAME MEANING
         -- (the most recently uploaded proof) that FinanceQueuePage.jsx
         -- already reads — that page needed no changes for this.
         pp.pending_count as payment_proof_pending_count,
         pp.latest_status as payment_proof_status,
         pp.latest_uploaded_at as payment_proof_uploaded_at,
         pp.latest_file_name as payment_proof_file_name,
         pp.latest_content_type as payment_proof_content_type,
         pp.latest_uploaded_by_name as payment_proof_uploaded_by_name,
         -- Sep 22, 2026: split-invoicing orders — the row-level Confirm/Hold
         -- buttons below only ever touch the PRIMARY entity's verification.
         -- Without a hint here, Finance can confirm the primary straight from
         -- the row and never learn a second entity (order_split_sales_orders)
         -- is still sitting pending — the order then silently never reaches
         -- ready_for_draft_invoice, because that transition waits for every
         -- entity. See orderSplitService.js / finance.controller.js's
         -- verifySplitAccount, which is the only place that entity gets
         -- verified (inside the OrderDetailsModal, not this row).
         sso.split_count, sso.split_pending_count, sso.split_entities,
         -- Oct 1, 2026: per-row origin indicator so the table can badge
         -- Zoho-imported rows when the source filter is set to "All".
         (${importedSql('o')}) AS is_zoho_import
  FROM orders o
  LEFT JOIN customers c ON o.customer_id = c.id
  LEFT JOIN users u ON o.medrep_id = u.id
  LEFT JOIN payments p ON o.id = p.order_id
  LEFT JOIN (
    SELECT
      proofs.order_id,
      COUNT(*) FILTER (WHERE proofs.status = 'pending') AS pending_count,
      (ARRAY_AGG(proofs.status ORDER BY proofs.uploaded_at DESC))[1] AS latest_status,
      (ARRAY_AGG(proofs.uploaded_at ORDER BY proofs.uploaded_at DESC))[1] AS latest_uploaded_at,
      (ARRAY_AGG(proofs.file_name ORDER BY proofs.uploaded_at DESC))[1] AS latest_file_name,
      (ARRAY_AGG(proofs.content_type ORDER BY proofs.uploaded_at DESC))[1] AS latest_content_type,
      (ARRAY_AGG(ppu2.name ORDER BY proofs.uploaded_at DESC))[1] AS latest_uploaded_by_name
    FROM payment_proofs proofs
    LEFT JOIN users ppu2 ON proofs.uploaded_by = ppu2.id
    WHERE proofs.file_type = 'payment_proof'
    GROUP BY proofs.order_id
  ) pp ON pp.order_id = o.id
  LEFT JOIN LATERAL (
    SELECT fe.created_at AS finance_confirmed_at, fe.actor_name AS finance_confirmed_by
      FROM order_events fe
     WHERE fe.order_id = o.id AND fe.event_type = 'FINANCE_VERIFIED'
     ORDER BY fe.id DESC LIMIT 1
  ) fc ON TRUE
  LEFT JOIN LATERAL (
    SELECT rs.created_at AS resubmitted_at, rs.notes AS resubmit_note
      FROM order_events rs
     WHERE rs.order_id = o.id
       AND (rs.event_type = 'RETURNED_TO_FINANCE'
            OR (rs.event_type = 'ORDER_RESUBMITTED' AND rs.new_status = 'ready_for_finance_verified'))
     ORDER BY rs.id DESC LIMIT 1
  ) rsub ON TRUE
  LEFT JOIN LATERAL (
    SELECT se.created_at AS zoho_synced_at
      FROM order_events se
     WHERE se.order_id = o.id AND se.event_type = 'STATUS_CHANGE' AND se.new_status = 'so_created'
     ORDER BY se.id DESC LIMIT 1
  ) zs ON TRUE
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS split_count,
           COUNT(*) FILTER (WHERE s.payment_status = 'pending') AS split_pending_count,
           STRING_AGG(s.invoicing_from, ', ' ORDER BY s.invoicing_from) AS split_entities
      FROM order_split_sales_orders s
     WHERE s.order_id = o.id AND COALESCE(s.zoho_so_status, '') NOT IN ('cancelled', 'deleted')
  ) sso ON TRUE
`;

exports.getQueue = async (req, res, next) => {
  try {
    // Sep 11, 2026 (Phase C): narrowed to the viewer's divisions.
    //
    // This queue is open to `management` as well as its own role, so without
    // this a division-scoped manager would see every order in it — the same
    // leak the orders list has, on a page nobody thinks of as an orders list.
    // loadScope returns full scope for Finance and Dispatch users themselves, so their queue is
    // unchanged.
    const scope = await loadScope(req.user);
    const { sql: scopeClause, params: scopeParams } = scopeSql(scope, 'o');
    // Oct 3, 2026: drafts cancelled by Management are left out of every count and
    // list on this page (they are not Finance's, and not a Zoho void).
    const scopeAnd = (scopeClause ? ` AND ${scopeClause}` : '') + ' AND o.draft_cancelled_at IS NULL';

    /**
     * Sep 12, 2026: imported Zoho orders are separated from orders raised
     * here, and this queue defaults to the latter.
     *
     * The import brought historical Sales Orders in carrying real statuses,
     * four of which this queue selects on — so Finance opened the page to 138
     * imported orders and the 4 they were meant to act on. Nothing was broken;
     * the actionable work was simply buried at a ratio of roughly 35 to 1.
     *
     * They are separated rather than excluded. An imported order can still be
     * the one someone is asking about, and a queue that silently drops rows is
     * worse than one that is crowded. `origin=zoho` returns them, `origin=all`
     * returns both, and the counts below are computed over the WHOLE queue so
     * the page can show what is on the other tab without fetching it.
     */
    const origin = normalizeOrigin(req.query.origin);
    const originClause = originSql(origin, 'o');
    const originAnd = originClause ? ` AND ${originClause}` : '';

    /**
     * Sep 12, 2026: this stopped being a queue of four statuses and became
     * Finance's view of every order, at every stage.
     *
     * Finance and the MedRep need the same picture -- an order does not stop
     * existing because it is not currently Finance's to act on, and the four
     * statuses this used to select meant an order was invisible here right up
     * until the moment it needed confirming, then invisible again afterwards.
     * What Finance can DO is unchanged and still narrow: verify, and nothing
     * else. Seeing is not acting.
     *
     * `stage` filters to one of financeStages.js's groups; absent or
     * unrecognised means no filter, matching how `origin` treats a value it
     * does not know. The chips are rendered from those same groups, so an
     * unknown stage can only arrive from a hand-edited URL, and showing
     * everything there reads better than an empty page that looks broken.
     */
    const stage = statusesForStage(req.query.stage).length
      ? String(req.query.stage).trim().toLowerCase()
      : null;
    const stageStatuses = stage ? statusesForStage(stage) : [];
    const stageAnd = stage ? ' AND o.status = ANY(?)' : '';
    const stageParams = stage ? [stageStatuses] : [];

    /**
     * Sep 19, 2026: "why does the system only show 9 when [Zoho] shows a
     * total of 20" — it wasn't a bug, the two were never the same number
     * (Zoho's report counts invoices raised org-wide today; this queue's
     * counts are an all-time total, GetMeds-origin only). The actual fix
     * asked for is a way to narrow THIS queue to a day, so it can mean
     * "how many reached this stage today" instead of "how many ever have."
     *
     * Filtered on o.updated_at, not created_at: an order raised last week
     * that was only confirmed or completed today should count as today's
     * activity, and created_at would miss it entirely — most orders don't
     * finish the same day they start. Same day-boundary convention as
     * management.controller.js's date_from/date_to.
     */
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const rawDateFrom = req.query.date_from ? String(req.query.date_from).trim() : null;
    const rawDateTo = req.query.date_to ? String(req.query.date_to).trim() : null;
    const dateFrom = DATE_RE.test(rawDateFrom || '') ? rawDateFrom : null;
    const dateTo = DATE_RE.test(rawDateTo || '') ? rawDateTo : null;
    const dateParts = [];
    const dateParams = [];
    if (dateFrom) { dateParts.push('o.updated_at >= ?'); dateParams.push(`${dateFrom}T00:00:00.000Z`); }
    if (dateTo) { dateParts.push('o.updated_at <= ?'); dateParams.push(`${dateTo}T23:59:59.999Z`); }
    const dateAnd = dateParts.length ? ` AND ${dateParts.join(' AND ')}` : '';

    // Oct 1, 2026: text search — order ID, customer name, MedRep name.
    // Applied to the orders list only; card counts are not narrowed by search
    // so the stage cards stay stable while the user is typing.
    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const searchAnd = rawSearch
      ? ` AND (o.getmeds_order_id ILIKE ? OR c.name ILIKE ? OR u.name ILIKE ?)`
      : '';
    const searchLike = rawSearch ? `%${rawSearch}%` : null;
    const searchParams = rawSearch ? [searchLike, searchLike, searchLike] : [];

    /**
     * Paginated, and not optionally: widening to every status put 60,948
     * imported orders behind the Zoho tab. The previous version had no LIMIT
     * because four statuses could only ever match a few hundred rows.
     *
     * Sep 19, 2026: default bumped 20 -> 25 — "always paginate tables into
     * 25 entry," now the same page size as My Confirmations and the Reports
     * tab, so a page number means the same thing everywhere on this screen.
     */
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const maxLimit = stage === 'actionable' && origin === 'getmeds' ? 250 : 100;
    const limit = Math.min(maxLimit, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const offset = (page - 1) * limit;
    /**
     * The three reads below are independent, so they are issued together.
     *
     * Sequentially they cost three round trips to a database in another AWS
     * region -- about a second on the Zoho tab, on the screen Finance keeps
     * open all day. The work itself is cheap (58ms + 140ms + 139ms); the
     * latency was the bill.
     */
    const ordersQuery = db.prepare(`${QUEUE_ROW_SELECT}
      WHERE 1 = 1${scopeAnd}${originAnd}${stageAnd}${dateAnd}${searchAnd}
      -- Newest first. The old queue sorted oldest-first because it held only
      -- work waiting to be done and the oldest was the most overdue; this list
      -- is now mostly finished orders, where the useful end is the recent one.
      --
      -- created_at, not COALESCE(submitted_at, created_at): the COALESCE is
      -- not indexable, so it seq-scanned and sorted all 60,948 imported orders
      -- on every page of the Zoho tab. This matches the MedRep list's ordering
      -- as well, which is the point of the exercise.
      ORDER BY o.created_at DESC
      LIMIT ? OFFSET ?
    `).all(...scopeParams, ...stageParams, ...dateParams, ...searchParams, limit, offset);

    /**
     * Tab sizes: scope-limited and stage-limited, but deliberately NOT
     * origin-limited — that last part is what lets each tab state the other's
     * size without fetching it.
     *
     * Sep 12, 2026: the stage filter was missing here, so on a stage page the
     * tabs counted every order in scope at ANY stage while the list beneath
     * them counted one stage. The result was "Raised in GetMeds (1)" sitting
     * directly above a list headed "Raised in GetMeds (0)" — two true numbers
     * describing different things, which reads as the page being broken.
     *
     * On the dashboard `stage` is null, so this is unfiltered exactly as
     * before and the tabs still mean "everything on that side".
     */
    const countsQuery = db.prepare(`
      SELECT
        COUNT(*) FILTER (WHERE ${importedSql('o')})       AS zoho,
        COUNT(*) FILTER (WHERE NOT (${importedSql('o')})) AS getmeds,
        COUNT(*)                                          AS total
      FROM orders o
      WHERE 1 = 1${scopeAnd}${stageAnd}${dateAnd}
    `)
      // One array argument, not spread: db/pg.js's flatten() unwraps a lone
      // array into the parameter list, so a bare `.get(stageStatuses)` would
      // send the first status as $1. Bites only when scopeParams is empty,
      // which is every unscoped user.
      .get([...scopeParams, ...stageParams, ...dateParams]);

    /**
     * Per-stage counts for the cards and the filter chips.
     *
     * Within the chosen origin but ACROSS every stage, so selecting one card
     * does not zero the others -- a filtered view whose own navigation
     * collapses as you use it is unusable.
     *
     * One pass with FILTER rather than a query per group: six round trips to
     * count six buckets of the same rows is six chances for them to disagree.
     */
    const stageCols = STAGE_GROUPS.map(
      (g) => `COUNT(*) FILTER (WHERE o.status = ANY(?)) AS ${g.key}`
    ).join(', ');
    const stageQuery = db.prepare(`
      SELECT
        ${stageCols},
        COUNT(*) AS total
      FROM orders o
      WHERE 1 = 1${scopeAnd}${originAnd}${dateAnd}
    `).get(...STAGE_GROUPS.map((g) => g.statuses), ...scopeParams, ...dateParams);

    /**
     * The handful of orders actually waiting on Finance, newest first.
     *
     * Sep 12, 2026. Deliberately NOT a slice of the list above:
     *
     *   - it ignores the `stage` filter, so the work does not vanish the
     *     moment someone clicks "Completed" to check something
     *   - it ignores the page, so it is still there on page 40
     *
     * It does follow the origin tab, because that is the one distinction that
     * changes what counts as work: an imported Zoho order sitting at
     * ready_for_finance_verified is a historical record, not a thing to do.
     *
     * Five, because it is a prompt rather than a worklist -- the card above it
     * carries the real number, and the list itself is one click away.
     */
    const recentQuery = db.prepare(`${QUEUE_ROW_SELECT}
      WHERE o.status = ANY(?)${scopeAnd}${originAnd}
      ORDER BY o.created_at DESC
      LIMIT 5
    `)
      // Passed as ONE array argument rather than spread: db/pg.js's flatten()
      // unwraps a single array argument into the parameter list, so
      // `.all(ACTIONABLE)` would send the status string as $1 instead of the
      // array ANY() needs. It only misfires when scopeParams is empty --
      // which is every Finance user, since they are not division-scoped.
      .all([ACTIONABLE, ...scopeParams]);

    // Oct 1, 2026: global Zoho sync indicator for the page header.
    const zohoSyncQuery = db.prepare(`
      SELECT MAX(created_at) AS zoho_synced_at
      FROM order_events
      WHERE event_type = 'STATUS_CHANGE' AND new_status = 'so_created'
    `).get();

    const [orders, counts, stageRow, recent] = await Promise.all([
      ordersQuery,
      countsQuery,
      stageQuery,
      recentQuery,
    ]);

    const stats = {};
    for (const g of STAGE_GROUPS) stats[g.key] = Number(stageRow?.[g.key] || 0);

    // What the CURRENT filter matches, which is what the pager counts.
    const filtered = stage ? stats[stage] || 0 : Number(stageRow?.total || 0);

    res.json({
      success: true,
      data: {
        orders,
        recent,
        origin,
        stage: stage || null,
        date_from: dateFrom,
        date_to: dateTo,
        counts: {
          getmeds: Number(counts?.getmeds || 0),
          zoho: Number(counts?.zoho || 0),
          total: Number(counts?.total || 0),
        },
        stats,
        // Sep 14, 2026: tells the page to draw the two ticks beside Confirm —
        // under GETMEDS_WORKFLOW_V2 Dispatch invoices straight after it.
        workflow_v2: isWorkflowV2Enabled(),
        zoho_synced_at: zohoSyncQuery?.zoho_synced_at || null,
        pagination: {
          page,
          limit,
          total: filtered,
          pages: Math.max(1, Math.ceil(filtered / limit)),
        },
      },
    });
  } catch (err) { next(err); }
};

/**
 * GET /api/finance/my-confirmations — "each finance can see their approved/
 * verified SO, filter it one day (today) and can select dates."
 *
 * Sep 19, 2026. Deliberately personal and deliberately narrow: this answers
 * "what did I confirm, and when" for the signed-in Finance user — not a
 * roll-up across every Finance user (that's Zoho's own "Sales by
 * Salesperson" report, a different tool for a different question — see
 * getQueue's date_from/date_to above for the queue-side half of this fix).
 *
 * Reads the FINANCE_VERIFIED trail verifyAccount below already writes, by
 * actor_id — no new tracking. A hold (FINANCE_REJECTED) never appears here;
 * this is confirmations only, the same event getQueue's own
 * finance_confirmed_at/finance_confirmed_by columns already read.
 */
exports.getMyConfirmations = async (req, res, next) => {
  try {
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const today = manilaTodayDateString();
    const rawFrom = req.query.date_from ? String(req.query.date_from).trim() : '';
    const rawTo = req.query.date_to ? String(req.query.date_to).trim() : '';
    const dateFrom = DATE_RE.test(rawFrom) ? rawFrom : today;
    const dateTo = DATE_RE.test(rawTo) ? rawTo : today;

    // Sep 19, 2026: "always paginate tables into 25 entry" — 25 rows per
    // page, same default as every other list on this page. The summary
    // (count + total amount) is a SEPARATE aggregate over the whole date
    // range, not the current page — narrowing to page 2 must not make the
    // "Confirmed" tile at the top look like only 25 orders happened.
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const offset = (page - 1) * limit;
    const fromIso = `${dateFrom}T00:00:00.000Z`;
    const toIso = `${dateTo}T23:59:59.999Z`;

    const [rows, summaryRow] = await Promise.all([
      // One row per order (some orders have multiple FINANCE_VERIFIED events
      // when they are held and re-confirmed). Exclude cancelled/deleted orders
      // that were voided in Zoho after Finance confirmed them.
      db
        .prepare(
          `SELECT o.id, o.getmeds_order_id, o.status, o.total_amount,
                  o.zoho_so_number, o.zoho_invoice_number,
                  c.name AS customer_name,
                  MAX(fe.created_at) AS confirmed_at
             FROM order_events fe
             JOIN orders o ON o.id = fe.order_id
             LEFT JOIN customers c ON c.id = o.customer_id
            WHERE fe.event_type = 'FINANCE_VERIFIED'
              AND fe.actor_id = ?
              AND fe.created_at >= ? AND fe.created_at <= ?
              AND o.status NOT IN ('cancelled', 'deleted')
            GROUP BY o.id, o.getmeds_order_id, o.status, o.total_amount,
                     o.zoho_so_number, o.zoho_invoice_number, c.name
            ORDER BY MAX(fe.created_at) DESC
            LIMIT ? OFFSET ?`
        )
        .all(req.user.id, fromIso, toIso, limit, offset),
      // Summary counts distinct orders, not events. Voided orders are excluded.
      db
        .prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(total_amount), 0) AS total_amount
             FROM (
               SELECT DISTINCT o.id, o.total_amount
                 FROM order_events fe
                 JOIN orders o ON o.id = fe.order_id
                WHERE fe.event_type = 'FINANCE_VERIFIED'
                  AND fe.actor_id = ?
                  AND fe.created_at >= ? AND fe.created_at <= ?
                  AND o.status NOT IN ('cancelled', 'deleted')
             ) sub`
        )
        .get(req.user.id, fromIso, toIso),
    ]);

    const count = Number(summaryRow?.n || 0);

    res.json({
      success: true,
      data: {
        orders: rows,
        date_from: dateFrom,
        date_to: dateTo,
        summary: { count, totalAmount: Number(summaryRow?.total_amount || 0) },
        pagination: { page, limit, total: count, pages: Math.max(1, Math.ceil(count / limit)) },
      },
    });
  } catch (err) { next(err); }
};

/**
 * GET /api/finance/reports/sales-by-salesperson — "create a report tab so
 * the finance can see these details."
 *
 * Sep 19, 2026. NOT a reproduction of Zoho's own "Sales by Salesperson"
 * report — that one is built from Zoho Books' Invoices and Credit Notes,
 * neither of which this app tracks as its own record (only a
 * zoho_invoice_number string reference on the order). This is the
 * equivalent report built from what this app actually has: order count and
 * order total, grouped by `orders.salesperson` (the same free-text field
 * Zoho's own report groups by — see schema.pg.sql's note on why that string
 * is not always uniformly formatted).
 *
 * Filtered on created_at (when the order was raised), same convention as
 * ManagementDashboardPage's own date_from/date_to — this answers "how much
 * business came in during this window," unlike getQueue's date filter
 * above, which deliberately uses updated_at to answer "how many reached a
 * stage in this window."
 *
 * Defaults to origin=all (unlike the queue's origin=getmeds default): Zoho's
 * own report is org-wide, so the closest comparison starts from every order
 * this app knows about, imported history included, rather than only what
 * was raised here.
 */
exports.getSalesBySalesperson = async (req, res, next) => {
  try {
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const today = manilaTodayDateString();
    const rawFrom = req.query.date_from ? String(req.query.date_from).trim() : '';
    const rawTo = req.query.date_to ? String(req.query.date_to).trim() : '';
    const dateFrom = DATE_RE.test(rawFrom) ? rawFrom : today;
    const dateTo = DATE_RE.test(rawTo) ? rawTo : today;

    const origin = normalizeOrigin(req.query.origin || 'all');
    const originClause = originSql(origin, 'o');
    const originAnd = originClause ? ` AND ${originClause}` : '';

    // Division-scoped managers see only their own — same scoping every other
    // Finance-router read applies. Finance/admin are unscoped and see all.
    const scope = await loadScope(req.user);
    const { sql: scopeClause, params: scopeParams } = scopeSql(scope, 'o');
    const scopeAnd = scopeClause ? ` AND ${scopeClause}` : '';

    // Sep 19, 2026: "always paginate tables into 25 entry." Paginates the
    // GROUPED rows (salespersons), 25 per page — the Total row below is a
    // separate, ungrouped aggregate over the WHOLE filtered set, so it stays
    // the grand total on every page rather than only summing whichever 25
    // salespersons happen to be showing.
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const offset = (page - 1) * limit;
    const fromIso = `${dateFrom}T00:00:00.000Z`;
    const toIso = `${dateTo}T23:59:59.999Z`;
    const where = `WHERE o.created_at >= ? AND o.created_at <= ?${originAnd}${scopeAnd}`;

    const [rows, totalRow, groupCountRow] = await Promise.all([
      db
        .prepare(
          `SELECT COALESCE(NULLIF(TRIM(o.salesperson), ''), 'Unassigned') AS name,
                  COUNT(*) AS order_count,
                  COALESCE(SUM(o.total_amount), 0) AS order_total
             FROM orders o
            ${where}
            GROUP BY 1
            ORDER BY order_total DESC
            LIMIT ? OFFSET ?`
        )
        .all(fromIso, toIso, ...scopeParams, limit, offset),
      db
        .prepare(
          `SELECT COUNT(*) AS order_count, COALESCE(SUM(o.total_amount), 0) AS order_total
             FROM orders o
            ${where}`
        )
        .get(fromIso, toIso, ...scopeParams),
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM (
             SELECT 1 FROM orders o ${where} GROUP BY COALESCE(NULLIF(TRIM(o.salesperson), ''), 'Unassigned')
           ) g`
        )
        .get(fromIso, toIso, ...scopeParams),
    ]);

    const total = {
      order_count: Number(totalRow?.order_count || 0),
      order_total: Number(totalRow?.order_total || 0),
    };
    const groupCount = Number(groupCountRow?.n || 0);

    res.json({
      success: true,
      data: {
        rows,
        total,
        date_from: dateFrom,
        date_to: dateTo,
        origin,
        pagination: { page, limit, total: groupCount, pages: Math.max(1, Math.ceil(groupCount / limit)) },
      },
    });
  } catch (err) { next(err); }
};

/**
 * GET /api/finance/sales-summary — high-level totals for the current month and
 * today, with a daily breakdown for the trend chart.
 *
 * Sep 30, 2026. Source of truth is FINANCE_VERIFIED events — the moment Finance
 * confirmed the order. Imported (ZOHO-) orders are excluded: they were confirmed
 * in Zoho, not in this app, so including them would mix two different numbers.
 *
 * All date arithmetic uses Manila time (UTC+8, no DST).
 */
exports.getSalesSummary = async (req, res, next) => {
  try {
    const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
    const manilaDateStr = new Date(Date.now() + MANILA_OFFSET_MS).toISOString().slice(0, 10);
    const monthStartStr = manilaDateStr.slice(0, 8) + '01';

    // Accept optional date_from / date_to (YYYY-MM-DD PHT); default to current month → today.
    const rawFrom = req.query.date_from ? String(req.query.date_from) : monthStartStr;
    const rawTo   = req.query.date_to   ? String(req.query.date_to)   : manilaDateStr;

    const fromUtc    = new Date(rawFrom + 'T00:00:00+08:00').toISOString();
    const toUtc      = new Date(rawTo   + 'T23:59:59.999+08:00').toISOString();
    const todayFromUtc = new Date(manilaDateStr + 'T00:00:00+08:00').toISOString();
    const todayToUtc   = new Date(manilaDateStr + 'T23:59:59.999+08:00').toISOString();

    const BASE = `FROM order_events fe
                   JOIN orders o ON o.id = fe.order_id
                  WHERE fe.event_type = 'FINANCE_VERIFIED'
                    AND NOT (${importedSql('o')})
                    AND o.status NOT IN ('cancelled', 'deleted')`;

    // Wrap each aggregate in a DISTINCT ON (o.id) subquery so that orders
    // confirmed multiple times (hold → re-confirm) are counted only once.
    const distinctBase = (extraWhere = '') => `
      SELECT COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS total
      FROM (
        SELECT DISTINCT ON (o.id) o.id, o.total_amount
        ${BASE} ${extraWhere}
        ORDER BY o.id, fe.created_at DESC
      ) sub`;

    const [forecastRow, actualRow, todayRow, dailyRows] = await Promise.all([
      // Forecast: Finance-verified in range (confirmed but delivery not required yet)
      db.prepare(distinctBase('AND fe.created_at >= ? AND fe.created_at <= ?'))
        .get(fromUtc, toUtc),
      // Actual sales: Finance-verified in range AND order is completed (paid + shipped)
      db.prepare(distinctBase("AND fe.created_at >= ? AND fe.created_at <= ? AND o.status = 'completed'"))
        .get(fromUtc, toUtc),
      // Today always refers to the current Manila day, independent of the range filter.
      db.prepare(distinctBase('AND fe.created_at >= ? AND fe.created_at <= ?'))
        .get(todayFromUtc, todayToUtc),
      // Daily breakdown over the selected range (for trend charts).
      db.prepare(
        `SELECT TO_CHAR((fe.created_at::timestamptz) AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD') AS day,
                COALESCE(SUM(o.total_amount), 0) AS total,
                COUNT(*) AS count
         ${BASE}
           AND fe.created_at >= ? AND fe.created_at <= ?
         GROUP BY TO_CHAR((fe.created_at::timestamptz) AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD')
         ORDER BY day`
      ).all(fromUtc, toUtc),
    ]);

    res.json({
      success: true,
      data: {
        range:    { from: rawFrom, to: rawTo },
        forecast: { total: Number(forecastRow?.total || 0), count: Number(forecastRow?.count || 0) },
        actual:   { total: Number(actualRow?.total   || 0), count: Number(actualRow?.count   || 0) },
        today:    { date: manilaDateStr, total: Number(todayRow?.total || 0), count: Number(todayRow?.count || 0) },
        daily:    (dailyRows || []).map(r => ({ day: r.day, total: Number(r.total), count: Number(r.count) })),
      },
    });
  } catch (err) { next(err); }
};

/**
 * Pull a held order back for another look.
 *
 * Sep 12, 2026. Finance can put an order on hold; until now only the MedRep
 * could get it back, by attaching or correcting something (see
 * services/financeHoldService.js). That left the obvious case with no route:
 * Finance holds an order, sorts the account out themselves — rings the
 * customer, finds the payment already posted, decides the balance is fine —
 * and then has to ask the rep to touch the order so it reappears on their own
 * queue. Every one of those is a person working around the software.
 *
 * Narrow in the same way the automatic return is: only a hold that Finance
 * applied. A picking-and-packing hold is the warehouse's, and pulling it into
 * the Finance queue would drag the order backwards through the pipeline.
 *
 * A reason is required. A hold was recorded with one, and an order that
 * silently reappears in the queue with no account of why is worse than one
 * that never left it.
 */
exports.reopenForVerification = async (req, res, next) => {
  try {
    const { reason } = req.body || {};
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Say why this is going back for verification — it goes on the order timeline.'
        }
      });
    }

    const order = await db
      .prepare(
        `SELECT o.*, c.name AS customer_name, u.id AS medrep_user_id
           FROM orders o
           LEFT JOIN customers c ON o.customer_id = c.id
           LEFT JOIN users u ON o.medrep_id = u.id
          WHERE o.id = ?`
      )
      .get(req.params.id);

    if (!order) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    }

    if (order.status !== 'on_hold') {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NOT_ON_HOLD',
          message: `This order is at "${order.status}", not on hold. There is nothing to reopen.`
        }
      });
    }

    const actor = await resolveActor(req);
    const reopened = await returnToFinanceIfHeld(order, actor, {
      reason: `Reopened by Finance: ${String(reason).trim()}`
    });

    // returnToFinanceIfHeld declines a hold somebody else applied. Said
    // plainly rather than reported as a generic failure, because the fix is to
    // talk to whoever put it on hold, not to try again.
    if (!reopened) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NOT_A_FINANCE_HOLD',
          message:
            'This hold was not applied by Finance, so it is not yours to lift. ' +
            'The order timeline says who put it on hold and why.'
        }
      });
    }

    const updated = await db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id);
    res.json({ success: true, data: { status: updated.status, reopened: true } });
  } catch (err) {
    next(err);
  }
};

// Payment details for a specific order — populated by the Zoho webhook once
// Finance records the Customer Payment in Zoho, not by any action in here.
exports.getPayment = async (req, res, next) => {
  try {
    const payment = await db.prepare(`
      SELECT p.*, u.name as verified_by_name, o.getmeds_order_id, o.total_amount, o.customer_type,
             o.zoho_so_number, o.zoho_invoice_number
      FROM payments p
      LEFT JOIN users u ON p.verified_by = u.id
      LEFT JOIN orders o ON p.order_id = o.id
      WHERE p.order_id = ?
    `).get(req.params.id);
    if (!payment) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'No payment record found for this order' } });
    res.json({ success: true, data: { payment } });
  } catch (err) { next(err); }
};

// ─── FINANCE ACCOUNT VERIFICATION (Sep 1, 2026) ───────────────────────────────
//
// The one stage in the whole flow that Zoho cannot report, because nothing in
// Zoho represents it. Before an invoice is raised, Finance checks the
// customer's account — overdue balance, account problems — in Zoho Books, and
// decides. That is a human judgement, so it is recorded by this action rather
// than by a webhook, and the trail names the person who made it.
//
// Deliberately NOT a hard gate. This app cannot stop anyone raising an invoice
// directly in Zoho, so if an invoice appears while an order is still awaiting
// verification, the reconcile moves it along anyway and says so (see
// services/zohoReconcileService.js). Blocking here would only produce orders
// stuck in this app while Zoho carried on without them.
exports.verifyAccount = async (req, res, next) => {
  try {
    const { approved, reason, pricesChecked, proofChecked, evidence_attachment_ids } = req.body || {};
    // Nov 27, 2026: what the hold says needs fixing (services/holdItems.js).
    const holdItems = approved === false ? require('../services/holdItems').cleanHoldItems((req.body || {}).hold_items) : [];
    if (typeof approved !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'approved must be true (verify) or false (reject).' }
      });
    }
    // Sep 14, 2026: under GETMEDS_WORKFLOW_V2 Dispatch raises the invoice from
    // this app straight after this step, so this is the one place anybody
    // checks the price and the proof of payment first. The ticks are the
    // record that somebody did. A hold needs none — nothing is released.
    const v2 = isWorkflowV2Enabled();
    if (approved && v2 && (pricesChecked !== true || proofChecked !== true)) {
      return res.status(400).json({
        success: false,
        error: { code: 'CHECKS_REQUIRED', message: 'Tick both checks before confirming — the prices, and the proof of payment.' }
      });
    }
    // A rejection without a reason is useless to whoever picks the order up
    // next — that reason is the entire output of this step.
    if (!approved && !String(reason || '').trim()) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'A reason is required when rejecting — it is what the next person acts on.' }
      });
    }

    const order = await db.prepare(`
      SELECT o.*, c.name as customer_name, c.zoho_contact_id as customer_zoho_contact_id, u.id as medrep_user_id
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      WHERE o.id = ?
    `).get(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    }

    if (order.status !== 'ready_for_finance_verified') {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NOT_AWAITING_VERIFICATION',
          message: `This order is at "${order.status}", not awaiting finance verification.`
        }
      });
    }

    // Oct 15, 2026: screenshots Finance attached to explain a hold (attached first, through the
    // normal attachment upload). Only ones that belong to THIS order count; at most 5.
    let holdEvidence = [];
    if (approved === false && Array.isArray(evidence_attachment_ids) && evidence_attachment_ids.length) {
      const ids = evidence_attachment_ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0).slice(0, 5);
      if (ids.length) {
        holdEvidence = await db
          .prepare('SELECT id, file_name FROM payment_proofs WHERE order_id = ? AND id = ANY(?)')
          .all(order.id, [ids]);
      }
    }

    // Oct 12, 2026: nothing to verify against. An order whose Sales Order never reached Zoho (its
    // customer was not registered yet, or the sync failed) was cleared to invoice anyway, then
    // showed up with Dispatch with no SO to work from (GM-20261012-0031). Holding or rejecting is
    // still allowed; clearing it is not, until the Sales Order exists. Split orders count as in
    // Zoho when any of their entities has one.
    if (approved && !order.zoho_so_id) {
      const splitSo = await db
        .prepare("SELECT COUNT(*) AS n FROM order_split_sales_orders WHERE order_id = ? AND zoho_so_id IS NOT NULL AND COALESCE(zoho_so_status, '') NOT IN ('cancelled', 'deleted')")
        .get(order.id);
      if (!(Number(splitSo?.n) > 0)) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'NO_ZOHO_SO',
            message: 'This order has no Sales Order in Zoho yet, so it cannot be verified. It is waiting to sync (its customer was not in Zoho yet, or the sync failed). Ask Management to press Retry Zoho Sync on the order, then verify it.'
          }
        });
      }
    }

    // Sep 22, 2026: a split-invoicing order (see services/orderSplitService.js)
    // needs EVERY entity verified — this one and each order_split_sales_orders
    // row — before the order itself is cleared to invoice. Checked before
    // deciding the target status: approving this half while a sibling split
    // is still pending records the decision (primary_finance_verified_at,
    // the Zoho confirm below, the proof) but does NOT move the order past
    // ready_for_finance_verified yet — verifySplitAccount does that instead,
    // the moment it finds every row already verified. An order with no
    // splits at all (still the overwhelming default) is never held back by
    // any of this: pendingSplits is always empty for it.
    const { rows: splits } = await getSplitsForOrder(order.id);
    const pendingSplits = splits.filter((s) => s.payment_status !== 'verified');
    const heldForSiblingSplit = approved && pendingSplits.length > 0;

    const target = approved ? (heldForSiblingSplit ? order.status : 'ready_for_draft_invoice') : 'on_hold';
    if (target !== order.status && !stateMachine.canTransition(order.status, target)) {
      return res.status(409).json({
        success: false,
        error: { code: 'INVALID_TRANSITION', message: `Cannot move from ${order.status} to ${target}` }
      });
    }

    const actor = await resolveActor(req.user, 'finance');
    const now = new Date().toISOString();
    let newStatus = order.status;
    // Sep 5, 2026: markVerifiedWithOrder now returns an ARRAY — an order can
    // carry more than one pending proof of payment (unusual, but possible:
    // two slips for a split payment, or a rejected one plus its
    // replacement uploaded again before this decision). Empty array is the
    // normal case, same as the old `null`.
    let verifiedProofs = [];

    await db.transaction(async () => {
      if (target !== order.status) {
        const moved = await setOrderStatus(order.id, order.status, target, now);
        newStatus = moved.status;
      }

      if (!approved) {
        await db.prepare('UPDATE orders SET exception_reason = ?, updated_at = ? WHERE id = ?')
          .run(String(reason).trim(), now, order.id);
      }

      // Sep 22, 2026: primary_finance_verified_at — see this column's own
      // note in schema.pg.sql. Set on approval (even while held for a
      // sibling split — this IS that half being done), cleared on reject
      // in case an earlier approval is being reversed.
      if (await hasColumn('orders', 'primary_finance_verified_at')) {
        await db.prepare('UPDATE orders SET primary_finance_verified_at = ? WHERE id = ?')
          .run(approved ? now : null, order.id);
      }

      // Sep 4, 2026: the proof of payment is approved BY this decision, in
      // this transaction — not by a second click somewhere else. Finance looks
      // at the slip and the customer's Zoho Books account together and answers
      // once, so the proof's status and the order's can never disagree.
      //
      // Only on approval. Holding an order does NOT reject its proof: the hold
      // may be an account problem entirely unrelated to the slip, and marking
      // a perfectly good receipt rejected would send the MedRep chasing the
      // wrong thing. Rejecting a proof is its own action — see
      // paymentProof.controller.js's reject.
      //
      // Returns [] when nothing was pending, which is the normal case: a
      // proof is optional and most orders will not have one.
      if (approved) {
        verifiedProofs = await markVerifiedWithOrder(order.id, actor.id, now);
      }

      const proofNames = verifiedProofs.map((p) => p.file_name).filter(Boolean);
      const proofNote = verifiedProofs.length
        ? ` Proof of payment${verifiedProofs.length > 1 ? 's' : ''}${proofNames.length ? ` (${proofNames.join(', ')})` : ''} verified with it.`
        : '';

      await logEvent({
        orderId: order.id,
        eventType: approved ? 'FINANCE_VERIFIED' : 'FINANCE_REJECTED',
        oldStatus: order.status,
        newStatus,
        actorId: actor.id,
        actorName: actor.name,
        notes: approved
          ? heldForSiblingSplit
            ? `Customer account verified in Zoho Books.${proofNote} Still awaiting verification of ` +
              `${pendingSplits.map((s) => s.invoicing_from).join(', ')} before this order is cleared to invoice.`
            : `Customer account verified in Zoho Books — cleared to invoice.${proofNote}${reason ? ` ${String(reason).trim()}` : ''}`
          : `Rejected by Finance: ${String(reason).trim()}`,
        metadata: {
          approved,
          reason: reason ? String(reason).trim() : null,
          ...(holdItems.length ? { hold_items: holdItems } : {}),
          // Recorded so the trail says what evidence was on the order at the
          // moment of the decision — including that there was none, which is
          // the point of a soft gate.
          ...(holdEvidence.length ? { evidence: holdEvidence.map((e) => ({ id: e.id, file_name: e.file_name })) } : {}),
          paymentProofVerified: verifiedProofs.length > 0,
          paymentProofPaths: verifiedProofs.map((p) => p.storage_path),
          ...(approved && v2 ? { pricesChecked: true, proofChecked: true } : {})
        }
      });

      const watchers = await getUserIdsByRole('management');
      await notify({
        orderId: order.id,
        recipientIds: Array.from(new Set([order.medrep_user_id, ...watchers].filter(Boolean))),
        message: approved
          ? heldForSiblingSplit
            ? `Order ${order.getmeds_order_id}: ${order.invoicing_from} account verified — still waiting on ${pendingSplits.map((s) => s.invoicing_from).join(', ')} before it's cleared to invoice.`
            : `Order ${order.getmeds_order_id} passed finance verification — ready to invoice.`
          : `Order ${order.getmeds_order_id} was put on hold by Finance: ${String(reason).trim()}` +
            (holdEvidence.length ? ` (${holdEvidence.length} screenshot${holdEvidence.length === 1 ? '' : 's'} attached as proof)` : ''),
        eventType: approved ? 'FINANCE_VERIFIED' : 'FINANCE_REJECTED',
        orderData: { ...order, status: newStatus }
      });
    })();

    /**
     * Sep 12, 2026: the verification is what confirms the Sales Order in Zoho.
     *
     * Every Sales Order this app creates starts as a DRAFT, and a draft is
     * invisible to the rest of Zoho's pipeline — it cannot be invoiced or
     * packed. Until now a person confirmed each one by hand in Zoho Books and
     * this app waited to be told, which made Finance's verification a
     * record-keeping act that released nothing, while the step that actually
     * released the order happened in another system with no link between the
     * two. An order nobody remembered to confirm just sat there.
     *
     * OUTSIDE the transaction above, and deliberately:
     *
     *   - the verification is already committed, so Zoho being unreachable
     *     cannot undo a decision a person has made. Finance is never blocked
     *     by Zoho being down.
     *   - a failure is recorded on the order and retried, exactly as a failed
     *     order creation already is (zohoRetryService).
     *
     * Sep 14, 2026: that last point was not so. zohoRetryService retries a
     * CREATE, and would have made a second Sales Order for an order that
     * already has one — it now refuses (see processOne). Nothing retries a
     * failed confirmation on its own: with GETMEDS_WORKFLOW_V2 on, Dispatch's
     * Create invoice finishes it; otherwise it is confirmed in Zoho Books.
     *
     * Only on approval, and only for an order that has a Sales Order to
     * confirm — a held order has nothing to release, and an order whose sync
     * failed has no Zoho id yet.
     *
     * Sep 14, 2026: and only when the safety switches allow it — the same
     * ZOHO_DRY_RUN and ZOHO_TEST_CUSTOMER_IDS every other Zoho write honours
     * (services/zohoWriteGuard.js). In a dry run the Sales Order id is a
     * DRYRUN- stand-in, and sending that to the real org is exactly the
     * request dry run promises never to make.
     */
    let zohoConfirm = null;
    const guard = approved && order.zoho_so_id ? zohoWriteMode(order.customer_zoho_contact_id) : null;
    if (guard && guard.mode === 'dry-run') {
      zohoConfirm = { ok: true, alreadyConfirmed: false, dryRun: true };
      await db.prepare("UPDATE orders SET zoho_so_status = 'confirmed' WHERE id = ?").run(order.id);
      await logEvent({
        orderId: order.id,
        eventType: 'ZOHO_SO_CONFIRMED',
        oldStatus: newStatus,
        newStatus,
        actorId: actor.id,
        actorName: actor.name,
        notes: `Sales Order ${order.zoho_so_number || order.zoho_so_id} treated as confirmed — dry run, Zoho not contacted.`,
        metadata: { zohoSalesOrderId: order.zoho_so_id, dryRun: true }
      });
    } else if (guard && guard.mode === 'blocked') {
      // The verification stands; the switch only keeps this write away from a
      // customer outside the test list. Not a failure, so nothing is marked
      // failed for someone to chase.
      zohoConfirm = { ok: false, skipped: true, error: guard.message };
      await logEvent({
        orderId: order.id,
        eventType: 'ZOHO_SYNC_SKIPPED',
        oldStatus: newStatus,
        newStatus,
        actorId: actor.id,
        actorName: actor.name,
        notes: `Verified here; the Sales Order was not confirmed in Zoho — ${guard.message}`,
        metadata: { zohoSalesOrderId: order.zoho_so_id, reason: guard.code }
      });
    } else if (approved && order.zoho_so_id) {
      try {
        const result = await zoho.confirmSalesOrder(order.zoho_so_id);
        zohoConfirm = { ok: true, alreadyConfirmed: Boolean(result?.alreadyConfirmed) };

        await db
          .prepare("UPDATE orders SET zoho_so_status = 'confirmed' WHERE id = ?")
          .run(order.id);

        await logEvent({
          orderId: order.id,
          eventType: 'ZOHO_SO_CONFIRMED',
          oldStatus: newStatus,
          newStatus,
          actorId: actor.id,
          actorName: actor.name,
          notes: result?.alreadyConfirmed
            ? `Sales Order ${order.zoho_so_number || order.zoho_so_id} was already confirmed in Zoho.`
            : `Sales Order ${order.zoho_so_number || order.zoho_so_id} confirmed in Zoho by this verification.`,
          metadata: { zohoSalesOrderId: order.zoho_so_id, alreadyConfirmed: Boolean(result?.alreadyConfirmed) }
        });
      } catch (err) {
        zohoConfirm = { ok: false, error: err.message };

        // Recorded on the order rather than thrown: the verification stands.
        await db
          .prepare("UPDATE orders SET zoho_sync_status = 'failed' WHERE id = ?")
          .run(order.id);

        await logEvent({
          orderId: order.id,
          eventType: 'ZOHO_SYNC_FAILED',
          oldStatus: newStatus,
          newStatus,
          actorId: actor.id,
          actorName: actor.name,
          notes:
            `Verified here, but the Sales Order could not be confirmed in Zoho: ${err.message} ` +
            (v2
              ? "The order is cleared to invoice; Dispatch's Create invoice will confirm it, or confirm it in Zoho Books."
              : 'The order is cleared to invoice; confirm it in Zoho Books.'),
          metadata: { zohoSalesOrderId: order.zoho_so_id, error: err.message }
        });

        console.error('[FINANCE_VERIFY] Zoho confirm failed:', err.message);
      }
    }

    res.json({
      success: true,
      data: {
        status: newStatus,
        approved,
        paymentProofVerified: verifiedProofs.length > 0,
        // null when there was nothing to confirm; { ok } otherwise, so the
        // screen can distinguish "confirmed in Zoho" from "verified here, Zoho
        // still to catch up".
        zohoConfirmed: zohoConfirm
      }
    });
  } catch (err) { next(err); }
};

/**
 * Sep 22, 2026: verifyAccount's counterpart for a split-invoicing order's
 * SECOND entity — see services/orderSplitService.js. Two separate legal
 * entities, two separate bank accounts, so the customer pays each invoice
 * separately and Finance verifies each independently. Confirms THIS split's
 * own Sales Order in Zoho on approval; the order's own status only advances
 * past ready_for_finance_verified once every entity — the primary
 * (orders.primary_finance_verified_at) and every split row — is verified,
 * whichever one finishes last.
 *
 * POST /api/finance/orders/:id/splits/:splitId/verify
 */
exports.verifySplitAccount = async (req, res, next) => {
  try {
    const { approved, reason } = req.body || {};
    const holdItems = approved === false ? require('../services/holdItems').cleanHoldItems((req.body || {}).hold_items) : [];
    if (typeof approved !== 'boolean') {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'approved must be true (verify) or false (reject).' }
      });
    }
    if (!approved && !String(reason || '').trim()) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'A reason is required when rejecting — it is what the next person acts on.' }
      });
    }

    const order = await db.prepare(`
      SELECT o.*, c.name as customer_name, c.zoho_contact_id as customer_zoho_contact_id FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.id = ?
    `).get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    const split = await db.prepare('SELECT * FROM order_split_sales_orders WHERE id = ? AND order_id = ?').get(req.params.splitId, order.id);
    if (!split) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Split Sales Order not found on this order' } });
    // Dec 21, 2026: a split whose Sales Order was voided (its lines moved to the main one) is not verified.
    if (['cancelled', 'deleted'].includes(String(split.zoho_so_status || ''))) {
      return res.status(409).json({ success: false, error: { code: 'SPLIT_VOIDED', message: `${split.zoho_so_number || 'This Sales Order'} was voided — nothing to verify for ${split.invoicing_from}.` } });
    }

    if (order.status !== 'ready_for_finance_verified') {
      return res.status(409).json({
        success: false,
        error: { code: 'NOT_AWAITING_VERIFICATION', message: `This order is at "${order.status}", not awaiting finance verification.` }
      });
    }
    if (split.payment_status !== 'pending') {
      return res.status(409).json({
        success: false,
        error: { code: 'ALREADY_DECIDED', message: `${split.invoicing_from}'s account was already ${split.payment_status}.` }
      });
    }

    const actor = await resolveActor(req.user, 'finance');
    const now = new Date().toISOString();

    await db.prepare(`
      UPDATE order_split_sales_orders SET payment_status = ?, payment_verified_by = ?, payment_verified_at = ?, updated_at = ? WHERE id = ?
    `).run(approved ? 'verified' : 'rejected', actor.id, now, now, split.id);

    await logEvent({
      orderId: order.id,
      eventType: approved ? 'FINANCE_VERIFIED' : 'FINANCE_REJECTED',
      actorId: actor.id,
      actorName: actor.name,
      notes: approved
        ? `[${split.invoicing_from}] Customer account verified in Zoho Books.`
        : `[${split.invoicing_from}] Rejected by Finance: ${String(reason).trim()}`,
      metadata: { approved, reason: reason ? String(reason).trim() : null, invoicingFrom: split.invoicing_from, splitId: split.id, ...(holdItems.length ? { hold_items: holdItems } : {}) }
    });

    // A rejection on EITHER entity holds the whole order — it's one
    // physical shipment behind both Sales Orders, so there is nothing to
    // release piecemeal. Same target/notes shape as verifyAccount's own
    // reject path.
    if (!approved) {
      let heldStatus = order.status;
      await db.transaction(async () => {
        const moved = await setOrderStatus(order.id, order.status, 'on_hold', now);
        heldStatus = moved.status;
        if (moved.changed) {
          await db.prepare('UPDATE orders SET exception_reason = ?, updated_at = ? WHERE id = ?')
            .run(`${split.invoicing_from}: ${String(reason).trim()}`, now, order.id);
        }
      })();

      // Sep 22, 2026: setOrderStatus refuses silently rather than throwing
      // (see orderStatusService.js) — a race where the order moved off
      // ready_for_finance_verified between this handler's own check above
      // and here must not report "on_hold" when nothing actually changed.
      if (heldStatus === 'on_hold') {
        const watchers = await getUserIdsByRole('management');
        await notify({
          orderId: order.id,
          recipientIds: Array.from(new Set([order.medrep_id, ...watchers].filter(Boolean))),
          message: `Order ${order.getmeds_order_id} was put on hold by Finance — ${split.invoicing_from}: ${String(reason).trim()}`,
          eventType: 'FINANCE_REJECTED',
          orderData: order
        });
      }

      return res.json({ success: true, data: { status: heldStatus, approved: false } });
    }

    // Approved: confirm THIS split's own Sales Order in Zoho — same
    // dry-run/test-customer guard verifyAccount's own confirm uses.
    let zohoConfirm = null;
    const guard = split.zoho_so_id ? zohoWriteMode(order.customer_zoho_contact_id) : null;
    if (guard && guard.mode === 'dry-run') {
      zohoConfirm = { ok: true, dryRun: true };
      await db.prepare("UPDATE order_split_sales_orders SET zoho_so_status = 'confirmed', updated_at = ? WHERE id = ?").run(now, split.id);
    } else if (guard && guard.mode === 'blocked') {
      zohoConfirm = { ok: false, skipped: true, error: guard.message };
    } else if (split.zoho_so_id) {
      try {
        const result = await zoho.confirmSalesOrder(split.zoho_so_id);
        zohoConfirm = { ok: true, alreadyConfirmed: Boolean(result?.alreadyConfirmed) };
        await db.prepare("UPDATE order_split_sales_orders SET zoho_so_status = 'confirmed', updated_at = ? WHERE id = ?").run(now, split.id);
      } catch (err) {
        zohoConfirm = { ok: false, error: err.message };
        await db.prepare("UPDATE order_split_sales_orders SET zoho_sync_status = 'failed', zoho_sync_error = ?, updated_at = ? WHERE id = ?").run(err.message, now, split.id);
        console.error('[FINANCE_VERIFY_SPLIT] Zoho confirm failed:', err.message);
      }
    }

    // Sep 22, 2026: the moment EVERY entity is verified — this split, every
    // OTHER split, and the primary (orders.primary_finance_verified_at) —
    // is the moment the order itself is finally cleared to invoice. Could
    // be this call, could have already happened on the primary's or a
    // third entity's own verify; whichever runs last is the one that
    // actually moves the order.
    const freshOrder = await db.prepare('SELECT status, primary_finance_verified_at FROM orders WHERE id = ?').get(order.id);
    const { rows: allSplits } = await getSplitsForOrder(order.id);
    const stillPending = allSplits.filter((s) => s.payment_status !== 'verified');
    let newStatus = freshOrder.status;

    if (freshOrder.status === 'ready_for_finance_verified' && freshOrder.primary_finance_verified_at && stillPending.length === 0) {
      const target = 'ready_for_draft_invoice';
      if (stateMachine.canTransition(freshOrder.status, target)) {
        const moved = await setOrderStatus(order.id, freshOrder.status, target, now);
        newStatus = moved.status;
        await logEvent({
          orderId: order.id,
          eventType: 'FINANCE_VERIFIED',
          oldStatus: 'ready_for_finance_verified',
          newStatus,
          actorId: actor.id,
          actorName: actor.name,
          notes: `Every entity on this order is now verified (primary + ${allSplits.map((s) => s.invoicing_from).join(', ')}) — cleared to invoice.`
        });
        const watchers = await getUserIdsByRole('management');
        await notify({
          orderId: order.id,
          recipientIds: Array.from(new Set([order.medrep_id, ...watchers].filter(Boolean))),
          message: `Order ${order.getmeds_order_id} passed finance verification on every entity — ready to invoice.`,
          eventType: 'FINANCE_VERIFIED',
          orderData: { ...order, status: newStatus }
        });
      }
    }

    res.json({
      success: true,
      data: { status: newStatus, approved: true, invoicingFrom: split.invoicing_from, zohoConfirmed: zohoConfirm, awaitingOtherEntities: stillPending.map((s) => s.invoicing_from) }
    });
  } catch (err) { next(err); }
};

/**
 * POST /api/finance/orders/:id/unverify — Oct 1, 2026.
 *
 * The undo action for a Finance confirmation. Reverts an order from
 * ready_for_draft_invoice back to ready_for_finance_verified provided the
 * confirmation happened within the last 90 seconds. After that window the
 * order may have been acted on in Zoho, so the reversal is refused.
 *
 * Note: this does NOT undo the Zoho Sales Order confirmation. If Zoho was
 * already updated, Finance should un-confirm it in Zoho Books manually.
 */
exports.unverifyAccount = async (req, res, next) => {
  try {
    const order = await db.prepare(
      'SELECT o.*, c.name AS customer_name FROM orders o LEFT JOIN customers c ON o.customer_id = c.id WHERE o.id = ?'
    ).get(req.params.id);

    if (!order) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    }

    if (order.status !== 'ready_for_draft_invoice') {
      return res.status(409).json({
        success: false,
        error: {
          code: 'CANNOT_UNDO',
          message: `This order is at "${order.status}" — it has moved past the Finance-confirmed stage and cannot be undone here.`
        }
      });
    }

    // Only allow undo within 90 seconds of the confirmation event.
    const event = await db.prepare(
      `SELECT created_at FROM order_events WHERE order_id = ? AND event_type = 'FINANCE_VERIFIED' ORDER BY id DESC LIMIT 1`
    ).get(order.id);

    if (!event) {
      return res.status(409).json({
        success: false,
        error: { code: 'CANNOT_UNDO', message: 'No confirmation event found for this order.' }
      });
    }

    const ageMs = Date.now() - new Date(event.created_at).getTime();
    if (ageMs > 90_000) {
      return res.status(409).json({
        success: false,
        error: { code: 'UNDO_WINDOW_EXPIRED', message: 'The undo window (90 seconds) has passed for this confirmation.' }
      });
    }

    const actor = await resolveActor(req.user, 'finance');
    const now = new Date().toISOString();

    await db.transaction(async () => {
      await db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?')
        .run('ready_for_finance_verified', now, order.id);
      if (await hasColumn('orders', 'primary_finance_verified_at')) {
        await db.prepare('UPDATE orders SET primary_finance_verified_at = NULL WHERE id = ?').run(order.id);
      }
      await logEvent({
        orderId: order.id,
        eventType: 'FINANCE_VERIFICATION_UNDONE',
        oldStatus: 'ready_for_draft_invoice',
        newStatus: 'ready_for_finance_verified',
        actorId: actor.id,
        actorName: actor.name,
        notes: `Finance confirmation undone by ${actor.name} — order returned to awaiting verification.`
      });
    });

    res.json({ success: true, data: { reverted: true, status: 'ready_for_finance_verified' } });
  } catch (err) { next(err); }
};
