import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Plus, X } from 'lucide-react';

/**
 * "Personnel included" (Dec 4, 2026): pick people from the requester's team as chips.
 * Type to search; Enter picks the highlighted name, or adds what was typed when nobody matches
 * (for someone outside Getmeds). Backspace on an empty box removes the last chip.
 *
 *   <PeoplePicker value={['Ana', 'Ben']} onChange={setNames} options={[{ name, role }]} />
 */
const PeoplePicker = ({ value = [], onChange, options = [], placeholder = 'Search your team…', max = 30 }) => {
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const box = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    const onDown = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const picked = useMemo(() => new Set(value.map((v) => v.toLowerCase())), [value]);
  const matches = useMemo(() => {
    const t = term.trim().toLowerCase();
    return options.filter((o) => !picked.has(o.name.toLowerCase()) && (!t || o.name.toLowerCase().includes(t) || (o.role || '').toLowerCase().includes(t)));
  }, [options, picked, term]);
  const typed = term.trim();
  const canAddTyped = typed && !picked.has(typed.toLowerCase()) && !options.some((o) => o.name.toLowerCase() === typed.toLowerCase());

  const add = (name) => {
    const n = String(name || '').trim();
    if (!n || picked.has(n.toLowerCase()) || value.length >= max) return;
    onChange([...value, n]);
    setTerm('');
    setHi(0);
    inputRef.current?.focus();
  };
  const remove = (name) => onChange(value.filter((v) => v !== name));

  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((h) => Math.min(h + 1, Math.max(matches.length - 1, 0))); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
    else if (e.key === 'Enter') {
      e.preventDefault(); // never submit the whole form from here
      if (open && matches[hi]) add(matches[hi].name);
      else if (canAddTyped) add(typed);
    } else if (e.key === 'Backspace' && !term && value.length) remove(value[value.length - 1]);
    else if (e.key === 'Escape') setOpen(false);
  };

  return (
    <div ref={box} className="relative">
      <div
        onClick={() => { setOpen(true); inputRef.current?.focus(); }}
        className="flex min-h-[38px] w-full flex-wrap items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm focus-within:border-getmeds-blue focus-within:ring-1 focus-within:ring-getmeds-blue cursor-text"
      >
        {value.map((n) => (
          <span key={n} className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 pl-2.5 pr-1 py-0.5 text-xs font-medium text-sky-900">
            {n}
            <button type="button" aria-label={`Remove ${n}`} onClick={(e) => { e.stopPropagation(); remove(n); }}
              className="rounded-full p-0.5 text-sky-700 hover:bg-sky-100 hover:text-sky-950"><X className="h-3 w-3" /></button>
          </span>
        ))}
        <input
          ref={inputRef}
          value={term}
          onChange={(e) => { setTerm(e.target.value); setOpen(true); setHi(0); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
          placeholder={value.length ? '' : placeholder}
          className="min-w-[8rem] flex-1 border-0 bg-transparent p-0.5 text-sm focus:outline-none focus:ring-0"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
        />
        <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
      </div>

      {open && (matches.length > 0 || canAddTyped || options.length === 0) && (
        <ul role="listbox" className="absolute left-0 right-0 top-full z-30 mt-1 max-h-60 overflow-y-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg">
          {matches.map((o, i) => (
            <li key={o.name} role="option" aria-selected={i === hi}>
              <button type="button" onMouseEnter={() => setHi(i)} onClick={() => add(o.name)}
                className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm ${i === hi ? 'bg-sky-50' : ''}`}>
                <span className="truncate text-ink-primary">{o.name}</span>
                {o.role && <span className="shrink-0 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-semibold text-ink-secondary">{o.role}</span>}
              </button>
            </li>
          ))}
          {canAddTyped && (
            <li>
              <button type="button" onClick={() => add(typed)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-getmeds-blue hover:bg-sky-50">
                <Plus className="h-3.5 w-3.5" /> Add “{typed}”
              </button>
            </li>
          )}
          {options.length === 0 && !canAddTyped && (
            <li className="px-3 py-2 text-xs text-ink-secondary">No team members are linked to your account yet. Type a name to add it.</li>
          )}
        </ul>
      )}
    </div>
  );
};

export default PeoplePicker;
