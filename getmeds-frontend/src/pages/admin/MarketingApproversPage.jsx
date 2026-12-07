import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Loader2, Plus, Trash2, ArrowUp, ArrowDown, Wand2, Eye, CheckCircle2, MinusCircle, GitBranch } from 'lucide-react';
import client from '../../api/client';
import { errText } from '../marketing/maShared';
import MaCommitmentPanel from './MaCommitmentPanel';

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
const KIND_NAME = { team_lead: "requester's Team Lead", head: "requester's Head", division_approver: 'division approver' };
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
  // Dec 6, 2026: the selected place in the org tree: '*' (All teams), 'div:<code>' or 'team:<id>'.
  const [node, setNode] = useState(DEFAULT);
  const [steps, setSteps] = useState([]);
  const [editingOwn, setEditingOwn] = useState(false);
  const [previewUser, setPreviewUser] = useState('');

  const routes = data?.routes || {};
  const teams = data?.teams || [];
  const divisions = data?.divisions || [];
  const has = (k) => (routes[k] || []).length > 0;
  const teamOf = (k) => teams.find((t) => t.key === k);
  const divOf = (k) => divisions.find((d) => d.key === k);
  const nodeName = (k) => {
    if (!k || k === DEFAULT) return 'All teams';
    if (k.startsWith('team:')) { const t = teamOf(k); return t ? `${t.division} · ${t.label}` : 'a team'; }
    if (k.startsWith('div:')) { const d = divOf(k); return d ? `${d.code} (${d.name})` : k.slice(4); }
    return `${k} (department)`;
  };
  // The level a node falls back to when it has no steps of its own.
  const parentOf = (k) => {
    if (k.startsWith('team:')) { const t = teamOf(k); const dk = t ? `div:${t.division}` : null; return dk && has(dk) ? dk : DEFAULT; }
    if (k.startsWith('div:')) return DEFAULT;
    return null;
  };
  const own = has(node);
  const effectiveKey = own ? node : parentOf(node);

  const saved = useMemo(() => (routes[node] || []).map((s) => ({
    kind: s.kind, label: s.label, approver_name: s.approver_name || '', approver_email: s.approver_email || '',
    applies_to: s.applies_to || []
  })), [routes, node]);
  useEffect(() => { setSteps(saved); setEditingOwn(false); }, [saved]);
  const showEditor = node === DEFAULT || own || editingOwn;
  const dirty = JSON.stringify(steps) !== JSON.stringify(saved);

  const done = (msg) => (d) => { qc.setQueryData(['marketing-routes'], d); qc.invalidateQueries({ queryKey: ['marketing-route-preview'] }); toast.success(msg); };
  const save = useMutation({
    mutationFn: (list) => client.put('/api/marketing/routes', { department: node, steps: list ?? steps }).then((r) => r.data?.data),
    onSuccess: done('Saved. New requests use these approvers; ones still waiting are updated too.'),
    onError: (err) => toast.error(errText(err, 'Could not save.'), { duration: 8000 })
  });
  const setDept = useMutation({
    mutationFn: ({ team, department }) => client.put('/api/marketing/routes/team-department', { channel_id: team.id, department: department || null }).then((r) => r.data?.data),
    onSuccess: done('Department saved.'),
    onError: (err) => toast.error(errText(err, 'Could not save the department.'))
  });
  const preview = useQuery({
    queryKey: ['marketing-route-preview', previewUser],
    queryFn: () => client.get('/api/marketing/routes/preview', { params: { user_id: previewUser } }).then((r) => r.data?.data),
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
  const startOwn = () => {
    setSteps((routes[effectiveKey] || []).map((s) => ({ kind: s.kind, label: s.label, approver_name: s.approver_name || '', approver_email: s.approver_email || '', applies_to: s.applies_to || [] })));
    setEditingOwn(true);
  };
  const stepLine = (s) => `${s.label}: ${s.kind === 'fixed' ? `${s.approver_name} (${s.approver_email})` : KIND_NAME[s.kind]}${s.applies_to && s.applies_to.length ? ` · only when filed by ${s.applies_to.map((l) => LEVEL_NAME[l]).join(', ')}` : ''}`;

  // Teams shown in the department table: all for All teams, the division's for a division, the one for a team.
  const scopeTeams = node === DEFAULT ? teams : node.startsWith('div:') ? teams.filter((t) => `div:${t.division}` === node) : teams.filter((t) => t.key === node);
  const legacy = Object.keys(routes).filter((k) => k !== DEFAULT && !k.startsWith('div:') && !k.startsWith('team:') && has(k));

  const TreeButton = ({ k, label, sub, depth }) => {
    const on = node === k;
    const mine = has(k);
    return (
      <button type="button" onClick={() => setNode(k)}
        className={`w-full text-left rounded-md py-1.5 pr-2.5 text-sm ${on ? 'bg-getmeds-blue text-white' : 'hover:bg-slate-50'}`}
        style={{ paddingLeft: 10 + depth * 14 }}>
        <span className="flex items-center justify-between gap-2">
          <span className={`min-w-0 truncate ${depth < 2 ? 'font-semibold' : ''}`}>{label}</span>
          {mine ? <span className={`shrink-0 text-[10px] ${on ? 'text-white' : 'text-emerald-700'}`}>{routes[k].length} steps</span>
            : k !== DEFAULT && <span className={`shrink-0 text-[10px] ${on ? 'text-white/80' : 'text-slate-400'}`}>inherits</span>}
        </span>
        {sub && <span className={`block text-[10px] truncate ${on ? 'text-white/80' : 'text-ink-secondary'}`}>{sub}</span>}
      </button>
    );
  };

  return (
    <div className="max-w-6xl mx-auto px-4 py-6">
      <h1 className="text-2xl font-semibold text-ink-primary">Marketing approvers · mapping</h1>
      <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
        Set up Marketing Activities by the org tree in User Management. <b>Approvals</b>: All teams is the default; a division or a team
        can have its own steps, and anything without its own uses the level above. <b>Department</b>: each team's Zoho Department, locked
        on the MKTG form for its members. A change here also updates MKTGs still waiting for approval.
      </p>
      <MaCommitmentPanel departments={data?.departments || []} />

      <div className="mt-5 grid md:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 bg-white p-2 md:col-span-1 max-h-[75vh] overflow-y-auto">
          <TreeButton k={DEFAULT} label="All teams (default)" depth={0} />
          {divisions.map((d) => (
            <div key={d.key} className="mt-1">
              <TreeButton k={d.key} label={`${d.code} · ${d.name}`} depth={1} />
              {teams.filter((t) => t.division === d.code).map((t) => (
                <TreeButton key={t.key} k={t.key} label={t.label} depth={2}
                  sub={t.department ? `Dept: ${t.department}` : 'No department set'} />
              ))}
            </div>
          ))}
        </div>

        <div className="md:col-span-3 space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wide text-ink-secondary">1 · Approvals</p>
                <h2 className="text-sm font-semibold">{nodeName(node)}</h2>
              </div>
              {showEditor && (
                <button type="button" onClick={autofill}
                  className="inline-flex items-center gap-1.5 rounded-md border border-getmeds-blue/40 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-getmeds-blue hover:bg-sky-100">
                  <Wand2 size={14} /> Auto-fill from team structure
                </button>
              )}
            </div>

            {!showEditor ? (
              <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <p className="text-xs text-ink-secondary">No approvals of its own: uses <span className="font-semibold text-ink-primary">{nodeName(effectiveKey)}</span>.</p>
                <ol className="mt-2 space-y-1 text-sm list-decimal pl-5">
                  {(routes[effectiveKey] || []).map((s, i) => <li key={i}>{stepLine(s)}</li>)}
                </ol>
                <button type="button" onClick={startOwn} className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue hover:text-getmeds-blue-dark">
                  <Plus size={14} /> Set approvals just for {nodeName(node)}
                </button>
              </div>
            ) : (<>
              {node !== DEFAULT && (
                <p className="mt-2 text-xs text-ink-secondary">
                  {own ? `Its own approvals, used instead of ${nodeName(parentOf(node))}.` : `New approvals just for this; until saved it uses ${nodeName(parentOf(node))}.`}
                  {own && (
                    <button type="button" disabled={save.isPending} onClick={() => save.mutate([])} className="ml-2 font-semibold text-red-700 hover:text-red-800">
                      Remove, use {nodeName(parentOf(node))} instead
                    </button>
                  )}
                </p>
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
            </>)}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-[11px] font-bold uppercase tracking-wide text-ink-secondary">2 · Department (locked for the team)</p>
            <p className="mt-1 text-xs text-ink-secondary">
              The Zoho Department a team's MKTGs are filed under. Its members see it locked on the form; Admin can still choose another.
              A team without one picks it on the form.
            </p>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm min-w-[520px]">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wide text-ink-secondary border-b border-slate-200">
                    <th className="py-1.5 pr-2">Team</th><th className="py-1.5 pr-2">Head</th><th className="py-1.5 pr-2">Approvals from</th><th className="py-1.5">Department</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {scopeTeams.map((t) => (
                    <tr key={t.key}>
                      <td className="py-1.5 pr-2"><span className="font-semibold">{t.label}</span> <span className="text-[11px] text-ink-secondary">{t.division}</span></td>
                      <td className="py-1.5 pr-2 text-ink-secondary">{t.head_name || '—'}</td>
                      <td className="py-1.5 pr-2 text-ink-secondary">{nodeName(has(t.key) ? t.key : parentOf(t.key))}</td>
                      <td className="py-1.5">
                        <select className="rounded-md border border-slate-300 px-2 py-1 text-sm min-w-[11rem]" disabled={setDept.isPending}
                          value={t.department || ''} onChange={(e) => setDept.mutate({ team: t, department: e.target.value })}>
                          <option value="">Not set (picked on the form)</option>
                          {(data.departments || []).map((d) => <option key={d} value={d}>{d}</option>)}
                          {t.department && !(data.departments || []).includes(t.department) && <option value={t.department}>{t.department} (not in Zoho any more)</option>}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {legacy.length > 0 && (
              <p className="mt-3 text-[11px] text-amber-800">
                Older per-department approvals still apply to {legacy.join(', ')} (after a team's or division's own, before All teams).
              </p>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex flex-wrap items-center gap-2">
              <Eye className="h-4 w-4 text-ink-secondary" />
              <h3 className="text-sm font-semibold">Preview</h3>
              <span className="text-xs text-ink-secondary">who would approve a request filed by</span>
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
                  {' '}Department <span className="font-semibold text-ink-primary">{preview.data.department}</span>; approvals from{' '}
                  <span className="font-semibold text-ink-primary">{nodeName(preview.data.route_key)}</span>.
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
