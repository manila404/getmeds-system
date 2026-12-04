import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search } from 'lucide-react';

/**
 * Account picker for Finance's journal (Dec 4, 2026), laid out like the Account list in Zoho Books'
 * New Journal: accounts grouped under their type (Bank, Cash, Other Current Asset, Expense …) in
 * Zoho's order, sub-accounts under their parent, and a search box (name or code). The list is the
 * live chart of accounts from Zoho (GET /api/marketing/finance-options), so banks and every other
 * account are exactly the ones Zoho has.
 *
 * Dec 4, 2026: the list is drawn in a portal on <body>, fixed to the field's position, so a card with
 * overflow hidden never cuts it off. It opens upward when there is not enough room below, and follows
 * the field when the page scrolls or resizes.
 */
const LIST_MAX = 320; // px, list height including the search box
export const ACCOUNT_GROUPS = [
  ['other_current_asset', 'Other Current Asset'], ['bank', 'Bank'], ['cash', 'Cash'], ['accounts_receivable', 'Accounts Receivable'],
  ['stock', 'Stock'], ['payment_clearing', 'Payment Clearing'], ['input_tax', 'Input Tax'], ['fixed_asset', 'Fixed Asset'],
  ['other_asset', 'Other Asset'], ['other_current_liability', 'Other Current Liability'], ['credit_card', 'Credit Card'],
  ['accounts_payable', 'Accounts Payable'], ['other_liability', 'Other Liability'], ['output_tax', 'Output Tax'],
  ['long_term_liability', 'Long Term Liability'], ['equity', 'Equity'], ['income', 'Income'], ['other_income', 'Other Income'],
  ['expense', 'Expense'], ['cost_of_goods_sold', 'Cost Of Goods Sold'], ['other_expense', 'Other Expense']
];
const LABEL = Object.fromEntries(ACCOUNT_GROUPS);
const ORDER = Object.fromEntries(ACCOUNT_GROUPS.map(([k], i) => [k, i]));
const typeLabel = (t) => LABEL[t] || String(t || 'Other').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

const AccountPicker = ({ accounts = [], value, onChange, placeholder = 'Select an account', className = '' }) => {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState('');
  const box = useRef(null);
  const panel = useRef(null);
  const search = useRef(null);
  const [pos, setPos] = useState(null);
  const selected = accounts.find((a) => a.account_id === value) || null;

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (box.current?.contains(e.target) || panel.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    setTimeout(() => search.current?.focus(), 0);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const groups = useMemo(() => {
    const t = term.trim().toLowerCase();
    const hit = (a) => !t || a.account_name.toLowerCase().includes(t) || (a.account_code || '').toLowerCase().includes(t)
      || typeLabel(a.account_type).toLowerCase().includes(t);
    const by = new Map();
    for (const a of accounts.filter(hit)) {
      if (!by.has(a.account_type)) by.set(a.account_type, []);
      by.get(a.account_type).push(a);
    }
    return [...by.entries()]
      .sort(([x], [y]) => (ORDER[x] ?? 99) - (ORDER[y] ?? 99) || String(x).localeCompare(String(y)))
      .map(([type, list]) => [type, list.sort((a, b) => (a.parent_account_name || a.account_name).localeCompare(b.parent_account_name || b.account_name)
        || (a.depth || 0) - (b.depth || 0) || a.account_name.localeCompare(b.account_name))]);
  }, [accounts, term]);

  // Where to draw the list: under the field, or above it when the space below is short.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const r = box.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(Math.max(r.width, 416), window.innerWidth - 16);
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

  const pick = (a) => { onChange(a.account_id); setOpen(false); setTerm(''); };

  return (
    <div ref={box} className={`relative ${className}`}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open}
        className={`w-full rounded-md border px-2 py-1.5 text-left text-sm flex items-center justify-between gap-2 bg-white focus:outline-none focus:ring-1 focus:ring-getmeds-blue ${value ? 'border-slate-300' : 'border-slate-300 text-ink-secondary'}`}>
        <span className="min-w-0 truncate">
          {selected ? (
            <>
              {selected.account_name}
              {selected.currency_code && selected.currency_code !== 'PHP' && <span className="ml-1 text-[10px] font-semibold text-amber-700">{selected.currency_code}</span>}
              <span className="block text-[10px] text-ink-secondary">{typeLabel(selected.account_type)}{selected.account_code ? ` · ${selected.account_code}` : ''}</span>
            </>
          ) : placeholder}
        </span>
        <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
      </button>

      {open && pos && createPortal(
        <div ref={panel} style={{ position: 'fixed', left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom, maxHeight: pos.height }}
          className="z-[200] flex flex-col rounded-md border border-slate-200 bg-white shadow-xl">
          <div className="flex items-center gap-2 border-b border-slate-100 px-2 py-1.5">
            <Search className="h-3.5 w-3.5 text-slate-400" />
            <input ref={search} value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Search account name or code"
              className="w-full border-0 bg-transparent p-0.5 text-sm focus:outline-none focus:ring-0" />
          </div>
          <ul role="listbox" className="min-h-0 flex-1 overflow-y-auto py-1">
            {groups.length === 0 && <li className="px-3 py-2 text-xs text-ink-secondary">No account matches “{term}”.</li>}
            {groups.map(([type, list]) => (
              <li key={type}>
                <p className="sticky top-0 bg-slate-50 px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-ink-secondary">{typeLabel(type)}</p>
                <ul>
                  {list.map((a) => (
                    <li key={a.account_id} role="option" aria-selected={a.account_id === value}>
                      <button type="button" onClick={() => pick(a)}
                        className={`flex w-full items-center justify-between gap-2 py-1.5 pr-3 text-left text-sm hover:bg-sky-50 ${a.account_id === value ? 'bg-sky-50 font-semibold' : ''}`}
                        style={{ paddingLeft: `${12 + Math.min(a.depth || 0, 3) * 14}px` }}>
                        <span className="min-w-0 truncate">{a.account_name}</span>
                        <span className="shrink-0 text-[10px] text-ink-secondary">
                          {a.currency_code && a.currency_code !== 'PHP' && <span className="mr-1 font-semibold text-amber-700">{a.currency_code}</span>}
                          {a.account_code}
                        </span>
                      </button>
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

export default AccountPicker;
