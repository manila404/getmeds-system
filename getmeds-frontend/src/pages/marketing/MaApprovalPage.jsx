import React from 'react';
import { useParams } from 'react-router-dom';
import { useQuery, useMutation } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import client from '../../api/client';
import getmedsLogo from '../../assets/GETMEDS PHILIPPINES LOGO.png';
import { peso, fmtDate, fmtDateTime, errText, STEP_STATUS, REQUEST_TYPE_LABEL } from './maShared';
import RomiPanel from './RomiPanel';
import DecisionControls from './DecisionControls';
import { TargetChip, TargetWarnings } from './TargetClients';

/**
 * Marketing Activity approval by email (Dec 3, 2026). No login: the one-time token in the link is the
 * credential. Opening the page only shows the request (mail scanners open links by themselves);
 * Approve / Return for revision / Reject is a deliberate click (Dec 4, 2026: Return added).
 * Backend: routes/maApprovals.routes.js.
 */
const Row = ({ k, children }) => (
  <div className="grid grid-cols-3 gap-3 py-1.5 border-b border-slate-100 text-sm">
    <dt className="text-slate-500">{k}</dt><dd className="col-span-2 whitespace-pre-wrap">{children || '—'}</dd>
  </div>
);

const STATE_TEXT = {
  invalid: 'This link is not valid, or a newer one replaced it. Use the latest email you received.',
  expired: 'This link has expired. Ask the requester to resend the approval email from Getmeds.',
  closed: 'This Marketing Activity is no longer waiting for your approval (it was withdrawn, returned, rejected or already moved on).'
};

const DECIDED_TEXT = {
  approved: ['Approved', 'text-emerald-700'],
  returned: ['Returned to the requester for revision', 'text-amber-700'],
  rejected: ['Rejected', 'text-red-700']
};

