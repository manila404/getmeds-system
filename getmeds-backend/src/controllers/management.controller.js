const db = require('../db/database');
const { loadScope, scopeSql } = require('../services/orderScopeService');
const { logEvent, resolveActor } = require('../services/auditService');
const { classifyOrder } = require('../services/orderClassificationService');
const { hasColumn } = require('../services/schemaColumns');
// Sep 21, 2026: Team Lead's view of this same dashboard — person-scoped
// (their assigned MedReps) rather than division-scoped. See
// services/teamScopeService.js. Both branches feed the exact same
// scopeClause/scopeParams pair everything below already consumes.
const { teamScopeSql, teamMedrepIds, teamGroups } = require('../services/teamScopeService');

// Oct 6, 2026: the My Team tab the viewer picked (see teamScopeService.teamGroups), or null for All.
const teamGroupOf = (req) => {
  const g = typeof req.query.team_group === 'string' ? req.query.team_group.trim() : '';
  return g && g.length <= 120 ? g : null;
};

/** The names on this Team Lead's team, for the dashboard's "what am I seeing" line. */
async function teamMemberNames(teamLeadUserId) {
  const ids = await teamMedrepIds(teamLeadUserId);
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(', ');
  const rows = await db.prepare(`SELECT name FROM users WHERE id IN (${placeholders}) ORDER BY name`).all(...ids);
  return rows.map((r) => r.name);
}

/**
 * Sep 11, 2026: every KPI on this dashboard counts only what the viewer is
 * allowed to see.
 *
 * Scoping the orders LIST and not this would be worse than not scoping at
 * all: a manager restricted to B2B would see "60,866 total orders" over a
 * table holding 9,941, and the obvious conclusion is that the table is broken.
 * Numbers a person cannot drill into are not a smaller leak than rows — they
 * are the same leak, harder to notice.
 */
/**
 * Sep 24, 2026: the status groups behind each dashboard KPI, defined ONCE and
 * returned to the browser (`status_groups`) so a card's count and the table
 * it click-throughs to can never drift apart — the count and the filter are
 * literally the same list.
 *
 * pending_payment used to include 'ready_for_dispatch', which
 * ready_dispatch also counts, so one order showed up in two cards and the
 * cards could not be added up. Each status now belongs to exactly one card.
 */
const STATUS_GROUPS = {
  pending_payment: ['ready_for_draft_invoice', 'ready_for_invoice_sent'],
  ready_dispatch: ['ready_for_dispatch', 'picking_packing'],
  in_transit: ['dispatched', 'tracking_shared'],
  completed: ['completed'],
  // 'deleted' counted alongside 'cancelled' (Sep 1, 2026) so an order whose
  // Sales Order was removed in Zoho still shows up somewhere on the dashboard.
  exceptions: ['on_hold', 'exception', 'cancelled', 'deleted']
};
const inList = (statuses) => `status IN (${statuses.map((s) => `'${s}'`).join(',')})`;

// Orders imported from Zoho carry Zoho's own (often years-old) creation date
// but were adopted into this app only recently — see zohoOrderImportService.
// They are history, not current operations, so the dashboard separates them.
const IMPORTED = "getmeds_order_id LIKE 'ZOHO-%'";
const NATIVE = "getmeds_order_id NOT LIKE 'ZOHO-%'";
const SOURCES = ['native', 'imported', 'all'];

/** Not-finished statuses an order can sit in and go quiet. */
const STALE_EXCLUDED = ['draft', 'completed', 'cancelled', 'deleted'];
const STALE_HOURS_DEFAULT = 48;

