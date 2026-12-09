import React, { useState, useEffect } from 'react';
import { useMutation } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { X, Building2, MapPin, FileText, Loader2, AlertTriangle, UserCheck, CheckCircle2, CloudOff, Copy } from 'lucide-react';
import client from '../../api/client';
import { useFormDraft } from '../../hooks/useFormDraft';
import DraftBanner from '../ui/DraftBanner';
import ScanToFill, { val } from '../ui/ScanToFill';

// Sep 18, 2026: how a fuzzy match earned its place on screen — mirrors
// PendingCustomersPage.jsx's MATCH_LABEL for the same reasons, so a rep who
// has seen one has seen the other.
const MATCH_LABEL = {
  lto: 'Same LTO licence',
  tin: 'Same TIN',
  same_name: 'Same name',
  similar_name: 'Similar name',
  email: 'Same email',
  phone: 'Same phone'
};

/**
 * Create a customer that Zoho has never seen, without leaving the order.
 *
 * Sep 11, 2026. A MedRep who typed a name that matched nothing was told to
 * "ask an Admin to add or sync them from Zoho first" — which meant the order
 * did not get placed today, and often did not get placed at all.
 *
 * ── THIS WRITES TO ZOHO ─────────────────────────────────────────────────────
 *
 * Submitting creates a real, permanent contact in the company's Zoho org. It
 * is the only contact-creating write this app can make (see ZohoAdapter.js's
 * Sep 11 note), so the form says so plainly rather than looking like a local
 * draft that can be tidied up later.
 *
 * ── DUPLICATES COME BACK AS AN OFFER, NOT AN ERROR ──────────────────────────
 *
 * The server answers 409 with the existing customers attached. Nothing went
 * wrong in that case — the customer already exists — so this shows them as
 * buttons to select and carry on with, which is what the rep actually wanted.
 * Reporting "failed" and leaving them on a full form would be technically
 * accurate and useless.
 *
 * ── A SOFTER CHECK RUNS FIRST (Sep 18, 2026) ────────────────────────────────
 *
 * The 409 above only ever catches an EXACT name or LTO licence — right for
 * those two (Zoho enforces the licence as unique anyway; an identical name is
 * as close to certain as this gets), but silent about "Mercury Drug Taft" vs
 * "Mercury Drug Taft Branch", a typo, a shared phone, a matching TIN. Before
 * ever asking the server to actually create anything, "Create customer" now
 * asks POST /api/customers/check-duplicates — the same fuzzy matcher already
 * trusted for the held-customer-to-Zoho push review (PendingCustomersPage.jsx)
 * — and shows what it found. Each match says `overridable`: false for the
 * same two exact reasons the 409 above would refuse regardless (so there is
 * no "create anyway" button for those — it would just hit that wall a moment
 * later); true for a softer resemblance, where "create anyway" genuinely
 * proceeds and succeeds.
 */

