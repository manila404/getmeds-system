const db = require('../db/database');
const { groupItemsByInvoicingFrom } = require('./orderSplitService');

/**
 * Aug 31, 2026: built to fix the "edited an order's items after a failed
 * Zoho sync, but the retry still sent the old item" bug.
 *
 * Before this file existed, `zoho_sync_queue.payload` was a one-time JSON
 * snapshot taken at the moment of the ORIGINAL failed sync attempt (see
 * orders.controller.js's `create`/`submit`, which each build their own
 * zohoPayload and hand it to zohoRetryService.enqueue()). Every later retry
 * — automatic or the manual "Retry Zoho Sync" button — just did
 * `JSON.parse(row.payload)` and resent that exact frozen payload. So the
 * PATCH /api/orders/:id/items "Edit Items" feature (added the same day, to
 * fix a bad line item like an inactive Zoho product) updated the order in
 * the database correctly, but had ZERO effect on what a retry actually sent
 * to Zoho — it kept resending the original, still-broken item forever,
 * until it gave up permanently after ZOHO_RETRY_MAX_ATTEMPTS.
 *
 * This function rebuilds the payload fresh from the order's CURRENT
 * database state (its customer + live order_items) every time it's called,
 * so zohoRetryService can call it right before each retry attempt instead
 * of trusting anything captured earlier. The shape matches exactly what
 * orders.controller.js's `create`/`submit` send on the first attempt.
 *
 * Returns null if the order no longer exists.
 *
 * Sep 22, 2026: `items` and `invoicingFrom` overrides added for split-
 * invoicing orders (see services/orderSplitService.js). A split's own retry
 * needs the SAME "rebuild fresh from the database, never replay a frozen
 * snapshot" guarantee this file exists for — just scoped to that split's
 * own subset of order_items and its own entity, instead of the whole
 * order. Called with neither override, this function is 100% unchanged:
 * every existing caller (the primary's own retry) keeps building the
 * whole-order payload exactly as before.
 */
async function buildZohoSalesOrderPayload(orderId, { items: itemsOverride, invoicingFrom: invoicingFromOverride } = {}) {
  const order = await db.prepare(`
    SELECT o.*, c.name as customer_name, c.type as customer_master_type, c.zoho_contact_id as customer_zoho_contact_id,
           u.salesperson as medrep_salesperson, u.division as medrep_division, u.sub_division as medrep_sub_division
    FROM orders o
    LEFT JOIN customers c ON o.customer_id = c.id
    LEFT JOIN users u ON o.medrep_id = u.id
    WHERE o.id = ?
  `).get(orderId);

  if (!order) return null;

  // Oct 16, 2026: with no override this is the PRIMARY Sales Order's payload,
  // so on a split order it carries only the primary entity's lines. Sending
  // every line pushed the split entity's items onto the primary Sales Order
  // in Zoho whenever Edit Items or Edit Details ran on a synced split order
  // (SO-68791 briefly showed CarboGet 450 that belongs on SO-68792). An order
  // with no split has no split lines, so its payload is unchanged.
  let primarySlice = false;
  let primaryInvoicingFrom = order.invoicing_from;
  let items = itemsOverride;
  if (!items) {
    const allItems = await db.prepare(`
      SELECT oi.*, p.name as name, p.sku, p.zoho_item_id, p.unit
      FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id
      WHERE oi.order_id = ?
    `).all(orderId);
    const grouped = groupItemsByInvoicingFrom(allItems, order.invoicing_from);
    primarySlice = Boolean(grouped.splitItems);
    primaryInvoicingFrom = grouped.primaryInvoicingFrom || order.invoicing_from;
    items = grouped.primaryItems;
  }

  // A split payload's total is that subset's own line totals, not the whole
  // order's — Zoho computes the Sales Order total from line_items itself
  // and never reads total_amount (see LiveZohoAdapter._buildSalesOrderBody),
  // so this only matters for this app's own bookkeeping.
  const totalAmount = (itemsOverride || primarySlice)
    ? items.reduce((sum, it) => sum + (Number(it.line_total) || 0), 0)
    : order.total_amount;

  return {
    getmeds_order_id: order.getmeds_order_id,
    customer_name: order.customer_name,
    customer_type: order.customer_type,
    customer_master_type: order.customer_master_type,
    zoho_customer_id: order.customer_zoho_contact_id || null,
    total_amount: totalAmount,
    delivery_address: order.delivery_address,
    items,
    doctor_name: order.intake_doctor,
    order_source: order.intake_source,
    invoicing_from: invoicingFromOverride || primaryInvoicingFrom,
    // Sep 2, 2026: the Salesperson of the MedRep who owns the order. Read
    // fresh here like everything else in this function — if the rep's
    // division or display name was corrected after the failed sync, the
    // retry sends the corrected string rather than the one that failed.
    // That is the entire point of rebuilding the payload instead of
    // replaying the stored snapshot.
    //
    // Sep 11, 2026: the ORDER's own Salesperson wins when it has one, same as
    // submit() does. A rep can cover several Salespersons now and picks one
    // per order; a retry falling back to the account would resend the rep's
    // primary instead of the one this order was actually raised under.
    salesperson_name: order.salesperson || order.medrep_salesperson || null,
    // Same row, same reason as salesperson above — a division corrected
    // after a failed sync is picked up by the retry.
    // Oct 6, 2026: the order's own Division and Sub-division first, the account's only as a
    // fallback, exactly as approval sends them (orders.controller.js). A resent order used to
    // take the MedRep's account values, so a retry could send something the order never had.
    division: order.division || order.medrep_division || null,
    sub_division: order.sub_division || order.medrep_sub_division || null,
    // Sep 14, 2026: Headquarter, from the order row (absent before the
    // migration adds the column, and then simply not sent).
    headquarter: order.headquarter || null,
    // Sep 8, 2026: Delivery Method and Terms — matches the shape create()/
    // submit() now send on the first attempt (see orders.controller.js),
    // so a retry sends the same fields rather than a stale, narrower shape.
    delivery_method: order.intake_delivery_method || null,
    terms: order.intake_terms || null,
    // Sep 8, 2026 (2): Payment Terms — same reasoning, same raw-string shape.
    payment_terms: order.intake_payment_terms || null,
    // Sep 9, 2026: see orders.controller.js — a retry must send the same
    // Expected Shipment Date the first attempt did, which is the entire
    // reason this file rebuilds from the database instead of replaying a
    // frozen snapshot.
    expected_shipment_date: order.intake_expected_shipment_date || null,
    // Sep 8, 2026 (3): GM Lead ID — set once at create() time (see
    // orders.controller.js's gmLeadId note) and simply read back here,
    // like everything else in this rebuild — `SELECT o.*` above already
    // picks it up now that it's a real column.
    gm_lead_id: order.gm_lead_id || null,
    // Oct 9, 2026: the warehouse Management picked at approval (orders.fulfil_warehouse_id).
    // Read fresh like everything else, so a retry or an edit sends the same one.
    warehouse_id: order.fulfil_warehouse_id || null,
    // Nov 14, 2026: VAT inside the price (inclusive) or on top (exclusive). Edit Items, Edit Details
    // and every retry build their payload here, and this was missing, so Zoho fell back to adding
    // the VAT on top: GM-20261113-0056 went from ₱7,800 to ₱8,736 when Management edited its items.
    // Unknown (no column) is not sent, which Zoho treats as before.
    is_inclusive_tax: order.is_inclusive_tax == null ? undefined : Boolean(Number(order.is_inclusive_tax))
  };
}

module.exports = { buildZohoSalesOrderPayload };
