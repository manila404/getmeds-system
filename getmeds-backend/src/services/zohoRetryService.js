const { setCustomerTin } = require('./customerTinService');
const { noteZohoMissingInfo } = require('./zohoMissingInfo');
const db = require('../db/database');
const zoho = require('../integrations/zoho');
const { logEvent } = require('./auditService');
const { notify, getUserIdsByRole } = require('./notificationService');
const { buildZohoSalesOrderPayload } = require('./zohoPayloadBuilder');
const { pushUnsyncedAttachments } = require('./zohoAttachmentSync');
const zohoQuotaGuard = require('./zohoQuotaGuard');
// Sep 22, 2026: split-invoicing orders — see this file's own processOne/
// processSplitRetry notes below and services/orderSplitService.js.
const { groupItemsByInvoicingFrom } = require('./orderSplitService');

/**
 * Zoho sync retry/outbox service.
 *
 * Design: orders.controller.js never blocks (or partially writes) an order
 * because Zoho is unreachable. If `zoho.createSalesOrder(...)` rejects, the
 * order is still created/submitted normally with `zoho_sync_status='failed'`,
 * and a row is enqueued here via `enqueue()` (called from inside the same
 * DB transaction that writes the order, so the two can never disagree).
 *
 * This module is the background half: `processQueue()` retries every
 * still-pending row whose backoff window has elapsed, with exponential
 * backoff up to ZOHO_RETRY_MAX_ATTEMPTS, after which the row is marked
 * 'failed_permanent' and Management is notified for manual follow-up
 * (per the QA mandate to explicitly account for Zoho API downtime).
 *
 * `start(intervalMs)` wires this to a setInterval for production/dev use;
 * `processQueue({ force: true })` lets an admin (or a test) trigger an
 * immediate pass on demand — e.g. to demo "Zoho comes back up" live
 * without waiting out the backoff window.
 */

const MAX_ATTEMPTS = parseInt(process.env.ZOHO_RETRY_MAX_ATTEMPTS, 10) || 5;
const BASE_DELAY_MS = parseInt(process.env.ZOHO_RETRY_BASE_DELAY_MS, 10) || 30000; // 30s
const MAX_DELAY_MS = parseInt(process.env.ZOHO_RETRY_MAX_DELAY_MS, 10) || 30 * 60 * 1000; // 30min
const DAILY_LIMIT_DELAY_MS = 30 * 60 * 1000; // 30min

function backoffDelayMs(attempts) {
  const delay = BASE_DELAY_MS * Math.pow(2, attempts);
  return Math.min(delay, MAX_DELAY_MS);
}

const isZohoDailyLimitError = zohoQuotaGuard.isZohoDailyLimitError;

function extractSoInvoicingFrom(so) {
  if (!so) return '';
  if (so.cf_invoicing_from) return String(so.cf_invoicing_from).trim();
  if (so.custom_field_hash?.cf_invoicing_from) return String(so.custom_field_hash.cf_invoicing_from).trim();
  const field = Array.isArray(so.custom_fields)
    ? so.custom_fields.find((f) => f.api_name === 'cf_invoicing_from' || f.label === 'Invoicing From')
    : null;
  return field?.value ? String(field.value).trim() : '';
}

/**
 * Prevent duplicate Sales Orders if staff already created the SO manually in Zoho
 * using `GM-YYYYMMDD-XXXX` in Zoho's Reference# field during an outage or rate limit.
 */
