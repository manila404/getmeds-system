import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Loader2, Plus, Trash2, ArrowUp, ArrowDown, Wand2, Eye, CheckCircle2, MinusCircle, GitBranch } from 'lucide-react';
import client from '../../api/client';
import { errText } from '../marketing/maShared';

/**
 * Marketing approvers (Dec 3, 2026), Admin only. Who approves a Marketing Activity, step by step, per
 * department (the Zoho journal Department). "All departments" is used for any department without its own
 * route.
 *
 * Dec 4, 2026: steps can be filled in from the team structure (User Management), per requester:
 *   Requester's Team Lead   their account's Team Lead, else the Team Lead over their territory
 *   Requester's Head        the Head of their sub-division (or of the department's sub-division)
 *   A set person            name + email
 * "Auto-fill from team structure" sets Team Lead → Head → the final approver(s) already there; remove any
 * step you do not want. Each department is matched to a sub-division by name; change it on the right.
 * "Preview" shows exactly who would approve a request from a chosen person (backend
 * services/maApprovalChain.js does the work).
 *
 * Dec 4, 2026: each step can be limited to who files (MedRep, Team Lead, Head, others), so one route
 * covers all levels, e.g. a Head's request goes to the Division approver (User Management's
 * Management (Approval)) instead of the Team Lead / Head steps.
 */
const LEVELS = [['salesperson', 'MedRep'], ['team_lead', 'Team Lead'], ['head', 'Head'], ['other', 'Others']];
const LEVEL_NAME = Object.fromEntries(LEVELS);
const DEFAULT = '*';
const input = 'w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-getmeds-blue';
const blank = () => ({ kind: 'fixed', label: 'Final approval', approver_name: '', approver_email: '', applies_to: [] });
const KIND_HINT = {
  team_lead: "Filled in per requester: their Team Lead (account setting, else the Team Lead over their territory). Skipped when they have none.",
  head: "Filled in per requester: the Head of their sub-division in User Management, or of this department's sub-division. Skipped when the requester is the Head.",
  division_approver: "Filled in per requester: their sub-division's approver under Management (Approval) in User Management. Useful when a Head files."
};

