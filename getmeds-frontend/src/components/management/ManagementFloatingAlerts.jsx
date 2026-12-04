import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  BellRing,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  PauseCircle,
  RotateCcw,
  UserCheck,
  X,
} from 'lucide-react';
import client from '../../api/client';
import { useAuth } from '../../hooks/useAuth';
import { playAlertSound } from '../../utils/alertSound';
import { formatPHT } from '../../utils/dateUtils';

const HOLD_BADGE_CLASS = {
  finance: 'bg-red-100 text-red-800 border-red-200',
  dispatch: 'bg-rose-100 text-rose-800 border-rose-200',
  tracking: 'bg-amber-100 text-amber-800 border-amber-200',
  stock: 'bg-orange-100 text-orange-800 border-orange-200',
  rx: 'bg-pink-100 text-pink-800 border-pink-200',
  management: 'bg-red-100 text-red-800 border-red-200',
  exception: 'bg-red-100 text-red-800 border-red-200',
};

/**
 * Dec 4, 2026: Management-only floating side notification drawer.
 * Tracks active On-Hold and Returned-to-Management orders in the manager's
 * scope, highlighting orders personally catered by the logged-in manager so
 * multiple managers (e.g. Zildjian & Kuya Mans) immediately know if an order
 * they catered was held or returned.
 */
