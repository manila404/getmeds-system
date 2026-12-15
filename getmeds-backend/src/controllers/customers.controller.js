const db = require('../db/database');
const zoho = require('../integrations/zoho');
const { isDryRunMode, getTestCustomerZohoIds } = require('../services/zohoTestFlags');
const syncJobs = require('../services/syncJobs');
const { getSyncState, setSyncState } = require('../services/syncState');
const { setCustomerTin, extractZohoContactCompliance } = require('../services/customerTinService');
const customerCreate = require('../services/customerCreateService');
const heldRequests = require('../services/heldCustomerRequestService');
const customerZohoUpdate = require('../services/customerZohoUpdateService');
const { teamScopeSql } = require('../services/teamScopeService');

// Purely local classification tag for the Clients Directory (Aug 27, 2026).
// Kept strictly separate from `type` (credit/direct), which continues to
// drive payment-workflow routing unchanged — see schema.sql/migrate.js.
const ALLOWED_CATEGORIES = ['doctor', 'hospital', 'distributor', 'pwd', 'patient'];
const DEFAULT_PAGE_SIZE = 25;

// Nov 12, 2026: what a MedRep or Team Lead may read about a client. An allow-list rather than
// a deny-list so a column added to `customers` later is hidden from them until someone decides
// otherwise. Left out on purpose: tin, zoho_contact_id, credit_limit, outstanding_receivable,
// the pending-push payload and error, source, and last_synced_at.
const SALES_VISIBLE_FIELDS = [
  'id', 'name', 'type', 'category', 'contact_person', 'contact_number', 'address',
  'email', 'is_active', 'is_test_customer'
];
// Nov 12, 2026: a Zoho contact's phone number. This org keeps it in the mandatory custom field
// "Contact Number" (cf_contact_number), the one Zoho shows on the contact and the one this app
// writes when it creates a customer. The standard Phone and Mobile fields are usually empty, and
// reading only those left the directory blank for most clients (e.g. Rudy Jalasco).
const zohoContactNumber = (contact) =>
  [contact.cf_contact_number_unformatted, contact.cf_contact_number, contact.phone, contact.mobile]
    .map((v) => String(v == null ? '' : v).trim())
    .find(Boolean) || null;

// The first address on a Zoho contact that actually has something in it. Zoho sends an address
// object even when it is empty, so "billing or else shipping" never reached the shipping one.
const zohoAddressText = (contact) => {
  for (const a of [contact.billing_address, contact.shipping_address]) {
    if (!a) continue;
    const text = [a.address, a.street2, a.city, a.state, a.zip, a.country]
      .map((v) => String(v == null ? '' : v).trim()).filter(Boolean).join(', ');
    if (text) return text;
  }
  return null;
};

const pickSalesFields = (row) =>
  SALES_VISIBLE_FIELDS.reduce((out, k) => (k in row ? { ...out, [k]: row[k] } : out), {});

/**
 * GET /api/customers
 * Admin/management view of every local customer — the Clients Directory —
 * tagged with where it came from (source: 'zoho' vs 'local'), its Credit/
 * Direct payment type, its optional local category (doctor/hospital/
 * distributor/pwd), and whether it is the one customer currently allowed
 * to be used for a live Zoho Sales Order (see ZOHO_TEST_CUSTOMER_ID /
 * checkTestCustomerGate in orders.controller.js).
 * This is a broader view than orders.controller.js's getCustomers, which
 * is what the MedRep order-creation dropdown actually uses and is
 * filtered down to just the allowed test customer while the gate is on.
 *
 * Supports server-side pagination (?page, ?limit — defaults to 25/page,
 * matching the Inventory page) plus optional ?search (matches name/
 * contact_person/contact_number), ?category, and ?type filters.
 */
