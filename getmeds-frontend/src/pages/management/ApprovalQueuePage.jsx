import React, { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  CheckCircle,
  Clock,
  RefreshCw,
  ShieldCheck,
  XCircle,
  Undo2,
  ExternalLink,
  UserCheck,
  UserMinus,
  Search,
  LayoutList,
  Rows3,
  Columns3,
  ArrowUpDown,
  CalendarDays,
  Flame,
  X,
} from 'lucide-react';
import client from '../../api/client';
import { useAuth } from '../../hooks/useAuth';
import ApproveOrderModal from '../../components/orders/ApproveOrderModal';
import ApprovalKanbanBoard from '../../components/management/ApprovalKanbanBoard';
import {
  OrderClassificationBadges,
  ManagementCaterBadge,
  TRANSACTION_KIND_META,
  inferTransactionKind,
} from '../../components/management/OrderClassificationBadges';
import { formatPHT, parseDate } from '../../utils/dateUtils';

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

const SORT_OPTIONS = [
  { key: 'oldest', label: 'Oldest first (FIFO)' },
  { key: 'newest', label: 'Newest first' },
  { key: 'highest', label: 'Highest amount' },
];

const PREFS_KEY = 'getmeds_approval_queue_prefs_v1';

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return {
      sortOrder: SORT_OPTIONS.some((s) => s.key === raw.sortOrder) ? raw.sortOrder : 'oldest',
      viewMode: ['cards', 'compact', 'kanban'].includes(raw.viewMode) ? raw.viewMode : 'kanban',
      groupByDate: typeof raw.groupByDate === 'boolean' ? raw.groupByDate : true,
    };
  } catch {
    return { sortOrder: 'oldest', viewMode: 'kanban', groupByDate: true };
  }
}

function savePrefs(next) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function orderSubmittedMs(order) {
  const d = parseDate(order.submitted_at || order.created_at);
  return d ? d.getTime() : 0;
}

function waitingHoursNum(order) {
  const ms = orderSubmittedMs(order);
  if (!ms) return 0;
  return Math.max(0, (Date.now() - ms) / 3600000);
}

