import React, { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Printer, CheckCircle2, AlertTriangle, PauseCircle, PlayCircle, Camera, Truck, Clipboard, Pencil, Ban } from 'lucide-react';
import client from '../../api/client';
import { formatPHT } from '../../utils/dateUtils';
import { useAuth } from '../../hooks/useAuth';
import { onPasteImage } from '../../hooks/usePasteImage';
import UploadConfirmModal from '../orders/UploadConfirmModal';
import FulfillActionButton from './FulfillActionButton';

const DR_WORKFLOW_UI = import.meta.env.VITE_DR_WORKFLOW === 'true';

/**
 * Print the delivery slip, and confirm the order for delivery.
 *
 * Sep 15, 2026. Dispatch prints the slip, checks the address on it, and
 * presses Confirm. Confirming only records who and when (on the order's
 * timeline) — it changes no status and sends nothing to Zoho.
 */

// Finance has confirmed these and the parcel has not left — the same list the
// server accepts a confirmation for (dispatch.controller.js FINANCE_CONFIRMED).
const FINANCE_CONFIRMED_STATUSES = ['ready_for_draft_invoice', 'ready_for_invoice_sent', 'ready_for_dispatch', 'picking_packing'];
// Where "Confirm for delivery" is offered — the same as the server accepts
// (dispatch.controller.js DELIVERY_CONFIRMABLE): Finance's confirmation until
// completed, including once Zoho has shipped it.
export const CONFIRMABLE_STATUSES = [...FINANCE_CONFIRMED_STATUSES, 'dispatched', 'tracking_shared'];
// Where the tracking number can be put on hold: before Zoho has a number —
// Finance-confirmed, or shipped without one (dispatch.controller.js TRACKING_HOLDABLE).
export const TRACKING_HOLDABLE_STATUSES = [...FINANCE_CONFIRMED_STATUSES, 'dispatched'];

/**
 * A tracking "number" that is a link (Lalamove's share URL) opens; anything
 * else is text.
 *
 * Sep 15, 2026: shown WHOLE and wrapped — a long link used to run past the
 * edge of its box and read as cut off. `compact` (the Dispatch badge) shows
 * "Open tracking link" instead of the address; the full link is on hover.
 */