async function getCustomersOverview(req, res, next) {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || DEFAULT_PAGE_SIZE));
    const offset = (page - 1) * limit;

    const search = (req.query.search || '').trim();
    const category = (req.query.category || '').trim().toLowerCase();
    const type = (req.query.type || '').trim().toLowerCase();
    // Sep 2, 2026: ?status=active|inactive|all. Defaults to 'active', which
    // is exactly what this endpoint did before the filter existed — the
    // difference is that the inactive ones are now reachable at all.
    // `is_active` mirrors Zoho's own contact status (reconcileContacts
    // below); before that mirroring landed, every row read as active and
    // this filter would have had nothing to show.
    // Nov 12, 2026: MedReps and Team Leads get the directory read-only. They always see active
    // clients only (the inactive filter is Management's cleanup tool, and an inactive client
    // cannot go on a Sales Order anyway), and the row is cut down to what is needed to find and
    // recognise a client — see SALES_VISIBLE_FIELDS.
    const viewerRole = String((req.user && req.user.role) || '').toLowerCase();
    const isSalesViewer = viewerRole === 'medrep' || viewerRole === 'team_lead';
    // Nov 14, 2026: Dispatch (which includes Pharmacy) reads it the same way, read-only, so the
    // pharmacist can look a client up and backtrack their orders and prescriptions.
    const isReadOnlyViewer = isSalesViewer || viewerRole === 'dispatch';
    const status = isReadOnlyViewer ? 'active' : (req.query.status || 'active').trim().toLowerCase();

    const where = [];
    const params = [];
    if (status === 'active') where.push('is_active = 1');
    else if (status === 'inactive') where.push('is_active = 0');
    // 'all' adds no clause.

    // ?mine=1 — "my customers": clients that appear on an order in the viewer's own scope. A
    // customer has no owner column, so the order history is the tie. MedRep: orders they own or
    // raised. Team Lead: their own plus their team's, via the same teamScopeSql the My Team
    // dashboard uses, so the two screens can never disagree about whose orders count.
    if (isSalesViewer && ['1', 'true'].includes(String(req.query.mine || '').toLowerCase())) {
      const viewerId = req.user.id;
      const scope = viewerRole === 'team_lead'
        ? await teamScopeSql(viewerId, 'o')
        : { sql: '(o.medrep_id = ? OR o.raised_by_id = ?)', params: [viewerId, viewerId] };
      where.push(`id IN (SELECT o.customer_id FROM orders o WHERE ${scope.sql})`);
      params.push(...scope.params);
    }

    if (search) {
      where.push('((name LIKE ? OR contact_person LIKE ? OR contact_number LIKE ?) OR word_similarity(?, name) > 0.3)');
      const like = `%${search}%`;
      params.push(like, like, like, search);
    }
    if (category) {
      if (category === 'uncategorized') {
        where.push('category IS NULL');
      } else if (ALLOWED_CATEGORIES.includes(category)) {
        where.push('category = ?');
        params.push(category);
      }
    }
    if (type === 'credit' || type === 'direct') {
      where.push('type = ?');
      params.push(type);
    }
    // Nov 14, 2026: ?rx=1 — clients with a prescription on file on any of their orders. Only about
    // 400 of the clients carry a category tag, so for Pharmacy this is the reliable way to find
    // the ones whose orders needed a prescription.
    if (['1', 'true'].includes(String(req.query.rx || '').toLowerCase())) {
      where.push(`id IN (SELECT o.customer_id FROM orders o JOIN payment_proofs p ON p.order_id = o.id
                          WHERE p.file_type = 'prescription' AND p.deleted_at IS NULL)`);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const orderBy = search ? `word_similarity(?, name) DESC, name ASC` : `name ASC`;
    const orderByExtra = search ? [search] : [];

    const total = (await db.prepare(`SELECT COUNT(*) AS count FROM customers ${whereSql}`).get(...params)).count;
    const customers = await db
      .prepare(`SELECT * FROM customers ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .all(...params, ...orderByExtra, limit, offset);

    // Aug 31, 2026 (6): reads the full list now (TEST-CUSTOMER_1/2/3), not
    // just one id — see zohoTestFlags.js. Every designated test customer
    // gets the "Test" badge in this Directory, not only the first.
    const testZohoIds = getTestCustomerZohoIds();
    res.json({
      success: true,
      data: {
        customers: customers.map((c) => {
          const row = { ...c, is_test_customer: testZohoIds.includes(c.zoho_contact_id) };
          return isReadOnlyViewer ? pickSalesFields(row) : row;
        }),
        test_customer_gate_enabled: testZohoIds.length > 0,
        configured_test_zoho_contact_ids: testZohoIds,
        zoho_dry_run_enabled: isDryRunMode(),
        pagination: {
          total,
          page,
          limit,
          pages: Math.max(1, Math.ceil(total / limit))
        }
      }
    });
  } catch (err) { next(err); }
}

/**
 * GET /api/customers/stats
 *
 * Aug 27, 2026 (2): the Clients Directory page originally fetched its four
 * KPI counts (Total/Credit/Direct/Uncategorized) as four separate
 * `GET /api/customers?limit=1` requests, each a full HTTP round trip just
 * to read a `pagination.total`. This does the same four counts as one
 * grouped local query — one request, one round trip, instead of five
 * (this call plus the paginated list) on every page load.
 */
async function getCustomerStats(req, res, next) {
  try {
    const row = await db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN type = 'credit' THEN 1 ELSE 0 END) AS credit,
           SUM(CASE WHEN type = 'direct' THEN 1 ELSE 0 END) AS direct,
           SUM(CASE WHEN category IS NULL THEN 1 ELSE 0 END) AS uncategorized
         FROM customers
         WHERE is_active = 1`
      )
      .get();

    // Sep 2, 2026: the KPI cards keep counting ACTIVE clients — that is what
    // "Total Clients" has always meant here and changing it silently would
    // move a number people read every day. The active/inactive split is
    // reported alongside instead, so the Status filter can show how many it
    // would reveal without redefining anything above it.
    const split = await db
      .prepare(
        `SELECT
           SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN is_active = 0 THEN 1 ELSE 0 END) AS inactive
         FROM customers`
      )
      .get();

    res.json({
      success: true,
      data: {
        total: row.total || 0,
        credit: row.credit || 0,
        direct: row.direct || 0,
        uncategorized: row.uncategorized || 0,
        active: split.active || 0,
        inactive: split.inactive || 0
      }
    });
  } catch (err) { next(err); }
}

/**
 * PATCH /api/customers/:id/category
 * Sets (or clears, with category: null) a customer's local classification
 * tag — doctor/hospital/distributor/pwd. Pure local UPDATE against the
 * `customers` table; nothing is ever sent to Zoho, and `type` (credit/
 * direct) is never touched by this endpoint.
 */
async function updateCustomerCategory(req, res, next) {
  try {
    const { id } = req.params;
    let { category } = req.body || {};

    if (category !== null && category !== undefined) {
      category = String(category).trim().toLowerCase();
      if (category === '') category = null;
    }
    if (category !== null && category !== undefined && !ALLOWED_CATEGORIES.includes(category)) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_CATEGORY',
          message: `category must be one of: ${ALLOWED_CATEGORIES.join(', ')}, or null to clear`
        }
      });
    }

    const customer = await db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!customer) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Customer not found' } });
    }

    await db.prepare('UPDATE customers SET category = ? WHERE id = ?').run(category ?? null, id);
    const updated = await db.prepare('SELECT * FROM customers WHERE id = ?').get(id);

    res.json({ success: true, data: { customer: updated } });
  } catch (err) { next(err); }
}

/**
 * PATCH /api/customers/:id/tin
 *
 * Sep 8, 2026: Zoho refuses to create a Sales Order for a "business"
 * sub-type contact with no value in its `cf_tin` custom field (TIN — Tax
 * Identification Number, a Philippines BIR requirement). Confirmed live
 * against this org: there is no Sales-Order-level alternative — TIN can
 * only be set on the Zoho contact itself. Until now the only fix was a
 * human editing the contact directly in Zoho.
 *
 * This is a DELIBERATE, narrow, signed-off exception to this app's
 * otherwise create-only Zoho write policy (see ZohoAdapter.js's header
 * comment). The Zoho call this triggers, zoho.updateContactTin(), can ONLY
 * ever set the cf_tin custom field on a contact — nothing else about the
 * contact is touched, and there is no path from this endpoint to any other
 * Zoho write.
 *
 * The local save always happens first and always succeeds on its own —
 * the Zoho push is soft-gated, same fail-safe shape as getZohoAddress
 * above: a local-only customer (no zoho_contact_id) or a Zoho hiccup
 * (network, Zoho down, bad id) never blocks saving the TIN here, it just
 * means Zoho doesn't have it yet. The response says whether the push
 * actually landed (`zoho_pushed`) so the caller can tell the difference.
 *
 * Clearing the field locally (tin: null or '') is NOT pushed to Zoho —
 * same "omitted/blank is never sent as an overwrite" convention already
 * used for every other custom field in LiveZohoAdapter.createSalesOrder.
 * If the TIN also needs clearing in Zoho, that's still a human, in Zoho.
 */
