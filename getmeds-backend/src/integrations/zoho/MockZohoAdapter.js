const ZohoAdapter = require('./ZohoAdapter');
const { findSalesperson, SalespersonNotFoundError } = require('./salespersonName');
const { items, contacts } = require('./fixtures');

// Sep 18, 2026: mirrors LiveZohoAdapter's TEMPLATE_ID_BY_INVOICING_FROM
// exactly — see that file for where the ids came from (GET
// /salesorders/templates on the live org). Duplicated rather than shared,
// same as every other "mirrors LiveZohoAdapter" constant in this file.
const TEMPLATE_ID_BY_INVOICING_FROM = {
  '2mg Incorporated': '2254168001903121678',
  'Getmeds Philippines Inc.': '2254168000000019003'
};

// Sep 19, 2026: mirrors LiveZohoAdapter's manilaTodayDateString exactly.
function manilaTodayDateString(now = new Date()) {
  const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
  return new Date(now.getTime() + MANILA_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * MockZohoAdapter — pure in-memory, zero network calls, zero external
 * dependency. This is the default and the safest possible mode: it is
 * physically incapable of touching any real Zoho organization because it
 * never opens a socket.
 *
 * Mirrors the trimmed, create-only/read-only ZohoAdapter contract (Aug 27,
 * 2026): no confirm/pack/ship/payment/comment, no item or contact write.
 * `createSalesOrder` prefers an already-known `zoho_customer_id` /
 * `zoho_item_id`, matching LiveZohoAdapter's strict behavior — but, unlike
 * Live, falls back to a deterministic mock contact/item when one isn't
 * given, so existing local/dev/demo flows (and fixtures/tests) that never
 * bothered to pre-map a customer keep working without touching anything
 * that resembles a real Zoho write.
 *
 * Behavior mirrors the real Zoho Books/Inventory API response shape so
 * that controller code written against this adapter needs no changes to
 * run against LiveZohoAdapter later. Deterministic IDs (a counter, not
 * Date.now()/Math.random()) so tests and demo recordings are reproducible
 * run to run.
 */
class MockZohoAdapter extends ZohoAdapter {
  constructor({ seedItems = items, seedContacts = contacts, seedSalespersons, log = console.log } = {}) {
    super();
    this._log = log;
    this._items = new Map(seedItems.map((i) => [i.item_id, { ...i }]));
    this._contacts = new Map(seedContacts.map((c) => [c.contact_id, { ...c }]));
    this._salesOrders = new Map();
    // Oct 22, 2026: the refund walkthrough's sample orders (ZSO-DEV-*) are not created through this adapter, so
    // their Sales Order and invoice are made up on request. State is per Sales Order id and lives in memory.
    this._devDocs = new Map();
    this._devCreditNotes = new Map(); // creditnote_number -> credit note (made up, for the refund walkthrough)
    this._soCounter = 1;
    this._simulatedOutage = false;
    // Sep 2, 2026: enough of a Salesperson list to exercise both branches of
    // the "does this name exist in Zoho?" check without a network call.
    // Override via seedSalespersons in a test that needs a specific list.
    //
    // Sep 2, 2026 (2): every seeded login is here too, because
    // createSalesOrder now REFUSES a name it cannot resolve to an id (see
    // salespersonName.js). Without these, seeding a database would give you
    // six accounts that cannot place an order — and the mock would be
    // lenient where live is strict, which is the exact divergence that hid
    // the listSalespersons parsing bug.
    this._salespersons =
      seedSalespersons || [
        { salesperson_id: 'MOCK-SP-1', salesperson_name: 'TEST | MEDREP' },
        { salesperson_id: 'MOCK-SP-2', salesperson_name: 'TEST | Aaron Manila' },
        { salesperson_id: 'MOCK-SP-3', salesperson_name: 'NORTH | Juan dela Cruz' },
        { salesperson_id: 'MOCK-SP-4', salesperson_name: 'NORTH | Maria Santos' },
        { salesperson_id: 'MOCK-SP-5', salesperson_name: 'TEST | Admin User' },
        { salesperson_id: 'MOCK-SP-6', salesperson_name: 'TEST | Rosa Reyes' },
        { salesperson_id: 'MOCK-SP-7', salesperson_name: 'TEST | Ben Ramos' },
        { salesperson_id: 'MOCK-SP-8', salesperson_name: 'TEST | Carlo Tan' },
        // orderAsMedrep.test.js's second rep. Here rather than injected,
        // because those tests go through the app's adapter singleton and
        // cannot pass seedSalespersons to it.
        { salesperson_id: 'MOCK-SP-9', salesperson_name: 'NORTH | Bea Cruz' }
      ];
  }

  get mode() {
    return 'mock';
  }

  /** Test Mode uses this to demo "Zoho is down" without touching any network. */
  setSimulatedOutage(enabled) {
    this._simulatedOutage = !!enabled;
    this._log(`[ZOHO_MOCK] Simulated outage ${this._simulatedOutage ? 'ENABLED — createSalesOrder will reject' : 'disabled'}`);
  }

  isSimulatedOutage() {
    return !!this._simulatedOutage;
  }

  _nextSalesOrderId() {
    const n = this._soCounter++;
    return {
      salesorder_id: `MOCK-SO-${String(n).padStart(6, '0')}`,
      salesorder_number: `SO-${String(n).padStart(5, '0')}`
    };
  }

  /**
   * Create a sales order — the only write this class performs, matching
   * LiveZohoAdapter. Prefers `orderData.zoho_customer_id` (an id already
   * present in `this._contacts`, mirroring a real pre-synced mapping); if
   * none is given, this MOCK-ONLY fallback fabricates a placeholder
   * contact rather than rejecting, so dev/demo flows and existing tests
   * that don't pre-map a customer keep working. LiveZohoAdapter has no
   * equivalent fallback — there, a missing zoho_customer_id is a hard
   * failure.
   */
  async createSalesOrder(orderData) {
    if (this._simulatedOutage) {
      throw new Error('Simulated Zoho API outage (Test Mode) — createSalesOrder rejected on purpose.');
    }

    // Dec 15, 2026: MOCK_ZOHO_REQUIRE_CONTACT=1 (set by the local mock launcher) refuses a
    // customer not in Zoho exactly like LiveZohoAdapter, so the NEW-customer flow can be
    // tested on mock. Off by default: the tests rely on the placeholder below.
    if (!orderData.zoho_customer_id && process.env.MOCK_ZOHO_REQUIRE_CONTACT === '1') {
      throw new Error(
        'createSalesOrder requires an existing Zoho contact id (zoho_customer_id) — this adapter never ' +
          'creates or searches for Zoho contacts. Sync customers from Zoho first (customers.controller.js) ' +
          'and only submit orders for a customer that is already mapped to a Zoho contact.'
      );
    }
    let contact = orderData.zoho_customer_id ? this._contacts.get(orderData.zoho_customer_id) : null;
    if (!contact) {
      contact = {
        contact_id: orderData.zoho_customer_id || `MOCK-CONTACT-${orderData.customer_name || 'unknown'}`,
        contact_name: orderData.customer_name || 'Unknown Customer'
      };
    }

    const { salesorder_id, salesorder_number } = this._nextSalesOrderId();

    // Mirrors the real request body shape (organization_id + auth would be
    // added by LiveZohoAdapter; here we just log what *would* be sent).
    this._log('[ZOHO_MOCK] Would POST /inventory/v1/salesorders:', {
      customer_id: contact.contact_id,
      reference_number: orderData.getmeds_order_id,
      // Mirrors Zoho: an order that states no preference is VAT-inclusive.
      is_inclusive_tax: typeof orderData.is_inclusive_tax === 'boolean' ? orderData.is_inclusive_tax : true,
      line_items: (orderData.items || []).map((i) => ({ sku: i.sku, quantity: i.quantity, warehouse_id: i.fulfil_warehouse_id || orderData.warehouse_id || null }))
    });

    const salesorder = {
      salesorder_id,
      salesorder_number,
      status: 'draft',
      customer_id: contact.contact_id,
      customer_name: contact.contact_name || orderData.customer_name,
      date: new Date().toISOString().slice(0, 10),
      ...(await this._buildSalesOrderFields(orderData)),
      warehouse_id: orderData.warehouse_id || null,
      created_time: new Date().toISOString(),
      _mock: true
    };
    (salesorder.line_items || []).forEach((li, i) => {
      if (!li.line_item_id) li.line_item_id = `${salesorder_id}-L${i + 1}`;
    });

    this._salesOrders.set(salesorder_id, salesorder);
    return { code: 0, message: 'Sales order created successfully [MOCK MODE]', salesorder };
  }

  /**
   * Sep 19, 2026: mirrors LiveZohoAdapter's updateSalesOrder — see that
   * file's header note and ZohoAdapter.js's for why this exists at all.
   * Same shared field-builder as createSalesOrder (_buildSalesOrderFields
   * below), so the two can't quietly drift; identity fields
   * (salesorder_id/number/status/date/created_time) are preserved exactly
   * as they already were, same reasoning as LiveZohoAdapter never touching
   * `date` on an edit.
   */
  async updateSalesOrder(salesorderId, orderData) {
    if (this._simulatedOutage) {
      throw new Error('Simulated Zoho API outage (Test Mode) — updateSalesOrder rejected on purpose.');
    }
    const existing = this._salesOrders.get(salesorderId);
    if (!existing) {
      throw new Error(`The Sales Order ID given seems to be incorrect. [MOCK MODE] (${salesorderId})`);
    }

    let contact = orderData.zoho_customer_id ? this._contacts.get(orderData.zoho_customer_id) : null;
    if (!contact) {
      contact = { contact_id: orderData.zoho_customer_id || existing.customer_id, contact_name: orderData.customer_name };
    }

    this._log('[ZOHO_MOCK] Would PUT /inventory/v1/salesorders/' + salesorderId, {
      customer_id: contact.contact_id,
      line_items: (orderData.items || []).map((i) => ({ sku: i.sku, quantity: i.quantity, warehouse_id: i.fulfil_warehouse_id || orderData.warehouse_id || null }))
    });

    const salesorder = {
      ...existing,
      customer_id: contact.contact_id,
      customer_name: contact.contact_name || orderData.customer_name || existing.customer_name,
      ...(await this._buildSalesOrderFields(orderData))
    };

    this._salesOrders.set(salesorderId, salesorder);
    return { code: 0, message: 'Sales order updated successfully [MOCK MODE]', salesorder };
  }

  /**
   * Everything createSalesOrder and updateSalesOrder share — every field
   * except the identity ones each caller sets itself
   * (salesorder_id/number/status/date/customer_id/customer_name).
   */
  async _buildSalesOrderFields(orderData) {
    const isCredit =
      orderData.customer_type === 'credit' || orderData.customer_master_type === 'credit';
    const customerTypeLabel = isCredit ? 'Credit Customer' : 'Non-Credit Patient';
    const paymentStatusLabel = isCredit
      ? 'Credit Terms (Auto-approved)'
      : 'Pending Finance Verification';

    // Mirrors LiveZohoAdapter's TestGM- notes-prefixing exactly, so the
    // mock's response shape stays a faithful stand-in — see that file for
    // why this exists.
    const isTestOrder = /^TestGM-/i.test(orderData.getmeds_order_id || '');
    const notes = isTestOrder
      ? `TEST — DO NOT FULFILL. Order No.: ${orderData.getmeds_order_id}`
      : `Order No.: ${orderData.getmeds_order_id}`;

    // Mirrors LiveZohoAdapter's salesperson resolution exactly, refusal
    // included: the name is resolved to an id against this mock's own list
    // and an unmatched one throws. Being lenient here would let the suite
    // pass while live orders fail — or worse, while live quietly creates a
    // Salesperson, which is what actually happened before Sep 2.
    const salespersonName = (orderData.salesperson_name || '').trim();
    if (!salespersonName) {
      throw new SalespersonNotFoundError(null);
    }
    const salespersonMatch = findSalesperson(this._salespersons, salespersonName);
    if (!salespersonMatch) {
      throw new SalespersonNotFoundError(salespersonName);
    }

    return {
      total: orderData.total_amount,
      reference_number: orderData.getmeds_order_id,
      notes,
      salesperson_id: salespersonMatch.salesperson_id,
      salesperson_name: salespersonMatch.salesperson_name,
      // Sep 9, 2026: mirrors LiveZohoAdapter's shipment_date so a test can
      // assert what would have been sent. Omitted when blank, exactly as
      // there — the mock being lenient where live is strict is the divergence
      // that hid the listSalespersons parsing bug.
      // Sep 19, 2026: also omitted when it has already passed — see
      // LiveZohoAdapter's Sep 19 note on why.
      ...(orderData.expected_shipment_date && orderData.expected_shipment_date >= manilaTodayDateString()
        ? { shipment_date: orderData.expected_shipment_date }
        : {}),
      line_items: (orderData.items || []).map((item) => ({
        item_id: item.zoho_item_id || null,
        name: item.name,
        quantity: item.quantity,
        rate: item.unit_price,
        item_total: item.subtotal
      })),
      custom_fields: [
        { label: 'Getmeds Customer Type', value: customerTypeLabel },
        { label: 'Payment Status', value: paymentStatusLabel },
        // Sep 2, 2026: mirrors LiveZohoAdapter's cf_division /
        // cf_sub_division so a test can assert what would have been sent.
        // Omitted entirely when blank, exactly as there.
        ...(orderData.division ? [{ label: 'Division', value: orderData.division }] : []),
        ...(orderData.sub_division ? [{ label: 'Sub-division', value: orderData.sub_division }] : []),
        // Sep 14, 2026: mirrors LiveZohoAdapter's cf_head_quarter.
        ...(orderData.headquarter ? [{ label: 'Headquarter', value: orderData.headquarter }] : []),
        // Sep 8, 2026 (3): mirrors LiveZohoAdapter's cf_gm_lead_id so a test
        // can assert what would have been sent. Omitted when blank, same
        // convention as every other custom field here.
        ...(orderData.gm_lead_id ? [{ label: 'GM Lead ID', value: orderData.gm_lead_id }] : [])
      ],
      // Sep 18, 2026: mirrors LiveZohoAdapter's template_id mapping exactly
      // (see that file's TEMPLATE_ID_BY_INVOICING_FROM), so a test can assert
      // what would have been sent without needing a live Zoho call.
      ...(TEMPLATE_ID_BY_INVOICING_FROM[orderData.invoicing_from]
        ? { template_id: TEMPLATE_ID_BY_INVOICING_FROM[orderData.invoicing_from], template_name: orderData.invoicing_from === '2mg Incorporated' ? '2MG Template' : 'Standard Template' }
        : {})
    };
  }

  /**
   * Oct 9, 2026: per-warehouse stock, shaped like Zoho's item.warehouses. Deterministic so a
   * mock test is repeatable:
   *   MOCK-ITEM-P1: plenty in the main warehouse, 50 in Cebu
   *   MOCK-ITEM-P2: only 3 in the main warehouse (short for most orders), 500 in Cebu, 200 in Davao
   *   anything else: 5,000 in the main warehouse
   * The warehouse names are the real ones; the ids are made up (W-...).
   */
  async getItemWarehouses(zohoItemId) {
    if (this._simulatedOutage) throw new Error('Simulated Zoho API outage (Test Mode) — getItemWarehouses rejected on purpose.');
    const table = {
      'MOCK-ITEM-P1': { 'W-MAIN': [1000, 40], 'W-CEBU': [50, 0] },
      'MOCK-ITEM-P2': { 'W-MAIN': [3, 0], 'W-CEBU': [500, 20], 'W-DAVAO': [200, 0] }
    };
    const stock = table[zohoItemId] || { 'W-MAIN': [5000, 0] };
    const warehouses = [
      { id: 'W-MAIN', name: 'Getmeds Philippines Inc.', primary: true, status: 'active' },
      { id: 'W-CEBU', name: 'CEBU WAREHOUSE', primary: false, status: 'active' },
      { id: 'W-DAVAO', name: 'DAVAO WAREHOUSE', primary: false, status: 'active' },
      { id: 'W-CONSIGN', name: 'CONSIGNMENT WAREHOUSE', primary: false, status: 'active' },
      { id: 'W-EXPIRED', name: 'EXPIRED STOCKS', primary: false, status: 'active' },
      { id: 'W-OLD', name: 'HOMESTOCKS- NASHRINA', primary: false, status: 'inactive' }
    ].map((w) => {
      const [onHand, committed] = stock[w.id] || [0, 0];
      return {
        warehouse_id: w.id,
        warehouse_name: w.name,
        status: w.status,
        is_primary: w.primary,
        warehouse_stock_on_hand: onHand,
        warehouse_committed_stock: committed,
        warehouse_available_for_sale_stock: onHand - committed,
        warehouse_actual_available_stock: onHand,
        warehouse_actual_committed_stock: committed,
        warehouse_actual_available_for_sale_stock: onHand - committed,
        warehouse_quantity_in_transit: 0,
        batches: []
      };
    });
    return { code: 0, message: 'success [MOCK MODE]', warehouses };
  }

  setItemBatchesForTest(zohoItemId, batches) {
    if (!this._itemBatches) this._itemBatches = new Map();
    this._itemBatches.set(String(zohoItemId), batches);
  }

  async getItemBatches(zohoItemId) {
    if (this._itemBatches && this._itemBatches.has(String(zohoItemId))) {
      return { code: 0, message: 'success [MOCK MODE]', batches: this._itemBatches.get(String(zohoItemId)) };
    }
    const idStr = String(zohoItemId || 'MOCK');
    const batches = [
      {
        batch_id: `B-EXP-${idStr}`,
        batch_in_id: `BI-EXP-${idStr}`,
        batch_number: 'MOCK-EXPIRED-01',
        manufacturer_batch_number: 'MOCK-EXPIRED-01',
        manufactured_date: '2024-01-01',
        expiry_date: '2025-01-31',
        in_quantity: 50,
        balance_quantity: 20,
        warehouse_id: '',
        associated_warehouses: [
          { warehouse_id: 'W-MAIN', in_quantity: 50, balance_quantity: 20 }
        ],
        status: 'active'
      },
      {
        batch_id: `B-1-${idStr}`,
        batch_in_id: `BI-1-${idStr}`,
        batch_number: 'MOCK-BT-A1',
        manufacturer_batch_number: 'MOCK-BT-A1',
        manufactured_date: '2026-01-15',
        expiry_date: '2027-06-30',
        in_quantity: 120,
        balance_quantity: 80,
        warehouse_id: '',
        associated_warehouses: [
          { warehouse_id: 'W-MAIN', in_quantity: 80, balance_quantity: 50 },
          { warehouse_id: 'W-CEBU', in_quantity: 40, balance_quantity: 30 }
        ],
        status: 'active'
      },
      {
        batch_id: `B-2-${idStr}`,
        batch_in_id: `BI-2-${idStr}`,
        batch_number: 'MOCK-BT-B2',
        manufacturer_batch_number: 'MOCK-BT-B2',
        manufactured_date: '2026-05-01',
        expiry_date: '2028-03-31',
        in_quantity: 200,
        balance_quantity: 200,
        warehouse_id: '',
        associated_warehouses: [
          { warehouse_id: 'W-MAIN', in_quantity: 150, balance_quantity: 150 },
          { warehouse_id: 'W-DAVAO', in_quantity: 50, balance_quantity: 50 }
        ],
        status: 'active'
      }
    ];
    return { code: 0, message: 'success [MOCK MODE]', batches };
  }

  /** The made-up Sales Order + invoice for a sample order, e.g. ZSO-DEV-0032. Only ids starting ZSO-DEV-. */
  _devDoc(soId) {
    if (!String(soId || '').startsWith('ZSO-DEV-')) return null;
    if (!this._devDocs.has(soId)) {
      const paid = String(soId).endsWith('0033'); // GM-DEV-0033 is the invoiced-and-paid sample
      this._devDocs.set(soId, { soStatus: 'open', status: paid ? 'paid' : 'sent', total: 3589, balance: paid ? 0 : 3589 });
    }
    const d = this._devDocs.get(soId);
    const suffix = String(soId).slice('ZSO-'.length);
    return {
      d,
      invoice: { invoice_id: `ZINV-${suffix}`, invoice_number: `INV-${suffix}`, reference_number: `SO-${suffix}`, status: d.status, total: d.total, balance: d.balance },
      salesorder: { salesorder_id: soId, salesorder_number: `SO-${suffix}`, status: d.soStatus, invoices: [{ invoice_id: `ZINV-${suffix}`, invoice_number: `INV-${suffix}`, status: d.status, total: d.total, balance: d.balance }] }
    };
  }

  /** Dev only: change what the mock Zoho says about a sample order. patch: { status, balance, soStatus }. */
  setDevInvoice(soId, patch = {}) {
    const doc = this._devDoc(soId);
    if (!doc) throw new Error('Only sample orders (ZSO-DEV-*) can be changed in the mock Zoho.');
    const d = doc.d;
    if (patch.status) d.status = String(patch.status);
    if (patch.balance !== undefined) d.balance = Number(patch.balance);
    if (patch.soStatus) d.soStatus = String(patch.soStatus);
    return this._devDoc(soId);
  }

  /** Dev only: raise a made-up credit note against a sample order's invoice. */
  setDevCreditNote(soId, { total, status = 'open' } = {}) {
    const doc = this._devDoc(soId);
    if (!doc) throw new Error('Only sample orders (ZSO-DEV-*) can have a credit note in the mock Zoho.');
    const suffix = String(soId).slice('ZSO-'.length);
    const cn = { creditnote_id: `ZCN-${suffix}`, creditnote_number: `CN-${suffix}`, status, reference_number: doc.invoice.invoice_number, total: Number(total ?? doc.d.total), balance: Number(total ?? doc.d.total), customer_id: null };
    this._devCreditNotes.set(cn.creditnote_number, cn);
    return cn;
  }

  async findCreditNotes({ creditnote_number, reference_number } = {}) {
    if (this._simulatedOutage) throw new Error('Simulated Zoho API outage (Test Mode) — findCreditNotes rejected on purpose.');
    const all = [...this._devCreditNotes.values()];
    const rows = all.filter((c) => (!creditnote_number || c.creditnote_number === creditnote_number) && (!reference_number || c.reference_number === reference_number));
    return { code: 0, message: 'success [MOCK MODE]', creditnotes: rows };
  }

  async getInvoice(invoiceId) {
    if (this._simulatedOutage) throw new Error('Simulated Zoho API outage (Test Mode) — getInvoice rejected on purpose.');
    const m = /^ZINV-(DEV-\d+)$/.exec(String(invoiceId || ''));
    const doc = m ? this._devDoc(`ZSO-${m[1]}`) : null;
    if (!doc) return { code: 4, message: 'The invoice ID given seems to be incorrect. [MOCK MODE]' };
    return { code: 0, message: 'success [MOCK MODE]', invoice: doc.invoice };
  }

  async getSalesOrder(salesorderId) {
    const dev = this._devDoc(salesorderId);
    if (dev) return { code: 0, message: 'success [MOCK MODE]', salesorder: dev.salesorder };
    const salesorder = this._salesOrders.get(salesorderId);
    if (!salesorder) {
      return { code: 4, message: `The Sales Order ID given seems to be incorrect. [MOCK MODE]` };
    }
    return { code: 0, message: 'success', salesorder };
  }

  async listRecentSalesOrders(limit = 5) {
    const all = [...this._salesOrders.values()].reverse();
    return { code: 0, message: 'success', salesorders: all.slice(0, limit) };
  }

  /**
   * Sep 9, 2026: accepts (and mostly ignores) the same `(params, opts)` shape
   * LiveZohoAdapter's paginated walk takes, and returns the same
   * truncated/newWatermark/stoppedEarly keys — same reasoning as
   * listContacts/listItems below. Still calls `opts.onPage` once so an import
   * job started against mock mode reports SOME progress rather than jumping
   * from 0% straight to done.
   */
  async listSalesOrders(params = {}, opts = {}) {
    const salesorders = [...this._salesOrders.values()];
    if (opts.onPage) {
      try { opts.onPage({ processed: salesorders.length, page: 1, hasMorePages: false }); } catch (_) {}
    }
    return { code: 0, message: 'success', salesorders, truncated: false, newWatermark: null, stoppedEarly: false };
  }

  async findSalesOrdersByReference(referenceNumber, { salesorderNumber = null } = {}) {
    const cleanRef = String(referenceNumber || '').trim().toUpperCase();
    const cleanSoNum = String(salesorderNumber || '').trim().toUpperCase();
    if (!cleanRef && !cleanSoNum) return { code: 0, message: 'success [MOCK MODE]', salesorders: [] };
    const salesorders = [...this._salesOrders.values()].filter((so) => {
      const ref = String(so.reference_number || '').trim().toUpperCase();
      const num = String(so.salesorder_number || '').trim().toUpperCase();
      const status = String(so.status || '').trim().toLowerCase();
      if (['void', 'cancelled'].includes(status)) return false;
      return (cleanSoNum && num === cleanSoNum) || (cleanRef && ref === cleanRef);
    });
    return { code: 0, message: 'success [MOCK MODE]', salesorders };
  }

  /**
   * Mirrors LiveZohoAdapter.listSalesOrderComments' shape. Read-only, like
   * there — this mock has no addComment either.
   *
   * The fixture set carries no history of its own (a mock Sales Order is
   * created and then never touched again), so this synthesises the ONE entry
   * Zoho would definitely have for any Sales Order that exists: its creation.
   * Enough for the import path's log ingestion to be exercised end to end in
   * mock mode without pretending to a richer history than the mock has.
   */
  async listSalesOrderComments(salesorderId) {
    const salesorder = this._salesOrders.get(salesorderId);
    if (!salesorder) {
      return { code: 4, message: 'The Sales Order ID given seems to be incorrect. [MOCK MODE]', comments: [] };
    }
    return {
      code: 0,
      message: 'success',
      comments: [
        {
          comment_id: `mock-comment-${salesorderId}`,
          salesorder_id: salesorderId,
          description: `Sales Order created for ${salesorder.customer_name || 'customer'}`,
          commented_by: salesorder.salesperson_name || 'Mock User',
          comment_type: 'system',
          operation_type: 'Added',
          date: (salesorder.created_time || new Date().toISOString()).slice(0, 10),
          date_description: 'Mock history entry',
          time: '00:00 AM'
        }
      ]
    };
  }

  // Aug 28, 2026: accepts (and mostly ignores) the same `(params, opts)`
  // shape LiveZohoAdapter's Quick Sync / progress-callback support added —
  // this fixture set is tiny and carries no `last_modified_time` field, so
  // there's no meaningful "since watermark" filtering to do here; mock/dev
  // mode always behaves like a (trivially fast) full pull regardless of
  // requested mode. Still calls `opts.onPage` once so a job started against
  // mock mode reports SOME progress instead of jumping straight from 0% to
  // done with nothing in between.
  /**
   * Create a contact, exactly as far as the mock can. Mirrors
   * LiveZohoAdapter.createContact's contract so the create path can be
   * exercised end to end without touching a real org.
   *
   * It also enforces the two rules the LIVE org enforces, because those are
   * what the calling code has to handle and a mock that accepts everything
   * would let both bugs through:
   *
   *   - cf_contact_number is mandatory
   *   - cf_lto_license_number is UNIQUE across contacts
   */
  async createContact(customer) {
    const c = customer || {};
    const displayName = String(c.display_name || '').trim();
    if (!displayName) throw new Error('createContact requires a display_name');
    const contactNumber = String(c.contact_number || '').trim();
    if (!contactNumber) throw new Error('createContact requires a contact_number');

    const lto = String(c.lto_license_number || '').trim();
    if (lto) {
      const clash = [...this._contacts.values()].find(
        (x) => String(x.cf_lto_license_number || '').trim().toLowerCase() === lto.toLowerCase()
      );
      if (clash) {
        // Shaped like Zoho's own duplicate complaint, so the caller's
        // handling is tested against something realistic.
        const err = new Error('The LTO License Number you have entered already exists.');
        err.zohoCode = 2;
        throw err;
      }
    }

    const contact_id = `MOCK-CONTACT-${this._contacts.size + 1}-${Date.now()}`;
    const contact = {
      contact_id,
      contact_name: displayName,
      company_name: c.company_name || '',
      email: c.email || '',
      phone: c.phone || '',
      customer_sub_type: c.customer_sub_type === 'individual' ? 'individual' : 'business',
      contact_type: 'customer',
      billing_address: c.billing_address || {},
      shipping_address: c.shipping_address || c.billing_address || {},
      cf_license_owner: c.license_owner || '',
      cf_lto_license_number: lto,
      cf_lto_type: c.lto_type || '',
      cf_license_issuance_date: c.license_issuance_date || '',
      cf_license_expiry_date: c.license_expiry_date || '',
      cf_is_doctor: !!c.is_doctor,
      cf_contact_number: contactNumber,
      cf_tin: c.tin || ''
    };
    this._contacts.set(contact_id, contact);
    this._log(`[ZOHO_MOCK] Would POST /contacts: ${displayName}`);
    return { code: 0, message: 'Contact created successfully', contact };
  }

  async listContacts(params = {}, opts = {}) {
    const contacts = [...this._contacts.values()];
    if (opts.onPage) {
      try { opts.onPage({ processed: contacts.length, page: 1, hasMorePages: false }); } catch (_) {}
    }
    return { code: 0, message: 'success', contacts, truncated: false, newWatermark: null, stoppedEarly: false };
  }

  async listItems(params = {}, opts = {}) {
    const items = [...this._items.values()];
    if (opts.onPage) {
      try { opts.onPage({ processed: items.length, page: 1, hasMorePages: false }); } catch (_) {}
    }
    return { code: 0, message: 'success', items, truncated: false, newWatermark: null, stoppedEarly: false };
  }

  /** Mirrors LiveZohoAdapter.listSalespersons' shape. Read-only, like there. */
  async listSalespersons() {
    return { code: 0, message: 'success', salespersons: [...this._salespersons] };
  }

  /** Mirrors LiveZohoAdapter.getContact's shape — returns the full seeded contact (including billing_address, if the fixture has one). */
  async getContact(contactId) {
    const contact = this._contacts.get(contactId);
    if (!contact) {
      return { code: 4, message: 'The contact ID given seems to be incorrect. [MOCK MODE]' };
    }
    return { code: 0, message: 'success', contact };
  }

  /**
   * Mirrors LiveZohoAdapter.updateContactTin: sets ONLY `cf_tin` on the
   * seeded in-memory contact, nothing else about it. See ZohoAdapter.js's
   * Sep 8, 2026 note for why this narrow write exists.
   */
  async updateContactTin(contactId, tin) {
    if (!contactId) throw new Error('updateContactTin requires a Zoho contact id');
    const value = String(tin || '').trim();
    if (!value) throw new Error('updateContactTin requires a non-empty tin value');

    const contact = this._contacts.get(contactId);
    if (!contact) {
      return { code: 4, message: 'The contact ID given seems to be incorrect. [MOCK MODE]' };
    }
    contact.cf_tin = value;
    this._log(`[ZOHO_MOCK] Would PUT /contacts/${contactId} custom_fields: [{cf_tin: "${value}"}]`);
    return { code: 0, message: 'Contact TIN updated successfully [MOCK MODE]', contact };
  }

  /**
   * Mirrors LiveZohoAdapter.updateContact: changes only the fields given a
   * value, and refuses an LTO licence another contact already holds, as Zoho
   * does. See ZohoAdapter.js's Sep 14, 2026 note.
   */
  async updateContact(contactId, fields = {}) {
    if (!contactId) throw new Error('updateContact requires a Zoho contact id');
    const contact = this._contacts.get(contactId);
    if (!contact) throw new Error('The contact ID given seems to be incorrect. [MOCK MODE]');
    const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';

    const lto = fields.custom?.lto_license_number;
    if (has(lto)) {
      const clash = [...this._contacts.values()].find(
        (x) => x.contact_id !== contactId &&
          String(x.cf_lto_license_number || '').trim().toLowerCase() === String(lto).trim().toLowerCase()
      );
      if (clash) throw new Error('The LTO License Number you have entered already exists.');
    }

    for (const key of ['contact_name', 'company_name', 'email', 'phone']) {
      if (has(fields[key])) contact[key] = String(fields[key]).trim();
    }
    if (fields.billing_address) contact.billing_address = { ...(contact.billing_address || {}), ...fields.billing_address };
    if (fields.shipping_address) contact.shipping_address = { ...(contact.shipping_address || {}), ...fields.shipping_address };
    for (const [key, value] of Object.entries(fields.custom || {})) {
      if (has(value)) contact[`cf_${key}`] = String(value).trim();
    }
    this._log(`[ZOHO_MOCK] Would PUT /contacts/${contactId}: ${Object.keys(fields).join(', ')}`);
    return { code: 0, message: 'Contact updated successfully [MOCK MODE]', contact };
  }

  /**
   * Mirrors LiveZohoAdapter.addSalesOrderAttachment: records the file
   * against the seeded in-memory Sales Order, adds nothing else, never
   * touches an existing attachment. See ZohoAdapter.js's Sep 8, 2026 (2)
   * note for why this narrow write exists.
   */
  async addSalesOrderAttachment(salesorderId, file) {
    const salesorder = this._salesOrders.get(salesorderId);
    if (!salesorder) {
      return { code: 4, message: 'The Sales Order ID given seems to be incorrect. [MOCK MODE]' };
    }
    const { filename, contentType, buffer } = file || {};
    if (!buffer || !buffer.length) throw new Error('addSalesOrderAttachment requires non-empty file data');

    const document = {
      document_id: `MOCK-DOC-${this._soCounter}-${(salesorder._attachments || []).length + 1}`,
      file_name: filename || 'attachment',
      file_type: contentType || 'application/octet-stream',
      file_size: buffer.length
    };
    salesorder._attachments = salesorder._attachments || [];
    salesorder._attachments.push(document);
    // Sep 22, 2026: the bytes themselves, kept OUT of the `document` object
    // above so nothing that logs or returns that object accidentally
    // serializes a Buffer — a separate map, mirroring how LiveZohoAdapter's
    // getSalesOrderAttachment reads bytes back that addSalesOrderAttachment
    // never itself returns.
    this._attachmentBuffers = this._attachmentBuffers || new Map();
    this._attachmentBuffers.set(document.document_id, buffer);
    this._log(`[ZOHO_MOCK] Would POST /salesorders/${salesorderId}/attachment: ${document.file_name}`);
    // Sep 22, 2026: `documents` (plural) alongside `document`, matching
    // LiveZohoAdapter's real shape now that it's been corrected — see its
    // own Sep 22 note. Code written against this mock should see the same
    // contract the live API actually has.
    return { code: 0, message: 'Attachment added successfully [MOCK MODE]', document, documents: [...salesorder._attachments] };
  }

  /** Nov 26, 2026: mirrors LiveZohoAdapter.addContactAttachment — records the file only. */
  async addContactAttachment(contactId, file) {
    const { filename, contentType, buffer } = file || {};
    if (!contactId) throw new Error('addContactAttachment requires a Zoho contact id');
    if (!buffer || !buffer.length) throw new Error('addContactAttachment requires non-empty file data');
    this._contactAttachments = this._contactAttachments || new Map();
    const list = this._contactAttachments.get(String(contactId)) || [];
    const document = {
      document_id: `MOCK-CDOC-${contactId}-${list.length + 1}`,
      file_name: filename || 'attachment',
      file_type: contentType || 'application/octet-stream',
      file_size: buffer.length
    };
    list.push(document);
    this._contactAttachments.set(String(contactId), list);
    this._log(`[ZOHO_MOCK] Would POST /contacts/${contactId}/attachment: ${document.file_name}`);
    return { code: 0, message: 'Attachment added successfully [MOCK MODE]', document, documents: [...list] };
  }

  /** See ZohoAdapter.js's Sep 22, 2026 note. Mirrors LiveZohoAdapter's contract exactly. */
  async getSalesOrderAttachment(salesorderId, documentId) {
    const salesorder = this._salesOrders.get(salesorderId);
    if (!salesorder) throw new Error('The Sales Order ID given seems to be incorrect. [MOCK MODE]');
    const document = (salesorder._attachments || []).find((d) => d.document_id === documentId);
    if (!document) throw new Error(`No attachment with document_id ${documentId} on this Sales Order. [MOCK MODE]`);
    const buffer = this._attachmentBuffers && this._attachmentBuffers.get(documentId);
    if (!buffer) throw new Error(`Attachment ${documentId} has no stored bytes in this mock session. [MOCK MODE]`);
    this._log(`[ZOHO_MOCK] Would GET /salesorders/${salesorderId}/attachment?document_id=${documentId}: ${document.file_name}`);
    return { buffer, contentType: document.file_type || 'application/octet-stream', fileName: document.file_name };
  }

  // ─── Sep 12, 2026: the Dispatch writes (see ZohoAdapter.js) ──────────────
  //
  // Each one changes the in-memory Sales Order the way Zoho would, so
  // getSalesOrder afterwards shows the invoice, package or shipment — which is
  // what workflowV2Service's "look before writing" step reads. The rules the
  // real org enforces are enforced here too, for the reason the rest of this
  // file gives: a mock that accepts everything lets the calling code's bugs
  // through. Zoho will not pack or invoice a draft Sales Order, and refuses a
  // shipment without its required fields.

  _workflowOutage(name) {
    if (this._simulatedOutage) {
      throw new Error(`Simulated Zoho API outage (Test Mode) — ${name} rejected on purpose.`);
    }
  }

  /** The stored Sales Order, with the line ids and progress counters Zoho returns. */
  _workflowSalesOrder(salesorderId) {
    const so = this._salesOrders.get(salesorderId);
    if (!so) {
      const err = new Error('The Sales Order ID given seems to be incorrect. [MOCK MODE]');
      err.httpStatus = 404;
      throw err;
    }
    so.invoices = so.invoices || [];
    so.packages = so.packages || [];
    (so.line_items || []).forEach((li, i) => {
      if (!li.line_item_id) li.line_item_id = `${so.salesorder_id}-L${i + 1}`;
      li.quantity_invoiced = li.quantity_invoiced || 0;
      li.quantity_packed = li.quantity_packed || 0;
      li.quantity_shipped = li.quantity_shipped || 0;
    });
    return so;
  }

  _nextDocNumber() {
    this._docCounter = (this._docCounter || 0) + 1;
    return String(this._docCounter).padStart(5, '0');
  }

  async createInvoiceFromSalesOrder(salesorder, opts = {}) {
    this._workflowOutage('createInvoiceFromSalesOrder');
    const so = this._workflowSalesOrder(salesorder && salesorder.salesorder_id);
    if (String(so.status || '').toLowerCase() === 'draft') {
      throw new Error('Mock Zoho: an invoice was requested for a Sales Order that is still a draft.');
    }
    const lines = so.line_items
      .map((li) => ({ li, quantity: Number(li.quantity || 0) - Number(li.quantity_invoiced || 0) }))
      .filter((x) => x.quantity > 0);
    if (!lines.length) throw new Error('Mock Zoho: nothing left to invoice on this Sales Order.');

    const n = this._nextDocNumber();
    const batchMap = opts.batchesBySoLineItemId || {};
    const INVOICE_TEMPLATE_ID_BY_INVOICING_FROM = {
      '2mg Incorporated': '2254168000013830593',
      'Getmeds Philippines Inc.': '2254168000000017001'
    };
    const soCfVal = (apiName) => so?.custom_field_hash?.[apiName]
      || (Array.isArray(so?.custom_fields) ? so.custom_fields.find((c) => c.api_name === apiName)?.value : null)
      || null;
    const effectiveDoctorName = opts.doctorName || soCfVal('cf_doctor_name');
    const effectiveInvoicingFrom = opts.invoicingFrom || soCfVal('cf_invoicing_from');
    const effectiveOrderSource = opts.orderSource || soCfVal('cf_source');
    const templateId = (effectiveInvoicingFrom && INVOICE_TEMPLATE_ID_BY_INVOICING_FROM[effectiveInvoicingFrom]) || null;

    const customFields = [];
    if (effectiveDoctorName) customFields.push({ customfield_id: '2254168001890600049', api_name: 'cf_doctor_name', value: effectiveDoctorName });
    if (effectiveInvoicingFrom) customFields.push({ customfield_id: '2254168001900812588', api_name: 'cf_invoicing_from', value: effectiveInvoicingFrom });
    if (effectiveOrderSource) customFields.push({ customfield_id: '2254168001929089197', api_name: 'cf_source', value: effectiveOrderSource });
    const invoice = {
      invoice_id: `MOCK-INV-${n}`,
      invoice_number: opts.invoiceNumber ? String(opts.invoiceNumber).trim() : `INV-${n}`,
      ...(templateId ? {
        template_id: templateId,
        template_name: effectiveInvoicingFrom === '2mg Incorporated' ? '2MG  Invoice' : 'Standard Getmeds Template'
      } : {}),
      status: 'draft',
      date: opts.date || new Date().toISOString().slice(0, 10),
      customer_id: so.customer_id,
      reference_number: so.salesorder_number || so.reference_number,
      custom_fields: customFields,
      total: so.total,
      line_items: lines.map((x) => {
        const linePicks = Array.isArray(batchMap[String(x.li.line_item_id)])
          ? batchMap[String(x.li.line_item_id)]
          : [];
        const warehouseId = linePicks[0]?.warehouse_id || x.li.warehouse_id || opts.warehouseId || null;
        return {
          salesorder_item_id: x.li.line_item_id,
          quantity: x.quantity,
          rate: x.li.rate,
          ...(warehouseId ? { warehouse_id: warehouseId } : {}),
          ...(linePicks.length ? { batches: linePicks } : {})
        };
      })
    };
    lines.forEach((x) => { x.li.quantity_invoiced += x.quantity; });
    so.invoices.push({ invoice_id: invoice.invoice_id, invoice_number: invoice.invoice_number, status: 'draft', date: invoice.date, total: invoice.total });
    this._log(`[ZOHO_MOCK] Would POST /invoices for ${so.salesorder_number}`);
    return { code: 0, message: 'The invoice has been created. [MOCK MODE]', invoice };
  }

  async markInvoiceSent(invoiceId) {
    this._workflowOutage('markInvoiceSent');
    for (const so of this._salesOrders.values()) {
      const inv = (so.invoices || []).find((i) => i.invoice_id === invoiceId);
      if (inv) {
        inv.status = 'sent';
        this._log(`[ZOHO_MOCK] Would POST /invoices/${invoiceId}/status/sent`);
        return { code: 0, message: 'Invoice status has been changed to Sent. [MOCK MODE]' };
      }
    }
    const err = new Error('The invoice ID given seems to be incorrect. [MOCK MODE]');
    err.httpStatus = 404;
    throw err;
  }

  async createPackageForSalesOrder(salesorder, opts = {}) {
    this._workflowOutage('createPackageForSalesOrder');
    const so = this._workflowSalesOrder(salesorder && salesorder.salesorder_id);
    if (String(so.status || '').toLowerCase() === 'draft') {
      throw new Error('Mock Zoho: a draft Sales Order cannot be packaged — confirm it first.');
    }
    const lines = so.line_items
      .map((li) => ({ li, quantity: Number(li.quantity || 0) - Number(li.quantity_packed || 0) }))
      .filter((x) => x.quantity > 0);
    if (!lines.length) throw new Error('Mock Zoho: nothing left to pack on this Sales Order.');

    const n = this._nextDocNumber();
    const batchMap = opts.batchesBySoLineItemId || {};
    const pkg = {
      package_id: `MOCK-PKG-${n}`,
      package_number: `PKG-${n}`,
      salesorder_id: so.salesorder_id,
      status: 'not_shipped',
      date: opts.date || new Date().toISOString().slice(0, 10),
      line_items: lines.map((x) => {
        const linePicks = Array.isArray(batchMap[String(x.li.line_item_id)])
          ? batchMap[String(x.li.line_item_id)]
          : [];
        const warehouseId = linePicks[0]?.warehouse_id || x.li.warehouse_id || opts.warehouseId || null;
        return {
          so_line_item_id: x.li.line_item_id,
          quantity: x.quantity,
          ...(warehouseId ? { warehouse_id: warehouseId } : {}),
          ...(linePicks.length ? { batches: linePicks } : {})
        };
      })
    };
    lines.forEach((x) => { x.li.quantity_packed += x.quantity; });
    so.packages.push({ package_id: pkg.package_id, package_number: pkg.package_number, status: 'not_shipped' });
    this._log(`[ZOHO_MOCK] Would POST /packages?salesorder_id=${so.salesorder_id}`);
    return { code: 0, message: 'Package created successfully. [MOCK MODE]', package: pkg };
  }

  async createShipmentForPackage({ salesorderId, packageId, shipmentNumber, date, deliveryMethod, trackingNumber } = {}) {
    this._workflowOutage('createShipmentForPackage');
    const n = this._nextDocNumber();
    const resolvedShipmentNo = String(shipmentNumber || '').trim() || `SH-${n}`;
    if (!date || !deliveryMethod) {
      throw new Error('Mock Zoho: date and delivery_method are required.');
    }
    const so = this._workflowSalesOrder(salesorderId);
    const pkg = so.packages.find((p) => p.package_id === packageId);
    if (!pkg) throw new Error(`Mock Zoho: package ${packageId} is not on Sales Order ${so.salesorder_number}.`);
    if (pkg.shipment_id) throw new Error(`Mock Zoho: package ${pkg.package_number} has already been shipped.`);

    const cleanTracking = String(trackingNumber || '').trim();
    let shortTracking = cleanTracking;
    let notes = '';
    if (cleanTracking.length >= 100) {
      const m = cleanTracking.match(/[?&](PH[A-Za-z0-9_-]{6,})/i);
      shortTracking = m ? m[1].slice(0, 99) : (/^https?:\/\//i.test(cleanTracking) ? 'Tracking link (see notes)' : cleanTracking.slice(0, 99));
      notes = `Tracking link: ${cleanTracking}`;
    }

    Object.assign(pkg, {
      shipment_id: `MOCK-SHP-${n}`,
      shipment_number: resolvedShipmentNo,
      shipment_status: 'shipped',
      status: 'shipped',
      carrier: deliveryMethod,
      delivery_method: deliveryMethod,
      tracking_number: shortTracking,
      notes,
      shipment_date: date
    });
    so.line_items.forEach((li) => { li.quantity_shipped = li.quantity_packed; });
    this._log(`[ZOHO_MOCK] Would POST /shipmentorders?package_ids=${packageId}&salesorder_id=${so.salesorder_id}`);
    return {
      code: 0,
      message: 'Shipment created successfully. [MOCK MODE]',
      shipmentorder: {
        shipment_id: pkg.shipment_id,
        shipment_number: resolvedShipmentNo,
        status: 'shipped',
        salesorder_id: so.salesorder_id,
        carrier: deliveryMethod,
        delivery_method: deliveryMethod,
        tracking_number: pkg.tracking_number,
        ...(notes ? { notes } : {})
      }
    };
  }

  async updateShipmentTracking(shipmentId, { deliveryMethod, trackingNumber, shipmentNumber, date } = {}) {
    this._workflowOutage('updateShipmentTracking');
    for (const so of this._salesOrders.values()) {
      const pkg = (so.packages || []).find((p) => p.shipment_id === shipmentId);
      if (pkg) {
        if (String(deliveryMethod || '').trim()) {
          pkg.delivery_method = String(deliveryMethod).trim();
          pkg.carrier = String(deliveryMethod).trim();
        }
        if (trackingNumber !== undefined && trackingNumber !== null) {
          const clean = String(trackingNumber).trim();
          if (clean.length >= 100) {
            const m = clean.match(/[?&](PH[A-Za-z0-9_-]{6,})/i);
            pkg.tracking_number = m ? m[1].slice(0, 99) : (/^https?:\/\//i.test(clean) ? 'Tracking link (see notes)' : clean.slice(0, 99));
            pkg.notes = `Tracking link: ${clean}`;
          } else {
            pkg.tracking_number = clean;
          }
        }
        if (String(shipmentNumber || '').trim()) pkg.shipment_number = String(shipmentNumber).trim();
        if (date) pkg.shipment_date = date;
        this._log(`[ZOHO_MOCK] Would PUT /shipmentorders/${shipmentId}`);
        return {
          code: 0,
          message: 'Shipment updated successfully. [MOCK MODE]',
          shipmentorder: {
            shipment_id: pkg.shipment_id,
            shipment_number: pkg.shipment_number,
            status: pkg.shipment_status || 'shipped',
            salesorder_id: so.salesorder_id,
            carrier: pkg.carrier,
            delivery_method: pkg.delivery_method,
            tracking_number: pkg.tracking_number,
            ...(pkg.notes ? { notes: pkg.notes } : {})
          }
        };
      }
    }
    const err = new Error('The shipment ID given seems to be incorrect. [MOCK MODE]');
    err.httpStatus = 404;
    throw err;
  }

  async listTransferOrders() {
    const sample = [
      {
        transfer_order_id: 'MOCK-TO-379',
        transfer_order_number: 'TO-00379',
        date: '2026-11-19',
        from_warehouse_id: 'W-MAIN',
        from_warehouse_name: 'Getmeds Philippines Inc.',
        to_warehouse_id: 'W-DAVAO',
        to_warehouse_name: 'DAVAO WAREHOUSE',
        description: 'GETMEDS TRANSFER TO DAVAO WAREHOUSE',
        status: 'transferred',
        quantity_transfer: 144,
        line_items: [
          {
            line_item_id: 'MOCK-TOI-1',
            item_id: 'MOCK-ITEM-P1',
            name: 'PaloGet',
            sku: 'GM-4497',
            unit: 'Vials',
            quantity_transfer: 144,
            batches: [{ batch_number: 'M2507479', expiry_date: '2028-07-31', out_quantity: 144 }]
          }
        ]
      },
      {
        transfer_order_id: 'MOCK-TO-EXP',
        transfer_order_number: 'TO-00999',
        date: '2026-11-19',
        from_warehouse_id: 'W-MAIN',
        from_warehouse_name: 'Getmeds Philippines Inc.',
        to_warehouse_id: 'W-EXPIRED',
        to_warehouse_name: 'EXPIRED STOCKS',
        status: 'transferred',
        line_items: []
      }
    ];
    this._transferOrders = this._transferOrders || new Map(sample.map((t) => [t.transfer_order_id, t]));
    return { code: 0, message: 'success', transfer_orders: [...this._transferOrders.values()] };
  }

  async getTransferOrder(transferOrderId) {
    if (!this._transferOrders) await this.listTransferOrders();
    const to = this._transferOrders.get(transferOrderId);
    if (!to) throw new Error('Transfer order not found. [MOCK MODE]');
    return { code: 0, message: 'success', transfer_order: to };
  }

  async listWarehouses() {
    return {
      code: 0,
      message: 'success',
      warehouses: [
        { warehouse_id: 'W-MAIN', warehouse_name: 'Getmeds Philippines Inc.', address: 'No. 17 Unit 305 Vatican Bldg Vatican Drive', city: 'Las Pinas', state: 'NCR', status: 'active' },
        { warehouse_id: 'W-CEBU', warehouse_name: 'CEBU WAREHOUSE', address: '', city: '', status: 'active' },
        { warehouse_id: 'W-DAVAO', warehouse_name: 'DAVAO WAREHOUSE', address: '', city: '', status: 'active' },
        { warehouse_id: 'W-CONSIGN', warehouse_name: 'CONSIGNMENT WAREHOUSE', address: '', city: '', status: 'active' },
        { warehouse_id: 'W-EXPIRED', warehouse_name: 'EXPIRED STOCKS', address: '', city: '', status: 'active' }
      ]
    };
  }

  async markShipmentDelivered(shipmentId) {
    this._workflowOutage('markShipmentDelivered');
    for (const so of this._salesOrders.values()) {
      const pkg = (so.packages || []).find((p) => p.shipment_id === shipmentId);
      if (pkg) {
        pkg.shipment_status = 'delivered';
        pkg.status = 'delivered';
        this._log(`[ZOHO_MOCK] Would POST /shipmentorders/${shipmentId}/status/delivered`);
        return { code: 0, message: 'The Shipment Order has been marked as Delivered. [MOCK MODE]' };
      }
    }
    const err = new Error('The shipment ID given seems to be incorrect. [MOCK MODE]');
    err.httpStatus = 404;
    throw err;
  }

  /**
   * Mirrors LiveZohoAdapter.confirmSalesOrder: flips the seeded order's
   * status to 'confirmed' and reports an already-confirmed order as success,
   * exactly as the live call does. See ZohoAdapter.js for why this write is
   * allowed.
   */
  async confirmSalesOrder(salesorderId) {
    const salesorder = this._salesOrders.get(salesorderId);
    if (!salesorder) {
      return { code: 4, message: 'The Sales Order ID given seems to be incorrect. [MOCK MODE]' };
    }

    if (String(salesorder.status || '').toLowerCase() === 'confirmed') {
      return {
        code: 0,
        message: 'Sales Order was already confirmed [MOCK MODE]',
        alreadyConfirmed: true
      };
    }

    salesorder.status = 'confirmed';
    this._log(`[ZOHO_MOCK] Would POST /salesorders/${salesorderId}/status/confirmed`);
    return { code: 0, message: 'Sales Order confirmed [MOCK MODE]' };
  }

  /** Dec 21, 2026: see ZohoAdapter.voidSalesOrder. */
  async voidSalesOrder(salesorderId) {
    const salesorder = this._salesOrders.get(salesorderId);
    if (!salesorder) {
      // A mock restart forgets its Sales Orders; the Hub's record is what is being tested.
      this._log(`[ZOHO_MOCK] Would POST /salesorders/${salesorderId}/status/void (not in mock memory)`);
      return { code: 0, message: 'Sales Order voided [MOCK MODE]' };
    }
    if (String(salesorder.status || '').toLowerCase() === 'void') {
      return { code: 0, message: 'Sales Order was already void [MOCK MODE]', alreadyVoid: true };
    }
    salesorder.status = 'void';
    this._log(`[ZOHO_MOCK] Would POST /salesorders/${salesorderId}/status/void`);
    return { code: 0, message: 'Sales Order voided [MOCK MODE]' };
  }
}

module.exports = MockZohoAdapter;