async function findExistingManualSalesOrder(referenceNumber, { invoicingFrom = null, excludeSoIds = [], salesorderNumber = null } = {}) {
  if ((!referenceNumber && !salesorderNumber) || typeof zoho.findSalesOrdersByReference !== 'function') return null;
  const res = await zoho.findSalesOrdersByReference(referenceNumber, { salesorderNumber });
  const exclude = new Set((excludeSoIds || []).filter(Boolean).map(String));
  const candidates = (res?.salesorders || []).filter((so) => so?.salesorder_id && !exclude.has(String(so.salesorder_id)));
  if (!candidates.length) return null;

  if (invoicingFrom) {
    const target = String(invoicingFrom).trim().toLowerCase();
    for (const c of candidates) {
      const listInvFrom = extractSoInvoicingFrom(c).toLowerCase();
      if (listInvFrom === target) return c;
      if (!listInvFrom && typeof zoho.getSalesOrder === 'function') {
        const full = (await zoho.getSalesOrder(c.salesorder_id).catch(() => null))?.salesorder;
        if (extractSoInvoicingFrom(full).toLowerCase() === target) return full || c;
      }
    }
    return null;
  }

  return candidates[0];
}

/**
 * Queue a failed Zoho sync for retry. Safe to call from inside an open
 * db.transaction() — this is a plain synchronous statement on the same
 * connection, not a new transaction.
 *
 * Sep 22, 2026: `invoicingFrom` — omitted (or null), this retries the
 * order's PRIMARY Sales Order, exactly as before this parameter existed. A
 * value queues a retry for that split-invoicing entity's own Sales Order
 * instead — see services/orderSplitService.js.
 */
async function enqueue({ orderId, payload, error, invoicingFrom }) {
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO zoho_sync_queue (order_id, payload, status, attempts, last_error, next_attempt_at, created_at, updated_at, invoicing_from)
    VALUES (?, ?, 'pending', 0, ?, ?, ?, ?, ?)
  `).run(orderId, JSON.stringify(payload), error || null, now, now, now, invoicingFrom || null);
}

async function listQueue() {
  return await db.prepare(`
    SELECT q.*, o.getmeds_order_id, o.status as order_status
    FROM zoho_sync_queue q
    LEFT JOIN orders o ON o.id = q.order_id
    ORDER BY q.created_at DESC
  `).all();
}

// Oct 29, 2026: an order that Management has not approved (still a draft, waiting for
// approval, or held before approval) or that was cancelled / deleted must never be sent
// to Zoho by a retry. A row can be left behind for one: registering a customer queues
// every order of theirs not yet in Zoho (customerCreateService.releaseWaitingOrders), and
// Management can send an order back to draft after that. Approval sends the order itself.
const NOT_APPROVED_STATUSES = ['draft', 'pending_management_approval', 'cancelled', 'deleted'];

async function notYetApproved(orderId) {
  const order = await db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId);
  if (!order) return false;
  if (NOT_APPROVED_STATUSES.includes(order.status)) return true;
  if (!['on_hold', 'exception'].includes(order.status)) return false;
  // Held: the stage it was at when it went on hold.
  const entry = await db
    .prepare(
      `SELECT old_status FROM order_events
        WHERE order_id = ? AND new_status IN ('on_hold', 'exception')
          AND old_status IS NOT NULL AND old_status NOT IN ('on_hold', 'exception')
        ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    .get(orderId);
  return Boolean(entry && NOT_APPROVED_STATUSES.includes(entry.old_status));
}

