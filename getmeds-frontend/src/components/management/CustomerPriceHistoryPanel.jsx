import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  History,
  ChevronDown,
  ChevronRight,
  DownloadCloud,
  Loader2,
  AlertTriangle,
  ExternalLink,
  FileWarning,
} from 'lucide-react';
import client from '../../api/client';

const peso = (n) =>
  `₱${Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function formatShortDate(ymd) {
  if (!ymd) return '—';
  const d = new Date(`${String(ymd).slice(0, 10)}T12:00:00+08:00`);
  if (Number.isNaN(d.getTime())) return ymd;
  return d.toLocaleDateString('en-PH', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'Asia/Manila',
  });
}

function verdictMeta(line) {
  switch (line.verdict) {
    case 'lower_than_last': {
      const diff = Math.abs(Number(line.vs_last_diff || 0));
      return {
        dot: 'bg-rose-500',
        text: 'text-rose-700',
        label: `Lower than last (−${peso(diff)})`,
      };
    }
    case 'below_list_no_history': {
      const pct = line.vs_list_pct != null ? `${line.vs_list_pct}%` : 'below list';
      return {
        dot: 'bg-amber-500',
        text: 'text-amber-800',
        label: `Below list (${pct}) · no past record`,
      };
    }
    case 'matches_last':
      return {
        dot: 'bg-emerald-500',
        text: 'text-emerald-700',
        label: 'Matches last price',
      };
    case 'at_list':
      return {
        dot: 'bg-emerald-500',
        text: 'text-emerald-700',
        label: 'At list price',
      };
    case 'higher_than_last':
      return {
        dot: 'bg-sky-500',
        text: 'text-sky-700',
        label: `Above last (+${peso(Math.abs(Number(line.vs_last_diff || 0)))})`,
      };
    case 'above_list':
      return {
        dot: 'bg-sky-500',
        text: 'text-sky-700',
        label: 'Above list price',
      };
    case 'freebie':
      return {
        dot: 'bg-slate-300',
        text: 'text-slate-500',
        label: 'Freebie / ₱0',
      };
    default:
      return {
        dot: 'bg-slate-300',
        text: 'text-slate-500',
        label: 'No baseline',
      };
  }
}

/**
 * Sleek, low-noise repeat-customer & per-medicine price-history verification card.
 *
 * - Local Postgres read by default (0 Zoho API calls).
 * - Optional capped on-demand button ("Load Zoho history", max 5 recent SOs)
 *   that permanently caches historical Zoho line items into Postgres.
 */
const CustomerPriceHistoryPanel = ({
  orderId,
  variant = 'full', // 'full' (Order Details Items tab) | 'compact' (ApproveOrderModal)
  canHydrate = false,
}) => {
  const qc = useQueryClient();
  const [expandedProducts, setExpandedProducts] = useState({});
  const [compactExpanded, setCompactExpanded] = useState(null); // null = auto based on alerts

  const queryKey = ['order-price-history', String(orderId)];

  const { data, isLoading, isError } = useQuery({
    queryKey,
    queryFn: () =>
      client.get(`/api/management/orders/${orderId}/price-history`).then((r) => r.data?.data),
    enabled: Boolean(orderId),
    staleTime: 60_000,
    retry: false,
  });

  const hydrateMutation = useMutation({
    mutationFn: () =>
      client.post(`/api/management/orders/${orderId}/price-history/hydrate`).then((r) => r.data?.data),
    onSuccess: (res) => {
      if (res?.history) {
        qc.setQueryData(queryKey, res.history);
      } else {
        qc.invalidateQueries({ queryKey });
      }
      if (res?.stopped_by_limit) {
        toast('Paused: Zoho daily API limit was reached. Loaded partial history.', { icon: '⚠️' });
      } else if ((res?.hydrated_count || 0) === 0) {
        toast('No more recent Zoho Sales Orders to pull for this client.', { icon: 'ℹ️' });
      } else {
        toast.success(
          `Loaded ${res.hydrated_count} past Zoho SO${res.hydrated_count === 1 ? '' : 's'} (${res.items_saved} item price${res.items_saved === 1 ? '' : 's'} cached).`
        );
      }
    },
    onError: (err) => {
      toast.error(err?.response?.data?.error?.message || 'Could not load Zoho history right now');
    },
  });

  if (isError || (!isLoading && !data)) return null;

  if (isLoading) {
    return (
      <div className="rounded-xl border border-slate-200/80 bg-[#F8FAFC] px-3.5 py-2.5 flex items-center gap-2 text-xs text-slate-500">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
        Checking customer order &amp; price history…
      </div>
    );
  }

  const lines = data.lines || [];
  if (lines.length === 0) return null;

  const hasAlerts = (data.summary?.attention_count || 0) > 0;
  const missingDoc = Boolean(data.summary?.missing_approval_doc);
  const unhydrated = Number(data.unhydrated_recent_zoho_count || 0);
  const batchCap = Number(data.max_hydrate_batch || 5);
  const nextBatch = Math.min(unhydrated, batchCap);

  const isCompact = variant === 'compact';
  const showBody = !isCompact || (compactExpanded !== null ? compactExpanded : (hasAlerts || missingDoc));

  const toggleProduct = (pid) => {
    setExpandedProducts((prev) => ({ ...prev, [pid]: !prev[pid] }));
  };

  return (
    <section className="rounded-xl border border-slate-200/90 bg-white overflow-hidden">
      {/* Subtle 2px top accent bar — amber if attention needed, quiet slate otherwise */}
      <div className={`h-[2px] w-full ${hasAlerts || missingDoc ? 'bg-amber-400' : 'bg-slate-200'}`} />

      {/* Header bar */}
      <div className="px-3.5 py-2.5 bg-[#F8FAFC] border-b border-slate-200/75 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {isCompact ? (
            <button
              type="button"
              onClick={() => setCompactExpanded(!showBody)}
              className="flex items-center gap-1.5 text-left min-w-0 group"
            >
              {showBody ? (
                <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              )}
              <History className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span className="text-xs font-semibold text-slate-800">Price &amp; Client History</span>
            </button>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <History className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span className="text-xs font-semibold text-slate-800">Price &amp; Client History</span>
            </div>
          )}

          <span className="text-slate-300 hidden sm:inline">·</span>

          {data.is_repeat_customer ? (
            <span className="text-[11.5px] text-slate-600 truncate">
              <span className="font-semibold text-slate-800">Repeat client</span>
              {' · '}
              <span className="tabular-nums">{data.past_order_count.toLocaleString('en-PH')}</span> past order{data.past_order_count === 1 ? '' : 's'}
              {data.last_order_date ? ` (last ${formatShortDate(data.last_order_date)})` : ''}
            </span>
          ) : (
            <span className="text-[11.5px] text-slate-500">First order on record</span>
          )}

          {isCompact && !showBody && hasAlerts && (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-800">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
              {data.summary.attention_count} price check{data.summary.attention_count === 1 ? '' : 's'}
            </span>
          )}
        </div>

        {/* Right: On-demand strictly capped Zoho hydrate button (Option A) */}
        {canHydrate && unhydrated > 0 && (
          <button
            type="button"
            disabled={hydrateMutation.isPending || data.zoho_daily_limited}
            onClick={() => hydrateMutation.mutate()}
            title={
              data.zoho_daily_limited
                ? 'Zoho daily API limit is currently active — using local history only'
                : `Fetch up to ${nextBatch} recent unhydrated Zoho Sales Order${nextBatch === 1 ? '' : 's'} for this client and cache prices permanently in Hub`
            }
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-200/90 bg-white text-[11px] font-medium text-slate-700 hover:border-slate-300 hover:text-slate-900 disabled:opacity-50 disabled:cursor-not-allowed transition-colors shrink-0"
          >
            {hydrateMutation.isPending ? (
              <Loader2 className="w-3 h-3 animate-spin text-slate-500" />
            ) : (
              <DownloadCloud className="w-3 h-3 text-slate-500" />
            )}
            {hydrateMutation.isPending
              ? 'Loading Zoho history…'
              : data.zoho_daily_limited
                ? 'Zoho limit active'
                : `Load Zoho history (${nextBatch} of ${unhydrated} recent SO${unhydrated === 1 ? '' : 's'})`}
          </button>
        )}
      </div>

      {showBody && (
        <div className="divide-y divide-slate-100">
          {/* Missing approval document callout (only when below-list price + 0 supporting docs) */}
          {missingDoc && (
            <div className="px-3.5 py-2 bg-amber-50/60 flex items-start gap-2 text-[11.5px] text-amber-900">
              <FileWarning className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0" />
              <span>
                <strong>No approval email or PO attached</strong> — {data.summary.below_list_count} item
                {data.summary.below_list_count === 1 ? ' is' : 's are'} priced below catalog list. Verify against past
                client pricing below before approving.
              </span>
            </div>
          )}

          {/* Per-medicine price comparison rows */}
          {lines.map((line) => {
            const meta = verdictMeta(line);
            const hasHistory = line.history && line.history.length > 0;
            const latest = hasHistory ? line.history[0] : null;
            const isExpanded = Boolean(expandedProducts[line.order_item_id]);

            return (
              <div key={line.order_item_id} className="px-3.5 py-2.5 text-xs">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  {/* Left: Medicine name + expand trigger if history exists */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {hasHistory ? (
                        <button
                          type="button"
                          onClick={() => toggleProduct(line.order_item_id)}
                          className="inline-flex items-center gap-1 text-left font-semibold text-slate-900 hover:text-getmeds-blue truncate"
                          title="Click to see past orders of this item"
                        >
                          {isExpanded ? (
                            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          )}
                          <span className="truncate">{line.product_name}</span>
                        </button>
                      ) : (
                        <span className="font-semibold text-slate-900 truncate pl-4">{line.product_name}</span>
                      )}
                    </div>

                    {/* Quiet price comparison strip */}
                    <div className="mt-1 pl-4 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500 tabular-nums">
                      <span>
                        Order: <strong className="text-slate-900">{peso(line.current_price)}</strong>
                      </span>
                      {line.list_price != null && (
                        <span>
                          List: <span className="text-slate-700">{peso(line.list_price)}</span>
                        </span>
                      )}
                      {latest ? (
                        <span>
                          Last to client:{' '}
                          <strong className="text-slate-800">{peso(latest.unit_price)}</strong>
                          <span className="text-slate-400">
                            {' '}({formatShortDate(latest.order_date)} · {latest.order_ref})
                          </span>
                        </span>
                      ) : (
                        <span className="text-slate-400">No prior orders of this item in Hub</span>
                      )}
                    </div>
                  </div>

                  {/* Right: Calm dot + verdict label */}
                  <div className="pl-4 sm:pl-0 flex items-center gap-1.5 shrink-0">
                    {line.needs_attention && <AlertTriangle className="w-3 h-3 text-amber-500 shrink-0" />}
                    <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${meta.text}`}>
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dot}`} />
                      {meta.label}
                    </span>
                  </div>
                </div>

                {/* Expanded past 3 orders for this exact customer + medicine */}
                {hasHistory && isExpanded && (
                  <div className="mt-2 ml-4 pl-3 border-l-2 border-slate-200 space-y-1">
                    <p className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
                      Recent orders of {line.product_name} by {data.customer_name}
                    </p>
                    {line.history.map((h) => (
                      <div
                        key={`${h.order_id}-${h.order_date}-${h.unit_price}`}
                        className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 py-0.5"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="tabular-nums text-slate-500">{formatShortDate(h.order_date)}</span>
                          <Link
                            to={`/orders/${h.order_id}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-mono text-[10.5px] text-getmeds-blue hover:underline"
                          >
                            {h.order_ref}
                            <ExternalLink className="w-2.5 h-2.5" />
                          </Link>
                          <span className="text-slate-400">Qty {h.quantity}</span>
                          {h.price_remark && (
                            <span className="italic text-slate-400 truncate max-w-[200px]">“{h.price_remark}”</span>
                          )}
                        </div>
                        <span className="font-semibold text-slate-900 tabular-nums shrink-0">
                          {peso(h.unit_price)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

export default CustomerPriceHistoryPanel;
