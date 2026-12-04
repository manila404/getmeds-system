import React, { useState } from 'react';
import { BellRing, Smartphone, X, Share } from 'lucide-react';
import toast from 'react-hot-toast';
import { useAuth } from '../../hooks/useAuth';
import { usePushNotifications } from '../../hooks/usePushNotifications';

const DISMISS_KEY = 'getmeds_mobile_push_banner_dismissed_at';
const DISMISS_TTL_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Dec 4, 2026: Prompts Sales Reps (MedReps / Team Leads) to enable OS
 * notification-bar alerts so held orders appear directly in their phone's
 * notification bar even when Getmeds Hub is in the background.
 */
const MobilePushBanner = () => {
  const { user } = useAuth();
  const role = String(user?.role || '').toLowerCase();
  const isSalesRole = role === 'medrep' || role === 'team_lead';

  const [dismissed, setDismissed] = useState(() => {
    try {
      const ts = Number(localStorage.getItem(DISMISS_KEY) || 0);
      return ts > 0 && Date.now() - ts < DISMISS_TTL_MS;
    } catch {
      return false;
    }
  });

  const push = usePushNotifications();

  if (!isSalesRole || dismissed || push.isLoading || push.isSubscribed) return null;
  if (!push.isSupported && !push.needsIosInstall && !push.needsAndroidChromeSwitch) return null;

  const dismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {
      // ignore storage errors
    }
  };

  const handleEnable = async () => {
    const res = await push.enablePush();
    if (res.ok) {
      toast.success('Phone notification alerts enabled for held orders.');
    } else if (res.message) {
      toast.error(res.message);
    }
  };

  return (
    <div className="mb-4 rounded-xl border border-sky-200 bg-sky-50/90 px-3.5 py-2.5 text-xs text-sky-950 flex flex-wrap items-center justify-between gap-2.5 shadow-2xs">
      <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
        <div className="p-1.5 rounded-lg bg-sky-100 text-sky-700 shrink-0">
          {push.needsIosInstall ? <Share size={15} /> : <Smartphone size={15} />}
        </div>
        <div className="min-w-0">
          {push.needsIosSafariSwitch ? (
            <p className="leading-snug">
              <span className="font-semibold">Get order-hold alerts on your iPhone notification bar:</span>{' '}
              open <span className="font-semibold">hub.getmeds.ph in Safari</span> first, tap <span className="font-semibold">Share → Add to Home Screen</span>, then open Getmeds Hub from your home screen.
            </p>
          ) : push.needsIosInstall ? (
            <p className="leading-snug">
              <span className="font-semibold">Get order-hold alerts on your iPhone notification bar:</span>{' '}
              tap <span className="font-semibold">Share → Add to Home Screen</span>, then open Getmeds Hub from your home screen and turn on Phone Alerts.
            </p>
          ) : push.needsAndroidChromeSwitch ? (
            <p className="leading-snug">
              <span className="font-semibold">Want order-hold alerts in your phone notification bar?</span>{' '}
              Open Getmeds Hub in <span className="font-semibold">Chrome</span> (tap menu <span className="font-semibold">⋮ → Open in Chrome</span>) and enable Phone Alerts.
            </p>
          ) : push.permission === 'denied' ? (
            <p className="leading-snug">
              <span className="font-semibold">Phone notifications are currently blocked</span> in browser settings — allow notifications for this site so held orders alert your notification bar.
            </p>
          ) : (
            <p className="leading-snug">
              <span className="font-semibold">Get phone notification bar alerts</span> whenever one of your orders is placed on hold or sent back.
            </p>
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0 ml-auto">
        {!push.needsIosInstall && !push.needsAndroidChromeSwitch && push.permission !== 'denied' && (
          <button
            type="button"
            disabled={push.isBusy}
            onClick={handleEnable}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-getmeds-blue text-white font-semibold hover:bg-getmeds-blue-dark disabled:opacity-50 transition-colors"
          >
            <BellRing size={13} />
            {push.isBusy ? 'Enabling…' : 'Enable Phone Alerts'}
          </button>
        )}
        <button
          type="button"
          onClick={dismiss}
          className="p-1 rounded-lg text-sky-700/70 hover:text-sky-950 hover:bg-sky-100 transition-colors"
          title="Dismiss for now"
          aria-label="Dismiss phone alert prompt"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
};

export default MobilePushBanner;
