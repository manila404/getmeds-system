import React, { useState } from 'react';
import { Loader2, CheckCircle2, XCircle, Undo2 } from 'lucide-react';

/**
 * The approver's three choices (Dec 4, 2026), the same on the emailed-link page and inside Getmeds:
 *   Approve                 goes on to the next approver (or Finance); a note is optional
 *   Return for revision     back to the requester to fix and resubmit; approvals start again — note required
 *   Reject                  closed for good — note required
 * `onDecide(decision, note)` must return a promise.
 */
const MODES = {
  return: {
    ask: 'What needs fixing? The requester reads this, edits the form and sends it again.',
    confirm: 'Return for revision',
    Icon: Undo2,
    cls: 'bg-amber-600 hover:bg-amber-700'
  },
  reject: {
    ask: 'Why are you rejecting it? The requester reads this. A rejected request is closed for good.',
    confirm: 'Reject',
    Icon: XCircle,
    cls: 'bg-red-600 hover:bg-red-700'
  }
};

const DecisionControls = ({ onDecide, busy }) => {
  const [note, setNote] = useState('');
  const [mode, setMode] = useState(null); // null | 'return' | 'reject'
  const m = mode ? MODES[mode] : null;
  const go = (decision) => onDecide(decision, note.trim());

  return (
    <div>
      <label className="block text-xs font-semibold mt-3 mb-1" htmlFor="decision-note">{m ? m.ask : 'Note (optional)'}</label>
      <textarea
        id="decision-note" rows={2} maxLength={1000} value={note} autoFocus={Boolean(m)}
        onChange={(e) => setNote(e.target.value)}
        className={`w-full max-w-2xl rounded-md border bg-white px-2.5 py-1.5 text-sm ${m ? 'border-amber-300' : 'border-slate-300'}`}
      />
      <div className="mt-3 flex flex-wrap gap-2">
        {!m ? (
          <>
            <button type="button" disabled={busy} onClick={() => go('approve')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 size={16} />} Approve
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
