import React, { useState } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { peso } from './maShared';
import Modal from '../../components/ui/Modal';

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

/**
 * Dec 7, 2026: the ⓘ on each figure opens how it was worked out, with this MKTG's own numbers.
 * `explain`: { formula, steps: [[label, value, note?]], result: [label, value], note? }
 */
const n2 = (s) => (s == null ? '–' : Number(s).toLocaleString('en-PH', { maximumFractionDigits: 4 }));
const ExplainButton = ({ label, explain }) => {
  const [open, setOpen] = useState(false);
  if (!explain) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-label={`How ${label} is worked out`} title="How is this worked out?"
        className="absolute right-1.5 top-1.5 rounded-full p-1 text-slate-400 hover:bg-slate-100 hover:text-getmeds-blue focus:outline-none focus:ring-2 focus:ring-getmeds-blue/40">
        <Info className="h-3.5 w-3.5" />
      </button>
      <Modal isOpen={open} onClose={() => setOpen(false)} title={label}>
        <div className="space-y-3 text-sm">
          {explain.formula && <p className="rounded-md bg-slate-50 border border-slate-200 px-3 py-2 font-medium text-ink-primary">{explain.formula}</p>}
          {explain.steps?.length > 0 && (
            <table className="w-full">
              <tbody className="divide-y divide-slate-100">
                {explain.steps.map(([k, v, note], i) => (
                  <tr key={i} className="align-top">
                    <td className="py-1.5 pr-3 text-ink-secondary">{k}{note && <span className="block text-[11px]">{note}</span>}</td>
                    <td className="py-1.5 text-right tabular-nums whitespace-nowrap text-ink-primary">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {explain.result && (
            <p className="flex items-baseline justify-between gap-3 border-t-2 border-slate-200 pt-2 font-semibold text-ink-primary">
              <span>{explain.result[0]}</span><span className="tabular-nums">{explain.result[1]}</span>
            </p>
          )}
          {explain.note && <p className="text-xs text-ink-secondary">{explain.note}</p>}
        </div>
      </Modal>
    </>
  );
};

const Stat = ({ label, value, sub, cls = 'text-ink-primary', explain }) => (
  <div className="relative rounded-lg border border-slate-200 bg-white px-3 py-2.5 pr-7 min-w-0">
    <ExplainButton label={label} explain={explain} />
    <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-secondary leading-tight">{label}</p>
    {/* Dec 4, 2026: never cut a figure short; long amounts wrap instead of ending in "…". */}
    <p className={`mt-1 text-base font-semibold tabular-nums leading-tight break-words ${cls}`}>{value}</p>
    {sub && <p className="text-[11px] text-ink-secondary">{sub}</p>}
  </div>
);

/** The breakdowns behind each figure (projected or actual), from what the server sent. */
function explainers(r, { isActual, full }) {
  const lines = r.lines || [];
  const invest = isActual ? r.spent : r.fund;
  const investName = isActual ? 'Actual marketing expenses' : 'Marketing investment';
  const returns = Number(r.basis?.returns_pct || 0);
  const out = {};
  out.invest = isActual
    ? { formula: 'What was actually spent, from the liquidation Finance accepted.', result: [investName, money(invest)] }
    : { formula: 'The fund requested (or the amount the Head approved).', result: [investName, money(invest)] };

  out.revenue = isActual
    ? {
      formula: 'Σ actual net revenue per product, as Finance recorded it after the liquidation.',
      steps: lines.map((l) => [l.product, money(l.net_revenue), l.qty != null ? `${n2(l.qty)} sold` : null]),
      result: ['Actual net revenue', money(r.total_revenue)]
    }
    : {
      formula: `Per product: selling price × (1 − discount) ÷ (1 + VAT) = net unit price; × quantity${returns ? ` × (1 − ${pctOf(r.basis.returns_pct)} returned)` : ''} = net revenue.`,
      steps: lines.map((l) => [
        l.product,
        money(l.expected_revenue),
        l.net_unit_price != null
          ? `${money(l.price)}${Number(l.discount_pct) > 0 ? ` − ${pctOf(l.discount_pct)}` : ''}${l.vat_pct != null ? ` ÷ (1 + ${pctOf(l.vat_pct)} VAT)` : ''} = ${money(l.net_unit_price)} × ${n2(l.qty_after_returns)}${returns ? ` (${n2(l.qty)} less ${pctOf(r.basis.returns_pct)})` : ''}`
          : `Missing: ${(l.missing || []).join(', ') || '—'}`
      ]),
      result: ['Expected net revenue', money(r.total_revenue)],
      note: 'Selling prices are taken as billed (VAT included); VAT is taken out to get net sales.'
    };

  if (full) {
    out.cogs = {
      formula: `Per product: unit cost × ${isActual ? 'quantity sold' : 'quantity after returns'}.`,
      steps: lines.map((l) => [l.product, money(isActual ? l.cogs : l.expected_cogs), `${money(l.unit_cost)} × ${n2(isActual ? l.qty : l.qty_after_returns)}`]),
      result: [isActual ? 'Actual COGS' : 'Expected COGS', money(r.total_cogs)],
      note: 'Unit cost is the item’s purchase rate in Zoho Books.'
    };
    out.gross = {
      formula: 'Net revenue − cost of goods (COGS).',
      steps: [['Net revenue', money(r.total_revenue)], ['− COGS', money(r.total_cogs)]],
      result: ['Gross profit', money(r.gross_profit)]
    };
  }

  if ('net_contribution' in r) {
    const gp = r.gross_profit ?? (r.net_contribution != null && invest != null ? String(Number(r.net_contribution) + Number(invest)) : null);
    out.net = {
      formula: `Gross profit − ${investName.toLowerCase()}.`,
      steps: [
        ['Gross profit', money(gp), full ? null : 'Net revenue less the cost of the goods (product cost is shown to Finance only)'],
        [`− ${investName}`, money(invest)]
      ],
      result: ['Net contribution', money(r.net_contribution)],
      note: 'Negative means the activity is not expected to pay for itself from these products.'
    };
  }
  out.romi = r.status === 'ok' ? {
    formula: `(Net contribution ÷ ${investName.toLowerCase()}) × 100.`,
    steps: [['Net contribution', money(r.net_contribution)], [`÷ ${investName}`, money(invest)], ['× 100', '']],
    result: [isActual ? 'Actual ROMI' : 'Projected ROMI', pctOf(r.romi_pct)],
    note: 'Above 0% the activity earns back more than it cost; 100% means it earns back twice its cost.'
  } : {
    formula: `(Net contribution ÷ ${investName.toLowerCase()}) × 100.`,
    note: r.status === 'na' ? 'There is no investment, so there is nothing to divide by.' : `It can't be worked out yet: ${(r.missing || []).join(' ') || 'some figures are missing.'}`
  };
  out.roas = {
    formula: `Net revenue ÷ ${investName.toLowerCase()}.`,
    steps: [['Net revenue', money(r.total_revenue)], [`÷ ${investName}`, money(invest)]],
    result: [isActual ? 'Actual ROAS' : 'Projected ROAS', roasOf(r.roas)],
    note: 'Pesos of sales for every peso spent. Unlike ROMI it ignores the cost of the goods.'
  };
  return out;
}

/**
 * Dec 5, 2026: the planning target, fund requested × 10, and that per target attendee (doctor).
 * Worked out by the server (romi.target). Also used on the MKTG form with figures typed so far.
 */
export const TargetRow = ({ t, fund = null }) => {
  if (!t) return null;
  const exReturn = {
    formula: `Fund × ${t.multiplier}: every peso of marketing should bring back ${t.multiplier} pesos of sales.`,
    steps: [['Fund', money(fund ?? (t.expected_return != null ? Number(t.expected_return) / Number(t.multiplier) : null))], ['×', t.multiplier]],
    result: ['Expected return', money(t.expected_return)],
    note: 'This is the target the tagged clients\' amounts add up to.'
  };
  const exDoctor = t.attendees ? {
    formula: 'Expected return ÷ the target number of attendees (doctors).',
    steps: [['Expected return', money(t.expected_return)], ['÷ attendees', String(t.attendees)]],
    result: ['Expected per doctor', money(t.per_attendee)]
  } : { formula: 'Expected return ÷ the target number of attendees.', note: 'Enter the target number of attendees to see it.' };
  return (
    <div className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(13rem,1fr))]">
      <div className="relative rounded-lg border border-getmeds-blue/30 bg-getmeds-blue/5 px-3 py-2.5 pr-7 min-w-0">
        <ExplainButton label="Expected return (ROI)" explain={exReturn} />
        <p className="text-[11px] font-semibold uppercase tracking-wide text-getmeds-blue-dark leading-tight">Expected return (ROI)</p>
        <p className="mt-1 text-base font-semibold tabular-nums leading-tight break-words text-ink-primary">{money(t.expected_return)}</p>
        <p className="text-[11px] text-ink-secondary">Fund requested × {t.multiplier}</p>
      </div>
      {/* Dec 11, 2026: shown only once there is a number of attendees to divide by. */}
      {t.per_attendee != null && (
      <div className="relative rounded-lg border border-getmeds-blue/30 bg-getmeds-blue/5 px-3 py-2.5 pr-7 min-w-0">
        <ExplainButton label="Expected per doctor" explain={exDoctor} />
        <p className="text-[11px] font-semibold uppercase tracking-wide text-getmeds-blue-dark leading-tight">Expected per doctor</p>
        <p className="mt-1 text-base font-semibold tabular-nums leading-tight break-words text-ink-primary">{t.per_attendee == null ? '–' : money(t.per_attendee)}</p>
        <p className="text-[11px] text-ink-secondary">{t.attendees ? `Expected return ÷ ${t.attendees} target attendee${t.attendees === 1 ? '' : 's'}` : 'Enter the target number of attendees'}</p>
      </div>
      )}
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

  const ex = explainers(r, { isActual, full });
  // Dec 11, 2026: a box with nothing to show ("–", "N/A", "Incomplete") is left out; the investment
  // always shows. With no products yet, one line says what to add instead of a row of blanks.
  const has = (v) => v !== null && v !== undefined && v !== '';
  const showRomi = !hidden && r.status === 'ok' && has(r.romi_pct);
  const nothingYet = !has(r.total_revenue) && !has(r.net_contribution) && !has(r.roas);
  return (
    <div className="space-y-3">
      {!isActual && <TargetRow t={r.target} fund={r.fund} />}
      {/* As many boxes per row as fit at a readable width, wherever the panel sits. */}
      <div className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))]">
        <Stat label={investLabel} value={money(invest)} explain={ex.invest} />
        {has(r.total_revenue) && <Stat label={isActual ? 'Actual net revenue' : 'Expected net revenue'} value={money(r.total_revenue)} sub="VAT out, after discounts and returns" explain={ex.revenue} />}
        {full && !compact && has(r.total_cogs) && <Stat label={isActual ? 'Actual COGS' : 'Expected COGS'} value={money(r.total_cogs)} explain={ex.cogs} />}
        {full && !compact && has(r.gross_profit) && <Stat label="Gross profit" value={money(r.gross_profit)} cls={tone(r.gross_profit)} explain={ex.gross} />}
        {has(r.net_contribution) && <Stat label="Net contribution" value={money(r.net_contribution)} cls={tone(r.net_contribution)} sub="Gross profit − investment" explain={ex.net} />}
        {showRomi && <Stat label={isActual ? 'Actual ROMI' : 'Projected ROMI'} value={romiValue} sub={romiSub} cls={tone(r.romi_pct)} explain={ex.romi} />}
        {has(r.roas) && <Stat label={isActual ? 'Actual ROAS' : 'Projected ROAS'} value={roasOf(r.roas)} sub="Revenue ÷ investment" explain={ex.roas} />}
      </div>
      {nothingYet && !isActual && !(r.missing?.length) && (
        <p className="text-xs text-ink-secondary">Add the products and expected quantities under Expected return to see the projected revenue and ROMI.</p>
      )}
      {r.status === 'incomplete' && !nothingYet && !hidden && (
        <p className="text-xs text-ink-secondary">The ROMI shows once the figures below are filled in.</p>
      )}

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
