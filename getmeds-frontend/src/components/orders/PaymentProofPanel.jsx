import React, { useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  Receipt, Upload, FileText, ShieldCheck, XCircle, Clock, AlertCircle, RefreshCw, Camera, Paperclip, Download, Trash2, ZoomIn,
} from 'lucide-react';
import client from '../../api/client';
import { useAuth } from '../../hooks/useAuth';
import { usePasteImage } from '../../hooks/usePasteImage';
import { formatPHT } from '../../utils/dateUtils';
import { ATTACHMENT_TYPES, attachmentLabel } from '../../constants/attachmentTypes';
import UploadConfirmModal from './UploadConfirmModal';
import ProofReading from './ProofReading';
import AttachmentLightbox from './AttachmentLightbox';

/**
 * Attachments for one order: proof of payment, and everything else.
 *
 * Sep 4, 2026, generalized Sep 5, 2026.
 *
 * ── What changed on Sep 5 ───────────────────────────────────────────────────
 *
 * This was a single "proof of payment" slot — at most one per order. It is
 * now a typed, multi-file list, matching Zoho's own "Attach File(s) to Sales
 * Order" on the Sales Order screen: every file is tagged 'payment_proof' or
 * 'other' at upload. 'other' files are purely informational — nothing here
 * (or anywhere else) verifies, rejects, or notifies Finance about them; they
 * just sit on the order as a record. Only 'payment_proof' files go through
 * the review flow described below.
 *
 * ── The upload does NOT go through our API ─────────────────────────────────
 *
 * Three steps, and the middle one talks to Supabase directly:
 *
 *   1. POST /api/orders/:id/attachments/upload-url -> { signedUrl, storagePath }
 *   2. PUT the file to signedUrl                    -> Supabase Storage
 *   3. POST /api/orders/:id/attachments             -> confirm, row is written
 *
 * Step 2 uses plain fetch() rather than the axios client on purpose. The
 * client has our API's baseURL and attaches our Authorization header to every
 * request — both wrong for a signed Supabase URL, and sending our JWT to
 * another origin is not something to do by accident.
 *
 * The reason for the detour at all: Vercel caps a function's request body at
 * 4.5 MB, and a phone photo is routinely 3-8 MB. Posting the file to our own
 * API would fail for roughly half of real slips — and would pass every test
 * written against a small fixture image.
 *
 * If step 2 succeeds and step 3 never runs (tab closed, connection dropped),
 * the result is an orphaned object in a private bucket and no database row:
 * the order simply shows nothing new and the rep uploads again. That is the
 * safe direction to fail.
 *
 * Approving a proof is NOT here. Finance approves it by verifying the ORDER at
 * ready_for_finance_verified — the decision that already gates invoicing — so
 * this panel only ever shows the outcome. Rejecting one IS a separate action,
 * but it lives in FinanceQueuePage (Finance works from their queue, not from
 * inside an order they're not currently deciding on) — this panel stays
 * read/upload only, same as before.
 */

// Sep 12, 2026: the type list moved to constants/attachmentTypes.js. This
// file used to carry its own three-entry copy, so a Guarantee Letter,
// Prescription or Valid ID uploaded on the order form was displayed here as
// "Other attachment".
const MAX_BYTES = 15 * 1024 * 1024;
const ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,' +
  'application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,' +
  'application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';



const PROOF_STATUS = {
  pending: {
    label: 'Awaiting Finance check',
    icon: Clock,
    className: 'bg-state-warning-light text-amber-950 border-state-warning',
  },
  verified: {
    label: 'Verified by Finance',
    icon: ShieldCheck,
    className: 'bg-pharmacy-green/15 text-pharmacy-green-dark border-pharmacy-green/40',
  },
  rejected: {
    label: 'Rejected by Finance',
    icon: XCircle,
    className: 'bg-state-error-light text-red-800 border-state-error/40',
  },
};

const NO_PROOF_REASONS = {
  on_payment_terms:  'Customer is on payment terms',
  payment_to_follow: 'Payment to follow',
  paid_no_slip:      'Paid — no slip issued',
  other:             'Other',
};

