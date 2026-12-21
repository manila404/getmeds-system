const fs = require('fs');
const path = require('path');
const ZohoAdapter = require('../src/integrations/zoho/ZohoAdapter');
const MockZohoAdapter = require('../src/integrations/zoho/MockZohoAdapter');
const { _buildAdapterForTest } = require('../src/integrations/zoho');

const sampleOrderData = {
  getmeds_order_id: 'GM-20260821-0001',
  customer_name: 'Juana Dela Cruz (Fixture)',
  customer_type: 'direct',
  customer_master_type: 'direct',
  total_amount: 100,
  delivery_address: '123 Test St',
  // Sep 2, 2026 (2): required now. createSalesOrder refuses an order it
  // cannot resolve to a salesperson_id, so a fixture without one no longer
  // reaches the assertions these tests are actually about.
  salesperson_name: 'TEST | MEDREP',
  items: [{ sku: 'PARA-500-TAB', name: 'Paracetamol 500mg Tablet', quantity: 10, unit_price: 2.25, subtotal: 22.5 }]
};

describe('ZohoAdapter contract — safety by design', () => {
  it('declares no delete/void/remove/destroy/write-off method anywhere on the base contract', () => {
    const methodNames = Object.getOwnPropertyNames(ZohoAdapter.prototype);
    const destructivePattern = /delete|void|remove|destroy|write.?off|purge/i;
    // Dec 21, 2026 (Aaron): ONE named exception, on purpose — voidSalesOrder, used only to void a
    // split order's second Sales Order once its lines are gone (orderSplitService). Still no delete.
    const offenders = methodNames.filter((name) => destructivePattern.test(name) && name !== 'voidSalesOrder');
    expect(offenders).toEqual([]);
  });

  it('base class methods all throw "Not implemented" so a half-built adapter fails loudly, not silently', async () => {
    const base = new (class extends ZohoAdapter {})();
    await expect(base.createSalesOrder({})).rejects.toThrow('Not implemented');
    await expect(base.getSalesOrder('x')).rejects.toThrow('Not implemented');
    await expect(base.listSalesOrders()).rejects.toThrow('Not implemented');
  });
});

