import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Loader2, Search, Users, CheckCircle2, Wallet, AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react';
import ClientTargetDrawer from './ClientTargetDrawer';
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
  ['', 'All'], ['in_progress', 'In progress'], ['grace', 'In grace'], ['missed', 'Missed'], ['reached', 'Reached'], ['not_released', 'Not released'], ['attention', 'Needs fixing']
];
/**
 * Dec 7, 2026: the dashboard above the list. Status colours are each shown with their name and
 * count (never colour alone); one hue for money progress; every figure is clickable to filter.
 */
const STATUS_ORDER = [
  ['reached', 'Reached', 'bg-emerald-500'],
  ['in_progress', 'In progress', 'bg-sky-500'],
  ['grace', 'In grace period', 'bg-orange-400'],
  ['missed', 'Missed', 'bg-red-500'],
  ['not_released', 'Fund not released', 'bg-slate-300'],
  ['attention', 'Needs fixing', 'bg-amber-400']
];
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
const pesoShort = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e6) return `₱${(v / 1e6).toFixed(v >= 1e7 ? 1 : 2)}M`;
  if (v >= 1e3) return `₱${(v / 1e3).toFixed(v >= 1e5 ? 0 : 1)}K`;
  return peso(v);
};

const Tile = ({ icon: Icon, label, value, sub, tone = 'text-getmeds-blue bg-sky-50', children, onClick, active }) => (
  <button type="button" onClick={onClick} disabled={!onClick}
    className={`text-left rounded-xl border bg-white p-4 transition-colors ${active ? 'border-getmeds-blue ring-1 ring-getmeds-blue' : 'border-slate-200'} ${onClick ? 'hover:border-slate-300' : 'cursor-default'}`}>
    <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-ink-secondary">
      <span className={`rounded-md p-1 ${tone}`}><Icon className="w-3.5 h-3.5" /></span>{label}
    </span>
    <span className="mt-2 block text-2xl font-bold text-ink-primary tabular-nums">{value}</span>
    {sub && <span className="mt-0.5 block text-xs text-ink-secondary">{sub}</span>}
    {children}
  </button>
);