const MaApprovalPage = () => {
  const { token } = useParams();
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['ma-approval', token],
    queryFn: () => client.get(`/api/ma-approvals/${token}`).then((r) => r.data?.data),
    retry: false
  });
  const decide = useMutation({
    mutationFn: ({ decision, note, amount }) => client.post(`/api/ma-approvals/${token}`, { decision, note: note || undefined, approved_amount: amount }).then((r) => r.data?.data),
    onSuccess: () => refetch(),
    onError: () => refetch()
  });

  const ma = data?.ma;
  return (
    <div className="min-h-screen bg-slate-50 px-4 py-8">
      <div className="max-w-2xl mx-auto">
        <img src={getmedsLogo} alt="Getmeds" className="h-10 w-auto mb-5" />
        {isLoading ? (
          <p className="text-sm text-slate-600 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Loading…</p>
        ) : isError ? (
          <p className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">{errText(error, 'Could not open this link.')}</p>
        ) : data.state === 'invalid' ? (
          <p className="rounded-xl border border-slate-200 bg-white p-5 text-sm">{STATE_TEXT.invalid}</p>
        ) : (
          <>
            <div className="rounded-xl border border-slate-200 bg-white p-5">
              <p className="text-xs uppercase tracking-wide text-slate-500">Marketing Activity · approval as {data.step.label}</p>
              <h1 className="text-xl font-semibold text-slate-900 mt-1">{ma.number} · {ma.title}</h1>
              <p className="text-sm text-slate-600 mt-1">Requested by {ma.requester_name} · {ma.department}{ma.area ? ` · ${ma.area}` : ''}</p>
              <p className="text-2xl font-semibold mt-3">{peso(ma.total_requested)}</p>
              {ma.original_requested != null && Number(ma.original_requested) !== Number(ma.total_requested) && (
                <p className="text-xs text-slate-600">Requested {peso(ma.original_requested)}; changed by {ma.fund_changed_by}: {ma.fund_change_note}</p>
              )}
              <dl className="mt-3">
                <Row k="Type of activity">{(ma.activity_types || []).join(', ')}</Row>
                <Row k="Purpose">{ma.purpose}</Row>
                <Row k="Description">{ma.description}</Row>
                {!(data.target_customers || []).length && <Row k="Target client">{ma.target_client}</Row>}
                {/* Dec 7, 2026: the clients the requester commits to, each with an amount and a date. */}
                {(data.target_customers || []).length > 0 && (
                  <Row k="Target clients">
                    <div className="space-y-2">
                      <ul className="space-y-1">
                        {data.target_customers.map((t) => (
                          <li key={t.customer_id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <TargetChip t={t} />
                            <span className="text-xs text-slate-600">
                              {t.target_amount ? `${peso(t.target_amount)} by ${fmtDate(t.commitment_date)}` : 'no amount / date set'}
                            </span>
                          </li>
                        ))}
                      </ul>
                      <TargetWarnings warnings={data.target_warnings} tags={data.target_customers} linkable={false} />
                    </div>
                  </Row>
                )}
                <Row k="Location">{ma.target_location}</Row>
                <Row k="Attendees">{String(ma.target_attendees ?? '')}</Row>
                <Row k="Dates">{`${fmtDate(ma.start_date)} to ${fmtDate(ma.end_date)}`}</Row>
                <Row k="Personnel">{[ma.personnel_in_charge, ma.personnel_included].filter(Boolean).join(' · ')}</Row>
                <Row k="Fund is for">{REQUEST_TYPE_LABEL[ma.request_type] || 'Cash advance'}</Row>
                {(ma.bank_account_name || ma.bank_name) && <Row k="Paid to">{[ma.bank_account_name, ma.bank_name, ma.bank_account_number].filter(Boolean).join(' · ')}</Row>}
                {ma.request_type === 'sponsorship' && <Row k="Acknowledgement letter">{ma.acknowledgements ? 'Attached' : 'Not attached yet: Finance cannot release it without one'}</Row>}
                {ma.request_type === 'reimbursement' && <Row k="Receipts">{ma.receipts ? `${ma.receipts} attached` : 'None attached yet: Finance cannot release it without one'}</Row>}
              </dl>
              {ma.particulars?.length > 0 && (
                <table className="mt-3 w-full text-sm">
                  <thead><tr className="text-left text-[11px] uppercase text-slate-500 border-b"><th className="py-1">Particulars</th><th className="text-right">Qty</th><th className="text-right">Price</th><th className="text-right">Total</th></tr></thead>
                  <tbody>{ma.particulars.map((p, i) => (
                    <tr key={i} className="border-b border-slate-100"><td className="py-1">{p.description}</td><td className="text-right">{p.qty}</td><td className="text-right">{peso(p.price)}</td><td className="text-right">{peso(p.qty * p.price)}</td></tr>
                  ))}</tbody>
                </table>
              )}
              {ma.roi_items?.length > 0 && (
                <>
                  <p className="mt-3 text-sm"><span className="text-slate-500">Expected return: </span>
                    {ma.roi_items.map((r) => `${r.product}${r.qty != null ? ` × ${r.qty}` : ''}${r.price != null ? ` at ${peso(r.price)}` : ''}${Number(r.discount_pct) ? ` less ${r.discount_pct}%` : ''}`).join('; ')}
                    {ma.roi_remarks ? ` · ${ma.roi_remarks}` : ''}
                  </p>
                  {data.romi && <div className="mt-3"><RomiPanel r={data.romi} /></div>}
                </>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5 mt-4">
              <h2 className="text-sm font-semibold mb-2">Approvals so far</h2>
              <ul className="text-sm space-y-1">
                {data.trail.map((s) => (
                  <li key={s.step_order}>
                    <b>{s.label}</b>{s.approver_name ? ` · ${s.approver_name}` : ''}: <span className={(STEP_STATUS[s.status] || [])[1]}>{(STEP_STATUS[s.status] || [s.status])[0]}</span>
                    {s.decided_at ? ` · ${fmtDateTime(s.decided_at)}` : ''}{s.decision_note ? ` · “${s.decision_note}”` : ''}
                  </li>
                ))}
              </ul>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5 mt-4">
              {data.state === 'open' ? (
                <>
                  <p className="text-sm">You are deciding as <b>{data.step.approver_name}</b> ({data.step.label}). This link works once and expires {fmtDateTime(data.step.expires_at)}.</p>
                  {decide.isError && <p className="mt-2 text-sm text-red-700">{errText(decide.error, 'That did not work.')}</p>}
                  <DecisionControls busy={decide.isPending} canAdjustFund={data.step.can_adjust_fund} fund={ma.total_requested}
                    onDecide={(decision, note, amount) => decide.mutateAsync({ decision, note, amount }).catch(() => {})} />
                </>
              ) : data.state === 'decided' ? (
                <p className={`text-sm font-semibold ${DECIDED_TEXT[data.step.status]?.[1] || ''}`}>
                  {DECIDED_TEXT[data.step.status]?.[0] || 'Decided'} on {fmtDateTime(data.step.decided_at)}. Thank you — nothing else to do here.
                </p>
              ) : (
                <p className="text-sm">{STATE_TEXT[data.state]}</p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default MaApprovalPage;
