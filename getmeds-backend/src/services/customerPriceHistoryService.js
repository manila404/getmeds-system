'use strict';

const db = require('../db/database');
const zoho = require('../integrations/zoho');
const zohoQuotaGuard = require('./zohoQuotaGuard');
const { computeLine } = require('./lineAmounts');
const { hasColumn } = require('./schemaColumns');
const { isImportedRef } = require('./orderOrigin');

const PRICE_EPS = 0.05;
const HYDRATE_WINDOW_MONTHS = 18;
const MAX_HYDRATE_PER_CLICK = 5;
const MAX_HISTORY_PER_PRODUCT = 3;

function cutoffDateYmd(monthsBack = HYDRATE_WINDOW_MONTHS) {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - monthsBack);
  return d.toISOString().slice(0, 10);
}

/**
 * Pure price-comparison evaluator for a single order line.
 *
 * Compares the unit price entered on the current order against:
 *   1. The customer's most recent past order of the same medicine (`history[0]`)
 *   2. The catalog / approved list price (`listPrice`)
 */
function evaluateLinePrice({ currentPrice, listPrice, history = [] }) {
  const cur = Number(currentPrice ?? 0);
  const list = listPrice != null && Number(listPrice) > 0 ? Number(listPrice) : null;
  const last = history.length > 0 && history[0]?.unit_price != null ? Number(history[0].unit_price) : null;

  const vsListDiff = list != null ? Number((cur - list).toFixed(2)) : null;
  const vsListPct = list != null && list > 0 ? Number((((cur - list) / list) * 100).toFixed(1)) : null;
  const vsLastDiff = last != null ? Number((cur - last).toFixed(2)) : null;
  const vsLastPct = last != null && last > 0 ? Number((((cur - last) / last) * 100).toFixed(1)) : null;

  let verdict = 'no_baseline';
  if (cur <= 0) {
    verdict = 'freebie';
  } else if (last != null) {
    if (cur < last - PRICE_EPS) verdict = 'lower_than_last';
    else if (Math.abs(cur - last) <= PRICE_EPS) verdict = 'matches_last';
    else verdict = 'higher_than_last';
  } else if (list != null) {
    if (cur < list - PRICE_EPS) verdict = 'below_list_no_history';
    else if (Math.abs(cur - list) <= PRICE_EPS) verdict = 'at_list';
    else verdict = 'above_list';
  }

  const belowList = list != null && cur > 0 && cur < list - PRICE_EPS;
  const needsAttention = verdict === 'lower_than_last' || verdict === 'below_list_no_history';

  return {
    current_price: cur,
    list_price: list,
    last_price: last,
    vs_list_diff: vsListDiff,
    vs_list_pct: vsListPct,
    vs_last_diff: vsLastDiff,
    vs_last_pct: vsLastPct,
    below_list: belowList,
    verdict,
    needs_attention: needsAttention,
  };
}

/**
 * Compute repeat-customer summary + per-medicine historical prices for an order.
 * Pure local Postgres — ZERO Zoho API calls.
 */
