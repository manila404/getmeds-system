/**
 * Dec 14, 2026: when Zoho refuses a Sales Order because the customer has no
 * TIN ("Please Add Customer TIN"), say so in the order's Conversation, so the
 * MedRep, Management and Finance all see that it was pushed with missing info
 * (GM-20261214-0008 sat on hold with the reason only in the Audit Timeline).
 *
 * Logged once per order: the automatic retries fail with the same error and
 * would otherwise repeat the same message in the thread.
 */
const db = require('../db/database');
const { logEvent } = require('./auditService');

const MISSING = [
  { test: /customer tin/i, label: 'Customer TIN' },
];

async function noteZohoMissingInfo(orderId, zohoError) {
  try {
    const hit = MISSING.find((m) => m.test.test(String(zohoError || '')));
    if (!orderId || !hit) return;
    const already = await db
      .prepare("SELECT 1 FROM order_events WHERE order_id = ? AND event_type = 'ZOHO_MISSING_INFO' LIMIT 1")
      .get(orderId);
    if (already) return;
    await logEvent({
      orderId,
      eventType: 'ZOHO_MISSING_INFO',
      actorName: 'System',
      notes: `Pushed to Zoho with missing info: ${hit.label}. Zoho will not create the Sales Order until the ${hit.label} is added to the customer. Management can add it under Zoho Integration on this order, then the sync runs again.`,
      metadata: { missing: [hit.label], zoho_error: String(zohoError || '').slice(0, 300) }
    });
  } catch (err) {
    // Never let a Conversation note break the sync path.
    console.warn(`[ZOHO] could not note missing info for order ${orderId}: ${err.message}`);
  }
}

module.exports = { noteZohoMissingInfo };
