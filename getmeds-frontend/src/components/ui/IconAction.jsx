import React from 'react';
import { Link } from 'react-router-dom';

/**
 * An icon-only action with its name shown on hover / keyboard focus (Dec 4, 2026). Screen readers get the
 * same name through aria-label. Pass `to` for a link, otherwise `onClick`.
 *
 *   <IconAction icon={Printer} label="Print MKTG form" onClick={print} />
 *   <IconAction icon={Ban} label="Withdraw" tone="danger" onClick={…} />
 */
const TONES = {
  neutral: 'border-slate-300 bg-white text-ink-secondary hover:text-ink-primary hover:bg-surface',
  primary: 'border-getmeds-blue/40 bg-white text-getmeds-blue hover:bg-getmeds-blue/5',
  danger: 'border-red-300 bg-white text-red-600 hover:bg-red-50',
  warning: 'border-amber-500 bg-amber-500 text-white hover:bg-amber-600'
};

const IconAction = ({ icon: Icon, label, onClick, to, tone = 'neutral', disabled = false }) => {
  const cls = `peer inline-flex h-9 w-9 items-center justify-center rounded-md border shadow-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-getmeds-blue disabled:opacity-50 disabled:cursor-not-allowed ${TONES[tone] || TONES.neutral}`;
  return (
    <span className="relative inline-flex">
      {to ? (
        <Link to={to} aria-label={label} className={cls}><Icon className="h-4 w-4" /></Link>
      ) : (
        <button type="button" aria-label={label} onClick={onClick} disabled={disabled} className={cls}><Icon className="h-4 w-4" /></button>
      )}
      <span
        role="tooltip"
        className="pointer-events-none absolute left-1/2 top-full z-30 mt-1.5 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[11px] font-medium text-white opacity-0 shadow-lg transition-opacity duration-150 peer-hover:opacity-100 peer-focus-visible:opacity-100"
      >
        {label}
      </span>
    </span>
  );
};

export default IconAction;