const MarketingApproversPage = () => {
  const qc = useQueryClient();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['marketing-routes'],
    queryFn: () => client.get('/api/marketing/routes').then((r) => r.data?.data)
  });
  const { data: people = [] } = useQuery({
    queryKey: ['marketing-route-people'],
    queryFn: () => client.get('/api/marketing/routes/people').then((r) => r.data?.data || []),
    staleTime: 5 * 60_000
  });
  const [dept, setDept] = useState(DEFAULT);
  const [steps, setSteps] = useState([]);
  const [previewUser, setPreviewUser] = useState('');

  const saved = useMemo(() => (data?.routes?.[dept] || []).map((s) => ({
    kind: s.kind, label: s.label, approver_name: s.approver_name || '', approver_email: s.approver_email || '',
    applies_to: s.applies_to || []
  })), [data, dept]);
  useEffect(() => { setSteps(saved); }, [saved]);
  const dirty = JSON.stringify(steps) !== JSON.stringify(saved);

  const save = useMutation({
    mutationFn: () => client.put('/api/marketing/routes', { department: dept, steps }).then((r) => r.data?.data),
    onSuccess: (d) => { qc.setQueryData(['marketing-routes'], d); qc.invalidateQueries({ queryKey: ['marketing-route-preview'] }); toast.success('Saved. New requests use these approvers.'); },
    onError: (err) => toast.error(errText(err, 'Could not save.'), { duration: 8000 })
  });
  const remap = useMutation({
    mutationFn: (subId) => client.put('/api/marketing/routes/department-map', { department: dept, sub_division_id: subId }).then((r) => r.data?.data),
    onSuccess: (d) => { qc.setQueryData(['marketing-routes'], d); qc.invalidateQueries({ queryKey: ['marketing-route-preview'] }); toast.success('Sub-division match saved.'); },
    onError: (err) => toast.error(errText(err, 'Could not save the match.'))
  });
  const preview = useQuery({
    queryKey: ['marketing-route-preview', dept, previewUser],
    queryFn: () => client.get('/api/marketing/routes/preview', { params: { department: dept, user_id: previewUser } }).then((r) => r.data?.data),
    enabled: Boolean(previewUser)
  });

  if (isLoading) return <p className="p-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>;
  if (isError) return <p className="p-6 text-sm text-red-700">{errText(error, 'Could not load the approvers.')}</p>;

  const edit = (i, k) => (e) => setSteps((s) => s.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)));
  // Empty = everyone. Turning the last one off means everyone again.
  const toggleLevel = (i, lv) => setSteps((s) => s.map((x, j) => {
    if (j !== i) return x;
    const all = LEVELS.map(([k]) => k);
    const cur = x.applies_to && x.applies_to.length ? x.applies_to : all;
    const next = cur.includes(lv) ? cur.filter((l) => l !== lv) : [...cur, lv];
    return { ...x, applies_to: next.length === all.length || next.length === 0 ? [] : all.filter((l) => next.includes(l)) };
  }));
  const move = (i, d) => setSteps((s) => { const n = [...s]; const t = n[i + d]; if (!t) return s; n[i + d] = n[i]; n[i] = t; return n; });
  const has = (d) => (data.routes[d] || []).length > 0;
  const map = data.department_map || {};
  const subs = data.sub_divisions || [];
  const cur = dept === DEFAULT ? null : map[dept];

  const autofill = () => {
    const fixed = steps.filter((s) => s.kind === 'fixed').map((s) => ({ ...s, applies_to: [] }));
    // MedRep: Team Lead → Head → final. Team Lead: Head → final. Head: Division approver → final.
    setSteps([
      { kind: 'team_lead', label: 'DSM / Team Lead', approver_name: '', approver_email: '', applies_to: ['salesperson'] },
      { kind: 'head', label: 'Head', approver_name: '', approver_email: '', applies_to: ['salesperson', 'team_lead', 'other'] },
      { kind: 'division_approver', label: 'Division approver', approver_name: '', approver_email: '', applies_to: ['head'] },
      ...(fixed.length ? fixed : [blank()])
    ]);
    toast.success('Filled in from the team structure. Remove any step you do not want, then Save.');
  };

  return (
    <div className="max-w-6xl mx-auto px-4 py-6">
      <h1 className="text-2xl font-semibold text-ink-primary">Marketing approvers</h1>
      <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
        Who approves a Marketing Activity, in order, before it goes to Finance. Team Lead and Head are filled in for each requester from
        User Management; add a set person for the final approval. Give a department its own route only where it differs (for example,
        Modern Trade's final approval by Ma'am Mhalou). The requester's own step and repeats are skipped automatically.
      </p>

      <div className="mt-5 grid md:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 bg-white p-2 md:col-span-1 max-h-[75vh] overflow-y-auto">
          {[DEFAULT, ...data.departments].map((d) => {
            const m = d === DEFAULT ? null : map[d];
            const on = dept === d;
            return (
              <button key={d} type="button" onClick={() => setDept(d)}
                className={`w-full text-left rounded-md px-2.5 py-1.5 text-sm ${on ? 'bg-getmeds-blue text-white' : 'hover:bg-slate-50'}`}>
                <span className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate">{d === DEFAULT ? 'All departments' : d}</span>
                  {has(d) ? <span className={`shrink-0 text-[10px] ${on ? 'text-white' : 'text-emerald-700'}`}>{data.routes[d].length} steps</span>
                    : d !== DEFAULT && <span className={`shrink-0 text-[10px] ${on ? 'text-white/80' : 'text-slate-400'}`}>uses All</span>}
                </span>
                {m && (
                  <span className={`block text-[10px] truncate ${on ? 'text-white/80' : 'text-ink-secondary'}`}>
                    {m.label ? `${m.label}${m.head_name ? ` · ${m.head_name}` : ''}` : 'No sub-division'}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="md:col-span-3 space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold">{dept === DEFAULT ? 'All departments (default)' : dept}</h2>
                {dept !== DEFAULT && !steps.length && <p className="text-xs text-ink-secondary mt-1">No route of its own: requests for {dept} use "All departments". Add steps to give it its own.</p>}
              </div>
              <button type="button" onClick={autofill}
                className="inline-flex items-center gap-1.5 rounded-md border border-getmeds-blue/40 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-getmeds-blue hover:bg-sky-100">
                <Wand2 size={14} /> Auto-fill from team structure
              </button>
            </div>

            {cur && (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                <GitBranch className="h-4 w-4 text-ink-secondary" />
                <span className="text-xs font-semibold text-ink-primary">Sub-division</span>
                <select className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs" disabled={remap.isPending}
                  value={cur.auto ? 'auto' : cur.channel_id == null ? 'none' : String(cur.channel_id)}
                  onChange={(e) => remap.mutate(e.target.value === 'auto' ? 'auto' : e.target.value === 'none' ? null : Number(e.target.value))}>
                  <option value="auto">Automatic{cur.auto ? `: ${cur.label || 'no match'}` : ''}</option>
                  {subs.map((s) => <option key={s.id} value={String(s.id)}>{s.label}{s.head_name ? ` (Head: ${s.head_name})` : ''}</option>)}
                  <option value="none">No sub-division</option>
                </select>
                <span className="text-[11px] text-ink-secondary">
                  Used for the Head step when the requester is not in the team structure, and to start a MedRep's form on this department.
                </span>
              </div>
            )}

            <div className="mt-3 space-y-3">
              {steps.map((s, i) => (
                <div key={i} className={`rounded-lg border p-3 ${s.kind === 'fixed' ? 'border-slate-200' : 'border-sky-200 bg-sky-50/40'}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-ink-secondary">Step {i + 1}{s.kind !== 'fixed' && <span className="ml-2 rounded-full bg-sky-100 px-2 py-0.5 text-[10px] text-sky-800">filled in per requester</span>}</span>
                    <span className="flex gap-1">
                      <button type="button" title="Move up" onClick={() => move(i, -1)} className="p-1 text-slate-400 hover:text-slate-700"><ArrowUp size={14} /></button>
                      <button type="button" title="Move down" onClick={() => move(i, 1)} className="p-1 text-slate-400 hover:text-slate-700"><ArrowDown size={14} /></button>
                      <button type="button" title="Remove" onClick={() => setSteps((x) => x.filter((_, j) => j !== i))} className="p-1 text-slate-400 hover:text-red-600"><Trash2 size={14} /></button>
                    </span>
                  </div>
                  <div className="mt-2 grid sm:grid-cols-4 gap-2">
                    <label className="text-xs font-semibold">Who
                      <select className={input} value={s.kind} onChange={edit(i, 'kind')}>
                        <option value="team_lead">Team Lead (auto)</option>
                        <option value="head">Head (auto)</option>
                        <option value="division_approver">Div. approver (auto)</option>
                        <option value="fixed">A set person</option>
                      </select>
                    </label>
                    <label className="text-xs font-semibold">Step name<input className={input} value={s.label} onChange={edit(i, 'label')} maxLength={80}
                      placeholder={s.kind === 'team_lead' ? 'DSM / Team Lead' : s.kind === 'head' ? 'Head' : s.kind === 'division_approver' ? 'Division approver' : 'Final approval'} /></label>
                    {s.kind === 'fixed' ? (
                      <>
                        <label className="text-xs font-semibold">Name<input className={input} value={s.approver_name} onChange={edit(i, 'approver_name')} maxLength={120} /></label>
                        <label className="text-xs font-semibold">Email<input type="email" className={input} value={s.approver_email} onChange={edit(i, 'approver_email')} /></label>
                      </>
                    ) : (
                      <p className="sm:col-span-2 text-xs text-ink-secondary self-end pb-1.5">{KIND_HINT[s.kind]}</p>
                    )}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-ink-secondary">Used when filed by</span>
                    {LEVELS.map(([lv, name]) => {
                      const on = !s.applies_to || !s.applies_to.length || s.applies_to.includes(lv);
                      return (
                        <button key={lv} type="button" onClick={() => toggleLevel(i, lv)} aria-pressed={on}
                          className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${on ? 'border-getmeds-blue bg-sky-50 text-getmeds-blue' : 'border-slate-200 bg-white text-slate-400 line-through'}`}>
                          {name}
                        </button>
                      );
                    })}
                    {(!s.applies_to || !s.applies_to.length) && <span className="text-[11px] text-ink-secondary">(everyone)</span>}
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-3 flex flex-wrap gap-2 items-center justify-between">
              <button type="button" disabled={steps.length >= 8} onClick={() => setSteps((s) => [...s, blank()])} className="inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue disabled:opacity-40"><Plus size={14} /> Add step</button>
              <span className="flex items-center gap-3">
                {dirty && <span className="text-[11px] text-amber-700">Not saved yet</span>}
                <button type="button" disabled={save.isPending || !dirty} onClick={() => save.mutate()} className="inline-flex items-center gap-2 rounded-lg bg-getmeds-blue px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                  {save.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save
                </button>
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex flex-wrap items-center gap-2">
              <Eye className="h-4 w-4 text-ink-secondary" />
              <h3 className="text-sm font-semibold">Preview</h3>
              <span className="text-xs text-ink-secondary">who would approve a {dept === DEFAULT ? '' : `${dept} `}request filed by</span>
              <select className="rounded-md border border-slate-300 px-2 py-1 text-xs min-w-[14rem]" value={previewUser} onChange={(e) => setPreviewUser(e.target.value)}>
                <option value="">Choose a person…</option>
                {people.map((p) => <option key={p.id} value={p.id}>{p.name} ({String(p.role).replace('_', ' ')})</option>)}
              </select>
            </div>
            {dirty && previewUser && <p className="mt-2 text-[11px] text-amber-700">The preview uses the saved steps. Save to see your changes here.</p>}
            {preview.isFetching && <p className="mt-3 text-xs text-ink-secondary flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" />Working it out…</p>}
            {preview.data && !preview.isFetching && (
              <div className="mt-3">
                <p className="text-xs text-ink-secondary">
                  Files as <span className="font-semibold text-ink-primary">{LEVEL_NAME[preview.data.level] || preview.data.level}</span>.{' '}
                  {preview.data.placed_in
                    ? `${preview.data.requester.name} is in ${preview.data.placed_in.sub_division} (${preview.data.placed_in.as.replace('_', ' ')}).`
                    : `${preview.data.requester.name} is not in the team structure; the Head comes from ${preview.data.department}'s sub-division.`}
                </p>
                {preview.data.problem && <p className="mt-2 text-xs text-red-700">{preview.data.problem}</p>}
                <ol className="mt-2 space-y-1.5">
                  {preview.data.steps.map((s, i) => (
                    <li key={i} className="flex items-start gap-2 text-sm">
                      {s.skip ? <MinusCircle className="h-4 w-4 mt-0.5 text-slate-400 shrink-0" /> : <CheckCircle2 className="h-4 w-4 mt-0.5 text-emerald-600 shrink-0" />}
                      <span>
                        <span className="font-semibold">{s.label}</span>
                        {s.skip ? <span className="text-ink-secondary">: skipped. {s.skip}</span>
                          : <span>: {s.name} <span className="text-ink-secondary">· {s.email}</span>{s.source && <span className="block text-[11px] text-ink-secondary">{s.source}</span>}</span>}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default MarketingApproversPage;