export const TrackingValue = ({ value, compact = false }) => {
  const v = String(value || '');
  if (!/^https?:\/\//i.test(v)) return <span className="font-mono break-all">{v}</span>;
  return (
    <a href={v} target="_blank" rel="noopener noreferrer" title={v} className="underline break-all">
      {compact ? 'Open tracking link ↗' : v}
    </a>
  );
};
// Where Dispatch can attach a proof photo: from Finance's confirmation until
// the order is done (paymentProof.controller.js DISPATCH_PROOF_STATUSES).
export const DISPATCH_PROOF_STATUSES = [...TRACKING_HOLDABLE_STATUSES, 'tracking_shared', 'completed'];
// Where a tracking number can be added or updated (dispatch.controller.js
// TRACKING_EDITABLE) — the same span as the proof photo.
export const TRACKING_EDITABLE_STATUSES = DISPATCH_PROOF_STATUSES;

// The file types the server accepts (services/paymentProofStorage.js), minus
// the office documents — a proof here is a photo or a scan.
const PROOF_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf';

/**
 * Sep 15, 2026: one dispatch proof, through the same three steps as every
 * attachment — ask for a signed URL, PUT the file straight to storage (plain
 * fetch, so our session token never goes to another origin), confirm. The
 * server then attaches it to the Zoho Sales Order and tells the MedRep.
 */
async function uploadDispatchProof(orderId, file) {
  const meta = { contentType: file.type, fileName: file.name, fileSize: file.size, file_type: 'dispatch_proof' };
  const { data: urlRes } = await client.post(`/api/orders/${orderId}/attachments/upload-url`, meta);
  const { signedUrl, storagePath } = urlRes.data;
  const put = await fetch(signedUrl, { method: 'PUT', headers: { 'content-type': file.type }, body: file });
  if (!put.ok) throw new Error(`Upload to storage failed (${put.status}). Nothing was recorded — try again.`);
  const { data: res } = await client.post(`/api/orders/${orderId}/attachments`, { ...meta, storagePath });
  return res.data;
}

const escapeHtml = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

function slipHtml({ order }) {
  const e = escapeHtml;
  const contact = order.intake_contact_no || order.contact_number;
  const date = formatPHT(order.sales_order_date || order.created_at, 'date');
  const receiver = String(order.intake_receiver || '').trim();
  const primaryRecipient = receiver || order.customer_name || 'Customer';
  const showCustomerLine = Boolean(order.customer_name) && order.customer_name.trim().toLowerCase() !== primaryRecipient.trim().toLowerCase();

  return `<!doctype html><html><head><meta charset="utf-8"><title>Delivery slip ${e(order.getmeds_order_id)}</title>
<style>
  @page { size: A4; margin: 16mm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 12pt; margin: 0; }
  h1 { font-size: 18pt; margin: 0 0 2mm; letter-spacing: .5px; }
  .meta { font-size: 10.5pt; color: #333; margin-bottom: 6mm; }
  .meta span { margin-right: 6mm; }
  .box { border: 1.5px solid #111; border-radius: 3mm; padding: 5mm 6mm; margin-bottom: 6mm; }
  .label { font-size: 9pt; font-weight: bold; text-transform: uppercase; letter-spacing: 1px; color: #555; margin-bottom: 2mm; }
  .customer { font-size: 15pt; font-weight: bold; }
  .address { font-size: 14pt; margin: 2mm 0 3mm; white-space: pre-wrap; }
  .line { margin: 1mm 0; }
</style></head><body>
  <div class="meta">
    <span><b>Order</b> ${e(order.getmeds_order_id)}</span>
    ${order.zoho_so_number ? `<span><b>SO</b> ${e(order.zoho_so_number)}</span>` : ''}
    <span><b>Date</b> ${e(date)}</span>
  </div>

  <div class="box">
    <div class="label">Deliver to</div>
    <div class="customer">${e(primaryRecipient)}</div>
    <div class="address">${e(order.delivery_address || 'NO DELIVERY ADDRESS ON THIS ORDER')}</div>
    ${showCustomerLine ? `<div class="line"><b>Customer:</b> ${e(order.customer_name)}</div>` : ''}
    ${contact ? `<div class="line"><b>Contact no.:</b> ${e(contact)}</div>` : ''}
    ${order.intake_delivery_method ? `<div class="line"><b>Delivery method:</b> ${e(order.intake_delivery_method)}</div>` : ''}
    ${order.delivery_notes ? `<div class="line"><b>Notes:</b> ${e(order.delivery_notes)}</div>` : ''}
  </div>
</body></html>`;
}

/**
 * Opens the slip in a new window and prints it. The window is opened before
 * the request, inside the click, so a pop-up blocker treats it as the user's.
 */
export async function printDeliverySlip(orderId, onSlipPrinted) {
  const win = window.open('', '_blank');
  if (!win) {
    toast.error('Allow pop-ups for this site to print the delivery slip.');
    return;
  }
  win.document.write('<p style="font-family:Arial;padding:24px">Preparing the delivery slip…</p>');
  try {
    const res = await client.get(`/api/dispatch/orders/${orderId}/slip`);
    win.document.open();
    win.document.write(slipHtml(res.data.data));
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 300);
    if (import.meta.env.VITE_DR_WORKFLOW === 'true') {
      client.post(`/api/dispatch/orders/${orderId}/slip-print`)
        .then(() => { if (onSlipPrinted) onSlipPrinted(); })
        .catch(() => {});
    }
  } catch (err) {
    win.close();
    toast.error(err.response?.data?.error?.message || 'Could not load the delivery slip.');
  }
}

/**
 * Sep 28, 2026: the eligibility logic behind every button below — who can
 * cater, hold, confirm, release, add tracking — pulled out on its own so a
 * caller that wants its own layout (e.g. the icon-only row on the "Confirmed
 * by Finance" card, RecentDispatchPanel.jsx) reads the exact same rules
 * DeliveryActions itself renders from, rather than a second copy that could
 * drift. This does not change any of those rules — same statuses, same role
 * checks — only where the reading of them lives.
 *
 * A plain function, not a hook — RecentDispatchPanel.jsx calls it once per
 * row inside a `.map()`, which a hook cannot be (Rules of Hooks). It takes
 * `user` (from the caller's own `useAuth()`) instead of reading it itself.
 */