// Sep 29, 2026: per-type required fields. Patient/Doctor are Zoho Individuals;
// Hospital/Distributor are Zoho Business contacts.
// Nov 11, 2026: for Hospital, BIR 2303, LTO PERMIT, BUS. PERMIT and all license/TIN
// fields are mandatory upon creation. Restricted if no docs or details provided.
const TYPE_REQUIRED = {
  patient:     ['first_name', 'last_name', 'phone'],
  doctor:      ['first_name', 'last_name', 'phone'],
  hospital:    [
    'display_name',
    'phone',
    'tin',
    'license_owner',
    'lto_license_number',
    'lto_type',
    'license_issuance_date',
    'license_expiry_date'
  ],
  distributor: ['display_name', 'phone'],
};
const LACKABLE_BUSINESS = [
  ['email', 'Email'], ['tin', 'TIN'], ['license_owner', 'License Owner'], ['lto_license_number', 'LTO Number'],
  ['lto_type', 'LTO Type'], ['license_issuance_date', 'License Issuance Date'], ['license_expiry_date', 'License Expiry Date'],
];
const LACKABLE = { doctor: [['email', 'Email']], hospital: [['email', 'Email']], distributor: LACKABLE_BUSINESS };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Oct 10, 2026: "n/a", "none", "-" typed for a customer with no email counts as blank (the
// customer then goes to Management review) instead of being refused as "not an email".
const NO_EMAIL_RE = /^(n\/?a|n\.a\.?|none|nil|null|no|no e-?mail( address)?|wala|-+|\.+|x+)$/i;

// customer_sub_type sent to Zoho — 'individual' for Patient/Doctor, 'business' for Hospital/Distributor
const SUB_TYPE = { patient: 'individual', doctor: 'individual', hospital: 'business', distributor: 'business' };

/**
 * Sep 29, 2026: restricted to the four real customer types. PWD and "Not sure
 * yet" removed — the former is a discount programme, not a customer class;
 * the latter produced uncategorised records that broke downstream hospital
 * workflows. Every new customer must now be one of these four so the form can
 * enforce the right required fields.
 */
const CATEGORIES = [
  { value: 'patient',     label: 'Patient',             hint: 'Individual — first & last name required. Maps to Zoho Individual.' },
  { value: 'doctor',      label: 'Doctor',              hint: 'Individual — "Dr." salutation pre-filled; email and hospital name optional. Maps to Zoho Individual.' },
  { value: 'hospital',    label: 'Hospital',            hint: 'Business — BIR 2303, LTO PERMIT, BUS. PERMIT and all license/TIN details are mandatory upon creation.' },
  { value: 'distributor', label: 'Distributor',         hint: 'Business — all license fields required. Maps to Zoho Business.' },
];

const Field = ({ label, required, help, children }) => (
  <div>
    <label className="block text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-1">
      {label}
      {required && <span className="text-state-error ml-0.5">*</span>}
    </label>
    {children}
    {help && <p className="mt-1 text-[11px] text-ink-secondary">{help}</p>}
  </div>
);

const input =
  'w-full text-sm border border-slate-300 rounded-md px-3 py-2 focus:outline-none focus:ring-2 focus:ring-getmeds-blue focus:border-transparent';

const Section = ({ icon: Icon, title, children }) => (
  <div className="border-t border-slate-100 pt-4 mt-4 first:border-0 first:pt-0 first:mt-0">
    <p className="flex items-center gap-2 text-sm font-bold text-ink-primary mb-3">
      <Icon className="w-4 h-4 text-getmeds-blue" />
      {title}
    </p>
    {children}
  </div>
);

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

const FileField = ({ label, file, onChange, required, help = 'PDF or image (max 10MB)' }) => {
  const handleFile = (e) => {
    const selected = e.target.files?.[0];
    e.target.value = '';
    if (!selected) return;
    if (selected.size > MAX_FILE_BYTES) {
      toast.error(`${label}: File is ${(selected.size / (1024 * 1024)).toFixed(1)} MB (exceeds 10 MB limit)`);
      return;
    }
    if (selected.size === 0) {
      toast.error(`${label}: File is empty`);
      return;
    }
    const ext = selected.name.split('.').pop()?.toLowerCase();
    const validExt = ['pdf', 'jpg', 'jpeg', 'png', 'webp'].includes(ext);
    if (!validExt && !ALLOWED_MIME.includes(selected.type)) {
      toast.error(`${label}: Please upload a PDF or image (JPG, PNG)`);
      return;
    }
    onChange(selected);
  };

  return (
    <div>
      <label className="block text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-1">
        {label}{required && <span className="text-state-error ml-0.5">*</span>}
      </label>
      <label className="flex items-center gap-2 cursor-pointer">
        <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-dashed text-[12px] transition-colors ${
          file ? 'border-getmeds-blue bg-blue-50 text-getmeds-blue' : 'border-slate-300 bg-white text-ink-secondary hover:border-getmeds-blue hover:text-getmeds-blue'
        }`}>
          <FileText className="w-3.5 h-3.5 shrink-0" />
          {file ? <span className="font-medium truncate max-w-[140px]" title={file.name}>{file.name}</span> : <span>Choose file…</span>}
        </span>
        <input type="file" className="hidden" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={handleFile} />
        {file && (
          <button type="button" onClick={(e) => { e.preventDefault(); onChange(null); }} className="text-slate-400 hover:text-state-error" title="Remove file">
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </label>
      {help && !file && <p className="mt-1 text-[10px] text-ink-secondary">{help}</p>}
      {file && <p className="mt-1 text-[10px] text-emerald-600 font-medium">✓ {(file.size / 1024).toFixed(0)} KB attached</p>}
    </div>
  );
};

const NewCustomerModal = ({ initialName = '', onClose, onCreated }) => {
  const [form, setForm] = useState({
    display_name: initialName,
    first_name: '',
    last_name: '',
    salutation: '',
    company_name: '',
    email: '',
    phone: '',
    contact_number: '',
    license_owner: '',
    lto_license_number: '',
    lto_type: '',
    license_issuance_date: '',
    license_expiry_date: '',
    is_doctor: false,
    tin: '',
    follow_up_docs: false,
    category: 'patient',
    billing_address: { address: '', city: '', country: 'Philippines', phone: '' },
    shipping_address: { address: '', city: '', country: 'Philippines', phone: '' }
  });
  const [sameAsBilling, setSameAsBilling] = useState(true);
  const [ltoFile, setLtoFile] = useState(null);
  const [birFile, setBirFile] = useState(null);
  const [mayorsPermitFile, setMayorsPermitFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState('');
  const [duplicates, setDuplicates] = useState(null);
  // Sep 18, 2026: what the fuzzy pre-check found — null until checked, []
  // once checked clean. Kept separate from `duplicates` (the EXACT-match
  // 409) since these two panels mean different things: this one can be
  // dismissed, that one cannot.
  const [matches, setMatches] = useState(null);
  const hasHardMatch = (matches || []).some((m) => !m.overridable);
  // A blocking problem that no amount of retyping will fix — kept on screen
  // rather than shown as a toast that disappears while the rep is still
  // looking at a full form wondering what they got wrong.
  const [blocked, setBlocked] = useState(null);
  /**
   * What actually happened, kept on screen until acknowledged.
   *
   * Sep 11, 2026: this replaces a toast that said "created in Zoho" for BOTH
   * outcomes — including the one where the customer never reached Zoho at all.
   * A rep had no way to tell a finished customer from a held one, and the
   * message told them the wrong thing in the case where it mattered.
   */
  const [outcome, setOutcome] = useState(null);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  /**
   * Dec 9, 2026: scan an ID, business permit, BIR form or prescription. Fills only what is still
   * empty (never overwrites what was typed); a person's name is split into first / last name for a
   * patient or doctor. Customers already in Getmeds with that name or TIN are shown to pick instead.
   */
  const [scanMatches, setScanMatches] = useState([]);
  const fillFromScan = (fl) => {
    const name = String(val(fl, 'name') || '').trim();
    setForm((f) => {
      const next = { ...f };
      const empty = (k) => !String(next[k] || '').trim();
      if (name) {
        if (['patient', 'doctor'].includes(f.category)) {
          const parts = name.replace(/^dr\.?\s+/i, '').split(/\s+/);
          if (empty('first_name') && parts.length > 1) next.first_name = parts.slice(0, -1).join(' ');
          if (empty('last_name')) next.last_name = parts[parts.length - 1];
        } else if (empty('display_name')) next.display_name = name;
      }
      if (empty('tin') && val(fl, 'tin')) next.tin = val(fl, 'tin');
      if (empty('email') && val(fl, 'email')) next.email = val(fl, 'email');
      if (empty('phone') && val(fl, 'phone')) next.phone = val(fl, 'phone');
      if (val(fl, 'address') && !String(f.billing_address.address || '').trim()) next.billing_address = { ...f.billing_address, address: val(fl, 'address') };
      return next;
    });
    setScanMatches(val(fl, 'existing_customers') || []);
  };

  // Dec 4, 2026: unfinished entries kept in this browser for a few hours (hooks/useFormDraft.js).
  // The name fills below only derive fields from other fields, so restoring the whole form is stable.
  const customerDraft = useFormDraft('new-customer', { form, sameAsBilling }, {
    enabled: !outcome,
    note: 'Attached documents are not kept; add them again.',
    hasContent: (d) => {
      const f = d.form || {};
      return Boolean(f.first_name || f.last_name || f.email || f.phone || f.contact_number || f.tin || f.lto_license_number
        || f.company_name || f.billing_address?.address || f.shipping_address?.address);
    },
    onRestore: (d) => {
      if (d.form) setForm((cur) => ({ ...cur, ...d.form }));
      if (typeof d.sameAsBilling === 'boolean') setSameAsBilling(d.sameAsBilling);
    }
  });
  const setAddr = (which, k, v) =>
    setForm((f) => ({ ...f, [which]: { ...f[which], [k]: v } }));

  // Oct 8, 2026: quick-fill for mock testing. import.meta.env.DEV is true only under the
  // local `npm run dev` server; the production build (Vercel) drops this and the buttons.
  // A fresh name and phone each time, so the duplicate check does not trip on the last test.
  // Nov 11, 2026: sets mock test files for Hospital when complete is true, and clears when false.
  const devFill = (complete) => {
    const n = String(Date.now()).slice(-6);
    const phone = `+63917${n}${Math.floor(Math.random() * 10)}`;
    const cat = form.category;
    const business = cat === 'hospital' || cat === 'distributor';
    const name = business ? `Test ${cat === 'hospital' ? 'Hospital' : 'Distributor'} ${n}` : null;
    setForm((f) => ({
      ...f,
      first_name: business ? 'Juan' : 'Test',
      last_name: business ? 'Dela Cruz' : `${cat === 'doctor' ? 'Doctor' : 'Patient'} ${n}`,
      display_name: name || f.display_name,
      email: complete ? `test${n}@example.com` : '',
      phone,
      tin: business && complete ? `000-${n.slice(0, 3)}-${n.slice(3)}-000` : '',
      license_owner: business && complete ? 'Juan Dela Cruz' : '',
      lto_license_number: business && complete ? `LTO-TEST-${n}` : '',
      lto_type: business && complete ? (cat === 'hospital' ? 'Hospital' : 'Distributor') : '',
      license_issuance_date: business && complete ? '2026-01-01' : '',
      license_expiry_date: business && complete ? '2027-12-31' : '',
      billing_address: { ...f.billing_address, address: `${n} Test Street`, city: 'Manila' }
    }));
    if (complete && cat === 'hospital') {
      const dummyFile = (filename) => new File(['%PDF-1.4 dummy content'], filename, { type: 'application/pdf' });
      setBirFile(dummyFile(`BIR_2303_${n}.pdf`));
      setLtoFile(dummyFile(`LTO_PERMIT_${n}.pdf`));
      setMayorsPermitFile(dummyFile(`BUS_PERMIT_${n}.pdf`));
    } else if (!complete && cat === 'hospital') {
      setBirFile(null);
      setLtoFile(null);
      setMayorsPermitFile(null);
    }
  };

  // Auto-fill display_name / salutation / license_owner from name fields
  useEffect(() => {
    const cat = form.category;
    if (cat === 'patient') {
      const name = [form.first_name, form.last_name].filter(Boolean).join(' ');
      if (name) set('display_name', name);
    } else if (cat === 'doctor') {
      if (form.salutation !== 'Dr.') set('salutation', 'Dr.');
      const sal = form.salutation || 'Dr.';
      const parts = [sal, form.first_name, form.last_name].filter(Boolean);
      if (parts.length > 1) set('display_name', parts.join(' '));
      const fullName = [form.first_name, form.last_name].filter(Boolean).join(' ');
      if (fullName) set('license_owner', fullName);
    } else if (cat === 'hospital' || cat === 'distributor') {
      const fullName = [form.first_name, form.last_name].filter(Boolean).join(' ');
      if (fullName) set('license_owner', fullName);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.category, form.first_name, form.last_name, form.salutation]);

  // Business: company_name always mirrors display_name
  useEffect(() => {
    if (form.category === 'hospital' || form.category === 'distributor') {
      set('company_name', form.display_name);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.category, form.display_name]);

  const create = useMutation({
    mutationFn: (body) => client.post('/api/customers', body).then((r) => r.data),
    onSuccess: (res) => {
      customerDraft.clear(); // the customer exists (in Zoho, or held here); nothing left to bring back
      // Deliberately does NOT close the modal or claim Zoho. `held` is the
      // difference between "this customer exists in Zoho" and "this customer
      // exists here and is queued", and the rep has to be told which.
      setOutcome({
        held: !!res.data.held,
        lacking: res.data.lacking || [],
        customer: res.data.customer,
        message: res.data.message
      });
    },
    onError: (err) => {
      const e = err.response?.data?.error;
      if (e?.code === 'CUSTOMER_EXISTS') {
        // Not a failure. Show what already exists so it can be picked.
        setDuplicates(e.duplicates || []);
        return;
      }
      if (e?.code === 'ZOHO_SCOPE_MISSING') {
        // Nothing the rep can do. Say so plainly instead of letting them try
        // again five times.
        setBlocked(e.message);
        return;
      }
      toast.error(e?.message || 'Could not create this customer.');
    }
  });

  // Sep 18, 2026: the fuzzy pre-check. Read-only — nothing is created here,
  // win or lose. A failure here (network hiccup, whatever) must not itself
  // block creating a real customer, so its catch just proceeds to `create`
  // rather than showing an error — see submit() below.
  const checkMutation = useMutation({
    mutationFn: (body) => client.post('/api/customers/check-duplicates', body).then((r) => r.data)
  });

  const typeRequired = TYPE_REQUIRED[form.category] || ['display_name', 'phone'];
  const missing = typeRequired.filter((k) => !String(form[k] || '').trim());
  const displayNameOk = !!form.display_name.trim();
  const billingOk = !!form.billing_address.address.trim();
  const shippingOk = sameAsBilling || !!form.shipping_address.address.trim();
  const checking = checkMutation.isPending;

  // Nov 11, 2026: Hospital creation requires BIR 2303, LTO PERMIT, BUS. PERMIT and all license/TIN details.
  const isHospital = form.category === 'hospital';
  const hospitalDocsMissing = isHospital && (!birFile || !ltoFile || !mayorsPermitFile);
  const hospitalRestricted = isHospital && (hospitalDocsMissing || missing.length > 0);

  const canSubmit = missing.length === 0 && displayNameOk && billingOk && shippingOk && !hospitalRestricted && !create.isPending && !checking && !uploading;
  const emailRaw = String(form.email || '').trim();
  const emailTyped = NO_EMAIL_RE.test(emailRaw) ? '' : emailRaw;
  const emailBad = !!emailTyped && !EMAIL_RE.test(emailTyped);
  const lacking = (LACKABLE[form.category] || [])
    .filter(([k]) => (k === 'email' ? !EMAIL_RE.test(emailTyped) : !String(form[k] || '').trim()))
    .map(([, label]) => label);

  const doCreate = async () => {
    const phone = form.phone;
    try {
      const res = await create.mutateAsync({
        ...form,
        email: emailTyped,
        contact_number: phone, // Zoho cf_contact_number — always required in this org
        customer_sub_type: SUB_TYPE[form.category] || 'business',
        is_doctor: form.category === 'doctor',
        billing_address:  { ...form.billing_address,  phone: form.billing_address.phone  || phone },
        shipping_address: { ...form.shipping_address, phone: form.shipping_address.phone || phone },
        shipping_same_as_billing: sameAsBilling,
      });

      const customer = res.data?.customer;
      const customerId = customer?.id;

      // Upload documents if provided (mandatory for hospital, optional for distributor)
      const docsToUpload = [];
      if (birFile) docsToUpload.push({ file: birFile, label: 'BIR 2303' });
      if (ltoFile) docsToUpload.push({ file: ltoFile, label: 'LTO PERMIT' });
      if (mayorsPermitFile) docsToUpload.push({ file: mayorsPermitFile, label: 'BUS. PERMIT' });

      if (customerId && docsToUpload.length > 0) {
        setUploading(true);
        const uploadedList = [];
        for (const doc of docsToUpload) {
          setUploadStatus(`Uploading ${doc.label}...`);
          try {
            const fileName = `[${doc.label}] ${doc.file.name}`;
            const meta = {
              file_name: fileName,
              content_type: doc.file.type || 'application/pdf',
              file_size: doc.file.size || 1024,
            };
            const { data: step1 } = await client.post(`/api/customers/${customerId}/documents/upload-url`, meta);
            const { signedUrl, storagePath } = step1.data;
            const put = await fetch(signedUrl, {
              method: 'PUT',
              headers: { 'content-type': meta.content_type },
              body: doc.file,
            });
            if (!put.ok) throw new Error(`Upload of ${doc.label} failed (${put.status})`);
            await client.post(`/api/customers/${customerId}/documents`, {
              ...meta,
              storage_path: storagePath,
            });
            uploadedList.push(doc.label);
          } catch (uploadErr) {
            console.error(`Failed to upload ${doc.label}:`, uploadErr);
            toast.error(`Customer created, but failed to upload ${doc.label}: ${uploadErr.message}`);
          }
        }
        setUploading(false);
        setUploadStatus('');
        if (uploadedList.length > 0) {
          setOutcome((prev) => (prev ? { ...prev, uploadedDocs: uploadedList } : prev));
        }
      }
    } catch (_) {
      setUploading(false);
      setUploadStatus('');
    }
  };

  const submit = async (e) => {
    // Called from a click now rather than a form submission, but guarded so it
    // still behaves if it is ever wired to one again.
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (isHospital && hospitalRestricted) {
      if (hospitalDocsMissing) {
        const missingDocs = [];
        if (!birFile) missingDocs.push('BIR 2303');
        if (!ltoFile) missingDocs.push('LTO PERMIT');
        if (!mayorsPermitFile) missingDocs.push('BUS. PERMIT');
        toast.error(`Hospital creation restricted: ${missingDocs.join(', ')} required.`);
      } else {
        toast.error('Hospital creation restricted: All registration & license details are mandatory.');
      }
      return;
    }
    if (!canSubmit) return;
    setDuplicates(null);
    setBlocked(null);
    setMatches(null);

    try {
      const res = await checkMutation.mutateAsync({ ...form, shipping_same_as_billing: sameAsBilling });
      const found = res.data?.matches || [];
      if (found.length) {
        // Shown as a panel below, with its own actions — nothing is created
        // yet. See createAnyway() for the override, and the "already
        // exists" case above for why a hard match never gets one.
        setMatches(found);
        return;
      }
    } catch (_) {
      // The pre-check itself failing (not "it found nothing" — an actual
      // request failure) is not a reason to stop the rep from creating a
      // real customer. createCustomer's own exact-match check still runs
      // regardless, so nothing unsafe slips through either way.
    }
    doCreate();
  };

  // "None of these match — create it anyway." Only reachable when every
  // match shown is `overridable` (see hasHardMatch), so this always
  // succeeds against createCustomer's own exact-match check rather than
  // walking the rep into the same wall a moment later.
  const createAnyway = () => {
    setMatches(null);
    doCreate();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-3xl my-8">
        <div className="flex items-start justify-between px-5 py-4 border-b border-slate-200">
          <div>
            <h2 className="text-lg font-bold text-ink-primary">New Customer</h2>
            {!outcome && (
              <p className="text-xs text-ink-secondary mt-0.5">
                This creates the customer in <strong>Zoho</strong> straight away, and selects them
                for this order.
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} className="text-ink-secondary hover:text-ink-primary">
            <X className="w-5 h-5" />
          </button>
        </div>

        {!outcome && <DraftBanner draft={customerDraft} className="mx-5 mt-4" />}
        {!outcome && (
          <div className="mx-5 mt-4 space-y-2">
            <ScanToFill profile="customer" label="Scan ID / permit / Rx" hint="An ID, business permit, BIR form or prescription" onFields={fillFromScan} />
            {scanMatches.length > 0 && (
              <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                <p className="font-semibold">Already in Getmeds? Pick them from the search instead of adding a duplicate:</p>
                <ul className="list-disc ml-4">{scanMatches.map((c) => <li key={c.id}>{c.name}{c.category ? ` (${c.category})` : ''}{c.address ? ` · ${c.address}` : ''}</li>)}</ul>
              </div>
            )}
          </div>
        )}

        {blocked && (
          <div className="mx-5 mt-4 rounded-lg border border-state-error/40 bg-red-50 px-4 py-3">
            <p className="flex items-start gap-2 text-[13px] font-semibold text-red-900">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>Cannot create customers in Zoho yet</span>
            </p>
            <p className="mt-1 text-[12px] text-red-900/90">{blocked}</p>
            <p className="mt-1.5 text-[11px] text-red-900/70">
              Nothing was created. Retrying will not help — this needs an admin to change the
              Zoho connection.
            </p>
          </div>
        )}

        {/* The 409 answer: these already exist, so offer them instead. */}
        {duplicates && duplicates.length > 0 && (
          <div className="mx-5 mt-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3">
            <p className="flex items-center gap-2 text-[13px] font-semibold text-amber-900">
              <AlertTriangle className="w-4 h-4" />
              This customer already exists — select them instead of creating a second.
            </p>
            <div className="mt-2 space-y-1.5">
              {duplicates.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => onCreated(d)}
                  className="w-full text-left px-3 py-2 rounded-md bg-white border border-amber-200 hover:border-amber-400 text-[13px]"
                >
                  <span className="font-semibold text-ink-primary">{d.name}</span>
                  {d.contact_number && <span className="text-ink-secondary"> · {d.contact_number}</span>}
                  <span className="text-[11px] text-amber-800 ml-2">
                    matched on {d.matched_on === 'licence' ? 'LTO licence' : d.matched_on === 'name_and_licence' ? 'name and licence' : 'name'}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Sep 18, 2026: the fuzzy pre-check's answer. Shown instead of the
            409 panel above when nothing matched EXACTLY but something looks
            close — a typo, a shared phone, a matching TIN. Each match can be
            picked directly; "create anyway" only appears when nothing shown
            would hit createCustomer's own exact-match wall regardless. */}
        {matches && matches.length > 0 && (
          <div className="mx-5 mt-4 rounded-lg border border-orange-300 bg-orange-50/60 px-4 py-3">
            <p className="flex items-center gap-2 text-[13px] font-semibold text-orange-900">
              <Copy className="w-4 h-4 shrink-0" />
              This looks like a customer we may already have.
            </p>
            <p className="mt-0.5 text-[12px] text-orange-900/80">
              {hasHardMatch
                ? 'One of these is close enough that it needs picking — creating a new one with these exact details would be refused.'
                : 'Pick one below if it is the same business, or confirm this is different and create it anyway.'}
            </p>
            <div className="mt-2 space-y-1.5">
              {matches.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => onCreated(m)}
                  className="w-full text-left px-3 py-2 rounded-md bg-white border border-orange-200 hover:border-orange-400 text-[13px]"
                >
                  <span className="font-semibold text-ink-primary">{m.name}</span>
                  {m.contact_number && <span className="text-ink-secondary"> · {m.contact_number}</span>}
                  {m.order_count > 0 && (
                    <span className="text-ink-secondary"> · {m.order_count} order{m.order_count === 1 ? '' : 's'}</span>
                  )}
                  {m.is_active === 0 && <span className="ml-2 text-[10px] font-bold uppercase text-slate-500">inactive</span>}
                  <span className="block mt-1 flex flex-wrap gap-1">
                    {m.matched.map((reason) => (
                      <span
                        key={reason}
                        className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-orange-100 text-orange-800 border border-orange-200"
                      >
                        {MATCH_LABEL[reason] || reason}
                      </span>
                    ))}
                  </span>
                </button>
              ))}
            </div>
            <div className="mt-3 flex justify-end">
              {hasHardMatch ? (
                <p className="text-[11px] text-orange-900/70">
                  Not the right one? Ask an admin — this needs a real difference in name or licence to create separately.
                </p>
              ) : (
                <button
                  type="button"
                  onClick={createAnyway}
                  disabled={create.isPending}
                  className="px-3 py-1.5 rounded-md border border-orange-300 bg-white text-[12px] font-semibold text-orange-900 hover:border-orange-400 disabled:opacity-60"
                >
                  None of these — different customer, create anyway
                </button>
              )}
            </div>
          </div>
        )}

        {outcome ? (
          <div className="px-5 py-6">
            {outcome.held ? (
              <>
                <p className="flex items-center gap-2 text-base font-bold text-amber-900">
                  <CloudOff className="w-5 h-5" />
                  Saved — but not in Zoho yet
                </p>
                <p className="mt-2 text-[13px] text-ink-primary">
                  <strong>{outcome.customer.name}</strong> is saved in GetMeds and selected for this
                  order.{' '}
                  {outcome.lacking?.length
                    ? <>Details are missing ({outcome.lacking.join(', ')}), so Management will review the customer before it goes to Zoho.</>
                    : <>Zoho could not be reached, so the customer has been queued and an admin will push them through.</>}
                </p>

                <ul className="mt-3 space-y-1.5 text-[12px] text-ink-secondary">
                  <li>• You can finish this order, submit it, and have it approved as normal.</li>
                  <li>
                    • The order cannot become a Zoho Sales Order until the customer reaches Zoho —
                    it will go through automatically once they do.
                  </li>
                  <li>• Nothing is lost. Nothing needs re-typing.</li>
                </ul>

                {outcome.message && (
                  <p className="mt-3 text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
                    {outcome.message}
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="flex items-center gap-2 text-base font-bold text-pharmacy-green">
                  <CheckCircle2 className="w-5 h-5" />
                  Created in Zoho
                </p>
                <p className="mt-2 text-[13px] text-ink-primary">
                  <strong>{outcome.customer.name}</strong> now exists in Zoho and is selected for
                  this order.
                </p>
                {/* The contact id is the proof. Without it "created in Zoho" is
                    just a sentence the app decided to print. */}
                {outcome.customer.zoho_contact_id && (
                  <p className="mt-2 text-[11px] text-ink-secondary">
                    Zoho contact ID:{' '}
                    <code className="bg-surface border border-slate-200 rounded px-1 py-0.5">
                      {outcome.customer.zoho_contact_id}
                    </code>
                  </p>
                )}
              </>
            )}

            {outcome.uploadedDocs?.length > 0 && (
              <div className="mt-3 p-2.5 rounded-md bg-blue-50 border border-blue-200 text-[12px] text-blue-900 flex items-center gap-2">
                <FileText className="w-4 h-4 text-getmeds-blue shrink-0" />
                <span>
                  <strong>Documents attached:</strong> {outcome.uploadedDocs.join(', ')}
                </span>
              </div>
            )}

            <div className="flex justify-end mt-6">
              <button
                type="button"
                onClick={() => onCreated(outcome.customer)}
                className="px-4 py-2 rounded-md bg-getmeds-blue text-white text-sm font-semibold"
              >
                Continue with this customer
              </button>
            </div>
          </div>
        ) : (
        <div className="px-5 py-4">
          {/* A DIV, not a form.
              Sep 11, 2026: this modal renders inside OrderForm's own form, and
              nested forms are invalid HTML. */}

          {/* ── Customer Type ─────────────────────────────────────────────── */}
          <Section icon={Building2} title="Customer Type">
            <div className="flex flex-wrap gap-2">
              {CATEGORIES.map((c) => (
                <button
                  key={c.value}
                  type="button"
                  onClick={() => set('category', c.value)}
                  className={`px-3 py-1.5 rounded-md border text-sm font-medium ${
                    form.category === c.value
                      ? 'bg-getmeds-blue text-white border-getmeds-blue'
                      : 'bg-white text-ink-primary border-slate-300 hover:border-slate-400'
                  }`}
                >
                  {c.label}
                </button>
              ))}
              {import.meta.env.DEV && (
                <span className="ml-auto flex items-center gap-1.5 rounded-md border border-dashed border-purple-300 bg-purple-50 px-2 py-1">
                  <span className="text-[10px] font-bold uppercase text-purple-700">Test fill</span>
                  <button type="button" onClick={() => devFill(true)} className="px-2 py-0.5 rounded bg-white border border-purple-300 text-[11px] font-semibold text-purple-800 hover:bg-purple-100">
                    Complete
                  </button>
                  <button type="button" onClick={() => devFill(false)} className="px-2 py-0.5 rounded bg-white border border-purple-300 text-[11px] font-semibold text-purple-800 hover:bg-purple-100">
                    Missing email/TIN/LTO
                  </button>
                </span>
              )}
            </div>
            {CATEGORIES.find((c) => c.value === form.category)?.hint && (
              <p className="mt-2 text-[11px] text-ink-secondary">
                {CATEGORIES.find((c) => c.value === form.category).hint}
              </p>
            )}
          </Section>

          {/* ── Patient ────────────────────────────────────────────────────── */}
          {form.category === 'patient' && (
            <Section icon={Building2} title="Patient Details">
              <div className="grid grid-cols-3 gap-3">
                <Field label="Salutation">
                  <input className={input} placeholder="e.g. Mr., Ms." value={form.salutation} onChange={(e) => set('salutation', e.target.value)} />
                </Field>
                <Field label="First Name" required>
                  <input autoFocus className={input} value={form.first_name} onChange={(e) => set('first_name', e.target.value)} />
                </Field>
                <Field label="Last Name" required>
                  <input className={input} value={form.last_name} onChange={(e) => set('last_name', e.target.value)} />
                </Field>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-3">
                <Field label="Display Name" required help="Auto-filled from name. Edit if needed.">
                  <input className={input} value={form.display_name} onChange={(e) => set('display_name', e.target.value)} />
                </Field>
                <Field label="Email Address">
                  <input type="email" className={input} value={form.email} onChange={(e) => set('email', e.target.value)} />
                </Field>
                <Field label="Phone Number" required>
                  <input className={input} placeholder="+63…" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
                </Field>
              </div>
              <div className="mt-3 max-w-xs">
                <Field label="TIN">
                  <input className={input} value={form.tin} onChange={(e) => set('tin', e.target.value)} />
                </Field>
              </div>
            </Section>
          )}

          {/* ── Doctor ─────────────────────────────────────────────────────── */}
          {form.category === 'doctor' && (
            <Section icon={Building2} title="Doctor Details">
              <div className="grid grid-cols-3 gap-3">
                <Field label="Salutation" help="Auto-set to Dr.">
                  <input className={input} value={form.salutation} onChange={(e) => set('salutation', e.target.value)} />
                </Field>
                <Field label="First Name" required>
                  <input autoFocus className={input} value={form.first_name} onChange={(e) => set('first_name', e.target.value)} />
                </Field>
                <Field label="Last Name" required>
                  <input className={input} value={form.last_name} onChange={(e) => set('last_name', e.target.value)} />
                </Field>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
                <Field label="Display Name" required help="Auto-filled as 'Dr. First Last'. Edit if needed.">
                  <input className={input} value={form.display_name} onChange={(e) => set('display_name', e.target.value)} />
                </Field>
                <Field label="Hospital / Clinic Name">
                  <input className={input} placeholder="Hospital Name" value={form.company_name} onChange={(e) => set('company_name', e.target.value)} />
                </Field>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
                <Field label="Email Address" help="Leave blank if they have none: Management reviews the customer before it goes to Zoho.">
                  <input type="email" className={input} value={form.email} onChange={(e) => set('email', e.target.value)} />
                </Field>
                <Field label="Phone Number" required>
                  <input className={input} placeholder="+63…" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
                </Field>
              </div>
              <div className="mt-4 border-t border-slate-100 pt-3">
                <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">Additional Info</p>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <Field label="TIN">
                    <input className={input} value={form.tin} onChange={(e) => set('tin', e.target.value)} />
                  </Field>
                  <Field label="License Owner" help="Auto-filled from name. Edit if needed.">
                    <input className={input} value={form.license_owner} onChange={(e) => set('license_owner', e.target.value)} />
                  </Field>
                  <Field label="LTO Number" help="Unique in Zoho.">
                    <input className={input} value={form.lto_license_number} onChange={(e) => set('lto_license_number', e.target.value)} />
                  </Field>
                  <Field label="LTO Type">
                    <input className={input} value={form.lto_type} onChange={(e) => set('lto_type', e.target.value)} />
                  </Field>
                </div>
              </div>
            </Section>
          )}

          {/* ── Hospital / Distributor ──────────────────────────────────────── */}
          {(form.category === 'hospital' || form.category === 'distributor') && (
            <Section icon={Building2} title={form.category === 'hospital' ? 'Hospital Details' : 'Distributor Details'}>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <Field label="Display Name" required help="The name this customer is filed under in Zoho.">
                  <input autoFocus className={input} value={form.display_name} onChange={(e) => set('display_name', e.target.value)} />
                </Field>
                <Field label="Company Name" help="Auto-filled from Display Name.">
                  <input className={`${input} bg-slate-50 text-ink-secondary`} readOnly value={form.company_name} />
                </Field>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
                <Field label="Email Address" help="Leave blank if they have none: Management reviews the customer before it goes to Zoho.">
                  <input type="email" className={input} value={form.email} onChange={(e) => set('email', e.target.value)} />
                </Field>
                <Field label="Phone Number" required>
                  <input className={input} placeholder="+63…" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
                </Field>
              </div>

              {/* Primary Contact — optional for business types */}
              <div className="mt-4 border-t border-slate-100 pt-3">
                <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">Primary Contact <span className="font-normal normal-case">(optional)</span></p>
                <div className="grid grid-cols-3 gap-3">
                  <Field label="Salutation">
                    <input className={input} placeholder="e.g. Dr., Ms." value={form.salutation} onChange={(e) => set('salutation', e.target.value)} />
                  </Field>
                  <Field label="First Name">
                    <input className={input} value={form.first_name} onChange={(e) => set('first_name', e.target.value)} />
                  </Field>
                  <Field label="Last Name">
                    <input className={input} value={form.last_name} onChange={(e) => set('last_name', e.target.value)} />
                  </Field>
                </div>
              </div>

              {/* Registration & License Details */}
              <div className="mt-4 border-t border-slate-100 pt-3">
                <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">
                  {isHospital ? (
                    <span className="flex items-center gap-1.5 text-ink-primary font-bold">
                      <span>Mandatory Hospital Registration & License Details</span>
                      <span className="text-state-error text-xs font-semibold">*</span>
                    </span>
                  ) : (
                    <span>
                      Additional Info <span className="font-normal normal-case">(fill in all you have — anything missing is reviewed by Management before Zoho)</span>
                    </span>
                  )}
                </p>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <Field label="TIN" required={isHospital}>
                    <input className={input} value={form.tin} onChange={(e) => set('tin', e.target.value)} />
                  </Field>
                  <Field label="License Owner" required={isHospital} help="Auto-filled from contact name. Edit if needed.">
                    <input className={input} value={form.license_owner} onChange={(e) => set('license_owner', e.target.value)} />
                  </Field>
                  <Field label="LTO Number" required={isHospital} help="Unique in Zoho.">
                    <input className={input} value={form.lto_license_number} onChange={(e) => set('lto_license_number', e.target.value)} />
                  </Field>
                  <Field label="LTO Type" required={isHospital}>
                    <input className={input} value={form.lto_type} onChange={(e) => set('lto_type', e.target.value)} />
                  </Field>
                  <Field label="License Issuance Date" required={isHospital}>
                    <input type="date" className={input} value={form.license_issuance_date} onChange={(e) => set('license_issuance_date', e.target.value)} />
                  </Field>
                  <Field label="License Expiry Date" required={isHospital}>
                    <input type="date" className={input} value={form.license_expiry_date} onChange={(e) => set('license_expiry_date', e.target.value)} />
                  </Field>
                </div>

                {/* Document uploads */}
                <div className="mt-4 border-t border-slate-100 pt-3">
                  <p className="text-xs font-semibold text-ink-secondary uppercase tracking-wide mb-2">
                    {isHospital ? (
                      <span className="flex items-center gap-1.5 text-ink-primary font-bold">
                        <span>Mandatory Documents</span>
                        <span className="text-state-error text-xs font-semibold">(All 3 required for Hospital)</span>
                      </span>
                    ) : (
                      'Please Upload'
                    )}
                  </p>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <FileField label="BIR 2303" file={birFile} onChange={setBirFile} required={isHospital} />
                    <FileField label="LTO PERMIT" file={ltoFile} onChange={setLtoFile} required={isHospital} />
                    <FileField label="BUS. PERMIT" file={mayorsPermitFile} onChange={setMayorsPermitFile} required={isHospital} />
                  </div>

                  {/* Follow-up checkbox — only for distributor, NEVER for hospital */}
                  {!isHospital && (!ltoFile || !birFile || !mayorsPermitFile) && (
                    <label className="inline-flex items-start gap-2 mt-3 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={form.follow_up_docs}
                        onChange={(e) => set('follow_up_docs', e.target.checked)}
                        className="mt-0.5 rounded text-getmeds-blue focus:ring-getmeds-blue"
                      />
                      <span className="text-[12px] text-ink-secondary">
                        I'll follow up on the missing documents — <span className="text-amber-700">submit anyway</span>
                      </span>
                    </label>
                  )}

                  {/* Restriction banner for Hospital when missing docs or details */}
                  {isHospital && hospitalRestricted && (
                    <div className="mt-3 p-3 rounded-lg border border-red-300 bg-red-50 text-[12px] text-red-900">
                      <div className="flex items-center gap-2 font-semibold text-red-800 mb-1">
                        <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                        Hospital Creation Restricted
                      </div>
                      <p className="text-red-700">
                        BIR 2303, LTO PERMIT, BUS. PERMIT documents and all registration/license details (TIN, LTO Number, LTO Type, License Owner, Issuance & Expiry Dates) are mandatory upon creation of a new Hospital.
                      </p>
                      {hospitalDocsMissing && (
                        <ul className="mt-1.5 list-disc list-inside text-red-700 space-y-0.5 text-[11px]">
                          {!birFile && <li>Missing document: <strong>BIR 2303</strong></li>}
                          {!ltoFile && <li>Missing document: <strong>LTO PERMIT</strong></li>}
                          {!mayorsPermitFile && <li>Missing document: <strong>BUS. PERMIT</strong></li>}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </Section>
          )}

          {/* ── Address (all types) ─────────────────────────────────────────── */}
          <Section icon={MapPin} title="Address">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <Field label="Street Address" required>
                <input className={input} value={form.billing_address.address} onChange={(e) => setAddr('billing_address', 'address', e.target.value)} />
              </Field>
              <Field label="City">
                <input className={input} value={form.billing_address.city} onChange={(e) => setAddr('billing_address', 'city', e.target.value)} />
              </Field>
              <Field label="Country / Region">
                <input className={input} value={form.billing_address.country} onChange={(e) => setAddr('billing_address', 'country', e.target.value)} />
              </Field>
            </div>
          </Section>

          {/* ── Shipping Address (all types) ────────────────────────────────── */}
          <Section icon={MapPin} title="Shipping Address">
            <label className="inline-flex items-center gap-2 text-sm text-ink-primary mb-3 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={sameAsBilling}
                onChange={(e) => setSameAsBilling(e.target.checked)}
                className="rounded text-getmeds-blue focus:ring-getmeds-blue"
              />
              Same as Address
            </label>
            {!sameAsBilling && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <Field label="Street Address" required>
                  <input className={input} value={form.shipping_address.address} onChange={(e) => setAddr('shipping_address', 'address', e.target.value)} />
                </Field>
                <Field label="City">
                  <input className={input} value={form.shipping_address.city} onChange={(e) => setAddr('shipping_address', 'city', e.target.value)} />
                </Field>
                <Field label="Country / Region">
                  <input className={input} value={form.shipping_address.country} onChange={(e) => setAddr('shipping_address', 'country', e.target.value)} />
                </Field>
              </div>
            )}
          </Section>

          {emailBad && (
            <p className="mt-4 text-[12px] text-red-800 bg-red-50 border border-red-200 rounded px-3 py-2">
              "{emailTyped}" is not an email address. Type the customer's real email, or leave it blank if they have none.
            </p>
          )}
          {isHospital && hospitalRestricted && (
            <p className="mt-4 text-[12px] text-red-800 bg-red-50 border border-red-200 rounded px-3 py-2">
              <strong>Hospital creation restricted:</strong> Provide all mandatory documents (BIR 2303, LTO PERMIT, BUS. PERMIT) and license details to create this hospital.
            </p>
          )}
          {!isHospital && lacking.length > 0 && !emailBad && (
            <p className="mt-4 text-[12px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-3 py-2">
              <strong>Missing: {lacking.join(', ')}.</strong> You can still create this customer and raise the order,
              but it goes to Management for review before it reaches Zoho. Fill in what you have.
            </p>
          )}

          {/* ── Footer ─────────────────────────────────────────────────────── */}
          <div className="flex items-center justify-between gap-3 border-t border-slate-200 pt-4 mt-5">
            <p className="text-[11px] text-ink-secondary">
              {SUB_TYPE[form.category] === 'individual'
                ? <>Created as an <strong>Individual</strong> in Zoho.</>
                : <>Created as a <strong>Business</strong> in Zoho.</>}
            </p>
            <div className="flex items-center gap-2">
              <button type="button" onClick={onClose} className="px-4 py-2 text-sm font-semibold text-ink-secondary hover:text-ink-primary">
                Cancel
              </button>
              <button
                type="button"
                onClick={submit}
                disabled={!canSubmit || emailBad}
                className="px-4 py-2 rounded-md bg-getmeds-blue text-white text-sm font-semibold inline-flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {create.isPending || uploading ? (
                  <><Loader2 className="w-4 h-4 animate-spin" />{uploadStatus || 'Creating in Zoho…'}</>
                ) : checking ? (
                  <><Loader2 className="w-4 h-4 animate-spin" />Checking for duplicates…</>
                ) : (
                  <><UserCheck className="w-4 h-4" />Create customer</>
                )}
              </button>
            </div>
          </div>
        </div>
        )}
      </div>
    </div>
  );
};

export default NewCustomerModal;
