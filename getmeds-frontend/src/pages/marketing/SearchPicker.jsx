import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search } from 'lucide-react';

/**
 * Dec 11, 2026: a searchable dropdown in the same style as the journal's AccountPicker, for plain
 * lists (Company, Department, PIC): a search box, the choices grouped under a heading, drawn in a
 * portal so a card never cuts it off, opening upward when the space below is short.
 *
 *   <SearchPicker options={['A', 'B']} value={v} onChange={setV} groupBy={(o) => o.split(' | ')[0]} />
 *
 * options: strings. groupBy (optional): a heading for each choice. allowNone: a "(none)" choice.
 */
const LIST_MAX = 320;

const SearchPicker = ({ options = [], value, onChange, placeholder = 'Choose…', groupBy = null, allowNone = false, noneLabel = '(none)', searchPlaceholder = 'Search', className = '', ariaLabel }) => {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState('');
  const box = useRef(null);
  const panel = useRef(null);
  const search = useRef(null);
  const [pos, setPos] = useState(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (box.current?.contains(e.target) || panel.current?.contains(e.target)) return; setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    setTimeout(() => search.current?.focus(), 0);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const groups = useMemo(() => {
    const t = term.trim().toLowerCase();
    const list = options.filter((o) => !t || String(o).toLowerCase().includes(t));
    if (!groupBy) return [['', list]];
    const by = new Map();
    for (const o of list) {
      const g = groupBy(o) || 'Other';
      if (!by.has(g)) by.set(g, []);
      by.get(g).push(o);
    }
    return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([g, l]) => [g, l.sort((x, y) => String(x).localeCompare(String(y)))]);
  }, [options, term, groupBy]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const r = box.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(Math.max(r.width, 280), window.innerWidth - 16);
      const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
      const below = window.innerHeight - r.bottom - 8;
      const above = r.top - 8;
      const up = below < Math.min(LIST_MAX, 220) && above > below;
      const height = Math.max(160, Math.min(LIST_MAX, up ? above - 4 : below - 4));
      setPos({ left, width, height, ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [open]);

  const pick = (v) => { onChange(v); setOpen(false); setTerm(''); };
  const empty = groups.every(([, l]) => l.length === 0);

  return (
    <div ref={box} className={`relative ${className}`}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel}
        className={`w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-left text-sm flex items-center justify-between gap-2 bg-white focus:outline-none focus:ring-1 focus:ring-getmeds-blue ${value ? 'text-ink-primary' : 'text-ink-secondary'}`}>
        <span className="min-w-0 truncate">{value || (allowNone ? noneLabel : placeholder)}</span>
        <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
      </button>

      {open && pos && createPortal(
        <div ref={panel} style={{ position: 'fixed', left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom, maxHeight: pos.height }}
          className="z-[200] flex flex-col rounded-md border border-slate-200 bg-white shadow-xl">
          <div className="flex items-center gap-2 border-b border-slate-100 px-2 py-1.5">
            <Search className="h-3.5 w-3.5 text-slate-400" />
            <input ref={search} value={term} onChange={(e) => setTerm(e.target.value)} placeholder={searchPlaceholder}
              className="w-full border-0 bg-transparent p-0.5 text-sm focus:outline-none focus:ring-0" />
          </div>
          <ul role="listbox" className="min-h-0 flex-1 overflow-y-auto py-1">
            {allowNone && !term.trim() && (
              <li role="option" aria-selected={!value}>
                <button type="button" onClick={() => pick('')}
                  className={`w-full px-3 py-1.5 text-left text-sm text-ink-secondary hover:bg-sky-50 ${!value ? 'bg-sky-50 font-semibold' : ''}`}>{noneLabel}</button>
              </li>
            )}
            {empty && <li className="px-3 py-2 text-xs text-ink-secondary">Nothing matches “{term}”.</li>}
            {groups.map(([g, list]) => list.length > 0 && (
              <li key={g || 'all'}>
                {g && <p className="sticky top-0 bg-slate-50 px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-ink-secondary">{g}</p>}
                <ul>
                  {list.map((o) => (
                    <li key={o} role="option" aria-selected={o === value}>
                      <button type="button" onClick={() => pick(o)}
                        className={`w-full px-3 py-1.5 text-left text-sm hover:bg-sky-50 ${o === value ? 'bg-sky-50 font-semibold' : ''}`}>{o}</button>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>,
        document.body
      )}
    </div>
  );
};

export default SearchPicker;
