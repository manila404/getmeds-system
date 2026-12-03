import React from 'react';
import { UserCheck } from 'lucide-react';

export const TRANSACTION_KIND_META = {
  hospital: { label: 'Hospital', cls: 'bg-blue-100 text-blue-900 border-blue-200' },
  pap_gl: { label: 'PAP / GL', cls: 'bg-violet-100 text-violet-900 border-violet-200' },
  b2b: { label: 'B2B / Distributor', cls: 'bg-cyan-100 text-cyan-900 border-cyan-200' },
  doctor: { label: 'Doctor', cls: 'bg-teal-100 text-teal-900 border-teal-200' },
  patient: { label: 'Patient', cls: 'bg-slate-100 text-slate-800 border-slate-200' },
};

export function inferTransactionKind(order) {
  const fromApi = order?.classification?.transaction_kind;
  if (fromApi && TRANSACTION_KIND_META[fromApi]) return fromApi;
  const src = String(order?.intake_source || '').trim().toLowerCase();
  const div = String(order?.division || '').trim().toLowerCase();
  const cat = String(order?.customer_category || '').trim().toLowerCase();
  if (['pcso', 'iapf', 'dswd', 'office of the president'].includes(src) || div === 'pap' || order?.intake_gl_number) return 'pap_gl';
  if (cat === 'hospital' || src === 'hospital po' || div === 'hos') return 'hospital';
  if (cat === 'distributor' || ['distributor order', 'bidding order'].includes(src) || /^b2b\b/i.test(div)) return 'b2b';
  if (cat === 'doctor' || Number(order?.intake_is_doctor) === 1 || src === 'doctor') return 'doctor';
  return 'patient';
}

/**
 * Operational order-type classification pills for Management queues.
 */
export const OrderClassificationBadges = ({ order, compact = false }) => {
  const cls = order?.classification;
  const kind = inferTransactionKind(order);
  const kindMeta = TRANSACTION_KIND_META[kind] || TRANSACTION_KIND_META.patient;
  const entities = cls?.entity_keys?.length
    ? cls.entity_keys
    : order?.invoicing_from
      ? [/2mg/i.test(order.invoicing_from) ? '2MG' : /getmeds|gpi/i.test(order.invoicing_from) ? 'GPI' : order.invoicing_from]
      : [];

  return (
    <div className="flex flex-wrap items-center gap-1.5 mt-1">
      <span className={`whitespace-nowrap text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded border ${kindMeta.cls}`}>
        {kindMeta.label}
      </span>
      {order?.division && (
        <span className="whitespace-nowrap text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-slate-100 text-ink-secondary border border-slate-200">
          {order.division}
        </span>
      )}
      {!compact && order?.intake_source && order.intake_source.toLowerCase() !== kindMeta.label.toLowerCase() && (
        <span className="whitespace-nowrap text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-50 text-ink-secondary border border-slate-200">
          {order.intake_source}
        </span>
      )}
      {entities.length > 0 && (
        <span className={`whitespace-nowrap text-[10px] font-bold uppercase px-1.5 py-0.5 rounded border ${
          entities.length > 1
            ? 'bg-indigo-100 text-indigo-900 border-indigo-200'
            : 'bg-white text-ink-primary border-slate-300'
        }`}>
          {entities.length > 1 ? `Split ${entities.join(' + ')}` : entities[0]}
        </span>
      )}
      {!compact && cls && (
        <span className={`whitespace-nowrap text-[10px] font-bold uppercase px-1.5 py-0.5 rounded ${
          cls.requires_si ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-800'
        }`}>
          {cls.requires_si ? 'SI + DR' : cls.transaction_kind === 'doctor' ? 'No SI/DR' : 'Auto Zoho Inv'}
        </span>
      )}
      {cls?.is_csp && (
        <span className="whitespace-nowrap text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-purple-100 text-purple-800">
          CSP
        </span>
      )}
      {!compact && order?.intake_payment_terms && (
        <span className="whitespace-nowrap text-[10px] font-medium px-1.5 py-0.5 rounded bg-sky-50 text-sky-900 border border-sky-200">
          Terms: {order.intake_payment_terms}
        </span>
      )}
    </div>
  );
};

/**
 * Global Management catering tag — shows who in Management is currently
 * handling this order (Zildjian, Kuya Mans, etc.).
 */
export const ManagementCaterBadge = ({ catered, currentUserId, compact = false }) => {
  if (!catered?.by) return null;
  const isMe = currentUserId != null && String(catered.by_id) === String(currentUserId);
  return (
    <span
      title={`Management catering: ${catered.by}`}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border font-semibold ${
        compact ? 'text-[10px] px-1.5 py-0.5' : 'text-[11px] px-2 py-0.5'
      } ${
        isMe
          ? 'bg-emerald-50 text-emerald-900 border-emerald-300'
          : 'bg-indigo-50 text-indigo-900 border-indigo-300'
      }`}
    >
      <UserCheck className="w-3 h-3 shrink-0" />
      {compact ? (isMe ? 'Mgmt: You' : `Mgmt: ${catered.by}`) : (isMe ? 'Catered by You' : `Catered by ${catered.by}`)}
    </span>
  );
};