async function updateCustomerTin(req, res, next) {
  try {
    const { id } = req.params;
    let { tin } = req.body || {};
    tin = tin === null || tin === undefined ? null : String(tin).trim();
    if (tin === '') tin = null;

    const customer = await db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    if (!customer) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Customer not found' } });
    }

    // Sep 9, 2026: the local write + soft-gated Zoho push moved to
    // services/customerTinService.js, so the order form (which now collects a
    // TIN too — see orders.controller.js's create) runs the same code rather
    // than a second copy of a Zoho write.
    //
    // One deliberate behaviour difference: the service is a no-op when the
    // value is unchanged, so re-saving the same TIN no longer makes a
    // pointless Zoho call. The response shape is unchanged.
    const result = await setCustomerTin(id, tin);

    res.json({
      success: true,
      data: { customer: result.customer, zoho_pushed: result.zohoPushed, zoho_error: result.zohoError }
    });
  } catch (err) { next(err); }
}

/**
 * POST /api/customers/sync-from-zoho
 * Read-only pull: fetches contacts from Zoho (zoho.listContacts(), a GET)
 * and mirrors them into the local `customers` table — inserts new ones,
 * refreshes existing ones matched by zoho_contact_id. This NEVER writes
 * anything to Zoho; it is the read-side counterpart of the restriction
 * that createSalesOrder can no longer create or look up a Zoho contact.
 *
 * `type` (credit/direct) is inferred heuristically from Zoho's
 * customer_sub_type (business -> credit, else direct) since Zoho has no
 * equivalent of Getmeds' credit-vs-direct-patient distinction — an admin
 * can correct it locally afterwards if needed. This heuristic doesn't
 * matter for the single-TEST-customer safety gate itself, which keys off
 * zoho_contact_id, not type.
 */
/**
 * Shared reconciliation logic — INSERT new / UPDATE existing local
 * `customers` rows from a list of Zoho contacts. Pure local DB writes; the
 * Zoho read that produced `contacts` already happened before this is
 * called. Used by both the original synchronous sync-from-zoho endpoint
 * below (unchanged behavior/contract — tests/customersSync.test.js asserts
 * against it directly) and the new background Quick Sync / Full Resync
 * jobs (startSyncJob), so the two can never quietly drift apart.
 */
/**
 * How many contacts go into one round trip.
 *
 * Sep 3, 2026. This constant is the whole reason this function was rewritten,
 * so it is worth writing down why it exists.
 *
 * Until today this function walked `contacts` one at a time, issuing a SELECT
 * and then an INSERT or UPDATE per contact. Under better-sqlite3 those were
 * synchronous in-process calls against a local file — microseconds each — so
 * 95,000 contacts cost a second or two and nobody ever noticed the shape.
 *
 * Against Supabase every one of those is a network round trip. A Full Resync
 * of the live org is 94,985 contacts, so the old loop was ~190,000 sequential
 * round trips. At the ~40-150ms Manila-to-Supabase latency this app actually
 * sees, that is somewhere between two and eight HOURS, spent entirely waiting.
 * And because it all ran inside one transaction, nothing was visible in the
 * Clients Directory for the whole of it — the directory read 0 clients while
 * the job looked frozen, which is exactly what it looked like from the UI.
 *
 * Batching turns those ~190,000 round trips into ~380 (one existence probe
 * and one upsert per batch). 500 rows x 7 bind parameters is 3,500 parameters
 * per statement, comfortably under Postgres' 65,535 limit, with room to raise
 * this if it is ever worth it.
 */
const RECONCILE_BATCH_SIZE = 500;

/**
 * @param {Array} contacts
 * @param {{ onProgress?: (written: number) => void }} [opts]
 *        Called after each batch commits its statement, with the running
 *        count of contacts written. The Full Resync job uses this to keep the
 *        progress bar moving through the write phase — without it the bar sits
 *        at the fetched-count and reads as a hang.
 */
