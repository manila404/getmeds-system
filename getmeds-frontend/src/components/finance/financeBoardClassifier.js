/**
 * Auto-segregation & account-scoping helpers for Finance One's Kanban board.
 *
 * Scoped specifically to Finance One (`fin1@2mginc.com`) in production so other
 * Finance accounts keep their familiar table view untouched. In local dev builds
 * (`import.meta.env.DEV`), Management/Admin/test Finance accounts can also toggle
 * the board for previewing without modifying live credentials.
 */

const FINANCE_ONE_EMAIL = 'fin1@2mginc.com';
const FINANCE_ONE_NAME = 'finance one';
const DEV_PREVIEW_EMAILS = new Set([
  'testfinance@getmeds.ph',
  'financetest@getmeds.ph',
]);

export function canUseFinanceKanban(user) {
  if (!user) return false;
  const email = String(user.email || '').trim().toLowerCase();
  const name = String(user.name || '').trim().toLowerCase();
  if (email === FINANCE_ONE_EMAIL || name === FINANCE_ONE_NAME) return true;

  if (import.meta.env.DEV) {
    const role = String(user.role || '').trim().toLowerCase();
    if (role === 'management' || role === 'admin' || DEV_PREVIEW_EMAILS.has(email)) {
      return true;
    }
  }
  return false;
}

const PROMAT_TERMS_RE = /\b(donation|charity|samples?|promats?|freebies?)\b/i;
const CREDIT_TERMS_RE = /\b(net|pdc|day|days|end of|dswd|pcso|bpo|initial stocking)\b/i;
const INSTITUTIONAL_SOURCE_RE = /\b(hospital|bidding|dswd|pcso|iapf|distributor)\b/i;
const DIRECT_TERMS_RE = /\b(advanced payment|cash|cod|due on receipt)\b/i;

export function isPromatOrder(order) {
  if (!order) return false;
  const amount = Number(order.total_amount ?? 0);
  const terms = String(order.intake_payment_terms || '').trim();
  return amount <= 0 || PROMAT_TERMS_RE.test(terms);
}

export function isCreditOrInstitutional(order) {
  if (!order) return false;
  const terms = String(order.intake_payment_terms || '').trim();
  const source = String(order.intake_source || '').trim();
  if (CREDIT_TERMS_RE.test(terms)) return true;
  if (INSTITUTIONAL_SOURCE_RE.test(source)) return true;
  if (String(order.customer_type || '').toLowerCase() === 'credit' && !DIRECT_TERMS_RE.test(terms)) {
    return true;
  }
  return false;
}

/**
 * Classifies an actionable Finance order into one of 4 lanes:
 * - 'paid'     : Direct / Advance Payment / Cash / COD orders
 * - 'credit'   : Credit terms (NET/PDC) & Hospital / Gov / B2B orders
 * - 'promats'  : ₱0.00, Donation/Charity, Samples, promotional materials
 * - 'deferred' : Resubmitted holds + cards Finance One dragged to review later
 */
export function classifyFinanceLane(order, deferredIds = new Set()) {
  if (!order) return 'paid';
  if (deferredIds && deferredIds.has(order.id)) return 'deferred';
  if (order.resubmitted_at) return 'deferred';
  if (isPromatOrder(order)) return 'promats';
  if (isCreditOrInstitutional(order)) return 'credit';
  return 'paid';
}

export function entityShortLabel(order) {
  if (!order) return null;
  if (Number(order.split_count || 0) > 0) return 'Split';
  const raw = String(order.invoicing_from || '').toLowerCase();
  if (raw.includes('getmeds')) return 'GPI';
  if (raw.includes('2mg')) return '2MG';
  return null;
}

export function proofStatus(order) {
  if (!order) return 'none';
  if (
    Number(order.payment_proof_pending_count || 0) > 0 ||
    order.payment_proof_status === 'verified' ||
    Boolean(order.payment_proof_file_name)
  ) {
    return 'attached';
  }
  if (order.no_payment_proof_reason) return 'waived';
  return 'none';
}

export function shortTermLabel(terms) {
  const t = String(terms || '').trim();
  if (!t) return null;
  if (/^advanced payment$/i.test(t)) return 'Advance';
  if (/^advanced payment\s*-\s*partial$/i.test(t)) return 'Partial Adv';
  if (/^donation\/charity$/i.test(t)) return 'Donation';
  if (/^due end of next month$/i.test(t)) return 'EOM+1';
  if (/^due end of the month$/i.test(t)) return 'EOM';
  if (/^due on receipt$/i.test(t)) return 'On Receipt';
  return t;
}
