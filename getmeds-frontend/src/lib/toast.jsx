import React from 'react';
import { Toaster as Sonner, toast as sonner } from 'sonner';
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from 'lucide-react';

/**
 * The app's alerts, drawn by Sonner the way Ovio draws them (Dec 4, 2026): top-centre, a compact white
 * card with a thin border, a small icon, the message as the title. Same library and settings as
 * ovio-app/frontend/src/components/ui/sonner.tsx and its <Toaster position="top-center" duration={4000} />.
 *
 * WHY THIS FILE ANSWERS `import toast from 'react-hot-toast'`: about 50 files call react-hot-toast's
 * toast.success / error / loading / custom / dismiss. Rather than edit every one of them, vite.config.js
 * points the name 'react-hot-toast' at this file, which speaks the same API and hands each call to Sonner.
 * New code can import from here directly ('../lib/toast'); both reach the same place.
 *
 * Mapped:   toast(msg, { icon: '⚠️' })  → a warning   (react-hot-toast had no warning type; '⚠️' was how
 *                                                       callers said "partly done")
 *           toast(msg, { icon: other })  → info
 *           toast.custom((t) => <div/>)  → Sonner custom; `t` keeps { id, visible } so old renderers work
 * Dropped:  position / style / className / iconTheme / ariaProps (the Toaster sets the look everywhere).
 */

const pass = (opts = {}) => {
  const out = {};
  if (opts.id !== undefined) out.id = opts.id;
  if (opts.duration !== undefined) out.duration = opts.duration;
  if (opts.description !== undefined) out.description = opts.description;
  if (opts.action !== undefined) out.action = opts.action;
  return out;
};
const WARN = /⚠|❗|❌/;

function toast(message, opts = {}) {
  if (typeof opts.icon === 'string' && WARN.test(opts.icon)) return sonner.warning(message, pass(opts));
  if (opts.icon) return sonner.info(message, pass(opts));
  return sonner(message, pass(opts));
}
toast.success = (message, opts) => sonner.success(message, pass(opts));
toast.error = (message, opts) => sonner.error(message, pass(opts));
toast.warning = (message, opts) => sonner.warning(message, pass(opts));
toast.info = (message, opts) => sonner.info(message, pass(opts));
toast.loading = (message, opts) => sonner.loading(message, pass(opts));
toast.promise = (promise, msgs, opts) => sonner.promise(promise, { ...msgs, ...pass(opts) });
toast.custom = (render, opts) => sonner.custom((id) => (typeof render === 'function' ? render({ id, visible: true }) : render), pass(opts));
toast.dismiss = (id) => sonner.dismiss(id);
toast.remove = (id) => sonner.dismiss(id);

/** The one place alerts are drawn (main.jsx). Mirrors Ovio's components/ui/sonner.tsx. */
export function AppToaster() {
  return (
    <Sonner
      position="top-center"
      duration={4000}
      theme="light"
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4 text-emerald-600" />,
        info: <InfoIcon className="size-4 text-getmeds-blue" />,
        warning: <TriangleAlertIcon className="size-4 text-amber-500" />,
        error: <OctagonXIcon className="size-4 text-red-600" />,
        loading: <Loader2Icon className="size-4 animate-spin text-ink-secondary" />
      }}
      style={{
        '--normal-bg': '#ffffff',
        '--normal-text': '#0f172a',
        '--normal-border': '#e2e8f0',
        '--border-radius': '0.625rem',
        zIndex: 999999
      }}
      toastOptions={{ classNames: { toast: 'font-sans', description: 'text-ink-secondary' } }}
    />
  );
}

// react-hot-toast named exports some code may still use.
export const Toaster = AppToaster;
export { toast };
export default toast;