function formatWaitLabel(hours) {
  if (!Number.isFinite(hours) || hours <= 0) return 'Just now';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${hours.toFixed(1)}h`;
  const days = Math.floor(hours / 24);
  const remH = Math.round(hours % 24);
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
}

function waitTone(hours) {
  if (hours >= 4) return 'bg-rose-50 text-rose-700 border-rose-200';
  if (hours >= 1) return 'bg-amber-50 text-amber-800 border-amber-200';
  return 'bg-slate-100 text-slate-600 border-slate-200';
}

function phtDateKey(dateInput) {
  const d = parseDate(dateInput);
  if (!d) return 'unknown';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function phtDateGroupLabel(dateKey, sampleDate) {
  if (dateKey === 'unknown') return 'Earlier';
  const todayKey = phtDateKey(new Date());
  const yestKey = phtDateKey(new Date(Date.now() - 86400000));
  const formatted = formatPHT(sampleDate, 'date');
  if (dateKey === todayKey) return `Today · ${formatted}`;
  if (dateKey === yestKey) return `Yesterday · ${formatted}`;
  return formatted;
}

const ApprovalQueuePage = () => {
  const qc = useQueryClient();
  const { user } = useAuth();

  const initialPrefs = useMemo(loadPrefs, []);
  const [sortOrder, setSortOrder] = useState(initialPrefs.sortOrder);
  const [viewMode, setViewMode] = useState(initialPrefs.viewMode);
  const [groupByDate, setGroupByDate] = useState(initialPrefs.groupByDate);

  const [kindFilter, setKindFilter] = useState('all');
  const [caterFilter, setCaterFilter] = useState('all');
  const [agedOnly, setAgedOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const updatePref = (patch) => {
    const next = { sortOrder, viewMode, groupByDate, ...patch };
    if (patch.sortOrder !== undefined) setSortOrder(patch.sortOrder);
    if (patch.viewMode !== undefined) setViewMode(patch.viewMode);
    if (patch.groupByDate !== undefined) setGroupByDate(patch.groupByDate);
    savePrefs(next);
  };

  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ['management-approval-queue', sortOrder],
    queryFn: () =>
      client
        .get('/api/management/orders', {
          params: { status: 'pending_management_approval', limit: 100, sort: sortOrder },
        })
        .then((r) => r.data),
    refetchInterval: 30000,
  });
  const orders = data?.data?.orders || [];

  // Reuse management alerts cache to surface currently On-Hold orders inside the Kanban 'Held / Returned' column.
  const { data: mgmtAlertsData } = useQuery({
    queryKey: ['management', 'alerts', user?.id],
    queryFn: async () => (await client.get('/api/management/alerts')).data.data,
    enabled: viewMode === 'kanban' && Boolean(user?.id),
    staleTime: 15000,
  });

  const activeHolds = useMemo(() => {
    const raw = (mgmtAlertsData?.items || []).filter((it) => it.kind === 'on_hold');
    const q = searchQuery.trim().toLowerCase();
    return raw.filter((it) => {
      const mc = it.management_catered;
      const isMe = Boolean(mc) && String(mc.by_id) === String(user?.id);
      if (caterFilter === 'mine' && !isMe) return false;
      if (caterFilter === 'open' && mc) return false;
      if (caterFilter === 'others' && (!mc || isMe)) return false;
      if (q) {
        const hay = [it.getmeds_order_id, it.customer_name, it.medrep_name, it.reason, it.badge_label]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [mgmtAlertsData, caterFilter, searchQuery, user?.id]);

  // { id, mode: 'reject' | 'send-back' } | null — one reason box at a time.
  const [actionTarget, setActionTarget] = useState(null);
  const [actionReason, setActionReason] = useState('');

  // Oct 9, 2026: Approve opens ApproveOrderModal (stock check + warehouse); the modal does the approving.
  const [approving, setApproving] = useState(null); // { id, ref } | null
  const onApproved = (res) => {
    const synced = res?.data?.zoho_sync_status === 'synced' || res?.data?.zoho_sync_status === 'skipped';
    toast.success(
      synced
        ? 'Approved — Sales Order created in Zoho.'
        : 'Approved — Zoho sync failed and was queued for automatic retry (see the order for details).'
    );
    setApproving(null);
    qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
  };

  const rejectMutation = useMutation({
    mutationFn: ({ id, reason }) => client.post(`/api/orders/${id}/reject`, { reason }).then((r) => r.data),
    onSuccess: () => {
      toast.success('Rejected. The MedRep has been notified and the order is on hold.');
      setActionTarget(null);
      setActionReason('');
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not record that'),
  });

  const sendBackMutation = useMutation({
    mutationFn: ({ id, reason }) => client.post(`/api/orders/${id}/send-back`, { reason }).then((r) => r.data),
    onSuccess: () => {
      toast.success('Sent back to the MedRep to fix and resubmit.');
      setActionTarget(null);
      setActionReason('');
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not send that order back'),
  });

  // Dec 11, 2026: "Cater & review" — claim the order, then open it, so the
  // whole order is checked before it can be approved.
  const navigate = useNavigate();
  const caterMutation = useMutation({
    mutationFn: ({ id }) => client.post(`/api/management/orders/${id}/cater`).then((r) => r.data),
    onSuccess: (res, vars) => {
      toast.success(res?.data?.message || 'Order catered by you.');
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
      if (vars?.open) navigate(`/orders/${vars.id}`);
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not cater this order'),
  });

  const releaseCaterMutation = useMutation({
    mutationFn: ({ id }) => client.post(`/api/management/orders/${id}/cater/release`).then((r) => r.data),
    onSuccess: (res) => {
      toast.success(res?.data?.message || 'Catering released.');
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
    },
    onError: (err) => toast.error(err.response?.data?.error?.message || 'Could not release this order'),
  });

  const moveLaneMutation = useMutation({
    mutationFn: ({ id, lane }) => client.post(`/api/management/orders/${id}/lane`, { lane }).then((r) => r.data),
    onMutate: async ({ id, lane }) => {
      const qk = ['management-approval-queue', sortOrder];
      await qc.cancelQueries({ queryKey: qk });
      const prev = qc.getQueryData(qk);
      const optimisticAt = new Date().toISOString();
      qc.setQueryData(qk, (old) => {
        if (!old?.data?.orders) return old;
        return {
          ...old,
          data: {
            ...old.data,
            orders: old.data.orders.map((o) =>
              o.id === id
                ? { ...o, management_lane: { lane, by: user?.name || 'You', by_id: user?.id, at: optimisticAt } }
                : o
            ),
          },
        };
      });
      return { prev, qk };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.prev) qc.setQueryData(ctx.qk, ctx.prev);
      toast.error(err.response?.data?.error?.message || 'Could not move order');
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['management-approval-queue'] });
    },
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

  const queueStats = useMemo(() => {
    let totalValue = 0;
    let agedCount = 0;
    let oldestOrder = null;
    let oldestHours = 0;
    for (const o of orders) {
      totalValue += Number(o.total_amount) || 0;
      const h = waitingHoursNum(o);
      if (h >= 4) agedCount += 1;
      if (!oldestOrder || h > oldestHours) {
        oldestOrder = o;
        oldestHours = h;
      }
    }
    return { totalValue, agedCount, oldestOrder, oldestHours };
  }, [orders]);

  const filteredOrders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = orders.filter((o) => {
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
      if (agedOnly && waitingHoursNum(o) < 4) return false;
      if (q) {
        const hay = [
          o.getmeds_order_id,
          o.customer_name,
          o.medrep_name,
          o.division,
          o.intake_source,
          o.intake_payment_terms,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sorted = [...list];
    if (sortOrder === 'oldest') {
      sorted.sort((a, b) => (orderSubmittedMs(a) - orderSubmittedMs(b)) || (Number(a.id) - Number(b.id)));
    } else if (sortOrder === 'highest') {
      sorted.sort((a, b) => (Number(b.total_amount || 0) - Number(a.total_amount || 0)) || (orderSubmittedMs(a) - orderSubmittedMs(b)));
    } else {
      sorted.sort((a, b) => (orderSubmittedMs(b) - orderSubmittedMs(a)) || (Number(b.id) - Number(a.id)));
    }
    return sorted;
  }, [orders, kindFilter, caterFilter, agedOnly, searchQuery, sortOrder, user?.id]);

  // First uncatered order in FIFO mode gets a subtle "Up Next" highlight.
  const upNextOrderId = useMemo(() => {
    if (sortOrder !== 'oldest') return null;
    const firstOpen = filteredOrders.find((o) => !o.management_catered);
    return firstOpen ? firstOpen.id : null;
  }, [filteredOrders, sortOrder]);

  const groupedSections = useMemo(() => {
    if (!groupByDate || sortOrder === 'highest') {
      return [{ key: 'all', label: null, orders: filteredOrders.map((o, i) => ({ order: o, queueIndex: i + 1 })) }];
    }
    const map = new Map();
    filteredOrders.forEach((o, i) => {
      const ts = o.submitted_at || o.created_at;
      const key = phtDateKey(ts);
      if (!map.has(key)) {
        map.set(key, { key, label: phtDateGroupLabel(key, ts), orders: [] });
      }
      map.get(key).orders.push({ order: o, queueIndex: i + 1 });
    });
    return Array.from(map.values());
  }, [filteredOrders, groupByDate, sortOrder]);

  const hasActiveFilters = kindFilter !== 'all' || caterFilter !== 'all' || agedOnly || Boolean(searchQuery.trim());

  const clearAllFilters = () => {
    setKindFilter('all');
    setCaterFilter('all');
    setAgedOnly(false);
    setSearchQuery('');
  };

  const renderReasonBox = (order) => {
    const rejectBusy = rejectMutation.isPending && rejectMutation.variables?.id === order.id;
    const sendBackBusy = sendBackMutation.isPending && sendBackMutation.variables?.id === order.id;
    const isReject = actionTarget?.mode === 'reject';
    return (
      <div
        className={`rounded-lg border p-3 space-y-2 ${
          isReject ? 'border-state-error/40 bg-state-error-light' : 'border-getmeds-blue/40 bg-getmeds-blue/5'
        }`}
      >
        <label className={`block text-xs font-semibold ${isReject ? 'text-red-900' : 'text-getmeds-blue-dark'}`}>
          {isReject ? 'Why is this order being rejected?' : 'What does the MedRep need to fix?'}
        </label>
        <textarea
          autoFocus
          rows={2}
          value={actionReason}
          onChange={(e) => setActionReason(e.target.value)}
          placeholder={
            isReject
              ? 'e.g. wrong customer selected — resubmit against the correct account'
              : 'e.g. wrong Division — please correct and resubmit'
          }
          className={`w-full text-sm rounded-md border px-2.5 py-1.5 bg-white focus:outline-none focus:ring-1 ${
            isReject ? 'border-red-300 focus:ring-red-400' : 'border-getmeds-blue/40 focus:ring-getmeds-blue'
          }`}
        />
        <div className="flex gap-2">
          {isReject ? (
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
            onClick={() => {
              setActionTarget(null);
              setActionReason('');
            }}
            className="px-3 py-1.5 rounded-md border border-slate-300 bg-white text-xs text-ink-secondary hover:bg-slate-50"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  };

  const renderActionButtons = (order, { compact = false } = {}) => {
    const approveBusy = approving?.id === order.id;
    const caterBusy =
      (caterMutation.isPending && caterMutation.variables?.id === order.id) ||
      (releaseCaterMutation.isPending && releaseCaterMutation.variables?.id === order.id);
    const mc = order.management_catered;
    const cateredByMe = Boolean(mc) && String(mc.by_id) === String(user?.id);
    const cateredByOther = Boolean(mc) && !cateredByMe;
    const pad = compact ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1.5 text-xs';

    // Dec 11, 2026: Approve shows only on an order you catered. Uncatered (or
    // catered by someone else): "Cater & review" claims it and opens the
    // order, so the whole order is checked before it is approved.
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {cateredByMe ? (
          <>
            <button
              disabled={approveBusy}
              onClick={() => setApproving({ id: order.id, ref: order.getmeds_order_id })}
              className={`inline-flex items-center gap-1.5 rounded-md bg-pharmacy-green text-white font-semibold hover:opacity-90 disabled:opacity-50 shadow-2xs ${pad}`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              {approveBusy ? 'Syncing…' : compact ? 'Approve' : 'Approve — sync to Zoho'}
            </button>
            <Link
              to={`/orders/${order.id}`}
              className={`inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white text-ink-primary font-semibold hover:bg-surface ${pad}`}
            >
              <ExternalLink className="w-3.5 h-3.5" /> Open order
            </Link>
          </>
        ) : (
          <button
            type="button"
            disabled={caterBusy}
            onClick={() => caterMutation.mutate({ id: order.id, open: true })}
            className={`inline-flex items-center gap-1.5 rounded-md bg-getmeds-blue text-white font-semibold hover:opacity-90 disabled:opacity-50 shadow-2xs ${pad}`}
            title={cateredByOther ? `Take over from ${mc.by} and open the order to review it` : 'Tag this order as yours and open it to review the whole order'}
          >
            <UserCheck className="w-3.5 h-3.5" />
            {caterBusy ? 'Opening…' : cateredByOther ? (compact ? 'Take over & review' : `Take over from ${mc.by} & review`) : 'Cater & review'}
          </button>
        )}
        <button
          disabled={approveBusy}
          onClick={() => {
            setActionTarget({ id: order.id, mode: 'send-back' });
            setActionReason('');
          }}
          className={`inline-flex items-center gap-1 rounded-md border border-getmeds-blue/40 bg-white text-getmeds-blue-dark font-semibold hover:bg-getmeds-blue/10 disabled:opacity-50 ${pad}`}
        >
          <Undo2 className="w-3.5 h-3.5" /> Send Back
        </button>
        <button
          disabled={approveBusy}
          onClick={() => {
            setActionTarget({ id: order.id, mode: 'reject' });
            setActionReason('');
          }}
          className={`inline-flex items-center gap-1 rounded-md border border-state-error/40 bg-white text-state-error font-semibold hover:bg-state-error-light disabled:opacity-50 ${pad}`}
        >
          <XCircle className="w-3.5 h-3.5" /> Reject
        </button>
        {cateredByMe && (
          <button
            type="button"
            disabled={caterBusy}
            onClick={() => releaseCaterMutation.mutate({ id: order.id })}
            className={`inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white text-ink-secondary font-semibold hover:bg-surface disabled:opacity-50 ${pad}`}
            title="Release catering so another Management user can handle this order"
          >
            <UserMinus className="w-3.5 h-3.5" /> Release
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-ink-primary">Approval Queue</h1>
          <p className="text-sm text-ink-secondary mt-1">
            Orders a MedRep submitted, waiting for your go-ahead before they sync to Zoho as a Sales Order.
            Click <strong>Cater &amp; review</strong> to take an order and open it — check the whole order there; <strong>Approve</strong> shows once the order is yours.
          </p>
        </div>
        <button
          onClick={() => refetch()}
          className="flex items-center gap-1.5 px-3 py-2 border border-slate-200 bg-white rounded-lg text-sm font-medium text-ink-secondary hover:bg-surface hover:text-ink-primary shrink-0 shadow-2xs"
        >
          <RefreshCw className={`w-4 h-4 ${isFetching ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      {/* Queue Pulse Strip — clean hairline cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className="bg-white rounded-xl border border-slate-200/85 px-3.5 py-2.5">
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">Awaiting Approval</p>
          <div className="flex items-baseline justify-between gap-2 mt-1">
            <span className="text-xl font-bold text-slate-900 tabular-nums">{orders.length}</span>
            <span className="text-xs font-medium text-slate-500 tabular-nums">
              ₱{queueStats.totalValue.toLocaleString('en-PH', { minimumFractionDigits: 2 })}
            </span>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200/85 px-3.5 py-2.5">
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">Oldest Waiting</p>
          <div className="flex items-baseline justify-between gap-2 mt-1">
            <span
              className={`text-xl font-bold tabular-nums ${
                queueStats.oldestHours >= 4
                  ? 'text-rose-600'
                  : queueStats.oldestHours >= 1
                    ? 'text-amber-600'
                    : 'text-emerald-600'
              }`}
            >
              {queueStats.oldestOrder ? formatWaitLabel(queueStats.oldestHours) : '—'}
            </span>
            {queueStats.oldestOrder && (
              <Link
                to={`/orders/${queueStats.oldestOrder.id}`}
                className="text-[11px] font-mono font-medium text-slate-600 hover:text-getmeds-blue hover:underline truncate"
              >
                {queueStats.oldestOrder.getmeds_order_id}
              </Link>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setAgedOnly((v) => !v)}
          className={`text-left rounded-xl border px-3.5 py-2.5 transition-all ${
            agedOnly
              ? 'bg-rose-50/70 border-rose-300 ring-1 ring-rose-200'
              : 'bg-white border-slate-200/85 hover:border-slate-300'
          }`}
        >
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1">
            <Flame className={`w-3.5 h-3.5 ${queueStats.agedCount > 0 ? 'text-rose-500' : 'text-slate-400'}`} />
            Waiting 4h+
          </p>
          <div className="flex items-baseline justify-between gap-2 mt-1">
            <span className={`text-xl font-bold tabular-nums ${queueStats.agedCount > 0 ? 'text-rose-600' : 'text-slate-900'}`}>
              {queueStats.agedCount}
            </span>
            <span className="text-[11px] font-medium text-slate-400">
              {agedOnly ? 'Filter active' : 'Click to focus'}
            </span>
          </div>
        </button>

        <div className="bg-white rounded-xl border border-slate-200/85 px-3.5 py-2.5">
          <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500">Workload Split</p>
          <div className="flex items-center justify-between gap-2 mt-1.5">
            <button
              type="button"
              onClick={() => setCaterFilter((prev) => (prev === 'open' ? 'all' : 'open'))}
              className={`text-xs font-medium px-2 py-0.5 rounded-md border transition-colors tabular-nums ${
                caterFilter === 'open'
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              Uncatered {caterCounts.open}
            </button>
            <button
              type="button"
              onClick={() => setCaterFilter((prev) => (prev === 'mine' ? 'all' : 'mine'))}
              className={`text-xs font-medium px-2 py-0.5 rounded-md border transition-colors tabular-nums ${
                caterFilter === 'mine'
                  ? 'bg-emerald-600 text-white border-emerald-600'
                  : 'bg-emerald-50/70 text-emerald-800 border-emerald-200/80 hover:bg-emerald-50'
              }`}
            >
              Mine {caterCounts.mine}
            </button>
          </div>
        </div>
      </div>

      {/* Main Queue Container */}
      <div className="bg-white rounded-xl overflow-hidden border border-slate-200/90 shadow-2xs">
        {/* Toolbar — calm segmented controls matching Finance One */}
        <div className="px-3 sm:px-4 py-2.5 border-b border-slate-200/80 bg-[#F8FAFC] space-y-2.5">
          {/* Row 1: Search + Sort + Group + View Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Order #, customer, MedRep, division…"
                className="w-full pl-8 pr-7 py-1.5 rounded-lg border border-slate-200/90 bg-white text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-slate-400"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Sort Order Control */}
              <label className="inline-flex items-center gap-1.5 text-slate-500">
                <ArrowUpDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <select
                  aria-label="Sort approval queue"
                  value={sortOrder}
                  onChange={(e) => updatePref({ sortOrder: e.target.value })}
                  className="bg-white border border-slate-200/90 rounded-lg px-2 py-1 text-xs font-medium text-slate-700 focus:outline-none focus:ring-1 focus:ring-slate-400 cursor-pointer"
                >
                  {SORT_OPTIONS.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              {/* Group by Date Toggle */}
              {sortOrder !== 'highest' && viewMode !== 'kanban' && (
                <button
                  type="button"
                  onClick={() => updatePref({ groupByDate: !groupByDate })}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors ${
                    groupByDate
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-600 border-slate-200/90 hover:text-slate-900'
                  }`}
                  title="Group orders by submission date"
                >
                  <CalendarDays className="w-3.5 h-3.5" />
                  By day
                </button>
              )}

              {/* View Mode Switch */}
              <div className="inline-flex rounded-lg border border-slate-200/90 bg-white p-0.5 text-xs" role="group" aria-label="View density">
                <button
                  type="button"
                  onClick={() => updatePref({ viewMode: 'kanban' })}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-medium transition-colors ${
                    viewMode === 'kanban' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Columns3 className="w-3.5 h-3.5" /> Board
                </button>
                <button
                  type="button"
                  onClick={() => updatePref({ viewMode: 'cards' })}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-medium transition-colors ${
                    viewMode === 'cards' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <LayoutList className="w-3.5 h-3.5" /> Cards
                </button>
                <button
                  type="button"
                  onClick={() => updatePref({ viewMode: 'compact' })}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md font-medium transition-colors ${
                    viewMode === 'compact' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Rows3 className="w-3.5 h-3.5" /> Compact
                </button>
              </div>
            </div>
          </div>

          {/* Row 2: Order Type & Catering Segmented Filters */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200/70">
            <div className="inline-flex flex-wrap items-center rounded-lg bg-white border border-slate-200/90 p-0.5 text-xs" role="group" aria-label="Filter by order classification">
              {KIND_FILTERS.map((f) => {
                const count = kindCounts[f.key] || 0;
                if (f.key !== 'all' && count === 0 && kindFilter !== f.key) return null;
                const active = kindFilter === f.key;
                return (
                  <button
                    key={f.key}
                    type="button"
                    onClick={() => setKindFilter(f.key)}
                    className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                      active
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {f.label}
                    <span className={`ml-1 text-[11px] ${active ? 'text-slate-300' : 'text-slate-400'}`}>
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex flex-wrap items-center rounded-lg bg-white border border-slate-200/90 p-0.5 text-xs" role="group" aria-label="Filter by Management catering">
                {CATER_FILTERS.map((f) => {
                  const active = caterFilter === f.key;
                  return (
                    <button
                      key={f.key}
                      type="button"
                      onClick={() => setCaterFilter(f.key)}
                      className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                        active
                          ? 'bg-slate-900 text-white'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {f.label}
                      <span className={`ml-1 text-[11px] ${active ? 'text-slate-300' : 'text-slate-400'}`}>
                        {caterCounts[f.key]}
                      </span>
                    </button>
                  );
                })}
              </div>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={clearAllFilters}
                  className="text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2"
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Queue Body */}
        {isLoading ? (
          <div className="flex justify-center py-12">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-getmeds-blue" />
          </div>
        ) : viewMode === 'kanban' ? (
          <ApprovalKanbanBoard
            orders={filteredOrders}
            activeHolds={activeHolds}
            userId={user?.id}
            upNextOrderId={upNextOrderId}
            actionTarget={actionTarget}
            waitingHoursNum={waitingHoursNum}
            formatWaitLabel={formatWaitLabel}
            renderReasonBox={renderReasonBox}
            onApprove={(order) => setApproving({ id: order.id, ref: order.getmeds_order_id })}
            onSendBack={(order) => {
              setActionTarget({ id: order.id, mode: 'send-back' });
              setActionReason('');
            }}
            onReject={(order) => {
              setActionTarget({ id: order.id, mode: 'reject' });
              setActionReason('');
            }}
            onCater={(order, opts) => caterMutation.mutate({ id: order.id, ...(opts || {}) })}
            onReleaseCater={(order) => releaseCaterMutation.mutate({ id: order.id })}
            approvingOrderId={approving?.id || null}
            cateringOrderId={
              caterMutation.isPending
                ? caterMutation.variables?.id
                : releaseCaterMutation.isPending
                  ? releaseCaterMutation.variables?.id
                  : null
            }
            onMoveLane={(order, lane) => moveLaneMutation.mutate({ id: order.id, lane })}
            movingOrderId={moveLaneMutation.isPending ? moveLaneMutation.variables?.id : null}
          />
        ) : filteredOrders.length === 0 ? (
          <div className="text-center py-12 text-ink-secondary">
            <CheckCircle className="w-10 h-10 mx-auto mb-2 text-pharmacy-green" />
            <p className="text-sm font-medium">
              {orders.length === 0 ? 'No MedRep orders currently waiting on you' : 'No waiting orders match the selected filters'}
            </p>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="mt-2 text-xs font-semibold text-getmeds-blue hover:underline"
              >
                Clear all filters
              </button>
            )}
          </div>
        ) : (
          <div>
            {groupedSections.map((section) => (
              <div key={section.key}>
                {section.label && (
                  <div className="px-4 py-2 bg-slate-100/80 border-y border-slate-200/80 flex items-center justify-between text-xs font-semibold text-slate-700">
                    <span className="flex items-center gap-1.5">
                      <CalendarDays className="w-3.5 h-3.5 text-slate-500" />
                      {section.label}
                    </span>
                    <span className="text-[11px] font-medium text-slate-500">
                      {section.orders.length} order{section.orders.length === 1 ? '' : 's'}
                    </span>
                  </div>
                )}

                {viewMode === 'compact' ? (
                  <div className="divide-y divide-slate-100">
                    {section.orders.map(({ order, queueIndex }) => {
                      const isActing = actionTarget?.id === order.id;
                      const mc = order.management_catered;
                      const cateredByMe = Boolean(mc) && String(mc.by_id) === String(user?.id);
                      const cateredByOther = Boolean(mc) && !cateredByMe;
                      const isUpNext = upNextOrderId === order.id;
                      const waitH = waitingHoursNum(order);
                      return (
                        <div
                          key={order.id}
                          className={`px-4 py-2.5 transition-colors hover:bg-slate-50/80 ${
                            cateredByMe
                              ? 'border-l-4 border-l-emerald-500 bg-emerald-50/20'
                              : cateredByOther
                                ? 'border-l-4 border-l-indigo-500 bg-indigo-50/25'
                                : isUpNext
                                  ? 'border-l-4 border-l-getmeds-blue bg-sky-50/30'
                                  : ''
                          }`}
                        >
                          <div className="flex flex-wrap xl:flex-nowrap items-center justify-between gap-3">
                            {/* Left: # + ID + Customer + Rep + Badges */}
                            <div className="flex items-center gap-2.5 min-w-0 flex-1">
                              <span
                                className={`w-7 h-7 rounded-lg text-[11px] font-bold flex items-center justify-center shrink-0 ${
                                  isUpNext
                                    ? 'bg-getmeds-blue text-white'
                                    : 'bg-slate-100 text-slate-600'
                                }`}
                                title={sortOrder === 'oldest' ? `FIFO queue position #${queueIndex}` : `Row #${queueIndex}`}
                              >
                                #{queueIndex}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Link
                                    to={`/orders/${order.id}`}
                                    className="text-xs font-mono font-bold text-getmeds-blue hover:underline shrink-0"
                                  >
                                    {order.getmeds_order_id}
                                  </Link>
                                  {isUpNext && (
                                    <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 text-[10px] font-bold uppercase tracking-wide">
                                      Up next
                                    </span>
                                  )}
                                  <span className="text-xs font-semibold text-ink-primary truncate">
                                    {order.customer_name}
                                  </span>
                                  <span className="text-[11px] text-ink-secondary truncate">
                                    · {order.medrep_name}
                                  </span>
                                  <ManagementCaterBadge catered={mc} currentUserId={user?.id} compact />
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                                  <OrderClassificationBadges order={order} compact />
                                  {order.resubmission && (
                                    <span className="inline-flex items-center rounded border border-getmeds-blue/30 bg-getmeds-blue/5 px-1.5 py-0.5 text-[10px] font-semibold text-getmeds-blue-dark">
                                      ↩ Resubmitted
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>

                            {/* Right: Amount + Wait + Compact Actions */}
                            <div className="flex flex-wrap items-center gap-3 shrink-0 ml-auto">
                              <div className="text-right min-w-[96px]">
                                <p className="text-xs font-bold text-ink-primary">
                                  ₱{(order.total_amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}
                                </p>
                                <span
                                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[10px] font-semibold mt-0.5 ${waitTone(waitH)}`}
                                  title={`Submitted ${formatPHT(order.submitted_at || order.created_at, 'datetime')}`}
                                >
                                  <Clock className="w-2.5 h-2.5" />
                                  {formatWaitLabel(waitH)}
                                </span>
                              </div>
                              {!isActing && renderActionButtons(order, { compact: true })}
                            </div>
                          </div>

                          {isActing && <div className="mt-2.5">{renderReasonBox(order)}</div>}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {section.orders.map(({ order, queueIndex }) => {
                      const isActing = actionTarget?.id === order.id;
                      const mc = order.management_catered;
                      const cateredByMe = Boolean(mc) && String(mc.by_id) === String(user?.id);
                      const cateredByOther = Boolean(mc) && !cateredByMe;
                      const isUpNext = upNextOrderId === order.id;
                      const waitH = waitingHoursNum(order);
                      return (
                        <li
                          key={order.id}
                          className={`p-4 transition-colors hover:bg-slate-50/60 ${
                            cateredByMe
                              ? 'border-l-4 border-l-emerald-500 bg-emerald-50/20'
                              : cateredByOther
                                ? 'border-l-4 border-l-indigo-500 bg-indigo-50/25'
                                : isUpNext
                                  ? 'border-l-4 border-l-getmeds-blue bg-sky-50/25'
                                  : ''
                          }`}
                        >
                          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                            {/* Left: Queue # + Identity + Tags */}
                            <div className="flex items-start gap-3 min-w-0 flex-1">
                              <span
                                className={`mt-0.5 w-8 h-8 rounded-xl text-xs font-bold flex items-center justify-center shrink-0 ${
                                  isUpNext
                                    ? 'bg-getmeds-blue text-white shadow-2xs'
                                    : 'bg-slate-100 text-slate-600'
                                }`}
                                title={sortOrder === 'oldest' ? `FIFO queue position #${queueIndex}` : `Row #${queueIndex}`}
                              >
                                #{queueIndex}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <Link
                                    to={`/orders/${order.id}`}
                                    className="text-sm font-mono font-bold text-getmeds-blue hover:underline"
                                  >
                                    {order.getmeds_order_id}
                                  </Link>
                                  {isUpNext && (
                                    <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 text-[10px] font-bold uppercase tracking-wide">
                                      Up next · Earliest
                                    </span>
                                  )}
                                  <ManagementCaterBadge catered={mc} currentUserId={user?.id} />
                                </div>
                                <p className="text-sm text-ink-primary mt-0.5 font-semibold truncate">
                                  {order.customer_name}
                                </p>
                                <p className="text-xs text-ink-secondary">
                                  {order.medrep_name}
                                  {order.customer_type && (
                                    <>
                                      {' '}
                                      · <span className="capitalize">{order.customer_type}</span>
                                    </>
                                  )}
                                  <span className="text-slate-300"> · </span>
                                  <span>Submitted {formatPHT(order.submitted_at || order.created_at, 'timeline')}</span>
                                </p>
                                <OrderClassificationBadges order={order} />
                                {order.resubmission && (
                                  <p className="mt-1.5 inline-flex flex-wrap items-center gap-1 rounded-md border border-getmeds-blue/30 bg-getmeds-blue/5 px-2 py-0.5 text-[11px] text-getmeds-blue-dark">
                                    <span className="font-bold uppercase tracking-wide">↩ Resubmitted</span>
                                    — sent back by {order.resubmission.by}
                                    {order.resubmission.reason ? (
                                      <>
                                        : <span className="font-semibold">{order.resubmission.reason}</span>
                                      </>
                                    ) : (
                                      ''
                                    )}
                                  </p>
                                )}
                              </div>
                            </div>

                            {/* Right: Amount + Wait Pill + Actions (eliminates dead space) */}
                            <div className="flex flex-col lg:items-end justify-between gap-2.5 shrink-0">
                              <div className="flex items-center lg:justify-end gap-2.5">
                                <span
                                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-semibold ${waitTone(waitH)}`}
                                >
                                  <Clock className="w-3 h-3" />
                                  Waiting {formatWaitLabel(waitH)}
                                </span>
                                <p className="text-sm font-bold text-ink-primary">
                                  ₱{(order.total_amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}
                                </p>
                              </div>
                              {!isActing && renderActionButtons(order)}
                            </div>
                          </div>

                          {isActing && <div className="mt-3">{renderReasonBox(order)}</div>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-start gap-2 text-xs text-ink-secondary bg-surface border border-slate-200 rounded-lg p-3">
        <ExternalLink className="w-3.5 h-3.5 mt-0.5 shrink-0" />
        <p>
          Approving here creates the Sales Order in Zoho — the same thing that used to happen the instant a
          MedRep clicked Submit. Send Back returns the order to the MedRep as a draft with your reason attached
          so it can be fixed and resubmitted. Rejecting puts the order on hold with your reason attached instead
          — either way, nothing is ever sent to Zoho until Approve is clicked.
        </p>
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