async function getOrderPriceHistory(orderId) {
  const order = await db.prepare(`
    SELECT o.id, o.getmeds_order_id, o.customer_id, o.status, o.intake_source,
           o.division, o.is_inclusive_tax, c.name AS customer_name, c.zoho_contact_id
      FROM orders o
      LEFT JOIN customers c ON c.id = o.customer_id
     WHERE o.id = ?
  `).get(orderId);

  if (!order) return null;

  const items = await db.prepare(`
    SELECT oi.id AS order_item_id, oi.product_id, oi.quantity, oi.unit_price,
           oi.discount_amount, oi.line_total, oi.subtotal, oi.price_remark,
           p.name AS product_name, p.sku, p.unit, p.unit_price AS catalog_unit_price,
           p.zoho_price AS catalog_zoho_price
      FROM order_items oi
      LEFT JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = ?
     ORDER BY oi.id ASC
  `).all(order.id);

  // Attachment check: has the MedRep attached supporting approval docs (other / PO / GL)?
  const attachRow = await db.prepare(`
    SELECT
      COUNT(*)::int AS total_attachments,
      COUNT(*) FILTER (WHERE file_type IN ('other', 'purchase_order', 'gl'))::int AS supporting_doc_count,
      COUNT(*) FILTER (WHERE file_type = 'payment_proof')::int AS payment_proof_count
      FROM payment_proofs
     WHERE order_id = ?
       AND status <> 'rejected'
  `).get(order.id);

  const cutoff18m = cutoffDateYmd(HYDRATE_WINDOW_MONTHS);
  const hasDetailSyncedCol = await hasColumn('orders', 'zoho_detail_synced_at');

  // Repeat-customer stats (uses existing idx_orders_customer_id)
  let customerStats = {
    past_order_count: 0,
    hydrated_order_count: 0,
    last_order_date: null,
    unhydrated_recent_zoho_count: 0,
  };

  if (order.customer_id) {
    const detailNullClause = hasDetailSyncedCol ? 'AND o.zoho_detail_synced_at IS NULL' : '';
    const statsRow = await db.prepare(`
      SELECT
        COUNT(*)::int AS past_order_count,
        COUNT(*) FILTER (
          WHERE EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)
        )::int AS hydrated_order_count,
        MAX(COALESCE(NULLIF(o.sales_order_date, ''), LEFT(o.created_at, 10))) AS last_order_date,
        COUNT(*) FILTER (
          WHERE o.zoho_so_id IS NOT NULL
            ${detailNullClause}
            AND COALESCE(NULLIF(o.sales_order_date, ''), LEFT(o.created_at, 10)) >= ?
            AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)
        )::int AS unhydrated_recent_zoho_count
        FROM orders o
       WHERE o.customer_id = ?
         AND o.id <> ?
         AND o.draft_cancelled_at IS NULL
         AND o.status NOT IN ('draft', 'cancelled', 'deleted')
    `).get(cutoff18m, order.customer_id, order.id);

    if (statsRow) {
      customerStats = {
        past_order_count: Number(statsRow.past_order_count || 0),
        hydrated_order_count: Number(statsRow.hydrated_order_count || 0),
        last_order_date: statsRow.last_order_date || null,
        unhydrated_recent_zoho_count: Number(statsRow.unhydrated_recent_zoho_count || 0),
      };
    }
  }

  // Batched per-medicine past orders for this customer (1 query for all products on the order)
  const productIds = Array.from(new Set(items.map((it) => it.product_id).filter(Boolean)));
  const historyByProduct = new Map();

  if (order.customer_id && productIds.length > 0) {
    const pastRows = await db.prepare(`
      SELECT
        oi.product_id,
        oi.unit_price,
        oi.quantity,
        oi.discount_amount,
        oi.price_remark,
        o.id AS order_id,
        o.getmeds_order_id,
        o.zoho_so_number,
        o.intake_payment_terms,
        COALESCE(NULLIF(o.sales_order_date, ''), LEFT(o.created_at, 10)) AS order_date
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE o.customer_id = ?
        AND o.id <> ?
        AND o.draft_cancelled_at IS NULL
        AND o.status NOT IN ('draft', 'cancelled', 'deleted')
        AND oi.product_id = ANY(?)
      ORDER BY COALESCE(NULLIF(o.sales_order_date, ''), LEFT(o.created_at, 10)) DESC, o.id DESC
    `).all(order.customer_id, order.id, productIds);

    for (const row of pastRows) {
      const pid = row.product_id;
      if (!historyByProduct.has(pid)) historyByProduct.set(pid, []);
      const bucket = historyByProduct.get(pid);
      if (bucket.length >= MAX_HISTORY_PER_PRODUCT) continue;
      bucket.push({
        order_id: row.order_id,
        order_ref: row.zoho_so_number || row.getmeds_order_id,
        getmeds_order_id: row.getmeds_order_id,
        zoho_so_number: row.zoho_so_number || null,
        order_date: row.order_date,
        unit_price: Number(row.unit_price ?? 0),
        quantity: Number(row.quantity ?? 0),
        discount_amount: Number(row.discount_amount ?? 0),
        price_remark: row.price_remark || null,
        is_zoho_import: isImportedRef(row.getmeds_order_id),
      });
    }
  }

  const lines = items.map((it) => {
    const history = historyByProduct.get(it.product_id) || [];
    const listPrice =
      it.catalog_unit_price != null && Number(it.catalog_unit_price) > 0
        ? Number(it.catalog_unit_price)
        : it.catalog_zoho_price != null && Number(it.catalog_zoho_price) > 0
          ? Number(it.catalog_zoho_price)
          : null;

    const evaluation = evaluateLinePrice({
      currentPrice: it.unit_price,
      listPrice,
      history,
    });

    return {
      order_item_id: it.order_item_id,
      product_id: it.product_id,
      product_name: it.product_name || 'Unknown product',
      sku: it.sku || null,
      unit: it.unit || null,
      quantity: Number(it.quantity ?? 0),
      price_remark: it.price_remark || null,
      ...evaluation,
      history,
    };
  });

  const attentionCount = lines.filter((l) => l.needs_attention).length;
  const belowListCount = lines.filter((l) => l.below_list).length;
  const matchedPastCount = lines.filter((l) => l.history.length > 0).length;
  const missingApprovalDoc =
    belowListCount > 0 && Number(attachRow?.supporting_doc_count || 0) === 0;

  let zohoDailyLimited = false;
  try {
    const lim = await zohoQuotaGuard.getDailyLimitStatus();
    zohoDailyLimited = Boolean(lim?.limited);
  } catch {
    zohoDailyLimited = false;
  }

  return {
    order_id: order.id,
    getmeds_order_id: order.getmeds_order_id,
    customer_id: order.customer_id,
    customer_name: order.customer_name || null,
    is_repeat_customer: customerStats.past_order_count > 0,
    ...customerStats,
    attachments: {
      total: Number(attachRow?.total_attachments || 0),
      supporting_doc_count: Number(attachRow?.supporting_doc_count || 0),
      payment_proof_count: Number(attachRow?.payment_proof_count || 0),
    },
    summary: {
      line_count: lines.length,
      attention_count: attentionCount,
      below_list_count: belowListCount,
      matched_past_count: matchedPastCount,
      missing_approval_doc: missingApprovalDoc,
    },
    zoho_daily_limited: zohoDailyLimited,
    max_hydrate_batch: MAX_HYDRATE_PER_CLICK,
    lines,
  };
}

