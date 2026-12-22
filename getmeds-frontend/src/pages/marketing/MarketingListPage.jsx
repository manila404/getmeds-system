import React, { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Loader2, PlusCircle, Layers, Hourglass, Undo2, Landmark, CalendarClock, CheckCircle2, X, Target, Download } from 'lucide-react';
import toast from 'react-hot-toast';
import client from '../../api/client';
import { useAuth } from '../../hooks/useAuth';
import { StatusPill, peso, fmtDate, errText, useMarketingWaitingCount, useMarketingLive } from './maShared';

/**
 * Marketing Activities list (Dec 3, 2026).
 *   All             Dec 4, 2026: the first tab for everyone. Finance / Admin / Management see every MA;
 *                   anyone else sees what they filed plus what they approve (the server decides).
 *                   A summary strip on top counts the same list; a card click filters it by status.
 *   Waiting for my approval  steps waiting on me now (Dec 3, 2026: shown on screen as well as emailed)
 *   My requests     what I filed (MedRep / Team Lead / Management / Admin)
 *   Finance queue   to release (approved) and liquidations to post (Finance, Admin, Management)
 */
const FILERS = ['medrep', 'team_lead', 'management', 'admin'];
const SEE_ALL = ['finance', 'admin', 'management'];

// Summary cards: key, label, statuses counted, icon, accent.
const CARDS = [
  { key: 'pending_approval', label: 'Waiting for approval', statuses: ['pending_approval'], icon: Hourglass, accent: 'text-amber-600 bg-amber-50' },
  { key: 'returned', label: 'Returned for revision', statuses: ['returned'], icon: Undo2, accent: 'text-orange-600 bg-orange-50' },
  { key: 'finance', label: 'With Finance', statuses: ['for_finance', 'liquidation_submitted'], icon: Landmark, accent: 'text-sky-600 bg-sky-50' },
  { key: 'liquidation', label: 'Liquidation / receipt open', statuses: ['advance_posted', 'awaiting_receipt'], icon: CalendarClock, accent: 'text-violet-600 bg-violet-50' },
  { key: 'closed', label: 'Closed', statuses: ['closed'], icon: CheckCircle2, accent: 'text-emerald-600 bg-emerald-50' }
];

const SummaryCard = ({ icon: Icon, label, value, sub, subTone, accent, active, onClick }) => (
  <button type="button" onClick={onClick} aria-pressed={active}
    className={`text-left rounded-xl border bg-white px-4 py-3 shadow-sm transition-colors hover:border-getmeds-blue/50 ${active ? 'border-getmeds-blue ring-2 ring-getmeds-blue/20' : 'border-slate-200'}`}>
    <div className="flex items-center justify-between gap-2">
      <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-secondary">{label}</span>
      <span className={`inline-flex h-7 w-7 items-center justify-center rounded-lg ${accent}`}><Icon className="h-4 w-4" /></span>
    </div>
    <p className="mt-1 text-2xl font-semibold tabular-nums text-ink-primary">{value}</p>
    <p className={`text-[11px] min-h-[16px] ${subTone || 'text-ink-secondary'}`}>{sub}</p>
  </button>
);