exports.getSummary = async (req, res, next) => {
  try {
    const isTeamLead = req.user.role === 'team_lead';
    // 'all' stays the API default so every existing caller and test keeps its
    // meaning; the dashboard asks for 'native' explicitly.
    const source = SOURCES.includes(req.query.source) ? req.query.source : 'all';
    const sourceClause = source === 'native' ? NATIVE : source === 'imported' ? IMPORTED : '';
    // Sep 21, 2026: same {sql, params} shape either way — everything below
    // this point has no idea, and needs no idea, which kind of scope produced
    // scopeClause/scopeParams. See teamScopeService.js for why a Team Lead's
    // rule (their assigned MedReps) is a different shape than a manager's
    // (their divisions) and gets its own function rather than a branch inside
    // orderScopeService.
    const scope = isTeamLead ? null : await loadScope(req.user);
    const { sql: scopeClause, params: scopeParams } = isTeamLead
      ? await teamScopeSql(req.user.id, 'orders', teamGroupOf(req))
      : scopeSql(scope, 'orders');

    // Compose each query's own WHERE with the viewer's scope. Returns the SQL
    // and the params in the right order, because getting those out of step is
    // how a scoped query silently becomes an unscoped one.
    const scoped = (where = '', params = []) => {
      const parts = [];
      if (where) parts.push(`(${where})`);
      // Oct 3, 2026: drafts cancelled by Management do not count anywhere here.
      parts.push('draft_cancelled_at IS NULL');
      if (sourceClause) parts.push(sourceClause);
      if (scopeClause) parts.push(scopeClause);
      const clause = parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
      return { clause, params: [...params, ...(scopeClause ? scopeParams : [])] };
    };

    const countWhere = async (where = '', params = []) => {
      const { clause, params: p } = scoped(where, params);
      return (await db.prepare(`SELECT COUNT(*) as c FROM orders${clause}`).get(...p)).c;
    };

    // Orders by status
    const byStatus = scoped();
    const statusRows = await db
      .prepare(`SELECT status, COUNT(*) as count FROM orders${byStatus.clause} GROUP BY status`)
      .all(...byStatus.params);
    const orders_by_status = {};
    for (const row of statusRows) orders_by_status[row.status] = row.count;

    const total_orders = await countWhere();
    // Sep 1, 2026: invoice_drafted/invoice_sent counted here too. Both are
    // orders Finance is still carrying — invoiced in Zoho but not yet paid —
    // and they are already in the Finance queue, so leaving them out made
    // this KPI disagree with the queue it is meant to summarise.
    const pending_payment_count = await countWhere(inList(STATUS_GROUPS.pending_payment));
    const ready_dispatch_count = await countWhere(inList(STATUS_GROUPS.ready_dispatch));
    const dispatched_count = await countWhere(inList(STATUS_GROUPS.in_transit));
    const completed_count = await countWhere(inList(STATUS_GROUPS.completed));
    const exception_count = await countWhere(inList(STATUS_GROUPS.exceptions));

    const today = new Date().toISOString().slice(0, 10);
    const orders_today = await countWhere('DATE(created_at) = ?', [today]);

    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const orders_this_week = await countWhere('DATE(created_at) >= ?', [weekAgo]);

    // Sep 24, 2026: processing time, rebuilt. It used to average
    // (updated_at - submitted_at) over every completed/dispatched order,
    // which read "25,004.7h" (~2.85 years): 59,400 of the 59,763 orders in
    // that pool were imported from Zoho, stamped with Zoho's original
    // creation date (as far back as 2021) but an import-time updated_at.
    // Two changes:
    //   1. NATIVE orders only, always — an imported order has no real
    //      "submitted to done" span in this app, whatever the source toggle
    //      says. (Toggled to 'imported', this is therefore empty → N/A.)
    //   2. Reported as a MEDIAN alongside the mean: a few very slow orders
    //      drag a mean far above what a typical order experiences. On live
    //      data: mean 22.5h, median 2.9h, 90th percentile 93.2h.
    // The end point stays updated_at ("last touched"). A completion-EVENT end
    // point was tried and rejected: the dispatch/complete events on native
    // orders are largely Zoho-date backfills clamped to the Sales Order's
    // creation, which collapses every span to ~0h and is less truthful than
    // the imperfect updated_at. Labelled "Submit → last update" in the UI.
    const proc = scoped(`${NATIVE} AND status IN ('completed', 'dispatched', 'tracking_shared') AND submitted_at IS NOT NULL`);
    const procRow = await db
      .prepare(
        `SELECT COUNT(*)::int AS n, AVG(hrs) AS avg_hours,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY hrs) AS median_hours
           FROM (
             SELECT GREATEST(EXTRACT(EPOCH FROM (orders.updated_at::timestamptz - orders.submitted_at::timestamptz)) / 3600.0, 0) AS hrs
               FROM orders${proc.clause}
           ) t`
      )
      .get(...proc.params);
    const round1 = (v) => (v == null ? null : Math.round(Number(v) * 10) / 10);
    const avg_processing_time_hours = round1(procRow.avg_hours);
    const median_processing_time_hours = round1(procRow.median_hours);
    const processing_sample_size = procRow.n || 0;

    // Sep 24, 2026: "Action Needed" — the counts an admin should see before
    // anything else, each a click-through to the page/filter that resolves it.
    // Every count goes through the same scope as the KPIs above.
    const staleHours = STALE_HOURS_DEFAULT;
    const staleCutoff = new Date(Date.now() - staleHours * 60 * 60 * 1000).toISOString();
    const action_needed = {
      pending_approvals: await countWhere("status = 'pending_management_approval'"),
      holds: await countWhere("status IN ('on_hold','exception')"),
      stale_orders: await countWhere(
        `${NATIVE} AND status NOT IN (${STALE_EXCLUDED.map((s) => `'${s}'`).join(',')}) AND updated_at < ?`,
        [staleCutoff]
      ),
      stale_hours: staleHours,
      // Not division-scoped data, and their pages are admin/management only —
      // a Team Lead gets neither.
      failed_syncs: null,
      pending_customers: null
    };
    // Sep 24, 2026: both are Admin's now. Management's sidebar no longer links
    // to Zoho Sync Health or Pending Customers, so a tile pointing at either
    // would send them to a page their menu doesn't offer.
    if (req.user.role === 'admin') {
      action_needed.failed_syncs = (
        await db.prepare("SELECT COUNT(*) as c FROM zoho_sync_queue WHERE status = 'failed_permanent'").get()
      ).c;
      action_needed.pending_customers = (
        await db.prepare("SELECT COUNT(*) as c FROM customers WHERE zoho_sync_status IN ('pending','failed')").get()
      ).c;
    }

    // Sep 21, 2026: a Team Lead's "what am I looking at" is their team's
    // names, not a division list — same purpose as the block below, different
    // shape of scope.
    const scopeMeta = isTeamLead
      ? { mode: 'team', team: await teamMemberNames(req.user.id), groups: (await teamGroups(req.user.id)).map(({ key, label, title, ids }) => ({ key, label, title, people: ids.length })) }
      : {
          mode: scope.mode,
          divisions: scope.rules.map((r) =>
            r.sub_division ? `${r.division} / ${r.sub_division}` : r.division
          )
        };

    res.json({
      success: true,
      data: {
        orders_by_status,
        total_orders,
        pending_payment_count,
        ready_dispatch_count,
        dispatched_count,
        completed_count,
        exception_count,
        avg_processing_time_hours,
        median_processing_time_hours,
        processing_sample_size,
        orders_today,
        orders_this_week,
        action_needed,
        status_groups: STATUS_GROUPS,
        source,
        // What these numbers are counting. Without it a scoped manager cannot
        // tell a quiet day from a narrowed view.
        scope: scopeMeta
      }
    });
  } catch (err) { next(err); }
};

