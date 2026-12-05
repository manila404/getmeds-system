import React from 'react';
import { X, Building2, Stethoscope, User, Truck, Tag } from 'lucide-react';
import CustomerAutocomplete from '../../components/orders/CustomerAutocomplete';
import { peso } from './maShared';

/**
 * Target clients of a Marketing Activity, as chips (Dec 5, 2026).
 *
 * The hospitals, doctors and other clients the expected return (fund × 10) is expected from,
 * tagged from Customers. Search picks an existing customer; when there is none, the search's own
 * "Create" opens the same New Customer form the order uses (duplicate check included), and the new
 * customer is tagged. Tags only: nothing is hidden or restricted by them.
 *
 *   <TargetClients value={list} onChange={setList} />          editable (form, "Edit tags")
 *   <TargetClients value={list} perClient="10000.00" />         read-only chips
 *
 * value: [{ customer_id, name, category }]
 */
const CATEGORY = {
  hospital: { label: 'Hospital', Icon: Building2, cls: 'bg-sky-50 text-sky-800 border-sky-200' },
  doctor: { label: 'Doctor', Icon: Stethoscope, cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  distributor: { label: 'Distributor', Icon: Truck, cls: 'bg-violet-50 text-violet-800 border-violet-200' },
  patient: { label: 'Patient', Icon: User, cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  pwd: { label: 'PWD', Icon: User, cls: 'bg-amber-50 text-amber-800 border-amber-200' },
};
const OTHER = { label: 'Client', Icon: Tag, cls: 'bg-slate-50 text-slate-700 border-slate-200' };

export const TargetChip = ({ t, onRemove, share }) => {
  const c = CATEGORY[t.category] || OTHER;
  return (
    <span className={`inline-flex items-center gap-1.5 max-w-full rounded-full border pl-2 pr-1.5 py-1 text-[12.5px] font-medium ${c.cls}`}>
      <c.Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{t.name}</span>
      <span className="text-[10.5px] font-semibold uppercase tracking-wide opacity-70 shrink-0">{c.label}</span>
      {share && <span className="text-[11px] font-semibold tabular-nums shrink-0">· {peso(share)}</span>}
      {onRemove && (
        <button type="button" onClick={onRemove} aria-label={`Remove ${t.name}`} className="rounded-full p-0.5 hover:bg-black/10 shrink-0">
          <X className="w-3 h-3" />
        </button>
      )}
    </span>
  );
};

/** Each tagged client's share of the expected return, to the centavo (display only). */
export const shareOf = (expectedReturn, n) => (n > 0 && expectedReturn != null ? (Math.round((Number(expectedReturn) / n) * 100) / 100).toFixed(2) : null);

const TargetClients = ({ value = [], onChange, expectedReturn = null, disabled = false }) => {
  const editable = Boolean(onChange);
  const share = shareOf(expectedReturn, value.length);
  const add = (customer) => {
    if (!customer || value.some((t) => t.customer_id === customer.id)) return;
    onChange([...value, { customer_id: customer.id, name: customer.name, category: customer.category || null }]);
  };
  return (
    <div className="space-y-2">
      {value.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {value.map((t) => (
            <TargetChip key={t.customer_id} t={t} share={share}
              onRemove={editable && !disabled ? () => onChange(value.filter((x) => x.customer_id !== t.customer_id)) : null} />
          ))}
        </div>
      ) : (
        !editable && <p className="text-sm text-ink-secondary">No target clients tagged.</p>
      )}
      {share && (
        <p className="text-[11px] text-ink-secondary">
          Expected return {peso(expectedReturn)} ÷ {value.length} tagged client{value.length === 1 ? '' : 's'} = {peso(share)} each
        </p>
      )}
      {editable && (
        <CustomerAutocomplete
          selected={null}
          onSelect={add}
          disabled={disabled}
          placeholder="Tag a hospital, doctor or other client… (not there? create them)"
        />
      )}
    </div>
  );
};

export default TargetClients;
