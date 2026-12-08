import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Clock,
  GripVertical,
  Inbox,
  Timer,
  RotateCcw,
  PauseCircle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  ArrowRightLeft,
} from 'lucide-react';
import {
  OrderClassificationBadges,
  ManagementCaterBadge,
} from './OrderClassificationBadges';
import { formatPHT } from '../../utils/dateUtils';

export const KANBAN_COLUMNS = [
  {
    key: 'queued',
    label: 'Queued',
    subtitle: 'Ready to review in order',
    icon: Inbox,
    headerClass: 'bg-sky-50/80 border-sky-200 text-sky-950',
    badgeClass: 'bg-sky-600 text-white',
    dropClass: 'ring-2 ring-sky-400 bg-sky-50/40',
  },
  {
    key: 'later',
    label: 'Can Be Done Later',
    subtitle: 'Deferred for later review',
    icon: Timer,
    headerClass: 'bg-amber-50/80 border-amber-200 text-amber-950',
    badgeClass: 'bg-amber-600 text-white',
    dropClass: 'ring-2 ring-amber-400 bg-amber-50/40',
  },
  {
    key: 'held_returned',
    label: 'Held / Returned',
    subtitle: 'Returned by MedReps & flagged',
    icon: RotateCcw,
    headerClass: 'bg-rose-50/80 border-rose-200 text-rose-950',
    badgeClass: 'bg-rose-600 text-white',
    dropClass: 'ring-2 ring-rose-400 bg-rose-50/40',
  },
];

export function resolveOrderLane(order) {
  const ml = order?.management_lane;
  const resub = order?.resubmission;
  if (ml?.lane && ['queued', 'later', 'held_returned'].includes(ml.lane)) {
    // If a MedRep resubmitted the order AFTER the last manual lane move,
    // surface it automatically in Held / Returned so it is never missed.
    if (resub?.at && ml.at && Date.parse(resub.at) > Date.parse(ml.at)) {
      return 'held_returned';
    }
    return ml.lane;
  }
  if (resub) return 'held_returned';
  return 'queued';
}

