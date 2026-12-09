import React, { useEffect, useState } from 'react';
import { Loader2, ScanLine, CheckCircle2, AlertTriangle } from 'lucide-react';
import { scanFile, useScanEnabled, val } from '../ui/ScanToFill';

/**
 * Dec 9, 2026: what a proof of payment says, read before it is attached (deposit slip, bank or
 * GCash / Maya screenshot): amount, reference no., bank, date, and whether the amount matches the
 * order total. For the uploader to catch a wrong file; Finance still checks the proof itself.
 * Shows nothing when scanning is not set up; a failed read never blocks the upload.
 */
const peso = (n) => `₱${Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const ProofReading = ({ file, orderTotal = null }) => {
  const enabled = useScanEnabled();
  const [state, setState] = useState({ busy: false, fields: null, error: null });

  useEffect(() => {
    if (!enabled.data || !file) return undefined;
    let gone = false;
    setState({ busy: true, fields: null, error: null });
    scanFile('payment_proof', file)
      .then((fields) => { if (!gone) setState({ busy: false, fields, error: null }); })
      .catch((err) => { if (!gone) setState({ busy: false, fields: null, error: err?.response?.data?.error?.message || err.message }); });
    return () => { gone = true; };
  }, [enabled.data, file]);

  if (!enabled.data) return null;
  if (state.busy) return <p className="flex items-center gap-1.5 text-xs text-ink-secondary"><Loader2 className="w-3.5 h-3.5 animate-spin" />Reading the proof…</p>;
  if (state.error) return <p className="text-xs text-ink-secondary">Couldn&apos;t read the proof ({state.error}). You can still attach it.</p>;
  const f = state.fields;
  if (!f) return null;
  const amount = Number(val(f, 'amount')) || null;
  const total = orderTotal == null ? null : Number(orderTotal);
  const matches = amount != null && total != null && Math.abs(amount - total) < 0.01;
  const rows = [['Amount', amount != null ? peso(amount) : null], ['Reference no.', val(f, 'reference_number')], ['Bank / app', val(f, 'bank')], ['Date', val(f, 'date')]].filter(([, v]) => v);
  if (!rows.length) return <p className="text-xs text-ink-secondary">Nothing readable was found on the proof. You can still attach it.</p>;
  return (
    <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
      <p className="flex items-center gap-1.5 font-semibold text-ink-primary"><ScanLine className="w-3.5 h-3.5 text-getmeds-blue" />Read from the proof</p>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        {rows.map(([k, v]) => (<React.Fragment key={k}><dt className="text-ink-secondary">{k}</dt><dd className="font-medium text-ink-primary tabular-nums">{v}</dd></React.Fragment>))}
      </dl>
      {amount != null && total != null && (
        matches
          ? <p className="mt-1.5 flex items-center gap-1 text-emerald-800"><CheckCircle2 className="w-3.5 h-3.5" />Matches the order total of {peso(total)}.</p>
          : <p className="mt-1.5 flex items-center gap-1 text-amber-800"><AlertTriangle className="w-3.5 h-3.5" />The order total is {peso(total)}. Make sure this is the right proof (a partial payment is fine).</p>
      )}
    </div>
  );
};

export default ProofReading;
