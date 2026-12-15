/**
 * Dec 15, 2026: a NEW customer (not in Zoho yet) whose details are lacking can be
 * sent back by Management to the MedRep who ordered for it — and their Team Lead —
 * to complete, then sent back to Management to push as new or link.
 *
 * Why: an order for a new customer is approved but no Sales Order appears, because
 * Zoho only takes a Sales Order for a customer it has (GM-20261215-0024, Care First
 * Join Pharma: missing Email, TIN and the LTO licence). Management had no way to ask
 * the rep for the missing details except outside the Hub.
 *
 * Nothing new is stored on the customer: the request and the reply are order events
 * (they show in each order's Conversation) plus in-app notifications. The customer's
 * details themselves are edited through the same held-customer form Management uses
 * (customerCreateService.updateHeldCustomer).
 */
const db = require('../db/database');
const { logEvent } = require('./auditService');
const { notify, getUserIdsByRole } = require('./notificationService');
const customerCreate = require('./customerCreateService');

const REQUESTED = 'CUSTOMER_DETAILS_REQUESTED';
const PROVIDED = 'CUSTOMER_DETAILS_PROVIDED';

/** The open orders of a customer (not cancelled, deleted or already in Zoho). */
async function openOrders(customerId) {
  return db.prepare(
    `SELECT o.id, o.getmeds_order_id, o.medrep_id, o.raised_by_id, o.status,
            m.team_lead_id AS medrep_tl, r.team_lead_id AS raiser_tl
       FROM orders o
       LEFT JOIN users m ON m.id = o.medrep_id
       LEFT JOIN users r ON r.id = o.raised_by_id
      WHERE o.customer_id = ? AND o.status NOT IN ('cancelled', 'deleted')`
  ).all(customerId);
}

/** The reps on those orders and their Team Leads. */
function repsOf(orders) {
  const ids = new Set();
  for (const o of orders) for (const k of ['medrep_id', 'raised_by_id', 'medrep_tl', 'raiser_tl']) if (o[k]) ids.add(Number(o[k]));
  return [...ids];
}

/** May this user see and complete this waiting customer's details? */
async function canRepEdit(user, customerId) {
  const role = String(user?.role || '').toLowerCase();
  if (['admin', 'management'].includes(role)) return true;
  if (!['medrep', 'team_lead'].includes(role)) return false;
  return repsOf(await openOrders(customerId)).includes(Number(user.id));
}

/** Where the latest request stands: { open, requestedBy, requestedAt, note, missing }. */
async function requestState(customerId) {
  const last = await db.prepare(
    `SELECT e.event_type, e.actor_id, e.actor_name, e.created_at, e.metadata
       FROM order_events e JOIN orders o ON o.id = e.order_id
      WHERE o.customer_id = ? AND e.event_type IN (?, ?)
      ORDER BY e.created_at DESC, e.id DESC LIMIT 1`
  ).get(customerId, REQUESTED, PROVIDED);
  if (!last) return { open: false };
  let meta = {};
  try { meta = typeof last.metadata === 'string' ? JSON.parse(last.metadata || '{}') : (last.metadata || {}); } catch { meta = {}; }
  return {
    open: last.event_type === REQUESTED,
    lastType: last.event_type,
    by: last.actor_name,
    byId: last.actor_id,
    at: last.created_at,
    note: meta.note || null,
    missing: meta.missing || []
  };
}

async function heldOrRefuse(customerId) {
  const held = await customerCreate.getHeldCustomer(customerId);
  if (!held) return { ok: false, status: 404, reason: 'This customer is not waiting for Zoho any more (already pushed or linked).' };
  let details = {};
  try { details = JSON.parse(held.zoho_pending_payload || '{}') || {}; } catch { details = {}; }
  return { ok: true, held, missing: customerCreate.lackingDetails({ category: held.category, email: held.email, tin: held.tin, ...details }) };
}

/** Management -> MedRep + Team Lead: "complete this customer's details". */
async function requestDetails(customerId, note, actor) {
  const h = await heldOrRefuse(customerId);
  if (!h.ok) return h;
  const orders = await openOrders(customerId);
  if (!orders.length) return { ok: false, status: 409, reason: 'This customer has no open order to send back.' };
  const cleanNote = String(note || '').trim().slice(0, 1000) || null;
  const missingText = h.missing.length ? `Missing: ${h.missing.join(', ')}.` : 'Check the details.';
  for (const o of orders) {
    await logEvent({
      orderId: o.id,
      eventType: REQUESTED,
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      notes: `New customer ${h.held.name} sent back to complete its details before it goes to Zoho. ${missingText}${cleanNote ? ` Note: ${cleanNote}` : ''}`,
      metadata: { customer_id: customerId, missing: h.missing, note: cleanNote }
    });
  }
  const recipients = repsOf(orders).filter((id) => id !== Number(actor.id));
  const first = orders[0];
  await notify({
    orderId: first.id,
    recipientIds: recipients,
    eventType: REQUESTED,
    message: `${first.getmeds_order_id}: complete the details of new customer ${h.held.name} — ${missingText} Management cannot push it to Zoho until then.`,
    orderData: { getmeds_order_id: first.getmeds_order_id, actorName: actor.name }
  });
  return { ok: true, missing: h.missing, orders: orders.length, notified: recipients.length, name: h.held.name };
}

/** MedRep / Team Lead -> Management: "details completed". */
async function detailsProvided(customerId, note, actor) {
  const h = await heldOrRefuse(customerId);
  if (!h.ok) return h;
  const orders = await openOrders(customerId);
  const cleanNote = String(note || '').trim().slice(0, 1000) || null;
  const state = await requestState(customerId);
  for (const o of orders) {
    await logEvent({
      orderId: o.id,
      eventType: PROVIDED,
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      notes: `Customer details completed by ${actor.name} — ready for Management to push to Zoho or link.${h.missing.length ? ` Still missing: ${h.missing.join(', ')}.` : ''}${cleanNote ? ` Note: ${cleanNote}` : ''}`,
      metadata: { customer_id: customerId, missing: h.missing, note: cleanNote }
    });
  }
  // Whoever asked; else every Management user.
  const recipients = state.byId ? [Number(state.byId)] : await getUserIdsByRole('management');
  const first = orders[0];
  if (first) {
    await notify({
      orderId: first.id,
      recipientIds: recipients.filter((id) => id !== Number(actor.id)),
      eventType: PROVIDED,
      message: `${first.getmeds_order_id}: ${actor.name} completed the details of new customer ${h.held.name}. Push it to Zoho or link it in Pending Customers.`,
      orderData: { getmeds_order_id: first.getmeds_order_id, actorName: actor.name }
    });
  }
  return { ok: true, missing: h.missing, name: h.held.name };
}

module.exports = { canRepEdit, requestState, requestDetails, detailsProvided, REQUESTED, PROVIDED };
