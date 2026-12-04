const db = require('../db/database');
const zoho = require('../integrations/zoho');
const syncJobs = require('../services/syncJobs');
const { getSyncState, setSyncState } = require('../services/syncState');
const { hasColumn } = require('../services/schemaColumns');
const { isKnownCspProductName } = require('../constants/cspCatalog');

/**
 * GET /api/inventory/status
 *
 * Aug 27, 2026 (2): this used to call `zoho.listItems()` — a full,
 * multi-page live pull of the ENTIRE Zoho catalog — on every single page
 * view, and again automatically every 30 seconds (InventoryPage.jsx's
 * auto-refresh). That was the real cause of the reported lag: once a real
 * org has thousands of items, "just opening the page" meant waiting on a
 * dozen-plus sequential Zoho API round trips, repeated in the background
 * every 30 seconds even when nobody asked for a refresh.
 *
 * This is now a pure local read — zero calls to Zoho. It compares the
 * current local `stock` against `zoho_stock`/`zoho_price`, a snapshot
 * stored the last time `syncPullStock` (the "Pull from Zoho" button)
 * actually ran a live GET. That's the same tradeoff Zoho's own UI makes:
 * what you see is "as of the last sync," and pulling a fresh copy is an
 * explicit action, not something that happens silently on every page
 * load. `last_synced_at` (returned per product, plus the newest one as
 * `summary.last_synced_at`) tells you exactly how stale that snapshot is.
 */
/**
 * Sep 29, 2026: server-side pagination + filtering.
 *
 * Previously this did `SELECT * FROM products` (all 3,446 rows, all columns)
 * on every request and filtered/paginated in JS. With a 30-second auto-refresh
 * that was running across multiple browser sessions, this single endpoint was
 * generating ~12 GB/month in Supabase egress and depleting the NANO plan's
 * daily Disk IO budget — taking the entire system offline.
 *
 * Now it runs two small queries:
 *   1. A single-row aggregate (COUNT / SUM CASE) for the KPI summary — reads
 *      the index, not the full table.
 *   2. A LIMIT/OFFSET page of 25 rows, with an optional ILIKE search filter
 *      pushed down to the database.
 *
 * Response shape is unchanged except for the new `pagination` key, so the
 * frontend's summary cards and product table need no structural changes.
 */
