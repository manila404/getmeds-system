import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { CheckCircle, Clock, RefreshCw, ShieldCheck, XCircle, Undo2, ExternalLink, UserCheck, UserMinus } from 'lucide-react';
import client from '../../api/client';
import { useAuth } from '../../hooks/useAuth';
import ApproveOrderModal from '../../components/orders/ApproveOrderModal';
import {
  OrderClassificationBadges,
  ManagementCaterBadge,
  TRANSACTION_KIND_META,
  inferTransactionKind
} from '../../components/management/OrderClassificationBadges';

const KIND_FILTERS = [
  { key: 'all', label: 'All types' },
  { key: 'hospital', label: TRANSACTION_KIND_META.hospital.label },
  { key: 'patient', label: TRANSACTION_KIND_META.patient.label },
  { key: 'pap_gl', label: TRANSACTION_KIND_META.pap_gl.label },
  { key: 'b2b', label: TRANSACTION_KIND_META.b2b.label },
  { key: 'doctor', label: TRANSACTION_KIND_META.doctor.label },
  { key: 'csp', label: 'CSP' },
];

const CATER_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'mine', label: 'Catered by me' },
  { key: 'open', label: 'Uncatered' },
  { key: 'others', label: 'Catered by others' },
];

const ApprovalQueuePage = () => {
  const qc = useQueryClient();
  const { user } = useAuth();
  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ['management-approval-queue'],
    queryFn: () => client.get('/api/management/orders', { params: { status: 'pending_management_approval', limit: 100 } }).then(r => r.data),
    refetchInterval: 30000
  });
  const orders = data?.data?.orders || [];

  const [kindFilter, setKindFilter] = useState('all');
  const [caterFilter, setCaterFilter] = useState('all');

  // { id, mode: 'reject' | 'send-back' } | null — one reason box at a time.
  const [actionTarget, setActionTarget] = useState(null);
  const [actionReason, setActionReason] = useState('');

  // Oct 9, 2026: Approve opens ApproveOrderModal (stock check + warehouse); the modal does the approving.
  const [approving, setApproving] = useState(null); // { id, ref } | null
  const onApproved = (res) => {
    const synced = res?.data?.zoho_sync_status === 'synced' || res?.data?.zoho_sync_status === 'skipped';
    toast.success(synced
      ? 'Approved — Sales Order created in Zoho.'
      : 'Approved — Zoho sync failed and was queued for automatic retry (see the order for details).');
    setApproving(null);
    qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
  };

  const rejectMutation = useMutation({
    mutationFn: ({ id, reason }) => client.post(`/api/orders/${id}/reject`, { reason }).then(r => r.data),
    onSuccess: () => {
      toast.success('Rejected. The MedRep has been notified and the order is on hold.');
      setActionTarget(null);
      setActionReason('');
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not record that')
  });

  const sendBackMutation = useMutation({
    mutationFn: ({ id, reason }) => client.post(`/api/orders/${id}/send-back`, { reason }).then(r => r.data),
    onSuccess: () => {
      toast.success('Sent back to the MedRep to fix and resubmit.');
      setActionTarget(null);
      setActionReason('');
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not send that order back')
  });

  const caterMutation = useMutation({
    mutationFn: ({ id }) => client.post(`/api/management/orders/${id}/cater`).then((r) => r.data),
    onSuccess: (res) => {
      toast.success(res?.data?.message || 'Order catered by you.');
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not cater this order')
  });

  const releaseCaterMutation = useMutation({
    mutationFn: ({ id }) => client.post(`/api/management/orders/${id}/cater/release`).then((r) => r.data),
    onSuccess: (res) => {
      toast.success(res?.data?.message || 'Catering released.');
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not release this order')
  });

  const kindCounts = useMemo(() => {
    const counts = { all: orders.length, hospital: 0, patient: 0, pap_gl: 0, b2b: 0, doctor: 0, csp: 0 };
    for (const o of orders) {
      const k = inferTransactionKind(o);
      if (counts[k] !== undefined) counts[k] += 1;
      if (o.classification?.is_csp) counts.csp += 1;
    }
    return counts;
  }, [orders]);

  const caterCounts = useMemo(() => {
    const counts = { all: orders.length, mine: 0, open: 0, others: 0 };
    for (const o of orders) {
      const mc = o.management_catered;
      if (!mc) counts.open += 1;
      else if (String(mc.by_id) === String(user?.id)) counts.mine += 1;
      else counts.others += 1;
    }
    return counts;
  }, [orders, user?.id]);

  const filteredOrders = useMemo(() => {
    return orders.filter((o) => {
      if (kindFilter === 'csp') {
        if (!o.classification?.is_csp) return false;
      } else if (kindFilter !== 'all' && inferTransactionKind(o) !== kindFilter) {
        return false;
      }
      const mc = o.management_catered;
      const isMe = Boolean(mc) && String(mc.by_id) === String(user?.id);
      if (caterFilter === 'mine' && !isMe) return false;
      if (caterFilter === 'open' && mc) return false;
      if (caterFilter === 'others' && (!mc || isMe)) return false;
      return true;
    });
  }, [orders, kindFilter, caterFilter, user?.id]);

  const waitingHours = (order) => {
    if (!order.submitted_at) return '—';
    const h = (Date.now() - new Date(order.submitted_at).getTime()) / 3600000;
    return h < 1 ? `${Math.round(h * 60)}m` : `${h.toFixed(1)}h`;
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-ink-primary">Approval Queue</h1>
          <p className="text-sm text-ink-secondary mt-1">
            Orders a MedRep submitted, waiting for your go-ahead before they sync to Zoho as a Sales Order.
            Click <strong>Cater</strong> to tag orders you are handling so Management doesn’t double-work the same order.
          </p>
        </div>
        <button onClick={() => refetch()} className="flex items-center gap-1.5 px-3 py-2 border border-slate-200 rounded-md text-sm text-ink-secondary hover:bg-surface hover:text-ink-primary shrink-0">
          <RefreshCw className={`w-4 h-4 ${isFetching ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      <div className="bg-white shadow rounded-lg overflow-hidden border border-slate-200">
        <div className="px-4 py-3 border-b border-slate-200 bg-surface space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-state-warning" />
              <h2 className="text-sm font-semibold text-ink-primary">
                Awaiting approval ({filteredOrders.length}{filteredOrders.length !== orders.length ? ` of ${orders.length}` : ''})
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by Management catering">
              {CATER_FILTERS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setCaterFilter(f.key)}
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold border transition-colors ${
                    caterFilter === f.key
                      ? 'bg-ink-primary text-white border-ink-primary'
                      : 'bg-white text-ink-secondary border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {f.label} <span className="opacity-75">({caterCounts[f.key]})</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by order classification">
            {KIND_FILTERS.map((f) => {
              const count = kindCounts[f.key] || 0;
              if (f.key !== 'all' && count === 0 && kindFilter !== f.key) return null;
              return (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setKindFilter(f.key)}
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold border transition-colors ${
                    kindFilter === f.key
                      ? 'bg-getmeds-blue text-white border-getmeds-blue'
                      : 'bg-white text-ink-secondary border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {f.label} <span className="opacity-80">({count})</span>
                </button>
              );
            })}
          </div>
        </div>

        {isLoading ? (
          <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-getmeds-blue" /></div>
        ) : filteredOrders.length === 0 ? (
          <div className="text-center py-12 text-ink-secondary">
            <CheckCircle className="w-10 h-10 mx-auto mb-2 text-pharmacy-green" />
            <p className="text-sm">
              {orders.length === 0 ? 'No MedRep orders currently waiting on you' : 'No waiting orders match the selected filters'}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {filteredOrders.map(order => {
              const approveBusy = approving?.id === order.id;
              const rejectBusy = rejectMutation.isPending && rejectMutation.variables?.id === order.id;
              const sendBackBusy = sendBackMutation.isPending && sendBackMutation.variables?.id === order.id;
              const caterBusy = (caterMutation.isPending && caterMutation.variables?.id === order.id) ||
                (releaseCaterMutation.isPending && releaseCaterMutation.variables?.id === order.id);
              const isActing = actionTarget?.id === order.id;
              const mc = order.management_catered;
              const cateredByMe = Boolean(mc) && String(mc.by_id) === String(user?.id);
              const cateredByOther = Boolean(mc) && !cateredByMe;
              return (
                <li
                  key={order.id}
                  className={`p-4 ${
                    cateredByMe
                      ? 'border-l-4 border-l-emerald-500 bg-emerald-50/20'
                      : cateredByOther
                        ? 'border-l-4 border-l-indigo-500 bg-indigo-50/30'
                        : ''
                  }`}
                >
                  <div className="flex justify-between items-start gap-4">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link to={`/orders/${order.id}`} className="text-sm font-mono font-semibold text-getmeds-blue hover:underline">
                          {order.getmeds_order_id}
                        </Link>
                        <ManagementCaterBadge catered={mc} currentUserId={user?.id} />
                      </div>
                      <p className="text-sm text-ink-primary mt-0.5 font-medium truncate">{order.customer_name}</p>
                      <p className="text-xs text-ink-secondary">
                        {order.medrep_name}
                        {order.customer_type && <> · <span className="capitalize">{order.customer_type}</span></>}
                      </p>
                      <OrderClassificationBadges order={order} />
                      {order.resubmission && (
                        <p className="mt-1.5 inline-flex flex-wrap items-center gap-1 rounded-md border border-getmeds-blue/30 bg-getmeds-blue/5 px-2 py-0.5 text-[11px] text-getmeds-blue-dark">
                          <span className="font-bold uppercase tracking-wide">↩ Resubmitted</span>
                          — sent back by {order.resubmission.by}
                          {order.resubmission.reason ? <>: <span className="font-semibold">{order.resubmission.reason}</span></> : ''}
                        </p>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-sm font-bold text-ink-primary">₱{(order.total_amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}</p>
                      <p className="text-xs text-ink-secondary font-medium mt-0.5">Waiting {waitingHours(order)}</p>
                    </div>
                  </div>

                  <div className="mt-3">
                    {isActing ? (
                      <div className={`rounded-md border p-3 space-y-2 ${actionTarget.mode === 'reject' ? 'border-state-error/40 bg-state-error-light' : 'border-getmeds-blue/40 bg-getmeds-blue/5'}`}>
                        <label className={`block text-xs font-semibold ${actionTarget.mode === 'reject' ? 'text-red-900' : 'text-getmeds-blue-dark'}`}>
                          {actionTarget.mode === 'reject' ? 'Why is this order being rejected?' : 'What does the MedRep need to fix?'}
                        </label>
                        <textarea
                          autoFocus
                          rows={2}
                          value={actionReason}
                          onChange={(e) => setActionReason(e.target.value)}
                          placeholder={actionTarget.mode === 'reject'
                            ? 'e.g. wrong customer selected — resubmit against the correct account'
                            : 'e.g. wrong Division — please correct and resubmit'}
                          className={`w-full text-sm rounded-md border px-2 py-1.5 focus:outline-none focus:ring-1 ${actionTarget.mode === 'reject' ? 'border-red-300 focus:ring-red-400' : 'border-getmeds-blue/40 focus:ring-getmeds-blue'}`}
                        />
                        <div className="flex gap-2">
                          {actionTarget.mode === 'reject' ? (
                            <button
                              disabled={!actionReason.trim() || rejectBusy}
                              onClick={() => rejectMutation.mutate({ id: order.id, reason: actionReason.trim() })}
                              className="px-3 py-1.5 rounded-md bg-state-error text-white text-xs font-semibold disabled:opacity-50"
                            >
                              {rejectBusy ? 'Rejecting…' : 'Reject order'}
                            </button>
                          ) : (
                            <button
                              disabled={!actionReason.trim() || sendBackBusy}
                              onClick={() => sendBackMutation.mutate({ id: order.id, reason: actionReason.trim() })}
                              className="px-3 py-1.5 rounded-md bg-getmeds-blue text-white text-xs font-semibold disabled:opacity-50"
                            >
                              {sendBackBusy ? 'Sending back…' : 'Send back to MedRep'}
                            </button>
                          )}
                          <button
                            onClick={() => { setActionTarget(null); setActionReason(''); }}
                            className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-xs text-ink-secondary"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          disabled={approveBusy}
                          onClick={() => setApproving({ id: order.id, ref: order.getmeds_order_id })}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-pharmacy-green text-white text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          {approveBusy ? 'Syncing to Zoho…' : 'Approve — sync to Zoho'}
                        </button>
                        <button
                          disabled={approveBusy}
                          onClick={() => { setActionTarget({ id: order.id, mode: 'send-back' }); setActionReason(''); }}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-getmeds-blue/40 text-getmeds-blue-dark text-xs font-semibold hover:bg-getmeds-blue/10 disabled:opacity-50"
                        >
                          <Undo2 className="w-3.5 h-3.5" /> Send Back
                        </button>
                        <button
                          disabled={approveBusy}
                          onClick={() => { setActionTarget({ id: order.id, mode: 'reject' }); setActionReason(''); }}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-state-error/40 text-state-error text-xs font-semibold hover:bg-state-error-light disabled:opacity-50"
                        >
                          <XCircle className="w-3.5 h-3.5" /> Reject
                        </button>
                        {cateredByMe ? (
                          <button
                            type="button"
                            disabled={caterBusy}
                            onClick={() => releaseCaterMutation.mutate({ id: order.id })}
                            className="ml-auto flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-300 bg-white text-ink-secondary text-xs font-semibold hover:bg-surface disabled:opacity-50"
                            title="Release catering so another Management user can handle this order"
                          >
                            <UserMinus className="w-3.5 h-3.5" /> Release
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={caterBusy}
                            onClick={() => caterMutation.mutate({ id: order.id })}
                            className={`ml-auto flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-semibold disabled:opacity-50 ${
                              cateredByOther
                                ? 'border-indigo-300 bg-white text-indigo-800 hover:bg-indigo-50'
                                : 'border-slate-300 bg-white text-ink-primary hover:bg-surface'
                            }`}
                            title={cateredByOther ? `Take over Management handling from ${mc.by}` : 'Tag this order as catered by you'}
                          >
                            <UserCheck className="w-3.5 h-3.5" /> {cateredByOther ? `Take over from ${mc.by}` : 'Cater'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="flex items-start gap-2 text-xs text-ink-secondary bg-surface border border-slate-200 rounded-lg p-3">
        <ExternalLink className="w-3.5 h-3.5 mt-0.5 shrink-0" />
        <p>Approving here creates the Sales Order in Zoho — the same thing that used to happen the instant a
          MedRep clicked Submit. Send Back returns the order to the MedRep as a draft with your reason attached
          so it can be fixed and resubmitted. Rejecting puts the order on hold with your reason attached instead
          — either way, nothing is ever sent to Zoho until Approve is clicked.</p>
      </div>

      {approving && (
        <ApproveOrderModal
          orderId={approving.id}
          orderRef={approving.ref}
          onClose={() => setApproving(null)}
          onApproved={onApproved}
        />
      )}
    </div>
  );
};

export default ApprovalQueuePage;
