import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  GripVertical,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  ShieldCheck,
  Undo2,
  XCircle,
  UserCheck,
  UserMinus,
  PauseCircle,
  ArrowRight,
} from 'lucide-react';
import {
  TRANSACTION_KIND_META,
  inferTransactionKind,
} from './OrderClassificationBadges';
import { formatPHT } from '../../utils/dateUtils';

export const KANBAN_COLUMNS = [
  {
    key: 'queued',
    label: 'Queued',
    shortLabel: 'Queue',
    subtitle: 'Ready to review in order',
    accent: 'bg-sky-500/80',
    emptyText: 'No orders waiting in queue.',
  },
  {
    key: 'later',
    label: 'Can Be Done Later',
    shortLabel: 'Later',
    subtitle: 'Deferred for later review',
    accent: 'bg-amber-500/80',
    emptyText: 'Drag any order here to review later.',
  },
  {
    key: 'held_returned',
    label: 'Held / Returned',
    shortLabel: 'Held',
    subtitle: 'Returned by MedReps & flagged',
    accent: 'bg-rose-500/80',
    emptyText: 'Returned & flagged orders appear here.',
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

const peso = (n) =>
  `₱${Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const pesoCompact = (n) => {
  const v = Number(n || 0);
  if (v === 0) return '₱0';
  if (v >= 1_000_000) return `₱${(v / 1_000_000).toFixed(1)}M`;
  return `₱${Math.round(v).toLocaleString('en-PH')}`;
};

function entityShort(order) {
  const cls = order?.classification?.invoicing_entity;
  if (cls) return cls;
  const raw = String(order?.invoicing_from || '').toLowerCase();
  if (raw.includes('getmeds')) return 'GPI';
  if (raw.includes('2mg')) return '2MG';
  return null;
}

function firstName(full) {
  const s = String(full || '').trim();
  if (!s) return '';
  return s.split(/\s+/)[0];
}

const ApprovalKanbanBoard = ({
  orders = [],
  activeHolds = [],
  userId,
  upNextOrderId,
  actionTarget,
  waitingHoursNum,
  formatWaitLabel,
  renderReasonBox,
  onApprove,
  onSendBack,
  onReject,
  onCater,
  onReleaseCater,
  approvingOrderId,
  cateringOrderId,
  onMoveLane,
  movingOrderId,
}) => {
  const [draggingId, setDraggingId] = useState(null);
  const [dragOverLane, setDragOverLane] = useState(null);
  const [collapsedLanes, setCollapsedLanes] = useState({});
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

  const toggleCollapse = (key) => {
    setCollapsedLanes((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="px-2.5 sm:px-3.5 py-3.5 bg-white">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 items-start">
        {KANBAN_COLUMNS.map((col) => {
          const colOrders = byLane[col.key] || [];
          const isOver = dragOverLane === col.key;
          const isCollapsed = Boolean(collapsedLanes[col.key]);
          const colTotal = colOrders.reduce((sum, o) => sum + (Number(o.total_amount) || 0), 0);

          return (
            <section
              key={col.key}
              onDragOver={(e) => handleDragOver(e, col.key)}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) {
                  setDragOverLane((prev) => (prev === col.key ? null : prev));
                }
              }}
              onDrop={(e) => handleDrop(e, col.key)}
              className={`min-w-0 rounded-xl border transition-colors flex flex-col overflow-hidden ${
                isOver
                  ? 'bg-sky-50/50 border-sky-300 ring-1 ring-sky-200'
                  : 'bg-[#F7F8FA] border-slate-200/75'
              }`}
            >
              {/* Thin 2px accent rule */}
              <div className={`h-[2px] w-full ${col.accent}`} />

              {/* Clean typographic column header */}
              <div className="px-3 pt-2.5 pb-2 flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => toggleCollapse(col.key)}
                  className="flex items-start gap-1.5 text-left min-w-0 group"
                >
                  {isCollapsed ? (
                    <ChevronRight className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <h3 className="text-[12.5px] font-semibold text-slate-800 tracking-tight truncate">
                        {col.label}
                      </h3>
                      <span className="text-[10.5px] font-semibold text-slate-500 bg-white border border-slate-200/80 rounded-full px-1.5 tabular-nums leading-4 shrink-0">
                        {colOrders.length}
                      </span>
                    </div>
                    <p className="text-[10.5px] text-slate-500 mt-0.5 truncate">
                      {col.subtitle}
                    </p>
                  </div>
                </button>

                {colOrders.length > 0 && (
                  <span className="text-[10.5px] font-medium text-slate-500 tabular-nums shrink-0 mt-0.5">
                    {pesoCompact(colTotal)}
                  </span>
                )}
              </div>

              {/* Cards list */}
              {!isCollapsed && (
                <div className="px-2 pb-2.5 space-y-2 max-h-[68vh] overflow-y-auto">
                  {colOrders.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-200/90 bg-white/50 px-3 py-6 text-center">
                      <p className="text-[11px] text-slate-400">
                        {isOver ? 'Drop order here' : col.emptyText}
                      </p>
                    </div>
                  ) : (
                    colOrders.map((order) => {
                      const isActing = actionTarget?.id === order.id;
                      const mc = order.management_catered;
                      const cateredByMe = Boolean(mc) && String(mc.by_id) === String(userId);
                      const cateredByOther = Boolean(mc) && !cateredByMe;
                      const isUpNext = col.key === 'queued' && upNextOrderId === order.id;
                      const waitH = waitingHoursNum(order);
                      const isDragging = draggingId === order.id;
                      const isMoving = movingOrderId === order.id;
                      const approveBusy = approvingOrderId === order.id;
                      const caterBusy = cateringOrderId === order.id;
                      const amount = Number(order.total_amount || 0);
                      const entity = entityShort(order);
                      const kindKey = inferTransactionKind(order);
                      const kindLabel = TRANSACTION_KIND_META[kindKey]?.label || null;
                      const isCsp = Boolean(order.classification?.is_csp);

                      return (
                        <article
                          key={order.id}
                          draggable={!isActing}
                          onDragStart={(e) => handleDragStart(e, order)}
                          onDragEnd={handleDragEnd}
                          className={`group bg-white rounded-lg border px-2.5 py-2 transition-all ${
                            isDragging
                              ? 'opacity-45 border-sky-300'
                              : isUpNext
                                ? 'border-sky-300/90 hover:border-sky-400 hover:shadow-[0_2px_8px_rgba(15,23,42,0.06)]'
                                : 'border-slate-200/85 hover:border-slate-300 hover:shadow-[0_2px_8px_rgba(15,23,42,0.06)]'
                          } ${isMoving ? 'opacity-65' : ''} ${!isActing ? 'cursor-grab active:cursor-grabbing' : ''}`}
                        >
                          {/* Line 1: Customer name + Amount */}
                          <div className="flex items-baseline justify-between gap-2">
                            <Link
                              to={`/orders/${order.id}`}
                              onClick={(e) => e.stopPropagation()}
                              className="text-[12.5px] font-semibold text-slate-900 hover:text-getmeds-blue leading-snug truncate"
                              title={order.customer_name}
                            >
                              {order.customer_name || 'Unnamed customer'}
                            </Link>
                            <span
                              className={`text-[12px] font-semibold tabular-nums shrink-0 ${
                                amount <= 0 ? 'text-slate-400 font-medium' : 'text-slate-900'
                              }`}
                            >
                              {amount <= 0 ? '₱0' : peso(amount)}
                            </span>
                          </div>

                          {/* Line 2: Order ID · MedRep + Wait time */}
                          <div className="mt-0.5 flex items-center justify-between gap-2 text-[10.5px] text-slate-500">
                            <div className="flex items-center gap-1 min-w-0">
                              <GripVertical className="w-2.5 h-2.5 text-slate-300 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 -ml-1" />
                              <Link
                                to={`/orders/${order.id}`}
                                onClick={(e) => e.stopPropagation()}
                                className="font-mono text-slate-600 hover:text-getmeds-blue hover:underline shrink-0"
                              >
                                {order.getmeds_order_id}
                              </Link>
                              {order.medrep_name && (
                                <>
                                  <span className="text-slate-300">·</span>
                                  <span className="truncate">{order.medrep_name}</span>
                                </>
                              )}
                            </div>

                            <span
                              className={`font-mono text-[10.5px] tabular-nums shrink-0 ${
                                waitH >= 4
                                  ? 'text-rose-600 font-semibold'
                                  : waitH >= 1
                                    ? 'text-amber-700 font-medium'
                                    : 'text-slate-400'
                              }`}
                              title={`Submitted ${formatPHT(order.submitted_at || order.created_at, 'datetime')}`}
                            >
                              {formatWaitLabel(waitH)}
                            </span>
                          </div>

                          {/* Line 3: Quiet inline metadata strip */}
                          <div className="mt-1.5 flex items-center justify-between gap-2 text-[10.5px] text-slate-500">
                            <div className="flex items-center gap-1.5 min-w-0 truncate">
                              {entity && (
                                <span className="font-mono text-[10px] font-semibold text-slate-600 shrink-0">
                                  {entity}
                                </span>
                              )}
                              {order.division && (
                                <span className="text-slate-500 shrink-0">{order.division}</span>
                              )}
                              {kindLabel && (
                                <>
                                  <span className="text-slate-300">·</span>
                                  <span className="truncate text-slate-500">{kindLabel}</span>
                                </>
                              )}
                              {isCsp && (
                                <span className="text-[10px] font-semibold text-violet-700 shrink-0">CSP</span>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {isUpNext && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-sky-700">
                                  <span className="w-1.5 h-1.5 rounded-full bg-sky-500" />
                                  Next
                                </span>
                              )}
                              {cateredByMe && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-700">
                                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                  You
                                </span>
                              )}
                              {cateredByOther && (
                                <span
                                  className="inline-flex items-center gap-1 text-[10px] font-medium text-indigo-700"
                                  title={`Catered by ${mc.by}`}
                                >
                                  <span className="w-1.5 h-1.5 rounded-full bg-indigo-500" />
                                  {firstName(mc.by)}
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Resubmission note (clean left-border quote) */}
                          {order.resubmission && (
                            <div className="mt-1.5 pl-2 border-l-2 border-amber-400 text-[10.5px] text-slate-600 leading-snug line-clamp-2">
                              <span className="font-medium text-amber-800">Returned by MedRep</span>
                              {order.resubmission.reason ? ` — ${order.resubmission.reason}` : ''}
                            </div>
                          )}

                          {/* Shared lane mover note (quiet) */}
                          {order.management_lane?.by && col.key !== 'queued' && (
                            <p className="mt-1 text-[10px] text-slate-400 truncate">
                              Moved by {firstName(order.management_lane.by)}
                            </p>
                          )}

                          {/* Actions or inline Reason Box */}
                          <div className="mt-2 pt-1.5 border-t border-slate-100">
                            {isActing ? (
                              renderReasonBox(order)
                            ) : (
                              <div className="flex items-center justify-between gap-1.5">
                                <div className="flex items-center gap-1">
                                  {/* Dec 11, 2026: Approve only on an order you catered; otherwise
                                      "Cater & review" claims it and opens the whole order first. */}
                                  {cateredByMe ? (
                                    <button
                                      type="button"
                                      disabled={approveBusy}
                                      onClick={() => onApprove(order)}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[10.5px] font-semibold transition-colors disabled:opacity-50"
                                    >
                                      <ShieldCheck className="w-3 h-3" />
                                      {approveBusy ? 'Syncing…' : 'Approve'}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={caterBusy}
                                      onClick={() => onCater(order, { open: true })}
                                      title={cateredByOther ? `Take over from ${mc.by} and open the order to review it` : 'Tag as yours and open the order to review it'}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-sky-600 hover:bg-sky-700 text-white text-[10.5px] font-semibold transition-colors disabled:opacity-50"
                                    >
                                      <UserCheck className="w-3 h-3" />
                                      {caterBusy ? 'Opening…' : cateredByOther ? 'Take over & review' : 'Cater & review'}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    disabled={approveBusy}
                                    onClick={() => onSendBack(order)}
                                    title="Send back to MedRep"
                                    className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[10.5px] font-medium text-slate-600 hover:text-sky-700 hover:bg-sky-50 transition-colors disabled:opacity-50"
                                  >
                                    <Undo2 className="w-3 h-3" />
                                    <span className="hidden xl:inline">Return</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={approveBusy}
                                    onClick={() => onReject(order)}
                                    title="Reject order"
                                    className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[10.5px] font-medium text-slate-500 hover:text-rose-700 hover:bg-rose-50 transition-colors disabled:opacity-50"
                                  >
                                    <XCircle className="w-3 h-3" />
                                  </button>
                                </div>

                                <div className="flex items-center gap-1">
                                  {cateredByMe && (
                                    <button
                                      type="button"
                                      disabled={caterBusy}
                                      onClick={() => onReleaseCater(order)}
                                      title="Release catering"
                                      className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[10.5px] font-medium text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors disabled:opacity-50"
                                    >
                                      <UserMinus className="w-3 h-3" />
                                      <span>Release</span>
                                    </button>
                                  )}

                                  {/* Subtle quick lane move for non-drag / touch */}
                                  <div className="hidden sm:flex items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity border-l border-slate-100 pl-1">
                                    {KANBAN_COLUMNS.filter((c) => c.key !== col.key).map((target) => (
                                      <button
                                        key={target.key}
                                        type="button"
                                        disabled={isMoving}
                                        onClick={() => onMoveLane(order, target.key)}
                                        title={`Move to ${target.label}`}
                                        className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded text-[10px] font-medium text-slate-400 hover:text-slate-800 hover:bg-slate-100 disabled:opacity-50"
                                      >
                                        <ArrowRight className="w-2.5 h-2.5" />
                                        {target.shortLabel}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        </article>
                      );
                    })
                  )}

                  {/* Active Holds reference inside Held / Returned column */}
                  {col.key === 'held_returned' && activeHolds.length > 0 && (
                    <div className="pt-2 mt-1 border-t border-slate-200/80">
                      <button
                        type="button"
                        onClick={() => setShowActiveHolds((v) => !v)}
                        className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-[11px] font-semibold text-slate-600 hover:text-slate-900 hover:bg-white/70 transition-colors"
                      >
                        <span className="flex items-center gap-1.5">
                          <PauseCircle className="w-3.5 h-3.5 text-rose-500" />
                          Active Holds
                          <span className="text-[10.5px] font-semibold text-slate-500 bg-white border border-slate-200/80 rounded-full px-1.5 tabular-nums">
                            {activeHolds.length}
                          </span>
                        </span>
                        {showActiveHolds ? (
                          <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
                        )}
                      </button>

                      {showActiveHolds && (
                        <div className="mt-1.5 space-y-1.5 max-h-60 overflow-y-auto">
                          {activeHolds.slice(0, 15).map((h) => (
                            <Link
                              key={`hold-${h.order_id}`}
                              to={`/orders/${h.order_id}`}
                              className="block rounded-lg border border-slate-200/80 bg-white px-2.5 py-2 hover:border-slate-300 hover:shadow-[0_1px_4px_rgba(15,23,42,0.05)] transition-all"
                            >
                              <div className="flex items-center justify-between gap-1.5">
                                <span className="text-[11px] font-mono font-semibold text-slate-700 truncate">
                                  {h.getmeds_order_id}
                                </span>
                                <span className="text-[10px] font-medium text-rose-700 shrink-0">
                                  {h.badge_label}
                                </span>
                              </div>
                              <p className="text-[11.5px] font-medium text-slate-900 truncate mt-0.5">
                                {h.customer_name || '—'}
                              </p>
                              {h.reason && (
                                <p className="text-[10.5px] text-slate-500 line-clamp-1 mt-0.5">{h.reason}</p>
                              )}
                              <div className="flex items-center justify-between text-[10px] text-slate-400 mt-1">
                                <span>
                                  {h.catered_by_me
                                    ? 'You catered'
                                    : h.management_catered
                                      ? `Catered: ${firstName(h.management_catered.by)}`
                                      : 'Uncatered'}
                                </span>
                                <ExternalLink className="w-2.5 h-2.5" />
                              </div>
                            </Link>
                          ))}
                          {activeHolds.length > 15 && (
                            <Link
                              to="/management/exceptions"
                              className="block text-center text-[11px] font-medium text-slate-600 hover:text-slate-900 py-1"
                            >
                              View all {activeHolds.length} held orders →
                            </Link>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
};

export default ApprovalKanbanBoard;
