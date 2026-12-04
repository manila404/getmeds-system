import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Loader2, Search, ChevronRight, CheckCircle2, RotateCcw, Copy } from 'lucide-react';
import client from '../../api/client';
import { formatPHT } from '../../utils/dateUtils';
import { RoleBadge } from '../../components/orders/OrderPipeline';

/**
 * Error log (Dec 4, 2026), Admin only. When something unexpected breaks, the person on screen sees only
 * "Something went wrong … reference: ERR-XXXXXX". Paste that reference here to read the real problem:
 * when, who, which action, the error and its technical trace (secrets masked). Mark it resolved with a
 * note once it is dealt with. Backend: services/errorLogService.js.
 */
const STATES = [['open', 'Open'], ['resolved', 'Resolved'], ['all', 'All']];
const errText = (err, fallback) => err?.response?.data?.error?.message || err?.message || fallback;

function Detail({ refId, onChanged }) {
  const [note, setNote] = useState('');
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['error-log', refId],
    queryFn: () => client.get(`/api/admin/error-logs/${refId}`).then((r) => r.data?.data)
  });
  const act = useMutation({
    mutationFn: (kind) => client.post(`/api/admin/error-logs/${refId}/${kind}`, kind === 'resolve' ? { note: note.trim() || undefined } : {}).then((r) => r.data?.data),
    onSuccess: (_d, kind) => { toast.success(kind === 'resolve' ? `${refId} marked resolved.` : `${refId} reopened.`); setNote(''); onChanged(); },
    onError: (err) => toast.error(errText(err, 'That did not work.'))
  });
  if (isLoading) return <p className="px-4 py-3 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>;
  if (isError) return <p className="px-4 py-3 text-sm text-red-700">{errText(error, 'Could not load it.')}</p>;
  return (
    <div className="px-4 py-4 bg-surface border-t border-slate-200 space-y-3 text-sm">
      <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-1.5">
        <div><dt className="text-[11px] uppercase tracking-wide text-ink-secondary">When</dt><dd>{formatPHT(data.created_at)}</dd></div>
        <div><dt className="text-[11px] uppercase tracking-wide text-ink-secondary">Who</dt><dd className="flex items-center flex-wrap">{data.user_name || 'Not signed in'}{data.user_email ? <span className="text-ink-secondary ml-1">({data.user_email})</span> : null}<RoleBadge role={data.user_role} /></dd></div>
        <div><dt className="text-[11px] uppercase tracking-wide text-ink-secondary">Action</dt><dd className="font-mono text-xs">{data.method} {data.path}</dd></div>
        <div><dt className="text-[11px] uppercase tracking-wide text-ink-secondary">Status · code</dt><dd>{data.status}{data.code ? ` · ${data.code}` : ''}</dd></div>
      </dl>
      <div>
        <p className="text-[11px] uppercase tracking-wide text-ink-secondary mb-1">The real problem</p>
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-900 break-words">{data.message || '—'}</p>
      </div>
      {data.stack && (
        <details>
          <summary className="cursor-pointer text-xs font-semibold text-ink-secondary">Technical trace</summary>
          <pre className="mt-1.5 max-h-72 overflow-auto rounded-md bg-slate-900 text-slate-100 text-[11px] leading-relaxed p-3 whitespace-pre-wrap break-words">{data.stack}</pre>
        </details>
      )}
      {data.user_agent && <p className="text-[11px] text-ink-secondary">Browser: {data.user_agent}</p>}
      {data.resolved_at ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2">
          <p className="text-emerald-900"><CheckCircle2 className="inline w-4 h-4 mr-1" />Resolved {formatPHT(data.resolved_at, 'timeline')} by {data.resolved_by_name || '—'}{data.resolution_note ? ` · “${data.resolution_note}”` : ''}</p>
          <button type="button" disabled={act.isPending} onClick={() => act.mutate('reopen')} className="inline-flex items-center gap-1 text-xs font-semibold text-ink-secondary hover:text-ink-primary"><RotateCcw size={13} />Reopen</button>
        </div>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex-1 min-w-[220px] text-xs font-semibold">What was done (optional)
            <input className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Database restarted; asked the user to try again" />
          </label>
          <button type="button" disabled={act.isPending} onClick={() => act.mutate('resolve')} className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
            {act.isPending ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />} Mark resolved
          </button>
        </div>
      )}
    </div>
  );
}

