import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { X, ExternalLink, Loader2 } from 'lucide-react';
import client from '../../api/client';
import { peso, fmtDate, STATUS, REQUEST_TYPE_LABEL, errText } from './maShared';
import { TargetChip, CyclePill } from './TargetClients';

/**
 * Client targets (Dec 11, 2026): the side panel for one row (one client on one MKTG): who, which
 * MKTG and LIQ, the dates, the target and the sales counted, and the invoices behind them. Opens
 * from the table; Esc, the backdrop or × closes it. Read-only: changes are made on the MKTG.
 */
const LIQ_STATUS = { submitted: 'Filed, with Finance', returned: 'Returned to the requester', posted: 'Posted in Zoho · closed' };

const Row = ({ k, children }) => (
  <div className="grid grid-cols-[8.5rem_1fr] gap-2 py-1">
    <dt className="text-ink-secondary">{k}</dt>
    <dd className="text-ink-primary min-w-0 break-words">{children ?? '—'}</dd>
  </div>
);
const Section = ({ title, children }) => (
  <section className="border-t border-slate-100 pt-3">
    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-ink-secondary mb-1">{title}</h3>
    <dl className="text-sm">{children}</dl>
  </section>
);

const INV_TONE = {
  paid: 'bg-emerald-50 text-emerald-800 border-emerald-200', partially_paid: 'bg-sky-50 text-sky-800 border-sky-200',
  overdue: 'bg-red-50 text-red-800 border-red-200', sent: 'bg-amber-50 text-amber-900 border-amber-200',
  void: 'bg-slate-100 text-slate-500 border-slate-200', draft: 'bg-slate-100 text-slate-500 border-slate-200'
};
const Chip = ({ text, tone }) => <span className={`inline-block rounded-full border px-1.5 py-px text-[10px] font-semibold whitespace-nowrap ${tone || 'bg-slate-50 text-slate-600 border-slate-200'}`}>{text}</span>;
const label = (s) => String(s || '').replace(/_/g, ' ');

/**
 * Dec 11, 2026: the client's invoices and GM orders around the activity, with date, amount and
 * status, and for each invoice what counted here, for another MKTG, or why not.
 */