async function processOne(row) {
  // Oct 29, 2026: the row is stale, so it is removed rather than retried — see notYetApproved.
  if (await notYetApproved(row.order_id)) {
    await db.prepare('DELETE FROM zoho_sync_queue WHERE id = ?').run(row.id);
    console.log(`[ZOHO_RETRY] dropped queue row ${row.id}: order ${row.order_id} is not approved for Zoho`);
    return { orderId: row.order_id, queueId: row.id, outcome: 'not_approved' };
  }

  // Sep 22, 2026: a split-invoicing entity's own retry — see
  // services/orderSplitService.js. Everything below this point is the
  // PRIMARY path, unchanged from before this branch existed; a row with no
  // invoicing_from (every row before today, and the overwhelming majority
  // since) never reaches processSplitRetry at all.
  if (row.invoicing_from) return await processSplitRetry(row);

  try {
    // Sep 14, 2026: never a second Sales Order. This retries a CREATE, and
    // an order that already carries a Zoho id has been created — by an earlier
    // attempt, or by a retry that raced this one. Re-creating would put a
    // second Sales Order in Zoho and point the order at it, stranding the
    // first. The row's job is done, so it is closed as such.
    const existing = await db.prepare('SELECT zoho_so_id, zoho_so_number FROM orders WHERE id = ?').get(row.order_id);
    if (existing && existing.zoho_so_id) {
      await db.prepare(`UPDATE zoho_sync_queue SET status = 'succeeded', updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), row.id);
      return { orderId: row.order_id, queueId: row.id, outcome: 'already_in_zoho', zohoSoNumber: existing.zoho_so_number };
    }

    // Aug 31, 2026: rebuilt fresh from the order's CURRENT state (customer +
    // live order_items) on every attempt — not JSON.parse(row.payload), the
    // one-time snapshot frozen at the moment of the original failure. That
    // frozen snapshot is what made PATCH /api/orders/:id/items ("Edit
    // Items", added the same day to fix a bad line item) invisible to
    // retries: an order could be edited any number of times and every retry
    // would still resend the original, already-corrected-away item. See
    // zohoPayloadBuilder.js for the full story. row.payload is left in the
    // table only as a historical record of what the very first attempt sent.
    //
    // Sep 22, 2026: filtered to the PRIMARY's own items before rebuilding —
    // without this, a primary retry on a split-invoicing order would bundle
    // the split entity's items onto the PRIMARY's Sales Order too (fetching
    // order_items unfiltered is exactly what buildZohoSalesOrderPayload does
    // with no override). For an order with no split this is simply every
    // item, so the payload is identical to before this filtering existed.
    const orderRow = await db.prepare('SELECT invoicing_from, zoho_so_number FROM orders WHERE id = ?').get(row.order_id);
    if (!orderRow) {
      throw new Error(`Order ${row.order_id} no longer exists — cannot retry Zoho sync.`);
    }
    const allItems = await db.prepare(`
      SELECT oi.*, p.name as name, p.sku, p.zoho_item_id, p.unit
        FROM order_items oi
        LEFT JOIN products p ON oi.product_id = p.id
       WHERE oi.order_id = ?
    `).all(row.order_id);
    const { primaryItems } = groupItemsByInvoicingFrom(allItems, orderRow.invoicing_from);
    const payload = await buildZohoSalesOrderPayload(row.order_id, { items: primaryItems });
    if (!payload) {
      throw new Error(`Order ${row.order_id} no longer exists — cannot retry Zoho sync.`);
    }

    // Oct 27, 2026: push intake_tin to the Zoho contact before retrying SO
    // creation — mirrors create() and syncOrderToZohoAndFinalize. A retry
    // that skips this step would keep failing with "Please Add Customer TIN"
    // even after the TIN was saved on the order via Edit Details.
    const tinOrder = await db.prepare('SELECT customer_id, intake_tin FROM orders WHERE id = ?').get(row.order_id);
    if (tinOrder?.intake_tin && tinOrder?.customer_id) {
      const tinResult = await setCustomerTin(tinOrder.customer_id, tinOrder.intake_tin);
      if (tinResult?.zohoError) {
        console.warn(`[ZOHO_RETRY] TIN for customer ${tinOrder.customer_id} not pushed to Zoho: ${tinResult.zohoError}`);
      }
    }

    const existingSplits = await db
      .prepare('SELECT zoho_so_id FROM order_split_sales_orders WHERE order_id = ? AND zoho_so_id IS NOT NULL')
      .all(row.order_id);
    const adoptedSo = await findExistingManualSalesOrder(payload.getmeds_order_id, {
      invoicingFrom: existingSplits.length ? orderRow.invoicing_from : null,
      excludeSoIds: existingSplits.map((s) => s.zoho_so_id),
      salesorderNumber: orderRow.zoho_so_number || null
    });
    if (!adoptedSo && orderRow.zoho_so_number) {
      throw new Error(`Manual Zoho SO ${orderRow.zoho_so_number} is already recorded on this order but was not found in Zoho yet; refusing to create a duplicate SO.`);
    }
    const zohoResult = adoptedSo ? { salesorder: adoptedSo } : await zoho.createSalesOrder(payload);
    const now = new Date().toISOString();

    const txn = db.transaction(async () => {
      await db.prepare(`
        UPDATE orders SET zoho_so_id = ?, zoho_so_number = ?, zoho_sync_status = 'synced', updated_at = ?
        WHERE id = ?
      `).run(zohoResult.salesorder.salesorder_id, zohoResult.salesorder.salesorder_number, now, row.order_id);

      await db.prepare(`UPDATE zoho_sync_queue SET status = 'succeeded', updated_at = ? WHERE id = ?`).run(now, row.id);

      await logEvent({
        orderId: row.order_id,
        eventType: 'ZOHO_SYNC_RECOVERED',
        actorName: 'System (Zoho Retry Job)',
        notes: adoptedSo
          ? `Adopted existing Zoho SO ${zohoResult.salesorder.salesorder_number} (matching Reference# ${payload.getmeds_order_id}).`
          : `Zoho SO created on retry attempt #${row.attempts + 1}: ${zohoResult.salesorder.salesorder_number}`
      });
    });
    await txn();

    if (adoptedSo) {
      try {
        await require('./zohoReconcileService').reconcileOrderFully({
          orderId: row.order_id,
          actorId: null,
          actorName: 'System (Zoho Retry Job)',
          source: 'retry_adoption',
          salesorder: adoptedSo
        });
      } catch (recErr) {
        console.warn(`[ZOHO_RETRY] post-adoption reconcile failed for order ${row.order_id}:`, recErr.message);
      }
    }

    // Sep 21, 2026: same reasoning as syncOrderToZohoAndFinalize's own call —
    // this order may have gathered attachments (proof of payment, etc.)
    // during however long it sat in the retry queue with no zoho_so_id to
    // push them to. Catch them up now that one finally exists.
    try {
      await pushUnsyncedAttachments(row.order_id, zohoResult.salesorder.salesorder_id);
    } catch (err) {
      console.warn(`[ZOHO_RETRY] pushUnsyncedAttachments failed for order ${row.order_id}:`, err.message);
    }

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(row.order_id);
    if (order && order.medrep_id) {
      await notify({
        orderId: row.order_id,
        recipientIds: [order.medrep_id],
        message: `Order ${order.getmeds_order_id}'s Zoho Sales Order sync recovered automatically.`,
        eventType: 'ZOHO_SYNC_RECOVERED',
        orderData: order
      });
    }

    return { orderId: row.order_id, queueId: row.id, outcome: 'succeeded' };
  } catch (err) {
    const now = new Date().toISOString();
    if (isZohoDailyLimitError(err)) {
      const nextAttemptAt = new Date(Date.now() + DAILY_LIMIT_DELAY_MS).toISOString();
      await db.prepare(`
        UPDATE zoho_sync_queue SET last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE id = ?
      `).run(err.message, nextAttemptAt, now, row.id);
      return { orderId: row.order_id, queueId: row.id, outcome: 'rate_limited', error: err.message, nextAttemptAt };
    }

    const attempts = row.attempts + 1;

    if (attempts >= MAX_ATTEMPTS) {
      await db.prepare(`
        UPDATE zoho_sync_queue SET status = 'failed_permanent', attempts = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(attempts, err.message, now, row.id);

      await logEvent({
        orderId: row.order_id,
        eventType: 'ZOHO_SYNC_FAILED_PERMANENT',
        actorName: 'System (Zoho Retry Job)',
        notes: `Gave up after ${attempts} attempts: ${err.message}`
      });

      const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(row.order_id);
      const mgmtIds = await getUserIdsByRole('management', 'admin');
      if (order && mgmtIds.length) {
        await notify({
          orderId: row.order_id,
          recipientIds: mgmtIds,
          message: `Order ${order.getmeds_order_id} could not be synced to Zoho after ${attempts} attempts. Manual intervention required.`,
          eventType: 'ZOHO_SYNC_FAILED_PERMANENT',
          orderData: order
        });
      }

      return { orderId: row.order_id, queueId: row.id, outcome: 'failed_permanent', error: err.message };
    }

    await noteZohoMissingInfo(row.order_id, err.message);

    const nextAttemptAt = new Date(Date.now() + backoffDelayMs(attempts)).toISOString();
    await db.prepare(`
      UPDATE zoho_sync_queue SET attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
      WHERE id = ?
    `).run(attempts, err.message, nextAttemptAt, now, row.id);

    await logEvent({
      orderId: row.order_id,
      eventType: 'ZOHO_SYNC_RETRY_FAILED',
      actorName: 'System (Zoho Retry Job)',
      notes: `Attempt #${attempts} failed: ${err.message}. Next retry at ${nextAttemptAt}.`
    });

    return { orderId: row.order_id, queueId: row.id, outcome: 'retry_scheduled', error: err.message, nextAttemptAt };
  }
}