function lineDiscountAmount(line, subtotal) {
  if (line.discount_amount != null && line.discount_amount !== '') {
    return Math.max(0, Number(line.discount_amount) || 0);
  }
  const d = line.discount;
  if (typeof d === 'string' && d.trim().endsWith('%')) {
    return Math.max(0, (subtotal * (parseFloat(d) || 0)) / 100);
  }
  return Math.max(0, Number(d) || 0);
}

async function matchLocalProduct(line) {
  if (line.item_id) {
    const p = await db.prepare('SELECT id, tax_percentage, tax_name FROM products WHERE zoho_item_id = ? LIMIT 1').get(String(line.item_id));
    if (p) return p;
  }
  if (line.sku) {
    const p = await db.prepare('SELECT id, tax_percentage, tax_name FROM products WHERE LOWER(sku) = LOWER(?) LIMIT 1').get(String(line.sku));
    if (p) return p;
  }
  if (line.name) {
    const p = await db.prepare('SELECT id, tax_percentage, tax_name FROM products WHERE LOWER(name) = LOWER(?) LIMIT 1').get(String(line.name));
    if (p) return p;
  }
  return null;
}

/**
 * Option A — Strictly capped, on-demand Zoho history hydration.
 *
 * Pulls at most `MAX_HYDRATE_PER_CLICK` (5) recent unhydrated Zoho Sales Orders
 * for the order's customer (from the last 18 months), saves matched line items
 * permanently into `order_items`, and stamps `orders.zoho_detail_synced_at`.
 * Never touches order status/totals, and never calls Zoho if daily limit is active.
 */