async function reconcileContacts(contacts, opts = {}) {
  const { onProgress } = opts;

  let skipped = 0;
  let vendorsSkipped = 0;

  // Normalise first, database second. This loop is pure CPU and touches
  // nothing remote, so it costs nothing to do it up front, and it makes the
  // batching below operate on plain rows instead of Zoho's response shape.
  const rows = [];
  for (const contact of contacts) {
    if (!contact.contact_id) { skipped++; continue; }

    // Oct 2, 2026: Zoho keeps customers AND vendors as contacts, and this list
    // used to copy both in as customers. A vendor can never take a Sales Order
    // (Zoho refuses it), so a business that is also a vendor became a customer
    // row an order could be raised against and then fail to sync (order
    // GM-20261001-0044). Contacts Zoho explicitly types as something other than
    // "customer" are no longer added. Rows already stored are left exactly as
    // they are — nothing is deleted or deactivated here. A contact with no
    // type at all is still treated as a customer, as before.
    if (contact.contact_type && String(contact.contact_type).toLowerCase() !== 'customer') {
      vendorsSkipped++;
      continue;
    }

    // Sep 2, 2026: mirror Zoho's own contact status into `is_active`.
    //
    // Until then this was hard-coded to 1 on insert and never touched on
    // update, so every synced client read as active no matter what Zoho
    // said — and the MedRep order form, which filters on is_active, would
    // happily offer a contact Zoho has since deactivated and then have the
    // Sales Order rejected at submit with nothing on screen explaining
    // why. `products.is_active` has mirrored Zoho this way since Aug 27;
    // this brings customers in line.
    //
    // Only an explicit 'inactive' deactivates. A missing/unknown status
    // is treated as active, so a Zoho response that omits the field can
    // never mass-hide the directory.
    const compliance = extractZohoContactCompliance(contact);
    rows.push({
      zohoId: contact.contact_id,
      name: contact.contact_name || contact.company_name || 'Unnamed Zoho Contact',
      type: contact.customer_sub_type === 'business' ? 'credit' : 'direct',
      contactPerson: contact.first_name
        ? `${contact.first_name} ${contact.last_name || ''}`.trim()
        : null,
      phone: zohoContactNumber(contact),
      // Zoho's contact list carries no address (only the single-contact call does), so this is
      // almost always null here; the upsert below keeps whatever is already stored.
      address: contact.billing_address
        ? [contact.billing_address.address, contact.billing_address.city].filter(Boolean).join(', ') || null
        : null,
      isActive: String(contact.status || '').toLowerCase() === 'inactive' ? 0 : 1,
      tin: compliance.tin,
      ltoLicenseNumber: compliance.lto_license_number,
      outstanding_receivable: contact.outstanding_receivable_amount || 0,
    });
  }

  // Collapse duplicate contact_ids within one payload, last occurrence
  // winning — the same order the old per-row loop resolved them in, since
  // each pass overwrote the one before.
  //
  // This is not defensive padding: a single INSERT ... ON CONFLICT DO UPDATE
  // statement cannot touch the same row twice ("ON CONFLICT DO UPDATE command
  // cannot affect row a second time"), so a duplicate inside a batch would
  // abort the whole sync. The old loop tolerated duplicates silently; this
  // one has to remove them.
  const byZohoId = new Map();
  for (const r of rows) byZohoId.set(r.zohoId, r);
  const unique = [...byZohoId.values()];
  // Second and later occurrences counted as updates in the old loop, so they
  // still do here — these numbers are asserted by tests/customersSync.test.js
  // and shown to the user in the sync result message.
  const duplicateHits = rows.length - unique.length;

  let created = 0;
  let updated = 0;
  let written = 0;

  // Nov 27, 2026: one transaction PER BATCH, not one around the whole sync. A Full Resync
  // rewrites about 95,000 rows; inside a single transaction every one of them stayed locked
  // until the very end, so anything else that touches a customer row in the meantime (a MedRep
  // picking that customer on the order form saves its address) waited for minutes. Each batch
  // of 500 now commits on its own and releases its rows straight away. The upsert is safe to
  // repeat, so a sync stopped halfway keeps what it has saved and the next run finishes the rest.
  for (let i = 0; i < unique.length; i += RECONCILE_BATCH_SIZE) {
    const batch = unique.slice(i, i + RECONCILE_BATCH_SIZE);
    await db.transaction(async () => {

      // One probe per batch to learn which of these already exist. The upsert
      // below would work without it, but `created` vs `updated` would then
      // have to be inferred from the `xmax = 0` trick, and an exact count from
      // an obvious query is worth one round trip per 500 rows.
      //
      // The array is wrapped in an extra array on purpose. db/pg.js's
      // flatten() preserves better-sqlite3's habit of accepting BOTH
      // `.all(a, b)` and `.all([a, b])`, so a bare `.all(ids)` would be read
      // as 500 separate parameters rather than one array-valued one. `[ids]`
      // is unambiguous: one parameter, which happens to be an array.
      const existingRows = await db
        .prepare('SELECT zoho_contact_id FROM customers WHERE zoho_contact_id = ANY(?)')
        .all([batch.map((r) => r.zohoId)]);
      const existing = new Set(existingRows.map((r) => r.zoho_contact_id));

      const params = [];
      const tuples = batch.map((r) => {
        params.push(r.name, r.type, r.zohoId, r.contactPerson, r.phone, r.address, r.isActive, r.tin, r.ltoLicenseNumber, r.outstanding_receivable);
        return "(?, ?, ?, 'zoho', ?, ?, ?, datetime('now'), ?, ?, ?, ?)";
      });

      // ON CONFLICT names the partial index predicate; `type` and `source` stay
      // untouched on update, while `tin` and `lto_license_number` use COALESCE so
      // blank Zoho values never overwrite local entries.
      //
      // Nov 12, 2026: `contact_number` and `address` are kept the same way. The list this sync
      // reads has no address at all, so a flat overwrite erased, on every sync, the address the
      // order form had fetched and saved for that customer.
      await db
        .prepare(
          `INSERT INTO customers (name, type, zoho_contact_id, source, contact_person, contact_number, address, last_synced_at, is_active, tin, lto_license_number, outstanding_receivable)
           VALUES ${tuples.join(', ')}
           ON CONFLICT (zoho_contact_id) WHERE zoho_contact_id IS NOT NULL
           DO UPDATE SET
             name = EXCLUDED.name,
             contact_person = EXCLUDED.contact_person,
             contact_number = COALESCE(EXCLUDED.contact_number, customers.contact_number),
             address = COALESCE(EXCLUDED.address, customers.address),
             is_active = EXCLUDED.is_active,
             last_synced_at = EXCLUDED.last_synced_at,
             tin = COALESCE(EXCLUDED.tin, customers.tin),
             lto_license_number = COALESCE(EXCLUDED.lto_license_number, customers.lto_license_number),
             outstanding_receivable = EXCLUDED.outstanding_receivable`
        )
        .run(...params);

      const newRows = batch.reduce((n, r) => n + (existing.has(r.zohoId) ? 0 : 1), 0);
      created += newRows;
      updated += batch.length - newRows;

      written += batch.length;
    })();
    if (onProgress) onProgress(written);
  }

  return { created, updated: updated + duplicateHits, skipped, vendorsSkipped };
}

async function syncFromZoho(req, res, next) {
  try {
    const result = await zoho.listContacts();
    const contacts = result.contacts || [];

    const { created, updated, skipped, vendorsSkipped } = await reconcileContacts(contacts);

    // Aug 28, 2026: listContacts' pagination loop now reports whether it
    // stopped because of its own internal safety cap rather than because
    // Zoho actually ran out of pages (see LiveZohoAdapter.js's
    // _paginatedList) — surface that here instead of silently reporting a
    // count that looks complete but isn't. This is what was happening
    // when specific real customers (e.g. "Ma. Isabel Mahinay") were
    // visible in Zoho but never showed up here no matter how many times
    // this sync ran.
    const message = result.truncated
      ? `⚠️ Pulled ${contacts.length} contact(s) from Zoho, but Zoho reported even MORE contacts exist beyond ` +
        `this pull's safety limit — this sync is INCOMPLETE (${created} new, ${updated} refreshed` +
        (skipped ? `, ${skipped} skipped` : '') + `). Nothing was written to Zoho. Contact whoever maintains ` +
        'this app so the safety cap can be raised further.'
      : `Pulled ${contacts.length} contact(s) from Zoho — ${created} new, ${updated} refreshed` +
        (skipped ? `, ${skipped} skipped (no contact_id)` : '') +
        (vendorsSkipped ? `, ${vendorsSkipped} vendor-only contact(s) not added` : '') +
        '. Nothing was written to Zoho.';

    res.json({
      success: true,
      message,
      data: { total_from_zoho: contacts.length, created, updated, skipped, vendors_skipped: vendorsSkipped, truncated: !!result.truncated }
    });
  } catch (err) { next(err); }
}

/**
 * POST /api/customers/sync-from-zoho/start?mode=quick|full
 *
 * Aug 28, 2026: added ALONGSIDE the plain POST /sync-from-zoho above —
 * that endpoint is untouched (tests/customersSync.test.js asserts its
 * synchronous, same-request contract directly), so this is purely
 * additive, never a replacement.
 *
 * Kicks the pull off in the background and returns a job id right away
 * (202) instead of making the request wait however long a full pull of a
 * large Zoho org takes — poll progress at GET /api/sync-jobs/:jobId.
 *
 *  - mode=quick: only contacts modified since the last recorded watermark
 *    (see services/syncState.js) — fast, and this also naturally catches
 *    edits/merges to EXISTING contacts (e.g. the Aug 27 "Ma. Isabel
 *    Mahinay" merge), not just brand-new ones, since an edit bumps Zoho's
 *    last_modified_time. The very first run ever has no watermark yet, so
 *    it behaves like a one-time full pull to establish one.
 *  - mode=full: every contact, guaranteed complete — the same
 *    created_time-ascending walk the plain endpoint above already uses —
 *    for "make sure literally everyone, registered here or not, is in the
 *    system."
 *
 * Still a pure READ (zoho.listContacts()) — nothing here is ever written
 * back to Zoho, same as everything else in this file.
 */