/**
 * Sep 24, 2026: the dashboard's Recent Activity feed — the latest decisions and
 * problems across the orders this viewer can see, newest first.
 *
 * A curated list of event types, not "everything": the audit trail holds 30+
 * kinds of event and most (attachment added, items synced, tracking entered)
 * are bookkeeping nobody wants scrolling past. These are the ones an admin
 * would otherwise have to go looking for — approvals and rejections, holds,
 * exceptions, Zoho sync failures and recoveries, completions.
 *
 * Native orders only (an imported order's events are Zoho history, dated to
 * the day they happened in Zoho — they would flood a "recent" feed), scoped
 * exactly like the list and KPIs, and bounded to 30 days so the scan stays
 * cheap however large the audit trail grows.
 */
const ACTIVITY_EVENT_TYPES = [
  'ORDER_SUBMITTED', 'ORDER_RESUBMITTED',
  'MANAGEMENT_APPROVED', 'MANAGEMENT_REJECTED', 'MANAGEMENT_SENT_BACK',
  'FINANCE_VERIFIED', 'FINANCE_REJECTED',
  'EXCEPTION_SET', 'DISPATCH_HOLD', 'TRACKING_ON_HOLD',
  'ZOHO_SYNC_FAILED_PERMANENT', 'ZOHO_SYNC_RECOVERED',
  'ORDER_COMPLETED'
];

exports.getRecentActivity = async (req, res, next) => {
  try {
    const requested = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(20, requested) : 8;

    const { sql: scopeClause, params: scopeParams } = req.user.role === 'team_lead'
      ? await teamScopeSql(req.user.id, 'o', teamGroupOf(req))
      : scopeSql(await loadScope(req.user), 'o');

    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const where = [
      `e.event_type IN (${ACTIVITY_EVENT_TYPES.map(() => '?').join(',')})`,
      "o.getmeds_order_id NOT LIKE 'ZOHO-%'",
      'e.created_at >= ?'
    ];
    const params = [...ACTIVITY_EVENT_TYPES, since];
    if (scopeClause) { where.push(scopeClause); params.push(...scopeParams); }

    const rows = await db.prepare(`
      SELECT e.id, e.event_type, e.actor_name, e.actor_role, e.created_at, e.notes,
             o.id AS order_id, o.getmeds_order_id, c.name AS customer_name
        FROM order_events e
        JOIN orders o ON o.id = e.order_id
        LEFT JOIN customers c ON c.id = o.customer_id
       WHERE ${where.join(' AND ')}
       ORDER BY e.created_at DESC, e.id DESC
       LIMIT ?
    `).all(...params, limit);

    res.json({ success: true, data: { events: rows } });
  } catch (err) { next(err); }
};

