import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Loader2, Plus, Trash2, Paperclip, X, Lock, Wallet, ReceiptText, HandCoins, FileSignature } from 'lucide-react';
import ProductAutocomplete from '../../components/orders/ProductAutocomplete';
import { useProducts } from '../../hooks/useOrderData';
import PeoplePicker from './PeoplePicker';
import { useFormDraft } from '../../hooks/useFormDraft';
import DraftBanner from '../../components/ui/DraftBanner';
import client from '../../api/client';
import { peso, errText, checkFiles, uploadMaFile } from './maShared';
import RomiPanel, { TargetRow } from './RomiPanel';
import TargetClients, { useCommitmentDate } from './TargetClients';
import ScanToFill, { val } from '../../components/ui/ScanToFill';

/**
 * New Marketing Activity (Dec 3, 2026): the MKTG request form. Same questions as the old Google Form
 * "Marketing Activities Tracker 2026" and the 2MG MA Request Form sheet. The number (MKTG-####) is
 * given when it is submitted. Description becomes the Zoho journal's Notes, so it is capped at 500.
 *
 * Dec 4, 2026: the same form edits a RETURNED MA (/marketing/:id/edit): it opens with the MA's details,
 * shows what to fix, and "Resubmit" sends it through approval again (PUT /api/marketing/:id/resubmit).
 *
 * Dec 4, 2026: Personnel in-charge is the requester (filled in, not editable; the server sets it too).
 * Personnel included is picked as chips from the requester's team (GET /api/marketing/team).
 * Return-on-investment products are searched from the product list, like the sales order form.
 */