const MarketingListPage = () => {
  const { user } = useAuth();
  const role = String(user?.role || '').toLowerCase();
  const { data: waitingCount = 0 } = useMarketingWaitingCount();
  useMarketingLive(); // Dec 4, 2026: changes by others appear without a refresh
  const tabs = [
    ['all', 'All'],
    ['waiting', 'Waiting for my approval'],
    ...(FILERS.includes(role) ? [['mine', 'My requests']] : []),
    ...(SEE_ALL.includes(role) ? [['finance', 'Finance queue']] : [])
  ];
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab');
  const tab = tabs.some(([k]) => k === asked) ? asked : 'all';
  const card = tab === 'all' ? CARDS.find((c) => c.key === params.get('status')) : null;
  const setTab = (k) => setParams((p) => { const n = new URLSearchParams(p); n.set('tab', k); n.delete('status'); return n; }, { replace: true });
  const setCard = (k) => setParams((p) => {
    const n = new URLSearchParams(p);
    n.set('tab', 'all');
    if (!k || n.get('status') === k) n.delete('status'); else n.set('status', k);
    return n;
  }, { replace: true });

  // The summary always counts the "All" list (shared cache with the All tab).
  const allQuery = useQuery({
    queryKey: ['marketing', 'all'],
    queryFn: () => client.get('/api/marketing', { params: { scope: 'all' } }).then((r) => r.data?.data || []),
    staleTime: 15_000
  });
  const summary = useMemo(() => {
    const all = allQuery.data || [];
    const by = (statuses) => all.filter((m) => statuses.includes(m.status));
    const live = all.filter((m) => !['rejected', 'withdrawn'].includes(m.status));
    return {
      total: all.length,
      requested: live.reduce((t, m) => t + Number(m.total_requested || 0), 0),
      cards: CARDS.map((c) => {
        const rows = by(c.statuses);
        const amount = rows.reduce((t, m) => t + Number(m.total_requested || 0), 0);
        const due = c.key === 'liquidation' ? rows.filter((m) => m.liquidation_due).length : 0;
        return { ...c, count: rows.length, amount, due };
      })
    };
  }, [allQuery.data]);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['marketing', tab],
    queryFn: () => client.get('/api/marketing', { params: { scope: tab } }).then((r) => r.data?.data || []),
    staleTime: 15_000
  });
  const rows = card ? (data || []).filter((m) => card.statuses.includes(m.status)) : (data || []);

  const [exporting, setExporting] = useState(false);
  const exportXlsx = async () => {
    setExporting(true);
    try {
      const p = { scope: tab };
      if (card) p.status = card.statuses.join(',');
      const resp = await client.get('/api/marketing/export', { params: p, responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([resp.data]));
      const a = document.createElement('a');
      a.href = url; a.download = 'marketing-activities.xlsx'; a.click();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err?.response?.data?.error?.message || 'Excel export failed.');
    } finally { setExporting(false); }
  };

  return (
    <div className="max-w-6xl mx-auto px-4 py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-ink-primary">Marketing Activities</h1>
          <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
            File the MKTG form, follow its approvals, and liquidate it when the activity is done. Finance releases the
            advance and posts both journals to Zoho Books (Reference# MKTG-#### and LIQ-####).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={exportXlsx} disabled={exporting || isLoading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-ink-primary hover:bg-slate-50 disabled:opacity-50">
          {exporting ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />} Export Excel
        </button>
        {/* Dec 7, 2026: each tagged client against its own target and commitment date. */}
        <Link to="/marketing/client-targets" className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-ink-primary hover:bg-slate-50">
          <Target size={16} /> Client targets
        </Link>
        {FILERS.includes(role) && (
          <Link to="/marketing/new" className="inline-flex items-center gap-1.5 rounded-lg bg-getmeds-blue px-3.5 py-2 text-sm font-semibold text-white">
            <PlusCircle size={16} /> New Marketing Activity
          </Link>
        )}
        </div>
      </div>

      <div className="mt-5 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <SummaryCard icon={Layers} label="All activities" accent="text-getmeds-blue bg-sky-50"
          value={allQuery.isLoading ? '–' : summary.total}
          sub={allQuery.isLoading ? '' : `${peso(summary.requested)} requested`}
          active={tab === 'all' && !card} onClick={() => setCard(null)} />
        {summary.cards.map((c) => (
          <SummaryCard key={c.key} icon={c.icon} label={c.label} accent={c.accent}
            value={allQuery.isLoading ? '–' : c.count}
            sub={allQuery.isLoading ? '' : (c.due > 0 ? `${c.due} past end date` : (c.count ? peso(c.amount) : ' '))}
            subTone={c.due > 0 ? 'font-semibold text-red-700' : undefined}
            active={card?.key === c.key} onClick={() => setCard(c.key)} />
        ))}
      </div>

      {tabs.length > 1 && (
        <div className="flex flex-wrap gap-2 mt-5">
          {tabs.map(([k, t]) => (
            <button key={k} type="button" onClick={() => setTab(k)}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${tab === k ? 'bg-getmeds-blue text-white border-getmeds-blue' : 'border-slate-300 text-ink-secondary bg-white'}`}>
              {t}{k === 'waiting' && waitingCount > 0 && <span className={`ml-1.5 inline-block min-w-[18px] rounded-full px-1.5 text-[10px] ${tab === k ? 'bg-white text-getmeds-blue' : 'bg-amber-500 text-white'}`}>{waitingCount}</span>}
            </button>
          ))}
          {card && (
            <button type="button" onClick={() => setCard(null)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-semibold border border-getmeds-blue/40 bg-sky-50 text-getmeds-blue">
              {card.label} <X className="h-3.5 w-3.5" aria-label="Clear filter" />
            </button>
          )}
        </div>
      )}

      <div className="mt-3 rounded-xl border border-slate-200 bg-white overflow-x-auto">
        {isLoading ? (
          <p className="p-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>
        ) : isError ? (
          <p className="p-6 text-sm text-red-700">{errText(error, 'Could not load the list.')} <button className="underline" onClick={() => refetch()}>Try again</button></p>
        ) : rows.length === 0 ? (
          <p className="p-6 text-sm text-ink-secondary">{tab === 'waiting' ? 'Nothing is waiting for your approval.' : card ? `No activities ${card.label.toLowerCase()}.` : 'Nothing here yet.'}</p>
        ) : (
          <table className="w-full text-sm min-w-[860px]">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-ink-secondary border-b border-slate-200">
                <th className="px-4 py-2.5">MKTG #</th><th className="px-3 py-2.5">Activity</th><th className="px-3 py-2.5">Requester</th>
                <th className="px-3 py-2.5">Dates</th><th className="px-3 py-2.5 text-right">Requested</th><th className="px-3 py-2.5">Status</th>
                <th className="px-3 py-2.5">Zoho</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id} className="border-b border-slate-100 align-top hover:bg-slate-50">
                  <td className="px-4 py-3 font-semibold whitespace-nowrap"><Link className="text-getmeds-blue hover:underline" to={`/marketing/${m.id}`}>{m.number}</Link></td>
                  <td className="px-3 py-3 max-w-[280px]">{m.title}<span className="block text-[11px] text-ink-secondary">{m.department}</span></td>
                  <td className="px-3 py-3">{m.requester_name}</td>
                  <td className="px-3 py-3 whitespace-nowrap text-xs">{fmtDate(m.start_date)} – {fmtDate(m.end_date)}</td>
                  <td className="px-3 py-3 text-right tabular-nums">{peso(m.total_requested)}</td>
                  <td className="px-3 py-3">
                    <StatusPill status={m.status} />
                    {m.waiting_on && <span className="block text-[11px] text-ink-secondary mt-1">Waiting on {m.waiting_on}</span>}
                    {m.liquidation_due && <span className="block text-[11px] font-semibold text-red-700 mt-1">Liquidation due</span>}
                    {m.liquidation_status === 'returned' && <span className="block text-[11px] font-semibold text-amber-700 mt-1">Liquidation returned</span>}
                  </td>
                  <td className="px-3 py-3 text-xs whitespace-nowrap">
                    {m.advance_journal_number && <span className="block">{m.advance_journal_number} · {m.number}</span>}
                    {m.liquidation_journal_number && <span className="block">{m.liquidation_journal_number} · {m.liquidation_number}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

export default MarketingListPage;