const prettySize = (bytes) => {
  if (!bytes && bytes !== 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

/**
 * Sep 19, 2026: "medrep will add note why they want to delete an attachment
 * and management should check the reason and approve it" — an attachment was
 * permanent once uploaded until now. This never deletes anything itself; it
 * only asks. decideDelete (Management/admin only) is the one write that can
 * actually remove it.
 */
const DELETE_STATUS = {
  requested: {
    label: 'Deletion requested — awaiting Management',
    icon: Trash2,
    className: 'bg-state-warning-light text-amber-950 border-state-warning',
  },
  rejected: {
    label: 'Deletion request declined',
    icon: XCircle,
    className: 'bg-slate-100 text-ink-secondary border-slate-300',
  },
};

/** One attachment row — a proof of payment (with its review status) or an
 * 'other' file (informational, no status to show). */
const AttachmentCard = ({
  attachment, orderGetmedsId, onRefetch, isFetching,
  canRequestDelete, canDecideDelete, onRequestDelete, onDecideDelete, deleteBusy,
}) => {
  const isProof = attachment.file_type === 'payment_proof';
  const isImage = attachment.content_type?.startsWith('image/');
  const stage = isProof ? PROOF_STATUS[attachment.status] : null;
  const StageIcon = stage?.icon;

  const [requestingDelete, setRequestingDelete] = useState(false);
  const [deleteReason, setDeleteReason] = useState('');
  // Dec 15, 2026: an image opens in the in-app preview (zoom + rotate), not a new tab.
  const [previewing, setPreviewing] = useState(false);
  const [decliningDelete, setDecliningDelete] = useState(false);
  const [declineNote, setDeclineNote] = useState('');

  const deletionStage = DELETE_STATUS[attachment.deletion_status];
  const DeletionIcon = deletionStage?.icon;

  return (
    <div className="rounded-lg border border-slate-200 overflow-hidden bg-surface">
      {deletionStage && (
        <div className={`flex items-start gap-2 px-3 py-2 text-xs border-b ${deletionStage.className}`}>
          <DeletionIcon className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{deletionStage.label}</p>
            <p className="opacity-90 mt-0.5">
              {attachment.deletion_status === 'requested' ? 'Reason: ' : 'Asked because: '}
              {attachment.deletion_reason}
            </p>
            {attachment.deletion_status === 'rejected' && attachment.deletion_decision_note && (
              <p className="opacity-90 mt-0.5">Management said: {attachment.deletion_decision_note}</p>
            )}
            {attachment.deletion_status === 'requested' && canDecideDelete && !decliningDelete && (
              <div className="flex gap-2 mt-1.5">
                <button
                  type="button"
                  disabled={deleteBusy}
                  onClick={() => onDecideDelete(attachment.id, true, null)}
                  className="px-2.5 py-1 rounded bg-state-error text-white text-[11px] font-semibold hover:opacity-90 disabled:opacity-50"
                >
                  Approve — delete it
                </button>
                <button
                  type="button"
                  disabled={deleteBusy}
                  onClick={() => setDecliningDelete(true)}
                  className="px-2.5 py-1 rounded border border-slate-300 bg-white text-[11px] font-semibold text-ink-secondary hover:bg-surface disabled:opacity-50"
                >
                  Decline
                </button>
              </div>
            )}
            {attachment.deletion_status === 'requested' && canDecideDelete && decliningDelete && (
              <div className="mt-1.5 space-y-1.5">
                <textarea
                  autoFocus
                  rows={2}
                  value={declineNote}
                  onChange={(e) => setDeclineNote(e.target.value)}
                  placeholder="Why keep it? (optional, the requester sees this)"
                  className="w-full text-xs rounded border border-slate-300 px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-getmeds-blue"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={deleteBusy}
                    onClick={() => { onDecideDelete(attachment.id, false, declineNote.trim() || null); setDecliningDelete(false); setDeclineNote(''); }}
                    className="px-2.5 py-1 rounded bg-getmeds-blue text-white text-[11px] font-semibold hover:opacity-90 disabled:opacity-50"
                  >
                    Confirm decline
                  </button>
                  <button
                    type="button"
                    onClick={() => { setDecliningDelete(false); setDeclineNote(''); }}
                    className="px-2.5 py-1 rounded border border-slate-300 bg-white text-[11px] text-ink-secondary hover:bg-surface"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {isProof ? (
        <div className={`flex items-start gap-2 px-3 py-2 text-xs border-b ${stage.className}`}>
          <StageIcon className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <div>
            <p className="font-semibold">{stage.label}</p>
            {attachment.status === 'pending' && (
              <p className="opacity-90 mt-0.5">Finance will check this when they verify the order for invoicing.</p>
            )}
            {attachment.status === 'rejected' && attachment.rejection_reason && (
              <p className="opacity-90 mt-0.5">Reason: {attachment.rejection_reason} — upload a corrected copy below.</p>
            )}
            {attachment.status === 'verified' && (
              <p className="opacity-90 mt-0.5">Verified alongside the order's finance check. This record is now final.</p>
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 px-3 py-2 text-xs border-b border-slate-200 bg-slate-50 text-ink-secondary">
          <Paperclip className="w-3.5 h-3.5 shrink-0" />
          <span className="font-semibold">{attachmentLabel(attachment.file_type)}</span>
          <span className="opacity-80">
            {attachment.file_type === 'prescription'
              ? '— reviewed by Pharmacy'
              : '— informational only, not reviewed by Finance'}
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 p-3">
        {[
          ['File', attachment.file_name || '—'],
          ['Size', prettySize(attachment.file_size)],
          ['Uploaded By', attachment.uploaded_by_name || '—'],
          ['Uploaded At', attachment.uploaded_at ? formatPHT(attachment.uploaded_at) : '—'],
          ...(isProof ? [
            ['Verified By', attachment.verified_by_name || '—'],
            ['Verified At', attachment.verified_at ? formatPHT(attachment.verified_at) : '—'],
          ] : []),
        ].map(([label, val]) => (
          <div key={label} className="bg-white rounded p-2.5 border border-slate-100">
            <p className="text-xs font-medium text-ink-secondary uppercase mb-1">{label}</p>
            <div className="text-sm text-ink-primary font-medium break-words">{val}</div>
          </div>
        ))}
      </div>

      {/* The view URL is signed and short-lived — minted per request by the
          API, never stored. A stale tab will 403 on the image; Refresh mints
          a new one. */}
      <div className="px-3 py-2 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-ink-primary">Attached document</span>
        <div className="flex items-center gap-3">
          {/* Sep 19, 2026: "add download feature for all users to download
              attachments" — the same signed URL as the view above, minted
              with Content-Disposition: attachment so this saves the file
              instead of opening it. No role check beyond canUpload's own
              ownership rule above this component — anyone who can see a
              file here can save it. */}
          {attachment.downloadUrl && (
            <a
              href={attachment.downloadUrl}
              className="flex items-center gap-1.5 text-xs text-ink-secondary hover:text-ink-primary"
            >
              <Download className="w-3.5 h-3.5" /> Download
            </a>
          )}
          {isImage && (
            <button
              type="button"
              onClick={() => setPreviewing(true)}
              className="flex items-center gap-1.5 text-xs text-getmeds-blue hover:text-getmeds-blue-dark font-semibold"
            >
              <ZoomIn className="w-3.5 h-3.5" /> Preview
            </button>
          )}
          <button
            onClick={onRefetch}
            className="flex items-center gap-1.5 text-xs text-ink-secondary hover:text-ink-primary"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isFetching ? 'animate-spin' : ''}`} /> Refresh link
          </button>
        </div>
      </div>
      {isImage ? (
        <button
          type="button"
          onClick={() => setPreviewing(true)}
          title="Click to preview — zoom and rotate"
          className="block w-full bg-white cursor-zoom-in"
        >
          <img
            // Sep 23, 2026 (Priority 2): this max-h-96 preview was loading
            // the full original every time — request a resized rendition
            // instead (still generous enough for a receipt/screenshot to
            // stay readable). Opening the link itself still goes to the
            // full-size original.
            src={`${attachment.viewUrl}&w=1000`}
            alt={`${isProof ? 'Proof of payment' : 'Attachment'} for ${orderGetmedsId || 'this order'}`}
            className="max-h-96 w-auto mx-auto"
          />
        </button>
      ) : (
        <div className="p-6 text-center">
          <FileText className="w-10 h-10 mx-auto mb-2 text-ink-secondary/50" />
          <a
            href={attachment.viewUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm font-semibold text-getmeds-blue underline"
          >
            Open {attachment.file_name || 'document'}
          </a>
        </div>
      )}

      {/* "add delete feature on attachments, medrep will add note why they
          want to delete" — hidden once a request is already pending
          (the banner above covers that) or already declined without a
          fresh reason to give. */}
      {canRequestDelete && attachment.deletion_status !== 'requested' && !requestingDelete && (
        <div className="px-3 py-2 border-t border-slate-200">
          <button
            type="button"
            onClick={() => setRequestingDelete(true)}
            className="flex items-center gap-1.5 text-xs text-state-error hover:underline"
          >
            <Trash2 className="w-3.5 h-3.5" /> Request deletion
          </button>
        </div>
      )}
      {requestingDelete && (
        <div className="px-3 py-2 border-t border-slate-200 bg-state-error-light/40 space-y-1.5">
          <label className="block text-xs font-semibold text-red-900">Why should this be deleted?</label>
          <textarea
            autoFocus
            rows={2}
            value={deleteReason}
            onChange={(e) => setDeleteReason(e.target.value)}
            placeholder="e.g. wrong file, attached to the wrong order"
            className="w-full text-sm rounded border border-red-300 px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-red-400"
          />
          <p className="text-[11px] text-ink-secondary">
            Management sees this and decides — the file stays until they approve it.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={!deleteReason.trim() || deleteBusy}
              onClick={() => { onRequestDelete(attachment.id, deleteReason.trim()); setRequestingDelete(false); setDeleteReason(''); }}
              className="px-3 py-1.5 rounded-md bg-state-error text-white text-xs font-semibold disabled:opacity-50"
            >
              Send request
            </button>
            <button
              type="button"
              onClick={() => { setRequestingDelete(false); setDeleteReason(''); }}
              className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-xs text-ink-secondary"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {previewing && <AttachmentLightbox attachment={attachment} onClose={() => setPreviewing(false)} />}
    </div>
  );
};

const PaymentProofPanel = ({ orderId, order }) => {
  const qc = useQueryClient();
  const { user } = useAuth();
  const cameraRef = useRef(null);
  const fileRef = useRef(null);
  const [uploading, setUploading] = useState(false);
  const [uploadType, setUploadType] = useState('payment_proof');

  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ['order-attachments', orderId],
    queryFn: async () => {
      const res = await client.get(`/api/orders/${orderId}/attachments`);
      return res.data?.data?.attachments || [];
    },
    // Sep 23, 2026: this used to have no staleTime, so the global default
    // (0 — stale immediately) meant every mount refetched, and every
    // refetch re-minted signed URLs. That was harmless on its own once the
    // URLs became deterministic (attachmentLinkService.js) — same
    // attachment, same URL either way — but there's no reason to hit the
    // network at all just from switching to this tab and back within a
    // few minutes. The "Refresh link" button (below) still forces a real
    // refetch on demand.
    staleTime: 5 * 60 * 1000,
  });

  const attachments = data || [];
  const proofAttachments = attachments.filter(a => a.file_type === 'payment_proof');
  const otherAttachments = attachments.filter(a => a.file_type !== 'payment_proof');
  const latestProof = proofAttachments[0] || null; // list is uploaded_at DESC

  // Mirrors the server's canAttach in paymentProof.controller.js, and the
  // ownership check getById already applies. The server is the authority —
  // this only decides whether to show the control.
  //
  // Sep 5, 2026: management added — they can create/submit an order on a
  const role = (user?.role || '').toLowerCase();
  const isOwnerOrRaiser = (order?.medrep_id != null && Number(order.medrep_id) === Number(user?.id)) ||
                          (order?.raised_by_id != null && Number(order.raised_by_id) === Number(user?.id));
  // Nov 10, 2026: Team Leaders / Leaders can attach lacking documents on behalf of their salespersons.
  const canUpload =
    role === 'admin' || role === 'management' || role === 'team_lead' || isOwnerOrRaiser;

  // A verified proof "locks" new proof-of-payment uploads the same way it
  // always has — it is the evidence Finance already cleared the order on.
  // 'other' files never lock; they can be added any time.
  const proofLocked = latestProof?.status === 'verified';

  // Sep 19, 2026: who can request an attachment's deletion (same population
  // as canUpload — the file is theirs to ask about either way) and who can
  // decide one (Management/admin only — the server's requireRole is the real
  // gate, this only controls whether the buttons show).
  const canRequestDelete = canUpload;
  const canDecideDelete = role === 'admin' || role === 'management';

  const requestDeleteMutation = useMutation({
    mutationFn: ({ attachmentId, reason }) =>
      client.post(`/api/orders/${orderId}/attachments/${attachmentId}/request-delete`, { reason }).then(r => r.data),
    onSuccess: () => {
      toast.success('Deletion requested — Management will review it.');
      qc.invalidateQueries({ queryKey: ['order-attachments', orderId] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not send that request'),
  });

  const decideDeleteMutation = useMutation({
    mutationFn: ({ attachmentId, approved, note }) =>
      client.post(`/api/orders/${orderId}/attachments/${attachmentId}/decide-delete`, { approved, note }).then(r => r.data),
    onSuccess: (res) => {
      if (res.data?.deleted) {
        toast.success(
          res.data?.stillOnZoho
            ? `Deleted. It was already on Zoho Sales Order ${res.data.zohoSoNumber || ''} — remove it there too.`
            : 'Deleted.'
        );
      } else {
        toast.success('Declined — the attachment was kept.');
      }
      qc.invalidateQueries({ queryKey: ['order-attachments', orderId] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not record that decision'),
  });

  // Sep 18, 2026: a file no longer uploads the instant it's picked — this
  // holds it until confirmed. A proof-of-payment upload reopens a Finance
  // hold the moment it lands (financeHoldService.js's "any attachment
  // reopens a Finance hold"), and pasting a screenshot makes picking the
  // wrong one a one-keystroke mistake rather than a browse-and-click one.
  const [pending, setPending] = useState(null); // { file, fileType } | null

  const uploadMutation = useMutation({
    mutationFn: async ({ file, fileType }) => {
      // 1. ask our API where this file may go
      const { data: urlRes } = await client.post(`/api/orders/${orderId}/attachments/upload-url`, {
        contentType: file.type,
        fileName: file.name,
        fileSize: file.size,
        file_type: fileType,
      });
      const { signedUrl, storagePath } = urlRes.data;

      // 2. straight to Supabase — see the header note
      const put = await fetch(signedUrl, {
        method: 'PUT',
        headers: { 'content-type': file.type },
        body: file,
      });
      if (!put.ok) {
        throw new Error(`Upload to storage failed (${put.status}). Nothing was recorded — please try again.`);
      }

      // 3. confirm, which is what actually writes the row
      const { data: confirmRes } = await client.post(`/api/orders/${orderId}/attachments`, {
        storagePath,
        fileName: file.name,
        contentType: file.type,
        fileSize: file.size,
        file_type: fileType,
      });
      return confirmRes.data;
    },
    onSuccess: (data, variables) => {
      const base = variables.fileType === 'payment_proof' ? 'Proof of payment uploaded.' : 'File attached.';
      // Sep 8, 2026: `attach` also best-effort pushes this file to the
      // matching Zoho Sales Order (once one exists) — reflect whether that
      // part actually landed, same idea as ClientsPage's TIN save toast.
      if (data?.zoho_pushed) {
        toast.success(`${base} Also added to the Zoho Sales Order.`);
      } else if (data?.zoho_error) {
        toast.success(base);
        toast.error(`Could not add it to the Zoho Sales Order: ${data.zoho_error}`);
      } else {
        toast.success(base);
      }
      qc.invalidateQueries({ queryKey: ['order-attachments', orderId] });
      qc.invalidateQueries({ queryKey: ['order-payment-proof', orderId] });
      qc.invalidateQueries({ queryKey: ['order', String(orderId)] });
      setPending(null);
    },
    onError: (err) => {
      toast.error(err.response?.data?.error?.message || err.message || 'Upload failed');
      setPending(null);
    },
    onSettled: () => setUploading(false),
  });

  // Sep 5, 2026 (2): pulled out of onPick so a drop event (desktop
  // drag-and-drop) can share the same size check / mutate call.
  // Sep 18, 2026: stages the file for confirmation instead of uploading it
  // straight away — see `pending` above. Refused while an earlier confirmed
  // upload is still in flight: click/drop are already disabled during that
  // window (dropDisabled/disabled props below), but paste has no such
  // built-in gate, and without this a paste landing mid-upload would stage a
  // new `pending` that the in-flight mutation's onSuccess/onError then wipes
  // out from under the rep before they ever got to confirm it.
  const processFile = (file) => {
    if (!file || uploading) return;
    if (file.size > MAX_BYTES) {
      toast.error(`That file is ${prettySize(file.size)}. The limit is ${MAX_BYTES / 1024 / 1024} MB.`);
      return;
    }
    setPending({ file, fileType: uploadType });
  };

  const onPick = (e) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // so picking the same file twice still fires onChange
    processFile(file);
  };

  // Sep 5, 2026 (2): drag-and-drop for desktop, alongside the click-to-choose
  // buttons kept for mobile below — same split as OrderForm's attach control.
  const [isDragActive, setIsDragActive] = useState(false);
  const dropDisabled = uploading || (uploadType === 'payment_proof' && proofLocked);
  const handleDragOver = (e) => {
    e.preventDefault();
    if (!dropDisabled) setIsDragActive(true);
  };
  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragActive(false);
  };
  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragActive(false);
    if (dropDisabled) return;
    processFile(e.dataTransfer.files?.[0]);
  };

  // Sep 18, 2026: paste a copied image straight in, no click first — same
  // processFile() every other path uses, so it gets the same size check and
  // confirmation. Window-level (see usePasteImage.js's header note): the
  // drop zone's own click opens a file dialog, which stole the paste target
  // every time an onPaste was bound there instead.
  usePasteImage(processFile, { disabled: dropDisabled || !canUpload });

  const confirmUpload = () => {
    if (!pending) return;
    setUploading(true);
    uploadMutation.mutate(pending);
  };

  if (isLoading) {
    return (
      <div className="flex justify-center py-8">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-getmeds-blue" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* ── Nothing attached yet ───────────────────────────────────────── */}
      {attachments.length === 0 && (
        <div className="space-y-3">
          <div className="text-center py-6 text-ink-secondary">
            <Receipt className="w-10 h-10 mx-auto mb-2 text-ink-secondary/50" />
            <p className="text-sm">No files attached to this order.</p>
            {!canUpload && (
              <p className="text-xs mt-1">
                Only the MedRep who raised this order, their Team Leader, or management can attach one.
              </p>
            )}
          </div>
        </div>
      )}

      {/* The reason given at order creation for having no proof of payment.
          Shown whenever there is no proof-type file on the order yet, even if
          'other' files are attached — the reason and 'other' attachments are
          independent of each other. */}
      {!latestProof && (
        order?.no_payment_proof_reason ? (
          <div className="flex items-start gap-2 rounded-md border border-slate-200 bg-surface px-3 py-2 text-xs text-ink-secondary">
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold text-ink-primary">
                Reason given: {NO_PROOF_REASONS[order.no_payment_proof_reason] || order.no_payment_proof_reason}
              </p>
              {order.no_payment_proof_note && (
                <p className="mt-0.5">{order.no_payment_proof_note}</p>
              )}
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded-md border border-slate-200 bg-surface px-3 py-2 text-xs text-ink-secondary">
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <p>No reason on file — this order predates the requirement.</p>
          </div>
        )
      )}

      {/* ── Proof(s) of payment ────────────────────────────────────────── */}
      {proofAttachments.map((a) => (
        <AttachmentCard
          key={a.id}
          attachment={a}
          orderGetmedsId={order?.getmeds_order_id}
          onRefetch={refetch}
          isFetching={isFetching}
          canRequestDelete={canRequestDelete}
          canDecideDelete={canDecideDelete}
          onRequestDelete={(attachmentId, reason) => requestDeleteMutation.mutate({ attachmentId, reason })}
          onDecideDelete={(attachmentId, approved, note) => decideDeleteMutation.mutate({ attachmentId, approved, note })}
          deleteBusy={requestDeleteMutation.isPending || decideDeleteMutation.isPending}
        />
      ))}

      {/* ── Other attachments ──────────────────────────────────────────── */}
      {otherAttachments.map((a) => (
        <AttachmentCard
          key={a.id}
          attachment={a}
          orderGetmedsId={order?.getmeds_order_id}
          onRefetch={refetch}
          isFetching={isFetching}
          canRequestDelete={canRequestDelete}
          canDecideDelete={canDecideDelete}
          onRequestDelete={(attachmentId, reason) => requestDeleteMutation.mutate({ attachmentId, reason })}
          onDecideDelete={(attachmentId, approved, note) => decideDeleteMutation.mutate({ attachmentId, approved, note })}
          deleteBusy={requestDeleteMutation.isPending || decideDeleteMutation.isPending}
        />
      ))}

      {/* ── Upload / attach another ────────────────────────────────────── */}
      {canUpload && (
        <div className="rounded-lg border border-slate-200 bg-surface p-4">
          <p className="text-xs font-semibold text-ink-primary mb-2">
            Attach File(s) to Sales Order
          </p>
          <p className="text-xs text-ink-secondary mb-3">
            A deposit slip, transfer screenshot, purchase order, or any other file worth attaching. Up to{' '}
            {MAX_BYTES / 1024 / 1024} MB each. Multi-page paperwork goes in as one PDF.
          </p>

          <div className="mb-3">
            <label className="block text-xs font-semibold text-ink-primary mb-1.5">Attach as</label>
            <select
              value={uploadType}
              onChange={(e) => setUploadType(e.target.value)}
              disabled={uploading || (uploadType === 'payment_proof' && proofLocked)}
              className="w-full sm:w-auto text-sm border border-slate-300 rounded-lg px-2.5 py-2 bg-white text-ink-primary disabled:opacity-50"
            >
              {ATTACHMENT_TYPES.map(t => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
          </div>

          {uploadType === 'payment_proof' && proofLocked ? (
            <div className="flex items-start gap-2 text-xs text-ink-secondary bg-white border border-slate-200 rounded-lg p-3">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <p>
                A verified proof of payment cannot be replaced — it is the evidence Finance cleared this order
                for invoicing on. If it is wrong, ask Finance to reject it; the upload control comes back.
              </p>
            </div>
          ) : (
            <>
              {/* Two inputs rather than one: `capture` forces the camera on
                  mobile, which is right when the rep is at the door and wrong
                  when the photo was taken earlier and is sitting in the
                  gallery. */}
              <input ref={cameraRef} type="file" accept={ACCEPT} capture="environment" onChange={onPick} className="hidden" />
              <input ref={fileRef} type="file" accept={ACCEPT} onChange={onPick} className="hidden" />

              {/* Sep 5, 2026 (2): desktop drag-and-drop zone, click-to-choose
                  pair kept for mobile below — same split as OrderForm.jsx's
                  attach control. */}
              <label
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`hidden sm:flex flex-col items-center justify-center gap-1 border-2 border-dashed rounded-lg py-5 px-3 text-center cursor-pointer transition-colors ${
                  isDragActive
                    ? 'border-getmeds-blue bg-getmeds-blue/10'
                    : 'border-slate-300 hover:border-getmeds-blue hover:bg-getmeds-blue/5'
                }`}
              >
                <Upload className="w-4 h-4 text-ink-secondary" />
                <p className="text-xs text-ink-secondary">
                  <span className="font-semibold text-getmeds-blue">Drag & drop a file here</span>, click to browse, or paste a
                  copied image (Ctrl+V)
                </p>
                <input type="file" accept={ACCEPT} onChange={onPick} className="hidden" disabled={uploading} />
              </label>

              <div className="grid grid-cols-2 gap-2 sm:hidden">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => cameraRef.current?.click()}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-getmeds-blue text-white text-xs font-semibold hover:opacity-90 disabled:opacity-50 shadow-sm"
                >
                  <Camera className="w-3.5 h-3.5" />
                  {uploading ? 'Uploading…' : 'Take photo'}
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileRef.current?.click()}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 bg-white text-ink-secondary text-xs font-semibold hover:bg-surface disabled:opacity-50 shadow-sm"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {uploading ? 'Uploading…' : 'Choose file'}
                </button>
              </div>

              {uploading && (
                <p className="text-xs text-ink-secondary mt-2">
                  Sending the file to storage. Large photos over a mobile connection can take a moment — don't close this tab.
                </p>
              )}
            </>
          )}
        </div>
      )}

      {pending && (
        <UploadConfirmModal
          files={[pending.file]}
          title="Attach this file?"
          asLabel={attachmentLabel(pending.fileType)}
          extra={pending.fileType === 'payment_proof' ? <ProofReading file={pending.file} orderTotal={order?.total_amount ?? null} /> : null}
          note={
            pending.fileType === 'payment_proof'
              ? order?.status === 'on_hold'
                ? 'This order is on hold. Uploading a proof of payment sends it back to Finance for re-check.'
                : 'Finance will check this against the order when they verify it for invoicing.'
              : null
          }
          onCancel={() => setPending(null)}
          onConfirm={confirmUpload}
          confirming={uploading}
        />
      )}
    </div>
  );
};

export default PaymentProofPanel;
