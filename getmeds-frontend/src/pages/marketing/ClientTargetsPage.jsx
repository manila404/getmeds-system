import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Loader2, Search } from 'lucide-react';
import client from '../../api/client';
import { peso, errText } from './maShared';
import { TargetChip, CyclePill, CYCLE_STATUS } from './TargetClients';

/**
 * Client targets (Dec 7, 2026): every tagged client of the Marketing Activities this person can see,
 * each against its own target and commitment date. Lets the Team Lead and Head see which clients
 * (and whose requests) return the funds, before funding them again.
 * Backend: GET /api/marketing/client-targets (services/maClientTargets.js).
 */
const FILTERS = [
  ['', 'All'], ['in_progress', 'In progress'], ['missed', 'Missed'], ['reached', 'Reached'], ['not_released', 'Not released'], ['attention', 'Needs fixing']
];
const fmtDate = (d) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');

const ClientTargetsPage = () => {
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [team, setTeam] = useState('');
  const query = useQuery({
    queryKey: ['marketing', 'client-targets'],
    queryFn: () => client.get('/api/marketing/client-targets').then((r) => r.data?.data?.rows || []),
    staleTime: 30_000
  });
  const all = query.data || [];
  const counts = useMemo(() => {
    const c = {};
    for (const r of all) c[r.status] = (c[r.status] || 0) + 1;
    c.attention = (c.not_linked || 0) + (c.no_commitment || 0);
    return c;
  }, [all]);
  // Dec 7, 2026: by the requester's division / team (as placed in the sales structure today).
  const teamKey = (r) => (r.division ? `${r.division}${r.team && r.team !== r.division ? ` · ${r.team}` : ''}` : 'Not placed');
  const teams = useMemo(() => [...new Set(all.map(teamKey))].sort(), [all]);
  const rows = all.filter((r) => {
    if (team && teamKey(r) !== team) return false;
    if (status === 'attention' ? !['not_linked', 'no_commitment'].includes(r.status) : status && r.status !== status) return false;
    if (!q.trim()) return true;
    const s = q.trim().toLowerCase();
    return [r.name, r.number, r.requester, r.title, r.department, teamKey(r)].some((v) => String(v || '').toLowerCase().includes(s));
  });
  const totals = rows.reduce((t, r) => ({ target: t.target + Number(r.target_amount || 0), counted: t.counted + Number(r.counted || 0) }), { target: 0, counted: 0 });

  return (
    <div className="max-w-6xl mx-auto px-4 py-6">
      <Link to="/marketing" className="inline-flex items-center gap-1 text-xs font-semibold text-ink-secondary hover:text-ink-primary"><ArrowLeft className="w-3.5 h-3.5" /> Marketing Activities</Link>
      <h1 className="text-2xl font-semibold text-ink-primary mt-1">Client targets</h1>
      <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
        Each tagged client against the amount and commitment date its MedRep committed to. Sales are the client&apos;s Zoho invoices,
        less credit notes (VAT included), from the day Finance released the fund to the commitment date. Each invoice is tied to one MKTG
        by its Reference# (SO / GM order), in date order until the target is reached; later invoices go to the client&apos;s next MKTG.
        A client counts only up to its own target, so one big buyer doesn&apos;t cover the others. A client is ready for another fund once
        it reaches its target.
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {FILTERS.map(([k, label]) => (
          <button key={k || 'all'} type="button" onClick={() => setStatus(k)}
            className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${status === k ? 'bg-getmeds-blue text-white border-getmeds-blue' : 'border-slate-300 text-ink-secondary bg-white'}`}>
            {label}{k ? ` (${counts[k] || 0})` : ` (${all.length})`}
          </button>
        ))}
        <select value={team} onChange={(e) => setTeam(e.target.value)} aria-label="Team"
          className="ml-auto rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm">
          <option value="">All teams</option>
          {teams.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <label className="relative">
          <Search className="w-4 h-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Client, MKTG, MedRep…"
            className="w-64 rounded-md border border-slate-300 bg-white pl-8 pr-2 py-1.5 text-sm" />
        </label>
      </div>

      {query.isLoading ? (
        <p className="mt-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</p>
      ) : query.isError ? (
        <p className="mt-6 text-sm text-red-700">{errText(query.error, 'Could not load the client targets.')}</p>
      ) : !rows.length ? (
        <p className="mt-6 text-sm text-ink-secondary">No tagged clients{status ? ` ${(CYCLE_STATUS[status] || ['needing attention'])[0].toLowerCase()}` : ''}.</p>
      ) : (
        <>
          <p className="mt-4 text-xs text-ink-secondary">{rows.length} client cycle{rows.length === 1 ? '' : 's'} · {peso(totals.counted)} of {peso(totals.target)} counted</p>
          <div className="mt-2 overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-ink-secondary">
                <tr>
                  <th className="px-3 py-2">Client</th><th className="px-3 py-2">MKTG / MedRep</th><th className="px-3 py-2">Team</th>
                  <th className="px-3 py-2 text-right">Target</th><th className="px-3 py-2 text-right">Sales</th>
                  <th className="px-3 py-2">Commitment</th><th className="px-3 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <tr key={`${r.ma_id}-${r.customer_id}`} className="align-top">
                    <td className="px-3 py-2.5 max-w-[260px]"><TargetChip t={r} /></td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Link to={`/marketing/${r.ma_id}`} className="font-semibold text-getmeds-blue hover:underline">{r.number}</Link>
                      <div className="text-xs text-ink-secondary">{r.requester}</div>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap text-xs">{teamKey(r)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">{r.target_amount ? peso(r.target_amount) : '—'}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                      {r.achieved != null ? (
                        <>
                          {peso(r.achieved)}
                          <div className="text-xs text-ink-secondary">{r.pct}%</div>
                          {Number(r.by_others) > 0 && <div className="text-[11px] text-ink-secondary" title="Orders under other MedReps' Zoho names in the window still count">{peso(r.by_others)} by other reps</div>}
                        </>
                      ) : '—'}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {fmtDate(r.commitment_date)}
                      {r.status === 'in_progress' && <div className="text-xs text-ink-secondary">{r.days_left} day{r.days_left === 1 ? '' : 's'} left</div>}
                    </td>
                    <td className="px-3 py-2.5"><CyclePill status={r.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
};

export default ClientTargetsPage;
