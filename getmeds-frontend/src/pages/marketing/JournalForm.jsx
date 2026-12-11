import React, { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Plus, Trash2, Wand2 } from 'lucide-react';
import client from '../../api/client';
import { peso, errText } from './maShared';
import { useFormDraft } from '../../hooks/useFormDraft';
import DraftBanner from '../../components/ui/DraftBanner';
import AccountPicker from './AccountPicker';
import SearchPicker from './SearchPicker';
import toast from 'react-hot-toast';

/**
 * Finance's manual-journal entry for a Marketing Activity (Dec 3, 2026): the same fields as Zoho Books'
 * New Journal, minus what Getmeds fills in itself (Journal# is Zoho's own CA number; Reference# is
 * MKTG-#### or LIQ-####; Notes is the activity's Description; Entry Number is Zoho's).
 * Accounts, Department, Company and PIC come from Zoho Books (GET /api/marketing/finance-options).
 *
 * Dec 4, 2026: the lines come pre-filled. `defaults.suggest(opts)` returns { lines, hint } (see
 * advanceLines / liquidationLines below); Finance can still change every line before posting.
 */
const input = 'w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-getmeds-blue';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());

const cents = (n) => Math.round((Number(n) || 0) * 100);
const amt = (c) => (c / 100).toFixed(2).replace(/\.00$/, '');
const line = (account_id, side, c, description) => ({ account_id: account_id || '', debit_or_credit: side, amount: c > 0 ? amt(c) : '', description: description || '' });
const firstAccount = (lines, side, not = []) => (lines || []).find((l) => l.debit_or_credit === side && !not.includes(l.account_id))?.account_id || '';
const known = (opts, id) => (id && (opts?.accounts || []).some((a) => a.account_id === id) ? id : '');

/** Advance (CA): the accounts of the last advance posted, for this amount. */
export const advanceLines = (amount) => (opts) => {
  const last = opts?.last_lines?.advance || [];
  const debit = known(opts, firstAccount(last, 'debit'));
  const credit = known(opts, firstAccount(last, 'credit'));
  return {
    lines: [line(debit, 'debit', cents(amount)), line(credit, 'credit', cents(amount))],
    hint: debit || credit ? 'Accounts filled in from the last advance posted. Check them before posting.' : null
  };
};

/**
 * Liquidation (LIQ): reverse the advance. The advance debited an advances account and credited the bank;
 *   Debit  expense          amount spent   (the expense account of the last liquidation)
 *   Credit advances acct    advance released
 *   Debit  bank             unused part returned          (spent < advance)
 *   Credit bank             extra paid to the requester   (spent > advance)
 */
export const liquidationLines = (advanceLinesPosted, advanceAmount, spent) => (opts) => {
  const fromThisMa = (advanceLinesPosted || []).length > 0;
  const src = fromThisMa ? advanceLinesPosted : (opts?.last_lines?.advance || []);
  const advAcct = known(opts, firstAccount(src, 'debit'));
  const bank = known(opts, firstAccount(src, 'credit'));
  const expense = known(opts, firstAccount(opts?.last_lines?.liquidation, 'debit', [advAcct, bank]));
  const adv = cents(advanceAmount);
  const used = cents(spent);
  const lines = [];
  if (used > 0) lines.push(line(expense, 'debit', used, 'Marketing activity expense'));
  lines.push(line(advAcct, 'credit', adv, 'Liquidation of cash advance'));
  if (adv > used) lines.push(line(bank, 'debit', adv - used, 'Unused advance returned'));
  if (used > adv) lines.push(line(bank, 'credit', used - adv, 'Additional amount paid to requester'));
  while (lines.length < 2) lines.push(line('', 'debit', 0));
  const hint = fromThisMa
    ? `Filled in from this activity's advance journal${expense ? ' and the last liquidation\'s expense account' : ''}. Check the lines before posting.`
    : (advAcct || bank ? 'This advance was posted before Getmeds kept its lines, so the accounts come from the last advance posted. Check them before posting.' : null);
  return { lines, hint };
};

