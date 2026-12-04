import React from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import { DRAFT_TTL_HOURS } from '../../hooks/useFormDraft';

/**
 * "You have unfinished entries" (Dec 4, 2026), for any form using useFormDraft.
 * Shows when they were saved and until when they are kept (DRAFT_TTL_HOURS), with Restore / Discard.
 */
const time = (ms) => new Date(ms).toLocaleString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const DraftBanner = ({ draft, className = '' }) => {
  if (!draft?.offer) return null;
  return (
    <div role="status" className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 ${className}`}>
      <div className="flex items-start gap-2 min-w-0">
        <History className="h-4 w-4 mt-0.5 shrink-0 text-sky-700" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-sky-950">You have unfinished entries in this form</p>
          <p className="text-xs text-sky-900">
            Saved {time(draft.offer.savedAt)} · kept until {time(draft.offer.expiresAt)} ({DRAFT_TTL_HOURS} hours), then removed.
            {draft.note ? ` ${draft.note}` : ''}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <button type="button" onClick={draft.restore}
          className="inline-flex items-center gap-1.5 rounded-md bg-getmeds-blue px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90">
          <RotateCcw className="h-3.5 w-3.5" /> Restore
        </button>
        <button type="button" onClick={draft.discard}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-ink-secondary hover:text-ink-primary">
          <X className="h-3.5 w-3.5" /> Discard
        </button>
      </div>
    </div>
  );
};

export default DraftBanner;