async function startSyncJob(req, res) {
  const mode = String(req.query.mode || '').toLowerCase();
  if (mode !== 'quick' && mode !== 'full') {
    return res.status(400).json({
      success: false,
      error: { code: 'INVALID_MODE', message: 'Query param "mode" must be "quick" or "full".' }
    });
  }

  const job = syncJobs.createJob({ type: 'customers', mode });

  // Sep 3, 2026: the job's `total` counts each contact TWICE — once for
  // fetching it from Zoho, once for writing it to the database.
  //
  // Before today the write phase reported no progress at all, because under
  // SQLite it was over before the frontend could poll it. Against Supabase it
  // is now the longer of the two phases, and a bar frozen at the fetched count
  // for minutes is indistinguishable from a crash — which is exactly how it
  // was read when the live Full Resync sat at "95002 found so far" while the
  // Clients Directory showed 0 clients.
  //
  // Counting fetch and write as equal halves of one bar keeps it monotonic:
  // 0-50% is the Zoho pull, 50-100% is the database write. The alternative —
  // resetting `processed` to zero when the write phase starts — makes the bar
  // jump backwards, which reads as a restart.
  if (mode === 'full') {
    const priorTotal = parseInt(await getSyncState('customers_last_full_total'), 10);
    if (priorTotal > 0) syncJobs.updateProgress(job.id, { total: priorTotal * 2 });
  }

  res.status(202).json({ success: true, data: { job_id: job.id, mode } });

  // Fire-and-forget from here — the HTTP response above has already gone
  // out. Everything below only ever updates the in-memory job (polled
  // separately via GET /api/sync-jobs/:jobId) and the local database —
  // never anything back to Zoho.
  (async () => {
    try {
      const opts = {
        onPage: ({ processed }) => syncJobs.updateProgress(job.id, { processed })
      };
      if (mode === 'quick') {
        const watermark = await getSyncState('customers_last_modified_watermark');
        if (watermark) opts.sinceWatermark = watermark;
      }

      const result = await zoho.listContacts({}, opts);
      const contacts = result.contacts || [];

      // The fetch is done, so the true count is known — replace the estimate
      // from the prior run with it, still doubled (see the comment above).
      const fetched = contacts.length;
      syncJobs.updateProgress(job.id, { processed: fetched, total: fetched * 2 });

      const { created, updated, skipped, vendorsSkipped } = await reconcileContacts(contacts, {
        onProgress: (written) => syncJobs.updateProgress(job.id, { processed: fetched + written })
      });

      if (result.newWatermark) await setSyncState('customers_last_modified_watermark', result.newWatermark);
      if (mode === 'full') {
        await setSyncState('customers_last_full_sync_at', new Date().toISOString());
        await setSyncState('customers_last_full_total', contacts.length);
      }

      syncJobs.finishJob(job.id, {
        mode,
        total_from_zoho: contacts.length,
        created,
        updated,
        skipped,
        vendors_skipped: vendorsSkipped,
        truncated: !!result.truncated,
        stopped_early: !!result.stoppedEarly
      });
    } catch (err) {
      console.error('[CUSTOMERS] background sync job failed:', err);
      syncJobs.failJob(job.id, err);
    }
  })();
}

/**
 * GET /api/customers/:id/address-from-zoho
 *
 * Aug 27, 2026: Zoho's List Contacts response (what sync-from-zoho pulls in
 * bulk, above) never includes billing_address — only the single "Get a
 * Contact" detail call does. That's why, before this endpoint existed, a
 * synced customer's `address` column stayed NULL forever and the MedRep
 * order form's Address field never auto-filled even though Zoho clearly has
 * that data. Fetching every contact's full detail during the bulk sync
 * would multiply that pull's API calls by however many customers exist
 * (hundreds, for a real org) for data most of them will never need in a
 * given session — so instead this is a per-customer, on-demand read,
 * called the moment a MedRep actually selects that customer on the order
 * form. Still a pure GET (zoho.getContact) — nothing is ever written to
 * Zoho — and the result is cached onto the local row so re-selecting the
 * same customer later doesn't need another Zoho round trip.
 */
async function getZohoAddress(req, res, next) {
  try {
    const customer = await db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
    if (!customer) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Customer not found' } });

    // Local-only customer (never synced from Zoho) — nothing more accurate
    // to fetch; just hand back whatever's already stored.
    if (!customer.zoho_contact_id) {
      return res.json({
        success: true,
        data: { address: customer.address, contact_person: customer.contact_person, contact_number: customer.contact_number, synced_from_zoho: false }
      });
    }

    let contact;
    try {
      const result = await zoho.getContact(customer.zoho_contact_id);
      contact = result?.contact;
    } catch (zohoErr) {
      // Don't let a Zoho hiccup block selecting a customer on the order
      // form — fall back to whatever's already cached locally.
      console.warn(`[CUSTOMERS] getContact failed for ${customer.zoho_contact_id}:`, zohoErr.message);
      return res.json({
        success: true,
        data: { address: customer.address, contact_person: customer.contact_person, contact_number: customer.contact_number, synced_from_zoho: false, zoho_error: zohoErr.message }
      });
    }

    if (!contact) {
      return res.json({
        success: true,
        data: { address: customer.address, contact_person: customer.contact_person, contact_number: customer.contact_number, synced_from_zoho: false }
      });
    }

    const address = zohoAddressText(contact) || customer.address;
    const contactPerson = contact.first_name
      ? `${contact.first_name} ${contact.last_name || ''}`.trim()
      : (customer.contact_person || null);
    const contactNumber = zohoContactNumber(contact) || customer.contact_number || null;
    // Sep 18, 2026: same reasoning as reconcileContacts' tin column — take
    // Zoho's cf_tin when it has one, otherwise keep whatever's stored
    // locally rather than blanking it. Picking a customer on the order form
    // is the moment their TIN actually matters (see OrderForm.jsx), so this
    // is also the moment this app is most likely to notice one was only ever
    // set directly in Zoho and never reached here via a bulk sync.
    const { tin, lto_license_number: ltoLicenseNumber } = extractZohoContactCompliance(contact);
    const name = (contact.contact_name || contact.company_name || '').trim() || null;
    const email = (contact.email || '').trim() || null;

    await db.prepare(`
      UPDATE customers
         SET address = ?, contact_person = ?, contact_number = ?, tin = COALESCE(?, tin),
             lto_license_number = COALESCE(?, lto_license_number),
             name = COALESCE(?, name), email = COALESCE(?, email), last_synced_at = datetime('now')
       WHERE id = ?
    `).run(address || null, contactPerson, contactNumber, tin, ltoLicenseNumber, name, email, customer.id);

    res.json({
      success: true,
      data: {
        address, contact_person: contactPerson, contact_number: contactNumber,
        tin: tin || customer.tin || null,
        lto_license_number: ltoLicenseNumber || customer.lto_license_number || null,
        name: name || customer.name,
        email: email || customer.email || null,
        synced_from_zoho: true
      }
    });
  } catch (err) { next(err); }
}