const Dashboard = ({ rows, counts, onStatus, status, onTeam, teamKey }) => {
  const tracked = rows.length;
  const released = rows.filter((r) => ['reached', 'in_progress', 'grace', 'missed', 'not_linked'].includes(r.status));
  const target = released.reduce((a, r) => a + Number(r.target_amount || 0), 0);
  const counted = released.reduce((a, r) => a + Number(r.counted || 0), 0);
  const mktgs = new Set(rows.map((r) => r.ma_id)).size;
  const attention = (counts.missed || 0) + (counts.attention || 0);
  const segs = STATUS_ORDER.map(([k, label, cls]) => ({ k, label, cls, n: counts[k] || 0 })).filter((x) => x.n > 0);

  const byTeam = useMemo(() => {
    const m = new Map();
    for (const r of rows) {
      const k = teamKey(r);
      const x = m.get(k) || { team: k, cycles: 0, reached: 0, missed: 0, target: 0, counted: 0 };
      x.cycles += 1;
      if (r.status === 'reached') x.reached += 1;
      if (r.status === 'missed') x.missed += 1;
      if (['reached', 'in_progress', 'grace', 'missed', 'not_linked'].includes(r.status)) { x.target += Number(r.target_amount || 0); x.counted += Number(r.counted || 0); }
      m.set(k, x);
    }
    return [...m.values()].sort((a, b) => b.target - a.target || b.cycles - a.cycles);
  }, [rows, teamKey]);

  const watch = rows
    .filter((r) => r.status === 'missed' || r.status === 'grace' || (r.status === 'in_progress' && r.days_left != null && r.days_left <= 30))
    .sort((a, b) => (a.status === b.status ? String(a.commitment_date).localeCompare(String(b.commitment_date)) : a.status === 'missed' ? -1 : 1))
    .slice(0, 6);

  return (
    <div className="mt-5 space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Tile icon={Users} label="Clients tracked" value={tracked} sub={`on ${mktgs} MKTG${mktgs === 1 ? '' : 's'}`} onClick={() => onStatus('')} active={status === ''} />
        <Tile icon={CheckCircle2} label="Reached" tone="text-emerald-700 bg-emerald-50" value={counts.reached || 0}
          sub={released.length ? `${pct(counts.reached || 0, released.length)}% of ${released.length} released` : 'none released yet'}
          onClick={() => onStatus('reached')} active={status === 'reached'} />
        <Tile icon={Wallet} label="Return counted" value={pesoShort(counted)} sub={target ? `of ${peso(target)} committed (released funds)` : 'counts after Finance releases a fund'}>
          {target > 0 && (
            <span className="mt-2 block h-1.5 rounded-full bg-slate-100 overflow-hidden" title={`${peso(counted)} of ${peso(target)} (${pct(counted, target)}%)`}>
              <span className="block h-full bg-getmeds-blue rounded-full" style={{ width: `${Math.min(100, pct(counted, target))}%` }} />
            </span>
          )}
        </Tile>
        <Tile icon={AlertTriangle} label="Needs attention" tone="text-amber-800 bg-amber-50" value={attention}
          sub={`${counts.missed || 0} missed · ${counts.attention || 0} needs fixing`}
          onClick={() => onStatus(counts.missed ? 'missed' : 'attention')} active={status === 'missed' || status === 'attention'} />
      </div>

      {tracked > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">Where the clients stand</p>
          <div className="mt-2 flex h-3 w-full gap-[2px] overflow-hidden rounded-full" role="img"
            aria-label={segs.map((x) => `${x.label}: ${x.n}`).join(', ')}>
            {segs.map((x) => (
              <button key={x.k} type="button" onClick={() => onStatus(x.k)} title={`${x.label}: ${x.n} of ${tracked}`}
                className={`${x.cls} h-full first:rounded-l-full last:rounded-r-full hover:opacity-80`} style={{ width: `${(x.n / tracked) * 100}%` }} />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {STATUS_ORDER.map(([k, label, cls]) => (
              <button key={k} type="button" onClick={() => onStatus(k)}
                className={`inline-flex items-center gap-1.5 text-xs ${status === k ? 'font-semibold text-ink-primary' : 'text-ink-secondary hover:text-ink-primary'}`}>
                <span className={`h-2.5 w-2.5 rounded-sm ${cls}`} aria-hidden="true" />{label} <span className="tabular-nums font-semibold text-ink-primary">{counts[k] || 0}</span>
              </button>
            ))}
          </div>
          {(counts.attention || 0) > 0 && (
            <p className="mt-2 text-xs text-amber-900">
              {counts.attention} client{counts.attention === 1 ? ' has' : 's have'} no amount yet (tagged before per-client targets). The MedRep fills it in with
              <span className="font-semibold"> Edit tags</span> on the MKTG, or the approver returns the form.
            </p>
          )}
        </div>
      )}

      {tracked > 0 && (
        <div className="grid lg:grid-cols-5 gap-4">
          <div className="lg:col-span-3 rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">By team</p>
            <p className="text-[11px] text-ink-secondary">Return counted against what was committed on released funds. Click a team to filter.</p>
            <ul className="mt-3 space-y-2.5">
              {byTeam.map((x) => (
                <li key={x.team}>
                  <button type="button" onClick={() => onTeam(x.team)} className="w-full text-left group" title={`${x.team}: ${peso(x.counted)} of ${peso(x.target)}`}>
                    <span className="flex items-baseline justify-between gap-2 text-sm">
                      <span className="font-semibold text-ink-primary group-hover:text-getmeds-blue truncate">{x.team}</span>
                      <span className="shrink-0 text-xs text-ink-secondary tabular-nums">
                        {x.reached} of {x.cycles} reached{x.missed ? ` · ${x.missed} missed` : ''} · {x.target ? `${pct(x.counted, x.target)}%` : 'not released'}
                      </span>
                    </span>
                    <span className="mt-1 block h-2 rounded-full bg-slate-100 overflow-hidden">
                      <span className="block h-full rounded-full bg-getmeds-blue" style={{ width: `${x.target ? Math.min(100, pct(x.counted, x.target)) : 0}%` }} />
                    </span>
                    <span className="mt-0.5 block text-[11px] text-ink-secondary tabular-nums">{peso(x.counted)} of {peso(x.target)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <div className="lg:col-span-2 rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-ink-secondary">To watch</p>
            <p className="text-[11px] text-ink-secondary">Missed, and due within 30 days.</p>
            {watch.length ? (
              <ul className="mt-3 divide-y divide-slate-100">
                {watch.map((r) => (
                  <li key={`${r.ma_id}-${r.customer_id}`} className="py-2">
                    <Link to={`/marketing/${r.ma_id}`} className="block group">
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-ink-primary group-hover:text-getmeds-blue">{r.name}</span>
                        <CyclePill status={r.status} />
                      </span>
                      <span className="block text-[11px] text-ink-secondary tabular-nums">
                        {r.number} · {r.requester} · {peso(r.achieved || 0)} of {peso(r.target_amount)} ·{' '}
                        {r.status === 'missed' ? `missed ${fmtDate(r.window_end || r.commitment_date)}` : r.status === 'grace' ? `grace: ${r.days_left} day${r.days_left === 1 ? '' : 's'} left` : `${r.days_left} day${r.days_left === 1 ? '' : 's'} left`}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : <p className="mt-3 text-sm text-ink-secondary">Nothing missed or due soon.</p>}
          </div>
        </div>
      )}
    </div>
  );
};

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
  const [howOpen, setHowOpen] = useState(false);
  // The dashboard follows the team picked, not the status or search (those narrow the list only).
  const teamRows = team ? all.filter((r) => teamKey(r) === team) : all;
  const teamCounts = useMemo(() => {
    const c = {};
    for (const r of teamRows) c[r.status] = (c[r.status] || 0) + 1;
    c.attention = (c.not_linked || 0) + (c.no_commitment || 0);
    return c;
  }, [teamRows]);
  const totals = rows.reduce((t, r) => ({ target: t.target + Number(r.target_amount || 0), counted: t.counted + Number(r.counted || 0) }), { target: 0, counted: 0 });

  // Dec 11, 2026: group the list (by MedRep, client, MKTG or commitment month) with totals per group,
  // folded by default when grouped, and a side panel for one row.
  const [groupBy, setGroupBy] = useState('');
  const [openGroups, setOpenGroups] = useState(() => new Set());
  const [selected, setSelected] = useState(null);
  const groups = useMemo(() => {
    if (!groupBy) return [{ key: '', label: '', rows }];
    const keyOf = {
      medrep: (r) => [r.requester || 'No MedRep', r.requester || 'No MedRep'],
      client: (r) => [String(r.customer_id), r.name],
      mktg: (r) => [String(r.ma_id), `${r.number} · ${r.title || ''}`],
      month: (r) => {
        const d = r.commitment_date;
        return d ? [d.slice(0, 7), new Date(`${d}T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' })] : ['~', 'No commitment date'];
      }
    }[groupBy];
    const m = new Map();
    for (const r of rows) {
      const [k, label] = keyOf(r);
      if (!m.has(k)) m.set(k, { key: k, label, rows: [] });
      m.get(k).rows.push(r);
    }
    const list = [...m.values()];
    return groupBy === 'month' ? list.sort((a, b) => a.key.localeCompare(b.key)) : list.sort((a, b) => a.label.localeCompare(b.label));
  }, [rows, groupBy]);
  const toggleGroup = (k) => setOpenGroups((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const sumOf = (list) => list.reduce((t, r) => ({
    target: t.target + Number(r.target_amount || 0), counted: t.counted + Number(r.counted || 0),
    reached: t.reached + (r.status === 'reached' ? 1 : 0), missed: t.missed + (r.status === 'missed' ? 1 : 0)
  }), { target: 0, counted: 0, reached: 0, missed: 0 });

  return (
    <div className="max-w-6xl mx-auto px-4 py-6">
      <Link to="/marketing" className="inline-flex items-center gap-1 text-xs font-semibold text-ink-secondary hover:text-ink-primary"><ArrowLeft className="w-3.5 h-3.5" /> Marketing Activities</Link>
      <h1 className="text-2xl font-semibold text-ink-primary mt-1">Client targets</h1>
      <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
        Is each funded client paying back what its MedRep committed to? Every client counts up to its own target, so one big buyer
        doesn&apos;t hide the others.{' '}
        <button type="button" onClick={() => setHowOpen((v) => !v)} className="inline-flex items-center gap-0.5 font-semibold text-getmeds-blue hover:text-getmeds-blue-dark">
          How it&apos;s counted <ChevronDown className={`w-3.5 h-3.5 transition-transform ${howOpen ? 'rotate-180' : ''}`} />
        </button>
      </p>
      {howOpen && (
      <p className="text-xs text-ink-secondary mt-2 max-w-3xl rounded-lg bg-slate-50 border border-slate-200 p-3">
        Each tagged client against the amount and commitment date its MedRep committed to. Sales are the client&apos;s Zoho invoices,
        less credit notes (VAT included), from the day Finance released the fund to the commitment date. Invoices are matched by their
        Reference# (SO / GM order) and counted in date order. When a client is on several MKTGs at once, the one released first fills
        first, and the balance of the invoice that filled it goes on to the next, so overlapping MKTGs reach their goals together.
        A client counts only up to its own target, so one big buyer doesn&apos;t cover the others. A client is ready for another fund once
        it reaches its target.
      </p>
      )}

      {!query.isLoading && !query.isError && (
        <Dashboard rows={teamRows} counts={teamCounts} status={status} onStatus={setStatus} onTeam={setTeam} teamKey={teamKey} />
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {/* Dec 11, 2026: one dropdown instead of a row of pills (with its count each). */}
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status"
          className={`rounded-md border bg-white px-2 py-1.5 text-sm ${status ? 'border-getmeds-blue text-getmeds-blue font-semibold' : 'border-slate-300'}`}>
          {FILTERS.map(([k, label]) => (
            <option key={k || 'all'} value={k}>{k ? `${label} (${counts[k] || 0})` : `All statuses (${all.length})`}</option>
          ))}
        </select>
        <select value={team} onChange={(e) => setTeam(e.target.value)} aria-label="Team"
          className={`rounded-md border bg-white px-2 py-1.5 text-sm ${team ? 'border-getmeds-blue text-getmeds-blue font-semibold' : 'border-slate-300'}`}>
          <option value="">All teams</option>
          {teams.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <select value={groupBy} onChange={(e) => { setGroupBy(e.target.value); setOpenGroups(new Set()); }} aria-label="Group by"
          className={`rounded-md border bg-white px-2 py-1.5 text-sm ${groupBy ? 'border-getmeds-blue text-getmeds-blue font-semibold' : 'border-slate-300'}`}>
          <option value="">No grouping</option>
          <option value="medrep">Group by MedRep</option>
          <option value="client">Group by client</option>
          <option value="mktg">Group by MKTG</option>
          <option value="month">Group by commitment month</option>
        </select>
        <label className="relative ml-auto">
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
          <p className="mt-4 text-xs text-ink-secondary">
            {rows.length} client cycle{rows.length === 1 ? '' : 's'} · {peso(totals.counted)} of {peso(totals.target)} counted · click a row for its details
            {groupBy && groups.length > 1 && (
              <>
                {' · '}
                <button type="button" className="font-semibold text-getmeds-blue hover:underline" onClick={() => setOpenGroups(new Set(groups.map((g) => g.key)))}>open all</button>
                {' / '}
                <button type="button" className="font-semibold text-getmeds-blue hover:underline" onClick={() => setOpenGroups(new Set())}>fold all</button>
              </>
            )}
          </p>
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
                {groups.map((g) => {
                  const open = !groupBy || openGroups.has(g.key);
                  const sum = groupBy ? sumOf(g.rows) : null;
                  return (
                    <React.Fragment key={g.key || 'all'}>
                      {groupBy && (
                        <tr className="bg-slate-50 hover:bg-slate-100 cursor-pointer" onClick={() => toggleGroup(g.key)}>
                          <td colSpan={7} className="px-3 py-2">
                            <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                              <span className="inline-flex items-center gap-1 font-semibold text-ink-primary">
                                {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}{g.label}
                              </span>
                              <span className="text-xs text-ink-secondary tabular-nums">
                                {g.rows.length} client cycle{g.rows.length === 1 ? '' : 's'} · {sum.reached} reached{sum.missed ? ` · ${sum.missed} missed` : ''} · {peso(sum.counted)} of {peso(sum.target)}{sum.target ? ` (${Math.round((sum.counted / sum.target) * 100)}%)` : ''}
                              </span>
                            </span>
                          </td>
                        </tr>
                      )}
                      {open && g.rows.map((r) => (
                  <tr key={`${r.ma_id}-${r.customer_id}`} className="align-top cursor-pointer hover:bg-sky-50/60" onClick={() => setSelected(r)}
                    tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') setSelected(r); }} aria-label={`Details for ${r.name} on ${r.number}`}>
                    <td className="px-3 py-2.5 max-w-[260px]"><TargetChip t={r} /></td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Link to={`/marketing/${r.ma_id}`} onClick={(e) => e.stopPropagation()} className="font-semibold text-getmeds-blue hover:underline">{r.number}</Link>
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
                      {r.status === 'grace' && <div className="text-xs text-amber-900">grace until {fmtDate(r.window_end)}</div>}
                    </td>
                    <td className="px-3 py-2.5"><CyclePill status={r.status} /></td>
                  </tr>
                      ))}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      {selected && <ClientTargetDrawer row={selected} teamLabel={teamKey(selected)} onClose={() => setSelected(null)} />}
    </div>
  );
};

export default ClientTargetsPage;