export function deliveryActionFlags(order, user, { onConfirm, onHold, onAddTracking, onCater, onReleaseCater, onHoldOrder, onLiftHold } = {}) {
  // Sep 15, 2026: who caters the order — a label, not a lock.
  const role = String(user?.role || '').toLowerCase();
  const catered = order.catered;
  const cateredByMe = Boolean(catered) && String(catered.by_id) === String(user?.id);
  // Oct 19, 2026: also a draft SO still waiting on Finance/Pharmacy — it stays in New draft SOs.
  const isWaitingDraft = order.status === 'ready_for_finance_verified';
  const canCater = Boolean(onCater) && ['dispatch', 'admin'].includes(role) &&
    (TRACKING_EDITABLE_STATUSES.includes(order.status) || isWaitingDraft) && !cateredByMe;
  const canRelease = Boolean(onReleaseCater) && Boolean(catered) && (cateredByMe || ['management', 'admin'].includes(role));
  // Sep 15, 2026: Dispatch's hold — a flag; the order keeps its place.
  const dispatchHold = order.dispatch_hold;
  const canHoldOrder = Boolean(onHoldOrder) && !dispatchHold && CONFIRMABLE_STATUSES.includes(order.status);
  const canLiftHold = Boolean(onLiftHold) && Boolean(dispatchHold);

  const confirmed = Boolean(order.delivery_confirmed_at);
  const stale = confirmed && order.delivery_address_changed;
  const canConfirm = Boolean(onConfirm) && CONFIRMABLE_STATUSES.includes(order.status);
  const hold = order.tracking_hold;
  const entered = order.entered_tracking;
  // The tracking number can be added on any order Dispatch has that does not
  // have one yet — confirmed or not (Sep 15, 2026: Dispatch asked to add it
  // straight from the list). Putting it on hold follows the confirmation (or
  // a shipment from Zoho without a number), since "not ready yet" answers the
  // confirm step.
  const trackingFree =
    !order.tracking_number && !entered && TRACKING_HOLDABLE_STATUSES.includes(order.status);
  const canHold = Boolean(onHold) && trackingFree && !hold &&
    ((confirmed && !stale) || order.status === 'dispatched');
  // Add, or update one Dispatch typed in earlier — never over Zoho's own.
  const canAddTracking = Boolean(onAddTracking) && !order.tracking_number && TRACKING_EDITABLE_STATUSES.includes(order.status);

  return {
    role, catered, cateredByMe, canCater, canRelease, dispatchHold, canHoldOrder, canLiftHold,
    confirmed, stale, canConfirm, hold, entered, trackingFree, canHold, canAddTracking, isWaitingDraft
  };
}

// The hook form, for a component rendering one order of its own (below) —
// reads `user` itself via useAuth(), which a `.map()` callback cannot do.
export function useDeliveryActionFlags(order, handlers) {
  const { user } = useAuth();
  return deliveryActionFlags(order, user, handlers);
}

/**
 * Print + Confirm for one order, or the confirmation already recorded — and,
 * once confirmed, putting the tracking number on hold (Sep 15, 2026).
 */