/**
 * POST /api/customers — create a customer that does not exist yet.
 *
 * Sep 11, 2026. Reachable by a MedRep, deliberately: the whole point is a rep
 * mid-order with a customer Zoho has never seen, and routing that through
 * somebody with Zoho access is the delay this removes. It is also the only
 * write to a Zoho CONTACT this app can make (see ZohoAdapter.js's Sep 11
 * note), so the create is narrow and the duplicate check happens first.
 *
 * A likely duplicate answers 409 with the existing customer attached, NOT an
 * error message. Nothing went wrong -- the customer already exists, and what
 * the rep needs is to pick it and carry on.
 */
const createCustomer = async (req, res, next) => {
  try {
    const result = await customerCreate.createCustomer(req.body, req.user);

    if (!result.created) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'CUSTOMER_EXISTS',
          message:
            result.duplicates.length === 1
              ? 'This customer already exists. Select the existing one instead of creating a second.'
              : 'Customers with these details already exist. Select one instead of creating another.',
          duplicates: result.duplicates
        }
      });
    }

    // A HELD customer is a success, not a failure — the rep's work is saved and
    // the order can continue. It is flagged so the UI can say what is still
    // outstanding rather than implying the customer is fully set up.
    res.status(201).json({
      success: true,
      data: {
        customer: result.customer,
        held: !!result.held,
        lacking: result.lacking || [],
        message: result.lacking?.length
          ? `Saved here, with details missing (${result.lacking.join(', ')}). Management will review this ` +
            'customer before it goes to Zoho. Orders for them can be raised and approved in the meantime.'
          : result.held
          ? 'Saved here. This customer is not in Zoho yet — an admin will push them once the ' +
            'Zoho connection is fixed. Orders for them can be raised and approved in the meantime.'
          : null
      }
    });
  } catch (err) {
    if (err.code === 'VALIDATION_ERROR') {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: err.message, problems: err.problems }
      });
    }
    if (err.code === 'ZOHO_SCOPE_MISSING') {
      // 502 as well: the request was fine and the upstream refused it. Kept as
      // its own code so the UI can say "this needs an admin", not "try again".
      return res.status(502).json({
        success: false,
        error: { code: 'ZOHO_SCOPE_MISSING', message: err.message }
      });
    }
    if (err.code === 'ZOHO_REFUSED') {
      // 502, not 400: the request was fine, the upstream refused it. A 400
      // would send a rep back to re-read their own form for a fault that is
      // not there.
      return res.status(502).json({
        success: false,
        error: { code: 'ZOHO_REFUSED', message: err.message }
      });
    }
    next(err);
  }
};

/**
 * GET /api/customers/pending — customers waiting to reach Zoho.
 *
 * Sep 11, 2026. Admin/management only. A held customer is a promise somebody
 * has to honour, so it needs somewhere to be visible rather than living in a
 * column nobody queries.
 */
const listPendingCustomers = async (req, res, next) => {
  try {
    const rows = await customerCreate.listHeldCustomers();
    // Sep 14, 2026: each waiting customer with the Zoho customers it looks
    // like, so the screen can ask "is this the same one?" before anything is
    // pushed. A handful of rows, each a few indexed lookups.
    const customers = [];
    for (const r of rows) {
      // Oct 8, 2026: what the MedRep left out, read from the payload the push replays.
      // The payload itself is not sent to the browser.
      const { zoho_pending_payload: raw, ...rest } = r;
      let payload = null;
      try { payload = raw ? JSON.parse(raw) : null; } catch { payload = null; }
      customers.push({
        ...rest,
        order_count: Number(r.order_count) || 0,
        lacking: payload ? customerCreate.lackingDetails(payload) : [],
        matches: await customerCreate.findZohoMatches(r)
      });
    }
    res.json({
      success: true,
      data: {
        customers,
        pending: rows.filter((r) => r.zoho_sync_status === 'pending').length,
        failed: rows.filter((r) => r.zoho_sync_status === 'failed').length
      }
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/customers/pending/sync — push held customers to Zoho.
 *
 * Deliberately a button and not a timer. These are held because an OAuth scope
 * is missing, and a background retry would generate thousands of guaranteed
 * failures until somebody reissues the token.
 *
 * Stops at the first still-blocked answer. If the scope is still missing, the
 * second attempt fails exactly like the first, and reporting "47 failed" is
 * noise around a single fact.
 */
const syncPendingCustomers = async (req, res, next) => {
  try {
    const rows = await customerCreate.listHeldCustomers();
    const pending = rows.filter((r) => r.zoho_sync_status === 'pending');

    // Sep 14, 2026: `needs_review` — customers held back WITHOUT asking Zoho,
    // because they look like one Zoho already has. Checked before the push, so
    // they are reported even while Zoho is unreachable.
    const results = { synced: [], failed: [], needs_review: [], blocked: null };
    for (const row of pending) {
      const out = await customerCreate.syncHeldCustomer(row.id);
      if (out.ok) {
        results.synced.push({ id: row.id, name: row.name, zoho_contact_id: out.zoho_contact_id });
        continue;
      }
      if (out.needsReview) {
        results.needs_review.push({ id: row.id, name: row.name, matches: out.matches.map((m) => m.name), lacking: out.lacking || [] });
        continue;
      }
      if (out.stillBlocked) {
        results.blocked = out.reason;
        break;
      }
      results.failed.push({ id: row.id, name: row.name, reason: out.reason });
    }

    const review = results.needs_review.length;
    const reviewNote = review
      ? `${review} held back — missing details or already looks like a customer in Zoho; choose what to do with ${review === 1 ? 'it' : 'them'} below.`
      : '';
    const parts = [];
    if (results.synced.length) parts.push(`${results.synced.length} customer(s) pushed to Zoho.`);
    if (results.failed.length) parts.push(`${results.failed.length} refused by Zoho — see "Needs attention" below.`);
    if (reviewNote) parts.push(reviewNote);

    res.json({
      success: true,
      data: {
        ...results,
        remaining: pending.length - results.synced.length - results.failed.length,
        // Sep 11, 2026: "0 pushed" is not a success, and reporting it as one is
        // how an admin concludes the queue is working while nothing moves.
        ok: !results.blocked && results.failed.length === 0 && review === 0,
        message: results.blocked
          ? 'Zoho still will not accept new customers — the connection is not working yet. ' +
            'Nothing was lost; they stay queued.' + (reviewNote ? ` ${reviewNote}` : '')
          : parts.length
            ? parts.join(' ')
            : 'Nothing to push.'
      }
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/customers/:id/retry — put a 'failed' customer back in the queue.
 *
 * Sep 11, 2026. 'failed' is meant for a refusal that will not fix itself, but
 * a customer can land there wrongly — this endpoint exists because one did:
 * while syncHeldCustomer still had its own narrower idea of "unreachable", a
 * push attempted during a token outage marked the customer as needing
 * attention rather than leaving it waiting.
 *
 * Without a way back, the only remedies were SQL or re-typing the customer.
 */
const retryPendingCustomer = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const row = await db
      .prepare("SELECT id, name, zoho_pending_payload FROM customers WHERE id = ? AND zoho_sync_status = 'failed'")
      .get(id);

    if (!row) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'No customer is marked as needing attention with that id.' }
      });
    }
    // The payload is what a later push replays. Without it there is nothing to
    // retry, and pretending otherwise just moves the row between two states.
    if (!row.zoho_pending_payload) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'NO_PAYLOAD',
          message:
            'This customer has no stored Zoho payload, so it cannot be pushed automatically. ' +
            'Create it directly in Zoho and re-sync customers.'
        }
      });
    }

    await db
      .prepare("UPDATE customers SET zoho_sync_status = 'pending', zoho_sync_error = NULL WHERE id = ?")
      .run(id);

    res.json({ success: true, data: { id, name: row.name, message: `${row.name} is queued again.` } });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/customers/:id/pending — everything the MedRep entered for a waiting customer, for
 * Management's edit form. PATCH saves Management's corrections. Oct 8, 2026.
 */
