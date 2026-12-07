import React from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { peso } from './maShared';

/**
 * Shows a ROMI worked out by the server (getmeds-backend/src/services/romi.js), projected or actual.
 * Nothing is calculated here: every figure arrives as a 2-place decimal string, already cut to what
 * this viewer may see (product cost only for Finance / Management / Admin).
 *
 *   <RomiPanel r={data.romi.projected} />            on the detail page, Finance tab, approval page
 *   <RomiPanel r={preview} compact />                 live on the MKTG form
 */
const money = (s) => (s == null ? '–' : peso(Number(s)));
export const pctOf = (s) => (s == null ? 'N/A' : `${Number(s).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`);
export const roasOf = (s) => (s == null ? 'N/A' : `${Number(s).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}×`);
const tone = (s) => (s == null ? 'text-ink-secondary' : Number(s) >= 0 ? 'text-emerald-700' : 'text-red-700');

const Stat = ({ label, value, sub, cls = 'text-ink-primary' }) => (
  <div className="rounded-lg border border-slate-200 bg-white px-3 py-2.5 min-w-0">
    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-secondary leading-tight">{label}</p>
    {/* Dec 4, 2026: never cut a figure short; long amounts wrap instead of ending in "…". */}
    <p className={`mt-1 text-base font-semibold tabular-nums leading-tight break-words ${cls}`}>{value}</p>
    {sub && <p className="text-[11px] text-ink-secondary">{sub}</p>}
  </div>
);

/**
 * Dec 5, 2026: the planning target, fund requested × 10, and that per target attendee (doctor).
 * Worked out by the server (romi.target). Also used on the MKTG form with figures typed so far.
 */
export const TargetRow = ({ t }) => {
  if (!t) return null;
  return (
    <div className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(13rem,1fr))]">
      <div className="rounded-lg border border-getmeds-blue/30 bg-getmeds-blue/5 px-3 py-2.5 min-w-0">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-getmeds-blue-dark leading-tight">Expected return (ROI)</p>
        <p className="mt-1 text-base font-semibold tabular-nums leading-tight break-words text-ink-primary">{money(t.expected_return)}</p>
        <p className="text-[11px] text-ink-secondary">Fund requested × {t.multiplier}</p>
      </div>
      <div className="rounded-lg border border-getmeds-blue/30 bg-getmeds-blue/5 px-3 py-2.5 min-w-0">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-getmeds-blue-dark leading-tight">Expected per doctor</p>
        <p className="mt-1 text-base font-semibold tabular-nums leading-tight break-words text-ink-primary">{t.per_attendee == null ? '–' : money(t.per_attendee)}</p>
        <p className="text-[11px] text-ink-secondary">{t.attendees ? `Expected return ÷ ${t.attendees} target attendee${t.attendees === 1 ? '' : 's'}` : 'Enter the target number of attendees'}</p>
      </div>
    </div>
  );
};

