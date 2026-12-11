import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { X, ExternalLink } from 'lucide-react';
import { peso, fmtDate, STATUS, REQUEST_TYPE_LABEL } from './maShared';
import { TargetChip, CyclePill, TiedDocs } from './TargetClients';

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

          {(r.docs || []).length > 0 && (
            <section className="border-t border-slate-100 pt-3">
              <TiedDocs docs={r.docs} defaultOpen />
            </section>
          )}

          <Link to={`/marketing/${r.ma_id}`} className="inline-flex items-center gap-1 text-sm font-semibold text-getmeds-blue hover:underline">
            Open {r.number} <ExternalLink className="w-3.5 h-3.5" />
          </Link>
        </div>
      </aside>
    </div>
  );
};

export default ClientTargetDrawer;
