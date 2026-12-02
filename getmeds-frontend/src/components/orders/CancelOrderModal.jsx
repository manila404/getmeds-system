import React, { useState } from 'react';
import Modal from '../ui/Modal';

const DISPATCH_REASONS = [
  'Order already cancelled in Zoho / by customer',
  'Duplicate Sales Order',
  'Items out of stock — customer cancelled',
  'Customer refused delivery / unreachable',
];

const MEDREP_REASONS = [
  'Customer / patient cancelled the order',
  'Duplicate order encoded by mistake',
  'Customer requested changes — re-encoding fresh order',
  'Unable to complete payment / prescription',
];

const OTHER = '__other__';

/**
 * Dec 2, 2026: Two-way cancel request modal shared by Dispatch and MedRep.
 * - From Dispatch: sends DISPATCH_CANCEL_REQUESTED and alerts the MedRep to confirm or keep.
 * - From MedRep: sends MEDREP_CANCEL_REQUESTED and highlights the order in red on Dispatch to confirm.
 */
const CancelOrderModal = ({ order, side = 'medrep', onClose, onSubmit, saving }) => {
  const presets = side === 'dispatch' ? DISPATCH_REASONS : MEDREP_REASONS;
  const [choice, setChoice] = useState(presets[0]);
  const [other, setOther] = useState('');
  const [notes, setNotes] = useState('');
  const [needsRefund, setNeedsRefund] = useState(false);

  const base = choice === OTHER ? other.trim() : choice;
  const reason = [base, notes.trim()].filter(Boolean).join(' — ');

  return (
    <Modal isOpen onClose={onClose} title={`Cancel Order ${order.getmeds_order_id}`}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (base) onSubmit({ reason, needs_refund: needsRefund });
        }}
      >
        <div className="rounded-md bg-red-50 border border-red-200 p-3 text-xs text-red-900">
          {side === 'dispatch' ? (
            <>
              <strong className="block font-semibold">Requires MedRep Confirmation</strong>
              <span>
                This will alert the MedRep (<strong>{order.medrep_name || 'assigned MedRep'}</strong>) so they can confirm or keep the order active.
              </span>
            </>
          ) : (
            <>
              <strong className="block font-semibold">Requires Dispatch Confirmation</strong>
              <span>
                This will alert Dispatch and highlight <strong>{order.getmeds_order_id}</strong> in red on the Dispatch Board so they can confirm the cancellation.
              </span>
            </>
          )}
        </div>

        <fieldset className="space-y-1.5">
          <legend className="text-[11px] font-bold uppercase tracking-wide text-ink-secondary mb-1">
            Reason *
          </legend>
          {presets.map((r) => (
            <label key={r} className="flex items-center gap-2 text-sm text-ink-primary cursor-pointer">
              <input type="radio" name="cancel-req-reason" checked={choice === r} onChange={() => setChoice(r)} />
              <span>{r}</span>
            </label>
          ))}
          <label className="flex items-center gap-2 text-sm text-ink-primary cursor-pointer">
            <input type="radio" name="cancel-req-reason" checked={choice === OTHER} onChange={() => setChoice(OTHER)} />
            <span>Other</span>
          </label>
          {choice === OTHER && (
            <input
              autoFocus
              required
              value={other}
              onChange={(e) => setOther(e.target.value)}
              maxLength={300}
              placeholder="Type cancellation reason..."
              className="ml-6 w-[calc(100%-1.5rem)] border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500"
            />
          )}
        </fieldset>

        <label className="block">
          <span className="block text-[11px] font-bold uppercase tracking-wide text-ink-secondary mb-1">
            Additional note (optional)
          </span>
          <input
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={190}
            placeholder="e.g. Already voided in Zoho / customer called at 8:30 AM"
            className="w-full border border-slate-300 rounded px-2 py-1.5 text-sm focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500"
          />
        </label>

        <label className="flex items-center gap-2 text-xs text-ink-primary pt-1 cursor-pointer">
          <input
            type="checkbox"
            checked={needsRefund}
            onChange={(e) => setNeedsRefund(e.target.checked)}
            className="rounded border-slate-300 text-red-600 focus:ring-red-500"
          />
          <span>Customer already paid and needs a Finance refund</span>
        </label>

        <div className="mt-4 flex justify-end gap-2 pt-2 border-t border-slate-100">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-sm border border-slate-300 text-ink-secondary rounded hover:bg-surface"
          >
            Back
          </button>
          <button
            type="submit"
            disabled={saving || !base}
            className="px-3 py-1.5 text-sm font-semibold bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50"
          >
            {saving ? 'Sending…' : side === 'dispatch' ? 'Request Cancel (Alert MedRep)' : 'Request Cancel (Alert Dispatch)'}
          </button>
        </div>
      </form>
    </Modal>
  );
};

export default CancelOrderModal;
