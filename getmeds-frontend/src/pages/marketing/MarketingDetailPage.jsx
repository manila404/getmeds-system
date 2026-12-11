import React, { useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Loader2, Paperclip, CheckCircle2, Circle, XCircle, MinusCircle, Mail, Undo2, Pencil, ArrowLeft, Clock, FileText, Banknote, Wallet, Receipt, Ban, MessageSquare, Printer, CalendarClock, Eye, EyeOff } from 'lucide-react';
import client from '../../api/client';
import JournalForm, { advanceLines, liquidationLines } from './JournalForm';
import RoiCheck from './RoiCheck';
import DecisionControls from './DecisionControls';
import IconAction from '../../components/ui/IconAction';
import ConfirmDialog from '../../components/ui/ConfirmDialog';
import ScanToFill, { val } from '../../components/ui/ScanToFill';
import { STATUS, STEP_STATUS, peso, fmtDate, fmtDateTime, errText, checkFiles, uploadMaFile, printMaForm, REQUEST_TYPE_LABEL, useMarketingLive } from './maShared';
import RomiPanel from './RomiPanel';
import TargetClients, { TargetProgress, TargetWarnings, useCommitmentDate } from './TargetClients';
import FilePreview from './FilePreview';
import { useFormDraft } from '../../hooks/useFormDraft';
import DraftBanner from '../../components/ui/DraftBanner';
import OrderPipeline, { RoleBadge } from '../../components/orders/OrderPipeline';
import { formatPHT } from '../../utils/dateUtils';

/**
 * One Marketing Activity (Dec 3, 2026): the MKTG form, its approval trail, files, Finance's two
 * Zoho Books journals (advance MKTG-#### and liquidation LIQ-####), and the liquidation.
 * What each viewer may do comes from the server (`can`).
 *
 * Dec 4, 2026: laid out like the order page (OrderDetailPage.jsx) — the same header card, the same tabs
 * with Audit Timeline first, the same remarks box, and the trail drawn by the order page's own
 * OrderPipeline (the backend gives the MA's trail the same shape). Where the order page has its
 * Conversation on the right, an MA has its next step, the approver's decision and the approvers.
 */
const REMARK_ACTIONS = new Set(['approved', 'returned', 'rejected', 'returned_by_finance', 'resubmitted', 'withdrawn', 'liquidation_returned']);
const Row = ({ k, children }) => (
  <div className="grid grid-cols-3 gap-3 py-1.5 border-b border-slate-100 text-sm">
    <dt className="text-ink-secondary">{k}</dt><dd className="col-span-2 whitespace-pre-wrap">{children || '—'}</dd>
  </div>
);
const Card = ({ title, children, right }) => (
  <section className="rounded-xl border border-slate-200 bg-white p-5 mt-4">
    <div className="flex items-center justify-between gap-3 mb-3"><h2 className="text-sm font-semibold text-ink-primary">{title}</h2>{right}</div>
    {children}
  </section>
);
const StepIcon = ({ status }) => {
  if (status === 'approved') return <CheckCircle2 size={18} className="text-emerald-600" />;
  if (status === 'rejected') return <XCircle size={18} className="text-red-600" />;
  if (status === 'returned') return <Undo2 size={18} className="text-amber-600" />;
  if (status === 'pending') return <Mail size={18} className="text-amber-600" />;
  if (status === 'skipped' || status === 'cancelled') return <MinusCircle size={18} className="text-slate-400" />;
  return <Circle size={18} className="text-slate-300" />;
};

/**
 * Dec 3, 2026: the approver of the step waiting now decides here, signed in (the same decision as
 * the emailed link, which then shows it as decided). A rejection needs a note: the requester reads it.
 */
const DECIDED_TOAST = {
  approve: 'Approved. It moves on to the next approver.',
  return: 'Returned to the requester for revision. They are told what to fix.',
  reject: 'Rejected. The requester is told why.'
};
function DecidePanel({ maId, step, fund, onDone }) {
  const decide = useMutation({
    mutationFn: ({ decision, note, amount }) => client.post(`/api/marketing/${maId}/decide`, { decision, note, approved_amount: amount }).then((r) => r.data?.data),
    onSuccess: (_res, { decision }) => { toast.success(DECIDED_TOAST[decision]); onDone(); },
    onError: (err) => toast.error(errText(err, 'That did not work.'), { duration: 9000 })
  });
  return (
    <section className="rounded-xl border-2 border-amber-300 bg-amber-50/60 p-5 mt-4">
      <h2 className="text-sm font-semibold text-ink-primary">{step.for_head ? `Waiting for ${step.for_head}'s approval` : 'Waiting for your approval'}</h2>
      {/* Dec 7, 2026: a Head's assistant decides the Head's step; it is recorded as "you for the Head". */}
      {step.for_head
        ? <p className="mt-1 text-sm text-ink-secondary">You decide this for <b>{step.for_head}</b> as their assistant (<b>{step.label}</b>). It is recorded as yours, for {step.for_head}, and they are told.</p>
        : <p className="mt-1 text-sm text-ink-secondary">You approve this as <b>{step.label}</b>. You can decide here or from the email; whichever comes first counts.</p>}
      {/* Dec 7, 2026 (Van): the Head can edit the request itself (with the reason) before deciding. */}
      {step.can_adjust_fund && (
        <Link to={`/marketing/${maId}/review`} className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue hover:text-getmeds-blue-dark">
          Edit the request details…
        </Link>
      )}
      <DecisionControls busy={decide.isPending} canAdjustFund={step.can_adjust_fund} fund={fund}
        onDecide={(decision, note, amount) => decide.mutateAsync({ decision, note, amount }).catch(() => {})} />
    </section>
  );
}

