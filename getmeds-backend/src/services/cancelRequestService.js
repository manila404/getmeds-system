'use strict';

const db = require('../db/database');
const { setOrderStatus } = require('./orderStatusService');
const { logEvent } = require('./auditService');

const CANCEL_REQUEST_EVENTS = [
  'DISPATCH_CANCEL_REQUESTED',
  'MEDREP_CANCEL_REQUESTED',
  'CANCEL_REQUEST_DECLINED',
  'ORDER_CANCELLED',
];

const TERMINAL_STATUSES = ['completed', 'cancelled', 'deleted'];

function parseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

/**
 * Derive the currently open cancel request (if any) from a row/event.
 * Returns null if the order is already terminal or the latest cancel-related
 * event was declined/cancelled.
 */
function cancelRequestFromEvent(orderStatus, ev) {
  if (TERMINAL_STATUSES.includes(orderStatus) || !ev) return null;
  if (!['DISPATCH_CANCEL_REQUESTED', 'MEDREP_CANCEL_REQUESTED'].includes(ev.event_type)) {
    return null;
  }
  const meta = parseMeta(ev.metadata);
  return {
    side: ev.event_type === 'DISPATCH_CANCEL_REQUESTED' ? 'dispatch' : 'medrep',
    reason: meta.reason || ev.notes || null,
    needs_refund: Boolean(meta.needs_refund),
    by: ev.actor_name || null,
    by_id: ev.actor_id || null,
    at: ev.created_at || null,
  };
}

async function latestCancelRequest(order) {
  if (!order || TERMINAL_STATUSES.includes(order.status)) return null;
  const ev = await db.prepare(`
    SELECT event_type, actor_id, actor_name, notes, metadata, created_at
      FROM order_events
     WHERE order_id = ? AND event_type = ANY(?)
     ORDER BY id DESC LIMIT 1
  `).get(order.id, CANCEL_REQUEST_EVENTS);
  return cancelRequestFromEvent(order.status, ev);
}

async function tableExists(name) {
  const row = await db.prepare(`
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = ?
  `).get(name);
  return Boolean(row);
}

/**
 * Finalize cancellation of an order in Getmeds Hub (used when either side
 * confirms the other's cancel request).
 */
async function executeCancelOrder({ order, actor, reason, needsRefund = false }) {
  const now = new Date().toISOString();
  const kind = 'keep_record';
  const refundStatus = needsRefund ? 'pending' : 'not_due';
  const refundNote = needsRefund ? null : 'No refund due (specified on cancellation)';
  const finalReason = String(reason || '').trim() || 'Cancelled';

  await db.transaction(async () => {
    await setOrderStatus(order.id, order.status, 'cancelled', now);
    await db.prepare(`
      UPDATE orders
         SET draft_cancelled_at = ?,
             draft_cancelled_by = ?,
             draft_cancel_reason = ?,
             draft_cancel_kind = ?,
             refund_status = ?,
             refund_note = ?,
             updated_at = ?
       WHERE id = ?
    `).run(now, actor.id, finalReason, kind, refundStatus, refundNote, now, order.id);

    if (await tableExists('refund_requests')) {
      if (needsRefund) {
        await db.prepare(`
          UPDATE refund_requests
             SET status = 'queued', queued_by = ?, queued_at = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
           WHERE order_id = ? AND status IN ('requested', 'approved')
        `).run(actor.id, now, actor.id, now, finalReason, now, order.id);
      } else {
        await db.prepare(`
          UPDATE refund_requests
             SET status = 'not_due', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
           WHERE order_id = ? AND status IN ('requested', 'approved', 'queued')
        `).run(actor.id, now, `Cancelled without refund: ${finalReason}`, now, order.id);
      }
    }

    await logEvent({
      orderId: order.id,
      eventType: 'ORDER_CANCELLED',
      oldStatus: order.status,
      newStatus: 'cancelled',
      actorId: actor.id,
      actorName: actor.name,
      notes: `Order cancelled (${actor.name}): ${finalReason}`,
      metadata: {
        reason: finalReason,
        needs_refund: Boolean(needsRefund),
        cancelled_from_status: order.status,
      },
    });
  })();

  return { now, refundStatus };
}

module.exports = {
  CANCEL_REQUEST_EVENTS,
  TERMINAL_STATUSES,
  cancelRequestFromEvent,
  latestCancelRequest,
  executeCancelOrder,
};