const JournalForm = (props) => {
  const { data: opts, isLoading, isError, error } = useQuery({
    queryKey: ['marketing-finance-options'],
    queryFn: () => client.get('/api/marketing/finance-options').then((r) => r.data?.data),
    staleTime: 5 * 60_000
  });
  if (isLoading) return <p className="text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading Zoho Books accounts…</p>;
  if (isError) return <p className="text-sm text-red-700">{errText(error, 'Could not load the Zoho Books options.')}</p>;
  // Mounted only once the options are here, so the suggested lines can use them.
  return <JournalFormBody {...props} opts={opts} />;
};

const JournalFormBody = ({ title, reference, notes, defaults, onSubmit, busy, submitLabel, opts, draftKey, posted }) => {
  const [suggested] = useState(() => (defaults.suggest ? defaults.suggest(opts) : { lines: null, hint: null }));
  const [date, setDate] = useState(today());
  const [company, setCompany] = useState(defaults.company || '');
  const [department, setDepartment] = useState(defaults.department || '');
  const [pic, setPic] = useState(defaults.pic || '');
  const [lines, setLines] = useState(suggested.lines || defaults.lines || [
    { account_id: '', debit_or_credit: 'debit', amount: defaults.amount || '', description: '' },
    { account_id: '', debit_or_credit: 'credit', amount: defaults.amount || '', description: '' }
  ]);
  // Dec 4, 2026: Finance's unfinished journal is kept for a few hours (hooks/useFormDraft.js).
  const draft = useFormDraft(draftKey || `ma-journal:${reference}`, { date, company, department, pic, lines }, {
    onRestore: (d) => {
      if (d.date) setDate(d.date);
      setCompany(d.company || ''); setDepartment(d.department || ''); setPic(d.pic || '');
      if (Array.isArray(d.lines) && d.lines.length >= 2) setLines(d.lines);
    }
  });
  useEffect(() => { if (posted) draft.clear(); }, [posted]); // eslint-disable-line react-hooks/exhaustive-deps
  const edit = (i, k) => (e) => setLines((rows) => rows.map((r, j) => (j === i ? { ...r, [k]: e.target.value } : r)));
  const totals = useMemo(() => lines.reduce((t, l) => {
    const a = Math.round((Number(l.amount) || 0) * 100);
    if (l.debit_or_credit === 'debit') t.debit += a; else t.credit += a;
    return t;
  }, { debit: 0, credit: 0 }), [lines]);
  const balanced = totals.debit > 0 && totals.debit === totals.credit;
  // Dec 4, 2026: a few Zoho bank accounts are in USD (Eastwest 3481 / 4432); the journal is in PHP.
  const foreign = (opts?.accounts || []).filter((a) => a.currency_code && a.currency_code !== 'PHP' && lines.some((l) => l.account_id === a.account_id));
  const accounts = useMemo(() => [...(opts?.accounts || [])].sort((a, b) => a.account_name.localeCompare(b.account_name)), [opts]);

  const submit = (e) => {
    e.preventDefault();
    const noAccount = lines.findIndex((l) => !l.account_id);
    if (noAccount >= 0) { toast.error(`Line ${noAccount + 1}: choose an account.`); return; }
    if (!company) { toast.error('Choose the company.'); return; }
    if (!department) { toast.error('Choose the department.'); return; }
    onSubmit({
      journal_date: date, company, department, pic: pic || undefined,
      lines: lines.map((l) => ({ account_id: l.account_id, debit_or_credit: l.debit_or_credit, amount: Number(l.amount), description: l.description || undefined }))
    });
  };

  return (
    <form onSubmit={submit} className="rounded-xl border border-sky-200 bg-sky-50/40 p-4">
      <DraftBanner draft={draft} className="mb-3" />
      <h3 className="text-sm font-semibold text-ink-primary">{title}</h3>
      {opts?.dry_run && <p className="mt-1 text-xs font-semibold text-amber-800">ZOHO_DRY_RUN is on: nothing will reach Zoho; the journal is recorded as "DRY-RUN".</p>}
      {opts?.accounts_error && <p className="mt-1 text-xs text-red-700">Zoho Books accounts could not be read: {opts.accounts_error}</p>}
      <dl className="mt-2 grid sm:grid-cols-3 gap-x-4 gap-y-1 text-xs">
        <div><dt className="text-ink-secondary">Journal#</dt><dd className="font-semibold">Zoho's next number</dd></div>
        <div><dt className="text-ink-secondary">Reference#</dt><dd className="font-semibold">{reference}</dd></div>
        <div className="sm:col-span-3"><dt className="text-ink-secondary">Notes</dt><dd className="whitespace-pre-line">{notes}</dd></div>
      </dl>

      <div className="mt-3 grid sm:grid-cols-4 gap-3">
        <label className="text-xs font-semibold">Date<input type="date" required className={input} value={date} onChange={(e) => setDate(e.target.value)} /></label>
        {/* Dec 11, 2026: searchable, like the Account picker; PIC grouped by its prefix (B2B, HOS, RX…). */}
        <div className="text-xs font-semibold">Company
          <SearchPicker className="mt-1" ariaLabel="Company" options={opts?.companies || []} value={company} onChange={setCompany} searchPlaceholder="Search company" />
        </div>
        <div className="text-xs font-semibold">Department
          <SearchPicker className="mt-1" ariaLabel="Department" options={opts?.departments || []} value={department} onChange={setDepartment} searchPlaceholder="Search department" />
        </div>
        <div className="text-xs font-semibold">PIC
          <SearchPicker className="mt-1" ariaLabel="PIC" options={opts?.pics || []} value={pic} onChange={setPic} allowNone searchPlaceholder="Search name or team"
            groupBy={(p) => (String(p).includes(' | ') ? String(p).split(' | ')[0].trim() : 'Other')} />
        </div>
      </div>

      {suggested.hint && (
        <p className="mt-3 flex items-start gap-1.5 text-xs text-sky-900"><Wand2 className="h-3.5 w-3.5 mt-0.5 shrink-0" />{suggested.hint}</p>
      )}
      <div className="mt-3 space-y-2">
        <div className="grid grid-cols-12 gap-2 text-[11px] uppercase tracking-wide text-ink-secondary">
          <span className="col-span-4">Account</span><span className="col-span-3">Description</span><span className="col-span-2">Debit / credit</span><span className="col-span-2 text-right">Amount</span>
        </div>
        {lines.map((l, i) => (
          <div key={i} className="grid grid-cols-12 gap-2 items-center">
            <AccountPicker className="col-span-4" accounts={accounts} value={l.account_id}
              onChange={(v) => setLines((rows) => rows.map((r, j) => (j === i ? { ...r, account_id: v } : r)))} />
            <input className={`${input} col-span-3`} value={l.description} onChange={edit(i, 'description')} maxLength={500} placeholder="Description" />
            <select className={`${input} col-span-2`} value={l.debit_or_credit} onChange={edit(i, 'debit_or_credit')}>
              <option value="debit">Debit</option><option value="credit">Credit</option>
            </select>
            <input required type="number" min="0.01" step="0.01" className={`${input} col-span-2 text-right`} value={l.amount} onChange={edit(i, 'amount')} />
            <button type="button" className="col-span-1 justify-self-end text-slate-400 hover:text-red-600" title="Remove line"
              onClick={() => setLines((rows) => (rows.length > 2 ? rows.filter((_, j) => j !== i) : rows))}><Trash2 size={16} /></button>
          </div>
        ))}
      </div>
      <button type="button" onClick={() => setLines((r) => [...r, { account_id: '', debit_or_credit: 'debit', amount: '', description: '' }])}
        className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue"><Plus size={14} /> Add line</button>

      {foreign.length > 0 && (
        <p className="mt-2 text-xs text-amber-800">
          {foreign.map((a) => `${a.account_name} is a ${a.currency_code} account`).join('; ')}. This journal is in pesos; Zoho may ask for an exchange rate or refuse it. Use a peso account unless Finance means to.
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <p className={`text-xs tabular-nums ${balanced ? 'text-emerald-800' : 'text-red-700'}`}>
          Debits {peso(totals.debit / 100)} · Credits {peso(totals.credit / 100)}{balanced ? ' · balanced' : ` · difference ${peso(Math.abs(totals.debit - totals.credit) / 100)}`}
        </p>
        <button type="submit" disabled={busy || !balanced} className="inline-flex items-center gap-2 rounded-lg bg-getmeds-blue px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
          {busy && <Loader2 className="w-4 h-4 animate-spin" />} {submitLabel}
        </button>
      </div>
    </form>
  );
};

export default JournalForm;
