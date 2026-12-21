'use strict';

const db = require('../db/database');
const zoho = require('../integrations/zoho');
const { isDryRunMode } = require('./zohoTestFlags');
const { logEvent } = require('./auditService');

/**
 * Split-invoicing orders: one GetMeds order, two Zoho Sales Orders.
 *
 * Sep 22, 2026. `orders.zoho_so_id`/`zoho_so_number`/`zoho_so_status`/
 * `zoho_invoice_id`/`zoho_invoice_number` and the four Zoho status-axis
 * columns stay exactly what they've always been — one Sales Order per order
 * row, read and written in dozens of places against 60,000+ existing
 * orders. This module does NOT touch any of that. It is the narrow,
 * additive piece that exists only for the rare order where a line item was
 * explicitly set to the OTHER `invoicing_from` entity: it groups an order's
 * items into "the primary entity's" (unchanged — still flows through every
 * existing orders-column code path) and "the other entity's" (new — lives
 * in order_split_sales_orders instead).
 *
 * An order with no split items never calls anything in this file that
 * writes anything: `groupItemsByInvoicingFrom` returns `splitItems: null`
 * and every caller is expected to skip straight to its existing,
 * unmodified single-Sales-Order path.
 */

const INVOICING_FROM_VALUES = ['2mg Incorporated', 'Getmeds Philippines Inc.'];

/**
 * Dec 21, 2026: a split row whose Sales Order was voided or deleted (zoho_so_status 'cancelled' /
 * 'deleted') is kept for the record — and so a later Zoho webhook about that Sales Order still
 * finds its own row instead of matching the order by its reference — but it is no longer part of
 * the order: Finance, Dispatch, the DR, completion and the Zoho pull all skip it.
 */
const REMOVED_SPLIT_STATUSES = ['cancelled', 'deleted'];
const ACTIVE_SPLIT_SQL = "COALESCE(zoho_so_status, '') NOT IN ('cancelled', 'deleted')";
const isActiveSplit = (row) => Boolean(row) && !REMOVED_SPLIT_STATUSES.includes(String(row.zoho_so_status || ''));

/**
 * Splits a resolved-items array into the order's PRIMARY entity (whatever
 * the order's own top-level `invoicing_from` holds) and, if any line names
 * the OTHER entity, that entity's items.
 *
 * Each item needs at least `invoicing_from` (may be null/undefined —
 * "follow the order") and whatever shape the caller otherwise uses.
 *
 * Returns `{ primaryItems, splitItems, splitInvoicingFrom }`. `splitItems`/
 * `splitInvoicingFrom` are `null` together whenever every item follows the
 * order — callers should branch on `if (splitItems)`, not a length check,
 * so "no split" reads the same whether there were 1 or 50 items.
 *
 * An item naming a value that isn't one of the two known entities (should
 * already be rejected by validation before this runs) is treated as
 * "follow the order" rather than silently dropped from both groups.
 */
function groupItemsByInvoicingFrom(items, orderInvoicingFrom) {
  const primaryItems = [];
  const splitItems = [];
  let splitInvoicingFrom = null;

  for (const item of items) {
    const itemEntity = item.invoicing_from || null;
    const isSplitLine =
      itemEntity &&
      INVOICING_FROM_VALUES.includes(itemEntity) &&
      itemEntity !== orderInvoicingFrom;

    if (isSplitLine) {
      splitItems.push(item);
      splitInvoicingFrom = itemEntity;
    } else {
      primaryItems.push(item);
    }
  }

  // Dec 7, 2026: if every line item was overridden to the other entity (0 items
  // left for the header's entity), promote that entity to be the single primary
  // instead of attempting a 0-item primary SO that Zoho rejects.
  if (primaryItems.length === 0 && splitItems.length > 0) {
    return {
      primaryItems: splitItems,
      splitItems: null,
      splitInvoicingFrom: null,
      primaryInvoicingFrom: splitInvoicingFrom
    };
  }

  return {
    primaryItems,
    splitItems: splitItems.length ? splitItems : null,
    splitInvoicingFrom: splitItems.length ? splitInvoicingFrom : null,
    primaryInvoicingFrom: orderInvoicingFrom || null
  };
}