const ErrorLogPage = () => {
  const qc = useQueryClient();
  const [state, setState] = useState('open');
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(null);
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['error-logs', state, search],
    queryFn: () => client.get('/api/admin/error-logs', { params: { state, q: search || undefined } }).then((r) => r.data?.data),
    refetchInterval: 60_000
  });
  const rows = data?.errors || [];
  const counts = data?.counts || {};
  const refresh = () => { qc.invalidateQueries({ queryKey: ['error-logs'] }); qc.invalidateQueries({ queryKey: ['error-log'] }); };
  const copy = (ref) => navigator.clipboard?.writeText(ref).then(() => toast.success(`${ref} copied.`)).catch(() => {});

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="bg-white shadow rounded-lg p-4 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-ink-primary">Error log</h1>
            <p className="text-sm text-ink-secondary mt-1 max-w-3xl">
              When something unexpected breaks, users only see a reference like <span className="font-mono font-semibold">ERR-7K3F9Q</span>. Paste it here to see the real problem. Passwords and keys are masked; entries are kept for 180 days.
            </p>
          </div>
          <div className="flex gap-4 text-right">
            <div><p className="text-2xl font-bold text-red-600">{counts.open ?? '—'}</p><p className="text-[11px] uppercase tracking-wide text-ink-secondary">Open</p></div>
            <div><p className="text-2xl font-bold text-ink-primary">{counts.last_24h_open ?? '—'}</p><p className="text-[11px] uppercase tracking-wide text-ink-secondary">Open · last 24 h</p></div>
          </div>
        </div>
        <form className="mt-4 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); setOpen(null); }}>
          <div className="relative flex-1 min-w-[240px]">
            <Search className="absolute left-2.5 top-2.5 w-4 h-4 text-ink-secondary" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Reference (ERR-…), message, page or user" className="w-full rounded-md border border-slate-300 pl-8 pr-3 py-2 text-sm" />
          </div>
          <button type="submit" className="rounded-md bg-getmeds-blue px-4 py-2 text-sm font-semibold text-white">Search</button>
          <div className="flex gap-1.5">
            {STATES.map(([k, t]) => (
              <button key={k} type="button" onClick={() => { setState(k); setOpen(null); }}
                className={`px-3 py-1.5 rounded-full text-xs font-semibold border ${state === k ? 'bg-getmeds-blue text-white border-getmeds-blue' : 'border-slate-300 text-ink-secondary bg-white'}`}>{t}</button>
            ))}
          </div>
        </form>
      </div>

      <div className="bg-white shadow rounded-lg overflow-hidden">
        {isLoading ? (
          <p className="p-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>
        ) : isError ? (
          <p className="p-6 text-sm text-red-700">{errText(error, 'Could not load the error log.')} <button className="underline" onClick={() => refetch()}>Try again</button></p>
        ) : rows.length === 0 ? (
          <p className="p-6 text-sm text-ink-secondary">{search ? `Nothing matches “${search}”.` : state === 'open' ? 'No open errors.' : 'Nothing here.'}</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {rows.map((e) => (
              <li key={e.id}>
                <button type="button" onClick={() => setOpen(open === e.ref ? null : e.ref)} className="w-full text-left px-4 py-3 hover:bg-slate-50 flex items-start gap-3">
                  <ChevronRight className={`w-4 h-4 mt-0.5 shrink-0 text-ink-secondary transition-transform ${open === e.ref ? 'rotate-90' : ''}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                      <span className="font-mono font-bold text-getmeds-blue">{e.ref}</span>
                      <span role="button" tabIndex={0} onClick={(ev) => { ev.stopPropagation(); copy(e.ref); }} onKeyDown={(ev) => { if (ev.key === 'Enter') { ev.stopPropagation(); copy(e.ref); } }} className="text-ink-secondary hover:text-ink-primary" title="Copy reference"><Copy size={13} /></span>
                      <span className="text-xs text-ink-secondary">{formatPHT(e.created_at, 'timeline')}</span>
                      {e.resolved_at && <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide border bg-emerald-50 text-emerald-800 border-emerald-200">Resolved</span>}
                    </div>
                    <p className="mt-0.5 text-sm text-ink-primary truncate">{e.message}</p>
                    <p className="text-[11px] text-ink-secondary truncate">
                      <span className="font-mono">{e.method} {e.path}</span> · {e.user_name || 'not signed in'}{e.user_role ? ` (${e.user_role})` : ''}
                    </p>
                  </div>
                </button>
                {open === e.ref && <Detail refId={e.ref} onChanged={refresh} />}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};

export default ErrorLogPage;