const ManagementFloatingAlerts = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const isManagement = String(user?.role || '').toLowerCase() === 'management';

  const [isOpen, setIsOpen] = useState(false);
  const [scopeTab, setScopeTab] = useState('auto'); // 'auto' | 'mine' | 'all'
  const [kindFilter, setKindFilter] = useState('all'); // 'all' | 'on_hold' | 'returned_to_management'
  const [isDismissedEmpty, setIsDismissedEmpty] = useState(false);
  const [hasNewArrival, setHasNewArrival] = useState(false);
  const seenKeysRef = useRef(null);

  const alertsQuery = useQuery({
    queryKey: ['management', 'alerts', user?.id],
    queryFn: async () => (await client.get('/api/management/alerts')).data.data,
    enabled: isManagement && Boolean(user?.id),
    refetchInterval: 30000,
    refetchIntervalInBackground: true,
    staleTime: 10000,
  });

  const items = alertsQuery.data?.items || [];
  const counts = alertsQuery.data?.counts || {
    total: 0,
    on_hold: 0,
    returned: 0,
    mine_total: 0,
    mine_on_hold: 0,
    mine_returned: 0,
  };

  // Sound + auto-highlight when a new hold or return-to-management arrives after load.
  useEffect(() => {
    if (!isManagement || !alertsQuery.data) return;
    const currentKeys = new Set(items.map((it) => `${it.order_id}:${it.kind}:${it.alert_at || ''}`));
    if (seenKeysRef.current === null) {
      seenKeysRef.current = currentKeys;
      return;
    }

    const added = items.filter((it) => !seenKeysRef.current.has(`${it.order_id}:${it.kind}:${it.alert_at || ''}`));
    seenKeysRef.current = currentKeys;
    if (!added.length) return;

    setIsDismissedEmpty(false);
    setHasNewArrival(true);

    const anyMine = added.some((it) => it.catered_by_me);
    const anyHold = added.some((it) => it.kind === 'on_hold');
    if (anyMine) {
      setIsOpen(true);
    }
    playAlertSound(anyHold ? 'hold' : 'approval');
  }, [isManagement, alertsQuery.data, items]);

  const effectiveScope = useMemo(() => {
    if (scopeTab !== 'auto') return scopeTab;
    return counts.mine_total > 0 ? 'mine' : 'all';
  }, [scopeTab, counts.mine_total]);

  const visibleItems = useMemo(() => {
    return items.filter((it) => {
      if (effectiveScope === 'mine' && !it.catered_by_me) return false;
      if (kindFilter !== 'all' && it.kind !== kindFilter) return false;
      return true;
    });
  }, [items, effectiveScope, kindFilter]);

  if (!isManagement) return null;
  if (counts.total === 0 && isDismissedEmpty) return null;

  return (
    <aside
      aria-label="Management hold and return alerts"
      className="fixed right-3 bottom-3 sm:right-5 sm:bottom-5 z-40 flex flex-col items-end max-w-[calc(100vw-1.5rem)]"
    >
      {isOpen ? (
        <div className="w-[360px] max-w-[calc(100vw-1.5rem)] max-h-[72vh] bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col animate-in fade-in slide-in-from-bottom-2 duration-150">
          {/* Header */}
          <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className={`p-1.5 rounded-lg ${counts.mine_total > 0 ? 'bg-rose-500/20 text-rose-300' : 'bg-amber-500/20 text-amber-300'}`}>
                <BellRing size={16} className={hasNewArrival ? 'animate-bounce' : ''} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-bold tracking-wide uppercase truncate">
                  Hold &amp; Return Watch
                </p>
                <p className="text-[11px] text-slate-300 truncate">
                  {counts.mine_total > 0
                    ? `${counts.mine_total} in your catered orders · ${counts.total} total`
                    : `${counts.total} active alert${counts.total === 1 ? '' : 's'} in scope`}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setIsOpen(false);
                setHasNewArrival(false);
              }}
              className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-colors"
              title="Minimize alerts"
              aria-label="Minimize alerts"
            >
              <ChevronDown size={16} />
            </button>
          </div>

          {/* Scope Switch: My Catered vs All */}
          <div className="px-3 pt-2.5 pb-2 bg-slate-50 border-b border-slate-200 space-y-2">
            <div className="grid grid-cols-2 gap-1.5 bg-slate-200/70 p-1 rounded-xl">
              <button
                type="button"
                onClick={() => setScopeTab('mine')}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1.5 ${
                  effectiveScope === 'mine'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <UserCheck size={13} className={counts.mine_total > 0 ? 'text-emerald-600' : 'text-slate-400'} />
                <span>My Catered</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                  counts.mine_total > 0 ? 'bg-rose-600 text-white' : 'bg-slate-200 text-slate-600'
                }`}>
                  {counts.mine_total}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setScopeTab('all')}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1.5 ${
                  effectiveScope === 'all'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>All Mgmt</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                  counts.total > 0 ? 'bg-slate-800 text-white' : 'bg-slate-200 text-slate-600'
                }`}>
                  {counts.total}
                </span>
              </button>
            </div>

            {/* Type filter pills */}
            <div className="flex items-center gap-1.5 text-[11px]">
              {[
                { key: 'all', label: 'All', count: effectiveScope === 'mine' ? counts.mine_total : counts.total },
                { key: 'on_hold', label: 'On Hold', count: effectiveScope === 'mine' ? counts.mine_on_hold : counts.on_hold },
                { key: 'returned_to_management', label: 'Returned', count: effectiveScope === 'mine' ? counts.mine_returned : counts.returned },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setKindFilter(t.key)}
                  className={`px-2.5 py-1 rounded-full font-medium border transition-colors ${
                    kindFilter === t.key
                      ? 'bg-getmeds-blue text-white border-getmeds-blue'
                      : 'bg-white text-ink-secondary border-slate-200 hover:border-slate-300'
                  }`}
                >
                  {t.label} ({t.count})
                </button>
              ))}
            </div>
          </div>

          {/* Alert List */}
          <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
            {visibleItems.length === 0 ? (
              <div className="py-8 px-4 text-center text-xs text-ink-secondary">
                {effectiveScope === 'mine'
                  ? 'None of the orders you catered are currently on hold or returned.'
                  : 'No orders are currently on hold or returned to Management.'}
              </div>
            ) : (
              visibleItems.map((it) => {
                const isHold = it.kind === 'on_hold';
                const badgeClass = isHold
                  ? (HOLD_BADGE_CLASS[it.hold_source] || 'bg-red-100 text-red-800 border-red-200')
                  : 'bg-indigo-100 text-indigo-800 border-indigo-200';
                return (
                  <button
                    key={`${it.order_id}:${it.kind}`}
                    type="button"
                    onClick={() => {
                      setHasNewArrival(false);
                      navigate(`/orders/${it.order_id}`);
                    }}
                    className={`w-full text-left px-3.5 py-3 hover:bg-slate-50 transition-colors flex items-start gap-2.5 border-l-4 ${
                      it.catered_by_me
                        ? (isHold ? 'border-l-rose-500 bg-rose-50/30' : 'border-l-indigo-500 bg-indigo-50/30')
                        : 'border-l-transparent'
                    }`}
                  >
                    <div className={`mt-0.5 p-1.5 rounded-lg shrink-0 ${
                      isHold ? 'bg-red-50 text-red-600' : 'bg-indigo-50 text-indigo-600'
                    }`}>
                      {isHold ? <PauseCircle size={15} /> : <RotateCcw size={15} />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="text-xs font-bold text-getmeds-blue truncate">
                          {it.getmeds_order_id}
                        </span>
                        <span className={`inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-bold border shrink-0 ${badgeClass}`}>
                          {it.badge_label}
                        </span>
                      </div>
                      <p className="text-xs font-medium text-ink-primary truncate mt-0.5">
                        {it.customer_name || '—'}
                      </p>
                      {it.reason && (
                        <p className="text-[11px] text-ink-secondary line-clamp-2 mt-0.5 leading-snug">
                          {it.reason}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 mt-1.5 text-[10px]">
                        {it.management_catered ? (
                          <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-semibold ${
                            it.catered_by_me
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-slate-100 text-slate-700'
                          }`}>
                            <UserCheck size={10} />
                            {it.catered_by_me ? 'You catered' : `Catered: ${it.management_catered.by}`}
                          </span>
                        ) : (
                          <span className="text-slate-400">Uncatered</span>
                        )}
                        <span className="text-slate-300">·</span>
                        <span className="text-ink-secondary">
                          {it.alert_at ? formatPHT(it.alert_at, 'timeline') : 'Recently'}
                        </span>
                        <ExternalLink size={10} className="ml-auto text-slate-400 shrink-0" />
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : (
        /* Collapsed Floating Side Pill */
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setIsOpen(true);
              setHasNewArrival(false);
            }}
            className={`group flex items-center gap-2.5 px-3.5 py-2.5 rounded-full shadow-lg border text-xs font-semibold transition-all ${
              counts.mine_total > 0
                ? 'bg-rose-600 text-white border-rose-700 hover:bg-rose-700'
                : counts.total > 0
                  ? 'bg-slate-900 text-white border-slate-800 hover:bg-slate-800'
                  : 'bg-white text-ink-secondary border-slate-200 hover:border-slate-300 hover:text-ink-primary'
            } ${hasNewArrival ? 'ring-4 ring-rose-400/50 animate-pulse' : ''}`}
          >
            {counts.mine_total > 0 ? (
              <AlertTriangle size={15} className="shrink-0" />
            ) : (
              <BellRing size={15} className="shrink-0" />
            )}
            <span>
              {counts.mine_total > 0
                ? `${counts.mine_total} catered alert${counts.mine_total === 1 ? '' : 's'}`
                : counts.total > 0
                  ? `${counts.total} Hold / Return${counts.total === 1 ? '' : 's'}`
                  : 'Holds & Returns (0)'}
            </span>
            {counts.mine_total > 0 && counts.total > counts.mine_total && (
              <span className="px-1.5 py-0.5 rounded-full bg-white/20 text-[10px] font-bold">
                {counts.total} all
              </span>
            )}
            <ChevronUp size={14} className="opacity-75 group-hover:opacity-100" />
          </button>
          {counts.total === 0 && (
            <button
              type="button"
              onClick={() => setIsDismissedEmpty(true)}
              className="p-1.5 rounded-full bg-white border border-slate-200 text-slate-400 hover:text-slate-700 shadow-sm"
              title="Hide while empty"
              aria-label="Hide floating alerts pill"
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}
    </aside>
  );
};

export default ManagementFloatingAlerts;
