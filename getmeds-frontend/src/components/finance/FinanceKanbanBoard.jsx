import React, { useMemo, useState, useEffect } from 'react';
import {
  RotateCcw, ChevronDown, ChevronRight, ArrowUpDown, GripVertical,
} from 'lucide-react';
import {
  classifyFinanceLane,
  entityShortLabel,
  proofStatus,
  shortTermLabel,
} from './financeBoardClassifier';

const peso = (n) =>
  `₱${Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const pesoCompact = (n) => {
  const v = Number(n || 0);
  if (v === 0) return '₱0';
  if (v >= 1_000_000) return `₱${(v / 1_000_000).toFixed(1)}M`;
  return `₱${Math.round(v).toLocaleString('en-PH')}`;
};

function waitingMeta(order) {
  const iso = order.submitted_at || order.created_at;
  if (!iso) return { text: '—', overdue: false, ms: 0 };
  const ms = Math.max(0, Date.now() - new Date(iso).getTime());
  const mins = Math.floor(ms / 60_000);
  let text;
  if (mins < 60) text = `${mins}m`;
  else {
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) text = `${hrs}h`;
    else text = `${Math.floor(hrs / 24)}d`;
  }
  return { text, overdue: ms > 2 * 3_600_000, ms };
}

const LANES = [
  {
    key: 'paid',
    title: 'Paid & Direct',
    subtitle: 'Advance, Cash, COD',
    accent: 'bg-emerald-500/80',
    dot: 'bg-emerald-500',
    emptyText: 'No direct paid orders waiting.',
  },
  {
    key: 'credit',
    title: 'Credit & Hospital',
    subtitle: 'NET, PDC, Hospital PO, Gov',
    accent: 'bg-sky-500/80',
    dot: 'bg-sky-500',
    emptyText: 'No credit or hospital orders waiting.',
  },
  {
    key: 'promats',
    title: 'Promats & Freebies',
    subtitle: '₱0.00 · Donation, Samples',
    accent: 'bg-violet-400/80',
    dot: 'bg-violet-400',
    emptyText: 'No promats or samples waiting.',
  },
  {
    key: 'deferred',
    title: 'Returned & Later',
    subtitle: 'Resubmitted holds + saved for later',
    accent: 'bg-amber-500/80',
    dot: 'bg-amber-500',
    emptyText: 'Drag any order here to set it aside.',
  },
];

function loadDeferredSet(storageKey) {
  try {
    const raw = localStorage.getItem(storageKey);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

const FinanceKanbanBoard = ({ orders = [], userId, onOpenOrder, totalInQueue = 0 }) => {
  const storageKey = `finance_board_deferred_v1:${userId || 'anon'}`;

  const [deferredIds, setDeferredIds] = useState(() => loadDeferredSet(storageKey));
  const [entityFilter, setEntityFilter] = useState('all'); // 'all' | '2MG' | 'GPI' | 'Split'
  const [proofFilter, setProofFilter] = useState('all');   // 'all' | 'attached' | 'none'
  const [sortBy, setSortBy] = useState('oldest');          // 'oldest' | 'newest' | 'amount'
  const [dragOrderId, setDragOrderId] = useState(null);
  const [dragOverLane, setDragOverLane] = useState(null);
  const [collapsedLanes, setCollapsedLanes] = useState({});

  // Persist deferred set and prune IDs that are no longer in the queue
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(Array.from(deferredIds)));
    } catch {
      // ignore storage quota errors
    }
  }, [deferredIds, storageKey]);

  const deferOrder = (orderId) => {
    setDeferredIds((prev) => {
      const next = new Set(prev);
      next.add(orderId);
      return next;
    });
  };

  const restoreOrder = (orderId) => {
    setDeferredIds((prev) => {
      if (!prev.has(orderId)) return prev;
      const next = new Set(prev);
      next.delete(orderId);
      return next;
    });
  };

  // Filter & sort orders cleanly
  const filteredOrders = useMemo(() => {
    const list = orders.filter((order) => {
      if (entityFilter !== 'all') {
        if (entityShortLabel(order) !== entityFilter) return false;
      }
      if (proofFilter !== 'all') {
        const ps = proofStatus(order);
        if (proofFilter === 'attached' && ps !== 'attached') return false;
        if (proofFilter === 'none' && ps === 'attached') return false;
      }
      return true;
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === 'amount') {
        return Number(b.total_amount || 0) - Number(a.total_amount || 0);
      }
      const ta = new Date(a.submitted_at || a.created_at || 0).getTime();
      const tb = new Date(b.submitted_at || b.created_at || 0).getTime();
      return sortBy === 'oldest' ? ta - tb : tb - ta;
    });
    return sorted;
  }, [orders, entityFilter, proofFilter, sortBy]);

  // Bucket into the 4 lanes
  const lanesData = useMemo(() => {
    const buckets = { paid: [], credit: [], promats: [], deferred: [] };
    for (const order of filteredOrders) {
      const lane = classifyFinanceLane(order, deferredIds);
      buckets[lane].push(order);
    }
    // Within Returned & Later, put resubmitted holds first so MedRep follow-ups stand out
    buckets.deferred.sort((a, b) => {
      const ar = a.resubmitted_at ? 1 : 0;
      const br = b.resubmitted_at ? 1 : 0;
      return br - ar;
    });
    return buckets;
  }, [filteredOrders, deferredIds]);

  // Entity counts for the slim segmented bar
  const entityCounts = useMemo(() => {
    const counts = { all: orders.length, '2MG': 0, GPI: 0, Split: 0 };
    for (const o of orders) {
      const lbl = entityShortLabel(o);
      if (lbl && counts[lbl] !== undefined) counts[lbl] += 1;
    }
    return counts;
  }, [orders]);

  const handleDropOnLane = (laneKey, e) => {
    e.preventDefault();
    const rawId = e.dataTransfer.getData('text/plain');
    const id = Number(rawId || dragOrderId);
    setDragOverLane(null);
    setDragOrderId(null);
    if (!id) return;
    if (laneKey === 'deferred') {
      deferOrder(id);
    } else {
      restoreOrder(id);
    }
  };

  const toggleCollapse = (key) => {
    setCollapsedLanes((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const isTruncated = totalInQueue > orders.length;

  return (
    <div className="space-y-3">
      {/* Slim, calm control bar — single row, zero pill clutter */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-3 sm:px-4 py-2.5 bg-[#F8FAFC] border-b border-slate-200/80">
        {/* Left: Entity filter + Proof filter */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-lg bg-white border border-slate-200/90 p-0.5 text-xs">
            {[
              { key: 'all', label: 'All' },
              { key: '2MG', label: '2MG' },
              { key: 'GPI', label: 'GPI' },
              { key: 'Split', label: 'Split' },
            ].map(({ key, label }) => {
              const active = entityFilter === key;
              const cnt = entityCounts[key] || 0;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setEntityFilter(key)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                    active
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                  <span className={`ml-1 text-[11px] ${active ? 'text-slate-300' : 'text-slate-400'}`}>
                    {cnt}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="inline-flex items-center rounded-lg bg-white border border-slate-200/90 p-0.5 text-xs">
            {[
              { key: 'all', label: 'Any proof' },
              { key: 'attached', label: 'With proof' },
              { key: 'none', label: 'No proof' },
            ].map(({ key, label }) => {
              const active = proofFilter === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setProofFilter(key)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                    active
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Sort & subtle hint */}
        <div className="flex items-center gap-2.5 text-xs">
          {isTruncated && (
            <span className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200/70 px-2 py-0.5 rounded">
              Showing {orders.length} of {totalInQueue}
            </span>
          )}
          <label className="inline-flex items-center gap-1.5 text-slate-500">
            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              className="bg-white border border-slate-200/90 rounded-md px-2 py-1 text-xs font-medium text-slate-700 focus:outline-none focus:ring-1 focus:ring-slate-400"
            >
              <option value="oldest">Oldest first (FIFO)</option>
              <option value="newest">Newest first</option>
              <option value="amount">Highest amount</option>
            </select>
          </label>
        </div>
      </div>

      {/* 4-column board — 4 columns automatically at 100% laptop view (lg: 1024px+) */}
      <div className="px-2.5 sm:px-3.5 pb-3.5">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5 xl:gap-3 items-start">
          {LANES.map((lane) => {
            const items = lanesData[lane.key] || [];
            const laneTotal = items.reduce((sum, o) => sum + Number(o.total_amount || 0), 0);
            const isOver = dragOverLane === lane.key;
            const isCollapsed = Boolean(collapsedLanes[lane.key]);

            return (
              <section
                key={lane.key}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOverLane !== lane.key) setDragOverLane(lane.key);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget)) {
                    setDragOverLane(null);
                  }
                }}
                onDrop={(e) => handleDropOnLane(lane.key, e)}
                className={`min-w-0 rounded-xl border transition-colors flex flex-col overflow-hidden ${
                  isOver
                    ? 'bg-sky-50/50 border-sky-300 ring-1 ring-sky-200'
                    : 'bg-[#F7F8FA] border-slate-200/75'
                }`}
              >
                {/* Thin 2px accent rule */}
                <div className={`h-[2px] w-full ${lane.accent}`} />

                {/* Clean typographic column header */}
                <div className="px-2.5 xl:px-3 pt-2.5 pb-2 flex items-start justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => toggleCollapse(lane.key)}
                    className="flex items-start gap-1 text-left min-w-0 group"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-slate-400 mt-0.5 shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <h3 className="text-[12.5px] font-semibold text-slate-800 tracking-tight truncate">
                          {lane.title}
                        </h3>
                        <span className="text-[10.5px] font-semibold text-slate-500 bg-white border border-slate-200/80 rounded-full px-1.5 tabular-nums leading-4 shrink-0">
                          {items.length}
                        </span>
                      </div>
                      <p className="text-[10.5px] text-slate-500 mt-0.5 truncate">
                        {lane.subtitle}
                      </p>
                    </div>
                  </button>

                  {lane.key !== 'promats' && items.length > 0 && (
                    <span className="text-[10.5px] font-medium text-slate-500 tabular-nums shrink-0 mt-0.5">
                      {pesoCompact(laneTotal)}
                    </span>
                  )}
                </div>

                {/* Cards list */}
                {!isCollapsed && (
                  <div className="px-2 pb-2 space-y-1.5 max-h-[68vh] overflow-y-auto">
                    {items.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-slate-200/90 bg-white/50 px-2.5 py-5 text-center">
                        <p className="text-[11px] text-slate-400">{lane.emptyText}</p>
                      </div>
                    ) : (
                      items.map((order) => {
                        const wait = waitingMeta(order);
                        const entity = entityShortLabel(order);
                        const ps = proofStatus(order);
                        const term = shortTermLabel(order.intake_payment_terms);
                        const isManuallyDeferred = deferredIds.has(order.id);
                        const isResubmitted = Boolean(order.resubmitted_at);
                        const amount = Number(order.total_amount || 0);

                        return (
                          <article
                            key={order.id}
                            draggable
                            onDragStart={(e) => {
                              setDragOrderId(order.id);
                              e.dataTransfer.setData('text/plain', String(order.id));
                              e.dataTransfer.effectAllowed = 'move';
                            }}
                            onDragEnd={() => {
                              setDragOrderId(null);
                              setDragOverLane(null);
                            }}
                            onClick={() => onOpenOrder(order.id)}
                            className={`group bg-white rounded-lg border border-slate-200/85 px-2.5 py-2 cursor-pointer transition-all hover:border-slate-300 hover:shadow-[0_2px_8px_rgba(15,23,42,0.06)] ${
                              dragOrderId === order.id ? 'opacity-50' : ''
                            }`}
                          >
                            {/* Line 1: Customer name + Amount */}
                            <div className="flex items-baseline justify-between gap-1.5">
                              <p
                                className="text-[12px] font-semibold text-slate-900 leading-snug truncate"
                                title={order.customer_name}
                              >
                                {order.customer_name || 'Unnamed customer'}
                              </p>
                              <span
                                className={`text-[11.5px] font-semibold tabular-nums shrink-0 ${
                                  amount <= 0 ? 'text-slate-400 font-medium' : 'text-slate-900'
                                }`}
                              >
                                {amount <= 0 ? '₱0' : peso(amount)}
                              </span>
                            </div>

                            {/* Line 2: Order ID · MedRep */}
                            <div className="mt-0.5 flex items-center justify-between gap-1.5 text-[10.5px] text-slate-500">
                              <div className="flex items-center gap-1 min-w-0">
                                <GripVertical className="w-2.5 h-2.5 text-slate-300 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 -ml-1" />
                                <span className="font-mono text-slate-600 shrink-0">
                                  {order.getmeds_order_id}
                                </span>
                                {order.medrep_name && (
                                  <>
                                    <span className="text-slate-300">·</span>
                                    <span className="truncate">{order.medrep_name}</span>
                                  </>
                                )}
                              </div>
                            </div>

                            {/* Resubmitted note (only when returned from hold) */}
                            {isResubmitted && (
                              <div className="mt-1.5 pl-2 border-l-2 border-amber-400 text-[10.5px] text-slate-600 leading-snug line-clamp-2">
                                <span className="font-medium text-amber-800">Resubmitted</span>
                                {order.resubmit_note ? ` — ${order.resubmit_note}` : ''}
                              </div>
                            )}

                            {/* Line 3: Quiet inline metadata strip */}
                            <div className="mt-1.5 pt-1.5 border-t border-slate-100 flex items-center justify-between gap-1.5 text-[10.5px]">
                              <div className="flex items-center gap-1.5 min-w-0 text-slate-500 truncate">
                                {entity && (
                                  <span
                                    className={`font-mono text-[10px] font-semibold shrink-0 ${
                                      entity === 'Split' ? 'text-amber-700' : 'text-slate-600'
                                    }`}
                                  >
                                    {entity === 'Split' ? 'Split (2)' : entity}
                                  </span>
                                )}
                                {term && (
                                  <span className="truncate text-slate-500" title={order.intake_payment_terms}>
                                    {term}
                                  </span>
                                )}
                                {lane.key !== 'promats' && (
                                  <span className="inline-flex items-center gap-1 shrink-0">
                                    <span
                                      className={`w-1.5 h-1.5 rounded-full ${
                                        ps === 'attached'
                                          ? 'bg-emerald-500'
                                          : ps === 'waived'
                                          ? 'bg-slate-300'
                                          : 'bg-amber-400'
                                      }`}
                                    />
                                    <span className={ps === 'attached' ? 'text-emerald-700' : 'text-slate-400'}>
                                      {ps === 'attached' ? 'Proof' : ps === 'waived' ? 'Waived' : 'No proof'}
                                    </span>
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center gap-1 shrink-0">
                                {isManuallyDeferred && (
                                  <button
                                    type="button"
                                    title="Move back to auto lane"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      restoreOrder(order.id);
                                    }}
                                    className="inline-flex items-center gap-0.5 text-[10px] font-medium text-slate-500 hover:text-slate-900 px-1 py-0.5 rounded hover:bg-slate-100"
                                  >
                                    <RotateCcw className="w-2.5 h-2.5" />
                                  </button>
                                )}
                                <span
                                  className={`font-mono text-[10.5px] tabular-nums ${
                                    wait.overdue ? 'text-rose-600 font-semibold' : 'text-slate-400'
                                  }`}
                                >
                                  {wait.text}
                                </span>
                              </div>
                            </div>
                          </article>
                        );
                      })
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export default FinanceKanbanBoard;