/**
 * Sep 22, 2026: the split-invoicing counterpart to `processOne` above —
 * same shape (already-synced guard, rebuild-fresh-from-the-database
 * payload, success write-back, exponential backoff, give-up-and-notify),
 * targeting `order_split_sales_orders` instead of `orders`. Kept as its own
 * function rather than branching deep inside `processOne` so the primary
 * path — every row before this feature existed, and the overwhelming
 * majority since — stays exactly as it was, unread and unrisked by this.
 */
async function processSplitRetry(row) {
  try {
    // Same "never a second Sales Order" guard as processOne, scoped to
    // this split's own row instead of the orders table.
    const existing = await db
      .prepare('SELECT zoho_so_id, zoho_so_number FROM order_split_sales_orders WHERE order_id = ? AND invoicing_from = ?')
      .get(row.order_id, row.invoicing_from);
    if (existing && existing.zoho_so_id) {
      await db.prepare(`UPDATE zoho_sync_queue SET status = 'succeeded', updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), row.id);
      return { orderId: row.order_id, queueId: row.id, outcome: 'already_in_zoho', zohoSoNumber: existing.zoho_so_number };
    }

    // Rebuilt fresh, same reasoning as processOne: this split's own items
    // as they stand NOW, not a frozen snapshot from the original failure.
    const splitItems = await db
      .prepare(
        `SELECT oi.*, p.name as name, p.sku, p.zoho_item_id, p.unit
           FROM order_items oi
           LEFT JOIN products p ON oi.product_id = p.id
          WHERE oi.order_id = ? AND oi.invoicing_from = ?`
      )
      .all(row.order_id, row.invoicing_from);
    if (!splitItems.length) {
      throw new Error(`Order ${row.order_id} has no items left tagged for ${row.invoicing_from} — cannot retry this split's Zoho sync.`);
    }

    const payload = await buildZohoSalesOrderPayload(row.order_id, { items: splitItems, invoicingFrom: row.invoicing_from });
    if (!payload) {
      throw new Error(`Order ${row.order_id} no longer exists — cannot retry Zoho sync.`);
    }

    // Push intake_tin to the Zoho contact before retrying SO creation — mirrors processOne
    const tinOrder = await db.prepare('SELECT customer_id, intake_tin FROM orders WHERE id = ?').get(row.order_id);
    if (tinOrder?.intake_tin && tinOrder?.customer_id) {
      const tinResult = await setCustomerTin(tinOrder.customer_id, tinOrder.intake_tin);
      if (tinResult?.zohoError) {
        console.warn(`[ZOHO_RETRY] TIN for customer ${tinOrder.customer_id} not pushed to Zoho: ${tinResult.zohoError}`);
      }
    }

    const parentOrder = await db.prepare('SELECT zoho_so_id FROM orders WHERE id = ?').get(row.order_id);
    const otherSplits = await db
      .prepare('SELECT zoho_so_id FROM order_split_sales_orders WHERE order_id = ? AND invoicing_from <> ? AND zoho_so_id IS NOT NULL')
      .all(row.order_id, row.invoicing_from);
    const adoptedSplitSo = await findExistingManualSalesOrder(payload.getmeds_order_id, {
      invoicingFrom: row.invoicing_from,
      excludeSoIds: [parentOrder?.zoho_so_id, ...otherSplits.map((s) => s.zoho_so_id)]
    });
    const zohoResult = adoptedSplitSo ? { salesorder: adoptedSplitSo } : await zoho.createSalesOrder(payload);
    const now = new Date().toISOString();

    const txn = db.transaction(async () => {
      await db.prepare(`
        UPDATE order_split_sales_orders
           SET zoho_so_id = ?, zoho_so_number = ?, zoho_sync_status = 'synced', zoho_sync_error = NULL, updated_at = ?
         WHERE order_id = ? AND invoicing_from = ?
      `).run(zohoResult.salesorder.salesorder_id, zohoResult.salesorder.salesorder_number, now, row.order_id, row.invoicing_from);

      await db.prepare(`UPDATE zoho_sync_queue SET status = 'succeeded', updated_at = ? WHERE id = ?`).run(now, row.id);

      await logEvent({
        orderId: row.order_id,
        eventType: 'ZOHO_SYNC_RECOVERED',
        actorName: 'System (Zoho Retry Job)',
        notes: adoptedSplitSo
          ? `Adopted existing Zoho SO ${zohoResult.salesorder.salesorder_number} for ${row.invoicing_from} (matching Reference# ${payload.getmeds_order_id}).`
          : `Zoho SO created on retry attempt #${row.attempts + 1} for ${row.invoicing_from}: ${zohoResult.salesorder.salesorder_number}`
      });
    });
    await txn();

    if (adoptedSplitSo) {
      try {
        await require('./zohoSplitReconcileService').reconcileSplitOrders({
          orderId: row.order_id,
          actorName: 'System (Zoho Retry Job)',
          source: 'retry_adoption'
        });
      } catch (recErr) {
        console.warn(`[ZOHO_RETRY] post-adoption split reconcile failed for order ${row.order_id}:`, recErr.message);
      }
    }

    const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(row.order_id);
    if (order && order.medrep_id) {
      await notify({
        orderId: row.order_id,
        recipientIds: [order.medrep_id],
        message: `Order ${order.getmeds_order_id}'s ${row.invoicing_from} Sales Order sync recovered automatically.`,
        eventType: 'ZOHO_SYNC_RECOVERED',
        orderData: order
      });
    }

    return { orderId: row.order_id, queueId: row.id, outcome: 'succeeded' };
  } catch (err) {
    const now = new Date().toISOString();
    if (isZohoDailyLimitError(err)) {
      const nextAttemptAt = new Date(Date.now() + DAILY_LIMIT_DELAY_MS).toISOString();
      await db.prepare(`
        UPDATE zoho_sync_queue SET last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE id = ?
      `).run(err.message, nextAttemptAt, now, row.id);
      return { orderId: row.order_id, queueId: row.id, outcome: 'rate_limited', error: err.message, nextAttemptAt };
    }

    const attempts = row.attempts + 1;

    if (attempts >= MAX_ATTEMPTS) {
      await db.prepare(`
        UPDATE zoho_sync_queue SET status = 'failed_permanent', attempts = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(attempts, err.message, now, row.id);
      await db.prepare(`UPDATE order_split_sales_orders SET zoho_sync_status = 'failed', zoho_sync_error = ?, updated_at = ? WHERE order_id = ? AND invoicing_from = ?`)
        .run(err.message, now, row.order_id, row.invoicing_from);

      await logEvent({
        orderId: row.order_id,
        eventType: 'ZOHO_SYNC_FAILED_PERMANENT',
        actorName: 'System (Zoho Retry Job)',
        notes: `Gave up on ${row.invoicing_from} after ${attempts} attempts: ${err.message}`
      });

      const order = await db.prepare('SELECT * FROM orders WHERE id = ?').get(row.order_id);
      const mgmtIds = await getUserIdsByRole('management', 'admin');
      if (order && mgmtIds.length) {
        await notify({
          orderId: row.order_id,
          recipientIds: mgmtIds,
          message: `Order ${order.getmeds_order_id}'s ${row.invoicing_from} Sales Order could not be synced to Zoho after ${attempts} attempts. Manual intervention required.`,
          eventType: 'ZOHO_SYNC_FAILED_PERMANENT',
          orderData: order
        });
      }

      return { orderId: row.order_id, queueId: row.id, outcome: 'failed_permanent', error: err.message };
    }

    await noteZohoMissingInfo(row.order_id, err.message);

    const nextAttemptAt = new Date(Date.now() + backoffDelayMs(attempts)).toISOString();
    await db.prepare(`
      UPDATE zoho_sync_queue SET attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
      WHERE id = ?
    `).run(attempts, err.message, nextAttemptAt, now, row.id);

    await logEvent({
      orderId: row.order_id,
      eventType: 'ZOHO_SYNC_RETRY_FAILED',
      actorName: 'System (Zoho Retry Job)',
      notes: `Attempt #${attempts} on ${row.invoicing_from} failed: ${err.message}. Next retry at ${nextAttemptAt}.`
    });

    return { orderId: row.order_id, queueId: row.id, outcome: 'retry_scheduled', error: err.message, nextAttemptAt };
  }
}

