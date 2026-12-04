import React, { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Loader2, Plus, Trash2, ArrowUp, ArrowDown } from 'lucide-react';
import client from '../../api/client';
import { errText } from '../marketing/maShared';

/**
 * Marketing approvers (Dec 3, 2026), Admin only. Who approves a Marketing Activity, step by step, per
 * department (the Zoho journal Department). "All departments" is used for any department without its own
 * route. A step is either the requester's own Team Lead (DSM) or a fixed person by name + email — change
 * the email here when the approver changes. Approvers decide through the emailed link; no account needed.
 */
const DEFAULT = '*';
const input = 'w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-getmeds-blue';
const blank = () => ({ kind: 'fixed', label: '', approver_name: '', approver_email: '' });

const MarketingApproversPage = () => {
  const qc = useQueryClient();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['marketing-routes'],
    queryFn: () => client.get('/api/marketing/routes').then((r) => r.data?.data)
  });
  const [dept, setDept] = useState(DEFAULT);
  const [steps, setSteps] = useState([]);

  useEffect(() => {
    if (!data) return;
    const cur = data.routes[dept] || [];
    setSteps(cur.map((s) => ({ kind: s.kind, label: s.label, approver_name: s.approver_name || '', approver_email: s.approver_email || '' })));
  }, [data, dept]);

  const save = useMutation({
    mutationFn: () => client.put('/api/marketing/routes', { department: dept, steps }).then((r) => r.data?.data),
    onSuccess: (d) => { qc.setQueryData(['marketing-routes'], d); toast.success('Saved. New requests use these approvers.'); },
    onError: (err) => toast.error(errText(err, 'Could not save.'), { duration: 8000 })
  });

  if (isLoading) return <p className="p-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>;
  if (isError) return <p className="p-6 text-sm text-red-700">{errText(error, 'Could not load the approvers.')}</p>;

  const edit = (i, k) => (e) => setSteps((s) => s.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)));
  const move = (i, d) => setSteps((s) => { const n = [...s]; const t = n[i + d]; if (!t) return s; n[i + d] = n[i]; n[i] = t; return n; });
  const has = (d) => (data.routes[d] || []).length > 0;

  return (
    <div className="max-w-5xl mx-auto px-4 py-6">
      <h1 className="text-2xl font-semibold text-ink-primary">Marketing approvers</h1>
      <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
        Who approves a Marketing Activity, in order, before it goes to Finance. Set "All departments" first; give a department its own
        route only where it differs (for example, Modern Trade's final approval by Ma'am Mhalou). The requester's own step, and a repeat of
        the same person, are skipped automatically. Changes apply to new requests; ones already filed keep their approvers.
      </p>

      <div className="mt-5 grid md:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 bg-white p-2 md:col-span-1 max-h-[70vh] overflow-y-auto">
          {[DEFAULT, ...data.departments].map((d) => (
            <button key={d} type="button" onClick={() => setDept(d)}
              className={`w-full text-left rounded-md px-2.5 py-1.5 text-sm flex items-center justify-between ${dept === d ? 'bg-getmeds-blue text-white' : 'hover:bg-slate-50'}`}>
              <span>{d === DEFAULT ? 'All departments' : d}</span>
              {has(d) ? <span className={`text-[10px] ${dept === d ? 'text-white' : 'text-emerald-700'}`}>{data.routes[d].length} steps</span>
                : d !== DEFAULT && <span className={`text-[10px] ${dept === d ? 'text-white/80' : 'text-slate-400'}`}>uses All</span>}
            </button>
          ))}
        </div>

        <div className="md:col-span-3 rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="text-sm font-semibold">{dept === DEFAULT ? 'All departments (default)' : dept}</h2>
          {dept !== DEFAULT && !steps.length && <p className="text-xs text-ink-secondary mt-1">No route of its own: requests for {dept} use "All departments". Add steps to give it its own.</p>}
          <div className="mt-3 space-y-3">
            {steps.map((s, i) => (
              <div key={i} className="rounded-lg border border-slate-200 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-ink-secondary">Step {i + 1}</span>
                  <span className="flex gap-1">
                    <button type="button" title="Move up" onClick={() => move(i, -1)} className="p-1 text-slate-400 hover:text-slate-700"><ArrowUp size={14} /></button>
                    <button type="button" title="Move down" onClick={() => move(i, 1)} className="p-1 text-slate-400 hover:text-slate-700"><ArrowDown size={14} /></button>
                    <button type="button" title="Remove" onClick={() => setSteps((x) => x.filter((_, j) => j !== i))} className="p-1 text-slate-400 hover:text-red-600"><Trash2 size={14} /></button>
                  </span>
                </div>
                <div className="mt-2 grid sm:grid-cols-4 gap-2">
                  <label className="text-xs font-semibold">Who
                    <select className={input} value={s.kind} onChange={edit(i, 'kind')}>
                      <option value="team_lead">Requester's Team Lead (DSM)</option>
                      <option value="fixed">A set person</option>
                    </select>
                  </label>
                  <label className="text-xs font-semibold">Step name<input className={input} value={s.label} onChange={edit(i, 'label')} maxLength={80} placeholder={s.kind === 'team_lead' ? 'DSM / Team Lead' : 'Head / Final approval'} /></label>
                  {s.kind === 'fixed' ? (
                    <>
                      <label className="text-xs font-semibold">Name<input className={input} value={s.approver_name} onChange={edit(i, 'approver_name')} maxLength={120} /></label>
                      <label className="text-xs font-semibold">Email<input type="email" className={input} value={s.approver_email} onChange={edit(i, 'approver_email')} /></label>
                    </>
                  ) : (
                    <p className="sm:col-span-2 text-xs text-ink-secondary self-end pb-1.5">Taken from the requester's Team Lead in User Management. Skipped when they have none.</p>
                  )}
                </div>
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-2 justify-between">
            <button type="button" disabled={steps.length >= 8} onClick={() => setSteps((s) => [...s, blank()])} className="inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue disabled:opacity-40"><Plus size={14} /> Add step</button>
            <button type="button" disabled={save.isPending} onClick={() => save.mutate()} className="inline-flex items-center gap-2 rounded-lg bg-getmeds-blue px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {save.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default MarketingApproversPage;
