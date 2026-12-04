import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Calculator, Loader2, Plus, Trash2, TrendingUp } from 'lucide-react';
import client from '../../api/client';
import { errText } from './maShared';
import RomiPanel from './RomiPanel';
import { useFormDraft } from '../../hooks/useFormDraft';
import DraftBanner from '../../components/ui/DraftBanner';

/**
 * Finance's check of the fund against the expected return (Dec 4, 2026), on the Finance and
 * Liquidation tabs. Projected ROMI from the MKTG form; after the liquidation, Finance records the
 * actual sales attributable to the activity and the actual ROMI appears beside it. All figures come
 * from the server (services/romi.js); this file only shows them and sends what Finance types.
 */
const input = 'w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm text-right focus:outline-none focus:ring-1 focus:ring-getmeds-blue';

const RecordActuals = ({ maId, defaults, recorded, onDone }) => {
  const qc = useQueryClient();
  const start = recorded?.lines?.length
    ? recorded.lines.map((l) => ({ product: l.product, product_id: l.product_id, sku: l.sku, qty: l.qty ?? '', net_revenue: l.net_revenue ?? '', unit_cost: l.unit_cost ?? '' }))
    : (defaults || []).map((d) => ({ product: d.product, product_id: d.product_id, sku: d.sku, qty: '', net_revenue: '', unit_cost: d.unit_cost ?? '' }));
  const [rows, setRows] = useState(start.length ? start : [{ product: '', qty: '', net_revenue: '', unit_cost: '' }]);
  const [note, setNote] = useState(recorded?.note || '');
  // Dec 4, 2026: unfinished actual-sales entries are kept for a few hours (hooks/useFormDraft.js).
  const draft = useFormDraft(`ma-actuals:${maId}`, { rows, note }, {
    onRestore: (d) => { if (Array.isArray(d.rows) && d.rows.length) setRows(d.rows); setNote(d.note || ''); }
  });
  const edit = (i, k) => (e) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: e.target.value } : r)));
  const save = useMutation({
    mutationFn: () => client.put(`/api/marketing/${maId}/actuals`, { lines: rows, note: note.trim() || undefined }),
    onSuccess: () => { draft.clear(); toast.success('Actual sales recorded.'); qc.invalidateQueries({ queryKey: ['marketing-detail', String(maId)] }); onDone?.(); },
    onError: (err) => toast.error(errText(err, 'Could not record the actual sales.'))
  });

  return (
    <form className="rounded-lg border border-slate-200 bg-white p-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <DraftBanner draft={draft} className="mb-2" />
      <p className="text-xs font-semibold text-ink-primary">Actual sales attributable to this activity</p>
      <p className="text-[11px] text-ink-secondary">Verified incremental sales only. Net revenue is after VAT, discounts and returns. Unit cost starts at the cost frozen for this MKTG.</p>
      <div className="mt-2 space-y-2">
        <div className="grid grid-cols-12 gap-2 text-[11px] uppercase tracking-wide text-ink-secondary">
          <span className="col-span-4">Product</span><span className="col-span-2 text-right">Qty sold</span>
          <span className="col-span-3 text-right">Net revenue (₱)</span><span className="col-span-2 text-right">Unit cost (₱)</span>
        </div>
        {rows.map((r, i) => (
          <div key={i} className="grid grid-cols-12 gap-2 items-center">
            <input className={`${input} col-span-4 text-left`} value={r.product} onChange={edit(i, 'product')} required maxLength={200} placeholder="Product" />
            <input className={`${input} col-span-2`} type="number" min="0" step="any" value={r.qty} onChange={edit(i, 'qty')} required />
            <input className={`${input} col-span-3`} type="number" min="0" step="0.01" value={r.net_revenue} onChange={edit(i, 'net_revenue')} required />
            <input className={`${input} col-span-2`} type="number" min="0" step="0.0001" value={r.unit_cost} onChange={edit(i, 'unit_cost')} required />
            <button type="button" aria-label="Remove row" className="col-span-1 justify-self-end text-slate-400 hover:text-red-600"
              onClick={() => setRows((rs) => (rs.length > 1 ? rs.filter((_, j) => j !== i) : rs))}><Trash2 size={15} /></button>
          </div>
        ))}
      </div>
      <button type="button" onClick={() => setRows((rs) => [...rs, { product: '', qty: '', net_revenue: '', unit_cost: '' }])}
        className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue"><Plus size={14} /> Add product</button>
      <input className={`${input} mt-2 text-left`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} placeholder="Where the figures come from (optional)" />
      <div className="mt-2 flex justify-end">
        <button type="submit" disabled={save.isPending} className="inline-flex items-center gap-1.5 rounded-md bg-getmeds-blue px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
          {save.isPending && <Loader2 size={14} className="animate-spin" />} Save actual sales
        </button>
      </div>
    </form>
  );
};

const RoiCheck = ({ ma, romi, canRecordActuals }) => {
  const [recording, setRecording] = useState(false);
  if (!romi) return null;
  const actual = romi.actual;
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 space-y-4">
      <div>
        <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-ink-secondary">
          <Calculator className="h-3.5 w-3.5" /> Projected return on marketing investment
        </p>
        <RomiPanel r={romi.projected} />
        {!ma.bank_details && <p className="mt-2 text-xs text-ink-secondary">No bank account details were given.</p>}
        {ma.request_type === 'reimbursement' && !Number(ma.receipts) && <p className="mt-1 text-xs font-semibold text-amber-800">Reimbursement without a receipt: it cannot be released until one is attached.</p>}
        {ma.roi_remarks && <p className="mt-1 text-xs text-ink-secondary"><span className="font-semibold text-ink-primary">Requester's ROI remarks:</span> {ma.roi_remarks}</p>}
      </div>

      {(actual || canRecordActuals) && (
        <div className="border-t border-slate-200 pt-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-ink-secondary">
              <TrendingUp className="h-3.5 w-3.5" /> Actual return on marketing investment
            </p>
            {canRecordActuals && !recording && (
              <button type="button" onClick={() => setRecording(true)} className="text-xs font-semibold text-getmeds-blue hover:underline">
                {actual?.lines?.length ? 'Update actual sales' : 'Record actual sales'}
              </button>
            )}
          </div>
          {actual && <RomiPanel r={actual} />}
          {actual?.recorded_at && (
            <p className="mt-1 text-[11px] text-ink-secondary">Recorded by {actual.recorded_by || 'Finance'} on {String(actual.recorded_at).slice(0, 10)}{actual.note ? ` · ${actual.note}` : ''}</p>
          )}
          {recording && (
            <div className="mt-3">
              <RecordActuals maId={ma.id} defaults={romi.actual_defaults} recorded={actual?.lines?.length ? actual : null} onDone={() => setRecording(false)} />
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default RoiCheck;
