import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import client from '../../api/client';

/**
 * Marketing Activities (Dec 3, 2026): shared helpers for the MA pages.
 * Backend: getmeds-backend/src/services/marketingActivityService.js.
 */

export const peso = (n) => `₱${(Number(n) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Dec 3, 2026: how many Marketing Activities wait on my decision now (menu badge, list tab).
 * Refreshed every minute and when the window gets focus; 0 while the feature is off.
 */
/**
 * Dec 4, 2026: keeps Marketing screens live. Asks the server for a short fingerprint every few seconds
 * (and when the tab is shown again); when it changes, the list, the open MKTG and the waiting badge are
 * reloaded. Nothing is reloaded while nothing changes, and it pauses while the tab is hidden.
 */
export function useMarketingLive(intervalMs = 5000) {
  const qc = useQueryClient();
  const last = useRef(null);
  const { data } = useQuery({
    queryKey: ['marketing-stamp'],
    queryFn: () => client.get('/api/marketing/stamp').then((r) => r.data?.data?.stamp || null),
    refetchInterval: intervalMs,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 0
  });
  useEffect(() => {
    if (!data) return;
    if (last.current && last.current !== data) {
      qc.invalidateQueries({ queryKey: ['marketing'] });
      qc.invalidateQueries({ queryKey: ['marketing-detail'] });
      qc.invalidateQueries({ queryKey: ['marketing-waiting-count'] });
    }
    last.current = data;
  }, [data, qc]);
}

export const useMarketingWaitingCount = (enabled = true) => useQuery({
  queryKey: ['marketing-waiting-count'],
  queryFn: () => client.get('/api/marketing/waiting-count').then((r) => Number(r.data?.data?.count) || 0),
  enabled: enabled && import.meta.env.VITE_MARKETING_ACTIVITIES === 'true',
  refetchInterval: 60_000,
  staleTime: 30_000
});

export const errText = (err, fallback) => err?.response?.data?.error?.message || err?.message || fallback;

export const STATUS = {
  pending_approval: ['Waiting for approval', 'bg-amber-50 text-amber-900 border-amber-200'],
  returned: ['Returned for revision', 'bg-orange-50 text-orange-900 border-orange-300'],
  rejected: ['Rejected', 'bg-red-50 text-red-900 border-red-200'],
  withdrawn: ['Withdrawn', 'bg-slate-100 text-slate-700 border-slate-300'],
  for_finance: ['Approved · with Finance', 'bg-sky-50 text-sky-900 border-sky-200'],
  advance_posted: ['Released · liquidation open', 'bg-violet-50 text-violet-900 border-violet-200'],
  liquidation_submitted: ['Liquidation with Finance', 'bg-indigo-50 text-indigo-900 border-indigo-200'],
  closed: ['Closed', 'bg-emerald-50 text-emerald-900 border-emerald-200'],
  // Dec 4, 2026: a sponsorship paid straight to the sponsored party, waiting for their receipt
  awaiting_receipt: ['Paid · receipt to follow', 'bg-teal-50 text-teal-900 border-teal-200']
};

/** Dec 4, 2026: what the fund is for (backend constants REQUEST_TYPES). */
export const REQUEST_TYPE_LABEL = { cash_advance: 'Cash advance', reimbursement: 'Reimbursement', sponsorship: 'Sponsorship' };

export const STEP_STATUS = {
  waiting: ['Waiting', 'text-slate-500'],
  pending: ['Email sent · waiting for decision', 'text-amber-700'],
  approved: ['Approved', 'text-emerald-700'],
  returned: ['Returned for revision', 'text-amber-700'],
  rejected: ['Rejected', 'text-red-700'],
  skipped: ['Skipped', 'text-slate-500'],
  cancelled: ['Not needed', 'text-slate-400']
};

export const StatusPill = ({ status }) => {
  const [label, cls] = STATUS[status] || [status, 'bg-slate-100 text-slate-700 border-slate-300'];
  return <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${cls}`}>{label}</span>;
};