/**
 * Process all eligible pending rows. Pass { force: true } to ignore each
 * row's backoff window (used by the on-demand admin/test endpoint).
 */
async function processQueue({ force = false } = {}) {
  if (!force) {
    const limitState = await zohoQuotaGuard.getDailyLimitStatus();
    if (limitState.limited) {
      return [];
    }
  }
  const now = new Date().toISOString();
  const rows = force
    ? await db.prepare(`SELECT * FROM zoho_sync_queue WHERE status = 'pending' ORDER BY created_at ASC`).all()
    : await db.prepare(`SELECT * FROM zoho_sync_queue WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at ASC`).all(now);

  const results = [];
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop -- intentionally sequential, low volume, avoids hammering Zoho concurrently
    const r = await processOne(row);
    results.push(r);
    if (r?.outcome === 'rate_limited') {
      await zohoQuotaGuard.tripDailyLimit(r.error);
      console.warn('[ZOHO_RETRY] Zoho daily API rate limit hit — stopping current queue sweep.');
      break;
    }
    if (r?.outcome === 'succeeded') {
      await zohoQuotaGuard.clearDailyLimit();
    }
  }
  return results;
}

let intervalHandle = null;

/** Start the background polling loop. No-op if already started. */
function start(intervalMs = parseInt(process.env.ZOHO_RETRY_INTERVAL_MS, 10) || 30000) {
  if (intervalHandle) return intervalHandle;
  intervalHandle = setInterval(() => {
    processQueue().catch((err) => console.error('[ZOHO_RETRY] queue processing error:', err.message));
  }, intervalMs);
  if (intervalHandle.unref) intervalHandle.unref();
  return intervalHandle;
}

function stop() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

module.exports = { enqueue, listQueue, processQueue, processOne, notYetApproved, start, stop, MAX_ATTEMPTS };
