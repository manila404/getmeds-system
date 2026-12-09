import React, { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { ScanLine, Loader2, CheckCircle2, AlertTriangle, X } from 'lucide-react';
import client from '../../api/client';

/**
 * Scan to fill (Dec 9, 2026): one button for any form. The person picks a photo, screenshot or PDF
 * (on a phone: the camera); it is read by the shared Bishnoi OCR service through our backend
 * (/api/ocr), and `onFields(fields, file)` fills the form. Everything stays editable; fields read
 * with low confidence are named so the person checks them. Hidden when scanning is not set up.
 *
 *   <ScanToFill profile="receipt" label="Scan receipt" onFields={(f, file) => ...} />
 *
 * profile: receipt | payment_proof | customer | order (backend services/ocrService.js)
 * fields:  { name: { value, confidence, source } }
 *
 * Helpers for forms:
 *   val(fields, 'total_amount')          the value or ''
 *   unsure(fields, ['vendor', 'date'])   names of those read with low confidence
 */
export const val = (fields, k) => (fields && fields[k] && fields[k].value != null ? fields[k].value : '');
export const unsure = (fields, keys) => keys.filter((k) => fields && fields[k] && fields[k].confidence < 0.6);

const LABELS = {
  total_amount: 'amount', vat_amount: 'VAT', receipt_number: 'OR / invoice no.', tin: 'TIN', date: 'date', vendor: 'store',
  amount: 'amount', reference_number: 'reference no.', bank: 'bank', sender: 'sender', recipient: 'recipient',
  name: 'name', address: 'address', phone: 'phone', email: 'email', id_number: 'ID no.', birth_date: 'birth date',
  po_number: 'PO no.', customer: 'customer', items: 'items'
};
export const fieldLabel = (k) => LABELS[k] || k.replace(/_/g, ' ');

export const useScanEnabled = () => useQuery({
  queryKey: ['ocr-status'],
  queryFn: () => client.get('/api/ocr/status').then((r) => Boolean(r.data?.data?.enabled)).catch(() => false),
  staleTime: 10 * 60_000
});

/** Read one file; resolves its fields ({} when nothing readable), throws with a plain message. */
export async function scanFile(profile, file) {
  let { data } = await client.post(`/api/ocr/scan?profile=${encodeURIComponent(profile)}`, file, {
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name || 'scan') },
    timeout: 90_000
  });
  let job = data.data;
  const until = Date.now() + 90_000;
  while (job.status !== 'done' && job.status !== 'failed' && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1500));
    ({ data } = await client.get(`/api/ocr/scan/${job.id}`));
    job = data.data;
  }
  if (job.status !== 'done') throw new Error(job.error || 'The document took too long to read. Type the details in, or try a clearer photo.');
  return job.fields || {};
}

const ScanToFill = ({ profile, onFields, label = 'Scan to fill', hint = 'Photo, screenshot or PDF', disabled = false, className = '' }) => {
  const enabled = useScanEnabled();
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null); // { ok, text }

  if (!enabled.data) return null;

  const read = async (file) => {
    if (!file) return;
    setBusy(true);
    setNote(null);
    try {
      const fields = await scanFile(profile, file);
      const found = Object.keys(fields).filter((k) => k !== 'existing_customers');
      if (!found.length) {
        setNote({ ok: false, text: 'Nothing readable was found. Try a sharper, straight-on photo, or type the details in.' });
      } else {
        onFields(fields, file);
        const check = unsure(fields, found).map(fieldLabel);
        setNote({ ok: true, text: `Filled from the scan: ${found.map(fieldLabel).join(', ')}.${check.length ? ` Please check: ${check.join(', ')}.` : ' Check them before saving.'}` });
      }
    } catch (err) {
      const msg = err?.response?.data?.error?.message || err.message || 'Could not read the document.';
      setNote({ ok: false, text: msg });
      toast.error(msg);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <div className={`space-y-1 ${className}`}>
      <input ref={input} type="file" accept="image/*,application/pdf" className="hidden" onChange={(e) => read(e.target.files?.[0])} />
      <button type="button" disabled={disabled || busy} onClick={() => input.current?.click()}
        className="inline-flex items-center gap-1.5 rounded-md border border-getmeds-blue/40 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-getmeds-blue hover:bg-sky-100 disabled:opacity-50"
        title={`${hint}. The details are filled in for you to check and edit.`}>
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ScanLine className="w-3.5 h-3.5" />}
        {busy ? 'Reading…' : label}
      </button>
      {note && (
        <p className={`flex items-start gap-1.5 text-[11px] ${note.ok ? 'text-emerald-800' : 'text-amber-800'}`} role="status">
          {note.ok ? <CheckCircle2 className="w-3.5 h-3.5 mt-px shrink-0" /> : <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" />}
          <span>{note.text}</span>
          <button type="button" onClick={() => setNote(null)} aria-label="Dismiss" className="ml-auto shrink-0 rounded p-0.5 hover:bg-black/5"><X className="w-3 h-3" /></button>
        </p>
      )}
    </div>
  );
};

export default ScanToFill;