/**
 * The split rows an order already has, keyed by invoicing_from for easy
 * lookup ({ '2mg Incorporated': row, ... }).
 */
async function getSplitsForOrder(orderId, { includeRemoved = false } = {}) {
  const rows = await db.prepare(
    `SELECT * FROM order_split_sales_orders WHERE order_id = ?${includeRemoved ? '' : ` AND ${ACTIVE_SPLIT_SQL}`} ORDER BY id`
  ).all(orderId);
  const byEntity = {};
  for (const row of rows) byEntity[row.invoicing_from] = row;
  return { rows, byEntity };
}

/**
 * Sep 22, 2026: the split's own dry-run fabrication — mirrors
 * orders.controller.js's buildDryRunSalesOrder exactly (same fields the
 * rest of this app reads: salesorder_id, salesorder_number, line_items,
 * ...), but suffixed so a dry-run primary and its dry-run split never
 * collide on the same fake id. Kept here rather than importing
 * orders.controller.js's version — that file requires this one, and going
 * back the other way risks a real circular require for no reason worth it.
 */
function buildDryRunSplitSalesOrder(payload, invoicingFrom) {
  const fakeId = `DRYRUN-${payload.getmeds_order_id}-${invoicingFrom.replace(/\s+/g, '')}`;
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
      notes: `[DRY RUN — nothing was sent to Zoho] Order No.: ${payload.getmeds_order_id} (${invoicingFrom})`,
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

/**
 * Creates the split entity's own Zoho Sales Order and records it in
 * order_split_sales_orders — the split's exact counterpart to
 * `zoho.createSalesOrder(primaryPayload)` + the write onto `orders.zoho_so_id`
 * that every existing call site already does for the primary.
 *
 * `primaryPayload` is whatever full payload the caller already built for
 * the primary entity (create()'s or syncOrderToZohoAndFinalize()'s own
 * zohoPayload) — this clones it and swaps in the split's own items/entity
 * rather than re-deriving every field (customer, delivery address, terms,
 * salesperson, division, etc.) a second time.
 *
 * Never throws: a failure is recorded on the row (`zoho_sync_status:
 * 'failed'`) and queued via `zohoRetryService.enqueue` with this entity's
 * name, the same fail-safe-not-fail-closed shape orders.controller.js
 * already uses for the primary — one entity's Zoho outage blocks neither
 * the other entity's Sales Order nor the order being created at all.
 */
async function createSplitSalesOrder({ orderId, getmedsOrderId, primaryPayload, splitItems, splitInvoicingFrom }) {
  // Required lazily — zohoRetryService requires this file (via
  // zohoPayloadBuilder's split-aware rebuild), so a top-level require here
  // would be circular.
  const zohoRetryService = require('./zohoRetryService');

  const now = new Date().toISOString();
  const splitPayload = { ...primaryPayload, items: splitItems, invoicing_from: splitInvoicingFrom };

  let zohoResult = null;
  let zohoError = null;
  let dryRun = false;
  if (isDryRunMode()) {
    // ZOHO_DRY_RUN=true — no HTTP call to Zoho is made at all, same
    // guarantee orders.controller.js's own dry-run branch gives the
    // primary. Without this, a split order under dry run would still make
    // one REAL Zoho call for its second entity even while the primary
    // correctly makes none.
    zohoResult = buildDryRunSplitSalesOrder(splitPayload, splitInvoicingFrom);
    dryRun = true;
  } else {
    try {
      zohoResult = await zoho.createSalesOrder(splitPayload);
    } catch (err) {
      zohoError = err.message;
      console.error(
        `[ORDER_SPLIT] createSalesOrder failed for ${getmedsOrderId} (${splitInvoicingFrom}) — order still created, queued for retry:`,
        err.message
      );
    }
  }

  // Dec 21, 2026: an earlier Sales Order for this entity was voided; the row is reused (one row
  // per entity per order) and starts over — the voided one's number stays in the order's trail.
  const removed = await db
    .prepare('SELECT id, zoho_so_number FROM order_split_sales_orders WHERE order_id = ? AND invoicing_from = ?')
    .get(orderId, splitInvoicingFrom);
  if (removed) {
    await db.prepare(
      `UPDATE order_split_sales_orders SET
         zoho_so_id = ?, zoho_so_number = ?, zoho_so_status = ?, zoho_sync_status = ?, zoho_sync_error = ?,
         zoho_invoice_id = NULL, zoho_invoice_number = NULL, zoho_order_status = NULL, zoho_invoiced_status = NULL,
         zoho_paid_status = NULL, zoho_shipped_status = NULL, zoho_package_id = NULL, zoho_package_number = NULL,
         zoho_shipment_id = NULL, zoho_shipment_number = NULL, payment_status = 'pending',
         payment_verified_by = NULL, payment_verified_at = NULL, updated_at = ?
       WHERE id = ?`
    ).run(
      zohoResult ? zohoResult.salesorder.salesorder_id : null,
      zohoResult ? zohoResult.salesorder.salesorder_number : null,
      zohoResult ? (zohoResult.salesorder.status || 'draft') : null,
      zohoResult ? (dryRun ? 'skipped' : 'synced') : 'failed',
      zohoError,
      now,
      removed.id
    );
    if (!zohoResult) {
      await zohoRetryService.enqueue({ orderId, payload: splitPayload, error: zohoError, invoicingFrom: splitInvoicingFrom });
    }
    return { splitId: removed.id, zohoResult, zohoError };
  }

  const inserted = await db
    .prepare(
      `INSERT INTO order_split_sales_orders (
         order_id, invoicing_from, zoho_so_id, zoho_so_number, zoho_so_status,
         zoho_sync_status, zoho_sync_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      orderId,
      splitInvoicingFrom,
      zohoResult ? zohoResult.salesorder.salesorder_id : null,
      zohoResult ? zohoResult.salesorder.salesorder_number : null,
      zohoResult ? (zohoResult.salesorder.status || 'draft') : null,
      zohoResult ? (dryRun ? 'skipped' : 'synced') : 'failed',
      zohoError,
      now,
      now
    );

  if (!zohoResult) {
    await zohoRetryService.enqueue({
      orderId,
      payload: splitPayload,
      error: zohoError,
      invoicingFrom: splitInvoicingFrom
    });
  }

  return { splitId: inserted.lastInsertRowid, zohoResult, zohoError };
}

/**
 * Oct 16, 2026: after Edit Items on an order Zoho already has, the PRIMARY
 * Sales Order is updated by the caller (its payload now carries only the
 * primary entity's lines). This is the other half: the split entity's own
 * Sales Order gets ITS lines. Before this, an item edit on a split order only
 * ever touched the primary Sales Order, so a change to a split line never
 * reached SO-xxxx for the other entity.
 *
 *   - a split Sales Order exists  -> update it with the split's current lines
 *   - split lines but no Sales Order yet -> create it (same as at approval)
 *   - no split lines left but a Sales Order exists -> left alone and reported;
 *     emptying a Sales Order in Zoho is a human decision
 *
 * Returns { action, note }. Never throws.
 */
async function pushItemsToSplit({ orderId, primaryPayload, actor = null }) {
  try {
    const order = await db.prepare('SELECT id, getmeds_order_id, invoicing_from FROM orders WHERE id = ?').get(orderId);
    if (!order) return { action: 'none', note: null };
    const allItems = await db.prepare(`
      SELECT oi.*, p.name as name, p.sku, p.zoho_item_id, p.unit
        FROM order_items oi LEFT JOIN products p ON oi.product_id = p.id
       WHERE oi.order_id = ?
    `).all(orderId);
    const { splitItems, splitInvoicingFrom } = groupItemsByInvoicingFrom(allItems, order.invoicing_from);
    const { rows, byEntity } = await getSplitsForOrder(orderId);

    if (!splitItems) {
      // Dec 21, 2026 (Aaron): no lines are left for the other company, so its Sales Order is
      // voided in Zoho instead of being left there (GM-20261221-0002 / SO-71976). Refused, and
      // left alone, if it already has an invoice or a package.
      const left = rows.find((r) => r.zoho_so_id);
      if (!left) return { action: 'none', note: null };
      const v = await voidSplitSalesOrder({ orderId, split: left, actor, reason: 'none of the order\'s lines are on it any more (Edit Items)' });
      return { action: v.ok ? 'voided' : 'failed', note: v.note };
    }

    // Dec 21, 2026: the lines moved to the OTHER company than the one the split was for (the
    // primary entity changed): the old split Sales Order goes, and a new one is made below.
    for (const r of rows) {
      if (r.invoicing_from !== splitInvoicingFrom && r.zoho_so_id) {
        await voidSplitSalesOrder({ orderId, split: r, actor, reason: `its lines now belong to ${splitInvoicingFrom}` });
      }
    }
    const existing = byEntity[splitInvoicingFrom];
    if (existing && existing.zoho_so_id) {
      if (isDryRunMode()) return { action: 'skipped', note: 'Dry run: the split Sales Order was not contacted.' };
      const total = splitItems.reduce((s, it) => s + (Number(it.line_total) || 0), 0);
      await zoho.updateSalesOrder(existing.zoho_so_id, {
        ...primaryPayload, items: splitItems, invoicing_from: splitInvoicingFrom, total_amount: total
      });
      return { action: 'updated', note: `${splitInvoicingFrom} Sales Order ${existing.zoho_so_number || existing.zoho_so_id} updated too.` };
    }

    const created = await createSplitSalesOrder({
      orderId, getmedsOrderId: order.getmeds_order_id, primaryPayload, splitItems, splitInvoicingFrom
    });
    return created.zohoError
      ? { action: 'failed', note: `The ${splitInvoicingFrom} Sales Order could not be created yet (${created.zohoError}); it is queued for retry.` }
      : { action: 'created', note: `${splitInvoicingFrom} Sales Order created for the split lines.` };
  } catch (err) {
    return { action: 'failed', note: `The split Sales Order could not be updated: ${err.message}` };
  }
}

/**
 * Dec 21, 2026 (Aaron): void a split order's second Sales Order in Zoho and take it off the order.
 *
 * WHY: an order approved as split (some lines invoiced from the other company) can later need to
 * be ONE Sales Order — a line was moved by mistake (GM-20261221-0002: one packaging line set to
 * 2mg made SO-71976). Edit Items moved the line back, but the second Sales Order stayed in Zoho,
 * and the Zoho pull then copied its line back into the order, billing the packaging twice.
 *
 * Void, not delete (zohoWriteLock.js never deletes). Refused when the Sales Order already has an
 * invoice, a package or a shipment — in Hub or in Zoho — because then goods or billing exist for
 * it and a person must undo those first. The row stays (zoho_so_status = 'cancelled') so the
 * record and later Zoho webhooks still resolve to it; every reader skips it (ACTIVE_SPLIT_SQL).
 *
 * Returns { ok, note, code }. Never throws.
 */
async function voidSplitSalesOrder({ orderId, split, actor = null, reason = '' }) {
  const label = split.zoho_so_number || split.zoho_so_id || `the ${split.invoicing_from} Sales Order`;
  try {
    if (!isActiveSplit(split)) return { ok: true, code: 'ALREADY_VOID', note: `${label} was already voided.` };
    const blockers = [];
    if (split.zoho_invoice_id || split.zoho_invoice_number) blockers.push(`invoice ${split.zoho_invoice_number || ''}`.trim());
    if (split.zoho_package_id) blockers.push('a package');
    if (split.zoho_shipment_id) blockers.push('a shipment');

    const dryRun = isDryRunMode() || String(split.zoho_so_id || '').startsWith('DRYRUN-');
    if (!blockers.length && split.zoho_so_id && !dryRun) {
      // What Zoho says now — an invoice made there directly never reached the Hub row.
      const so = (await zoho.getSalesOrder(split.zoho_so_id))?.salesorder;
      if (so) {
        const st = String(so.status || '').toLowerCase();
        if (['void', 'voided', 'cancelled'].includes(st)) {
          await markSplitRemoved(orderId, split, actor, `${label} is already void in Zoho`, reason, true);
          return { ok: true, code: 'ALREADY_VOID', note: `${label} was already void in Zoho; taken off the order.` };
        }
        const invs = (so.invoices || []).filter((i) => String(i.status || '').toLowerCase() !== 'void');
        if (invs.length) blockers.push(`invoice ${invs.map((i) => i.invoice_number).join(', ')}`);
        if ((so.packages || []).length) blockers.push('a package');
      }
    }
    if (blockers.length) {
      return {
        ok: false, code: 'SPLIT_HAS_DOCUMENTS',
        note: `${label} (${split.invoicing_from}) was NOT voided: it already has ${blockers.join(' and ')}. Undo that in Zoho first, then try again.`
      };
    }
    if (split.zoho_so_id && !dryRun) await zoho.voidSalesOrder(split.zoho_so_id);
    await markSplitRemoved(orderId, split, actor, dryRun ? `${label} taken off the order (dry run — Zoho not contacted)` : `${label} voided in Zoho`, reason, false);
    return { ok: true, code: 'VOIDED', note: `${label} (${split.invoicing_from}) voided in Zoho — the order is one Sales Order now.` };
  } catch (err) {
    console.error(`[ORDER_SPLIT] void failed for ${label} on order ${orderId}:`, err.message);
    return { ok: false, code: 'ZOHO_ERROR', note: `${label} could not be voided in Zoho: ${err.message}` };
  }
}

async function markSplitRemoved(orderId, split, actor, what, reason, alreadyVoid) {
  const now = new Date().toISOString();
  await db.prepare("UPDATE order_split_sales_orders SET zoho_so_status = 'cancelled', zoho_sync_error = NULL, updated_at = ? WHERE id = ?").run(now, split.id);
  await logEvent({
    orderId,
    eventType: 'ZOHO_SPLIT_SO_VOIDED',
    actorId: actor?.id || null,
    actorName: actor?.name || 'System',
    actorRole: actor?.role || null,
    notes: `[${split.invoicing_from}] ${what}${reason ? ` — ${reason}` : ''}. The order continues as one Sales Order.`,
    metadata: {
      invoicingFrom: split.invoicing_from, splitId: split.id, zohoSoId: split.zoho_so_id, zohoSoNumber: split.zoho_so_number,
      previousSoStatus: split.zoho_so_status, previousPaymentStatus: split.payment_status, alreadyVoid: Boolean(alreadyVoid)
    }
  });
}

/**
 * Sep 22, 2026: pushes ONE physical pack/ship action (per the business
 * decision — Dispatch enters one tracking number in GetMeds, not two) onto
 * every split entity's OWN Sales Order in Zoho, in addition to whatever
 * workflowV2Service.markPacked/.ship already did for the primary. Zoho
 * itself has no concept of "one shipment across two Sales Orders" — each
 * one needs its own package and its own shipment record — so this is what
 * makes that invisible to Dispatch: they press one button, and every
 * entity behind the order gets its own Zoho package/shipment with the same
 * date/courier/tracking number.
 *
 * `kind` is 'pack' or 'ship'. Never throws: one entity's Zoho failure is
 * logged and recorded on that split row, exactly like the primary's own
 * fail-safe-not-fail-closed pattern — it never blocks the other entity or
 * undoes what workflowV2Service already committed for the primary.
 */
async function pushDispatchActionToSplits({ orderId, kind, actor, dryRun, date, courier, trackingNumber }) {
  const { rows: splits } = await getSplitsForOrder(orderId);
  const results = [];
  const now = new Date().toISOString();

  for (const split of splits) {
    if (!split.zoho_so_id) {
      results.push({ invoicingFrom: split.invoicing_from, skipped: true, reason: 'no Sales Order yet' });
      continue;
    }
    try {
      if (kind === 'pack') {
        if (split.zoho_package_id) { results.push({ invoicingFrom: split.invoicing_from, skipped: true, reason: 'already packed' }); continue; }
        let pkg;
        if (dryRun) {
          pkg = { package_id: `DRYRUN-PKG-${orderId}-${split.invoicing_from.replace(/\s+/g, '')}`, package_number: `DRYRUN-PKG-${orderId}-${split.invoicing_from.replace(/\s+/g, '')}` };
        } else {
          const soRes = await zoho.getSalesOrder(split.zoho_so_id);
          const so = soRes && soRes.salesorder;
          const existing = (so?.packages || [])[0];
          pkg = existing || (await zoho.createPackageForSalesOrder(so, { date })).package;
        }
        await db.prepare(`UPDATE order_split_sales_orders SET zoho_package_id = ?, zoho_package_number = ?, updated_at = ? WHERE id = ?`)
          .run(pkg.package_id, pkg.package_number || null, now, split.id);
        await logEvent({
          orderId, eventType: 'ZOHO_PACKAGE_CREATED', actorId: actor.id, actorName: actor.name,
          notes: `[${split.invoicing_from}] Package ${pkg.package_number || ''} created from GetMeds${dryRun ? ' — dry run, Zoho not contacted' : ''}.`,
          metadata: { invoicingFrom: split.invoicing_from, splitId: split.id, zohoPackageId: pkg.package_id, source: 'getmeds', dryRun }
        });
        results.push({ invoicingFrom: split.invoicing_from, packageNumber: pkg.package_number || null });
      } else {
        if (split.zoho_shipment_id) { results.push({ invoicingFrom: split.invoicing_from, skipped: true, reason: 'already shipped' }); continue; }
        if (!split.zoho_package_id) { results.push({ invoicingFrom: split.invoicing_from, skipped: true, reason: 'not packed yet' }); continue; }
        let shipment;
        if (dryRun) {
          shipment = { shipment_id: `DRYRUN-SHP-${orderId}-${split.invoicing_from.replace(/\s+/g, '')}`, shipment_number: `SH-${orderId}-${split.invoicing_from.replace(/\s+/g, '')}` };
        } else {
          const created = await zoho.createShipmentForPackage({
            salesorderId: split.zoho_so_id, packageId: split.zoho_package_id,
            shipmentNumber: `SH-${orderId}-${split.invoicing_from.replace(/\s+/g, '')}`,
            date, deliveryMethod: courier, trackingNumber
          });
          shipment = created.shipmentorder;
        }
        await db.prepare(`UPDATE order_split_sales_orders SET zoho_shipment_id = ?, zoho_shipment_number = ?, zoho_shipped_status = 'shipped', updated_at = ? WHERE id = ?`)
          .run(shipment.shipment_id, shipment.shipment_number || null, now, split.id);
        await logEvent({
          orderId, eventType: 'ZOHO_DISPATCHED', actorId: actor.id, actorName: actor.name,
          notes: `[${split.invoicing_from}] Shipped via ${courier}, tracking ${trackingNumber} — same physical parcel as the order's own shipment${dryRun ? ' — dry run, Zoho not contacted' : ''}.`,
          metadata: { invoicingFrom: split.invoicing_from, splitId: split.id, zohoShipmentId: shipment.shipment_id, courier, trackingNumber, source: 'getmeds', dryRun }
        });
        results.push({ invoicingFrom: split.invoicing_from, shipmentNumber: shipment.shipment_number || null });
      }
    } catch (err) {
      console.error(`[ORDER_SPLIT] ${kind} failed for ${split.invoicing_from} on order ${orderId}:`, err.message);
      await db.prepare(`UPDATE order_split_sales_orders SET zoho_sync_error = ?, updated_at = ? WHERE id = ?`).run(err.message, now, split.id);
      results.push({ invoicingFrom: split.invoicing_from, error: err.message });
    }
  }

  return results;
}

module.exports = {
  INVOICING_FROM_VALUES,
  ACTIVE_SPLIT_SQL,
  isActiveSplit,
  voidSplitSalesOrder,
  groupItemsByInvoicingFrom,
  getSplitsForOrder,
  createSplitSalesOrder,
  pushItemsToSplit,
  pushDispatchActionToSplits
};