export const fmtDate = (s) => {
  if (!s) return '';
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' });
};
export const fmtDateTime = (s) => (s ? new Date(s).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' }) : '');

export const ALLOWED_TYPES = [
  'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
];
export const MAX_BYTES = 15 * 1024 * 1024;

export function checkFiles(files) {
  const ok = [];
  const problems = [];
  for (const f of files) {
    if (!ALLOWED_TYPES.includes(f.type)) problems.push(`${f.name}: not a supported type (PDF, image, Word or Excel).`);
    else if (f.size > MAX_BYTES) problems.push(`${f.name}: over the 15 MB limit.`);
    else if (!f.size) problems.push(`${f.name}: empty file.`);
    else ok.push(f);
  }
  return { ok, problems };
}

/** Upload one file: signed URL → straight to storage → record it. Same handshake as customer documents. */
export async function uploadMaFile(maId, kind, file) {
  const meta = { kind, file_name: file.name, content_type: file.type, file_size: file.size };
  const { data: step1 } = await client.post(`/api/marketing/${maId}/files/upload-url`, meta);
  const { signedUrl, storagePath } = step1.data;
  const put = await fetch(signedUrl, { method: 'PUT', headers: { 'content-type': file.type }, body: file });
  if (!put.ok) throw new Error(`Upload of ${file.name} failed (${put.status}).`);
  const { data } = await client.post(`/api/marketing/${maId}/files`, { ...meta, storage_path: storagePath });
  return data.data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The MKTG request form, printable (the 2MG "Marketing Activity (MA) Request Form" layout), in a new window. */
export function printMaForm({ ma, steps, romi }) {
  const w = window.open('', '_blank');
  if (!w) return;
  const parts = (ma.particulars || []).map((p, i) => `<tr><td>${i + 1}</td><td>${esc(p.description)}</td><td class="r">${p.qty}</td><td class="r">${peso(p.price)}</td><td class="r">${peso(p.qty * p.price)}</td></tr>`).join('');
  const roi = (ma.roi_items || []).map((r) => `<tr><td>${esc(r.product)}</td><td class="r">${r.price != null ? peso(r.price) : ''}</td><td class="r">${Number(r.discount_pct) ? `${esc(r.discount_pct)}%` : ''}</td><td class="r">${r.qty ?? ''}</td></tr>`).join('');
  // Dec 4, 2026: the ROMI as the server worked it out for this viewer (services/romi.js).
  const pr = romi?.projected;
  const num2 = (v) => (v == null ? 'N/A' : Number(v).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const romiCell = !pr ? '' : pr.visibility === 'basic' ? 'Shown to Finance and approvers' : pr.status === 'ok' ? `${num2(pr.romi_pct)}%` : pr.status === 'na' ? 'N/A' : 'Incomplete';
  const sig = (steps || []).filter((s) => s.status !== 'cancelled').map((s) => `
    <div class="sig"><div class="line">${s.status === 'approved' ? `Approved ${s.decided_via === 'app' ? 'in Getmeds' : 'by email'} · ${esc(fmtDateTime(s.decided_at))}` : esc((STEP_STATUS[s.status] || [s.status])[0])}</div>
    <b>${esc(s.approver_name || '—')}</b><br><span>${esc(s.label)}</span></div>`).join('');
  w.document.write(`<!doctype html><html><head><title>${esc(ma.number)}</title><style>
    body{font-family:Arial,sans-serif;font-size:12px;color:#111;margin:28px}
    h1{font-size:16px;text-align:center;margin:0} h2{font-size:12px;background:#e5e7eb;padding:4px 6px;margin:14px 0 6px}
    .sub{text-align:center;margin:2px 0 14px} table{width:100%;border-collapse:collapse} td,th{border:1px solid #9ca3af;padding:4px 6px;vertical-align:top}
    th{background:#f3f4f6;text-align:left} .r{text-align:right} .k{width:32%;background:#f9fafb}
    .sigs{display:flex;flex-wrap:wrap;gap:18px;margin-top:20px} .sig{width:30%} .sig .line{border-bottom:1px solid #111;height:28px;font-size:10px;color:#047857}
  </style></head><body>
    <h1>MARKETING ACTIVITY (MA) REQUEST FORM</h1><div class="sub">FORM ${esc(ma.number)}</div>
    <table><tr><td class="k">Date of filing</td><td>${esc(fmtDateTime(ma.created_at))}</td></tr></table>
    <h2>DATA OF THE REQUESTING PERSONNEL &amp; DEPARTMENT</h2>
    <table><tr><td class="k">Department</td><td>${esc(ma.department)}${ma.area ? ` · Area: ${esc(ma.area)}` : ''}</td></tr>
    <tr><td class="k">Name of the requesting personnel</td><td>${esc(ma.requester?.name)}</td></tr>
    <tr><td class="k">Date needed</td><td>${esc(fmtDate(ma.date_needed))}</td></tr></table>
    <h2>OVERVIEW OF THE MARKETING ACTIVITY</h2>
    <table><tr><td class="k">Title</td><td>${esc(ma.title)}</td></tr>
    <tr><td class="k">Type of activity</td><td>${esc((ma.activity_types || []).join(', '))}</td></tr>
    <tr><td class="k">Personnel in-charge</td><td>${esc(ma.personnel_in_charge)}</td></tr>
    <tr><td class="k">Personnel included</td><td>${esc(ma.personnel_included)}</td></tr>
    ${(ma.target_customers || []).length
    ? `<tr><td class="k">Target clients</td><td>${ma.target_customers.map((t) => `${esc(t.name)}${t.category ? ` (${esc(t.category)})` : ''}${t.target_amount ? ` · ${esc(peso(t.target_amount))} by ${esc(fmtDate(t.commitment_date))}` : ''}`).join('<br>')}</td></tr>`
    : `<tr><td class="k">Target client / group</td><td>${esc(ma.target_client)}</td></tr>`}
    <tr><td class="k">Purpose</td><td>${esc(ma.purpose)}</td></tr>
    <tr><td class="k">Description</td><td>${esc(ma.description)}</td></tr>
    <tr><td class="k">Start / end date</td><td>${esc(fmtDate(ma.start_date))} to ${esc(fmtDate(ma.end_date))}</td></tr>
    <tr><td class="k">Target location</td><td>${esc(ma.target_location)}</td></tr>
    <tr><td class="k">Target no. of attendees</td><td>${esc(ma.target_attendees)}</td></tr></table>
    <h2>PARTICULARS AND COST OF THE MARKETING ACTIVITY</h2>
    <table><tr><th>No.</th><th>Item description</th><th class="r">Qty</th><th class="r">Price</th><th class="r">Total</th></tr>${parts || '<tr><td colspan="5">—</td></tr>'}
    <tr><td colspan="4" class="r"><b>Total fund requested</b></td><td class="r"><b>${peso(ma.total_requested)}</b></td></tr></table>
    <h2>RETURN ON INVESTMENT</h2>
    ${pr && pr.target ? `<table><tr><td class="k">Expected return (fund requested × ${esc(pr.target.multiplier)})</td><td class="r"><b>${peso(pr.target.expected_return)}</b></td></tr>
    <tr><td class="k">Expected per doctor${pr.target.attendees ? ` (÷ ${esc(pr.target.attendees)} target attendees)` : ''}</td><td class="r"><b>${pr.target.per_attendee == null ? '—' : peso(pr.target.per_attendee)}</b></td></tr></table>` : ''}
    <table><tr><th>Product</th><th class="r">Selling price</th><th class="r">Discount</th><th class="r">Expected qty</th></tr>${roi || '<tr><td colspan="4">—</td></tr>'}
    ${pr ? `<tr><td colspan="3" class="r">Expected net revenue (VAT out)</td><td class="r">${pr.total_revenue == null ? 'N/A' : peso(pr.total_revenue)}</td></tr>
    <tr><td colspan="3" class="r">Projected ROAS (revenue ÷ investment)</td><td class="r">${pr.roas == null ? 'N/A' : `${num2(pr.roas)}×`}</td></tr>
    <tr><td colspan="3" class="r"><b>Projected ROMI</b> = (Gross profit − Investment) ÷ Investment × 100</td><td class="r"><b>${esc(romiCell)}</b></td></tr>` : ''}
    <tr><td class="k">Remarks</td><td colspan="3">${esc(ma.roi_remarks)}</td></tr></table>
    <h2>PAYMENT</h2><table>
    <tr><td class="k">Fund is for</td><td>${esc(REQUEST_TYPE_LABEL[ma.request_type] || 'Cash advance')}</td></tr>
    ${ma.bank_account_name || ma.bank_name || ma.bank_account_number
      ? `<tr><td class="k">Account name</td><td>${esc(ma.bank_account_name)}</td></tr>
    <tr><td class="k">Bank account number</td><td>${esc(ma.bank_account_number)}</td></tr>
    <tr><td class="k">Bank name</td><td>${esc(ma.bank_name)}</td></tr>`
      : `<tr><td class="k">Bank account details</td><td>${esc(ma.bank_details)}</td></tr>`}
    ${ma.request_type === 'reimbursement' ? `<tr><td class="k">Receipts attached</td><td>${Number(ma.receipts) || 0}</td></tr>` : ''}
    ${ma.request_type === 'sponsorship' ? `<tr><td class="k">Acknowledgement letter</td><td>${Number(ma.acknowledgements) ? 'Attached' : 'Not attached'}</td></tr>` : ''}</table>
    <h2>APPROVALS</h2><div class="sigs">${sig}</div>
    ${ma.advance_journal_number ? `<h2>FINANCE</h2><table><tr><td class="k">Released</td><td>${peso(ma.advance_amount)} · Zoho journal ${esc(ma.advance_journal_number)} · ${esc(ma.company || '')} · ${esc(fmtDate(ma.advance_journal_date))}</td></tr></table>` : ''}
    <script>window.onload=()=>window.print()</script></body></html>`);
  w.document.close();
}