// Dec 15, 2026: a MedRep / Team Lead only for a customer of their own open orders.
const forbidUnlessRep = async (req, res) => {
  if (await heldRequests.canRepEdit(req.user, parseInt(req.params.id, 10))) return false;
  res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Only the MedRep or Team Lead of an order for this customer, or Management, can do this.' } });
  return true;
};

const getPendingCustomer = async (req, res, next) => {
  try {
    if (await forbidUnlessRep(req, res)) return;
    const held = await customerCreate.getHeldCustomer(parseInt(req.params.id, 10));
    if (!held) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'No customer waiting for Zoho has that id.' } });
    }
    let details = {};
    try { details = JSON.parse(held.zoho_pending_payload || '{}') || {}; } catch { details = {}; }
    // An older row may have no payload, or a thin one: fill the basics from the row.
    details = {
      display_name: held.name,
      category: held.category || '',
      phone: held.contact_number || '',
      email: held.email || '',
      tin: held.tin || '',
      lto_license_number: held.lto_license_number || '',
      billing_address: { address: held.address && held.address !== 'See Zoho' ? held.address : '' },
      ...details
    };
    const orders = await db.prepare('SELECT COUNT(*) AS n FROM orders WHERE customer_id = ?').get(held.id);
    const docs = await db.prepare('SELECT id, file_name, file_size, content_type, created_at FROM customer_documents WHERE customer_id = ? ORDER BY id ASC').all(held.id);
    res.json({
      success: true,
      data: {
        id: held.id,
        name: held.name,
        zoho_sync_status: held.zoho_sync_status,
        zoho_sync_error: held.zoho_sync_error,
        order_count: Number(orders?.n) || 0,
        details,
        documents: docs || [],
        lacking: customerCreate.lackingDetails(details),
        request: await heldRequests.requestState(held.id)
      }
    });
  } catch (err) {
    next(err);
  }
};

const updatePendingCustomer = async (req, res, next) => {
  try {
    if (await forbidUnlessRep(req, res)) return;
    const out = await customerCreate.updateHeldCustomer(parseInt(req.params.id, 10), (req.body || {}).details, req.user);
    if (!out.ok) {
      return res.status(out.status || 400).json({ success: false, error: { code: out.status === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR', message: out.reason } });
    }
    res.json({
      success: true,
      data: {
        name: out.name,
        lacking: out.lacking,
        message: out.lacking.length ? `Saved. Still missing: ${out.lacking.join(', ')}.` : 'Saved. Nothing is missing now.'
      }
    });
  } catch (err) {
    next(err);
  }
};

/** POST /api/customers/:id/request-details { note } — Management sends it back to the rep. */
const requestCustomerDetails = async (req, res, next) => {
  try {
    const out = await heldRequests.requestDetails(parseInt(req.params.id, 10), (req.body || {}).note, req.user);
    if (!out.ok) return res.status(out.status || 400).json({ success: false, error: { code: 'REFUSED', message: out.reason } });
    res.json({ success: true, data: { ...out, message: `Sent back to the MedRep${out.notified > 1 ? ' and Team Lead' : ''} to complete ${out.name}'s details.` } });
  } catch (err) {
    next(err);
  }
};

/** POST /api/customers/:id/details-provided { note } — the rep hands it back to Management. */
const customerDetailsProvided = async (req, res, next) => {
  try {
    if (await forbidUnlessRep(req, res)) return;
    const out = await heldRequests.detailsProvided(parseInt(req.params.id, 10), (req.body || {}).note, req.user);
    if (!out.ok) return res.status(out.status || 400).json({ success: false, error: { code: 'REFUSED', message: out.reason } });
    res.json({ success: true, data: { ...out, message: `Sent to Management.${out.missing.length ? ` Still missing: ${out.missing.join(', ')}.` : ''}` } });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/customers/:id/pending-email — Management corrects the email of a customer
 * still waiting for Zoho, and puts it back in the queue.
 *
 * Oct 8, 2026. Zoho refused "Saint Dominic General Hospital Inc." with "Invalid value
 * passed for Email Address": the rep had typed "n/A". The push replays
 * zoho_pending_payload, not the customer row, so both are corrected here. A blank email
 * removes it: the customer is then pushed without one.
 */
const updatePendingEmail = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const email = String((req.body || {}).email || '').trim();
    if (email && !customerCreate.isEmail(email)) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Enter a real email address, like name@example.com, or leave it blank to push without one.' }
      });
    }
    const held = await customerCreate.getHeldCustomer(id);
    if (!held) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'No customer waiting for Zoho has that id.' }
      });
    }
    let payload = null;
    if (held.zoho_pending_payload) {
      try { payload = JSON.parse(held.zoho_pending_payload); } catch { payload = null; }
    }
    if (payload) payload.email = email || '';

    await db
      .prepare(
        `UPDATE customers
            SET email = ?, zoho_pending_payload = COALESCE(?, zoho_pending_payload),
                zoho_sync_status = 'pending', zoho_sync_error = NULL
          WHERE id = ? AND zoho_contact_id IS NULL`
      )
      .run(email || null, payload ? JSON.stringify(payload) : null, id);

    console.info(`[CUSTOMER_EMAIL] ${req.user?.name || req.user?.email} ${email ? 'set' : 'removed'} the email of waiting customer ${id} "${held.name}"`);
    res.json({
      success: true,
      data: { id, name: held.name, message: `${email ? 'Email saved' : 'Email removed'}. ${held.name} is queued again — press Push to Zoho.` }
    });
  } catch (err) {
    next(err);
  }
};

