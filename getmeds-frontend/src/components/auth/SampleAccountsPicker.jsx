import React, { useEffect, useRef, useState } from 'react';
import { Users } from 'lucide-react';

/**
 * Sample accounts for local testing (Dec 3, 2026): an icon button beside "Welcome Back!" that opens
 * a floating list; click an account and the login form is filled in.
 *
 * LOCAL ONLY: LoginPage renders this only when import.meta.env.DEV is true, i.e. under
 * `npm run dev`. A production build (`vite build`) replaces that with `false` and leaves this
 * file, and the sample password, out of the bundle (checked: no "demo123" in the built files).
 *
 * The list matches the demo users in getmeds-backend/src/db/seed.js (password demo123). They
 * exist only in a database that was seeded; on the live database they do not exist.
 */
const SAMPLE_PASSWORD = 'demo123';
const ACCOUNTS = [
  { name: 'Admin User', email: 'admin@getmeds.ph', role: 'Admin' },
  { name: 'Juan dela Cruz', email: 'medrep@getmeds.ph', role: 'MedRep' },
  { name: 'Maria Santos', email: 'medrep2@getmeds.ph', role: 'MedRep' },
  { name: 'Rosa Reyes', email: 'finance@getmeds.ph', role: 'Finance' },
  { name: 'Ben Ramos', email: 'dispatch@getmeds.ph', role: 'Operation' },
  { name: 'Carlo Tan', email: 'manager@getmeds.ph', role: 'Management' },
  // Added by `npm run seed:marketing-demo` (getmeds-backend/scripts/dev-seed-marketing.js).
  { name: 'Julius Abucay', email: 'teamlead@getmeds.test', role: 'Team Lead (DSM)' },
  { name: 'Vanessa', email: 'vanessa@getmeds.test', role: 'Head' },
  { name: 'Naresh', email: 'naresh@getmeds.test', role: 'Final approver' },
  { name: 'Mhalou', email: 'mhalou@getmeds.test', role: 'Final (Modern Trade)' }
];

const SampleAccountsPicker = ({ onPick, disabled }) => {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  // Close on a click outside the list, or on Escape.
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-label="Sample accounts"
        aria-expanded={open}
        aria-haspopup="menu"
        title="Sample accounts (local only)"
        className={`h-9 w-9 rounded-full border flex items-center justify-center transition-colors disabled:opacity-50 ${open ? 'bg-sky-100 border-sky-300 text-sky-800' : 'bg-white border-slate-200 text-ink-secondary hover:bg-sky-50 hover:text-sky-800'}`}
      >
        <Users size={17} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full mt-2 z-[100] w-72 rounded-xl border border-slate-200 bg-white shadow-2xl overflow-hidden text-left">
          <p className="px-3.5 py-2 text-[11px] font-semibold uppercase tracking-wide text-ink-secondary bg-slate-50 border-b border-slate-100">Sample accounts · local only</p>
          <ul className="divide-y divide-slate-100 max-h-80 overflow-y-auto">
            {ACCOUNTS.map((a) => (
              <li key={a.email}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { onPick(a.email, SAMPLE_PASSWORD); setOpen(false); }}
                  className="w-full text-left px-3.5 py-2 hover:bg-sky-50 flex items-center justify-between gap-3"
                >
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-ink-primary truncate">{a.name}</span>
                    <span className="block text-[11px] text-ink-secondary truncate">{a.email}</span>
                  </span>
                  <span className="shrink-0 rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-semibold text-ink-secondary">{a.role}</span>
                </button>
              </li>
            ))}
          </ul>
          <p className="px-3.5 py-2 text-[11px] text-ink-secondary bg-slate-50 border-t border-slate-100">Password for all: {SAMPLE_PASSWORD}</p>
        </div>
      )}
    </div>
  );
};

export default SampleAccountsPicker;