async function getInventoryStatus(req, res) {
  try {
    const q = req?.query || {};
    const search = (q.search || '').trim();
    const stockFilter = (q.stock_filter || '').trim();
    const page   = Math.max(1, parseInt(q.page,  10) || 1);
    const limit  = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 25));
    const offset = (page - 1) * limit;

    // ── 1. Global KPI summary — aggregate over all products, no search filter.
    //       SUM CASE avoids a second scan; MAX(last_synced_at) replaces the
    //       JS loop that iterated every row to find the latest timestamp.
    const summary = await db.prepare(`
      SELECT
        COUNT(*)                                                    AS total_products,
        SUM(CASE
              WHEN zoho_item_id IS NOT NULL
               AND zoho_stock  IS NOT NULL
               AND CAST(zoho_stock AS NUMERIC) = CAST(stock AS NUMERIC)
              THEN 1 ELSE 0
            END)                                                    AS in_sync,
        SUM(CASE
              WHEN zoho_item_id IS NOT NULL
               AND zoho_stock  IS NOT NULL
               AND CAST(zoho_stock AS NUMERIC) != CAST(stock AS NUMERIC)
              THEN 1 ELSE 0
            END)                                                    AS mismatches,
        SUM(CASE
              WHEN stock IS NOT NULL AND CAST(stock AS NUMERIC) <= 15 AND CAST(stock AS NUMERIC) > 0
              THEN 1 ELSE 0
            END)                                                    AS low_stock,
        SUM(CASE
              WHEN stock IS NULL OR CAST(stock AS NUMERIC) <= 0
              THEN 1 ELSE 0
            END)                                                    AS out_of_stock,
        MAX(last_synced_at)                                         AS last_synced_at
      FROM products
    `).get();

    // ── 2. Filtered + paginated product rows.
    const whereClauses = [];
    const searchParams = [];
    if (search) {
      whereClauses.push('(name LIKE ? OR sku LIKE ?)');
      searchParams.push(`%${search}%`, `%${search}%`);
    }
    if (stockFilter === 'low_stock') {
      whereClauses.push('(stock IS NOT NULL AND CAST(stock AS NUMERIC) <= 15 AND CAST(stock AS NUMERIC) > 0)');
    } else if (stockFilter === 'out_of_stock') {
      whereClauses.push('(stock IS NULL OR CAST(stock AS NUMERIC) <= 0)');
    } else if (stockFilter === 'low_or_out') {
      whereClauses.push('(stock IS NULL OR CAST(stock AS NUMERIC) <= 15)');
    } else if (stockFilter === 'mismatches') {
      whereClauses.push('(zoho_item_id IS NOT NULL AND zoho_stock IS NOT NULL AND CAST(zoho_stock AS NUMERIC) != CAST(stock AS NUMERIC))');
    } else if (stockFilter === 'in_sync') {
      whereClauses.push('(zoho_item_id IS NOT NULL AND zoho_stock IS NOT NULL AND CAST(zoho_stock AS NUMERIC) = CAST(stock AS NUMERIC))');
    }
    const searchWhere = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    // Total matching rows (for pagination metadata).
    const countRow     = await db.prepare(
      `SELECT COUNT(*) AS total FROM products ${searchWhere}`
    ).get(...searchParams);
    const totalFiltered = Number(countRow.total);
    const totalPages    = Math.max(1, Math.ceil(totalFiltered / limit));

    // Only the columns the frontend actually renders — no SELECT *.
    const rows = await db.prepare(`
      SELECT id, name, sku, unit_price, unit,
             stock, zoho_stock, zoho_item_id, last_synced_at, is_active
      FROM   products
      ${searchWhere}
      ORDER  BY is_active DESC, name ASC
      LIMIT  ? OFFSET ?
    `).all(...searchParams, limit, offset);

    const products = rows.map((p) => {
      const hasZohoSnapshot = p.zoho_item_id != null && p.zoho_stock != null;
      let syncStatus = 'not_in_zoho';
      if (hasZohoSnapshot) {
        syncStatus = Number(p.zoho_stock) === Number(p.stock) ? 'in_sync' : 'mismatch';
      }
      return {
        id:            p.id,
        name:          p.name,
        sku:           p.sku,
        unit_price:    p.unit_price,
        unit:          p.unit,
        local_stock:   p.stock,
        zoho_stock:    p.zoho_stock,
        zoho_item_id:  p.zoho_item_id,
        last_synced_at: p.last_synced_at,
        sync_status:   syncStatus,
        is_active:     p.is_active === 1 || p.is_active === true ? 1 : 0,
      };
    });

    // Allow a 60-second private cache at the Vercel edge so rapid page
    // navigations within the same session don't re-hit the database.
    if (typeof res.set === 'function') {
      res.set('Cache-Control', 'private, max-age=60, stale-while-revalidate=120');
    }

    res.json({
      success: true,
      data: {
        mode:            zoho.mode,
        organization_id: process.env.ZOHO_ORG_ID || 'MOCK-ORG',
        summary: {
          total_products: Number(summary.total_products),
          in_sync:        Number(summary.in_sync        || 0),
          mismatches:     Number(summary.mismatches     || 0),
          low_stock:      Number(summary.low_stock      || 0),
          out_of_stock:   Number(summary.out_of_stock   || 0),
          not_in_zoho:    Number(summary.total_products || 0)
                          - Number(summary.in_sync      || 0)
                          - Number(summary.mismatches   || 0),
          last_synced_at: summary.last_synced_at,
        },
        pagination: { page, limit, total: totalFiltered, total_pages: totalPages },
        products,
      },
    });
  } catch (error) {
    console.error('Error fetching inventory status:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * POST /api/inventory/sync-pull
 * Pull stock levels from Zoho Inventory and reconcile the local database.
 *
 * Aug 27, 2026: previously this ONLY updated a product that already
 * existed locally with a matching SKU/name — a real Zoho item with no
 * local counterpart (i.e. every item not already in the 10-item demo
 * seed) was silently skipped, so "Pull from Zoho" against a real org
 * could report "0 updated" even with hundreds of real items in Zoho. Now
 * mirrors customers.controller.js's sync-from-zoho exactly: still a pure
 * READ from Zoho (zoho.listItems(), a GET — nothing is ever written back
 * to Zoho), but an item with no local match is INSERTED as a new local
 * product instead of being dropped, so it becomes selectable in the
 * MedRep order form. Matching, in priority order: an already-linked
 * zoho_item_id, then SKU, then name — same fields as before, just also
 * used to decide "was this already reconciled" rather than only "does an
 * update touch a row."
 */
/**
 * Shared reconciliation logic — INSERT new / UPDATE existing local
 * `products` rows from a list of Zoho items. Pure local DB writes; the Zoho
 * read that produced `zohoItems` already happened before this is called.
 * Used by both the original synchronous sync-pull endpoint below (unchanged
 * behavior/contract — tests/inventorySync.test.js asserts against it
 * directly) and the new background Quick Sync / Full Resync jobs
 * (startSyncJob), so the two can never quietly drift apart.
 */
async function reconcileItems(zohoItems, opts = {}) {
  const { onProgress } = opts;

  // Aug 27, 2026 (2): now also stamps zoho_stock/zoho_price — the
  // snapshot getInventoryStatus compares against without ever calling
  // Zoho itself. `stock` (Getmeds' own working count) is still set to
  // match Zoho at the moment of this explicit pull, same as before.
  //
  // Aug 31, 2026 (8): now also stamps is_active from Zoho's own item
  // `status` — this was never tracked before, so a product Zoho later
  // marked inactive (discontinued, whatever the reason) stayed selectable
  // in the order form forever, since `is_active` was set to 1 once at
  // insert and never touched again. Confirmed live: TestGM-20260831-0001
  // failed Zoho sync with "Inactive items cannot be added to the sales
  // order" for a product our local table still showed as active — Zoho's
  // own record for it had status: "inactive". Treat anything other than
  // the literal "inactive" (including a missing status, e.g. the test
  // fixtures in fixtures.js, which don't all set one) as active, so this
  // never flips a product off just because a field was absent.
  // Sep 14, 2026: each item's Zoho sales tax rides along in the SAME
  // statements, not a second UPDATE per item: this loop already costs one
  // round trip per item against Supabase, and a separate tax write would
  // double a sync that was cut four-fold to get here (see syncTx below).
  //
  // Only once the columns exist. A deploy ahead of the migration keeps the
  // exact statements it had before, so "Pull from Zoho" never breaks on a
  // column that is not there yet — see services/schemaColumns.js.
  const withTax = await hasColumn('products', 'tax_percentage');
  const withCsp = await hasColumn('products', 'is_csp');
  // Dec 4, 2026: the item's cost (Zoho purchase_rate) for Marketing Activities' ROMI, in the SAME
  // statement (no extra round trip), once the column exists. COALESCE keeps the last known cost when
  // Zoho leaves the field out; a missing cost is never written as 0.
  const withCost = await hasColumn('products', 'unit_cost');
  const costSet = withCost ? `, unit_cost = COALESCE(?, unit_cost), unit_cost_synced_at = CASE WHEN CAST(? AS DOUBLE PRECISION) IS NULL THEN unit_cost_synced_at ELSE datetime('now') END` : '';
  const updateStmt = db.prepare(withTax
    ? `UPDATE products SET stock = ?, zoho_stock = ?, zoho_price = ?, zoho_item_id = ?, is_active = ?,
              zoho_tax_id = ?, tax_name = ?, tax_percentage = ?${costSet}, last_synced_at = datetime('now') WHERE id = ?`
    : `UPDATE products SET stock = ?, zoho_stock = ?, zoho_price = ?, zoho_item_id = ?, is_active = ?${costSet}, last_synced_at = datetime('now') WHERE id = ?`);
  // Never overwrite existing products.is_csp on update; only tag newly created items.
  const insertCols = [
    'name', 'sku', 'unit_price', 'unit', 'stock', 'zoho_stock', 'zoho_price', 'zoho_item_id', 'is_active',
    ...(withTax ? ['zoho_tax_id', 'tax_name', 'tax_percentage'] : []),
    ...(withCsp ? ['is_csp'] : []),
    ...(withCost ? ['unit_cost'] : [])
  ];
  const insertPlaceholders = insertCols.map(() => '?').join(', ');
  const insertStmt = db.prepare(
    `INSERT INTO products (${insertCols.join(', ')}, last_synced_at)
     VALUES (${insertPlaceholders}, datetime('now'))
     ON CONFLICT (sku) DO NOTHING`
  );

  let updatedCount = 0;
  let createdCount = 0;
  let skippedCount = 0;
  let deactivatedCount = 0;
  let processed = 0;

  const syncTx = db.transaction(async () => {
    // Sep 3, 2026: the three match lookups and the is_active re-read are done
    // ONCE, up front, instead of once per item.
    //
    // Same reasoning as customers.controller.js's reconcileContacts — see the
    // long comment on RECONCILE_BATCH_SIZE there. Under better-sqlite3 these
    // were in-process calls against a local file; against Supabase each is a
    // network round trip. The live catalogue is 3,446 items, so the old shape
    // was ~14,000 sequential round trips — around ten minutes of pure waiting,
    // during which the progress bar showed nothing at all.
    //
    // The whole products table is ~3,400 rows of six small columns, so holding
    // it in three maps costs a couple of megabytes and one query. The writes
    // below are still per-row (an item can match by zoho_item_id, SKU or name,
    // and an insert can collide on SKU, so they cannot be collapsed into one
    // statement the way the customer upsert can) — but one round trip per item
    // instead of four is a four-fold cut, and it is the lookups that dominated.
    const byZohoId = new Map();
    const bySku = new Map();
    const byName = new Map();
    for (const p of await db.prepare('SELECT id, name, sku, zoho_item_id, is_active FROM products').all()) {
      if (p.zoho_item_id != null) byZohoId.set(String(p.zoho_item_id), p);
      if (p.sku != null) bySku.set(p.sku, p);
      if (p.name != null) byName.set(p.name, p);
    }

    /**
     * Keep the maps in step with what this transaction has already written.
     *
     * This is not bookkeeping for its own sake. The old code re-queried the
     * database on every item, so a row this loop had just inserted or updated
     * was immediately visible to the next item — and two Zoho items sharing a
     * SKU relied on exactly that, the second one matching the first's new row
     * and updating it rather than colliding on the UNIQUE index. Preloading
     * without this would silently turn those into skips.
     */
    function remember(row) {
      if (row.zoho_item_id != null) byZohoId.set(String(row.zoho_item_id), row);
      if (row.sku != null) bySku.set(row.sku, row);
      if (row.name != null) byName.set(row.name, row);
    }

    for (const item of zohoItems) {
      processed++;
      if (onProgress && processed % 100 === 0) onProgress(processed);

      const zohoStock = item.stock_on_hand ?? item.actual_available_stock ?? item.initial_stock ?? 0;
      const zohoPrice = item.rate ?? item.price ?? null;
      const isActiveFromZoho = item.status === 'inactive' ? 0 : 1;

      // The item's own sales tax, exactly as Zoho reports it on the item list
      // ("Vat" 12%, "No Tax" 0%). Zoho applies this to a Sales Order line
      // whatever the app sends, so the order form mirrors it.
      const taxId = item.tax_id ? String(item.tax_id) : null;
      const taxName = item.tax_name || null;
      const taxPct = item.tax_percentage === undefined || item.tax_percentage === null || item.tax_percentage === ''
        ? null
        : Number(item.tax_percentage);

      // Sep 3, 2026: `stock` is clamped at zero; `zoho_stock` is not.
      //
      // Zoho reports a NEGATIVE stock_on_hand for an oversold or backordered
      // item, which is a normal thing for it to say. `products.stock` carries
      // CHECK(stock >= 0), so writing that figure through raises a constraint
      // violation — and because this whole reconcile runs in one transaction,
      // a single backordered item aborted the ENTIRE inventory sync and wrote
      // nothing at all, with an error naming only the constraint. Verified:
      // one item at -5 and 3,445 good ones produced zero rows.
      //
      // The two columns mean different things, which is what makes clamping
      // right rather than a fudge: `zoho_stock` is the snapshot of what Zoho
      // said, kept exactly so getInventoryStatus can show the real position
      // (it is DOUBLE PRECISION with no CHECK, so it holds the negative
      // happily), while `stock` is Getmeds' own working count, which the
      // schema has always insisted cannot go below zero.
      const localStock = Math.max(0, Number(zohoStock) || 0);
      const cost = item.purchase_rate === undefined || item.purchase_rate === null || item.purchase_rate === ''
        ? null : Number(item.purchase_rate);
      // Zoho reports 0 when an item's cost was never filled in (seen live: 193 of 3,588 items), so 0 is
      // "no cost", not a real ₱0 cost; ROMI then shows as incomplete instead of all profit.
      const unitCost = cost !== null && Number.isFinite(cost) && cost > 0 ? cost : null;
      const costParams = withCost ? [unitCost, unitCost] : [];

      let existing = item.item_id ? byZohoId.get(String(item.item_id)) : undefined;
      if (!existing && item.sku) existing = bySku.get(item.sku);
      if (!existing && item.name) existing = byName.get(item.name);

      if (existing) {
        // `existing.is_active` is the cached value, kept current by the write
        // below — so an item deactivated earlier in this same run is not
        // counted as newly deactivated a second time, exactly as the old
        // per-item re-read behaved.
        if (!isActiveFromZoho && existing.is_active) deactivatedCount++;
        await updateStmt.run(...(withTax
          ? [localStock, zohoStock, zohoPrice, item.item_id || null, isActiveFromZoho, taxId, taxName, taxPct, ...costParams, existing.id]
          : [localStock, zohoStock, zohoPrice, item.item_id || null, isActiveFromZoho, ...costParams, existing.id]));
        existing.is_active = isActiveFromZoho;
        if (item.item_id) {
          existing.zoho_item_id = item.item_id;
          byZohoId.set(String(item.item_id), existing);
        }
        updatedCount++;
        continue;
      }

      // No local match — a real Zoho item Getmeds has never seen before.
      // Create it LOCALLY ONLY (this is still just a database INSERT on
      // our own products table; nothing is sent to Zoho).
      const name = item.name;
      const sku = item.sku || (item.item_id ? `ZOHO-${item.item_id}` : null);
      if (!name || !sku) { skippedCount++; continue; }

      const unitPrice = Number(zohoPrice ?? 0) || 0;
      const unit = item.unit || 'pc';

      const insertParams = [
        name, sku, unitPrice, unit, localStock, zohoStock, zohoPrice, item.item_id || null, isActiveFromZoho,
        ...(withTax ? [taxId, taxName, taxPct] : []),
        ...(withCsp ? [isKnownCspProductName(name) ? 1 : 0] : []),
        ...(withCost ? [unitCost] : [])
      ];
      const ins = await insertStmt.run(...insertParams);
      if (ins.changes > 0) {
        createdCount++;
        // Visible to the rest of this loop, same as the old per-item re-query
        // made it — see remember()'s comment above.
        remember({
          id: ins.lastInsertRowid,
          name,
          sku,
          zoho_item_id: item.item_id || null,
          is_active: isActiveFromZoho
        });
      } else {
        // A SKU collision (two Zoho items sharing a SKU, or a clash with an
        // existing local one under a different name) — skip that one row
        // rather than aborting the whole pull.
        skippedCount++;
      }
    }

    if (onProgress) onProgress(processed);
  });

  await syncTx();

  return { createdCount, updatedCount, skippedCount, deactivatedCount };
}

async function syncPullStock(req, res) {
  try {
    const zohoRes = await zoho.listItems();
    const zohoItems = zohoRes.items || [];

    const { createdCount, updatedCount, skippedCount, deactivatedCount } = await reconcileItems(zohoItems);

    // Aug 28, 2026: same safety-cap-truncation reporting added to
    // customers.controller.js's syncFromZoho — listItems shares the exact
    // same pagination helper, so it's just as capable of silently
    // stopping short of Zoho's real item count. See LiveZohoAdapter.js's
    // _paginatedList.
    const message = zohoRes.truncated
      ? `⚠️ Pulled ${zohoItems.length} item(s) from Zoho, but Zoho reported even MORE items exist beyond this ` +
        `pull's safety limit — this sync is INCOMPLETE (${createdCount} new, ${updatedCount} updated` +
        (skippedCount ? `, ${skippedCount} skipped` : '') + `). Nothing was written to Zoho. Contact whoever ` +
        'maintains this app so the safety cap can be raised further.'
      : `Pulled ${zohoItems.length} item(s) from Zoho — ${createdCount} new product(s), ${updatedCount} updated` +
        (skippedCount ? `, ${skippedCount} skipped` : '') +
        (deactivatedCount ? `, ${deactivatedCount} newly marked inactive (hidden from the order form)` : '') +
        '. Nothing was written to Zoho.';

    res.json({
      success: true,
      message,
      data: {
        total_from_zoho: zohoItems.length,
        created: createdCount,
        updated: updatedCount,
        skipped: skippedCount,
        updated_count: updatedCount,
        deactivated: deactivatedCount,
        truncated: !!zohoRes.truncated
      }
    });
  } catch (error) {
    console.error('Error in syncPullStock:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * POST /api/inventory/sync-pull/start?mode=quick|full
 *
 * Aug 28, 2026: added ALONGSIDE the plain POST /sync-pull above — that
 * endpoint is untouched (tests/inventorySync.test.js asserts its
 * synchronous, same-request contract directly), so this is purely
 * additive. Mirrors customers.controller.js's startSyncJob exactly — see
 * that function's comment for the mode semantics and job/progress design.
 * Still a pure READ (zoho.listItems()) — nothing here is ever written back
 * to Zoho.
 */
async function startSyncJob(req, res) {
  const mode = String(req.query.mode || '').toLowerCase();
  if (mode !== 'quick' && mode !== 'full') {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_MODE', message: 'Query param "mode" must be "quick" or "full".' }
    });
  }

  const job = syncJobs.createJob({ type: 'inventory', mode });

  if (mode === 'full') {
    // Doubled: fetch is the first half of the bar, the database write the
    // second. See the same comment in customers.controller.js's startSyncJob.
    const priorTotal = parseInt(await getSyncState('inventory_last_full_total'), 10);
    if (priorTotal > 0) syncJobs.updateProgress(job.id, { total: priorTotal * 2 });
  }

  res.status(202).json({ success: true, data: { job_id: job.id, mode } });

  (async () => {
    try {
      const opts = {
        onPage: ({ processed }) => syncJobs.updateProgress(job.id, { processed })
      };
      if (mode === 'quick') {
        const watermark = await getSyncState('inventory_last_modified_watermark');
        if (watermark) opts.sinceWatermark = watermark;
      }

      const zohoRes = await zoho.listItems({}, opts);
      const zohoItems = zohoRes.items || [];

      const fetched = zohoItems.length;
      syncJobs.updateProgress(job.id, { processed: fetched, total: fetched * 2 });

      const { createdCount, updatedCount, skippedCount } = await reconcileItems(zohoItems, {
        onProgress: (written) => syncJobs.updateProgress(job.id, { processed: fetched + written })
      });

      if (zohoRes.newWatermark) await setSyncState('inventory_last_modified_watermark', zohoRes.newWatermark);
      if (mode === 'full') {
        await setSyncState('inventory_last_full_sync_at', new Date().toISOString());
        await setSyncState('inventory_last_full_total', zohoItems.length);
      }

      syncJobs.finishJob(job.id, {
        mode,
        total_from_zoho: zohoItems.length,
        created: createdCount,
        updated: updatedCount,
        skipped: skippedCount,
        truncated: !!zohoRes.truncated,
        stopped_early: !!zohoRes.stoppedEarly
      });
    } catch (err) {
      console.error('[INVENTORY] background sync job failed:', err);
      syncJobs.failJob(job.id, err);
    }
  })();
}

/**
 * POST /api/inventory/adjust
 * Adjust stock LOCALLY only (Getmeds' own tracking). As of Aug 27, 2026
 * this never touches Zoho — Zoho Inventory is read-only from this app
 * (see getInventoryStatus/syncPullStock above). If this local count needs
 * to be reflected in Zoho, that adjustment is made directly in Zoho by a
 * human, then picked up here next time syncPullStock runs.
 */
async function adjustStock(req, res) {
  try {
    const { product_id, delta, reason } = req.body;
    if (!product_id || delta === undefined || isNaN(delta)) {
      return res.status(400).json({ success: false, message: 'product_id and numeric delta are required' });
    }

    const product = await db.prepare('SELECT * FROM products WHERE id = ?').get(product_id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const newStock = product.stock + Number(delta);
    if (newStock < 0) {
      return res.status(400).json({ success: false, message: `Cannot reduce stock below 0 (current: ${product.stock}, delta: ${delta})` });
    }

    await db.prepare('UPDATE products SET stock = ?, last_synced_at = datetime(\'now\') WHERE id = ?').run(newStock, product.id);

    res.json({
      success: true,
      message: `Local stock updated: ${product.name} is now ${newStock} (${delta > 0 ? '+' : ''}${delta}). This was NOT sent to Zoho — adjust the Zoho-side count directly in Zoho if needed.`,
      data: {
        product_id: product.id,
        old_stock: product.stock,
        new_stock: newStock,
        delta: Number(delta)
      }
    });
  } catch (error) {
    console.error('Error in adjustStock:', error);
    res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * GET /api/inventory/:itemId/warehouses
 * Live per-warehouse stock breakdown for a single product, fetched on-demand
 * from Zoho (not stored locally). Requires the product to have a zoho_item_id.
 */
async function getItemWarehouses(req, res, next) {
  try {
    const { itemId } = req.params;
    const row = await db.prepare('SELECT id, name, zoho_item_id FROM products WHERE id = ?').get(itemId);
    if (!row) return res.status(404).json({ success: false, error: 'Product not found.' });
    if (!row.zoho_item_id) {
      return res.status(422).json({ success: false, error: 'This product has no Zoho Item ID — run a sync first.' });
    }
    const result = await zoho.getItemWarehouses(row.zoho_item_id);
    res.json({ success: true, data: { warehouses: result.warehouses, product_name: row.name } });
  } catch (err) { next(err); }
}

/**
 * GET /api/inventory/:itemId/batches
 * Live batch tracking details for a single product, fetched on-demand from
 * Zoho. Returns an empty array when batch tracking is not enabled in Zoho.
 */
async function getItemBatches(req, res, next) {
  try {
    const { itemId } = req.params;
    const row = await db.prepare('SELECT id, name, zoho_item_id FROM products WHERE id = ?').get(itemId);
    if (!row) return res.status(404).json({ success: false, error: 'Product not found.' });
    if (!row.zoho_item_id) {
      return res.status(422).json({ success: false, error: 'This product has no Zoho Item ID — run a sync first.' });
    }
    const result = await zoho.getItemBatches(row.zoho_item_id);
    res.json({ success: true, data: { batches: result.batches, product_name: row.name } });
  } catch (err) { next(err); }
}

module.exports = {
  getInventoryStatus,
  syncPullStock,
  startSyncJob,
  adjustStock,
  getItemWarehouses,
  getItemBatches,
  // See customers.controller.js's __test__ export for why this exists.
  __test__: { reconcileItems }
};