const roiPayload = (rows) => rows.filter((r) => r.product || r.price || r.qty).map((r) => ({
  product: r.product, product_id: r.product_id || null, sku: r.sku || null,
  price: r.price === '' ? null : Number(r.price), qty: r.qty === '' ? null : Number(r.qty),
  discount_pct: r.discount_pct === '' || r.discount_pct == null ? 0 : r.discount_pct
}));
/** Dec 4, 2026: a required document picked on the form and uploaded once the MKTG exists (receipt, acknowledgement letter). */
const DocPicker = ({ title, required, icon: Icon, files, setFiles, existing = 0, hint, className = '' }) => {
  const pick = (e) => {
    const { ok, problems } = checkFiles(Array.from(e.target.files || []));
    e.target.value = '';
    problems.forEach((p) => toast.error(p));
    setFiles((s) => [...s, ...ok].slice(0, 10));
  };
  const missing = required && !files.length && !existing;
  return (
    <div className={className}>
      <span className="block text-xs font-semibold text-ink-primary mb-1">{title}{required && <span className="text-red-600"> *</span>}</span>
      <label className={`inline-flex items-center gap-1.5 cursor-pointer rounded-md border px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 ${missing ? 'border-amber-400 bg-amber-50 text-amber-900' : 'border-slate-300 bg-white text-ink-secondary'}`}>
        <Icon size={14} /> Add {title.toLowerCase()}
        <input type="file" multiple accept="image/*,application/pdf" className="hidden" onChange={pick} />
      </label>
      <span className="ml-2 text-[11px] text-ink-secondary">{hint}{existing > 0 && ` ${existing} already attached.`}</span>
      {files.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs">
          {files.map((file, i) => (
            <li key={i} className="flex items-center gap-2">
              {file.name}
              <button type="button" className="text-red-600" onClick={() => setFiles((s) => s.filter((_, j) => j !== i))}>remove</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

const splitNames = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
const input = 'w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-getmeds-blue';
const label = 'block text-xs font-semibold text-ink-primary mb-1';
const Section = ({ title, children }) => (
  <section className="rounded-xl border border-slate-200 bg-white p-5 mt-4">
    <h2 className="text-sm font-semibold text-ink-primary mb-3">{title}</h2>
    {children}
  </section>
);
const Field = ({ title, required, hint, children, className = '' }) => (
  <div className={className}>
    <span className={label}>{title}{required && <span className="text-red-600"> *</span>}</span>
    {children}
    {hint && <span className="block text-[11px] text-ink-secondary mt-1">{hint}</span>}
  </div>
);

const MarketingFormPage = () => {
  const navigate = useNavigate();
  const { id: editId } = useParams();
  const editing = Boolean(editId);
  // Dec 7, 2026 (Van): /marketing/:id/review is the Head editing the request while it waits on them.
  const { pathname } = useLocation();
  const reviewing = editing && /\/review$/.test(pathname);
  const { data: existing, isLoading: loadingExisting, isError: existingError } = useQuery({
    queryKey: ['marketing-detail', editId],
    queryFn: () => client.get(`/api/marketing/${editId}`).then((r) => r.data?.data),
    enabled: editing
  });
  const { data: opts, isLoading, isError, error } = useQuery({
    queryKey: ['marketing-options'],
    queryFn: () => client.get('/api/marketing/options').then((r) => r.data?.data),
    staleTime: 5 * 60_000
  });
  const notesMax = opts?.notes_max || 500;
  // The Department is the request's own when the Head reviews it (not the Head's team).
  const lockedDept = reviewing ? (existing?.ma ? { department: existing.ma.department, team: existing.ma.number } : null) : opts?.locked_department;
  const { data: team } = useQuery({
    queryKey: ['marketing-team'],
    queryFn: () => client.get('/api/marketing/team').then((r) => r.data?.data),
    staleTime: 5 * 60_000
  });
  const { data: products = [] } = useProducts();
  const [included, setIncluded] = useState([]);
  // Dec 5, 2026: target clients tagged from Customers (chips).
  const [targets, setTargets] = useState([]);
  // Dec 7, 2026: while the fund is blank, the target clients' total sets it (÷ 10); typing a fund stops that.
  const [fundAuto, setFundAuto] = useState(!editing);
  const setFundFromTargets = (cents) => {
    setF((s) => ({ ...s, total_requested: cents > 0 ? (Math.ceil(cents / 10) / 100).toFixed(2) : '' }));
  };
  // Dec 4, 2026: what the fund is for, and receipts (required for a reimbursement).
  const [receipts, setReceipts] = useState([]);
  const [acks, setAcks] = useState([]); // sponsorship: the sponsored party's acknowledgement letter
  const [returnsPct, setReturnsPct] = useState('');
  const [preview, setPreview] = useState(null);

  const [f, setF] = useState({
    department: '', area: '', date_needed: '', title: '', purpose: '', description: '', personnel_in_charge: '',
    personnel_included: '', target_client: '', target_location: '', target_attendees: '', start_date: '', end_date: '',
    roi_remarks: '', total_requested: '', request_type: 'cash_advance', bank_account_name: '', bank_account_number: '', bank_name: ''
  });
  // Dec 7, 2026: the target clients' commitment date (end date + the Department's months).
  const commitment = useCommitmentDate(f.department, f.end_date);
  const [types, setTypes] = useState([]);
  const [other, setOther] = useState('');
  const [roi, setRoi] = useState([{ product: '', price: '', qty: '' }]);
  const [files, setFiles] = useState([]);
  const [busy, setBusy] = useState(false);
  const [resubmitNote, setResubmitNote] = useState('');
  const [loaded, setLoaded] = useState(false);

  // Editing a returned MA: start from what was filed.
  useEffect(() => {
    if (!editing || loaded || !existing?.ma || !opts) return;
    const m = existing.ma;
    const known = opts.activity_types || [];
    const t = m.activity_types || [];
    setF({
      department: m.department || '', area: m.area || '', date_needed: m.date_needed || '', title: m.title || '', purpose: m.purpose || '',
      description: m.description || '', personnel_in_charge: m.personnel_in_charge || '', personnel_included: m.personnel_included || '',
      target_client: m.target_client || '', target_location: m.target_location || '', target_attendees: m.target_attendees ?? '',
      start_date: m.start_date || '', end_date: m.end_date || '', roi_remarks: m.roi_remarks || '',
      // Dec 4, 2026: one amount; an older MKTG filed item by item opens with its total.
      total_requested: m.total_requested ?? '',
      request_type: m.request_type || 'cash_advance', bank_account_name: m.bank_account_name || '',
      bank_account_number: m.bank_account_number || '', bank_name: m.bank_name || ''
    });
    setTypes(t.filter((x) => known.includes(x)));
    setOther(t.filter((x) => !known.includes(x)).map((x) => x.replace(/^Other:\s*/, '')).join(', '));
    setIncluded(splitNames(m.personnel_included));
    setTargets(Array.isArray(m.target_customers) ? m.target_customers : []);

    if (m.roi_items?.length) setRoi(m.roi_items.map((r) => ({ product: r.product, product_id: r.product_id || null, sku: r.sku || '', price: r.price ?? '', qty: r.qty ?? '', discount_pct: Number(r.discount_pct) ? String(r.discount_pct) : '' })));
    setReturnsPct(Number(m.roi_returns_pct) ? String(m.roi_returns_pct) : '');
    setLoaded(true);
  }, [editing, loaded, existing, opts]);
  const set = (k) => (e) => setF((s) => ({ ...s, [k]: e.target.value }));

  // Dec 4, 2026: a new form starts on the department of the requester's own sub-division (team
  // structure). Applied once, before unfinished-entry saving starts, so an untouched form is not kept.
  const [suggestApplied, setSuggestApplied] = useState(false);
  useEffect(() => {
    if (editing || suggestApplied || !opts) return;
    if (lockedDept) setF((s) => ({ ...s, department: lockedDept.department }));
    else if (opts.suggested_department) setF((s) => (s.department ? s : { ...s, department: opts.suggested_department }));
    setSuggestApplied(true);
  }, [editing, suggestApplied, opts]);

  // Dec 4, 2026: unfinished entries are kept in this browser for a few hours (hooks/useFormDraft.js).
  const draft = useFormDraft(editing ? `ma-form:${reviewing ? 'review' : 'edit'}:${editId}` : 'ma-form:new',
    { f, types, other, roi, included, returnsPct, resubmitNote, targets, fundAuto },
    {
      enabled: editing ? loaded : suggestApplied,
      note: 'Attached files and receipts are not kept; add them again.',
      onRestore: (d) => {
        if (d.f) setF((s) => ({ ...s, ...d.f }));
        if (Array.isArray(d.types)) setTypes(d.types);
        setOther(d.other || '');
        if (Array.isArray(d.roi) && d.roi.length) setRoi(d.roi);
        if (Array.isArray(d.included)) setIncluded(d.included);
        if (Array.isArray(d.targets)) setTargets(d.targets);
        if (typeof d.fundAuto === 'boolean') setFundAuto(d.fundAuto);
        else if (d.f && d.f.total_requested) setFundAuto(false);
        setReturnsPct(d.returnsPct || '');
        setResubmitNote(d.resubmitNote || '');
      }
    });

  const total = Number(f.total_requested) || 0;
  // Dec 5, 2026: the planning target as typed: fund × 10, and per target attendee (same rule as
  // the server's romi.target, which the saved MKTG shows).
  const attendeesN = Number.isInteger(Number(f.target_attendees)) && Number(f.target_attendees) > 0 ? Number(f.target_attendees) : null;
  const target = {
    multiplier: '10',
    expected_return: (Math.round(total * 10 * 100) / 100).toFixed(2),
    attendees: attendeesN,
    per_attendee: attendeesN ? (Math.round((total * 10 / attendeesN) * 100) / 100).toFixed(2) : null
  };

  // Dec 4, 2026: live ROMI preview, worked out by the server (one calculation for every screen).
  const previewKey = JSON.stringify([roiPayload(roi), returnsPct, f.total_requested]);
  useEffect(() => {
    const items = roiPayload(roi);
    if (!items.length) { setPreview(null); return undefined; }
    const t = setTimeout(() => {
      client.post('/api/marketing/romi-preview', {
        roi_items: items, roi_returns_pct: returnsPct || 0, total_requested: f.total_requested
      }).then((r) => setPreview(r.data?.data || null)).catch(() => setPreview(null));
    }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);

  const toggleType = (t) => setTypes((s) => (s.includes(t) ? s.filter((x) => x !== t) : [...s, t]));
  const editRow = (setter, i, k) => (e) => setter((rows) => rows.map((r, j) => (j === i ? { ...r, [k]: e.target.value } : r)));

  const isReimbursement = f.request_type === 'reimbursement';
  const isSponsorship = f.request_type === 'sponsorship';
  // Bank: required for a reimbursement; for a sponsorship optional, but all three once any is filled in
  // (then Finance pays the sponsored party directly: no liquidation, their receipt follows).
  const anyBank = Boolean(f.bank_account_name || f.bank_account_number || f.bank_name);
  const bankRequired = isReimbursement || (isSponsorship && anyBank);
  const existingReceipts = editing ? (existing?.files || []).filter((x) => x.kind === 'receipt').length : 0;
  const existingAcks = editing ? (existing?.files || []).filter((x) => x.kind === 'acknowledgement').length : 0;

  const pickFiles = (e) => {
    const { ok, problems } = checkFiles(Array.from(e.target.files || []));
    e.target.value = '';
    problems.forEach((p) => toast.error(p));
    setFiles((s) => [...s, ...ok].slice(0, 10));
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!targets.length && !f.target_client) {
      toast.error('Tag at least one target client.');
      return;
    }
    if (reviewing) {
      if (!resubmitNote.trim()) { toast.error('Say why you changed it; the requester reads this.'); return; }
    } else if (isReimbursement && receipts.length === 0 && existingReceipts === 0) {
      toast.error('A reimbursement needs the receipt. Add it under Receipt before submitting.');
      return;
    }
    if (isSponsorship && acks.length === 0 && existingAcks === 0) {
      toast.error('A sponsorship needs the acknowledgement letter. Add it before submitting.');
      return;
    }
    const activityTypes = [...types, ...(other.trim() ? [`Other: ${other.trim()}`] : [])];
    setBusy(true);
    try {
      const payload = {
        ...f,
        target_attendees: f.target_attendees === '' ? '' : Number(f.target_attendees),
        ...(lockedDept ? { department: lockedDept.department } : {}),
        personnel_in_charge: undefined, // the server fills in the requester
        personnel_included: included,
        // Dec 7, 2026: each client with the amount and commitment date the requester commits it to.
        target_customers: targets.map((t) => ({ customer_id: t.customer_id, target_amount: t.target_amount, commitment_date: t.commitment_date })),
        activity_types: activityTypes,
        particulars: [], // Dec 4, 2026: one amount only (the item list was removed)
        roi_items: roiPayload(roi),
        roi_returns_pct: returnsPct === '' ? 0 : returnsPct,
        total_requested: Number(f.total_requested)
      };
      if (reviewing) {
        await client.put(`/api/marketing/${editId}/head-edit`, { ...payload, edit_note: resubmitNote.trim() });
        toast.success(`${existing.ma.number} updated. The requester is told what changed and why. Approve or return it on the MKTG page.`, { duration: 8000 });
        draft.clear();
        navigate(`/marketing/${editId}`);
        return;
      }
      const { data } = editing
        ? await client.put(`/api/marketing/${editId}/resubmit`, { ...payload, resubmit_note: resubmitNote.trim() || undefined })
        : await client.post('/api/marketing', payload);
      const ma = data.data.ma;
      let failed = 0;
      for (const file of (isReimbursement ? receipts : [])) {
        try { await uploadMaFile(ma.id, 'receipt', file); } catch { failed += 1; }
      }
      for (const file of (isSponsorship ? acks : [])) {
        try { await uploadMaFile(ma.id, 'acknowledgement', file); } catch { failed += 1; }
      }
      for (const file of files) {
        try { await uploadMaFile(ma.id, 'request', file); } catch { failed += 1; }
      }
      toast.success(editing ? `${ma.number} resubmitted. It goes through approval again from the first step.` : `${ma.number} submitted and sent for approval.`);
      if (failed) toast.error(`${failed} file(s) could not be uploaded. Add them again on the request page.`, { duration: 8000 });
      draft.clear();
      navigate(`/marketing/${ma.id}`);
    } catch (err) {
      toast.error(errText(err, reviewing ? 'Could not save the changes.' : editing ? 'Could not resubmit it.' : 'Could not submit it.'), { duration: 8000 });
    } finally {
      setBusy(false);
    }
  };

  if (editing && existingError) return <p className="p-6 text-sm text-red-700">Could not load this Marketing Activity.</p>;
  if (editing && existing && !(reviewing ? existing.my_step?.can_adjust_fund : existing.can?.edit_and_resubmit)) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-6 text-sm">
        <p>{existing.ma.number} {reviewing ? 'is not waiting on your approval as Head' : 'is not waiting for your changes'}, so it cannot be edited now.</p>
        <Link to={`/marketing/${editId}`} className="text-getmeds-blue hover:underline">Open {existing.ma.number}</Link>
      </div>
    );
  }
  if (isLoading || (editing && (loadingExisting || !loaded))) return <p className="p-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>;
  if (isError) return <p className="p-6 text-sm text-red-700">{errText(error, 'Could not load the form.')}</p>;

  return (
    <form onSubmit={submit} className="max-w-4xl mx-auto px-4 py-6">
      <Link to={editing ? `/marketing/${editId}` : '/marketing'} className="text-xs text-getmeds-blue hover:underline">← {editing ? existing.ma.number : 'Marketing Activities'}</Link>
      <h1 className="text-2xl font-semibold text-ink-primary mt-1">{reviewing ? `Edit ${existing.ma.number} as ${existing.my_step?.label || 'Head'}` : editing ? `Edit and resubmit ${existing.ma.number}` : 'New Marketing Activity'}</h1>
      <DraftBanner draft={draft} className="mt-3" />
      {reviewing ? (
        <div className="mt-3 rounded-xl border-2 border-sky-300 bg-sky-50 px-4 py-3 text-sm text-sky-950">
          <p className="font-semibold">You&apos;re editing {existing.ma.requester?.name || 'the requester'}&apos;s request as {existing.my_step?.label || 'Head'}.</p>
          <p className="mt-1 text-xs">Change what needs changing and say why at the bottom. The requester is told what changed and why, and it shows in the history.
            The Department and payment details stay the requester&apos;s. Then approve or return it on the MKTG page.</p>
        </div>
      ) : editing ? (
        <div className="mt-3 rounded-xl border-2 border-amber-300 bg-amber-50 px-4 py-3">
          <p className="text-sm font-semibold text-amber-900">{existing.ma.status === 'rejected' ? 'Why it was rejected' : 'What to fix'}{existing.ma.status !== 'rejected' && existing.ma.returned_by_label ? ` (${existing.ma.returned_by_label})` : ''}</p>
          <p className="mt-1 text-sm text-amber-950">“{existing.ma.status === 'rejected' ? existing.ma.closed_note : existing.ma.return_note}”</p>
          <p className="mt-2 text-xs text-amber-900">When you resubmit, it goes through approval again from the first step. The number stays {existing.ma.number}.</p>
        </div>
      ) : (
        <p className="text-sm text-ink-secondary mt-1">
          When you submit, it gets its MKTG number and goes for approval by email. You'll be emailed at every step.
        </p>
      )}

      <Section title="Requesting personnel & department">
        <div className="grid sm:grid-cols-3 gap-4">
          {/* Dec 6, 2026: a team with its Department set (Marketing approvers → mapping) files under it, locked. */}
          <Field title="Department" required hint={lockedDept ? `Set for ${lockedDept.team} by Admin.` : undefined}>
            {lockedDept ? (
              <div className={`${input} bg-slate-50 text-ink-primary flex items-center justify-between`} aria-label="Department (set for your team)">
                <span>{lockedDept.department}</span>
                <span className="text-[10.5px] font-semibold uppercase tracking-wide text-ink-secondary">Locked</span>
              </div>
            ) : (
              <select required className={input} value={f.department} onChange={set('department')}>
                <option value="">Choose…</option>
                {(opts?.departments || []).map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            )}
          </Field>
          <Field title="Area"><input className={input} value={f.area} onChange={set('area')} maxLength={200} /></Field>
          <Field title="Date needed"><input type="date" className={input} value={f.date_needed} onChange={set('date_needed')} /></Field>
        </div>
      </Section>

      <Section title="Type of activity">
        <div className="grid sm:grid-cols-3 gap-x-4 gap-y-1.5">
          {(opts?.activity_types || []).map((t) => (
            <label key={t} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={types.includes(t)} onChange={() => toggleType(t)} /> {t}
            </label>
          ))}
        </div>
        <Field title="Other" className="mt-3 max-w-md"><input className={input} value={other} onChange={(e) => setOther(e.target.value)} maxLength={90} placeholder="Another type of activity" /></Field>
      </Section>

      <Section title="Overview of the marketing activity">
        <div className="grid sm:grid-cols-2 gap-4">
          <Field title="Marketing activity title" required className="sm:col-span-2" hint="Example: Breakfast Activity in Perpetual Succour Cebu">
            <input required className={input} value={f.title} onChange={set('title')} maxLength={150} />
          </Field>
          <Field title="Purpose" required className="sm:col-span-2">
            <textarea required rows={3} className={input} value={f.purpose} onChange={set('purpose')} maxLength={2000} />
          </Field>
          <Field title="Description of the marketing activity" required className="sm:col-span-2"
            hint={`${f.description.length} / ${notesMax} characters. This becomes the Notes on the Zoho journal, under the title and followed by " - " and the person in charge.`}>
            <textarea required rows={3} className={input} value={f.description} onChange={set('description')} maxLength={notesMax} />
          </Field>
          <Field title="Personnel in-charge" hint="The person filing this request.">
            <div className={`${input} flex items-center justify-between gap-2 bg-slate-50 text-ink-primary`} aria-readonly="true">
              <span className="truncate">{(editing ? existing?.ma?.requester?.name : team?.in_charge) || '…'}</span>
              <Lock className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-label="Filled in for you" />
            </div>
          </Field>
          <Field title="Personnel included" hint="Pick who is with you from your team, or type a name and press Enter.">
            <PeoplePicker value={included} onChange={setIncluded} options={team?.people || []} />
          </Field>
          {/* Dec 9, 2026: no typed "Target client / client group": the tagged clients below are the target clients. */}
          <Field title="Target location" required><input required className={input} value={f.target_location} onChange={set('target_location')} maxLength={300} /></Field>
          <Field title="Target number of attendees" required><input required type="number" min="0" step="1" className={input} value={f.target_attendees} onChange={set('target_attendees')} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field title="Start date" required><input required type="date" className={input} value={f.start_date} onChange={set('start_date')} /></Field>
            <Field title="End date" required><input required type="date" className={input} min={f.start_date || undefined} value={f.end_date} onChange={set('end_date')} /></Field>
          </div>
        </div>
      </Section>

      <Section title="Fund requested">
        <Field title="Total fund requested (₱)" required className="max-w-xs"
          hint={fundAuto && targets.length ? 'Set from your target clients below (their total ÷ 10). Type an amount to set it yourself.' : 'One amount for the whole activity: meals, venue, materials, samples and so on.'}>
          <input type="number" min="0" step="0.01" className={input} value={f.total_requested} required
            onChange={(e) => { setFundAuto(e.target.value === ''); setF((s) => ({ ...s, total_requested: e.target.value })); }} />
        </Field>
      </Section>

      {/* Dec 7, 2026 (Van): after the fund, so each client's amount is allocated from it. */}
      <Section title="Target clients and commitments">
        <Field title="Tag target clients" required
          hint={`Who the expected return (fund × 10) comes from. Split evenly by default; change the amounts if needed. Commitment date: ${commitment.months} months after the end date.`}>
          <TargetClients value={targets} onChange={setTargets} expectedReturn={total > 0 ? target.expected_return : null} commitment={commitment}
            excludeId={editing ? editId : null} fundDriven={fundAuto} onSetFund={setFundFromTargets} />
        </Field>
      </Section>

      <Section title="Expected return on investment">
        <div className="space-y-2">
          {roi.map((r, i) => (
            <div key={i} className="grid grid-cols-12 gap-2 items-center">
              <div className="col-span-5">
                {r.product ? (
                  <div className={`${input} flex items-center justify-between gap-2 bg-white py-2`}>
                    <span className="min-w-0 truncate font-medium text-ink-primary">{r.product}{r.sku && <span className="ml-2 font-mono text-[11px] text-ink-secondary">{r.sku}</span>}</span>
                    <button type="button" aria-label="Change product" title="Change product" className="shrink-0 rounded-full p-0.5 text-slate-400 hover:text-ink-primary"
                      onClick={() => setRoi((rows) => rows.map((x, j) => (j === i ? { ...x, product: '', sku: '', product_id: null } : x)))}><X size={14} /></button>
                  </div>
                ) : (
                  <ProductAutocomplete
                    products={products}
                    placeholder="Search product by name or SKU…"
                    onSelect={(p) => setRoi((rows) => rows.map((x, j) => (j === i
                      ? { ...x, product: p.name, sku: p.sku || '', product_id: p.id, price: x.price === '' || x.price == null ? String(Number(p.unit_price || 0)) : x.price }
                      : x)))}
                  />
                )}
              </div>
              <input className={`${input} col-span-2`} type="number" min="0" step="0.01" placeholder="Selling price" title="Selling price as billed (VAT included)" value={r.price} onChange={editRow(setRoi, i, 'price')} />
              <input className={`${input} col-span-2`} type="number" min="0" max="100" step="0.01" placeholder="Discount %" title="Discount %, if any" value={r.discount_pct ?? ''} onChange={editRow(setRoi, i, 'discount_pct')} />
              <input className={`${input} col-span-2`} type="number" min="0" step="any" placeholder="Expected qty" value={r.qty} onChange={editRow(setRoi, i, 'qty')} />
              <button type="button" className="col-span-1 text-slate-400 hover:text-red-600 justify-self-end" title="Remove row"
                onClick={() => setRoi((rows) => (rows.length > 1 ? rows.filter((_, j) => j !== i) : [{ product: '', price: '', qty: '' }]))}>
                <Trash2 size={16} />
              </button>
            </div>
          ))}
        </div>
        <button type="button" onClick={() => setRoi((r) => [...r, { product: '', price: '', qty: '' }])} className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue">
          <Plus size={14} /> Add product
        </button>
        <div className="mt-3 grid sm:grid-cols-3 gap-3 items-end">
          <Field title="Goods expected to be returned (%)"
            hint="The share of the goods you expect clients to SEND BACK (returned stock). Usually 0. This is not a success or prescription rate: 100% means everything comes back and the expected sales become ₱0.">
            <input className={input} type="number" min="0" max="100" step="0.01" value={returnsPct} onChange={(e) => setReturnsPct(e.target.value)} placeholder="0" />
          </Field>
          <p className="sm:col-span-2 text-[11px] text-ink-secondary">Selling prices are as billed (VAT included). The ROMI below takes VAT, discounts and returns out, and uses product costs only Finance can see.</p>
        </div>
        <div className="mt-3"><TargetRow t={target} fund={f.total_requested || null} /></div>
        {preview && (preview.lines?.length > 0) && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-secondary">Projected return (updates as you type)</p>
            <RomiPanel r={{ ...preview, target: undefined }} compact />
          </div>
        )}
        <Field title="Expected return on investment remarks" required className="mt-3" hint="Important points to consider, such as the target month by which the ROI will be delivered.">
          <textarea required rows={2} className={input} value={f.roi_remarks} onChange={set('roi_remarks')} maxLength={2000} />
        </Field>
      </Section>

      <Section title="Payment">
        <fieldset disabled={reviewing} className={reviewing ? 'opacity-70' : ''}>
        {reviewing && <p className="mb-2 text-xs text-ink-secondary">The requester&apos;s payment details; they can&apos;t be changed here.</p>}
        <span className={label}>What is the fund for?<span className="text-red-600"> *</span></span>
        <div role="radiogroup" aria-label="What is the fund for" className="grid sm:grid-cols-3 gap-2">
          {[['cash_advance', 'Cash advance', Wallet, 'Released before the activity; liquidated with receipts after.'],
            ['reimbursement', 'Reimbursement', ReceiptText, 'You already paid; paid back against the receipt. No liquidation needed.'],
            ['sponsorship', 'Sponsorship', HandCoins, 'Needs their acknowledgement letter. With their bank details, paid to them directly: no liquidation, receipt follows.']].map(([k, t, Icon, d]) => (
            <button key={k} type="button" role="radio" aria-checked={f.request_type === k} onClick={() => setF((s) => ({ ...s, request_type: k }))}
              className={`text-left rounded-lg border px-3 py-2.5 transition-colors ${f.request_type === k ? 'border-getmeds-blue bg-sky-50 ring-1 ring-getmeds-blue' : 'border-slate-200 bg-white hover:border-slate-300'}`}>
              <span className="flex items-center gap-1.5 text-sm font-semibold text-ink-primary"><Icon className="h-4 w-4 text-getmeds-blue" />{t}</span>
              <span className="mt-0.5 block text-[11px] text-ink-secondary">{d}</span>
            </button>
          ))}
        </div>

        <div className="mt-4 grid sm:grid-cols-3 gap-4">
          <Field title="Account name" required={bankRequired} hint={f.request_type === 'sponsorship' ? 'The sponsored party, as on the account.' : 'As it appears on the account.'}>
            <input className={input} value={f.bank_account_name} onChange={set('bank_account_name')} maxLength={150} required={bankRequired} />
          </Field>
          <Field title="Bank account number" required={bankRequired}>
            <input className={input} inputMode="numeric" value={f.bank_account_number} onChange={set('bank_account_number')} maxLength={40}
              pattern="[0-9][0-9 \-]{4,38}[0-9]" title="6 to 20 digits; spaces and dashes are fine" required={bankRequired} />
          </Field>
          <Field title="Bank name" required={bankRequired}>
            <input className={input} list="ma-bank-names" value={f.bank_name} onChange={set('bank_name')} maxLength={100} required={bankRequired} placeholder="e.g. BDO" />
            <datalist id="ma-bank-names">{(opts?.bank_names || []).map((bnk) => <option key={bnk} value={bnk} />)}</datalist>
          </Field>
        </div>
        {f.request_type === 'cash_advance' && <p className="mt-1 text-[11px] text-ink-secondary">Optional for a cash advance; fill it in if Finance should transfer it.</p>}
        {isSponsorship && (
          <p className="mt-1 text-[11px] text-ink-secondary">
            {anyBank
              ? 'Finance pays the sponsored party directly: no liquidation. Upload their receipt on this MKTG when it arrives, and it closes.'
              : 'Optional. Fill in the sponsored party\'s bank to have Finance pay them directly (no liquidation). Leave blank to have it released to you and liquidated.'}
          </p>
        )}

        {isSponsorship && (
          <DocPicker className="mt-4" title="Acknowledgement letter" required icon={FileSignature} files={acks} setFiles={setAcks} existing={existingAcks}
            hint="Required for a sponsorship: the sponsored party's letter acknowledging it. The receipt follows after payment." />
        )}
        {/* Dec 9, 2026: scan the receipt: the amount fills a blank fund, and the receipt is attached. */}
        {isReimbursement && !reviewing && (
          <ScanToFill className="mt-4" profile="receipt" label="Scan the receipt" hint="The official receipt being reimbursed"
            onFields={(fl, file) => {
              const amt = val(fl, 'total_amount');
              if (amt && !f.total_requested) { setFundAuto(false); setF((s) => ({ ...s, total_requested: amt })); }
              setReceipts((r) => [...r, file].slice(0, 10));
            }} />
        )}
        {isReimbursement && (
          <DocPicker className="mt-4" title="Receipt" required icon={ReceiptText} files={receipts} setFiles={setReceipts} existing={existingReceipts}
            hint="Required for a reimbursement: Finance pays it back against the receipt." />
        )}
        </fieldset>
        {!reviewing && (
        <div className="mt-3">
          <span className={label}>Attachments (optional)</span>
          <label className="inline-flex items-center gap-1.5 cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-ink-secondary hover:bg-slate-50">
            <Paperclip size={14} /> Add files
            <input type="file" multiple className="hidden" onChange={pickFiles} />
          </label>
          {files.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs">
              {files.map((file, i) => (
                <li key={i} className="flex items-center gap-2">
                  {file.name}
                  <button type="button" className="text-red-600" onClick={() => setFiles((s) => s.filter((_, j) => j !== i))}>remove</button>
                </li>
              ))}
            </ul>
          )}
        </div>
        )}
      </Section>

      {editing && (
        <Section title={reviewing ? 'Why are you changing it?' : 'What did you change?'}>
          <Field title={reviewing ? 'Reason (required)' : 'Note for the approvers (optional)'} required={reviewing}
            hint={reviewing ? 'The requester reads this; it is saved in the history with the list of what changed.' : 'Saved in the history, so everyone can see what was fixed.'}>
            <textarea rows={2} className={input} value={resubmitNote} onChange={(e) => setResubmitNote(e.target.value)} maxLength={1000} />
          </Field>
        </Section>
      )}

      <div className="mt-5 flex justify-end gap-2">
        <Link to={editing ? `/marketing/${editId}` : '/marketing'} className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm text-ink-secondary">Cancel</Link>
        <button type="submit" disabled={busy} className="inline-flex items-center gap-2 rounded-lg bg-getmeds-blue px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
          {busy && <Loader2 className="w-4 h-4 animate-spin" />} {reviewing ? 'Save changes' : editing ? 'Resubmit for approval' : 'Submit for approval'}
        </button>
      </div>
    </form>
  );
};

export default MarketingFormPage;
