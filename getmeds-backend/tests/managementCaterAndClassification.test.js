'use strict';

jest.mock('../src/db/database', () => ({
  prepare: jest.fn(() => ({
    get: jest.fn().mockResolvedValue(null),
    all: jest.fn().mockResolvedValue([]),
    run: jest.fn().mockResolvedValue({}),
  })),
}));
jest.mock('../src/services/auditService', () => ({
  logEvent: jest.fn().mockResolvedValue(undefined),
  resolveActor: jest.fn(async (u) => ({ id: u.id, name: u.name, role: u.role })),
}));
jest.mock('../src/services/orderScopeService', () => ({
  loadScope: jest.fn().mockResolvedValue({ mode: 'all', rules: [] }),
  scopeSql: jest.fn(() => ({ sql: '', params: [] })),
}));
jest.mock('../src/services/schemaColumns', () => ({
  hasColumn: jest.fn().mockResolvedValue(true),
}));

const db = require('../src/db/database');
const { logEvent } = require('../src/services/auditService');
const mgmt = require('../src/controllers/management.controller');

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

describe('Management catering and order type classification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('caterOrder claims an uncatered order and allows take over by another manager', async () => {
    const order = { id: 101, getmeds_order_id: 'GM-20261203-0005', status: 'pending_management_approval' };
    let latestEvent = null;

    db.prepare.mockImplementation((sql) => {
      if (sql.includes('FROM orders WHERE id')) return { get: jest.fn().mockResolvedValue(order) };
      if (sql.includes('FROM order_events')) return { get: jest.fn().mockImplementation(async () => latestEvent) };
      return { get: jest.fn().mockResolvedValue(null), all: jest.fn().mockResolvedValue([]), run: jest.fn().mockResolvedValue({}) };
    });

    logEvent.mockImplementation(async (ev) => {
      latestEvent = {
        event_type: ev.eventType,
        actor_id: ev.actorId,
        actor_name: ev.actorName,
        created_at: '2026-12-03T00:00:00Z',
      };
    });

    // Manager 1 (Zildjian) claims
    const res1 = mockRes();
    await mgmt.caterOrder(
      { params: { id: 101 }, user: { id: 10, name: 'Zildjian Bermas', role: 'management' } },
      res1,
      jest.fn()
    );
    expect(res1.statusCode).toBe(200);
    expect(res1.body.data.management_catered).toEqual({
      by: 'Zildjian Bermas',
      by_id: 10,
      at: '2026-12-03T00:00:00Z',
    });
    expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'MANAGEMENT_CATERED',
      actorName: 'Zildjian Bermas',
    }));

    // Manager 2 (Kuya Mans) takes over
    const res2 = mockRes();
    await mgmt.caterOrder(
      { params: { id: 101 }, user: { id: 11, name: 'Kuya Mans', role: 'management' } },
      res2,
      jest.fn()
    );
    expect(res2.statusCode).toBe(200);
    expect(res2.body.data.management_catered.by).toBe('Kuya Mans');
    expect(logEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      eventType: 'MANAGEMENT_CATERED',
      metadata: { took_over_from: 'Zildjian Bermas' },
    }));

    // Release catering
    const res3 = mockRes();
    await mgmt.releaseCaterOrder(
      { params: { id: 101 }, user: { id: 11, name: 'Kuya Mans', role: 'management' } },
      res3,
      jest.fn()
    );
    expect(res3.statusCode).toBe(200);
    expect(res3.body.data.management_catered).toBeNull();
    expect(logEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      eventType: 'MANAGEMENT_RELEASED',
    }));
  });

  test('caterOrder rejects terminal orders (409)', async () => {
    db.prepare.mockImplementation((sql) => {
      if (sql.includes('FROM orders WHERE id')) {
        return { get: jest.fn().mockResolvedValue({ id: 102, getmeds_order_id: 'GM-1', status: 'cancelled' }) };
      }
      return { get: jest.fn().mockResolvedValue(null) };
    });
    const res = mockRes();
    await mgmt.caterOrder(
      { params: { id: 102 }, user: { id: 10, name: 'Zildjian', role: 'management' } },
      res,
      jest.fn()
    );
    expect(res.statusCode).toBe(409);
  });

  test('getAllOrders attaches operational classification and management_catered', async () => {
    const sampleRows = [
      {
        id: 201,
        getmeds_order_id: 'GM-20261203-0005',
        status: 'pending_management_approval',
        customer_name: 'SOUTH ECIJA DOCTOR GENERAL HOSPITAL',
        customer_category: 'hospital',
        customer_type: 'direct',
        division: 'HOS',
        intake_source: 'Hospital PO',
        invoicing_from: '2mg Incorporated',
        total_amount: 20000,
        mgmt_cater_event: 'MANAGEMENT_CATERED',
        mgmt_cater_by_id: 10,
        mgmt_cater_by: 'Zildjian Bermas',
        mgmt_cater_at: '2026-12-03T00:00:00Z',
        sent_back_by: null,
        sent_back_at: null,
        sent_back_meta: null,
      },
      {
        id: 202,
        getmeds_order_id: 'GM-20261203-0003',
        status: 'pending_management_approval',
        customer_name: 'Dr. Christa Castillo-Cuyegkeng',
        customer_category: 'doctor',
        customer_type: 'credit',
        division: 'MD Telesales',
        intake_source: 'Doctor',
        intake_is_doctor: 1,
        invoicing_from: 'Getmeds Philippines Inc.',
        total_amount: 3600,
        mgmt_cater_event: null,
        mgmt_cater_by_id: null,
        mgmt_cater_by: null,
        mgmt_cater_at: null,
        sent_back_by: null,
        sent_back_at: null,
        sent_back_meta: null,
      },
    ];

    db.prepare.mockImplementation((sql) => {
      if (sql.includes('FROM orders o') && sql.includes('LIMIT ? OFFSET ?')) {
        return { all: jest.fn().mockResolvedValue(sampleRows) };
      }
      if (sql.includes('FROM order_items oi')) {
        return {
          all: jest.fn().mockResolvedValue([
            { id: 1, order_id: 201, product_id: 1, invoicing_from: '2mg Incorporated', product_name: 'Meropenem 1g', is_csp: 0 },
            { id: 2, order_id: 202, product_id: 2, invoicing_from: 'Getmeds Philippines Inc.', product_name: 'Ondansetron', is_csp: 0 },
          ]),
        };
      }
      if (sql.includes('FROM payment_proofs')) {
        return { all: jest.fn().mockResolvedValue([]) };
      }
      if (sql.includes('COUNT(*) as c')) {
        return { get: jest.fn().mockResolvedValue({ c: 2, total_amount: 23600 }) };
      }
      return { get: jest.fn().mockResolvedValue(null), all: jest.fn().mockResolvedValue([]) };
    });

    const res = mockRes();
    await mgmt.getAllOrders(
      { query: { status: 'pending_management_approval', limit: '100' }, user: { id: 10, role: 'management' } },
      res,
      jest.fn()
    );

    expect(res.statusCode).toBe(200);
    const [hosp, doc] = res.body.data.orders;
    expect(hosp.classification.transaction_kind).toBe('hospital');
    expect(hosp.classification.requires_si).toBe(true);
    expect(hosp.classification.entity_keys).toEqual(['2MG']);
    expect(hosp.management_catered).toEqual({ by: 'Zildjian Bermas', by_id: 10, at: '2026-12-03T00:00:00Z' });

    expect(doc.classification.transaction_kind).toBe('doctor');
    expect(doc.classification.requires_si).toBe(false);
    expect(doc.classification.entity_keys).toEqual(['GPI']);
    expect(doc.management_catered).toBeNull();
  });

  test('setQueueLane validates lane and logs shared MANAGEMENT_QUEUE_LANE event', async () => {
    const badRes = mockRes();
    await mgmt.setQueueLane(
      { params: { id: 101 }, body: { lane: 'invalid_lane' }, user: { id: 10, name: 'Zildjian', role: 'management' } },
      badRes,
      jest.fn()
    );
    expect(badRes.statusCode).toBe(400);

    db.prepare.mockImplementation((sql) => {
      if (sql.includes('FROM orders WHERE id')) {
        return { get: jest.fn().mockResolvedValue({ id: 101, getmeds_order_id: 'GM-20261209-0001', status: 'pending_management_approval' }) };
      }
      return { get: jest.fn().mockResolvedValue(null) };
    });

    const okRes = mockRes();
    await mgmt.setQueueLane(
      { params: { id: 101 }, body: { lane: 'later' }, user: { id: 10, name: 'Zildjian Bermas', role: 'management' } },
      okRes,
      jest.fn()
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body.data.management_lane).toEqual(expect.objectContaining({
      lane: 'later',
      by: 'Zildjian Bermas',
      by_id: 10,
    }));
    expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'MANAGEMENT_QUEUE_LANE',
      oldStatus: 'pending_management_approval',
      newStatus: 'pending_management_approval',
      metadata: { lane: 'later' },
    }));
  });
});