const Basis = ({ maId, customerId }) => {
  const q = useQuery({
    queryKey: ['marketing', 'client-activity', maId, customerId],
    queryFn: () => client.get(`/api/marketing/client-targets/${maId}/${customerId}/activity`).then((res) => res.data?.data),
    staleTime: 30_000
  });
  if (q.isLoading) return <p className="text-xs text-ink-secondary flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" />Loading invoices and orders…</p>;
  if (q.isError) return <p className="text-xs text-red-700">{errText(q.error, 'Could not load the invoices and orders.')}</p>;
  const d = q.data;
  const invoiced = new Set((d.invoices || []).map((i) => i.order && i.order.id).filter(Boolean));
  const openOrders = (d.orders || []).filter((o) => !invoiced.has(o.id));
  return (
    <div className="space-y-3 text-xs">
      <p className="text-ink-secondary">
        {fmtDate(d.range.from)} – {fmtDate(d.range.until)}.{' '}
        {d.counting ? <>Counting here: <b className="text-ink-primary">{fmtDate(d.counting.from)} – {fmtDate(d.counting.to)}</b>.</> : 'Counting starts when the fund is released.'}
        {!d.zoho_linked && ' This customer is not linked to Zoho, so its invoices cannot be found.'}
      </p>
      <div>
        <p className="font-semibold text-ink-primary mb-1">Zoho invoices ({d.invoices.length})</p>
        {d.invoices.length ? (
          <div className="overflow-x-auto rounded-md border border-slate-200">
            <table className="min-w-full">
              <thead className="bg-slate-50 text-left text-ink-secondary">
                <tr><th className="px-2 py-1 font-semibold">Date</th><th className="px-2 py-1 font-semibold">Invoice</th><th className="px-2 py-1 font-semibold">GM / SO</th><th className="px-2 py-1 font-semibold text-right">Amount</th><th className="px-2 py-1 font-semibold">Counted</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {d.invoices.map((i) => (
                  <tr key={`${i.invoice_number}-${i.date}-${i.total}`} className="align-top">
                    <td className="px-2 py-1 whitespace-nowrap">{fmtDate(i.date)}</td>
                    <td className="px-2 py-1 whitespace-nowrap">{i.invoice_number || '—'}<div><Chip text={label(i.status)} tone={INV_TONE[String(i.status || '').toLowerCase()]} /></div></td>
                    <td className="px-2 py-1 whitespace-nowrap">
                      {i.order ? <Link to={`/orders/${i.order.id}`} className="text-getmeds-blue hover:underline">{i.order.getmeds_order_id}</Link> : <span className="text-ink-secondary">—</span>}
                      {i.reference && <div className="text-ink-secondary">{i.reference}</div>}
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                      {peso(i.total)}
                      {Number(i.balance) > 0 && Number(i.balance) < Number(i.total) && <div className="text-ink-secondary">balance {peso(i.balance)}</div>}
                    </td>
                    <td className="px-2 py-1">
                      {i.counted_here != null && <div className="font-semibold text-emerald-800 whitespace-nowrap">{peso(i.counted_here)} here{i.carried ? ' (balance carried)' : ''}</div>}
                      {i.elsewhere.map((e) => <div key={e.ma_id} className="whitespace-nowrap"><Link to={`/marketing/${e.ma_id}`} className="text-getmeds-blue hover:underline">{e.number}</Link> {peso(e.amount)}</div>)}
                      {i.why && <div className="text-ink-secondary">{i.why}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="text-ink-secondary">No invoices in this period.</p>}
      </div>
      <div>
        <p className="font-semibold text-ink-primary mb-1">GM orders not invoiced yet ({openOrders.length})</p>
        {openOrders.length ? (
          <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
            {openOrders.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 px-2 py-1">
                <span className="whitespace-nowrap">{fmtDate(o.date)} · <Link to={`/orders/${o.id}`} className="text-getmeds-blue hover:underline">{o.getmeds_order_id}</Link>{o.so_number ? <span className="text-ink-secondary"> · {o.so_number}</span> : ''}</span>
                <span className="flex items-center gap-2"><Chip text={label(o.status)} /><span className="tabular-nums">{peso(o.total)}</span></span>
              </li>
            ))}
          </ul>
        ) : <p className="text-ink-secondary">None. Orders count once Zoho invoices them.</p>}
      </div>
    </div>
  );
};

const ClientTargetDrawer = ({ row: r, teamLabel, onClose }) => {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  if (!r) return null;
  const m = r.ma || {};
  const pct = r.pct == null ? 0 : Math.min(100, r.pct);
  const liq = m.liquidation_status
    ? `${m.liquidation_number} · ${LIQ_STATUS[m.liquidation_status] || m.liquidation_status}${m.liquidation_amount != null ? ` · ${peso(m.liquidation_amount)} spent` : ''}`
    : r.ma_status === 'advance_posted' ? `${m.liquidation_number} · not filed yet` : '—';

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={`${r.name} on ${r.number}`}>
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} aria-hidden="true" />
      <aside className="relative h-full w-full max-w-xl overflow-y-auto bg-white shadow-2xl">
        <div className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-slate-200 bg-white px-5 py-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2"><TargetChip t={r} /><CyclePill status={r.status} /></div>
            <p className="text-sm text-ink-secondary truncate">
              <Link to={`/marketing/${r.ma_id}`} className="font-semibold text-getmeds-blue hover:underline inline-flex items-center gap-1">{r.number}<ExternalLink className="w-3 h-3" /></Link>
              {' · '}{r.title}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-ink-secondary hover:bg-slate-100"><X className="w-5 h-5" /></button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {/* Target and sales first: what the panel is for. */}
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-2xl font-bold tabular-nums text-ink-primary">{r.achieved != null ? peso(r.achieved) : '—'}</span>
              <span className="text-sm text-ink-secondary tabular-nums">of {r.target_amount ? peso(r.target_amount) : '—'}{r.pct != null ? ` · ${r.pct}%` : ''}</span>
            </div>
            {r.achieved != null && (
              <div className="mt-2 h-2 rounded-full bg-slate-100 overflow-hidden" aria-hidden="true">
                <div className={`h-full ${r.status === 'reached' ? 'bg-emerald-500' : r.status === 'missed' ? 'bg-red-400' : r.status === 'grace' ? 'bg-orange-400' : 'bg-getmeds-blue'}`} style={{ width: `${pct}%` }} />
              </div>
            )}
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs">
              {r.remaining != null && <><dt className="text-ink-secondary">To go</dt><dd className="tabular-nums text-right">{peso(r.remaining)}</dd></>}
              {r.invoiced != null && <><dt className="text-ink-secondary">Invoiced</dt><dd className="tabular-nums text-right">{peso(r.invoiced)} ({r.invoices})</dd></>}
              {Number(r.credited) > 0 && <><dt className="text-ink-secondary">Credit notes</dt><dd className="tabular-nums text-right">− {peso(r.credited)}</dd></>}
              {Number(r.carried_in) > 0 && <><dt className="text-ink-secondary">Carried from earlier MKTGs</dt><dd className="tabular-nums text-right">{peso(r.carried_in)}</dd></>}
              {Number(r.beyond_target) > 0 && <><dt className="text-ink-secondary">Beyond target</dt><dd className="tabular-nums text-right text-emerald-800">{peso(r.beyond_target)}</dd></>}
              {r.days_left != null && <><dt className="text-ink-secondary">{r.status === 'grace' ? 'Grace left' : 'Days left'}</dt><dd className="tabular-nums text-right">{r.days_left}</dd></>}
            </dl>
          </div>

          <Section title="People">
            <Row k="MedRep">{r.requester}</Row>
            <Row k="Team">{teamLabel}</Row>
            <Row k="Department">{r.department}</Row>
          </Section>

          <Section title="MKTG and LIQ">
            <Row k="MKTG">{r.number} · {(STATUS[r.ma_status] || [r.ma_status])[0]}</Row>
            <Row k="Fund">
              {m.fund != null ? peso(m.fund) : '—'}
              {m.original_requested != null && Number(m.original_requested) !== Number(m.fund) && <span className="text-ink-secondary"> (requested {peso(m.original_requested)})</span>}
              {m.request_type && <span className="text-ink-secondary"> · {REQUEST_TYPE_LABEL[m.request_type] || m.request_type}</span>}
            </Row>
            <Row k="Released">{m.released_at ? `${fmtDate(String(m.released_at).slice(0, 10))}${m.advance_journal_number ? ` · ${m.advance_journal_number}` : ''}` : 'Not yet'}</Row>
            <Row k="Liquidation">{liq}</Row>
          </Section>

          <Section title="Dates">
            <Row k="Filed">{m.filed_at ? fmtDate(String(m.filed_at).slice(0, 10)) : '—'}</Row>
            <Row k="Activity">{m.start_date ? `${fmtDate(m.start_date)} – ${fmtDate(m.end_date)}` : '—'}</Row>
            <Row k="Commitment">{fmtDate(r.commitment_date)}</Row>
            <Row k="Counting">
              {r.window_from && r.window_end ? `${fmtDate(r.window_from)} – ${fmtDate(r.window_end)}` : 'Starts when the fund is released'}
              {r.window_end && !r.custom_range && r.grace_days > 0 && <span className="text-ink-secondary"> (+{r.grace_days} days grace)</span>}
              {r.custom_range && <span className="block text-xs text-sky-900">Set by {r.custom_range.by || 'someone'}{r.custom_range.note ? `: “${r.custom_range.note}”` : ''}</span>}
            </Row>
          </Section>

          {(r.by_salesperson || []).length > 0 && (
            <Section title="Sales by Zoho salesperson">
              {r.by_salesperson.map((b) => (
                <Row key={b.salesperson || 'none'} k={<span className={b.requester ? 'font-semibold text-ink-primary' : ''}>{b.salesperson || 'No salesperson'}{b.requester ? ' (filer)' : ''}</span>}>
                  <span className="tabular-nums">{peso(b.amount)}</span>
                </Row>
              ))}
            </Section>
          )}

          <section className="border-t border-slate-100 pt-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-ink-secondary mb-1">Invoices and GM orders</h3>
            <Basis maId={r.ma_id} customerId={r.customer_id} />
          </section>

          <Link to={`/marketing/${r.ma_id}`} className="inline-flex items-center gap-1 text-sm font-semibold text-getmeds-blue hover:underline">
            Open {r.number} <ExternalLink className="w-3.5 h-3.5" />
          </Link>
        </div>
      </aside>
    </div>
  );
};

export default ClientTargetDrawer;