/** Dec 4, 2026: everything that happened to this MA, in order (ma_events). */
const ACTION_TEXT = {
  submitted: ['Submitted', 'text-ink-primary'],
  resubmitted: ['Edited and resubmitted', 'text-ink-primary'],
  approved: ['Approved', 'text-emerald-700'],
  returned: ['Returned for revision', 'text-amber-700'],
  returned_by_finance: ['Returned for revision by Finance', 'text-amber-700'],
  rejected: ['Rejected', 'text-red-700'],
  withdrawn: ['Withdrawn', 'text-slate-600'],
  link_resent: ['Approval email sent again', 'text-slate-600'],
  rerouted: ['Approvers updated (team structure changed)', 'text-sky-700'],
  department_changed: ['Department changed by Admin', 'text-sky-700'],
  advance_posted: ['Advance released and posted to Zoho', 'text-emerald-700'],
  liquidation_filed: ['Liquidation filed', 'text-ink-primary'],
  liquidation_returned: ['Liquidation returned by Finance', 'text-amber-700'],
  liquidation_posted: ['Liquidation posted to Zoho · closed', 'text-emerald-700'],
  fund_changed: ['Fund changed on approval', 'text-sky-700'],
  edited_by_approver: ['Request edited by the approver', 'text-sky-700'],
  targets_tagged: ['Target clients changed', 'text-slate-600']
};
function HistoryList({ events }) {
  if (!events?.length) return <p className="text-sm text-ink-secondary">Nothing recorded yet.</p>;
  let lastRound = null;
  return (
    <ol className="relative border-l border-slate-200 ml-2 space-y-3">
      {events.map((e) => {
        const [text, cls] = ACTION_TEXT[e.action] || [e.action, 'text-ink-primary'];
        const newRound = e.round && e.round !== lastRound && e.round > 1;
        lastRound = e.round;
        return (
          <li key={e.id} className="ml-4">
            {newRound && <p className="-ml-4 mb-2 text-[11px] font-semibold uppercase tracking-wide text-ink-secondary">Round {e.round}</p>}
            <span className="absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full border-2 border-white bg-slate-300" />
            <p className="text-sm"><span className={`font-semibold ${cls}`}>{text}</span>
              {e.actor_name ? <> · {e.actor_name}</> : null}{e.actor_label ? <span className="text-ink-secondary"> ({e.actor_label})</span> : null}
            </p>
            <p className="text-[11px] text-ink-secondary">{fmtDateTime(e.created_at)}{e.via === 'email' ? ' · by email link' : ''}</p>
            {e.note && <p className="mt-0.5 text-sm text-ink-primary">“{e.note}”</p>}
          </li>
        );
      })}
    </ol>
  );
}

function FileList({ maId, files, canAdd, kind, onChanged }) {
  const [busy, setBusy] = useState(false);
  // Dec 4, 2026: files show right here (as on the order trail), new uploads too; each can be hidden.
  const [hidden, setHidden] = useState(() => new Set());
  const toggle = (f) => setHidden((s) => { const n = new Set(s); if (n.has(f.id)) n.delete(f.id); else n.add(f.id); return n; });
  const shown = { has: (id) => !hidden.has(id) };
  const remove = async (f) => {
    try { await client.delete(`/api/marketing/${maId}/files/${f.id}`); onChanged(); } catch (err) { toast.error(errText(err, 'Could not remove it.')); }
  };
  const pick = async (e) => {
    const { ok, problems } = checkFiles(Array.from(e.target.files || []));
    e.target.value = '';
    problems.forEach((p) => toast.error(p));
    if (!ok.length) return;
    setBusy(true);
    for (const f of ok) {
      try { await uploadMaFile(maId, kind, f); } catch (err) { toast.error(errText(err, `Could not upload ${f.name}.`)); }
    }
    setBusy(false);
    onChanged();
  };
  return (
    <div>
      {files.length === 0 ? <p className="text-sm text-ink-secondary">No files.</p> : (
        <ul className="divide-y divide-slate-100 text-sm">
          {files.map((f) => (
            <li key={f.id} className="py-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span className="inline-flex items-center gap-1 font-medium text-ink-primary"><FileText size={13} className="text-ink-secondary" />{f.file_name}</span>
                <span className="text-[11px] text-ink-secondary">{f.uploaded_by_name} · {fmtDateTime(f.created_at)}</span>
                {f.zoho_journal_id && <span className="text-[11px] text-emerald-700">on the Zoho journal</span>}
                {f.zoho_error && <span className="text-[11px] text-amber-700">{f.zoho_error}</span>}
                <span className="ml-auto flex items-center gap-3">
                  <button type="button" onClick={() => toggle(f)} aria-expanded={shown.has(f.id)} className="inline-flex items-center gap-1 text-[11px] font-semibold text-getmeds-blue hover:underline">
                    {shown.has(f.id) ? <><EyeOff size={12} /> Hide preview</> : <><Eye size={12} /> Show preview</>}
                  </button>
                  {canAdd && !f.zoho_journal_id && <button type="button" onClick={() => remove(f)} className="text-[11px] text-red-600">remove</button>}
                </span>
              </div>
              {shown.has(f.id) && <FilePreview maId={maId} file={f} />}
            </li>
          ))}
        </ul>
      )}
      {canAdd && (
        <label className={`mt-2 inline-flex items-center gap-1.5 cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-ink-secondary hover:bg-slate-50 ${busy ? 'opacity-50 pointer-events-none' : ''}`}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Paperclip size={14} />} {kind === 'liquidation' ? 'Upload receipts / proof of billing' : 'Add files'}
          <input type="file" multiple className="hidden" onChange={pick} />
        </label>
      )}
    </div>
  );
}

const MarketingDetailPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [activeTab, setActiveTab] = useState('timeline');
  const [showLog, setShowLog] = useState(false);
  const key = ['marketing-detail', id];
  useMarketingLive(); // Dec 4, 2026: a decision, return or posting by someone else appears without a refresh
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: key,
    queryFn: () => client.get(`/api/marketing/${id}`).then((r) => r.data?.data)
  });
  const refresh = () => { qc.invalidateQueries({ queryKey: key }); qc.invalidateQueries({ queryKey: ['marketing'] }); qc.invalidateQueries({ queryKey: ['marketing-waiting-count'] }); };

  const [liq, setLiq] = useState({ amount_spent: '', remarks: '' });
  const [returning, setReturning] = useState(false);
  const [askWithdraw, setAskWithdraw] = useState(false);
  const [returnNote, setReturnNote] = useState('');

  const act = (path, body, done) => ({
    mutationFn: (b) => client.post(`/api/marketing/${id}/${path}`, b ?? body).then((r) => r.data?.data),
    onSuccess: (res) => { refresh(); if (done) done(res); },
    onError: (err) => toast.error(errText(err, 'That did not work.'), { duration: 9000 })
  });
  const withdraw = useMutation(act('withdraw', {}, () => toast.success('Withdrawn.')));
  // Dec 5, 2026: tag target clients (chips). Dec 7, 2026: each with its amount and commitment date;
  // only until the first approval (then by returning the form), see backend canTagTargets.
  const [taggingOpen, setTaggingOpen] = useState(false);
  const [tags, setTags] = useState([]);
  const commitment = useCommitmentDate(data?.ma?.department, data?.ma?.end_date);
  const saveTags = useMutation({
    mutationFn: (list) => client.put(`/api/marketing/${id}/targets`, { target_customers: list.map((t) => ({ customer_id: t.customer_id, target_amount: t.target_amount, commitment_date: t.commitment_date })) }).then((r) => r.data?.data),
    onSuccess: () => { refresh(); setTaggingOpen(false); toast.success('Target clients saved.'); },
    onError: (err) => toast.error(errText(err, 'Could not save the target clients.'), { duration: 9000 })
  });
  const resend = useMutation(act('resend-approval', {}, (r) => toast.success(
    (r.delivered ? `A new link was emailed to ${r.sent_to}.` : `A new link was made for ${r.sent_to}, but email is not set up on the server, so it was only logged.`) +
    (r.on_screen ? ' It also shows on their screen in Getmeds.' : ''), { duration: 8000 })));
  const postAdvance = useMutation(act('post-advance', null, (r) => toast.success(`Posted to Zoho Books as ${r.ma.advance_journal_number}.`, { duration: 8000 })));
  const postLiq = useMutation(act('post-liquidation', null, (r) => toast.success(`Liquidation posted as ${r.liquidation.journal_number}. Closed.`, { duration: 8000 })));
  const fileLiq = useMutation(act('liquidation', null, () => { liqDraft.clear(); toast.success('Liquidation sent to Finance.'); }));
  // Dec 4, 2026: the liquidation's unfinished entries are kept for a few hours (hooks/useFormDraft.js).
  const liqDraft = useFormDraft(`ma-liq:${id}`, liq, {
    enabled: Boolean(data?.can?.submit_liquidation),
    note: 'Receipts already uploaded stay attached.',
    onRestore: (d) => setLiq({ amount_spent: d.amount_spent ?? '', remarks: d.remarks ?? '' })
  });
  const returnLiq = useMutation(act('liquidation/return', null, () => { toast.success('Returned to the requester.'); setReturning(false); setReturnNote(''); }));
  // Dec 4, 2026: Finance sends an approved MA back before releasing it.
  const [financeReturning, setFinanceReturning] = useState(false);
  const [financeNote, setFinanceNote] = useState('');
  const financeReturn = useMutation(act('return', null, () => { toast.success('Returned to the requester for revision. They are told what to fix.'); setFinanceReturning(false); setFinanceNote(''); }));

  if (isLoading) return <p className="p-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>;
  if (isError) return <p className="p-6 text-sm text-red-700">{errText(error, 'Could not load it.')} <button className="underline" onClick={() => refetch()}>Try again</button></p>;

  const { ma, steps, files, liquidation, can, my_step: myStep } = data;
  const reqFiles = files.filter((f) => f.kind === 'request');
  const liqFiles = files.filter((f) => f.kind === 'liquidation');
  const receiptFiles = files.filter((f) => f.kind === 'receipt');
  const needsReceipt = ma.request_type === 'reimbursement' && receiptFiles.length === 0 && ['pending_approval', 'returned', 'for_finance'].includes(ma.status);
  const ackFiles = files.filter((f) => f.kind === 'acknowledgement');
  const needsAck = ma.request_type === 'sponsorship' && ackFiles.length === 0 && ['pending_approval', 'returned', 'for_finance'].includes(ma.status);
  const remarks = (data.history || []).filter((e) => e.note && REMARK_ACTIONS.has(e.action));
  const pending = steps.find((s) => s.status === 'pending');
  const [statusLabel, statusCls] = STATUS[ma.status] || [ma.status, 'bg-slate-100 text-slate-700 border-slate-300'];

  // What happens next, said plainly, with the one button that moves it on (the order page's side panel holds
  // its Conversation; an MA's holds this instead).
  const next = (() => {
    switch (ma.status) {
      case 'pending_approval': return { text: pending ? `Waiting for ${pending.label}${pending.approver_name ? ` · ${pending.approver_name}` : ''}` : 'Waiting for approval', tone: 'amber' };
      case 'returned': return { text: `Back with ${ma.requester?.name || 'the requester'} to fix and resubmit`, tone: 'amber', action: can.edit_and_resubmit ? { to: `/marketing/${ma.id}/edit`, label: 'Edit and resubmit' } : null };
      case 'for_finance': return { text: 'Approved · waiting for Finance to release it', tone: 'sky', action: can.post_advance ? { tab: 'finance', label: 'Release and post to Zoho' } : null };
      case 'advance_posted': return { text: ma.liquidation_due ? `The activity ended ${fmtDate(ma.end_date)} · liquidation ${ma.liquidation_number} is due` : `Released · liquidate after ${fmtDate(ma.end_date)}`, tone: ma.liquidation_due ? 'red' : 'violet', action: can.submit_liquidation ? { tab: 'liquidation', label: 'File the liquidation' } : null };
      case 'liquidation_submitted': return { text: 'Liquidation filed · waiting for Finance to post it', tone: 'indigo', action: can.post_liquidation ? { tab: 'liquidation', label: 'Post the liquidation' } : null };
      // Dec 4, 2026: a sponsorship paid straight to the sponsored party waits for their receipt.
      case 'awaiting_receipt': return { text: `Paid to ${ma.bank_account_name || 'the sponsored party'} · waiting for their receipt`, tone: 'violet', action: can.add_receipt ? { tab: 'files', label: 'Upload the receipt' } : null };
      // Finished: say how it ended, by what the fund was for (not every MKTG has two journals).
      case 'closed': {
        const ca = ma.advance_journal_number ? ` (${ma.advance_journal_number})` : '';
        const liq = liquidation?.journal_number ? ` (${liquidation.journal_number})` : '';
        if (ma.request_type === 'reimbursement') return { done: 'Completed', text: `Reimbursed ${peso(ma.advance_amount)} · posted in Zoho Books${ca}. No liquidation needed.`, tone: 'emerald' };
        if (ma.no_liquidation) return { done: 'Completed', text: `Paid to ${ma.bank_account_name || 'the sponsored party'}${ca} · their receipt is in. No liquidation needed.`, tone: 'emerald' };
        return { done: 'Completed', text: `Advance${ca} and liquidation${liq} are posted in Zoho Books.`, tone: 'emerald' };
      }
      case 'rejected': return { text: `Rejected · ${ma.requester?.name || 'the requester'} can edit and resubmit it`, tone: 'red' };
      case 'withdrawn': return { done: 'Ended', text: 'Withdrawn by the requester', tone: 'slate' };
      default: return { text: statusLabel, tone: 'slate' };
    }
  })();
  const TONE = {
    amber: 'border-amber-200 bg-amber-50 text-amber-900', sky: 'border-sky-200 bg-sky-50 text-sky-900', violet: 'border-violet-200 bg-violet-50 text-violet-900',
    indigo: 'border-indigo-200 bg-indigo-50 text-indigo-900', emerald: 'border-emerald-200 bg-emerald-50 text-emerald-900',
    red: 'border-red-200 bg-red-50 text-red-900', slate: 'border-slate-200 bg-slate-50 text-slate-700'
  };

  const tabs = [
    { id: 'timeline', label: 'Audit Timeline', shortLabel: 'Timeline', icon: Clock },
    { id: 'details', label: 'Request Details', shortLabel: 'Details', icon: FileText },
    { id: 'finance', label: 'Finance', shortLabel: 'Finance', icon: Banknote, dot: can.post_advance || can.return_to_requester },
    // Dec 4, 2026: a reimbursement is paid against its receipt and closes when posted: no liquidation.
    ...(ma.no_liquidation ? [] : [{ id: 'liquidation', label: 'Liquidation', shortLabel: 'Liquidate', icon: Wallet, dot: can.submit_liquidation || can.post_liquidation }]),
    { id: 'files', label: 'Attachments', shortLabel: 'Files', icon: Receipt }
  ];

  return (
    // Same frame as the order page: the MA on the left, its side panel on the right (below on a phone).
    <div className="max-w-7xl mx-auto lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-6 lg:items-start">
    <div className="space-y-6 min-w-0">
      <button onClick={() => navigate(-1)} className="flex items-center gap-1.5 text-sm text-ink-secondary hover:text-ink-primary">
        <ArrowLeft className="w-4 h-4" /> Back
      </button>

      {/* Header */}
      <div className="bg-white shadow rounded-lg p-4 sm:p-6">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="min-w-0">
            <p className="text-xs font-mono text-ink-secondary mb-1">Marketing Activity No.</p>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-bold font-mono text-getmeds-blue">{ma.number}</h1>
              {ma.round > 1 && <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">Round {ma.round}</span>}
            </div>
            <p className="text-sm text-ink-secondary mt-1">
              {ma.title} · <span className="px-2 py-0.5 rounded text-xs font-medium bg-getmeds-blue/10 text-getmeds-blue-dark">{ma.department}</span>
            </p>
            <p className="text-xs text-ink-secondary mt-1">
              Requester: {ma.requester?.name}{' · '}Created: {formatPHT(ma.created_at)}
              {' · '}{fmtDate(ma.start_date)} – {fmtDate(ma.end_date)}
            </p>
          </div>
          <div className="flex flex-col items-start sm:items-end gap-2 w-full sm:w-auto">
            <div className="flex items-center justify-between sm:justify-end gap-3 w-full sm:w-auto">
              <span className={`shrink-0 whitespace-nowrap px-3 py-1 rounded-full text-sm font-semibold border ${statusCls}`}>{statusLabel}</span>
              <div className="shrink-0 text-right">
                <p className="whitespace-nowrap text-xl font-bold text-ink-primary">{peso(ma.total_requested)}</p>
                {/* Dec 7, 2026: the Head approved another amount than requested. */}
                {ma.original_requested != null && Number(ma.original_requested) !== Number(ma.total_requested) && (
                  <p className="text-xs text-ink-secondary whitespace-nowrap" title={ma.fund_change_note || ''}>
                    Requested <span className="line-through">{peso(ma.original_requested)}</span>{ma.fund_changed_by ? ` · approved by ${ma.fund_changed_by}` : ''}
                  </p>
                )}
              </div>
            </div>
            {/* Dec 4, 2026: icon-only actions; each shows its name on hover (components/ui/IconAction.jsx). */}
            <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
              {can.edit_and_resubmit && <IconAction icon={Pencil} label="Edit and resubmit" tone="warning" to={`/marketing/${ma.id}/edit`} />}
              <IconAction icon={Printer} label="Print MKTG form" onClick={() => printMaForm(data)} />
              {can.resend && <IconAction icon={Mail} label="Resend approval email" tone="primary" disabled={resend.isPending} onClick={() => resend.mutate()} />}
              {can.withdraw && <IconAction icon={Ban} label="Withdraw" tone="danger" disabled={withdraw.isPending} onClick={() => setAskWithdraw(true)} />}
            </div>
          </div>
        </div>

        {/* Dec 4, 2026: returned for revision — what to fix, who said so (the order page's banner style). */}
        {ma.status === 'returned' && (
          <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 text-amber-950 px-4 py-3 text-[13px] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="font-semibold flex items-center gap-1.5"><Undo2 className="w-4 h-4 text-amber-700 shrink-0" />Returned for revision{ma.returned_by_label ? ` · ${ma.returned_by_label}` : ''}</p>
              <p className="mt-0.5 text-xs">What to fix: <strong>{ma.return_note || '—'}</strong>{ma.returned_at ? ` · ${formatPHT(ma.returned_at, 'timeline')}` : ''}</p>
              <p className="mt-0.5 text-xs text-amber-800">When resubmitted it goes through approval again from the first step; the number stays {ma.number}.</p>
            </div>
            {can.edit_and_resubmit && (
              <Link to={`/marketing/${ma.id}/edit`} className="shrink-0 px-3 py-1.5 rounded-md bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700">Edit and resubmit</Link>
            )}
          </div>
        )}
        {['rejected', 'withdrawn'].includes(ma.status) && (ma.closed_note || (ma.status === 'rejected' && can.edit_and_resubmit)) && (
          <div className="mt-4 rounded-lg border border-red-300 bg-red-50 text-red-950 px-4 py-3 text-[13px] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="font-semibold flex items-center gap-1.5"><XCircle className="w-4 h-4 text-red-700 shrink-0" />{ma.status === 'rejected' ? 'Rejected' : 'Withdrawn'}</p>
              {ma.closed_note && <p className="mt-0.5 text-xs">{ma.closed_note}</p>}
              {/* Dec 11, 2026: not final: the requester can fix it and send it again. */}
              {ma.status === 'rejected' && <p className="mt-0.5 text-xs text-red-800">It can be edited and resubmitted; it then goes through approval again from the first step. The number stays {ma.number}.</p>}
            </div>
            {ma.status === 'rejected' && can.edit_and_resubmit && (
              <Link to={`/marketing/${ma.id}/edit`} className="shrink-0 px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-semibold hover:bg-red-700">Edit and resubmit</Link>
            )}
          </div>
        )}
        {needsReceipt && (
          <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 text-amber-950 px-4 py-3 text-[13px] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="font-semibold flex items-center gap-1.5"><Receipt className="w-4 h-4 text-amber-700 shrink-0" />This is a reimbursement and no receipt is attached. Finance cannot release it until one is added.</p>
            {can.add_request_files && <button type="button" onClick={() => setActiveTab('files')} className="shrink-0 px-3 py-1.5 rounded-md bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700">Add the receipt</button>}
          </div>
        )}
        {needsAck && (
          <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 text-amber-950 px-4 py-3 text-[13px] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="font-semibold flex items-center gap-1.5"><FileText className="w-4 h-4 text-amber-700 shrink-0" />This is a sponsorship and the acknowledgement letter is not attached. Finance cannot release it until it is added.</p>
            {can.add_request_files && <button type="button" onClick={() => setActiveTab('files')} className="shrink-0 px-3 py-1.5 rounded-md bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700">Add the letter</button>}
          </div>
        )}
        {ma.status === 'awaiting_receipt' && (
          <div className="mt-4 rounded-lg border border-teal-300 bg-teal-50 text-teal-950 px-4 py-3 text-[13px] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="font-semibold flex items-center gap-1.5"><Receipt className="w-4 h-4 text-teal-700 shrink-0" />Paid to {ma.bank_account_name || 'the sponsored party'}. No liquidation: upload their receipt when it arrives, and this closes.</p>
            {can.add_receipt && <button type="button" onClick={() => setActiveTab('files')} className="shrink-0 px-3 py-1.5 rounded-md bg-teal-600 text-white text-xs font-semibold hover:bg-teal-700">Upload the receipt</button>}
          </div>
        )}
        {ma.liquidation_due && (
          <div className="mt-4 rounded-lg border border-red-300 bg-red-50 text-red-950 px-4 py-3 text-[13px] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="font-semibold flex items-center gap-1.5"><CalendarClock className="w-4 h-4 text-red-700 shrink-0" />The activity ended on {fmtDate(ma.end_date)}. The liquidation {ma.liquidation_number} is due.</p>
            {can.submit_liquidation && <button type="button" onClick={() => setActiveTab('liquidation')} className="shrink-0 px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-semibold hover:bg-red-700">File the liquidation</button>}
          </div>
        )}
      </div>

      <ConfirmDialog
        isOpen={askWithdraw}
        onClose={() => setAskWithdraw(false)}
        onConfirm={() => withdraw.mutate()}
        title={`Withdraw ${ma.number}?`}
        message="The approvers' links stop working and it cannot be reopened. To ask again, file a new Marketing Activity."
        confirmText="Withdraw"
        cancelText="Keep it"
      />

      {/* Tabs */}
      <div className="bg-white shadow rounded-lg overflow-hidden">
        <div className="border-b border-slate-200 grid grid-cols-5 sm:flex sm:overflow-x-auto sm:no-scrollbar sm:thin-scroll -mb-px">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`relative min-w-0 flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-1 sm:gap-1.5 py-2.5 sm:py-3 px-1 sm:px-4 text-center sm:text-left border-b-2 transition-colors shrink-0 sm:shrink-0 ${
                  isActive ? 'border-getmeds-blue text-getmeds-blue font-semibold' : 'border-transparent text-ink-secondary hover:text-ink-primary'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="text-[11px] sm:text-sm leading-tight truncate sm:overflow-visible sm:whitespace-nowrap">
                  <span className="inline sm:hidden">{tab.shortLabel}</span>
                  <span className="hidden sm:inline">{tab.label}</span>
                </span>
                {tab.dot && <span className="absolute top-2 right-2 sm:static h-2 w-2 rounded-full bg-amber-500" title="Needs your action" />}
              </button>
            );
          })}
        </div>

        <div className="p-4 sm:p-6">
          {/* Timeline Tab — the order page's trail, same component */}
          {activeTab === 'timeline' && (
            <div>
              {remarks.length > 0 && (
                <div className="mb-5 bg-indigo-50/60 border border-indigo-200 rounded-lg p-3">
                  <p className="text-xs font-semibold text-indigo-900 uppercase tracking-wide mb-2 flex items-center gap-1.5">
                    <MessageSquare className="w-3.5 h-3.5" />
                    Remarks from approvers / Finance / requester
                    <span className="font-normal normal-case text-indigo-700">({remarks.length})</span>
                  </p>
                  <div className="space-y-2.5">
                    {remarks.map((r) => (
                      <div key={r.id} className="text-xs">
                        <div className="flex items-baseline justify-between gap-3">
                          <p className="font-semibold text-ink-primary flex items-center flex-wrap">
                            {r.actor_name || 'System'}
                            {r.actor_role ? <RoleBadge role={r.actor_role} /> : r.actor_label ? <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide border bg-slate-100 text-slate-600 border-slate-200">{r.actor_label}</span> : null}
                            <span className="ml-2 font-normal text-ink-secondary">{ACTION_TEXT[r.action]?.[0] || r.action}{r.via === 'email' ? ' · by email link' : ''}</span>
                          </p>
                          <p className="text-ink-secondary shrink-0">{r.created_at ? formatPHT(r.created_at, 'timeline') : ''}</p>
                        </div>
                        <p className="text-ink-secondary mt-0.5">{r.note}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <OrderPipeline timeline={data.timeline} />

              {(data.history || []).length > 0 && (
                <div className="mt-6 border-t border-slate-100 pt-3">
                  <div className="flex justify-end">
                    <button type="button" onClick={() => setShowLog((v) => !v)} className="text-xs font-semibold text-ink-secondary hover:text-ink-primary underline-offset-2 hover:underline">
                      {showLog ? 'Hide full history' : `View full history (${data.history.length})`}
                    </button>
                  </div>
                  {showLog && <div className="mt-3"><HistoryList events={data.history} /></div>}
                </div>
              )}
            </div>
          )}

          {/* Request Details Tab — the MKTG form */}
          {activeTab === 'details' && (
            <div>
              <dl>
                <Row k="Title">{ma.title}</Row>
                <Row k="Department / area">{[ma.department, ma.area].filter(Boolean).join(' · ')}</Row>
                <Row k="Date needed">{fmtDate(ma.date_needed)}</Row>
                <Row k="Type of activity">{(ma.activity_types || []).join(', ')}</Row>
                <Row k="Purpose">{ma.purpose}</Row>
                <Row k="Description">{ma.description}</Row>
                <Row k="Personnel in-charge">{ma.personnel_in_charge}</Row>
                <Row k="Personnel included">{ma.personnel_included}</Row>
                {/* Dec 9, 2026: with tagged clients, they are the target clients (no separate line). */}
                {!(ma.target_customers || []).length && <Row k="Target client / group">{ma.target_client}</Row>}
                {/* Dec 5, 2026: the clients tagged from Customers that the expected return is aimed at. */}
                <Row k="Target clients">
                  {taggingOpen ? (
                    <div className="space-y-2">
                      <TargetClients value={tags} onChange={setTags} expectedReturn={data.romi?.projected?.target?.expected_return}
                        commitment={commitment} excludeId={ma.id} disabled={saveTags.isPending} />
                      <div className="flex gap-2">
                        <button type="button" disabled={saveTags.isPending} onClick={() => saveTags.mutate(tags)}
                          className="px-3 py-1.5 rounded-md bg-getmeds-blue text-white text-xs font-semibold hover:bg-getmeds-blue-hover disabled:opacity-50">
                          {saveTags.isPending ? 'Saving…' : 'Save tags'}
                        </button>
                        <button type="button" disabled={saveTags.isPending} onClick={() => setTaggingOpen(false)}
                          className="px-3 py-1.5 rounded-md border border-slate-200 text-xs font-semibold text-ink-secondary hover:bg-surface">Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <TargetWarnings warnings={data.target_warnings} tags={ma.target_customers || []} />
                      <TargetProgress data={data.client_targets} maId={ma.id} canSetRange={can.set_target_range} onSaved={refresh} />
                      {can.tag_targets && (
                        <button type="button" onClick={() => { setTags(ma.target_customers || []); setTaggingOpen(true); }}
                          className="text-xs font-semibold text-getmeds-blue hover:text-getmeds-blue-dark">
                          {(ma.target_customers || []).length ? 'Edit tags' : '+ Tag target clients'}
                        </button>
                      )}
                    </div>
                  )}
                </Row>
                <Row k="Target location">{ma.target_location}</Row>
                <Row k="Target attendees">{String(ma.target_attendees ?? '')}</Row>
                <Row k="Dates">{`${fmtDate(ma.start_date)} to ${fmtDate(ma.end_date)}`}</Row>
                <Row k="Fund is for">{REQUEST_TYPE_LABEL[ma.request_type] || 'Cash advance'}</Row>
                {ma.bank_account_name || ma.bank_name || ma.bank_account_number ? (
                  <>
                    <Row k="Account name">{ma.bank_account_name}</Row>
                    <Row k="Bank account number">{ma.bank_account_number}</Row>
                    <Row k="Bank name">{ma.bank_name}</Row>
                  </>
                ) : <Row k="Bank account details">{ma.bank_details}</Row>}
                {ma.request_type === 'reimbursement' && <Row k="Receipts">{`${ma.receipts || 0} attached`}</Row>}
                {ma.request_type === 'sponsorship' && <Row k="Acknowledgement letter">{ma.acknowledgements ? 'Attached' : 'Not attached'}</Row>}
                {ma.request_type === 'sponsorship' && <Row k="Paid">{ma.no_liquidation ? 'Directly to the sponsored party (no liquidation; receipt follows)' : 'Released to the requester, then liquidated'}</Row>}
              </dl>
              {ma.particulars?.length > 0 && (
                <div className="mt-5 overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-sm">
                    <thead className="bg-surface"><tr className="text-left text-xs font-semibold text-ink-secondary uppercase tracking-wide"><th className="px-3 py-2">Particulars</th><th className="px-3 py-2 text-right">Qty</th><th className="px-3 py-2 text-right">Price</th><th className="px-3 py-2 text-right">Total</th></tr></thead>
                    <tbody className="divide-y divide-slate-100">{ma.particulars.map((p, i) => (
                      <tr key={i}><td className="px-3 py-2">{p.description}</td><td className="px-3 py-2 text-right">{p.qty}</td><td className="px-3 py-2 text-right">{peso(p.price)}</td><td className="px-3 py-2 text-right font-medium">{peso(p.qty * p.price)}</td></tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
              <p className="mt-3 text-right text-sm font-bold text-ink-primary">
                {ma.original_requested != null && Number(ma.original_requested) !== Number(ma.total_requested)
                  ? `Fund approved: ${peso(ma.total_requested)} (requested ${peso(ma.original_requested)})`
                  : `Total fund requested: ${peso(ma.total_requested)}`}
              </p>
              {ma.fund_change_note && Number(ma.original_requested) !== Number(ma.total_requested) && (
                <p className="mt-1 text-right text-xs text-ink-secondary">Why: {ma.fund_change_note}{ma.fund_changed_by ? ` (${ma.fund_changed_by})` : ''}</p>
              )}
              {ma.roi_items?.length > 0 && (
                <div className="mt-5 overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-sm">
                    <thead className="bg-surface"><tr className="text-left text-xs font-semibold text-ink-secondary uppercase tracking-wide"><th className="px-3 py-2">Expected return · product</th><th className="px-3 py-2 text-right">Selling price</th><th className="px-3 py-2 text-right">Discount</th><th className="px-3 py-2 text-right">Expected qty</th></tr></thead>
                    <tbody className="divide-y divide-slate-100">{ma.roi_items.map((r, i) => (
                      <tr key={i}><td className="px-3 py-2">{r.product}{r.sku && <span className="ml-1.5 font-mono text-[11px] text-ink-secondary">{r.sku}</span>}</td><td className="px-3 py-2 text-right">{r.price != null ? peso(r.price) : ''}</td><td className="px-3 py-2 text-right">{Number(r.discount_pct) ? `${r.discount_pct}%` : ''}</td><td className="px-3 py-2 text-right">{r.qty ?? ''}</td></tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
              {/* Dec 4, 2026: the ROMI as the server works it out (services/romi.js), cut to what this viewer may see. */}
              {data.romi?.projected && <div className="mt-3"><RomiPanel r={data.romi.projected} compact /></div>}
              <dl className="mt-2"><Row k="ROI remarks">{ma.roi_remarks}</Row>{Number(ma.roi_returns_pct) > 0 && <Row k="Goods expected to be returned">{`${ma.roi_returns_pct}% of the quantity${Number(ma.roi_returns_pct) >= 100 ? ' (all of it, so the expected sales are ₱0)' : ''}`}</Row>}</dl>
            </div>
          )}

          {/* Finance Tab — release (journal #1), return before release, the Zoho journals */}
          {activeTab === 'finance' && (
            <div className="space-y-4">
              {/* Dec 4, 2026: Finance checks the fund against the expected return before making the journal. */}
              <RoiCheck ma={ma} romi={data.romi} canRecordActuals={can.record_actuals} />
              {(ma.advance_journal_number || liquidation?.journal_number) ? (
                <div className="rounded-lg border border-slate-200 p-4">
                  <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">Zoho Books journals</p>
                  <dl>
                    {ma.advance_journal_number && <Row k="Advance">{`${ma.advance_journal_number} · Reference# ${ma.number} · ${peso(ma.advance_amount)} · ${ma.company || ''} · ${fmtDate(ma.advance_journal_date)}${ma.advance_posted_by_name ? ` · by ${ma.advance_posted_by_name}` : ''}`}</Row>}
                    {liquidation?.journal_number && <Row k="Liquidation">{`${liquidation.journal_number} · Reference# ${liquidation.number} · ${peso(liquidation.journal_amount)} · ${liquidation.company || ''} · ${fmtDate(liquidation.journal_date)}`}</Row>}
                  </dl>
                  <p className="mt-2 text-xs text-ink-secondary">In Zoho Books, search Manual Journals for "{ma.number}" or "{ma.liquidation_number}".</p>
                </div>
              ) : !can.post_advance && (
                <p className="text-sm text-ink-secondary">{['pending_approval', 'returned'].includes(ma.status) ? 'Finance releases it after the approvals.' : 'Nothing has been released.'}</p>
              )}

              {can.return_to_requester && (financeReturning ? (
                <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-4">
                  <label className="block text-xs font-semibold mb-1" htmlFor="fin-ret-note">What needs fixing before Finance releases it? The requester reads this.</label>
                  <textarea id="fin-ret-note" rows={2} maxLength={1000} value={financeNote} autoFocus onChange={(e) => setFinanceNote(e.target.value)} className="w-full max-w-xl rounded-md border border-amber-300 bg-white px-2 py-1.5 text-sm" />
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button type="button" disabled={!financeNote.trim() || financeReturn.isPending} onClick={() => financeReturn.mutate({ note: financeNote.trim() })} className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
                      {financeReturn.isPending ? <Loader2 size={14} className="animate-spin" /> : <Undo2 size={14} />} Return for revision
                    </button>
                    <button type="button" onClick={() => setFinanceReturning(false)} className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-ink-secondary">Back</button>
                    <span className="text-xs text-ink-secondary">After it is fixed it goes through approval again.</span>
                  </div>
                </div>
              ) : (
                <button type="button" onClick={() => setFinanceReturning(true)} className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-50"><Undo2 size={14} />Return to requester for revision</button>
              ))}

              {can.post_advance && (
                <JournalForm
                  draftKey={`ma-journal:advance:${ma.id}`}
                  posted={postAdvance.isSuccess}
                  title={`Release and post the advance (${ma.number})`}
                  reference={ma.number}
                  notes={data.journal_notes || ma.description}
                  defaults={{ department: ma.department, pic: data.suggested_pic || '', amount: ma.total_requested, suggest: advanceLines(ma.total_requested) }}
                  busy={postAdvance.isPending}
                  submitLabel="Post to Zoho Books"
                  onSubmit={(b) => postAdvance.mutate(b)}
                />
              )}
            </div>
          )}

          {/* Liquidation Tab */}
          {activeTab === 'liquidation' && (
            <div className="space-y-4">
              {!(ma.status === 'advance_posted' || liquidation) ? (
                <p className="text-sm text-ink-secondary">The liquidation {ma.liquidation_number} opens once Finance releases the advance.</p>
              ) : (
                <>
                  {liquidation && (
                    <dl>
                      <Row k="Status">{liquidation.status === 'posted' ? 'Posted by Finance' : liquidation.status === 'returned' ? 'Returned by Finance: fix and file again' : 'With Finance'}</Row>
                      <Row k="Amount spent">{`${peso(liquidation.amount_spent)} of ${peso(ma.advance_amount)} released`}</Row>
                      <Row k="Remarks">{liquidation.remarks}</Row>
                      <Row k="Filed">{liquidation.submitted_at ? `${formatPHT(liquidation.submitted_at)} by ${liquidation.submitted_by_name || ''}` : ''}</Row>
                      {liquidation.returned_note && <Row k="Finance's note">{`${liquidation.returned_note} (${liquidation.returned_by_name || ''}, ${formatPHT(liquidation.returned_at)})`}</Row>}
                    </dl>
                  )}
                  {/* Dec 4, 2026: receipts are required to file (the server refuses without one); say so plainly. */}
                  <div className={can.submit_liquidation && !liqFiles.length ? 'rounded-lg border border-amber-300 bg-amber-50/60 p-3' : ''}>
                    <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">
                      Receipts / proof of billing{can.submit_liquidation && <span className="text-red-600"> *</span>}
                      {can.submit_liquidation && <span className="ml-2 normal-case font-normal tracking-normal text-ink-secondary">Required: at least one file</span>}
                    </p>
                    <FileList maId={ma.id} files={liqFiles} canAdd={can.add_liquidation_files} kind="liquidation" onChanged={refresh} />
                    {can.submit_liquidation && !liqFiles.length && (
                      <p className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-amber-800"><Receipt className="h-3.5 w-3.5" />Attach at least one receipt or proof of billing before filing the liquidation.</p>
                    )}
                  </div>
                  {can.submit_liquidation && <DraftBanner draft={liqDraft} />}
                  {/* Dec 9, 2026: scan each receipt: its total is added to the amount spent, it is noted in the
                      remarks, and the receipt itself is attached. Everything stays editable. */}
                  {can.submit_liquidation && can.add_liquidation_files && (
                    <ScanToFill profile="receipt" label="Scan a receipt" hint="An official receipt or invoice"
                      onFields={async (f, file) => {
                        const amt = Number(val(f, 'total_amount')) || 0;
                        const note = [val(f, 'vendor'), val(f, 'receipt_number') && `OR ${val(f, 'receipt_number')}`, val(f, 'date'), amt ? peso(amt) : ''].filter(Boolean).join(' · ');
                        setLiq((s) => ({
                          amount_spent: amt ? String(Math.round(((Number(s.amount_spent) || 0) + amt) * 100) / 100) : s.amount_spent,
                          remarks: note ? [s.remarks, note].filter(Boolean).join('; ').slice(0, 2000) : s.remarks
                        }));
                        try { await uploadMaFile(ma.id, 'liquidation', file); refresh(); } catch (err) { toast.error(errText(err, `Could not attach ${file.name}.`)); }
                      }} />
                  )}
                  {can.submit_liquidation && (
                    <form className="grid sm:grid-cols-3 gap-3 items-end rounded-lg border border-slate-200 p-4" onSubmit={(e) => { e.preventDefault(); fileLiq.mutate({ amount_spent: Number(liq.amount_spent), remarks: liq.remarks }); }}>
                      <label className="text-xs font-semibold">Amount actually spent (₱)
                        <input required type="number" min="0" step="0.01" className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm" value={liq.amount_spent} onChange={(e) => setLiq((s) => ({ ...s, amount_spent: e.target.value }))} />
                      </label>
                      <label className="text-xs font-semibold sm:col-span-2">Remarks
                        <input className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm" maxLength={2000} value={liq.remarks} onChange={(e) => setLiq((s) => ({ ...s, remarks: e.target.value }))} />
                      </label>
                      <div className="sm:col-span-3 flex items-center justify-between gap-3">
                        <span className={`text-xs ${liqFiles.length ? 'text-ink-secondary' : 'font-semibold text-amber-800'}`}>{liqFiles.length ? `${liqFiles.length} file(s) attached. It goes straight to Finance.` : 'A receipt is required before you can file.'}</span>
                        <button type="submit" disabled={fileLiq.isPending || !liqFiles.length} title={liqFiles.length ? undefined : 'Attach at least one receipt first'} className="rounded-md bg-getmeds-blue px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 disabled:cursor-not-allowed">File liquidation</button>
                      </div>
                    </form>
                  )}
                  {can.post_liquidation && <RoiCheck ma={ma} romi={data.romi} canRecordActuals={false} />}
                  {can.post_liquidation && (
                    <JournalForm
                      draftKey={`ma-journal:liquidation:${ma.id}`}
                      posted={postLiq.isSuccess}
                      title={`Post the liquidation (${ma.liquidation_number})`}
                      reference={ma.liquidation_number}
                      notes={data.journal_notes || ma.description}
                      defaults={{
                        department: ma.department, company: ma.company, pic: ma.pic || data.suggested_pic || '', amount: liquidation?.amount_spent,
                        suggest: liquidationLines(ma.advance_lines, ma.advance_amount, liquidation?.amount_spent)
                      }}
                      busy={postLiq.isPending}
                      submitLabel="Post to Zoho Books and close"
                      onSubmit={(b) => postLiq.mutate(b)}
                    />
                  )}
                  {can.return_liquidation && (returning ? (
                    <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-4">
                      <label className="block text-xs font-semibold mb-1" htmlFor="ret-note">What needs fixing? The requester reads this.</label>
                      <textarea id="ret-note" rows={2} maxLength={1000} value={returnNote} onChange={(e) => setReturnNote(e.target.value)} className="w-full max-w-xl rounded-md border border-amber-300 px-2 py-1.5 text-sm" />
                      <div className="mt-2 flex gap-2">
                        <button type="button" disabled={!returnNote.trim() || returnLiq.isPending} onClick={() => returnLiq.mutate({ note: returnNote.trim() })} className="rounded-md bg-amber-600 px-3 py-1 text-xs font-semibold text-white disabled:opacity-50">Return to requester</button>
                        <button type="button" onClick={() => setReturning(false)} className="rounded-md border border-slate-300 bg-white px-3 py-1 text-xs text-ink-secondary">Back</button>
                      </div>
                    </div>
                  ) : (
                    <button type="button" onClick={() => setReturning(true)} className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-800"><Undo2 size={14} />Return the liquidation for fixing</button>
                  ))}
                </>
              )}
            </div>
          )}

          {/* Attachments Tab */}
          {activeTab === 'files' && (
            <div className="space-y-5">
              {(ma.request_type === 'sponsorship' || ackFiles.length > 0) && (
                <div>
                  <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">Acknowledgement letter{ma.request_type === 'sponsorship' ? ' (required for a sponsorship)' : ''}</p>
                  <FileList maId={ma.id} files={ackFiles} canAdd={can.add_request_files} kind="acknowledgement" onChanged={refresh} />
                </div>
              )}
              {(ma.request_type === 'reimbursement' || ma.no_liquidation || receiptFiles.length > 0) && (
                <div>
                  <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">
                    Receipts{ma.request_type === 'reimbursement' ? ' (required for a reimbursement)' : ma.status === 'awaiting_receipt' ? ' (from the sponsored party; uploading it closes this MKTG)' : ''}
                  </p>
                  <FileList maId={ma.id} files={receiptFiles} canAdd={can.add_receipt} kind="receipt" onChanged={refresh} />
                </div>
              )}
              <div>
                <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">Request attachments</p>
                <FileList maId={ma.id} files={reqFiles} canAdd={can.add_request_files} kind="request" onChanged={refresh} />
              </div>
              {liqFiles.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">Liquidation receipts</p>
                  <FileList maId={ma.id} files={liqFiles} canAdd={false} kind="liquidation" onChanged={refresh} />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>

    {/* Side panel — where the order page keeps its Conversation */}
    <aside className="mt-6 lg:mt-0 space-y-4 lg:sticky lg:top-4">
      <div className={`rounded-lg border px-4 py-3 ${TONE[next.tone]}`}>
        <p className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide opacity-80">
          {next.done === 'Completed' && <CheckCircle2 className="h-3.5 w-3.5" />}{next.done || 'Next step'}
        </p>
        <p className="mt-0.5 text-sm font-semibold">{next.text}</p>
        {next.action && (next.action.to ? (
          <Link to={next.action.to} className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-getmeds-blue text-white text-xs font-semibold hover:bg-getmeds-blue-hover">{next.action.label} →</Link>
        ) : (
          <button type="button" onClick={() => setActiveTab(next.action.tab)} className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-getmeds-blue text-white text-xs font-semibold hover:bg-getmeds-blue-hover">{next.action.label} →</button>
        ))}
      </div>

      {can.decide && myStep && <DecidePanel maId={ma.id} step={myStep} fund={ma.total_requested} onDone={refresh} />}

      <div className="bg-white shadow rounded-lg p-4">
        <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-3">Approvers{ma.round > 1 ? ` · round ${ma.round}` : ''}</p>
        <ol className="space-y-2.5">
          {steps.map((s) => (
            <li key={s.step_order} className="flex gap-2.5">
              <StepIcon status={s.status} />
              <div className="text-xs min-w-0">
                <p className="font-semibold text-ink-primary text-sm">{s.label}</p>
                <p className="text-ink-secondary truncate">{s.approver_name || '—'}{s.approver_email ? ` · ${s.approver_email}` : ''}</p>
                <p className={(STEP_STATUS[s.status] || [])[1] || ''}>
                  {(STEP_STATUS[s.status] || [s.status])[0]}
                  {['approved', 'returned', 'rejected'].includes(s.status) ? ` ${s.decided_via === 'app' ? 'in Getmeds' : 'by email'}` : ''}
                  {s.decided_at ? ` · ${formatPHT(s.decided_at, 'timeline')}` : ''}
                </p>
                {s.status === 'pending' && s.token_expires_at && <p className="text-ink-secondary">Link expires {formatPHT(s.token_expires_at, 'timeline')}</p>}
                {s.skip_reason && <p className="text-ink-secondary">{s.skip_reason}</p>}
              </div>
            </li>
          ))}
        </ol>
      </div>
    </aside>
    </div>
  );
};

export default MarketingDetailPage;
