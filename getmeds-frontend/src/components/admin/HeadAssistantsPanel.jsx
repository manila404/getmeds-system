import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { UserCheck, X, ChevronDown, Loader2 } from 'lucide-react';
import client from '../../api/client';
import { roleLabel } from '../../constants/roles';

/**
 * Head assistants (Dec 7, 2026), on User Management: who acts for each Head (Kate Cagoyong for
 * Javed). Always on until removed here. An assistant sees the Head's org and KPIs, decides MKTG
 * steps waiting on the Head (recorded "Kate for Javed", the Head is told) and sends org change
 * requests for the Head's teams. backend services/headAssistantService.js.
 */
const HeadAssistantsPanel = () => {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ['head-assistants'], queryFn: () => client.get('/api/admin/head-assistants').then((r) => r.data.data) });
  const save = useMutation({
    mutationFn: ({ headId, ids }) => client.put(`/api/admin/head-assistants/${headId}`, { assistant_ids: ids }).then((r) => r.data.data),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['head-assistants'] }); toast.success('Saved. It applies at once.'); },
    onError: (err) => toast.error(err?.response?.data?.error?.message || 'Could not save.')
  });
  const heads = q.data?.heads || [];
  const candidates = q.data?.candidates || [];
  const count = heads.reduce((n, h) => n + h.assistants.length, 0);

  return (
    <section className="mb-4 rounded-xl border border-slate-200 bg-white">
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left">
        <span className="flex items-center gap-2 text-sm font-semibold text-ink-primary">
          <UserCheck className="w-4 h-4 text-getmeds-blue" /> Head assistants
          <span className="text-xs font-normal text-ink-secondary">{q.isLoading ? '' : `${count} set · who acts for a Head (approvals, org requests, sees their org)`}</span>
        </span>
        <ChevronDown className={`w-4 h-4 text-ink-secondary transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="border-t border-slate-100 px-4 py-3 space-y-3">
          <p className="text-xs text-ink-secondary max-w-3xl">
            An assistant acts for the Head until removed: they see the Head&apos;s teams, people and KPIs, decide Marketing Activity
            approvals waiting on the Head (shown as &quot;Kate Cagoyong for Javed&quot;; the Head is told) and send org change requests for the
            Head&apos;s teams, which Admin still approves. Orders are approved by Management, not Heads, so this does not change order approval.
          </p>
          {q.isLoading && <p className="text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>}
          {q.data && !q.data.ready && <p className="text-sm text-amber-700">Being set up on the server; try again in a minute.</p>}
          {heads.length === 0 && q.data?.ready && <p className="text-sm text-ink-secondary">No Head is linked to an account yet (User Management, team header).</p>}
          <div className="divide-y divide-slate-100">
            {heads.map((h) => {
              const ids = h.assistants.map((a) => a.id);
              const options = candidates.filter((c) => c.id !== h.id && !ids.includes(c.id));
              return (
                <div key={h.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-ink-primary">{h.name}</p>
                    <p className="text-xs text-ink-secondary truncate">Head of {h.teams.join(', ') || '—'}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {h.assistants.map((a) => (
                      <span key={a.id} className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 pl-2.5 pr-1 py-0.5 text-xs font-medium text-sky-900">
                        {a.name}
                        <button type="button" disabled={save.isPending} aria-label={`Remove ${a.name} as ${h.name}'s assistant`}
                          onClick={() => save.mutate({ headId: h.id, ids: ids.filter((x) => x !== a.id) })}
                          className="rounded-full p-0.5 hover:bg-black/10"><X className="w-3 h-3" /></button>
                      </span>
                    ))}
                    <select value="" disabled={save.isPending} aria-label={`Add an assistant for ${h.name}`}
                      onChange={(e) => { const v = Number(e.target.value); if (v) save.mutate({ headId: h.id, ids: [...ids, v] }); }}
                      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs">
                      <option value="">Add assistant…</option>
                      {options.map((c) => <option key={c.id} value={c.id}>{c.name} ({roleLabel(c.role)})</option>)}
                    </select>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};

export default HeadAssistantsPanel;
