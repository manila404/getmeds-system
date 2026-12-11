import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { X, Building2, Stethoscope, User, Truck, Tag, AlertTriangle, Divide, ChevronDown } from 'lucide-react';
import client from '../../api/client';
import CustomerAutocomplete from '../../components/orders/CustomerAutocomplete';
import Modal from '../../components/ui/Modal';
import { peso } from './maShared';

/**
 * Target clients of a Marketing Activity (Dec 5, 2026; Dec 7, 2026: each with its own commitment).
 *
 * The hospitals, doctors and other clients the expected return (fund × 10) is to come from, tagged
 * from Customers. For each one the requester commits to an amount and a commitment date; the
 * amounts add up to the expected return. The Team Lead and Head approve them with the form.
 *
 * After the fund is released, each client's Zoho invoices (less credit notes) from the release to
 * its commitment date count against its own target (backend services/maClientTargets.js).
 *
 *   <TargetClients value={list} onChange={setList} expectedReturn="180000.00" startDate="2026-12-10" />  editable
 *   <TargetProgress data={detail.client_targets} />                                                   tracking
 *   <TargetWarnings warnings={...} tags={list} />                                                     earlier cycles not reached
 *
 * value: [{ customer_id, name, category, target_amount, commitment_date }]
 */
const CATEGORY = {
  hospital: { label: 'Hospital', Icon: Building2, cls: 'bg-sky-50 text-sky-800 border-sky-200' },
  doctor: { label: 'Doctor', Icon: Stethoscope, cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  distributor: { label: 'Distributor', Icon: Truck, cls: 'bg-violet-50 text-violet-800 border-violet-200' },
  patient: { label: 'Patient', Icon: User, cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  pwd: { label: 'PWD', Icon: User, cls: 'bg-amber-50 text-amber-800 border-amber-200' },
};
const OTHER = { label: 'Client', Icon: Tag, cls: 'bg-slate-50 text-slate-700 border-slate-200' };

/** Where a client's cycle stands (backend maClientTargets statuses). */
export const CYCLE_STATUS = {
  reached: ['Reached', 'bg-emerald-50 text-emerald-800 border-emerald-200'],
  in_progress: ['In progress', 'bg-sky-50 text-sky-800 border-sky-200'],
  // Dec 11, 2026: past the commitment date, still counting (grace period or dates set by hand).
  grace: ['In grace period', 'bg-amber-50 text-amber-900 border-amber-200'],
  missed: ['Missed', 'bg-red-50 text-red-800 border-red-200'],
  not_released: ['Fund not released yet', 'bg-slate-50 text-slate-600 border-slate-200'],
  not_linked: ['Not linked to Zoho', 'bg-amber-50 text-amber-900 border-amber-200'],
  no_commitment: ['No amount / date set', 'bg-amber-50 text-amber-900 border-amber-200'],
  cancelled: ['Cancelled', 'bg-slate-50 text-slate-500 border-slate-200']
};
export const CyclePill = ({ status }) => {
  const [label, cls] = CYCLE_STATUS[status] || [status, 'bg-slate-50 text-slate-600 border-slate-200'];
  return <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${cls}`}>{label}</span>;
};

const fmtDate = (d) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');

/** "1,234.5" → 123450 centavos, or null. */
const toCents = (v) => {
  const s = String(v ?? '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
};
const centsStr = (c) => (c / 100).toFixed(2);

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

/** Each tagged client's even share of the expected return, to the centavo. */
export const shareOf = (expectedReturn, n) => (n > 0 && expectedReturn != null ? (Math.round((Number(expectedReturn) / n) * 100) / 100).toFixed(2) : null);

/**
 * Earlier cycles of these clients that are not reached yet: a warning, never a block. The Team Lead
 * and Head decide. `warnings`: { [customer_id]: [{ ma_id, number, requester, status, target_amount, achieved, commitment_date }] }.
 */
export const TargetWarnings = ({ warnings, tags = [], linkable = true }) => {
  const list = tags.filter((t) => warnings && warnings[t.customer_id]?.length);
  if (!list.length) return null;
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs text-amber-950" role="status">
      <p className="flex items-center gap-1.5 font-semibold"><AlertTriangle className="w-4 h-4 shrink-0" />
        {list.length === 1 ? 'This client has' : `${list.length} of these clients have`} not met an earlier ROI target yet
      </p>
      <ul className="mt-1.5 space-y-1">
        {list.map((t) => (
          <li key={t.customer_id}>
            <span className="font-semibold">{t.name}:</span>{' '}
            {warnings[t.customer_id].map((w, i) => (
              <span key={w.ma_id}>
                {i > 0 && '; '}
                {linkable ? <Link to={`/marketing/${w.ma_id}`} className="underline underline-offset-2">{w.number}</Link> : w.number}
                {w.requester ? ` (${w.requester})` : ''}{' '}
                {w.status === 'not_released' ? `${peso(w.target_amount)} committed, not released yet`
                  : w.status === 'missed' ? `${peso(w.achieved)} of ${peso(w.target_amount)}, missed ${fmtDate(w.commitment_date)}`
                  : w.status === 'in_progress' ? `${peso(w.achieved)} of ${peso(w.target_amount)}, due ${fmtDate(w.commitment_date)}`
                  : `${peso(w.target_amount)} by ${fmtDate(w.commitment_date)} (${(CYCLE_STATUS[w.status] || [w.status])[0].toLowerCase()})`}
              </span>
            ))}
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-amber-900/80">A warning only: it&apos;s up to the Team Lead and Head to approve.</p>
    </div>
  );
};

/** Warnings while tagging on the form (`exclude`: the MKTG being edited). */
const useTargetCheck = (ids, exclude) => useQuery({
  queryKey: ['marketing-target-check', ids.join(','), exclude || null],
  queryFn: () => client.get('/api/marketing/client-targets/check', { params: { ids: ids.join(','), exclude: exclude || undefined } }).then((r) => r.data?.data || {}),
  enabled: ids.length > 0,
  staleTime: 30_000
});

/** "2026-11-30" + 3 months → "2027-02-28" (same rule as the server's addMonths). */
const addMonths = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
};

/**
 * Dec 7, 2026: the commitment date is not typed: the activity's end date + the Department's months
 * (Admin sets them in Marketing settings; 3 by default). Returns { months, date }.
 */
export const useCommitmentDate = (department, endDate) => {
  const q = useQuery({
    queryKey: ['marketing-commitment-settings'],
    queryFn: () => client.get('/api/marketing/settings/commitment').then((r) => r.data?.data),
    staleTime: 5 * 60_000
  });
  const months = q.data ? (q.data.departments?.[department] ?? q.data.default_months) : 3;
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(String(endDate || ''));
  return { months, date: ok ? addMonths(endDate, months) : null };
};

const input = 'w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-getmeds-blue/30';

/** Within this many centavos the amounts "add up" (fund × 10 cannot always hit an amount to the centavo). */
const SLACK = 10;
const sumOf = (list) => list.reduce((t, x) => t + (toCents(x.target_amount) || 0), 0);

/**
 * Dec 7, 2026 (Van): the fund comes first.
 *   - fund still blank (`fundDriven`): the clients' amounts set it: fund = their total ÷ 10, through
 *     `onSetFund(totalCents)`;
 *   - fund already entered: when a client's amount takes the total over the expected return, a
 *     confirmation asks to raise the fund to match, or keep it and give this client what is left.
 */
const TargetClients = ({ value = [], onChange, expectedReturn = null, commitment = null, excludeId = null, disabled = false, fundDriven = false, onSetFund = null }) => {
  const editable = Boolean(onChange);
  const expected = toCents(expectedReturn);
  const sum = sumOf(value);
  const left = expected === null ? null : expected - sum;
  const check = useTargetCheck(value.map((t) => t.customer_id), excludeId);
  const [over, setOver] = useState(null); // { id, name, total, others }
  const auto = fundDriven && Boolean(onSetFund);

  const commit = (list) => {
    onChange(list);
    if (auto) onSetFund(sumOf(list));
  };
  // Dec 7, 2026: split evenly by default. While the amounts are blank or still an even split, adding
  // or removing a client splits the expected return again; once amounts are typed, they are kept.
  const evenly = (list) => {
    if (expected === null || !list.length) return list;
    const each = Math.floor(expected / list.length);
    return list.map((t, i) => ({ ...t, target_amount: centsStr(i === list.length - 1 ? expected - each * (list.length - 1) : each) }));
  };
  const isDefault = (list) => {
    if (!list.length || list.every((t) => toCents(t.target_amount) === null)) return true;
    if (expected === null) return false;
    const even = evenly(list);
    return list.every((t, i) => toCents(t.target_amount) === toCents(even[i].target_amount));
  };
  // The fund changed while the amounts were still the even split of the old one → split the new one.
  const prevExpected = useRef(expected);
  useEffect(() => {
    const before = prevExpected.current;
    prevExpected.current = expected;
    if (!onChange || auto || expected === null || before === expected || !value.length) return;
    const blank = value.every((t) => toCents(t.target_amount) === null);
    let wasEven = blank;
    if (!blank && before !== null) {
      const each = Math.floor(before / value.length);
      wasEven = value.every((t, i) => toCents(t.target_amount) === (i === value.length - 1 ? before - each * (value.length - 1) : each));
    }
    if (wasEven) onChange(evenly(value));
  }, [expected]); // eslint-disable-line react-hooks/exhaustive-deps
  const add = (customer) => {
    if (!customer || value.some((t) => t.customer_id === customer.id)) return;
    const next = [...value, { customer_id: customer.id, name: customer.name, category: customer.category || null, target_amount: '', commitment_date: '' }];
    if (auto) { commit(next); return; }
    if (isDefault(value)) { commit(evenly(next)); return; }
    commit(next.map((t, i) => (i === next.length - 1 ? { ...t, target_amount: left !== null && left > 0 ? centsStr(left) : '' } : t)));
  };
  const remove = (id) => {
    const next = value.filter((x) => x.customer_id !== id);
    commit(!auto && isDefault(value) ? evenly(next) : next);
  };
  const edit = (id, k, v) => commit(value.map((t) => (t.customer_id === id ? { ...t, [k]: v } : t)));
  // Even split to the centavo; the last client takes the remainder so it adds up exactly.
  const split = () => commit(evenly(value));
  // Leaving a client's amount: over the fund's expected return → ask.
  const checkOver = (t) => {
    if (auto || expected === null) return;
    const total = sumOf(value);
    if (total - expected < SLACK) return;
    setOver({ id: t.customer_id, name: t.name, total, others: total - (toCents(t.target_amount) || 0) });
  };
  const keepFund = () => {
    const rest = expected - over.others;
    if (rest > 0) commit(value.map((t) => (t.customer_id === over.id ? { ...t, target_amount: centsStr(rest) } : t)));
    setOver(null);
  };
  const raiseFund = () => { onSetFund(over.total); setOver(null); };

  if (!editable) {
    return value.length ? (
      <div className="flex flex-wrap gap-1.5">{value.map((t) => <TargetChip key={t.customer_id} t={t} share={t.target_amount || null} />)}</div>
    ) : <p className="text-sm text-ink-secondary">No target clients tagged.</p>;
  }

  const fits = left !== null && Math.abs(left) < SLACK;
  return (
    <div className="space-y-2">
      {value.length > 0 && (
        <div className="rounded-lg border border-slate-200 divide-y divide-slate-100">
          <div className="hidden sm:grid grid-cols-[1fr_150px_150px_28px] gap-2 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-secondary">
            <span>Client</span><span>Target (₱)</span><span>Commitment date</span><span />
          </div>
          {value.map((t) => (
            <div key={t.customer_id} className="grid grid-cols-1 sm:grid-cols-[1fr_150px_150px_28px] gap-2 items-center px-3 py-2">
              <div className="min-w-0"><TargetChip t={t} /></div>
              <input className={input} inputMode="decimal" disabled={disabled} aria-label={`Target for ${t.name}`} placeholder="Amount"
                value={t.target_amount ?? ''} onChange={(e) => edit(t.customer_id, 'target_amount', e.target.value)} onBlur={() => checkOver(t)} />
              <span className="text-sm text-ink-primary tabular-nums" title={commitment ? `The activity's end date + ${commitment.months} months` : undefined}>
                {commitment?.date ? fmtDate(commitment.date) : <span className="text-xs text-ink-secondary">Set the end date</span>}
              </span>
              <button type="button" disabled={disabled} onClick={() => remove(t.customer_id)}
                aria-label={`Remove ${t.name}`} className="justify-self-end rounded-md p-1 text-ink-secondary hover:bg-slate-100 hover:text-red-700">
                <X className="w-4 h-4" />
              </button>
            </div>
          ))}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
            <span className={fits || auto ? 'text-emerald-700 font-semibold' : 'text-amber-800 font-semibold'}>
              {auto ? `Total ${peso(centsStr(sum))}: the fund requested is set to ${peso(centsStr(Math.ceil(sum / 10)))} (÷ 10)`
                : expected === null ? `Total ${peso(centsStr(sum))}`
                  : fits ? `Adds up to the expected return of ${peso(expectedReturn)}`
                    : left > 0 ? `${peso(centsStr(left))} of the ${peso(expectedReturn)} expected return still to assign`
                      : `${peso(centsStr(-left))} over the ${peso(expectedReturn)} expected return`}
            </span>
            {expected !== null && !auto && (
              <button type="button" disabled={disabled} onClick={split} className="inline-flex items-center gap-1 font-semibold text-getmeds-blue hover:text-getmeds-blue-dark">
                <Divide className="w-3.5 h-3.5" /> Split evenly
              </button>
            )}
          </div>
        </div>
      )}
      <TargetWarnings warnings={check.data} tags={value} />
      <CustomerAutocomplete
        selected={null}
        onSelect={add}
        disabled={disabled}
        placeholder="Tag a hospital, doctor or other client… (not there? create them)"
      />
      <Modal isOpen={Boolean(over)} onClose={() => setOver(null)} title="The clients' targets are over the fund">
        {over && (() => {
          const rest = expected - over.others;
          const newFund = Math.ceil(over.total / 10);
          return (
            <div className="space-y-3 text-sm">
              <p className="text-ink-secondary">
                The clients now add up to <span className="font-semibold text-ink-primary">{peso(centsStr(over.total))}</span>, but the fund requested
                expects <span className="font-semibold text-ink-primary">{peso(expectedReturn)}</span> (fund × 10).
              </p>
              {onSetFund && (
                <button type="button" onClick={raiseFund} className="w-full rounded-lg border border-getmeds-blue bg-getmeds-blue px-3 py-2.5 text-left text-white hover:bg-getmeds-blue-hover">
                  <span className="block font-semibold">Raise the fund to {peso(centsStr(newFund))}</span>
                  <span className="block text-xs opacity-90">So the expected return matches the clients&apos; {peso(centsStr(over.total))}.</span>
                </button>
              )}
              <button type="button" onClick={keepFund} disabled={rest <= 0}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-left hover:bg-slate-50 disabled:opacity-50">
                <span className="block font-semibold text-ink-primary">Keep the fund at {peso(centsStr(Math.round(expected / 10)))}</span>
                <span className="block text-xs text-ink-secondary">
                  {rest > 0 ? `${over.name} gets what is left: ${peso(centsStr(rest))}.` : 'The other clients already take the whole expected return; lower them first.'}
                </span>
              </button>
              <button type="button" onClick={() => setOver(null)} className="text-xs font-semibold text-ink-secondary hover:text-ink-primary">I&apos;ll change the amounts myself</button>
            </div>
          );
        })()}
      </Modal>
    </div>
  );
};