exports.getAllOrders = async (req, res, next) => {
  try {
    const { status, customer_type, date_from, date_to, search, medrep_id, unassigned, source, stale_hours } = req.query;

    // Sep 9, 2026: bounded. The Zoho import means this table is no longer a
    // few hundred rows — the live org has 65,000+ Sales Orders — so an
    // unbounded page would ship megabytes of JSON and lock the browser. 25 is
    // the frontend's page size; the cap is what stops `?limit=999999` from
    // being the same unbounded query by another name. Export CSV asks for a
    // deliberately larger page, which is why the cap is 5,000 and not 100.
    const MAX_LIMIT = 5000;
    const DEFAULT_LIMIT = 25;
    // A nonsense limit falls back to the default rather than being clamped
    // into range: Math.max(1, -4) is 1, so `?limit=-4` would quietly serve
    // one-row pages, which looks like a broken table rather than bad input.
    const requestedLimit = parseInt(req.query.limit, 10);
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(MAX_LIMIT, requestedLimit)
        : DEFAULT_LIMIT;
    const requestedPage = parseInt(req.query.page, 10);
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const offset = (page - 1) * limit;

    let where = [];
    let params = [];
    // Sep 24, 2026: `status` accepts a comma-separated list. A dashboard KPI
    // such as "Exceptions" is several statuses, and its click-through has to
    // filter the table to exactly what the card counted. A single value
    // behaves exactly as before ('a' → `= 'a'`).
    if (status) {
      const statuses = String(status).split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.length === 1) { where.push('o.status = ?'); params.push(statuses[0]); }
      else if (statuses.length > 1) {
        where.push(`o.status IN (${statuses.map(() => '?').join(',')})`);
        params.push(...statuses);
      }
    }
    if (customer_type) { where.push('o.customer_type = ?'); params.push(customer_type); }
    // Oct 3, 2026: a draft cancelled by Management disappears from this list.
    where.push('o.draft_cancelled_at IS NULL');

    // Sep 24, 2026: native vs Zoho-imported. Omitted = everything, as before —
    // the approval queue and other callers rely on that.
    if (source === 'native') where.push("o.getmeds_order_id NOT LIKE 'ZOHO-%'");
    else if (source === 'imported') where.push("o.getmeds_order_id LIKE 'ZOHO-%'");

    // Sep 24, 2026: "stuck" orders — the Action Needed strip's click-through.
    // Same definition getSummary counts: native, not finished, untouched for N
    // hours. Bounded so a typo can't ask for a negative window.
    const staleN = parseInt(stale_hours, 10);
    if (Number.isFinite(staleN) && staleN > 0) {
      where.push(
        "o.getmeds_order_id NOT LIKE 'ZOHO-%' AND o.status NOT IN ('draft','completed','cancelled','deleted') AND o.updated_at < ?"
      );
      params.push(new Date(Date.now() - staleN * 60 * 60 * 1000).toISOString());
    }

    // Sep 9, 2026: date range, as a plain comparison on created_at rather than
    // DATE(o.created_at) BETWEEN ?. Two reasons, and the second is the real one:
    //
    //  1. There is an index on orders(created_at DESC). A range comparison can
    //     use it; wrapping the column in DATE() cannot, and on 65,000 rows
    //     that is the difference between a lookup and a full scan on every
    //     page of every filtered view.
    //  2. created_at is TEXT holding ISO-8601, and ISO-8601 sorts
    //     lexicographically in the same order it sorts chronologically — which
    //     is the entire reason this column format was chosen. So a string
    //     comparison against 'YYYY-MM-DD...' is exact, not an approximation,
    //     and it stays exact for the mixed suffixes the import brings in
    //     (Zoho's created_time carries a +0800 offset; this app writes Z).
    //
    // Both bounds are INCLUSIVE of their whole day, which is what a person
    // picking "9 Sep to 9 Sep" means. The upper bound is therefore the end of
    // the day, not its midnight — with midnight, picking a single day returns
    // only orders created in the first instant of it, i.e. almost always none.
    if (date_from) { where.push('o.created_at >= ?'); params.push(`${date_from}T00:00:00.000Z`); }
    if (date_to) { where.push('o.created_at <= ?'); params.push(`${date_to}T23:59:59.999Z`); }

    // Sep 10, 2026: filter by who the order is ASSIGNED to.
    //
    // The point of this one is verification, not browsing. After the Zoho
    // import handed 60,817 orders to whoever ran it, and the Order Ownership
    // screen handed some of them on to real reps, the only way to check that
    // landed correctly is to ask "show me everything assigned to this rep" and
    // look at it. Without that, the assignment is a number in a toast.
    //
    // `unassigned=true` is the other half of the same question: everything
    // still sitting with the importing admin, which is what remains to be
    // decided. It reads better than making someone know the admin's user id.
    if (medrep_id) { where.push('o.medrep_id = ?'); params.push(parseInt(medrep_id, 10)); }
    if (String(unassigned || '').toLowerCase() === 'true') {
      where.push("o.getmeds_order_id LIKE 'ZOHO-%' AND u.role = 'admin'");
    }

    // Free-text across the three columns a person actually recognises an order
    // by. Needed once the list is paginated: with 65,000 orders, "find this
    // one" cannot mean "page through until you see it".
    if (search) {
      where.push('(o.getmeds_order_id LIKE ? OR c.name LIKE ? OR o.zoho_so_number LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like, like);
    }

    // Sep 11, 2026: the viewer's own scope, applied last and unconditionally.
    //
    // Pushed onto the SAME `where` list as the query-string filters rather
    // than bolted on at the end, so there is no route by which a caller's
    // parameters can displace it — every filter above narrows what is already
    // narrowed by this, and none of them can widen it.
    //
    // For a manager restricted to divisions with no rules configured this is
    // `1 = 0`: no orders, deliberately. See services/orderScopeService.js.
    //
    // Sep 21, 2026: a Team Lead gets teamScopeSql instead — same {sql,params}
    // shape, scoped to their assigned MedReps rather than a division. See
    // teamScopeService.js.
    const { sql: scopeClause, params: scopeParams } = req.user.role === 'team_lead'
      ? await teamScopeSql(req.user.id, 'o', teamGroupOf(req))
      : scopeSql(await loadScope(req.user), 'o');
    if (scopeClause) {
      where.push(scopeClause);
      params.push(...scopeParams);
    }

    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const rows = await db.prepare(`
      SELECT o.*, c.name as customer_name, c.category as customer_category, u.name as medrep_name,
             -- Sep 15, 2026: the last time Management sent this order back,
             -- so the approval queue can say "Resubmitted — sent back by
             -- Veronica: Change source". See the mapping below.
             sb.sent_back_by, sb.sent_back_at, sb.sent_back_meta,
             -- Dec 3, 2026: which Management user is currently catering this order.
             mc.mgmt_cater_event, mc.mgmt_cater_by_id, mc.mgmt_cater_by, mc.mgmt_cater_at,
             -- Dec 9, 2026: shared Approval Queue Kanban lane (queued | later | held_returned).
             ml.mgmt_lane_by_id, ml.mgmt_lane_by, ml.mgmt_lane_at, ml.mgmt_lane_meta,
             -- Sep 10, 2026: the OWNER'S ROLE, so the table can tell "assigned
             -- to a rep" from "still sitting with the admin who ran the
             -- import". Both look like a name in medrep_name; only the role
             -- says which one it is.
             u.role as medrep_role,
             -- Sep 9, 2026: the effective Salesperson, resolved here rather
             -- than in the browser.
             --
             -- Two places hold one answer, and which one is authoritative
             -- depends on where the order came from. orders.salesperson is set
             -- when Management picked a Salesperson for this specific order,
             -- and on every order adopted from Zoho (which carries Zoho's own
             -- Salesperson and has no MedRep account behind it — see
             -- services/zohoOrderImportService.js). Otherwise it is NULL and
             -- means "whatever the ordering MedRep's account says", which is
             -- users.salesperson, a generated "<division> | <display name>".
             COALESCE(o.salesperson, u.salesperson) as salesperson_name,
             p.status as payment_status, d.status as dispatch_status, d.tracking_number, d.courier
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      LEFT JOIN payments p ON o.id = p.order_id
      LEFT JOIN dispatch_records d ON o.id = d.order_id
      LEFT JOIN LATERAL (
        SELECT e.actor_name AS sent_back_by, e.created_at AS sent_back_at, e.metadata AS sent_back_meta
          FROM order_events e
         WHERE e.order_id = o.id AND e.event_type = 'MANAGEMENT_SENT_BACK'
         ORDER BY e.id DESC LIMIT 1
      ) sb ON TRUE
      LEFT JOIN LATERAL (
        SELECT m.event_type AS mgmt_cater_event, m.actor_id AS mgmt_cater_by_id,
               m.actor_name AS mgmt_cater_by, m.created_at AS mgmt_cater_at
          FROM order_events m
         WHERE m.order_id = o.id AND m.event_type IN ('MANAGEMENT_CATERED', 'MANAGEMENT_RELEASED')
         ORDER BY m.id DESC LIMIT 1
      ) mc ON TRUE
      LEFT JOIN LATERAL (
        SELECT l.actor_id AS mgmt_lane_by_id, l.actor_name AS mgmt_lane_by,
               l.created_at AS mgmt_lane_at, l.metadata AS mgmt_lane_meta
          FROM order_events l
         WHERE l.order_id = o.id AND l.event_type = 'MANAGEMENT_QUEUE_LANE'
         ORDER BY l.id DESC LIMIT 1
      ) ml ON TRUE
      ${whereClause}
      ORDER BY ${
        req.query.sort === 'oldest'
          ? 'COALESCE(o.submitted_at, o.created_at) ASC, o.id ASC'
          : req.query.sort === 'highest'
            ? 'o.total_amount DESC NULLS LAST, o.created_at DESC, o.id DESC'
            : 'o.created_at DESC, o.id DESC'
      }
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    // Batched classification lookup (zero N+1) for the current page of orders.
    const pageIds = rows.map((r) => r.id).filter(Boolean);
    const itemsByOrder = new Map();
    const glProofByOrder = new Map();
    if (pageIds.length) {
      const prodHasCsp = await hasColumn('products', 'is_csp');
      const itemRows = await db.prepare(`
        SELECT oi.id, oi.order_id, oi.product_id, oi.invoicing_from,
               p.name AS product_name${prodHasCsp ? ', p.is_csp' : ''}
          FROM order_items oi
          LEFT JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = ANY(?)
      `).all([pageIds]);
      for (const it of itemRows) {
        if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
        itemsByOrder.get(it.order_id).push(it);
      }
      const glRows = await db.prepare(`
        SELECT DISTINCT order_id FROM payment_proofs
         WHERE order_id = ANY(?) AND LOWER(COALESCE(file_type, '')) = 'gl'
      `).all([pageIds]);
      for (const g of glRows) glProofByOrder.set(g.order_id, true);
    }

    // A resubmission is an order waiting for approval AGAIN after a Send
    // Back. A draft that was sent back is not one yet — it has not come back.
    const orders = rows.map(({
      sent_back_by: by, sent_back_at: at, sent_back_meta: meta,
      mgmt_cater_event: mcEv, mgmt_cater_by_id: mcById, mgmt_cater_by: mcBy, mgmt_cater_at: mcAt,
      mgmt_lane_by_id: mlById, mgmt_lane_by: mlBy, mgmt_lane_at: mlAt, mgmt_lane_meta: mlMeta,
      ...o
    }) => {
      let reason = null;
      try {
        reason = JSON.parse(meta || '{}').reason || null;
      } catch {
        reason = null;
      }
      let laneValue = null;
      try {
        laneValue = JSON.parse(mlMeta || '{}').lane || null;
      } catch {
        laneValue = null;
      }
      const classification = classifyOrder({
        order: o,
        customer: { category: o.customer_category },
        items: itemsByOrder.get(o.id) || [],
        paymentProofs: glProofByOrder.has(o.id) ? [{ file_type: 'gl' }] : []
      });
      return {
        ...o,
        resubmission: o.status === 'pending_management_approval' && by ? { by, at, reason } : null,
        management_catered: mcEv === 'MANAGEMENT_CATERED' ? { by: mcBy, by_id: mcById, at: mcAt } : null,
        management_lane: laneValue ? { lane: laneValue, by: mlBy, by_id: mlById, at: mlAt } : null,
        classification
      };
    });

    // The count has to join customers too now — the search clause filters on
    // c.name, and counting over `orders o` alone would raise "missing FROM
    // clause entry for table c" the moment anyone typed in the search box.
    // The count joins users as well as customers now — `unassigned` filters on
    // u.role, and counting over a narrower FROM than the row query filters on
    // is how a total silently stops matching the rows under it.
    // Also computes total_amount across all matching filtered orders.
    const summaryRow = await db.prepare(`
      SELECT COUNT(*) as c, COALESCE(SUM(o.total_amount), 0) as total_amount
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN users u ON o.medrep_id = u.id
      ${whereClause}
    `).get(...params);
    const total = Number(summaryRow?.c) || 0;
    const total_amount = Number(summaryRow?.total_amount) || 0;

    res.json({
      success: true,
      data: {
        orders,
        pagination: { total, total_amount, page, limit, pages: Math.max(1, Math.ceil(total / limit)) }
      }
    });
  } catch (err) { next(err); }
};

/**
 * Dec 3, 2026: Management catering (a label, not a lock) so multiple managers
 * (e.g. Zildjian & Kuya Mans) can see who is handling an order for approval or
 * exception resolution without colliding on the same order.
 */
async function latestManagementCater(orderId) {
  const row = await db.prepare(`
    SELECT event_type, actor_id, actor_name, created_at
      FROM order_events
     WHERE order_id = ? AND event_type IN ('MANAGEMENT_CATERED', 'MANAGEMENT_RELEASED')
     ORDER BY id DESC LIMIT 1
  `).get(orderId);
  if (!row || row.event_type !== 'MANAGEMENT_CATERED') return null;
  return { by: row.actor_name, by_id: row.actor_id, at: row.created_at };
}

/** POST /api/management/orders/:id/cater — claim or take over Management handling. */
exports.caterOrder = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT id, getmeds_order_id, status FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });
    if (['completed', 'cancelled', 'deleted'].includes(order.status)) {
      return res.status(409).json({ success: false, error: { code: 'ALREADY_TERMINAL', message: `Order is already "${order.status}".` } });
    }

    const actor = await resolveActor(req.user, 'management');
    const current = await latestManagementCater(order.id);
    if (current && String(current.by_id) === String(actor.id)) {
      return res.json({
        success: true,
        data: { id: order.id, management_catered: current, message: `You are already catering ${order.getmeds_order_id}.` }
      });
    }

    const tookOver = current ? current.by : null;
    await logEvent({
      orderId: order.id,
      eventType: 'MANAGEMENT_CATERED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      notes: tookOver
        ? `Management catering taken over by ${actor.name} (was ${tookOver}).`
        : `Management catering claimed by ${actor.name}.`,
      metadata: tookOver ? { took_over_from: tookOver } : null
    });

    const management_catered = await latestManagementCater(order.id);
    res.json({
      success: true,
      data: {
        id: order.id,
        management_catered,
        message: tookOver
          ? `${order.getmeds_order_id}: you took over from ${tookOver}.`
          : `${order.getmeds_order_id}: now catered by you.`
      }
    });
  } catch (err) { next(err); }
};

/** POST /api/management/orders/:id/cater/release — release Management catering. */
exports.releaseCaterOrder = async (req, res, next) => {
  try {
    const order = await db.prepare('SELECT id, getmeds_order_id, status FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    const current = await latestManagementCater(order.id);
    if (!current) {
      return res.json({
        success: true,
        data: { id: order.id, management_catered: null, message: `${order.getmeds_order_id} is not currently catered by Management.` }
      });
    }

    const actor = await resolveActor(req.user, 'management');
    await logEvent({
      orderId: order.id,
      eventType: 'MANAGEMENT_RELEASED',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      notes: `Management catering released by ${actor.name}${String(current.by_id) !== String(actor.id) ? ` (was ${current.by})` : ''}.`,
      metadata: { released_from: current.by }
    });

    res.json({
      success: true,
      data: { id: order.id, management_catered: null, message: `${order.getmeds_order_id}: released for any Management user.` }
    });
  } catch (err) { next(err); }
};

const QUEUE_LANE_LABELS = {
  queued: 'Queued',
  later: 'Can Be Done Later',
  held_returned: 'Held / Returned',
};

/**
 * Dec 9, 2026: POST /api/management/orders/:id/lane { lane }
 * Shared Management Kanban triage lane (visual organization only — does not
 * change order status or notify MedReps). Stored as a MANAGEMENT_QUEUE_LANE
 * event so no DB migration is required and all managers see the same columns.
 */
exports.setQueueLane = async (req, res, next) => {
  try {
    const lane = String(req.body?.lane || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(QUEUE_LANE_LABELS, lane)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_LANE', message: 'Lane must be one of: queued, later, held_returned.' }
      });
    }

    const order = await db.prepare('SELECT id, getmeds_order_id, status FROM orders WHERE id = ?').get(req.params.id);
    if (!order) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Order not found' } });

    const actor = await resolveActor(req.user, 'management');
    const now = new Date().toISOString();
    await logEvent({
      orderId: order.id,
      eventType: 'MANAGEMENT_QUEUE_LANE',
      oldStatus: order.status,
      newStatus: order.status,
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      notes: `Moved to "${QUEUE_LANE_LABELS[lane]}" column on Approval Queue board.`,
      metadata: { lane }
    });

    res.json({
      success: true,
      data: {
        id: order.id,
        management_lane: { lane, by: actor.name, by_id: actor.id, at: now },
        message: `${order.getmeds_order_id} moved to ${QUEUE_LANE_LABELS[lane]}.`
      }
    });
  } catch (err) { next(err); }
};

/**
 * Dec 4, 2026: GET /api/management/alerts — live list of active orders that are
 * currently ON HOLD or RETURNED TO MANAGEMENT, with each order's current
 * Management caterer (`management_catered` / `catered_by_me`) so managers can see
 * right away when something they catered is held or returned to them.
 */
exports.getManagementAlerts = async (req, res, next) => {
  try {
    const scope = await loadScope(req.user);
    const { sql: scopeClause, params: scopeParams } = scopeSql(scope, 'o');
    const hasStockHold = await hasColumn('orders', 'stock_hold_at');

    const whereParts = [
      "o.getmeds_order_id NOT LIKE 'ZOHO-%'",
      'o.draft_cancelled_at IS NULL',
      "o.status NOT IN ('completed', 'cancelled', 'deleted')",
    ];
    if (scopeClause) whereParts.push(scopeClause);

    const stockHoldExpr = hasStockHold
      ? "(o.status = 'draft' AND o.stock_hold_at IS NOT NULL)"
      : 'FALSE';
    const stockHoldCols = hasStockHold
      ? 'o.stock_hold_at, o.stock_hold_reason, o.stock_hold_item,'
      : 'NULL AS stock_hold_at, NULL AS stock_hold_reason, NULL AS stock_hold_item,';

    const rows = await db.prepare(`
      SELECT o.id, o.getmeds_order_id, o.status, o.total_amount, o.exception_reason,
             o.updated_at, o.submitted_at,
             ${stockHoldCols}
             c.name AS customer_name,
             u.name AS medrep_name,
             d.tracking_number,
             mc.mgmt_cater_event, mc.mgmt_cater_by_id, mc.mgmt_cater_by, mc.mgmt_cater_at,
             dh.event_type AS dispatch_hold_event, dh.actor_name AS dispatch_hold_by,
             dh.created_at AS dispatch_hold_at, dh.metadata AS dispatch_hold_meta, dh.notes AS dispatch_hold_notes,
             th.event_type AS tracking_hold_event, th.actor_name AS tracking_hold_by,
             th.created_at AS tracking_hold_at, th.metadata AS tracking_hold_meta, th.notes AS tracking_hold_notes,
             rx.event_type AS rx_event, rx.actor_name AS rx_by,
             rx.created_at AS rx_at, rx.metadata AS rx_meta, rx.notes AS rx_notes,
             lh.event_type AS status_hold_event, lh.actor_name AS status_hold_by,
             lh.created_at AS status_hold_at, lh.metadata AS status_hold_meta, lh.notes AS status_hold_notes,
             sb.actor_name AS sent_back_by, sb.created_at AS sent_back_at, sb.metadata AS sent_back_meta,
             ret.event_type AS return_event, ret.actor_name AS return_by,
             ret.created_at AS return_at, ret.notes AS return_notes
        FROM orders o
        LEFT JOIN customers c ON o.customer_id = c.id
        LEFT JOIN users u ON o.medrep_id = u.id
        LEFT JOIN dispatch_records d ON o.id = d.order_id
        LEFT JOIN LATERAL (
          SELECT m.event_type AS mgmt_cater_event, m.actor_id AS mgmt_cater_by_id,
                 m.actor_name AS mgmt_cater_by, m.created_at AS mgmt_cater_at
            FROM order_events m
           WHERE m.order_id = o.id AND m.event_type IN ('MANAGEMENT_CATERED', 'MANAGEMENT_RELEASED')
           ORDER BY m.id DESC LIMIT 1
        ) mc ON TRUE
        LEFT JOIN LATERAL (
          SELECT e.event_type, e.actor_name, e.created_at, e.metadata, e.notes
            FROM order_events e
           WHERE e.order_id = o.id AND e.event_type IN ('DISPATCH_HOLD', 'DISPATCH_HOLD_LIFTED')
           ORDER BY e.id DESC LIMIT 1
        ) dh ON TRUE
        LEFT JOIN LATERAL (
          SELECT e.event_type, e.actor_name, e.created_at, e.metadata, e.notes
            FROM order_events e
           WHERE e.order_id = o.id AND e.event_type IN ('TRACKING_ON_HOLD', 'TRACKING_HOLD_RELEASED', 'DISPATCH_TRACKING_ADDED')
           ORDER BY e.id DESC LIMIT 1
        ) th ON TRUE
        LEFT JOIN LATERAL (
          SELECT e.event_type, e.actor_name, e.created_at, e.metadata, e.notes
            FROM order_events e
           WHERE e.order_id = o.id AND e.event_type IN ('RX_VERIFIED', 'RX_REJECTED', 'RX_RESUBMITTED', 'RX_RE_REVIEWED', 'RX_NOT_REQUIRED')
           ORDER BY e.id DESC LIMIT 1
        ) rx ON TRUE
        LEFT JOIN LATERAL (
          SELECT e.event_type, e.actor_name, e.created_at, e.metadata, e.notes
            FROM order_events e
           WHERE e.order_id = o.id AND e.event_type IN ('FINANCE_REJECTED', 'MANAGEMENT_REJECTED', 'EXCEPTION_SET')
           ORDER BY e.id DESC LIMIT 1
        ) lh ON TRUE
        LEFT JOIN LATERAL (
          SELECT e.actor_name, e.created_at, e.metadata
            FROM order_events e
           WHERE e.order_id = o.id AND e.event_type = 'MANAGEMENT_SENT_BACK'
           ORDER BY e.id DESC LIMIT 1
        ) sb ON TRUE
        LEFT JOIN LATERAL (
          SELECT e.event_type, e.actor_name, e.created_at, e.notes
            FROM order_events e
           WHERE e.order_id = o.id
             AND (
               e.event_type IN ('STOCK_RELEASED', 'DRAFT_RESTORED')
               OR (e.event_type IN ('ORDER_RESUBMITTED', 'ORDER_RESUMED') AND e.new_status = 'pending_management_approval')
             )
           ORDER BY e.id DESC LIMIT 1
        ) ret ON TRUE
       WHERE ${whereParts.join(' AND ')}
         AND (
           o.status IN ('on_hold', 'exception')
           OR ${stockHoldExpr}
           OR dh.event_type = 'DISPATCH_HOLD'
           OR (th.event_type = 'TRACKING_ON_HOLD' AND d.tracking_number IS NULL)
           OR rx.event_type = 'RX_REJECTED'
           OR (o.status = 'pending_management_approval' AND (ret.event_type IS NOT NULL OR sb.created_at IS NOT NULL))
         )
       ORDER BY o.updated_at DESC, o.id DESC
       LIMIT 100
    `).all(...scopeParams);

    const parseMeta = (raw) => {
      if (!raw) return {};
      try { return JSON.parse(raw); } catch { return {}; }
    };

    const viewerId = Number(req.user?.id);
    const items = rows.map((r) => {
      const management_catered = r.mgmt_cater_event === 'MANAGEMENT_CATERED'
        ? { by: r.mgmt_cater_by, by_id: r.mgmt_cater_by_id, at: r.mgmt_cater_at }
        : null;
      const catered_by_me = Boolean(management_catered && Number(management_catered.by_id) === viewerId);

      const isStatusHold = ['on_hold', 'exception'].includes(r.status);
      const isStockHold = Boolean(r.status === 'draft' && r.stock_hold_at);
      const isDispatchHold = r.dispatch_hold_event === 'DISPATCH_HOLD';
      const isTrackingHold = r.tracking_hold_event === 'TRACKING_ON_HOLD' && !r.tracking_number;
      const isRxRejected = r.rx_event === 'RX_REJECTED';
      const isHold = isStatusHold || isStockHold || isDispatchHold || isTrackingHold || isRxRejected;

      let hold_source = null;
      let badge_label = 'Returned to Mgmt';
      let reason = null;
      let actor_name = null;
      let alert_at = r.updated_at;

      if (isHold) {
        if (isStatusHold) {
          const ev = r.status_hold_event;
          if (ev === 'FINANCE_REJECTED') {
            hold_source = 'finance';
            badge_label = 'Finance Hold';
          } else if (ev === 'MANAGEMENT_REJECTED') {
            hold_source = 'management';
            badge_label = 'Management Hold';
          } else if (r.status === 'exception' || ev === 'EXCEPTION_SET') {
            hold_source = 'exception';
            badge_label = 'Exception';
          } else {
            hold_source = 'on_hold';
            badge_label = 'On Hold';
          }
          const meta = parseMeta(r.status_hold_meta);
          reason = r.exception_reason || meta.reason || r.status_hold_notes || null;
          actor_name = r.status_hold_by || null;
          alert_at = r.status_hold_at || r.updated_at;
        } else if (isDispatchHold) {
          hold_source = 'dispatch';
          badge_label = 'Dispatch Hold';
          const meta = parseMeta(r.dispatch_hold_meta);
          reason = meta.reason || r.dispatch_hold_notes || null;
          actor_name = r.dispatch_hold_by || null;
          alert_at = r.dispatch_hold_at || r.updated_at;
        } else if (isTrackingHold) {
          hold_source = 'tracking';
          badge_label = 'Tracking Hold';
          const meta = parseMeta(r.tracking_hold_meta);
          reason = meta.reason || r.tracking_hold_notes || null;
          actor_name = r.tracking_hold_by || null;
          alert_at = r.tracking_hold_at || r.updated_at;
        } else if (isStockHold) {
          hold_source = 'stock';
          badge_label = 'Stock Hold';
          reason = [r.stock_hold_item, r.stock_hold_reason].filter(Boolean).join(': ') || null;
          alert_at = r.stock_hold_at || r.updated_at;
        } else if (isRxRejected) {
          hold_source = 'rx';
          badge_label = 'Rx Rejected';
          const meta = parseMeta(r.rx_meta);
          reason = meta.reason || r.rx_notes || null;
          actor_name = r.rx_by || null;
          alert_at = r.rx_at || r.updated_at;
        }
      } else {
        const retEv = r.return_event;
        if (retEv === 'STOCK_RELEASED') badge_label = 'Stock Back · Returned';
        else if (retEv === 'DRAFT_RESTORED') badge_label = 'Draft Restored';
        else badge_label = 'Returned to Mgmt';

        const sbMeta = parseMeta(r.sent_back_meta);
        reason = r.return_notes || (sbMeta.reason ? `Was sent back: ${sbMeta.reason}` : null) || 'Returned for Management review';
        actor_name = r.return_by || r.medrep_name || null;
        alert_at = r.return_at || r.submitted_at || r.updated_at;
      }

      return {
        order_id: r.id,
        getmeds_order_id: r.getmeds_order_id,
        customer_name: r.customer_name,
        medrep_name: r.medrep_name,
        total_amount: Number(r.total_amount) || 0,
        status: r.status,
        kind: isHold ? 'on_hold' : 'returned_to_management',
        hold_source,
        badge_label,
        reason,
        actor_name,
        alert_at,
        management_catered,
        catered_by_me,
      };
    });

    items.sort((a, b) => {
      if (a.catered_by_me !== b.catered_by_me) return a.catered_by_me ? -1 : 1;
      return Date.parse(b.alert_at || 0) - Date.parse(a.alert_at || 0);
    });

    const onHold = items.filter((i) => i.kind === 'on_hold');
    const returned = items.filter((i) => i.kind === 'returned_to_management');
    const mine = items.filter((i) => i.catered_by_me);

    res.json({
      success: true,
      data: {
        items,
        counts: {
          total: items.length,
          on_hold: onHold.length,
          returned: returned.length,
          mine_total: mine.length,
          mine_on_hold: mine.filter((i) => i.kind === 'on_hold').length,
          mine_returned: mine.filter((i) => i.kind === 'returned_to_management').length,
        },
        server_now: new Date().toISOString(),
      },
    });
  } catch (err) { next(err); }
};

/**
 * Dec 15, 2026: Repeat-customer & per-medicine historical price lookup for Management.
 * Pure local Postgres (0 Zoho API calls).
 */
exports.getOrderPriceHistory = async (req, res, next) => {
  try {
    const { getOrderPriceHistory } = require('../services/customerPriceHistoryService');
    const data = await getOrderPriceHistory(Number(req.params.id));
    if (!data) return res.status(404).json({ success: false, error: { message: 'Order not found' } });
    res.json({ success: true, data });
  } catch (err) { next(err); }
};

/**
 * Dec 15, 2026: On-demand, strictly capped (max 5 recent SOs) Zoho history hydration.
 * Caches line items permanently into order_items so each historical SO is fetched at most once.
 */
exports.hydrateOrderPriceHistory = async (req, res, next) => {
  try {
    const { hydrateCustomerZohoHistory } = require('../services/customerPriceHistoryService');
    const result = await hydrateCustomerZohoHistory(Number(req.params.id));
    res.json({ success: true, data: result });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ success: false, error: { code: err.code || 'ERROR', message: err.message } });
    }
    next(err);
  }
};