const ApprovalKanbanBoard = ({
  orders = [],
  activeHolds = [],
  userId,
  sortOrder,
  upNextOrderId,
  actionTarget,
  waitingHoursNum,
  formatWaitLabel,
  waitTone,
  renderActionButtons,
  renderReasonBox,
  onMoveLane,
  movingOrderId,
}) => {
  const [draggingId, setDraggingId] = useState(null);
  const [dragOverLane, setDragOverLane] = useState(null);
  const [showActiveHolds, setShowActiveHolds] = useState(true);

  const byLane = { queued: [], later: [], held_returned: [] };
  orders.forEach((order) => {
    const lane = resolveOrderLane(order);
    byLane[lane].push(order);
  });

  const handleDragStart = (e, order) => {
    setDraggingId(order.id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(order.id));
  };

  const handleDragEnd = () => {
    setDraggingId(null);
    setDragOverLane(null);
  };

  const handleDragOver = (e, laneKey) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverLane !== laneKey) setDragOverLane(laneKey);
  };

  const handleDrop = (e, targetLane) => {
    e.preventDefault();
    const droppedId = Number(e.dataTransfer.getData('text/plain') || draggingId);
    setDraggingId(null);
    setDragOverLane(null);
    if (!droppedId) return;
    const order = orders.find((o) => Number(o.id) === droppedId);
    if (!order) return;
    if (resolveOrderLane(order) === targetLane) return;
    onMoveLane(order, targetLane);
  };

  return (
    <div className="p-4 bg-slate-50/60">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        {KANBAN_COLUMNS.map((col) => {
          const Icon = col.icon;
          const colOrders = byLane[col.key] || [];
          const isOver = dragOverLane === col.key;
          const colTotal = colOrders.reduce((sum, o) => sum + (Number(o.total_amount) || 0), 0);

          return (
            <div
              key={col.key}
              onDragOver={(e) => handleDragOver(e, col.key)}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) {
                  setDragOverLane((prev) => (prev === col.key ? null : prev));
                }
              }}
              onDrop={(e) => handleDrop(e, col.key)}
              className={`rounded-xl border border-slate-200 bg-slate-100/60 flex flex-col min-h-[420px] transition-all ${
                isOver ? col.dropClass : ''
              }`}
            >
              {/* Column Header */}
              <div className={`px-3.5 py-2.5 rounded-t-xl border-b flex items-center justify-between gap-2 ${col.headerClass}`}>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <Icon className="w-4 h-4 shrink-0" />
                    <h3 className="text-xs font-bold uppercase tracking-wide truncate">{col.label}</h3>
                  </div>
                  <p className="text-[11px] opacity-75 truncate mt-0.5">{col.subtitle}</p>
                </div>
                <div className="text-right shrink-0">
                  <span className={`inline-flex items-center justify-center min-w-[24px] px-2 py-0.5 rounded-full text-xs font-bold ${col.badgeClass}`}>
                    {colOrders.length}
                  </span>
                  {colTotal > 0 && (
                    <p className="text-[10px] font-semibold opacity-75 mt-0.5">
                      ₱{colTotal.toLocaleString('en-PH', { maximumFractionDigits: 0 })}
                    </p>
                  )}
                </div>
              </div>

              {/* Cards */}
              <div className="p-2.5 space-y-2.5 flex-1">
                {colOrders.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-300/80 bg-white/60 py-8 px-3 text-center text-xs text-ink-secondary">
                    {isOver ? (
                      <span className="font-semibold text-getmeds-blue">Drop order here</span>
                    ) : (
                      <span>Drag orders here to move to <strong>{col.label}</strong></span>
                    )}
                  </div>
                ) : (
                  colOrders.map((order, idx) => {
                    const isActing = actionTarget?.id === order.id;
                    const mc = order.management_catered;
                    const cateredByMe = Boolean(mc) && String(mc.by_id) === String(userId);
                    const cateredByOther = Boolean(mc) && !cateredByMe;
                    const isUpNext = col.key === 'queued' && upNextOrderId === order.id;
                    const waitH = waitingHoursNum(order);
                    const isDragging = draggingId === order.id;
                    const isMoving = movingOrderId === order.id;

                    return (
                      <div
                        key={order.id}
                        draggable={!isActing}
                        onDragStart={(e) => handleDragStart(e, order)}
                        onDragEnd={handleDragEnd}
                        className={`rounded-xl border bg-white p-3 shadow-2xs transition-all cursor-grab active:cursor-grabbing ${
                          isDragging ? 'opacity-45 scale-[0.98] border-getmeds-blue' : 'border-slate-200 hover:border-slate-300 hover:shadow-sm'
                        } ${isMoving ? 'opacity-70' : ''} ${
                          cateredByMe
                            ? 'border-l-4 border-l-emerald-500'
                            : cateredByOther
                              ? 'border-l-4 border-l-indigo-500'
                              : isUpNext
                                ? 'border-l-4 border-l-getmeds-blue'
                                : ''
                        }`}
                      >
                        {/* Top row: Drag handle + # + Order ID + Amount */}
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <GripVertical className="w-3.5 h-3.5 text-slate-300 shrink-0" />
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                                isUpNext ? 'bg-getmeds-blue text-white' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              #{idx + 1}
                            </span>
                            <Link
                              to={`/orders/${order.id}`}
                              onClick={(e) => e.stopPropagation()}
                              className="text-xs font-mono font-bold text-getmeds-blue hover:underline truncate"
                            >
                              {order.getmeds_order_id}
                            </Link>
                          </div>
                          <span className="text-xs font-bold text-ink-primary shrink-0">
                            ₱{(order.total_amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}
                          </span>
                        </div>

                        {/* Customer + MedRep */}
                        <p className="text-xs font-semibold text-ink-primary truncate mt-1.5">
                          {order.customer_name}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-1.5 mt-0.5 text-[11px] text-ink-secondary">
                          <span className="truncate">{order.medrep_name}</span>
                          <span
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[10px] font-semibold shrink-0 ${waitTone(waitH)}`}
                            title={`Submitted ${formatPHT(order.submitted_at || order.created_at, 'datetime')}`}
                          >
                            <Clock className="w-2.5 h-2.5" />
                            {formatWaitLabel(waitH)}
                          </span>
                        </div>

                        {/* Badges */}
                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                          {isUpNext && (
                            <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 text-[10px] font-bold uppercase tracking-wide">
                              Up next
                            </span>
                          )}
                          <ManagementCaterBadge catered={mc} currentUserId={userId} compact />
                          <OrderClassificationBadges order={order} compact />
                        </div>

                        {/* Resubmission banner */}
                        {order.resubmission && (
                          <div className="mt-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2 py-1.5 text-[11px] text-indigo-950 leading-snug">
                            <span className="font-bold uppercase tracking-wide text-indigo-700">↩ Returned by MedRep</span>
                            {order.resubmission.reason ? (
                              <span className="block text-indigo-900 mt-0.5">
                                Was sent back: {order.resubmission.reason}
                              </span>
                            ) : null}
                          </div>
                        )}

                        {/* Shared lane mover note */}
                        {order.management_lane?.by && col.key !== 'queued' && (
                          <p className="mt-1.5 text-[10px] text-slate-400">
                            Moved here by {order.management_lane.by}
                          </p>
                        )}

                        {/* Actions or Reason Box */}
                        <div className="mt-2.5 pt-2 border-t border-slate-100 space-y-2">
                          {isActing ? renderReasonBox(order) : renderActionButtons(order, { compact: true })}

                          {/* Quick non-drag lane switch (touch/mobile friendly) */}
                          {!isActing && (
                            <div className="flex items-center gap-1 text-[10px] text-ink-secondary pt-1">
                              <ArrowRightLeft className="w-3 h-3 text-slate-400 shrink-0" />
                              <span className="text-slate-400">Move:</span>
                              {KANBAN_COLUMNS.filter((c) => c.key !== col.key).map((target) => (
                                <button
                                  key={target.key}
                                  type="button"
                                  disabled={isMoving}
                                  onClick={() => onMoveLane(order, target.key)}
                                  className="px-1.5 py-0.5 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 font-semibold disabled:opacity-50"
                                >
                                  {target.label}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}

                {/* Active Holds reference inside Held / Returned column */}
                {col.key === 'held_returned' && activeHolds.length > 0 && (
                  <div className="pt-2 border-t border-rose-200/70">
                    <button
                      type="button"
                      onClick={() => setShowActiveHolds((v) => !v)}
                      className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-[11px] font-bold text-rose-800 hover:bg-rose-100/60 transition-colors"
                    >
                      <span className="flex items-center gap-1.5">
                        <PauseCircle className="w-3.5 h-3.5" />
                        Active Holds ({activeHolds.length})
                      </span>
                      {showActiveHolds ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    </button>

                    {showActiveHolds && (
                      <div className="mt-1.5 space-y-1.5 max-h-64 overflow-y-auto pr-0.5">
                        {activeHolds.slice(0, 15).map((h) => (
                          <Link
                            key={`hold-${h.order_id}`}
                            to={`/orders/${h.order_id}`}
                            className={`block rounded-lg border bg-white/90 px-2.5 py-2 hover:bg-white hover:border-rose-300 transition-colors ${
                              h.catered_by_me ? 'border-l-4 border-l-rose-500 border-rose-200' : 'border-slate-200'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="text-[11px] font-mono font-bold text-getmeds-blue truncate">
                                {h.getmeds_order_id}
                              </span>
                              <span className="px-1.5 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[9px] font-bold shrink-0">
                                {h.badge_label}
                              </span>
                            </div>
                            <p className="text-[11px] font-medium text-ink-primary truncate mt-0.5">
                              {h.customer_name || '—'}
                            </p>
                            {h.reason && (
                              <p className="text-[10px] text-ink-secondary line-clamp-1 mt-0.5">{h.reason}</p>
                            )}
                            <div className="flex items-center justify-between text-[10px] text-slate-400 mt-1">
                              <span>{h.catered_by_me ? 'You catered' : h.management_catered ? `Catered: ${h.management_catered.by}` : 'Uncatered'}</span>
                              <ExternalLink className="w-2.5 h-2.5" />
                            </div>
                          </Link>
                        ))}
                        {activeHolds.length > 15 && (
                          <Link
                            to="/management/exceptions"
                            className="block text-center text-[11px] font-semibold text-rose-700 hover:underline py-1"
                          >
                            View all {activeHolds.length} held orders in Exception Hub →
                          </Link>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default ApprovalKanbanBoard;
