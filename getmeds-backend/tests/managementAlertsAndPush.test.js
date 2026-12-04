'use strict';

/**
 * Dec 4, 2026: Coverage for:
 *   1. Web Push service (`webPushService.js`): VAPID key persistence in sync_state,
 *      subscription validation/upsert, hold-event push formatting, 410 Gone pruning,
 *      and notificationService hold-push trigger.
 *   2. Management Alerts (`GET /api/management/alerts` via `getManagementAlerts`):
 *      on-hold + returned-to-management classification, catering attribution
 *      (`catered_by_me` sorting first), and counts.
 */

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const db = require('../src/db/database');
const webpush = require('web-push');
const webPushService = require('../src/services/webPushService');
const notificationService = require('../src/services/notificationService');

const JWT_SECRET = process.env.JWT_SECRET || 'getmeds_secret_change_in_production';
const signToken = (u) => jwt.sign({ id: u.id, email: u.email, role: u.role }, JWT_SECRET, { expiresIn: '1h' });

describe('Web Push & Management Floating Alerts', () => {
  let medrepUser;
  let mgmtUserA;
  let mgmtUserB;
  let medrepToken;
  let mgmtTokenA;
  let mgmtTokenB;
  let customerId;

  beforeAll(async () => {
    await db.init();

    const users = await db.prepare('SELECT id, name, email, role FROM users WHERE is_active = 1').all();
    medrepUser = users.find((u) => u.role === 'medrep');
    const mgmtUsers = users.filter((u) => u.role === 'management');
    mgmtUserA = mgmtUsers[0];
    mgmtUserB = mgmtUsers[1];

    if (!mgmtUserB) {
      const r = await db.prepare(`
        INSERT INTO users (name, email, password_hash, role, division, is_active, approval_status)
        VALUES ('Kuya Mans Test', 'kuyamans.push.test@getmeds.ph', 'hash', 'management', 'All', 1, 'approved')
      `).run();
      mgmtUserB = { id: r.lastInsertRowid, name: 'Kuya Mans Test', email: 'kuyamans.push.test@getmeds.ph', role: 'management' };
    }

    medrepToken = signToken(medrepUser);
    mgmtTokenA = signToken(mgmtUserA);
    mgmtTokenB = signToken(mgmtUserB);

    const cust = await db.prepare('SELECT id FROM customers LIMIT 1').get();
    customerId = cust.id;
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    webPushService._resetCache();
  });

  test('VAPID config generates and persists keys in sync_state and push subscribe/test/unsubscribe work', async () => {
    const sendMock = jest.spyOn(webpush, 'sendNotification').mockResolvedValue({ statusCode: 201 });

    // 1. Config endpoint generates + persists VAPID keys automatically
    const cfg1 = await request(app)
      .get('/api/notifications/push/config')
      .set('Authorization', `Bearer ${medrepToken}`);
    expect(cfg1.status).toBe(200);
    expect(cfg1.body.data.publicKey).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(cfg1.body.data.subscribed).toBe(false);

    // Second call returns same persisted key
    webPushService._resetCache();
    const cfg2 = await request(app)
      .get('/api/notifications/push/config')
      .set('Authorization', `Bearer ${medrepToken}`);
    expect(cfg2.status).toBe(200);
    expect(cfg2.body.data.publicKey).toBe(cfg1.body.data.publicKey);

    // 2. Rejects invalid subscription URL
    const badSub = await request(app)
      .post('/api/notifications/push/subscribe')
      .set('Authorization', `Bearer ${medrepToken}`)
      .send({ subscription: { endpoint: 'ftp://invalid', keys: { p256dh: 'abc', auth: 'def' } } });
    expect(badSub.status).toBe(400);

    // 3. Valid subscription saves & updates status
    const endpoint = `https://fcm.googleapis.com/fcm/send/test-endpoint-${Date.now()}`;
    const subRes = await request(app)
      .post('/api/notifications/push/subscribe')
      .set('Authorization', `Bearer ${medrepToken}`)
      .send({
        subscription: {
          endpoint,
          keys: { p256dh: 'BTestKey123456', auth: 'AuthSecret123' },
        },
      });
    expect(subRes.status).toBe(200);
    expect(subRes.body.data.subscribed).toBe(true);
    expect(subRes.body.data.count).toBeGreaterThanOrEqual(1);
    expect(subRes.body.data.endpoints).toContain(endpoint);

    // 4. Test push endpoint triggers webpush.sendNotification with JSON payload
    const testRes = await request(app)
      .post('/api/notifications/push/test')
      .set('Authorization', `Bearer ${medrepToken}`);
    expect(testRes.status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [subArg, payloadArg] = sendMock.mock.calls[0];
    expect(subArg.endpoint).toBe(endpoint);
    expect(JSON.parse(payloadArg)).toEqual(expect.objectContaining({
      title: 'Getmeds Hub Alerts Active',
      url: '/orders',
    }));

    // 5. notify() with a HOLD event pushes to subscribed Sales Rep when WEB_PUSH_IN_TESTS=true
    const orderCode = `GM-PUSH-TEST-${Date.now()}`;
    const ordIns = await db.prepare(`
      INSERT INTO orders (getmeds_order_id, medrep_id, customer_id, customer_type, status, total_amount, delivery_address)
      VALUES (?, ?, ?, 'direct', 'on_hold', 5000, '123 Push St')
    `).run(orderCode, medrepUser.id, customerId);
    const existingOrder = { id: ordIns.lastInsertRowid, getmeds_order_id: orderCode };
    sendMock.mockClear();
    process.env.WEB_PUSH_IN_TESTS = 'true';
    try {
      await notificationService.notify({
        orderId: existingOrder.id,
        recipientIds: [medrepUser.id],
        message: `Order ${existingOrder.getmeds_order_id} was put on hold by Finance: Overdue balance`,
        eventType: 'FINANCE_REJECTED',
        orderData: { getmeds_order_id: existingOrder.getmeds_order_id, customer_name: 'Sample Hospital', status: 'on_hold' },
      });
      // wait microtask for db.afterCommit / async send
      await new Promise((r) => setTimeout(r, 80));
      expect(sendMock).toHaveBeenCalledTimes(1);
      const holdPayload = JSON.parse(sendMock.mock.calls[0][1]);
      expect(holdPayload).toEqual(expect.objectContaining({
        title: `Finance Hold · ${existingOrder.getmeds_order_id}`,
        url: `/orders/${existingOrder.id}`,
        eventType: 'FINANCE_REJECTED',
      }));

      // 6. Dead 410 Gone subscription is pruned automatically
      sendMock.mockRejectedValueOnce({ statusCode: 410, message: 'Gone' });
      const pruneResult = await webPushService.sendToUserIds([medrepUser.id], { title: 'Test', body: 'Prune' });
      expect(pruneResult.removed).toBe(1);
    } finally {
      delete process.env.WEB_PUSH_IN_TESTS;
    }

    const afterPrune = await request(app)
      .get('/api/notifications/push/config')
      .set('Authorization', `Bearer ${medrepToken}`);
    expect(afterPrune.body.data.subscribed).toBe(false);
  });

  test('GET /api/management/alerts returns holds & returned-to-management orders sorted with catered_by_me first and forbids medrep', async () => {
    // MedRep cannot access management alerts
    const forbidden = await request(app)
      .get('/api/management/alerts')
      .set('Authorization', `Bearer ${medrepToken}`);
    expect(forbidden.status).toBe(403);

    const now = new Date().toISOString();
    const older = new Date(Date.now() - 60_000).toISOString();

    // Order 1: Put on Finance Hold, catered by Manager A
    const o1 = await db.prepare(`
      INSERT INTO orders (getmeds_order_id, medrep_id, customer_id, customer_type, status, total_amount, delivery_address, exception_reason, created_at, updated_at)
      VALUES (?, ?, ?, 'direct', 'on_hold', 15000, '123 Test St', 'Overdue balance check', ?, ?)
    `).run(`GM-ALERT-HOLD-${Date.now()}`, medrepUser.id, customerId, older, older);
    await db.prepare(`
      INSERT INTO order_events (order_id, event_type, old_status, new_status, actor_id, actor_name, notes, created_at)
      VALUES (?, 'MANAGEMENT_CATERED', 'pending_management_approval', 'pending_management_approval', ?, ?, 'Claimed', ?)
    `).run(o1.lastInsertRowid, mgmtUserA.id, mgmtUserA.name, older);
    await db.prepare(`
      INSERT INTO order_events (order_id, event_type, old_status, new_status, actor_id, actor_name, notes, created_at)
      VALUES (?, 'FINANCE_REJECTED', 'ready_for_finance_verified', 'on_hold', ?, 'Finance User', 'Overdue balance check', ?)
    `).run(o1.lastInsertRowid, mgmtUserA.id, older);

    // Order 2: Sent back & returned to Management, catered by Manager B
    const o2 = await db.prepare(`
      INSERT INTO orders (getmeds_order_id, medrep_id, customer_id, customer_type, status, total_amount, delivery_address, created_at, updated_at)
      VALUES (?, ?, ?, 'direct', 'pending_management_approval', 9500, '456 Test Ave', ?, ?)
    `).run(`GM-ALERT-RET-${Date.now()}`, medrepUser.id, customerId, now, now);
    await db.prepare(`
      INSERT INTO order_events (order_id, event_type, old_status, new_status, actor_id, actor_name, notes, created_at)
      VALUES (?, 'MANAGEMENT_CATERED', 'pending_management_approval', 'pending_management_approval', ?, ?, 'Claimed', ?)
    `).run(o2.lastInsertRowid, mgmtUserB.id, mgmtUserB.name, older);
    await db.prepare(`
      INSERT INTO order_events (order_id, event_type, old_status, new_status, actor_id, actor_name, notes, metadata, created_at)
      VALUES (?, 'MANAGEMENT_SENT_BACK', 'pending_management_approval', 'draft', ?, ?, 'Fix address', ?, ?)
    `).run(o2.lastInsertRowid, mgmtUserB.id, mgmtUserB.name, JSON.stringify({ reason: 'Fix address' }), older);
    await db.prepare(`
      INSERT INTO order_events (order_id, event_type, old_status, new_status, actor_id, actor_name, notes, created_at)
      VALUES (?, 'ORDER_RESUBMITTED', 'draft', 'pending_management_approval', ?, ?, 'Updated address', ?)
    `).run(o2.lastInsertRowid, medrepUser.id, medrepUser.name, now);

    // Query as Manager A -> Order 1 (older, catered by A) must appear BEFORE Order 2 (newer, catered by B)
    const resA = await request(app)
      .get('/api/management/alerts')
      .set('Authorization', `Bearer ${mgmtTokenA}`);
    expect(resA.status).toBe(200);
    const itemsA = resA.body.data.items;
    const found1 = itemsA.find((x) => Number(x.order_id) === Number(o1.lastInsertRowid));
    const found2 = itemsA.find((x) => Number(x.order_id) === Number(o2.lastInsertRowid));
    expect(found1).toEqual(expect.objectContaining({
      kind: 'on_hold',
      hold_source: 'finance',
      badge_label: 'Finance Hold',
      catered_by_me: true,
    }));
    expect(found2).toEqual(expect.objectContaining({
      kind: 'returned_to_management',
      badge_label: 'Returned to Mgmt',
      catered_by_me: false,
    }));
    expect(itemsA.indexOf(found1)).toBeLessThan(itemsA.indexOf(found2));
    expect(resA.body.data.counts.mine_total).toBeGreaterThanOrEqual(1);
    expect(resA.body.data.counts.mine_on_hold).toBeGreaterThanOrEqual(1);

    // Query as Manager B -> Order 2 (catered by B) appears FIRST
    const resB = await request(app)
      .get('/api/management/alerts')
      .set('Authorization', `Bearer ${mgmtTokenB}`);
    expect(resB.status).toBe(200);
    const itemsB = resB.body.data.items;
    const b1 = itemsB.find((x) => Number(x.order_id) === Number(o1.lastInsertRowid));
    const b2 = itemsB.find((x) => Number(x.order_id) === Number(o2.lastInsertRowid));
    expect(b2.catered_by_me).toBe(true);
    expect(b1.catered_by_me).toBe(false);
    expect(itemsB.indexOf(b2)).toBeLessThan(itemsB.indexOf(b1));
  });
});
