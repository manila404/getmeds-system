import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { CalendarClock, ChevronDown, X } from 'lucide-react';
import client from '../../api/client';
import { errText } from '../marketing/maShared';

/**
 * Commitment period (Dec 7, 2026), on Marketing approvers · mapping (Admin).
 * A tagged client's commitment date = the MKTG's end date + these months: the default for every
 * Department, and a Department's own number where set. The MedRep doesn't type the date; it shows on
 * the form and the MKTG. Backend: /api/marketing/settings/commitment (services/maClientTargets.js).
 * A change applies to MKTGs filed (or whose targets are saved) from then on.
 */
const MaCommitmentPanel = ({ departments = [] }) => {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [dept, setDept] = useState('');
  const [months, setMonths] = useState('');
  const [graceDays, setGraceDays] = useState('');
  const q = useQuery({
    queryKey: ['marketing-commitment-settings'],
    queryFn: () => client.get('/api/marketing/settings/commitment').then((r) => r.data?.data)
  });
  const save = useMutation({
    mutationFn: (body) => client.put('/api/marketing/settings/commitment', body).then((r) => r.data?.data),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['marketing-commitment-settings'] }); toast.success('Saved. It applies to MKTGs filed from now on.'); setDept(''); setMonths(''); setGraceDays(''); },
    onError: (err) => toast.error(errText(err, 'Could not save.'))
  });
  const s = q.data || { default_months: 3, departments: {}, default_grace_days: 30, grace_departments: {} };
  const graceOf = (d) => (s.grace_departments || {})[d];
  const own = Object.entries(s.departments || {});
  const input = 'rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm';

  return (
    <section className="mt-4 rounded-xl border border-slate-200 bg-white">
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left">
        <span className="flex items-center gap-2 text-sm font-semibold text-ink-primary">
          <CalendarClock className="w-4 h-4 text-getmeds-blue" /> Target clients · commitment period
          <span className="text-xs font-normal text-ink-secondary">
            {s.default_months} months after the activity, then {s.default_grace_days} days grace, by default{own.length ? ` · ${own.length} Department${own.length === 1 ? '' : 's'} with their own` : ''}
          </span>
        </span>
        <ChevronDown className={`w-4 h-4 text-ink-secondary transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="border-t border-slate-100 px-4 py-3 space-y-3 text-sm">
          <p className="text-xs text-ink-secondary max-w-3xl">
            Each tagged client&apos;s commitment date is the activity&apos;s end date plus these months. MedReps don&apos;t enter it; it shows on
            their form and MKTG. A change of months applies to MKTGs filed from now on.
            <br />
            <b>Grace days</b>: after the commitment date the MKTG keeps counting for this many days, still filling before any later MKTG
            for the same client, then it is final (missed if short). It applies at once. The Head, their assistant, Management and Admin
            can also set the counting dates for one client on its MKTG.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-ink-primary w-44">All Departments (default)</span>
            <input type="number" min="1" max="24" className={`${input} w-20`} defaultValue={s.default_months} key={`d-${s.default_months}`}
              onBlur={(e) => { const v = Number(e.target.value); if (v && v !== s.default_months) save.mutate({ department: '*', months: v }); }} />
            <span className="text-xs text-ink-secondary">months, then</span>
            <input type="number" min="0" max="365" className={`${input} w-20`} defaultValue={s.default_grace_days} key={`g-${s.default_grace_days}`}
              aria-label="Default grace days"
              onBlur={(e) => { if (e.target.value === '') return; const v = Number(e.target.value); if (v !== s.default_grace_days) save.mutate({ department: '*', grace_days: v }); }} />
            <span className="text-xs text-ink-secondary">days grace</span>
          </div>
          {own.map(([d, m]) => (
            <div key={d} className="flex flex-wrap items-center gap-2">
              <span className="w-44 truncate">{d}</span>
              <span className="font-semibold tabular-nums w-20">{m} months</span>
              <span className="tabular-nums w-28 text-ink-secondary">{graceOf(d) != null ? `${graceOf(d)} days grace` : `${s.default_grace_days} days grace (default)`}</span>
              <button type="button" disabled={save.isPending} onClick={() => save.mutate({ department: d, months: null })}
                className="inline-flex items-center gap-1 text-xs font-semibold text-ink-secondary hover:text-red-700">
                <X className="w-3.5 h-3.5" /> Use the default
              </button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
            <select value={dept} onChange={(e) => setDept(e.target.value)} className={`${input} w-44`} aria-label="Department">
              <option value="">Department…</option>
              {departments.map((d) => <option key={d} value={d}>{d}{d in (s.departments || {}) ? ' (change)' : ''}</option>)}
            </select>
            <input type="number" min="1" max="24" placeholder="Months" value={months} onChange={(e) => setMonths(e.target.value)} className={`${input} w-24`} />
            <input type="number" min="0" max="365" placeholder="Grace days" value={graceDays} onChange={(e) => setGraceDays(e.target.value)} className={`${input} w-28`} />
            <button type="button" disabled={!dept || (!months && graceDays === '') || save.isPending}
              onClick={() => save.mutate({ department: dept, ...(months ? { months: Number(months) } : {}), ...(graceDays !== '' ? { grace_days: Number(graceDays) } : {}) })}
              className="rounded-md bg-getmeds-blue px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">Set for this Department</button>
          </div>
        </div>
      )}
    </section>
  );
};

export default MaCommitmentPanel;
