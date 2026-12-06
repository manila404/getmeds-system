import React, { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { GitBranch, Loader2, Plus, Send, X, CheckCircle2, XCircle, Clock, Ban, UserCog, ArrowRight } from 'lucide-react';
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

const StatusChip = ({ s }) => {
  const x = STATUS[s] || STATUS.pending;
  return <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${x.cls}`}><x.Icon className="w-3 h-3" />{x.label}</span>;
};

const RequestCard = ({ r, admin, onCancel, onApprove, onReject, busy }) => {
  const [note, setNote] = useState('');
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm"><span className="font-semibold">#{r.id}</span> · {r.requester.name} <span className="text-ink-secondary">· {fmt(r.created_at)}</span></p>
        <StatusChip s={r.status} />
      </div>
      {r.note && <p className="text-sm text-ink-secondary">“{r.note}”</p>}
      <ol className="list-decimal pl-5 text-sm space-y-0.5">{r.changes.map((c, i) => <li key={i}>{c}</li>)}</ol>
      {r.decision_note && <p className="text-xs text-ink-secondary">Admin{r.decided_by ? ` (${r.decided_by})` : ''}: “{r.decision_note}”</p>}
      {r.status === 'pending' && admin && (
        <div className="flex flex-wrap items-end gap-2 pt-1">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (required to reject)"
            className="flex-1 min-w-[14rem] rounded-md border border-slate-300 px-2 py-1.5 text-sm" maxLength={1000} />
          <button type="button" disabled={busy} onClick={() => onApprove(r, note)}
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

const OrgChangesPage = () => {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['org-changes-status'], queryFn: () => client.get('/api/org-changes/status').then((r) => r.data.data) });
  const isHead = Boolean(status.data?.is_head);
  const org = useQuery({ queryKey: ['org-changes-my-org'], queryFn: () => client.get('/api/org-changes/my-org').then((r) => r.data.data), enabled: isHead });
  const list = useQuery({ queryKey: ['org-changes-list'], queryFn: () => client.get('/api/org-changes').then((r) => r.data.data) });
  const refresh = () => ['org-changes-status', 'org-changes-my-org', 'org-changes-list'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));

  // Staged changes: { kind, ..., text } until sent.
  const [staged, setStaged] = useState([]);
  const [note, setNote] = useState('');
  const stage = (op, text) => setStaged((s) => [...s.filter((x) => x.key !== op.key), { ...op, text }]);

  const submit = useMutation({
    mutationFn: () => client.post('/api/org-changes', { note, changes: staged.map(({ key, text, ...op }) => op) }).then((r) => r.data.data),
    onSuccess: () => { setStaged([]); setNote(''); refresh(); toast.success('Sent to Admin. Nothing changes until they approve.'); },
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

  const requests = list.data || [];
  const pending = requests.filter((r) => r.status === 'pending');
  const decided = requests.filter((r) => r.status !== 'pending');

  if (status.isLoading) return <p className="p-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>;

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-ink-primary flex items-center gap-2"><GitBranch className="w-6 h-6 text-getmeds-blue" />Org changes</h1>
        <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
          {isHead
            ? 'The teams you head, as set in User Management. Stage the moves you know about and send them to Admin; nothing changes until Admin approves.'
            : isAdmin ? 'Changes Heads have asked for in their own teams. Approving applies them in User Management at once.'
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

      {isHead && (
        <section className="space-y-3">
          <h2 className="text-sm font-bold uppercase tracking-wide text-ink-secondary">My org</h2>
          {org.isLoading && <p className="text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading your teams…</p>}

          {staged.length > 0 && (
            <div className="rounded-xl border border-getmeds-blue/40 bg-sky-50/60 p-4 space-y-2 sticky top-2 z-10">
              <p className="text-sm font-semibold">Changes to send ({staged.length})</p>
              <ul className="space-y-1">
                {staged.map((s) => (
                  <li key={s.key} className="flex items-start justify-between gap-2 text-sm">
                    <span>{s.text}</span>
                    <button type="button" onClick={() => setStaged((x) => x.filter((y) => y.key !== s.key))} aria-label="Remove this change" className="text-slate-400 hover:text-red-600"><X className="w-4 h-4" /></button>
                  </li>
                ))}
              </ul>
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={1000}
                placeholder="Why (for Admin), e.g. Rubelyn moves to Claire's team from Monday"
                className="w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm" />
              <div className="flex gap-2">
                <button type="button" disabled={submit.isPending} onClick={() => submit.mutate()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-getmeds-blue px-3.5 py-2 text-sm font-semibold text-white hover:bg-getmeds-blue-hover disabled:opacity-50">
                  {submit.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} Send to Admin for approval
                </button>
                <button type="button" onClick={() => setStaged([])} className="rounded-md border border-slate-200 px-3 py-2 text-sm font-semibold text-ink-secondary hover:bg-surface">Clear</button>
              </div>
            </div>
          )}

          {teams.map((c) => (
            <div key={c.id} className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-100">
                <p className="font-semibold">{c.name} <span className="text-xs font-normal text-ink-secondary">· Head: {c.head_name}</span></p>
                <span className="inline-flex items-center gap-1.5 text-xs">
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
        </section>
      )}

      {(isHead || decided.length > 0 || (!isAdmin && pending.length > 0)) && (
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
