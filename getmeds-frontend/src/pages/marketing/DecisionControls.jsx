import React, { useState } from 'react';
import { Loader2, CheckCircle2, XCircle, Undo2, Pencil } from 'lucide-react';
import { peso } from './maShared';

/**
 * The approver's three choices (Dec 4, 2026), the same on the emailed-link page and inside Getmeds:
 *   Approve                 goes on to the next approver (or Finance); a note is optional
 *   Return for revision     back to the requester to fix and resubmit; approvals start again — note required
 *   Reject                  stops it; the requester can still edit and resubmit — note required
 * `onDecide(decision, note, approvedAmount)` must return a promise.
 *
 * Dec 7, 2026 (Van): the Head finalizes the fund. With `canAdjustFund`, "Approve at another amount…"
 * lets them approve a different fund than the `fund` requested, with the reason required.
 */
const MODES = {
  return: {
    ask: 'What needs fixing? The requester reads this, edits the form and sends it again.',
    confirm: 'Return for revision',
    Icon: Undo2,
    cls: 'bg-amber-600 hover:bg-amber-700'
  },
  reject: {
    ask: 'Why are you rejecting it? The requester reads this, and can still edit it and resubmit it for approval from the first step.',
    confirm: 'Reject',
    Icon: XCircle,
    cls: 'bg-red-600 hover:bg-red-700'
  }
};

const DecisionControls = ({ onDecide, busy, canAdjustFund = false, fund = null }) => {
  const [note, setNote] = useState('');
  const [mode, setMode] = useState(null); // null | 'return' | 'reject'
  const [adjust, setAdjust] = useState(false);
  const [amount, setAmount] = useState('');
  const m = mode ? MODES[mode] : null;
  const n = Number(amount);
  const changed = adjust && amount !== '' && n > 0 && Math.abs(n - Number(fund)) >= 0.005;
  const go = (decision) => onDecide(decision, note.trim(), decision === 'approve' && changed ? n : undefined);

  return (
    <div>
      {canAdjustFund && !m && (
        adjust ? (
          <div className="mt-3 max-w-2xl rounded-lg border border-sky-200 bg-sky-50 p-3">
            <label className="block text-xs font-semibold mb-1" htmlFor="approved-amount">Fund you approve (₱)</label>
            <div className="flex flex-wrap items-center gap-2">
              <input id="approved-amount" type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus
                className="w-44 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm" />
              <span className="text-xs text-ink-secondary">Requested {peso(fund)}. Each target client&apos;s amount is adjusted in the same shares.</span>
              <button type="button" onClick={() => { setAdjust(false); setAmount(''); }} className="text-xs font-semibold text-ink-secondary hover:text-ink-primary">Keep {peso(fund)}</button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={() => { setAdjust(true); setAmount(String(fund ?? '')); }}
            className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue hover:text-getmeds-blue-dark">
            <Pencil className="w-3.5 h-3.5" /> Approve at another amount…
          </button>
        )
      )}
      <label className="block text-xs font-semibold mt-3 mb-1" htmlFor="decision-note">
        {m ? m.ask : changed ? 'Why is the fund changed? The requester and Finance read this (required).' : 'Note (optional)'}
      </label>
      <textarea
        id="decision-note" rows={2} maxLength={1000} value={note} autoFocus={Boolean(m)}
        onChange={(e) => setNote(e.target.value)}
        className={`w-full max-w-2xl rounded-md border bg-white px-2.5 py-1.5 text-sm ${m || changed ? 'border-amber-300' : 'border-slate-300'}`}
      />
      <div className="mt-3 flex flex-wrap gap-2">
        {!m ? (
          <>
            <button type="button" disabled={busy || (changed && !note.trim())} onClick={() => go('approve')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 size={16} />} {changed ? `Approve at ${peso(n)}` : 'Approve'}
            </button>
            <button type="button" disabled={busy} onClick={() => setMode('return')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-semibold text-amber-800 hover:bg-amber-50">
              <Undo2 size={16} /> Return for revision…
            </button>
            <button type="button" disabled={busy} onClick={() => setMode('reject')}
              className="rounded-lg border border-red-200 bg-white px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50">Reject…</button>
          </>
        ) : (
          <>
            <button type="button" disabled={busy || !note.trim()} onClick={() => go(mode)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${m.cls}`}>
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <m.Icon size={16} />} {m.confirm}
            </button>
            <button type="button" disabled={busy} onClick={() => setMode(null)} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm text-slate-600">Back</button>
          </>
        )}
      </div>
    </div>
  );
};

export default DecisionControls;
