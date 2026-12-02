'use strict';

jest.mock('../src/db/database', () => ({
  prepare: jest.fn(() => ({ get: jest.fn().mockResolvedValue(null), all: jest.fn().mockResolvedValue([]), run: jest.fn().mockResolvedValue({}) })),
  transaction: jest.fn((fn) => (...args) => fn(...args)),
}));
jest.mock('../src/services/orderStatusService', () => ({
  setOrderStatus: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/auditService', () => ({
  logEvent: jest.fn().mockResolvedValue(undefined),
  resolveActor: jest.fn(async (u) => ({ id: u.id, name: u.name, role: u.role })),
}));
jest.mock('../src/services/notificationService', () => ({
  notify: jest.fn().mockResolvedValue(undefined),
  getUserIdsByRole: jest.fn().mockResolvedValue([5]),
}));

const db = require('../src/db/database');
const { setOrderStatus } = require('../src/services/orderStatusService');
const { logEvent } = require('../src/services/auditService');
const notificationService = require('../src/services/notificationService');
const cancelRequestService = require('../src/services/cancelRequestService');
const dispatchCtrl = require('../src/controllers/dispatch.controller');
const ordersCtrl = require('../src/controllers/orders.controller');

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

describe('Two-way Dispatch <-> MedRep cancel confirmation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('cancelRequestFromEvent derives pending state and clears on decline/terminal', () => {
    expect(cancelRequestService.cancelRequestFromEvent('cancelled', {
      event_type: 'MEDREP_CANCEL_REQUESTED',
      metadata: '{"reason":"test"}',
    })).toBeNull();

    expect(cancelRequestService.cancelRequestFromEvent('ready_for_dispatch', {
      event_type: 'CANCEL_REQUEST_DECLINED',
      metadata: '{}',
    })).toBeNull();

    const medrepReq = cancelRequestService.cancelRequestFromEvent('ready_for_dispatch', {
      event_type: 'MEDREP_CANCEL_REQUESTED',
      actor_id: 2,
      actor_name: 'Juan dela Cruz',
      created_at: '2026-12-02T00:00:00Z',
      metadata: JSON.stringify({ reason: 'Customer cancelled', needs_refund: true }),
    });
    expect(medrepReq).toEqual({
      side: 'medrep',
      reason: 'Customer cancelled',
      needs_refund: true,
      by: 'Juan dela Cruz',
      by_id: 2,
      at: '2026-12-02T00:00:00Z',
    });
  });

  test('Flow A: Dispatch requests cancel -> alerts MedRep -> MedRep confirms', async () => {
    const order = { id: 10, getmeds_order_id: 'GM-20261117-0035', status: 'ready_for_dispatch', medrep_id: 2, raised_by_id: null };

    // 1. Dispatch requests cancel (no existing request)
    db.prepare.mockImplementation((sql) => {
      if (sql.includes('FROM orders WHERE id')) return { get: jest.fn().mockResolvedValue(order) };
      if (sql.includes('FROM order_events')) return { get: jest.fn().mockResolvedValue(null) };
      return { get: jest.fn().mockResolvedValue(null), run: jest.fn().mockResolvedValue({}) };
    });

    const res1 = mockRes();
    await dispatchCtrl.requestCancel(
      { params: { id: 10 }, body: { reason: 'Already cancelled in Zoho' }, user: { id: 5, name: 'Ben Ramos', role: 'dispatch' } },
      res1,
      jest.fn()
    );
    expect(res1.statusCode).toBe(200);
    expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'DISPATCH_CANCEL_REQUESTED' }));
    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'DISPATCH_CANCEL_REQUESTED',
      recipientIds: expect.arrayContaining([2]),
    }));

    // 2. MedRep confirms Dispatch cancel request
    db.prepare.mockImplementation((sql) => {
      if (sql.includes('FROM orders WHERE id')) return { get: jest.fn().mockResolvedValue(order) };
      if (sql.includes('FROM order_events')) {
        return {
          get: jest.fn().mockResolvedValue({
            event_type: 'DISPATCH_CANCEL_REQUESTED',
            actor_id: 5,
            actor_name: 'Ben Ramos',
            metadata: JSON.stringify({ reason: 'Already cancelled in Zoho', needs_refund: false }),
          }),
        };
      }
      if (sql.includes('information_schema.tables')) return { get: jest.fn().mockResolvedValue(null) };
      return { get: jest.fn().mockResolvedValue(null), run: jest.fn().mockResolvedValue({}) };
    });

    const res2 = mockRes();
    await ordersCtrl.confirmCancel(
      { params: { id: 10 }, body: {}, user: { id: 2, name: 'Juan dela Cruz', role: 'medrep' } },
      res2,
      jest.fn()
    );
    expect(res2.statusCode).toBe(200);
    expect(res2.body.data.status).toBe('cancelled');
    expect(setOrderStatus).toHaveBeenCalledWith(10, 'ready_for_dispatch', 'cancelled', expect.any(String));
    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'ORDER_CANCELLED',
      recipientIds: [5],
    }));
  });

  test('Flow B: MedRep requests cancel -> alerts Dispatch -> Dispatch confirms', async () => {
    const order = { id: 11, getmeds_order_id: 'GM-20261202-0001', status: 'ready_for_dispatch', medrep_id: 2, raised_by_id: null };

    // 1. MedRep requests cancel
    db.prepare.mockImplementation((sql) => {
      if (sql.includes('FROM orders WHERE id')) return { get: jest.fn().mockResolvedValue(order) };
      if (sql.includes('FROM order_events')) return { get: jest.fn().mockResolvedValue(null) };
      return { get: jest.fn().mockResolvedValue(null), run: jest.fn().mockResolvedValue({}) };
    });

    const res1 = mockRes();
    await ordersCtrl.requestCancel(
      { params: { id: 11 }, body: { reason: 'Customer backed out' }, user: { id: 2, name: 'Juan dela Cruz', role: 'medrep' } },
      res1,
      jest.fn()
    );
    expect(res1.statusCode).toBe(200);
    expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'MEDREP_CANCEL_REQUESTED' }));
    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'MEDREP_CANCEL_REQUESTED',
      recipientIds: [5],
    }));

    // 2. Dispatch confirms MedRep cancel request
    db.prepare.mockImplementation((sql) => {
      if (sql.includes('FROM orders WHERE id')) return { get: jest.fn().mockResolvedValue(order) };
      if (sql.includes('FROM order_events')) {
        return {
          get: jest.fn().mockResolvedValue({
            event_type: 'MEDREP_CANCEL_REQUESTED',
            actor_id: 2,
            actor_name: 'Juan dela Cruz',
            metadata: JSON.stringify({ reason: 'Customer backed out', needs_refund: false }),
          }),
        };
      }
      if (sql.includes('information_schema.tables')) return { get: jest.fn().mockResolvedValue(null) };
      return { get: jest.fn().mockResolvedValue(null), run: jest.fn().mockResolvedValue({}) };
    });

    const res2 = mockRes();
    await dispatchCtrl.confirmCancel(
      { params: { id: 11 }, body: {}, user: { id: 5, name: 'Ben Ramos', role: 'dispatch' } },
      res2,
      jest.fn()
    );
    expect(res2.statusCode).toBe(200);
    expect(res2.body.data.status).toBe('cancelled');
    expect(setOrderStatus).toHaveBeenCalledWith(11, 'ready_for_dispatch', 'cancelled', expect.any(String));
    expect(notificationService.notify).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'ORDER_CANCELLED',
      recipientIds: expect.arrayContaining([2]),
    }));
  });
});