async function hydrateCustomerZohoHistory(orderId, { maxOrders = MAX_HYDRATE_PER_CLICK } = {}) {
  const cap = Math.min(MAX_HYDRATE_PER_CLICK, Math.max(1, Number(maxOrders) || MAX_HYDRATE_PER_CLICK));

  const order = await db.prepare('SELECT id, customer_id FROM orders WHERE id = ?').get(orderId);
  if (!order) {
    const err = new Error('Order not found');
    err.status = 404;
    throw err;
  }
  if (!order.customer_id) {
    return {
      hydrated_count: 0,
      items_saved: 0,
      skipped_unmatched: 0,
      history: await getOrderPriceHistory(orderId),
    };
  }

  const limitState = await zohoQuotaGuard.getDailyLimitStatus();
  if (limitState?.limited) {
    const err = new Error('Zoho daily API limit is currently active. Using local history only until quota resets.');
    err.status = 429;
    err.code = 'ZOHO_DAILY_LIMIT';
    throw err;
  }

  const hasDetailSyncedCol = await hasColumn('orders', 'zoho_detail_synced_at');
  const hasTaxLabelCol = await hasColumn('order_items', 'tax_label');
  const hasLineTotalCol = await hasColumn('order_items', 'line_total');
  const cutoff18m = cutoffDateYmd(HYDRATE_WINDOW_MONTHS);
  const detailNullClause = hasDetailSyncedCol ? 'AND o.zoho_detail_synced_at IS NULL' : '';

  const candidates = await db.prepare(`
    SELECT o.id, o.zoho_so_id, o.zoho_so_number, o.is_inclusive_tax
      FROM orders o
     WHERE o.customer_id = ?
       AND o.id <> ?
       AND o.zoho_so_id IS NOT NULL
       ${detailNullClause}
       AND o.draft_cancelled_at IS NULL
       AND o.status NOT IN ('draft', 'cancelled', 'deleted')
       AND COALESCE(NULLIF(o.sales_order_date, ''), LEFT(o.created_at, 10)) >= ?
       AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)
     ORDER BY COALESCE(NULLIF(o.sales_order_date, ''), LEFT(o.created_at, 10)) DESC, o.id DESC
     LIMIT ?
  `).all(order.customer_id, order.id, cutoff18m, cap);

  let hydratedCount = 0;
  let itemsSaved = 0;
  let skippedUnmatched = 0;
  let stoppedByLimit = false;

  for (const cand of candidates) {
    let so = null;
    try {
      const res = await zoho.getSalesOrder(cand.zoho_so_id);
      so = res?.salesorder || res;
    } catch (err) {
      if (zohoQuotaGuard.isZohoDailyLimitError(err)) {
        await zohoQuotaGuard.tripDailyLimit(err.message);
        stoppedByLimit = true;
        break;
      }
      // Skip a deleted/missing SO without failing the rest of the batch, and stamp synced so we don't retry forever.
      const msg = String(err?.message || '').toLowerCase();
      if (hasDetailSyncedCol && (msg.includes('not found') || msg.includes('does not exist') || err?.status === 404)) {
        await db.prepare('UPDATE orders SET zoho_detail_synced_at = ? WHERE id = ?').run(new Date().toISOString(), cand.id);
      }
      continue;
    }

    if (!so) continue;

    const lineItems = Array.isArray(so.line_items) ? so.line_items : [];
    const isInclusive = typeof so.is_inclusive_tax === 'boolean' ? so.is_inclusive_tax : Boolean(Number(cand.is_inclusive_tax));
    const preparedRows = [];

    for (const li of lineItems) {
      const qty = Math.round(Number(li.quantity || 0));
      const rate = Number(li.rate);
      if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate)) {
        skippedUnmatched += 1;
        continue;
      }
      const prod = await matchLocalProduct(li);
      if (!prod) {
        skippedUnmatched += 1;
        continue;
      }
      const gross = qty * rate;
      const discountAmt = lineDiscountAmount(li, gross);
      const taxPct = li.tax_percentage != null ? Number(li.tax_percentage) || 0 : Number(prod.tax_percentage || 0);
      const computed = computeLine({
        quantity: qty,
        unitPrice: rate,
        discountAmount: discountAmt,
        taxPercent: taxPct,
        isInclusive,
      });
      preparedRows.push({
        product_id: prod.id,
        quantity: qty,
        unit_price: rate,
        subtotal: computed.subtotal,
        discount_amount: discountAmt,
        tax_percent: taxPct,
        tax_label: li.tax_name || prod.tax_name || (taxPct > 0 ? `VAT ${taxPct}%` : 'No Tax'),
        line_total: computed.lineTotal,
      });
    }

    const nowIso = new Date().toISOString();
    await db.transaction(async () => {
      // Double-check still empty inside tx so concurrent clicks never duplicate items
      const existing = await db.prepare('SELECT 1 AS ok FROM order_items WHERE order_id = ? LIMIT 1').get(cand.id);
      if (!existing && preparedRows.length > 0) {
        for (const r of preparedRows) {
          if (hasTaxLabelCol && hasLineTotalCol) {
            await db.prepare(`
              INSERT INTO order_items (order_id, product_id, quantity, unit_price, subtotal, discount_amount, tax_percent, tax_label, line_total)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(cand.id, r.product_id, r.quantity, r.unit_price, r.subtotal, r.discount_amount, r.tax_percent, r.tax_label, r.line_total);
          } else {
            await db.prepare(`
              INSERT INTO order_items (order_id, product_id, quantity, unit_price, subtotal, discount_amount, tax_percent)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(cand.id, r.product_id, r.quantity, r.unit_price, r.subtotal, r.discount_amount, r.tax_percent);
          }
          itemsSaved += 1;
        }
      }
      if (hasDetailSyncedCol) {
        await db.prepare('UPDATE orders SET zoho_detail_synced_at = ? WHERE id = ?').run(nowIso, cand.id);
      }
    });

    hydratedCount += 1;
  }

  const history = await getOrderPriceHistory(orderId);
  return {
    hydrated_count: hydratedCount,
    items_saved: itemsSaved,
    skipped_unmatched: skippedUnmatched,
    stopped_by_limit: stoppedByLimit,
    history,
  };
}

module.exports = {
  evaluateLinePrice,
  getOrderPriceHistory,
  hydrateCustomerZohoHistory,
  MAX_HYDRATE_PER_CLICK,
};