const RomiPanel = ({ r, compact = false }) => {
  if (!r) return null;
  const isActual = r.kind === 'actual';
  const full = r.visibility === 'full';
  const hidden = r.visibility === 'basic';
  const investLabel = isActual ? 'Actual marketing expenses' : 'Marketing investment';
  const invest = isActual ? r.spent : r.fund;

  const romiValue = hidden ? '—' : r.status === 'na' ? 'N/A' : r.status === 'incomplete' ? 'Incomplete' : pctOf(r.romi_pct);
  const romiSub = hidden
    ? 'Shown to Finance and approvers'
    : r.status === 'na' ? (isActual ? 'Nothing was spent' : 'No marketing investment')
      : r.status === 'incomplete' ? 'See what is missing below'
        : '(Net contribution ÷ investment) × 100';

  return (
    <div className="space-y-3">
      {!isActual && <TargetRow t={r.target} />}
      {/* As many boxes per row as fit at a readable width, wherever the panel sits. */}
      <div className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))]">
        <Stat label={investLabel} value={money(invest)} />
        <Stat label={isActual ? 'Actual net revenue' : 'Expected net revenue'} value={money(r.total_revenue)} sub="VAT out, after discounts and returns" />
        {full && !compact && <Stat label={isActual ? 'Actual COGS' : 'Expected COGS'} value={money(r.total_cogs)} />}
        {full && !compact && <Stat label="Gross profit" value={money(r.gross_profit)} cls={tone(r.gross_profit)} />}
        {'net_contribution' in r && <Stat label="Net contribution" value={money(r.net_contribution)} cls={tone(r.net_contribution)} sub="Gross profit − investment" />}
        <Stat label={isActual ? 'Actual ROMI' : 'Projected ROMI'} value={romiValue} sub={romiSub}
          cls={r.status === 'ok' && !hidden ? tone(r.romi_pct) : 'text-ink-secondary'} />
        <Stat label={isActual ? 'Actual ROAS' : 'Projected ROAS'} value={roasOf(r.roas)} sub="Revenue ÷ investment" />
      </div>

      {!compact && r.lines?.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[560px]">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-ink-secondary border-b border-slate-200">
                <th className="py-1.5 pr-2 align-bottom">Product</th>
                <th className="py-1.5 pl-3 text-right align-bottom">{isActual ? 'Qty sold' : 'Qty after returns'}</th>
                {!isActual && <th className="py-1.5 pl-3 text-right align-bottom">Net unit price</th>}
                <th className="py-1.5 pl-3 text-right align-bottom">Net revenue</th>
                {full && <th className="py-1.5 pl-3 text-right align-bottom">Unit cost</th>}
                {full && <th className="py-1.5 pl-3 text-right align-bottom">COGS</th>}
                {full && <th className="py-1.5 pl-3 text-right align-bottom">Gross profit</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {r.lines.map((l, i) => (
                <tr key={i} className="align-top">
                  <td className="py-1.5 pr-2 min-w-[11rem]">
                    {l.product}{l.sku && <span className="ml-1.5 font-mono text-[11px] text-ink-secondary">{l.sku}</span>}
                    {!isActual && (Number(l.discount_pct) > 0 || l.vat_pct != null) && (
                      <span className="block text-[11px] text-ink-secondary">
                        {money(l.price)} as billed{Number(l.discount_pct) > 0 ? ` · ${pctOf(l.discount_pct)} discount` : ''}{l.vat_pct != null ? ` · VAT ${pctOf(l.vat_pct)} taken out` : ''}
                      </span>
                    )}
                    {full && l.cost_source && <span className="block text-[11px] text-ink-secondary">Cost: {l.cost_source}{l.cost_as_of ? `, as of ${String(l.cost_as_of).slice(0, 10)}` : ''}</span>}
                  </td>
                  <td className="py-1.5 pl-3 text-right whitespace-nowrap tabular-nums">{isActual ? (l.qty ?? '–') : (l.qty_after_returns ?? '–')}</td>
                  {!isActual && <td className="py-1.5 pl-3 text-right whitespace-nowrap tabular-nums">{money(l.net_unit_price)}</td>}
                  <td className="py-1.5 pl-3 text-right whitespace-nowrap tabular-nums">{money(isActual ? l.net_revenue : l.expected_revenue)}</td>
                  {full && <td className="py-1.5 pl-3 text-right whitespace-nowrap tabular-nums">{money(l.unit_cost)}</td>}
                  {full && <td className="py-1.5 pl-3 text-right whitespace-nowrap tabular-nums">{money(isActual ? l.cogs : l.expected_cogs)}</td>}
                  {full && <td className={`py-1.5 pl-3 text-right whitespace-nowrap tabular-nums ${tone(isActual ? l.gross_profit : l.expected_gross_profit)}`}>{money(isActual ? l.gross_profit : l.expected_gross_profit)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {r.missing?.length > 0 && (
        <ul className="space-y-1">
          {r.missing.map((m) => (
            <li key={m} className="flex items-start gap-1.5 text-xs text-amber-800"><AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />{m}</li>
          ))}
        </ul>
      )}
      {!isActual && r.basis && !compact && (
        <p className="flex items-start gap-1.5 text-[11px] text-ink-secondary">
          <Info className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          Selling prices are taken as billed (VAT included); VAT is taken out to get net sales.
          {Number(r.basis.returns_pct) > 0 ? ` Goods expected to be returned (${pctOf(r.basis.returns_pct)}) are taken off the quantity.` : ''}
          {' '}Projected figures are estimates from the MKTG form, not actual results.
        </p>
      )}
    </div>
  );
};

export default RomiPanel;