describe('MockZohoAdapter', () => {
  it('never performs a network call — module has no fetch/http/https/axios import', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/integrations/zoho/MockZohoAdapter.js'),
      'utf8'
    );
    expect(/require\(['"](https?|axios)['"]\)/.test(src)).toBe(false);
    expect(/\bfetch\(/.test(src)).toBe(false);
  });

  it('creates a sales order in the real Zoho response shape', async () => {
    const adapter = new MockZohoAdapter();
    const result = await adapter.createSalesOrder(sampleOrderData);

    expect(result.code).toBe(0);
    expect(result.salesorder).toMatchObject({
      status: 'draft',
      reference_number: sampleOrderData.getmeds_order_id,
      customer_name: sampleOrderData.customer_name
    });
    expect(result.salesorder.salesorder_id).toMatch(/^MOCK-SO-\d{6}$/);
    expect(result.salesorder.salesorder_number).toMatch(/^SO-\d{5}$/);
    expect(result.salesorder.line_items).toHaveLength(1);
  });

  it('round-trips: created sales orders can be fetched back by id and appear in listSalesOrders', async () => {
    const adapter = new MockZohoAdapter();
    const created = await adapter.createSalesOrder(sampleOrderData);
    const soId = created.salesorder.salesorder_id;

    const fetched = await adapter.getSalesOrder(soId);
    expect(fetched.salesorder.salesorder_id).toBe(soId);

    const listed = await adapter.listSalesOrders();
    expect(listed.salesorders.map((s) => s.salesorder_id)).toContain(soId);
  });

  it('getSalesOrder on an unknown id returns a Zoho-shaped error, not a crash', async () => {
    const adapter = new MockZohoAdapter();
    const result = await adapter.getSalesOrder('NOPE-DOES-NOT-EXIST');
    expect(result.code).not.toBe(0);
  });

  it('setSimulatedOutage(true) makes createSalesOrder reject; disabling it restores normal behavior', async () => {
    const adapter = new MockZohoAdapter();
    expect(adapter.isSimulatedOutage()).toBe(false);

    adapter.setSimulatedOutage(true);
    expect(adapter.isSimulatedOutage()).toBe(true);
    await expect(adapter.createSalesOrder(sampleOrderData)).rejects.toThrow(/[Ss]imulated Zoho.*outage/);

    adapter.setSimulatedOutage(false);
    expect(adapter.isSimulatedOutage()).toBe(false);
    const result = await adapter.createSalesOrder(sampleOrderData);
    expect(result.code).toBe(0);
  });

  it('createSalesOrder requires a REAL Zoho contact when given an explicit zoho_customer_id, and links line items via zoho_item_id only when present', async () => {
    const adapter = new MockZohoAdapter();
    const knownContactId = [...adapter._contacts.keys()][0];
    const result = await adapter.createSalesOrder({
      ...sampleOrderData,
      zoho_customer_id: knownContactId,
      items: [{ ...sampleOrderData.items[0], zoho_item_id: 'MOCK-ITEM-KNOWN' }]
    });
    expect(result.salesorder.customer_id).toBe(knownContactId);
    expect(result.salesorder.line_items[0].item_id).toBe('MOCK-ITEM-KNOWN');
  });
});

describe('ZohoAdapter contract — named workflow writes only; no payment, contact-create or item write', () => {
  /**
   * Sep 12, 2026: confirmSalesOrder LEFT this list, deliberately.
   *
   * It was trimmed with the rest of the "drive Zoho's pipeline from here"
   * family, and that principle still stands for the nine below: packing,
   * shipping, recording payments and writing items are Zoho's to own, and an
   * app that does them from the outside ends up disagreeing with the system of
   * record.
   *
   * Confirming is the one step that could not stay outside, because this app
   * creates every Sales Order as a DRAFT. A draft cannot be invoiced or packed
   * — so an order this app raised was inert in Zoho until a person remembered
   * to confirm it by hand, and Finance's verification, the step that is
   * supposed to release it, changed nothing at all. GM-20260912-0003 sat in
   * exactly that state.
   *
   * The distinction that makes it acceptable: confirming moves a document
   * forward through its documented next state and destroys nothing. A
   * confirmation made in error can be voided by a human in Zoho. That is not
   * true of the deletes this adapter still refuses outright — the test above
   * checks no delete/void/remove method exists anywhere, and it still passes.
   *
   * Sep 14, 2026: packing and shipping moved after all — see the exact-set
   * test at the end of this block for what changed and why. The old
   * catch-all names below stay forbidden.
   */
  it('still declares none of the old catch-all writes, and no payment, contact-create or item write', () => {
    const methodNames = Object.getOwnPropertyNames(ZohoAdapter.prototype);
    const removedMethods = [
      'findOrCreateContact', 'adjustStock', 'packSalesOrder',
      'shipSalesOrder', 'addOrderComment', 'recordPaymentForSalesOrder', 'createItem',
      'findOrCreateItem', 'activateItem'
    ];
    for (const m of removedMethods) {
      expect(methodNames).not.toContain(m);
    }
  });

  // Sep 19, 2026: same "declared everywhere" check every other new write
  // method has gotten here (see the file's own comments on
  // listSalespersons, updateContactTin, addSalesOrderAttachment,
  // createContact, confirmSalesOrder all having been forgotten from the
  // facade at least once) — updateSalesOrder is the first write against an
  // EXISTING Sales Order this app makes at all, so it earns the same check.
  it('declares updateSalesOrder on the contract, both adapters, and the facade', () => {
    const LiveZohoAdapter = require('../src/integrations/zoho/LiveZohoAdapter');
    const zoho = require('../src/integrations/zoho');
    expect(Object.getOwnPropertyNames(ZohoAdapter.prototype)).toContain('updateSalesOrder');
    expect(Object.getOwnPropertyNames(LiveZohoAdapter.prototype)).toContain('updateSalesOrder');
    expect(Object.getOwnPropertyNames(MockZohoAdapter.prototype)).toContain('updateSalesOrder');
    expect(typeof zoho.updateSalesOrder).toBe('function');
  });

  const WORKFLOW_METHODS = [
    'confirmSalesOrder', 'createInvoiceFromSalesOrder', 'markInvoiceSent',
    'createPackageForSalesOrder', 'createShipmentForPackage', 'markShipmentDelivered'
  ];

  it('declares the six workflow writes on the contract, both adapters, and the facade', () => {
    const LiveZohoAdapter = require('../src/integrations/zoho/LiveZohoAdapter');
    const zoho = require('../src/integrations/zoho');
    for (const m of WORKFLOW_METHODS) {
      expect(Object.getOwnPropertyNames(ZohoAdapter.prototype)).toContain(m);
      expect(Object.getOwnPropertyNames(LiveZohoAdapter.prototype)).toContain(m);
      expect(Object.getOwnPropertyNames(MockZohoAdapter.prototype)).toContain(m);
      // The facade is what the app actually calls — a method missing from its
      // list is undefined everywhere, however well the adapters implement it.
      expect(typeof zoho[m]).toBe('function');
    }
  });

  it('the mock refuses to invoice or pack a draft Sales Order, like the real org', async () => {
    const adapter = new MockZohoAdapter();
    const knownContactId = [...adapter._contacts.keys()][0];
    const { salesorder } = await adapter.createSalesOrder({ ...sampleOrderData, zoho_customer_id: knownContactId });
    const { salesorder: draft } = await adapter.getSalesOrder(salesorder.salesorder_id);
    await expect(adapter.createInvoiceFromSalesOrder(draft)).rejects.toThrow(/draft/);
    await expect(adapter.createPackageForSalesOrder(draft)).rejects.toThrow(/draft/);
  });

  it('the mock walks a Sales Order through confirm → invoice → package → shipment → delivered', async () => {
    const adapter = new MockZohoAdapter();
    const knownContactId = [...adapter._contacts.keys()][0];
    const { salesorder } = await adapter.createSalesOrder({ ...sampleOrderData, zoho_customer_id: knownContactId });
    const id = salesorder.salesorder_id;

    await adapter.confirmSalesOrder(id);
    let { salesorder: so } = await adapter.getSalesOrder(id);
    expect(so.status).toBe('confirmed');

    const { invoice } = await adapter.createInvoiceFromSalesOrder(so, { date: '2026-09-12' });
    expect(invoice.line_items[0].salesorder_item_id).toBe(so.line_items[0].line_item_id);
    await adapter.markInvoiceSent(invoice.invoice_id);

    ({ salesorder: so } = await adapter.getSalesOrder(id));
    expect(so.invoices).toEqual([expect.objectContaining({ invoice_id: invoice.invoice_id, status: 'sent' })]);
    await expect(adapter.createInvoiceFromSalesOrder(so)).rejects.toThrow(/nothing left to invoice/);

    const { package: pkg } = await adapter.createPackageForSalesOrder(so, { date: '2026-09-12' });
    await expect(adapter.createShipmentForPackage({ salesorderId: id, packageId: pkg.package_id }))
      .rejects.toThrow(/required/);
    const { shipmentorder } = await adapter.createShipmentForPackage({
      salesorderId: id, packageId: pkg.package_id, shipmentNumber: 'SH-TEST',
      date: '2026-09-12', deliveryMethod: 'LBC', trackingNumber: 'TRK-1'
    });
    await adapter.markShipmentDelivered(shipmentorder.shipment_id);

    ({ salesorder: so } = await adapter.getSalesOrder(id));
    expect(so.packages[0]).toEqual(expect.objectContaining({
      package_id: pkg.package_id, shipment_id: shipmentorder.shipment_id, shipment_status: 'delivered'
    }));
  });

  it('these six are the ONLY lifecycle writes — pinned as an exact set', () => {
    /**
     * Sep 14, 2026: rewritten, openly.
     *
     * The Sep 12 version pinned confirmSalesOrder as the only lifecycle write,
     * on the principle that invoicing, packing and shipping are Zoho's to own.
     * The direction agreed since (field guide, chapter 12: Dispatch works in
     * Getmeds) moves those steps into this app behind GETMEDS_WORKFLOW_V2, so
     * the set grows to the six below. It grows HERE, on purpose, rather than
     * by giving the new methods names the old pattern happened not to match.
     *
     * The pattern is widened to catch those names too, so anything added
     * beyond these six still fails exactly as the Sep 12 test intended. Void,
     * cancel and recording a payment stay out.
     */
    const lifecycleWrites = Object.getOwnPropertyNames(ZohoAdapter.prototype).filter((n) =>
      /^(confirm|pack|ship|void|cancel|invoice|record|mark|deliver)[A-Z]/.test(n) ||
      /^create(Invoice|Package|Shipment|Payment)/.test(n)
    );
    // Dec 21, 2026: + voidSalesOrder (a split order's emptied second Sales Order). Cancel and
    // recording a payment stay out.
    expect([...lifecycleWrites].sort()).toEqual([...WORKFLOW_METHODS, 'voidSalesOrder'].sort());
  });
});

describe('ZohoAdapter base class — simulated-outage no-op default', () => {
  it('setSimulatedOutage/isSimulatedOutage are safe no-ops unless overridden (e.g. by LiveZohoAdapter)', () => {
    const base = new (class extends ZohoAdapter {})();
    expect(() => base.setSimulatedOutage(true)).not.toThrow();
    expect(base.isSimulatedOutage()).toBe(false);
  });
});

describe('Zoho adapter factory — fail-closed guardrails', () => {
  it('defaults to mock mode when ZOHO_MODE is unset', () => {
    const adapter = _buildAdapterForTest({});
    expect(adapter.mode).toBe('mock');
  });

  it('falls back to mock mode on an unrecognized ZOHO_MODE value', () => {
    const adapter = _buildAdapterForTest({ ZOHO_MODE: 'production-please' });
    expect(adapter.mode).toBe('mock');
  });

  it('http-mock mode never requires or contacts a real org id', () => {
    const adapter = _buildAdapterForTest({ ZOHO_MODE: 'http-mock' });
    expect(adapter.mode).toBe('http-mock');
  });

  it('refuses to build a live adapter with no ZOHO_ORG_ID set', () => {
    expect(() => _buildAdapterForTest({ ZOHO_MODE: 'live' })).toThrow(/ZOHO_ORG_ID/);
  });

  it('refuses to build a live adapter with no allowlist set, even with an org id present', () => {
    expect(() =>
      _buildAdapterForTest({ ZOHO_MODE: 'live', ZOHO_ORG_ID: '999999999' })
    ).toThrow(/ZOHO_ALLOWED_ORG_IDS/);
  });

  it('refuses to build a live adapter whose org id is not in the allowlist', () => {
    expect(() =>
      _buildAdapterForTest({
        ZOHO_MODE: 'live',
        ZOHO_ORG_ID: '999999999',
        ZOHO_ALLOWED_ORG_IDS: '111111111,222222222'
      })
    ).toThrow(/not in ZOHO_ALLOWED_ORG_IDS/);
  });

  it('builds a live adapter successfully once its org id is explicitly allowlisted', () => {
    const adapter = _buildAdapterForTest({
      ZOHO_MODE: 'live',
      ZOHO_ORG_ID: '999999999',
      ZOHO_ALLOWED_ORG_IDS: '999999999'
    });
    expect(adapter.mode).toBe('live');
    // Note: constructing the adapter never makes a network call — only
    // calling one of its methods (createSalesOrder, etc.) would, and this
    // test deliberately does not do that.
  });
});