/**
 * The three answers to "this waiting customer looks like one Zoho already has".
 *
 * Sep 14, 2026. The push holds a likely duplicate back (see findZohoMatches in
 * customerCreateService.js); these are what a person does about it. None of
 * them deletes or edits anything in Zoho.
 */
const sendOutcome = (res, out, okData) => {
  if (out.ok) return res.json({ success: true, data: okData });
  return res.status(out.status || 409).json({
    success: false,
    error: { code: out.code || 'REFUSED', message: out.reason, matches: out.matches }
  });
};

/** POST /api/customers/:id/push — push one; { confirm_new: true } after reviewing a match. */
const pushPendingCustomer = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const confirmed = req.body?.confirm_new === true;
    const out = await customerCreate.syncHeldCustomer(id, { allowMatches: confirmed, allowLacking: confirmed });
    if (out.ok) {
      return res.json({
        success: true,
        data: { ...out, message: 'Created in Zoho as a new customer.' + (out.released ? ` ${out.released} order(s) queued.` : '') }
      });
    }
    if (out.needsReview) return sendOutcome(res, { ...out, status: 409, code: 'LIKELY_DUPLICATE' });
    if (out.stillBlocked) {
      return sendOutcome(res, {
        status: 503,
        code: 'ZOHO_UNREACHABLE',
        reason: `Zoho still will not accept new customers: ${out.reason}. It stays queued.`
      });
    }
    return sendOutcome(res, { status: /not a pending/i.test(out.reason) ? 404 : 422, reason: out.reason });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/customers/:id/link { target_id, update? } — use the customer Zoho
 * already has. With `update` (the "Update customer" form), the Zoho customer's
 * details are corrected from it first; see customerZohoUpdateService.js.
 */
const linkPendingCustomer = async (req, res, next) => {
  try {
    const heldId = parseInt(req.params.id, 10);
    const targetId = parseInt(req.body?.target_id, 10);
    const update = req.body?.update;
    const out = update && typeof update === 'object'
      ? await customerZohoUpdate.updateAndLink(heldId, targetId, update, req.user)
      : await customerCreate.linkHeldToExisting(heldId, targetId, req.user);
    const updated = out.zoho_updated || [];
    return sendOutcome(res, out, {
      ...out,
      message:
        (update
          ? updated.length
            ? `${out.target?.name} updated in Zoho (${updated.join(', ')}).`
            : `${out.target?.name} already had these details in Zoho — nothing needed changing there.`
          : `Now using ${out.target?.name}, already in Zoho.`) +
        (out.moved ? ` ${out.moved} order(s) moved to it.` : '') +
        ' The waiting copy was deleted.'
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/customers/check-duplicates — "does a customer that looks like
 * this already exist in Zoho?", asked BEFORE createCustomer would otherwise
 * create one.
 *
 * Sep 18, 2026. createCustomer's own duplicate check (findDuplicates, above)
 * only ever catches an EXACT name or LTO licence, and refuses outright with
 * no way past it — right for those two (Zoho enforces the licence as unique
 * anyway; an identical name is as close to certain as this gets), wrong for
 * everything softer. This runs findZohoMatches' full fuzzy matcher — already
 * trusted for the held-customer-to-Zoho push review — one step earlier, so
 * "New Customer" can show what it found and let a MedRep decide, rather than
 * the rep only finding out after clicking Create and hitting a wall.
 *
 * Read-only: no customer is created, nothing is sent to Zoho. Each match
 * carries `overridable` — false for the same two reasons findDuplicates
 * itself would refuse (same_name, lto), so the UI knows not to offer
 * "create anyway" for those; true for a softer resemblance (similar_name,
 * phone, tin, email) that createCustomer will not, in fact, block.
 */
const checkDuplicates = async (req, res, next) => {
  try {
    const matches = await customerCreate.checkDuplicates(req.body);
    res.json({ success: true, data: { matches } });
  } catch (err) {
    next(err);
  }
};

/** GET /api/customers/:id/zoho-compare?target_id= — the waiting customer next to the live Zoho one. */
const getZohoComparison = async (req, res, next) => {
  try {
    const out = await customerZohoUpdate.getComparison(parseInt(req.params.id, 10), parseInt(req.query.target_id, 10));
    return sendOutcome(res, out, out);
  } catch (err) {
    next(err);
  }
};

/** DELETE /api/customers/:id/pending — stop pushing it; delete the waiting copy. */
const discardPendingCustomer = async (req, res, next) => {
  try {
    const out = await customerCreate.discardHeldCustomer(parseInt(req.params.id, 10), req.user);
    return sendOutcome(res, out, { ...out, message: `${out.name} deleted — it will not be pushed to Zoho.` });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  createCustomer,
  checkDuplicates,
  retryPendingCustomer,
  updatePendingEmail,
  getPendingCustomer,
  updatePendingCustomer,
  requestCustomerDetails,
  customerDetailsProvided,
  pushPendingCustomer,
  linkPendingCustomer,
  getZohoComparison,
  discardPendingCustomer,
  listPendingCustomers,
  syncPendingCustomers,
  getCustomersOverview,
  syncFromZoho,
  startSyncJob,
  getZohoAddress,
  updateCustomerCategory,
  updateCustomerTin,
  getCustomerStats,
  ALLOWED_CATEGORIES,
  // Exposed for tests/reconcileBatch.verify.js, which measures the number of
  // queries a reconcile issues — the thing the Sep 3 batching rewrite exists
  // to change, and the one property the HTTP-level suites cannot see.
  __test__: { reconcileContacts }
};