const DeliveryActions = ({ order, onConfirm, onHold, onAddTracking, onCater, onReleaseCater, onHoldOrder, onLiftHold, onCancelOrder, onConfirmCancel, onDeclineCancel, onFulfill, busy }) => {
  const {
    role, catered, cateredByMe, canCater, canRelease, dispatchHold, canHoldOrder, canLiftHold,
    confirmed, stale, canConfirm, hold, entered, canAddTracking, canHold
  } = useDeliveryActionFlags(order, { onConfirm, onHold, onAddTracking, onCater, onReleaseCater, onHoldOrder, onLiftHold });

  // Nov 23, 2026: once Zoho has shipped the order, its tracking number can
  // still be corrected by Dispatch — updated on the Zoho Shipment itself
  // (POST /zoho-tracking, as in the fulfil window) and the MedRep is told.
  // Split orders keep using the fulfil window, which picks the entity.
  const canEditZohoTracking = ['dispatch', 'admin'].includes(role) &&
    Boolean(order.zoho_shipment_id) && !(order.splits?.length > 0) && !canAddTracking;
  const [editTracking, setEditTracking] = useState(null); // { courier, tracking } | null
  const [savingTracking, setSavingTracking] = useState(false);
  const openEditTracking = () => setEditTracking({
    courier: order.dispatch_courier || order.courier || entered?.courier || order.intake_delivery_method || '',
    tracking: order.tracking_number || entered?.tracking_number || ''
  });
  const saveEditTracking = async () => {
    const courier = editTracking.courier.trim();
    const tracking = editTracking.tracking.trim();
    if (!courier || !tracking) { toast.error('Enter both Mode of Delivery and Tracking Number.'); return; }
    setSavingTracking(true);
    try {
      const { data: res } = await client.post(`/api/dispatch/orders/${order.id}/zoho-tracking`, {
        delivery_method: courier,
        tracking_number: tracking
      });
      toast.success(res?.data?.message || 'Tracking updated in Zoho.');
      setEditTracking(null);
      qc.invalidateQueries({ queryKey: ['dispatch-recent'] });
      qc.invalidateQueries({ queryKey: ['dispatch-queue'] });
      qc.invalidateQueries({ queryKey: ['my-orders'] });
    } catch (err) {
      toast.error(err?.response?.data?.error?.message || 'Could not update the tracking number.');
    } finally {
      setSavingTracking(false);
    }
  };

  // Sep 15, 2026: the proof photo. Several can be picked at once; they go up
  // one after another, and the toast says what reached Zoho.
  //
  // Sep 18, 2026: picking (or pasting) no longer uploads straight away — it
  // stages the file(s) for one confirmation first. This attaches to the
  // Zoho Sales Order and notifies the MedRep the moment it lands, and
  // clipboard paste makes grabbing the wrong screenshot a one-keystroke
  // mistake rather than a browse-and-click one.
  const qc = useQueryClient();
  const fileInput = useRef(null);
  const [uploading, setUploading] = useState(false);
  const [pendingProof, setPendingProof] = useState(null); // File[] | null
  const canUploadProof = DISPATCH_PROOF_STATUSES.includes(order.status);

  const stageProofFiles = (files) => {
    // Refused mid-upload — same race as PaymentProofPanel.jsx's processFile:
    // confirmProofUpload clears `pendingProof` once its batch finishes, which
    // would silently wipe out anything staged in the meantime.
    if (!files.length || uploading) return;
    setPendingProof((prev) => [...(prev || []), ...files]);
  };
  const onProofPicked = (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    stageProofFiles(files);
  };
  // Sep 18, 2026: this button renders once per order — a whole list of them
  // is on screen together on the Dispatch queue — so paste is scoped to
  // whichever one is actually focused, not a window-wide listener every row
  // would answer to at once. It is NOT bound to "Upload proof photo" itself
  // (below): that button's onClick opens the native file dialog, which
  // steals focus to a window outside the page — a paste right after would
  // never reach it. Bound instead to the small paste-only button next to
  // it, which focuses on click and opens nothing.
  const handleProofPaste = onPasteImage((file) => stageProofFiles([file]));

  const confirmProofUpload = async () => {
    const files = pendingProof || [];
    if (!files.length) return;
    setUploading(true);
    let saved = 0;
    const notInZoho = [];
    const failed = [];
    for (const file of files) {
      try {
        const res = await uploadDispatchProof(order.id, file);
        saved += 1;
        if (!res?.zoho_pushed) notInZoho.push(file.name);
      } catch (err) {
        failed.push(`${file.name}: ${err.response?.data?.error?.message || err.message}`);
      }
    }
    setUploading(false);
    setPendingProof(null);
    qc.invalidateQueries({ queryKey: ['finance-order-attachments', order.id] });
    qc.invalidateQueries({ queryKey: ['order-attachments', order.id] });
    if (saved) {
      const where = notInZoho.length
        ? ` Saved, but not attached in Zoho yet: ${notInZoho.join(', ')}.`
        : ' Attached to the Sales Order in Zoho.';
      toast.success(`${saved} proof photo${saved === 1 ? '' : 's'} uploaded.${where} The MedRep was notified.`, { duration: 7000 });
    }
    if (failed.length) toast.error(`Not uploaded — ${failed.join('; ')}`, { duration: 10000 });
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {DR_WORKFLOW_UI && onFulfill && CONFIRMABLE_STATUSES.includes(order.status) && (
        <FulfillActionButton order={order} onClick={onFulfill} disabled={busy} />
      )}
      {dispatchHold && (
        <span
          className="inline-flex items-center gap-1 rounded-md border border-amber-400 bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-950"
          title={`Since ${formatPHT(dispatchHold.at)}`}
        >
          <PauseCircle className="w-3.5 h-3.5" />
          On hold by Dispatch — {dispatchHold.reason}
          <span className="font-normal opacity-80">({dispatchHold.by})</span>
        </span>
      )}
      {canLiftHold && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onLiftHold(order)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-amber-400 bg-white text-xs font-semibold text-amber-900 hover:bg-amber-50 disabled:opacity-50"
        >
          <PlayCircle className="w-3.5 h-3.5" />
          Lift hold
        </button>
      )}
      {catered && (
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold ${
            cateredByMe ? 'border-getmeds-blue/40 bg-getmeds-blue/10 text-getmeds-blue-dark' : 'border-amber-300 bg-amber-50 text-amber-900'
          }`}
          title={`Since ${formatPHT(catered.at)}`}
        >
          👤 {cateredByMe ? 'You are catering this' : `Catered by ${catered.by}`}
        </span>
      )}
      {canCater && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onCater(order)}
          title={catered ? `${catered.by} caters this — catering it takes it over` : 'Handle this order yourself; the rest of Dispatch sees it is yours'}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-getmeds-blue bg-white text-xs font-semibold text-getmeds-blue hover:bg-getmeds-blue/5 disabled:opacity-50"
        >
          {catered ? 'Take over' : 'Cater this order'}
        </button>
      )}
      {canRelease && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onReleaseCater(order)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-semibold text-ink-secondary hover:bg-surface disabled:opacity-50"
        >
          Release
        </button>
      )}
      <button
        type="button"
        onClick={() => printDeliverySlip(order.id)}
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-semibold text-ink-primary hover:bg-surface"
      >
        <Printer className="w-3.5 h-3.5" />
        Print address
      </button>

      {confirmed && !stale && (
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-pharmacy-green">
          <CheckCircle2 className="w-3.5 h-3.5" />
          Confirmed for delivery — {order.delivery_confirmed_by}, {formatPHT(order.delivery_confirmed_at, 'short-datetime')}
        </span>
      )}
      {stale && (
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-800">
          <AlertTriangle className="w-3.5 h-3.5" />
          Address changed since {order.delivery_confirmed_by} confirmed it
        </span>
      )}
      {canConfirm && (!confirmed || stale) && (
        <button
          type="button"
          disabled={busy || order.rx_blocking}
          onClick={() => onConfirm(order)}
          title={order.rx_blocking ? 'The prescription has to be verified by the pharmacist first.' : undefined}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-getmeds-blue text-white text-xs font-semibold hover:bg-getmeds-blue-dark disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <CheckCircle2 className="w-3.5 h-3.5" />
          {stale ? 'Confirm again' : 'Confirm for delivery'}
        </button>
      )}

      {hold && (
        <span
          className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-900"
          title={hold.note || ''}
        >
          <PauseCircle className="w-3.5 h-3.5" />
          Tracking on hold — {hold.reason}
          <span className="font-normal text-amber-900/80">({hold.by}, {formatPHT(hold.at, 'short-datetime')})</span>
        </span>
      )}
      {entered && (
        <span className="inline-flex items-center gap-1 rounded-full border border-teal-200 bg-teal-50 px-2 py-0.5 text-xs font-semibold text-teal-800">
          <Truck className="w-3.5 h-3.5" />
          Tracking: {entered.courier} · <TrackingValue value={entered.tracking_number} compact />
          <span className="font-normal text-teal-800/80">({entered.by}, {formatPHT(entered.at, 'short-datetime')})</span>
        </span>
      )}
      {canAddTracking && (
        <button
          type="button"
          disabled={busy || order.rx_blocking}
          onClick={() => onAddTracking(order)}
          title={order.rx_blocking ? 'The prescription has to be verified by the pharmacist first.' : undefined}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border bg-white text-xs font-semibold disabled:opacity-50 disabled:cursor-not-allowed ${
            hold ? 'border-amber-400 text-amber-900 hover:bg-amber-50' : 'border-slate-300 text-ink-primary hover:bg-surface'
          }`}
        >
          <PlayCircle className="w-3.5 h-3.5" />
          {entered ? 'Update tracking' : 'Add tracking number'}
        </button>
      )}
      {canEditZohoTracking && (
        <button
          type="button"
          disabled={busy || savingTracking}
          onClick={openEditTracking}
          title="Change the courier or tracking number on the Zoho Shipment — the MedRep is told"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-semibold text-ink-primary hover:bg-surface disabled:opacity-50"
        >
          <Pencil className="w-3.5 h-3.5" />
          {order.tracking_number ? 'Edit tracking' : 'Add tracking to Zoho'}
        </button>
      )}
      {editTracking && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/40 p-4" onClick={() => !savingTracking && setEditTracking(null)}>
          <div className="w-full max-w-md rounded-xl bg-white shadow-xl p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
            <div>
              <h3 className="text-sm font-bold text-ink-primary">Edit tracking — {order.getmeds_order_id}</h3>
              <p className="text-xs text-ink-secondary mt-0.5">
                Updates the Zoho Shipment{order.zoho_shipment_number ? ` ${order.zoho_shipment_number}` : ''}. The MedRep is notified.
              </p>
            </div>
            <label className="block text-xs font-semibold text-ink-secondary">
              Mode of Delivery
              <input
                type="text"
                value={editTracking.courier}
                onChange={(e) => setEditTracking((p) => ({ ...p, courier: e.target.value }))}
                maxLength={100}
                placeholder="e.g. Lalamove, J&T Express"
                className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm font-normal text-ink-primary"
              />
            </label>
            <label className="block text-xs font-semibold text-ink-secondary">
              Tracking Number
              <input
                type="text"
                value={editTracking.tracking}
                onChange={(e) => setEditTracking((p) => ({ ...p, tracking: e.target.value }))}
                maxLength={500}
                placeholder="Waybill or Lalamove share link"
                autoFocus
                className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm font-normal text-ink-primary"
              />
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={savingTracking}
                onClick={() => setEditTracking(null)}
                className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingTracking || !editTracking.courier.trim() || !editTracking.tracking.trim()}
                onClick={saveEditTracking}
                className="px-3 py-1.5 rounded-md bg-getmeds-blue text-white text-xs font-semibold hover:bg-getmeds-blue-dark disabled:opacity-50"
              >
                {savingTracking ? 'Saving to Zoho…' : 'Save tracking'}
              </button>
            </div>
          </div>
        </div>
      )}
      {canHold && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onHold(order)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-semibold text-ink-primary hover:bg-surface disabled:opacity-50"
        >
          <PauseCircle className="w-3.5 h-3.5" />
          Hold tracking number
        </button>
      )}

      {canHoldOrder && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onHoldOrder(order)}
          title="Flag it on hold (e.g. an item is out of stock) — it stays here, and the MedRep and Management are told"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-amber-300 bg-white text-xs font-semibold text-amber-900 hover:bg-amber-50 disabled:opacity-50"
        >
          <PauseCircle className="w-3.5 h-3.5" />
          Hold order
        </button>
      )}
      {!['completed', 'cancelled', 'deleted'].includes(order.status) && order.cancel_request?.side === 'medrep' && (
        <>
          {onConfirmCancel && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onConfirmCancel(order)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-red-600 text-white text-xs font-semibold hover:bg-red-700 disabled:opacity-50"
            >
              <Ban className="w-3.5 h-3.5" />
              Confirm Cancel
            </button>
          )}
          {onDeclineCancel && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onDeclineCancel(order)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-semibold text-ink-primary hover:bg-surface disabled:opacity-50"
            >
              Keep Order
            </button>
          )}
        </>
      )}
      {!['completed', 'cancelled', 'deleted'].includes(order.status) && !order.cancel_request && onCancelOrder && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onCancelOrder(order)}
          title="Cancel order — alerts the MedRep to confirm"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-red-300 bg-white text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
        >
          <Ban className="w-3.5 h-3.5" />
          Cancel order
        </button>
      )}
      {canUploadProof && (
        <>
          <input ref={fileInput} type="file" accept={PROOF_ACCEPT} multiple className="hidden" onChange={onProofPicked} />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInput.current?.click()}
            title="Photo of the packed parcel, the waybill or a signed receipt — attached to the Zoho Sales Order, and the MedRep is told"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-semibold text-ink-primary hover:bg-surface disabled:opacity-50"
          >
            <Camera className="w-3.5 h-3.5" />
            {uploading ? 'Uploading…' : 'Upload proof photo'}
          </button>
          {/* Sep 18, 2026: a separate paste target — see handleProofPaste's
              note above for why it can't be the button itself. Click here
              (just focuses it, opens nothing), then Ctrl+V a copied image. */}
          <button
            type="button"
            tabIndex={0}
            disabled={uploading}
            onPaste={handleProofPaste}
            title="Click here, then paste a copied image (Ctrl+V)"
            className="inline-flex items-center justify-center w-7 h-7 rounded-md border border-dashed border-slate-300 bg-white text-ink-secondary hover:border-getmeds-blue hover:text-getmeds-blue disabled:opacity-50"
          >
            <Clipboard className="w-3.5 h-3.5" />
          </button>
        </>
      )}

      {pendingProof?.length > 0 && (
        <UploadConfirmModal
          files={pendingProof}
          title={`Upload proof for ${order.getmeds_order_id}?`}
          note="Attached to the Zoho Sales Order, and the MedRep is notified."
          onCancel={() => setPendingProof(null)}
          onConfirm={confirmProofUpload}
          confirming={uploading}
        />
      )}
    </div>
  );
};

export default DeliveryActions;
