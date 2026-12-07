import React, { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { GitBranch, Loader2, Plus, Send, X, CheckCircle2, XCircle, Clock, Ban, UserCog, ArrowRight, Pencil, FolderPlus, Users } from 'lucide-react';
import client from '../api/client';
import { useAuth } from '../hooks/useAuth';

/**
 * Org changes (Dec 6, 2026). backend services/orgChangeService.js.
 *
 * Heads (set as head of a team in User Management) see only the teams they head, stage the moves
 * they know about (move a person, change or add or remove a team lead) and send them to Admin with
 * a note. Nothing changes until Admin approves; then it is applied in User Management, and the people
 * moved report to their new team lead.
 *
 * Admin sees every request here: approve (applied at once) or reject with a reason the Head reads.
 *
 * Dec 7, 2026: org creation. Teams are grouped by division; a Head can add a team in their division,
 * rename it, move a team lead (with their people) to another team, and remove a team, its people
 * going to another team or directly under the division ("STC goes; its people are RX's"). Admin
 * edits any team from the same page, applied at once.
 *
 * A Head can also start a new division and remove a whole division they head: a team staged here is
 * already a place to move people to (it is made first when the request is applied), so "remove RX,
 * make ONC · Main, everyone goes there" is one request and nobody is left without a team.
 */
const errText = (err, fallback) => err?.response?.data?.error?.message || fallback;
const fmt = (iso) => (iso ? new Date(iso).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const STATUS = {
  pending: { label: 'Waiting for Admin', cls: 'bg-amber-50 text-amber-800 border-amber-200', Icon: Clock },
  approved: { label: 'Approved · applied', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200', Icon: CheckCircle2 },
  rejected: { label: 'Not approved', cls: 'bg-red-50 text-red-700 border-red-200', Icon: XCircle },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600 border-slate-200', Icon: Ban },
};
const sel = 'rounded-md border border-slate-300 bg-white px-2 py-1 text-xs';
const leadLabel = (m) => (m.user ? m.user.name : m.name);
const btn = 'inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-ink-secondary hover:bg-surface';
const isUnit = (c) => !c.team || c.name.toUpperCase() === c.division || (c.division === 'HOS' && c.name.toUpperCase() === 'HOSP');
const teamPart = (c) => { const m = String(c.name).match(/^(.+?)\s*·\s*(.+)$/); return m ? m[2] : null; };

/** A small "type a name, then stage it" box. */
const NameBox = ({ placeholder, initial = '', onSave, onClose, extra = null, ready = null }) => {
  const [v, setV] = useState(initial);
  // ready: the caller decides (a new division may have no team name).
  const ok = ready != null ? ready && !/[·|]/.test(v) : v.trim() && !/[·|]/.test(v) && v.trim() !== initial;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {extra}
      <input autoFocus value={v} onChange={(e) => setV(e.target.value)} maxLength={40} placeholder={placeholder}
        onKeyDown={(e) => { if (e.key === 'Enter' && ok) onSave(v.trim()); if (e.key === 'Escape') onClose(); }}
        className="rounded-md border border-slate-300 px-2 py-1 text-xs w-44" />
      <button type="button" disabled={!ok} onClick={() => onSave(v.trim())} className="rounded-md bg-getmeds-blue px-2 py-1 text-xs font-semibold text-white disabled:opacity-40">Stage</button>
      <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-ink-primary"><X className="w-4 h-4" /></button>
    </span>
  );
};

const StatusChip = ({ s }) => {
  const x = STATUS[s] || STATUS.pending;
  return <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${x.cls}`}><x.Icon className="w-3 h-3" />{x.label}</span>;
};

/**
 * Who a change moves (Dec 7, 2026), grouped under the team lead they are under now. Open at once
 * for Admin reviewing a waiting request; a "Who moves" toggle elsewhere.
 */
const WhoMoves = ({ groups, open: startOpen }) => {
  const [open, setOpen] = useState(startOpen);
  const n = groups.reduce((k, g) => k + g.people.length, 0);
  if (!n) return null;
  return (
    <div className="mt-1">
      <button type="button" onClick={() => setOpen((v) => !v)} className="text-xs font-semibold text-getmeds-blue hover:underline">
        {open ? 'Hide' : 'Show'} who moves ({n})
      </button>
      {open && (
        <div className="mt-1.5 space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5">
          {groups.map((g, i) => (
            <div key={i}>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-secondary">Now under {g.under}</p>
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {g.people.map((p, j) => (
                  <li key={j} className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-xs">
                    <span className={p.name === 'Vacant' ? 'text-ink-secondary italic' : 'font-medium text-ink-primary'}>{p.name}</span>
                    <span className="font-mono text-[10.5px] text-ink-secondary">{p.zoho}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const RequestCard = ({ r, admin, onCancel, onApprove, onReject, busy }) => {
  const [note, setNote] = useState('');
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm"><span className="font-semibold">#{r.id}</span> · {r.requester.name}{r.acting_for && <span className="text-ink-secondary"> for {r.acting_for} (assistant)</span>} <span className="text-ink-secondary">· {fmt(r.created_at)}</span></p>
        <StatusChip s={r.status} />
      </div>
      {r.note && <p className="text-sm text-ink-secondary">“{r.note}”</p>}
      <ol className="list-decimal pl-5 text-sm space-y-1.5">
        {r.changes.map((c, i) => (
          <li key={i}>
            {c}
            {r.details?.[i]?.length > 0 && <WhoMoves groups={r.details[i]} open={r.status === 'pending' && admin} />}
          </li>
        ))}
      </ol>
      {r.problem && r.status === 'pending' && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{r.problem}{admin ? ' Reject it so the Head can send a new one.' : ''}</p>
      )}
      {r.decision_note && <p className="text-xs text-ink-secondary">Admin{r.decided_by ? ` (${r.decided_by})` : ''}: “{r.decision_note}”</p>}
      {r.status === 'pending' && admin && (
        <div className="flex flex-wrap items-end gap-2 pt-1">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (required to reject)"
            className="flex-1 min-w-[14rem] rounded-md border border-slate-300 px-2 py-1.5 text-sm" maxLength={1000} />
          <button type="button" disabled={busy || Boolean(r.problem)} onClick={() => onApprove(r, note)}
            className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
            <CheckCircle2 className="w-3.5 h-3.5" /> Approve and apply
          </button>
          <button type="button" disabled={busy || !note.trim()} onClick={() => onReject(r, note)}
            className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50">
            <XCircle className="w-3.5 h-3.5" /> Reject
          </button>
        </div>
      )}
      {r.status === 'pending' && !admin && onCancel && (
        <button type="button" disabled={busy} onClick={() => onCancel(r)} className="text-xs font-semibold text-ink-secondary hover:text-red-700">Cancel this request</button>
      )}
    </div>
  );
};

/** Admin: a new division, with its first team (or just the division's own unit). */
const DivisionBox = ({ onSave, onClose }) => {
  const [d, setD] = useState('');
  const code = d.trim().toUpperCase();
  return (
    <NameBox placeholder="First team (blank = direct unit)" onClose={onClose} ready={/^[A-Z0-9&]{1,12}$/.test(code)}
      onSave={(n) => onSave(code, n)}
      extra={<input value={d} onChange={(e) => setD(e.target.value)} maxLength={12} placeholder="Code, e.g. ONC" aria-label="Division code"
        className="rounded-md border border-slate-300 px-2 py-1 text-xs w-28 uppercase" />} />
  );
};

const OrgChangesPage = () => {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['org-changes-status'], queryFn: () => client.get('/api/org-changes/status').then((r) => r.data.data) });
  const isHead = Boolean(status.data?.is_head);
  const canEdit = Boolean(status.data?.can_edit) || isHead;
  const org = useQuery({ queryKey: ['org-changes-my-org'], queryFn: () => client.get('/api/org-changes/my-org').then((r) => r.data.data), enabled: canEdit });
  const [open, setOpen] = useState(null); // which name box is open: 'add:<div>', 'ren:<id>', 'div'
  const list = useQuery({ queryKey: ['org-changes-list'], queryFn: () => client.get('/api/org-changes').then((r) => r.data.data) });
  const refresh = () => ['org-changes-status', 'org-changes-my-org', 'org-changes-list'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));

  // Staged changes: { kind, ..., text } until sent.
  const [staged, setStaged] = useState([]);
  const [note, setNote] = useState('');
  const stage = (op, text) => setStaged((s) => [...s.filter((x) => x.key !== op.key), { ...op, text }]);
  // A new team, with a ref later changes can point at (made first when the request is applied).
  const stageTeam = (div, name, text) => {
    const ref = `new:${Math.random().toString(36).slice(2, 10)}`;
    stage({ key: `addteam-${div}-${name}`, kind: 'add_team', division: div, name, ref }, text);
  };
  // Unstaging a new team also unstages the changes that move people into it.
  const unstage = (item) => setStaged((x) => x.filter((y) => y.key !== item.key && !(item.ref && [y.to_channel_id, y.move_to_channel_id, y.channel_id].includes(item.ref))));

  const submit = useMutation({
    mutationFn: () => client.post('/api/org-changes', { note, changes: staged.map(({ key, text, ...op }) => op) }).then((r) => r.data.data),
    onSuccess: () => {
      setStaged([]); setNote(''); refresh();
      ['sales-structure', 'admin-users'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
      toast.success(isAdmin ? 'Applied. User Management is updated.' : 'Sent to Admin. Nothing changes until they approve.');
    },
    onError: (err) => toast.error(errText(err, 'Could not send the request.'), { duration: 9000 })
  });
  const act = (path, okMsg) => useMutation({
    mutationFn: ({ r, note: n }) => client.post(`/api/org-changes/${r.id}/${path}`, { note: n }).then((x) => x.data.data),
    onSuccess: () => { refresh(); toast.success(okMsg); },
    onError: (err) => toast.error(errText(err, 'That did not work.'), { duration: 10000 })
  });
  const approve = act('approve', 'Approved. The org in User Management is updated.');
  const reject = act('reject', 'Rejected. The Head is told why.');
  const cancel = act('cancel', 'Request cancelled.');
  const busy = approve.isPending || reject.isPending || cancel.isPending;

  const teams = org.data?.teams || [];
  const leadAccounts = org.data?.lead_accounts || [];
  // Every team lead row in the Head's teams (a move can go to any of them, including the head row).
  const allLeads = useMemo(() => teams.flatMap((c) => c.managers.map((m) => ({ ...m, team: c.name }))), [teams]);
  // Teams by division, in the order they come (User Management's order).
  const divisions = useMemo(() => {
    const map = new Map();
    for (const c of teams) { if (!map.has(c.division)) map.set(c.division, []); map.get(c.division).push(c); }
    return [...map.entries()].map(([div, list]) => ({ div, teams: list, unit: list.find(isUnit) || null }));
  }, [teams]);
  // Where people can go: every team, and the teams staged in this request (marked new).
  const targets = useMemo(() => [
    ...teams.map((t) => ({ id: t.id, name: t.name, division: t.division })),
    ...staged.filter((x) => x.kind === 'add_team').map((x) => ({ id: x.ref, name: x.name ? `${x.division} · ${x.name}` : x.division, division: x.division, isNew: true })),
  ], [teams, staged]);
  const tName = (t) => `${t.name}${t.isNew ? ' (new)' : ''}`;
  const removeDivision = (d, v) => {
    const to = targets.find((x) => String(x.id) === v);
    if (!to) return;
    const people = d.teams.reduce((n, c) => n + c.counts.territories, 0);
    stage({ key: `rmdiv-${d.div}`, kind: 'remove_division', division: d.div, move_to_channel_id: to.id },
      `Remove division ${d.div} (${d.teams.map((c) => c.name).join(', ')}); its ${people} ${people === 1 ? 'person' : 'people'} and their team leads move to ${tName(to)}`);
  };
  const removeTeam = (c, v) => {
    const unitOf = divisions.find((d) => d.div === c.division)?.unit;
    const leads = c.managers.filter((m) => !m.acts_as_head).length;
    const people = c.counts.territories;
    const what = `its ${leads} team ${leads === 1 ? 'lead' : 'leads'} and ${people} ${people === 1 ? 'person' : 'people'}`;
    if (v === 'div') {
      stage({ key: `rmteam-${c.id}`, kind: 'remove_team', channel_id: c.id, to_division: true },
        `Remove team ${c.name}; ${what} move directly under ${c.division}${unitOf ? '' : ' (new unit)'}`);
      return;
    }
    const to = targets.find((x) => String(x.id) === v);
    if (to) stage({ key: `rmteam-${c.id}`, kind: 'remove_team', channel_id: c.id, move_to_channel_id: to.id }, `Remove team ${c.name}; ${what} move to ${tName(to)}`);
  };

  const requests = list.data || [];
  const pending = requests.filter((r) => r.status === 'pending');
  const decided = requests.filter((r) => r.status !== 'pending');

  if (status.isLoading) return <p className="p-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>;

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-ink-primary flex items-center gap-2"><GitBranch className="w-6 h-6 text-getmeds-blue" />Org changes</h1>
        <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
          {isAdmin
            ? 'Changes Heads have asked for in their own teams: approving applies them in User Management at once. Below, every team: changes you stage here are applied when you press Apply.'
            : isHead ? 'The teams you head, as set in User Management. Add, rename or remove teams and move people; send the changes to Admin. Nothing changes until Admin approves.'
              : 'Only a Head (set as head of a team in User Management) can request org changes.'}
        </p>
      </div>

      {isAdmin && (
        <section className="space-y-3">
          <h2 className="text-sm font-bold uppercase tracking-wide text-ink-secondary">To review ({pending.length})</h2>
          {pending.length === 0 && <p className="text-sm text-ink-secondary">Nothing waiting.</p>}
          {pending.map((r) => (
            <RequestCard key={r.id} r={r} admin busy={busy}
              onApprove={(x, n) => approve.mutate({ r: x, note: n })} onReject={(x, n) => reject.mutate({ r: x, note: n })} />
          ))}
        </section>
      )}

      {canEdit && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold uppercase tracking-wide text-ink-secondary">{isAdmin ? 'Org' : 'My org'}</h2>
            {(open === 'div'
              ? <DivisionBox onClose={() => setOpen(null)} onSave={(d, n) => { stageTeam(d, n, n ? `New division ${d} with team ${d} · ${n}` : `New division ${d}`); setOpen(null); }} />
              : <button type="button" className={btn} onClick={() => setOpen('div')}><FolderPlus className="w-3.5 h-3.5" />New division</button>)}
          </div>
          {org.isLoading && <p className="text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading your teams…</p>}

          {staged.length > 0 && (
            <div className="rounded-xl border border-getmeds-blue/40 bg-sky-50/60 p-4 space-y-2 sticky top-2 z-10">
              <p className="text-sm font-semibold">Changes to send ({staged.length})</p>
              <ul className="space-y-1">
                {staged.map((s) => (
                  <li key={s.key} className="flex items-start justify-between gap-2 text-sm">
                    <span>{s.text}</span>
                    <button type="button" onClick={() => unstage(s)} aria-label="Remove this change" className="text-slate-400 hover:text-red-600"><X className="w-4 h-4" /></button>
                  </li>
                ))}
              </ul>
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={1000}
                placeholder={isAdmin ? 'Note (optional), kept with the change' : "Why (for Admin), e.g. STC joins RX directly from Monday"}
                className="w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm" />
              <div className="flex gap-2">
                <button type="button" disabled={submit.isPending} onClick={() => submit.mutate()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-getmeds-blue px-3.5 py-2 text-sm font-semibold text-white hover:bg-getmeds-blue-hover disabled:opacity-50">
                  {submit.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} {isAdmin ? 'Apply now' : 'Send to Admin for approval'}
                </button>
                <button type="button" onClick={() => setStaged([])} className="rounded-md border border-slate-200 px-3 py-2 text-sm font-semibold text-ink-secondary hover:bg-surface">Clear</button>
              </div>
            </div>
          )}

          {divisions.map((d) => (
            <div key={d.div} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <p className="text-sm font-bold text-ink-primary">{d.div} <span className="text-xs font-normal text-ink-secondary">· {d.teams.length} {d.teams.length === 1 ? 'team' : 'teams'}</span></p>
                {open === `add:${d.div}`
                  ? <NameBox placeholder={`New team in ${d.div}, e.g. Specialty`} onClose={() => setOpen(null)}
                      onSave={(n) => { stageTeam(d.div, n, `New team ${d.div} · ${n}${isAdmin ? '' : ', headed by you'}`); setOpen(null); }} />
                  : (
                    <span className="flex flex-wrap gap-1.5">
                      <button type="button" className={btn} onClick={() => setOpen(`add:${d.div}`)}><Plus className="w-3.5 h-3.5" />New team in {d.div}</button>
                      {!d.unit && (
                        <button type="button" className={btn} title={`A unit for people directly under ${d.div}'s Head, with no team`}
                          onClick={() => stageTeam(d.div, '', `New unit ${d.div} for people directly under the Head`)}>
                          <Users className="w-3.5 h-3.5" />Direct unit
                        </button>
                      )}
                      <select className={`${sel} text-red-700`} value="" aria-label={`Remove division ${d.div}`} onChange={(e) => removeDivision(d, e.target.value)}>
                        <option value="">Remove division…</option>
                        {targets.filter((x) => x.division !== d.div).map((x) => <option key={x.id} value={x.id}>…everyone goes to {tName(x)}</option>)}
                      </select>
                    </span>
                  )}
              </div>
          {d.teams.map((c) => (
            <div key={c.id} className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-100">
                <p className="font-semibold">{c.name}{isUnit(c) && <span className="ml-1.5 text-[11px] font-normal text-ink-secondary">(directly under the Head)</span>} <span className="text-xs font-normal text-ink-secondary">· Head: {c.head_name} · {c.counts.territories} {c.counts.territories === 1 ? 'person' : 'people'}</span></p>
                <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
                  {teamPart(c) && (open === `ren:${c.id}`
                    ? <NameBox initial={teamPart(c)} placeholder="Team name" onClose={() => setOpen(null)}
                        onSave={(n) => { stage({ key: `ren-${c.id}`, kind: 'rename_team', channel_id: c.id, name: n }, `Rename team ${c.name} to ${c.division} · ${n}`); setOpen(null); }} />
                    : <button type="button" className={btn} onClick={() => setOpen(`ren:${c.id}`)}><Pencil className="w-3 h-3" />Rename</button>)}
                  {teamPart(c) && divisions.length > 1 && (
                    <select className={sel} value="" aria-label={`Move ${c.name} to another division`}
                      onChange={(e) => { const v = e.target.value; if (v) stage({ key: `ren-${c.id}`, kind: 'rename_team', channel_id: c.id, division: v, name: teamPart(c) }, `Move team ${c.name} to ${v} as ${v} · ${teamPart(c)}`); }}>
                      <option value="">Move to division…</option>
                      {divisions.filter((x) => x.div !== c.division).map((x) => <option key={x.div} value={x.div}>{x.div}</option>)}
                    </select>
                  )}
                  <select className={`${sel} text-red-700`} value="" aria-label={`Remove team ${c.name}`} onChange={(e) => removeTeam(c, e.target.value)}>
                    <option value="">Remove team…</option>
                    {!isUnit(c) && <option value="div">…its people go directly under {c.division}</option>}
                    {targets.filter((x) => x.id !== c.id).map((x) => <option key={x.id} value={x.id}>…its people go to {tName(x)}</option>)}
                  </select>
                  <Plus className="w-3.5 h-3.5 text-getmeds-blue" />
                  <Plus className="w-3.5 h-3.5 text-getmeds-blue" />
                  <select className={sel} value="" aria-label={`Add a team lead to ${c.name}`}
                    onChange={(e) => {
                      const u = leadAccounts.find((x) => String(x.id) === e.target.value);
                      if (u) stage({ key: `add-${c.id}-${u.id}`, kind: 'add_lead', channel_id: c.id, user_id: u.id }, `Add ${u.name} as a team lead in ${c.name}`);
                    }}>
                    <option value="">Add a team lead…</option>
                    {leadAccounts.filter((u) => !c.managers.some((m) => m.user && m.user.id === u.id)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </span>
              </div>
              <div className="divide-y divide-slate-100">
                {c.managers.map((m) => {
                  const others = allLeads.filter((x) => x.id !== m.id);
                  const people = m.territories.length;
                  return (
                    <div key={m.id} className="px-4 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-semibold flex items-center gap-1.5">
                          <UserCog className="w-4 h-4 text-ink-secondary" />{leadLabel(m)}
                          <span className="text-[11px] font-normal text-ink-secondary">{m.acts_as_head ? 'Head' : 'Team lead'} · {people} {people === 1 ? 'person' : 'people'}</span>
                        </p>
                        {!m.acts_as_head && (
                          <span className="flex flex-wrap gap-2">
                            <select className={sel} value="" aria-label={`Change who leads ${m.name}'s team`}
                              onChange={(e) => {
                                const u = leadAccounts.find((x) => String(x.id) === e.target.value);
                                if (u) stage({ key: `lead-${m.id}`, kind: 'set_lead', manager_id: m.id, user_id: u.id }, `${u.name} leads ${m.name}'s team (was ${leadLabel(m)})`);
                              }}>
                              <option value="">Change team lead to…</option>
                              {leadAccounts.filter((u) => !m.user || u.id !== m.user.id).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                            </select>
                            {targets.length > 1 && (
                              <select className={sel} value="" aria-label={`Move ${m.name} to another team`}
                                onChange={(e) => {
                                  const to = targets.find((x) => String(x.id) === e.target.value);
                                  if (to) stage({ key: `mvlead-${m.id}`, kind: 'move_lead', manager_id: m.id, to_channel_id: to.id }, `Move team lead ${leadLabel(m)} and their ${people} ${people === 1 ? 'person' : 'people'} from ${c.name} to ${tName(to)}`);
                                }}>
                                <option value="">Move with their people to…</option>
                                {targets.filter((x) => x.id !== c.id).map((x) => <option key={x.id} value={x.id}>{tName(x)}</option>)}
                              </select>
                            )}
                            <select className={`${sel} text-red-700`} value="" aria-label={`Remove ${m.name}`}
                              onChange={(e) => {
                                const v = e.target.value;
                                if (v === 'none') stage({ key: `rm-${m.id}`, kind: 'remove_lead', manager_id: m.id }, `Remove team lead ${leadLabel(m)}`);
                                const to = others.find((x) => String(x.id) === v);
                                if (to) stage({ key: `rm-${m.id}`, kind: 'remove_lead', manager_id: m.id, move_to: to.id }, `Remove team lead ${leadLabel(m)}; their ${people} people move to ${leadLabel(to)}`);
                              }}>
                              <option value="">Remove team lead…</option>
                              {people === 0 ? <option value="none">Remove (nobody under them)</option>
                                : others.map((x) => <option key={x.id} value={x.id}>…people go to {leadLabel(x)}{x.team !== c.name ? ` (${x.team})` : ''}</option>)}
                            </select>
                          </span>
                        )}
                      </div>
                      {people > 0 && (
                        <ul className="mt-2 space-y-1 pl-6">
                          {m.territories.map((t) => {
                            const names = t.accounts.map((a) => a.name).join(', ') || (t.status === 'vacant' ? `${t.person_label || t.zoho_salesperson} (vacant)` : t.person_label || t.zoho_salesperson);
                            const st = staged.find((s) => s.key === `mv-${t.id}`);
                            return (
                              <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                                <span>
                                  {names} <span className="font-mono text-[11px] text-ink-secondary">{t.zoho_salesperson}</span>
                                  {st && <span className="ml-2 inline-flex items-center gap-1 text-[11px] font-semibold text-getmeds-blue"><ArrowRight className="w-3 h-3" />staged</span>}
                                </span>
                                <select className={sel} value="" aria-label={`Move ${names}`}
                                  onChange={(e) => {
                                    const to = others.find((x) => String(x.id) === e.target.value);
                                    if (to) stage({ key: `mv-${t.id}`, kind: 'move_person', territory_id: t.id, to_manager_id: to.id }, `Move ${names} (${t.zoho_salesperson}) from ${leadLabel(m)} to ${leadLabel(to)}`);
                                  }}>
                                  <option value="">Move to…</option>
                                  {others.map((x) => <option key={x.id} value={x.id}>{leadLabel(x)}{x.team !== c.name ? ` (${x.team})` : ''}</option>)}
                                </select>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
            </div>
          ))}
        </section>
      )}

      {(canEdit || decided.length > 0 || (!isAdmin && pending.length > 0)) && (
        <section className="space-y-3">
          <h2 className="text-sm font-bold uppercase tracking-wide text-ink-secondary">{isAdmin ? 'Decided' : 'My requests'}</h2>
          {(isAdmin ? decided : requests).length === 0 && <p className="text-sm text-ink-secondary">None yet.</p>}
          {(isAdmin ? decided : requests).map((r) => (
            <RequestCard key={r.id} r={r} admin={false} busy={busy} onCancel={isAdmin ? null : (x) => cancel.mutate({ r: x })} />
          ))}
        </section>
      )}
    </div>
  );
};

export default OrgChangesPage;