/**
 * Dec 7, 2026: the invoices (and credit notes) tied to this client's cycle, each with its Reference#
 * (SO / GM order) and the GM order in Getmeds when it was made here. A voided one no longer counts.
 */
export const TiedDocs = ({ docs, defaultOpen = false }) => {
  const [open, setOpen] = useState(defaultOpen);
  if (!docs?.length) return null;
  const invoices = docs.filter((d) => d.type === 'invoice').length;
  return (
    <div className="mt-1.5">
      <button type="button" onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-1 text-[11px] font-semibold text-getmeds-blue hover:text-getmeds-blue-dark">
        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
        {open ? 'Hide' : 'Show'} the {invoices} invoice{invoices === 1 ? '' : 's'}{docs.length > invoices ? ` and ${docs.length - invoices} credit note${docs.length - invoices === 1 ? '' : 's'}` : ''} counted for this MKTG
      </button>
      {open && (
        <div className="mt-1 overflow-x-auto">
          <table className="min-w-full text-[11.5px]">
            <thead className="text-left text-ink-secondary">
              <tr><th className="pr-3 py-1 font-semibold">Document</th><th className="pr-3 py-1 font-semibold">Reference#</th><th className="pr-3 py-1 font-semibold">GM order</th><th className="pr-3 py-1 font-semibold">Date</th><th className="pr-3 py-1 font-semibold">Salesperson</th><th className="py-1 font-semibold text-right">Counted here</th></tr>
            </thead>
            <tbody>
              {docs.map((d, i) => (
                <tr key={`${d.type}-${d.number || i}`} className={d.counted ? '' : 'text-slate-400 line-through'} title={d.counted ? undefined : 'Voided or deleted in Zoho: not counted'}>
                  <td className="pr-3 py-0.5 whitespace-nowrap">{d.type === 'credit_note' ? 'CN ' : ''}{d.number || '—'}</td>
                  <td className="pr-3 py-0.5 whitespace-nowrap">{d.reference || '—'}</td>
                  <td className="pr-3 py-0.5 whitespace-nowrap">{d.order_id ? <Link to={`/orders/${d.order_id}`} className="text-getmeds-blue hover:underline">{d.getmeds_order_id}</Link> : '—'}</td>
                  <td className="pr-3 py-0.5 whitespace-nowrap">{fmtDate(d.date)}</td>
                  <td className="pr-3 py-0.5 whitespace-nowrap">{d.salesperson || '—'}</td>
                  <td className="py-0.5 text-right tabular-nums whitespace-nowrap">
                    {d.type === 'credit_note' ? '−' : ''}{peso(d.amount)}
                    {/* Dec 11, 2026: only part of the document counts here; the rest went to another MKTG or is beyond target. */}
                    {d.document_total != null && Number(d.document_total) !== Number(d.amount) && (
                      <span className="block text-[10.5px] text-ink-secondary">of {peso(d.document_total)}{d.carried ? ' · balance carried over' : ''}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

/** Each tagged client against its own target (detail page). `data`: { rows, summary } from the server. */
/**
 * Dec 11, 2026: set which invoice dates count for one client (Head, their assistant, Management,
 * Admin). Blank dates = the default (the release → the commitment date + grace). Reason required.
 */
const RangeEditor = ({ maId, row, onSaved }) => {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(row.custom_range?.from || '');
  const [until, setUntil] = useState(row.custom_range?.until || '');
  const [note, setNote] = useState('');
  const save = useMutation({
    mutationFn: (body) => client.put(`/api/marketing/${maId}/targets/${row.customer_id}/range`, body).then((r) => r.data?.data),
    onSuccess: () => { toast.success('Counting dates saved. The requester is told.'); setOpen(false); setNote(''); onSaved?.(); },
    onError: (err) => toast.error(err?.response?.data?.error?.message || 'Could not save the dates.', { duration: 8000 })
  });
  if (!open) {
    return <button type="button" onClick={() => setOpen(true)} className="text-[11px] font-semibold text-getmeds-blue hover:text-getmeds-blue-dark">Change counting dates…</button>;
  }
  const field = 'rounded-md border border-slate-300 bg-white px-2 py-1 text-xs';
  return (
    <div className="mt-1.5 rounded-md border border-sky-200 bg-sky-50 p-2.5 text-xs space-y-2">
      <p className="text-ink-secondary">Which invoice dates count for {row.name}. Leave a date blank for the default (from the release; until the commitment date + {row.grace_days} days grace). It decides which MKTG a client&apos;s invoices fill first.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="font-semibold">Count from<input type="date" className={`${field} block mt-0.5`} value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="font-semibold">Count until<input type="date" className={`${field} block mt-0.5`} value={until} min={from || undefined} onChange={(e) => setUntil(e.target.value)} /></label>
        <label className="font-semibold flex-1 min-w-[12rem]">Why (the requester reads this)<input className={`${field} block mt-0.5 w-full`} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      </div>
      <div className="flex gap-2">
        <button type="button" disabled={save.isPending || !note.trim()} onClick={() => save.mutate({ count_from: from || null, count_until: until || null, note: note.trim() })}
          className="rounded-md bg-getmeds-blue px-3 py-1 font-semibold text-white disabled:opacity-50">{save.isPending ? 'Saving…' : 'Save dates'}</button>
        {(row.custom_range) && (
          <button type="button" disabled={save.isPending || !note.trim()} onClick={() => save.mutate({ count_from: null, count_until: null, note: note.trim() })}
            className="rounded-md border border-slate-300 bg-white px-3 py-1 font-semibold text-ink-secondary disabled:opacity-50">Back to default</button>
        )}
        <button type="button" onClick={() => setOpen(false)} className="text-ink-secondary hover:text-ink-primary">Cancel</button>
      </div>
    </div>
  );
};

export const TargetProgress = ({ data, maId = null, canSetRange = false, onSaved = null }) => {
  const rows = data?.rows || [];
  const s = data?.summary;
  if (!rows.length) return <p className="text-sm text-ink-secondary">No target clients tagged, so the return can&apos;t be tracked by client.</p>;
  return (
    <div className="space-y-2">
      {s && (
        <p className="text-xs text-ink-secondary">
          {s.released_on ? <>Each client&apos;s Zoho invoices from the release on {fmtDate(s.released_on)} to its commitment date count toward its target, less credit notes (VAT included), matched by their Reference#. When the same client is on several MKTGs, the one released first fills first and the balance of the invoice goes on to the next. </> : <>Tracking starts when Finance releases the fund. </>}
          <span className="font-semibold text-ink-primary">{s.reached} of {s.clients} reached</span>
          {s.missed > 0 && <span className="text-red-700 font-semibold"> · {s.missed} missed</span>}
          {s.released_on && <> · {peso(s.counted_total)} of {peso(s.target_total)} counted (each client up to its own target)</>}
        </p>
      )}
      <div className="rounded-lg border border-slate-200 divide-y divide-slate-100">
        {rows.map((r) => {
          const pct = r.pct == null ? 0 : Math.min(100, r.pct);
          return (
            <div key={r.customer_id} className="px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TargetChip t={r} />
                <CyclePill status={r.status} />
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-secondary">
                <span>Target <span className="font-semibold text-ink-primary tabular-nums">{r.target_amount ? peso(r.target_amount) : '—'}</span></span>
                <span>by {fmtDate(r.commitment_date)}</span>
                {r.achieved != null && <span>Sales <span className="font-semibold text-ink-primary tabular-nums">{peso(r.achieved)}</span> ({r.pct}%) · {r.invoices} invoice{r.invoices === 1 ? '' : 's'}{Number(r.credited) > 0 ? `, less ${peso(r.credited)} credit notes` : ''}</span>}
                {r.status === 'in_progress' && <span>{r.days_left} day{r.days_left === 1 ? '' : 's'} left · {peso(r.remaining)} to go</span>}
                {r.status === 'grace' && <span className="text-amber-900">In grace period: {peso(r.remaining)} to go until {fmtDate(r.window_end)} ({r.days_left} day{r.days_left === 1 ? '' : 's'}); it still fills before later MKTGs</span>}
                {r.status === 'not_linked' && <span>This customer has no Zoho customer yet, so its invoices can&apos;t be found.</span>}
              </div>
              {/* Dec 7, 2026: whose Zoho name the sales came in under; another MedRep's order for this client still counts. */}
              {(r.by_salesperson || []).length > 0 && (
                <p className="mt-1 text-[11px] text-ink-secondary">
                  By {r.by_salesperson.map((b, i) => (
                    <span key={b.salesperson || i}>{i > 0 && ' · '}<span className={b.requester ? 'font-semibold text-ink-primary' : ''}>{b.salesperson || 'no salesperson'}{b.requester ? ' (filer)' : ''}</span> {peso(b.amount)}</span>
                  ))}
                </p>
              )}
              {/* Dec 11, 2026: overlapping MKTGs: what came over from earlier ones, and what is left over. */}
              {(Number(r.carried_in) > 0 || Number(r.beyond_target) > 0) && (
                <p className="mt-1 text-[11px] text-ink-secondary">
                  {Number(r.carried_in) > 0 && <span>{peso(r.carried_in)} is the balance of invoices an earlier MKTG for this client also counted. </span>}
                  {Number(r.beyond_target) > 0 && <span className="text-emerald-800">{peso(r.beyond_target)} more sales in this window, beyond the target.</span>}
                </p>
              )}
              {r.achieved != null && (
                <div className="mt-1.5 h-1.5 rounded-full bg-slate-100 overflow-hidden" aria-hidden="true">
                  <div className={`h-full ${r.status === 'reached' ? 'bg-emerald-500' : r.status === 'missed' ? 'bg-red-400' : 'bg-getmeds-blue'}`} style={{ width: `${pct}%` }} />
                </div>
              )}
              {/* Dec 11, 2026: the invoice dates counted, and who set them if not the default. */}
              {r.window_from && r.window_end && (
                <p className="mt-1 text-[11px] text-ink-secondary">
                  Counting invoices {fmtDate(r.window_from)} – {fmtDate(r.window_end)}
                  {!r.custom_range && r.grace_days > 0 ? ` (commitment date + ${r.grace_days} days grace)` : ''}
                  {r.custom_range && <span className="text-sky-900"> · set by {r.custom_range.by || 'someone'}{r.custom_range.note ? `: “${r.custom_range.note}”` : ''}</span>}
                </p>
              )}
              {canSetRange && maId && r.commitment_date && <RangeEditor maId={maId} row={r} onSaved={onSaved} />}
              <TiedDocs docs={r.docs} />
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default TargetClients;
