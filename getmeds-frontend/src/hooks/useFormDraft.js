import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from './useAuth';

/**
 * Unfinished form entries, kept in this browser so a refresh, an expired login or a closed tab does not
 * lose what was typed (Dec 4, 2026).
 *
 *   const draft = useFormDraft('ma-form:new', formValues, { enabled: loaded, onRestore: (v) => setAll(v) });
 *   <DraftBanner draft={draft} />            offers Restore / Discard when there is something to bring back
 *   draft.clear()                            after a successful submit
 *
 * - Kept per user and per form (and per record, in the key), in localStorage.
 * - LIFESPAN: entries older than DRAFT_TTL_HOURS are deleted and never offered: by then the details
 *   (stock, prices, approvals) may have moved on, and an old half-form is more confusing than useful.
 * - Saved a moment after each change, and on leaving the page. Nothing is saved until the form differs
 *   from how it opened, and while an older entry is being offered (so it is not overwritten before the
 *   person chooses).
 * - `hasContent(value)` (optional): for forms that fill some fields in by themselves on opening (the
 *   order form), only keep / offer entries once this says the person has actually entered something.
 * - Files cannot be kept (the browser does not allow it); forms say so in the banner.
 * - On logout every saved entry in this browser is removed (clearAllDrafts, called by AuthContext).
 */
export const DRAFT_TTL_HOURS = 5;
const PREFIX = 'getmeds:draft:v1:';
const SAVE_DELAY_MS = 600;
// Bumped on sign-out. A form open at that moment must not write its entries back while it closes
// (its "save on leaving" would otherwise undo the sign-out's clean-up). An EXPIRED session does not
// bump it, so a form closed by a timed-out login still keeps what was typed.
let generation = 0;

const now = () => Date.now();
const read = (k) => {
  try {
    const v = JSON.parse(window.localStorage.getItem(k) || 'null');
    if (!v || typeof v !== 'object' || !v.expiresAt) return null;
    if (v.expiresAt <= now()) { window.localStorage.removeItem(k); return null; }
    return v;
  } catch { return null; }
};
const write = (k, data) => {
  try {
    const savedAt = now();
    window.localStorage.setItem(k, JSON.stringify({ savedAt, expiresAt: savedAt + DRAFT_TTL_HOURS * 3600 * 1000, data }));
  } catch { /* storage full or private mode: the form still works, it just is not kept */ }
};
const remove = (k) => { try { window.localStorage.removeItem(k); } catch { /* ignore */ } };

/** Remove every expired entry (any user). Cheap; run when a form opens. */
export function purgeExpiredDrafts() {
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(PREFIX)) read(k); // read() deletes it when expired
    }
  } catch { /* ignore */ }
}

/** Remove every saved entry in this browser (logout), and stop forms that are open from saving again. */
export function clearAllDrafts() {
  generation += 1;
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(PREFIX)) window.localStorage.removeItem(k);
    }
  } catch { /* ignore */ }
}

export function useFormDraft(formKey, value, { enabled = true, onRestore, note, hasContent } = {}) {
  const { user } = useAuth();
  const storageKey = user?.id ? `${PREFIX}${user.id}:${formKey}` : null;
  const [offer, setOffer] = useState(null); // an older entry waiting for Restore / Discard
  const baseline = useRef(null);
  const latest = useRef(value);
  const timer = useRef(null);
  const deciding = useRef(false);
  const openedIn = useRef(generation);
  latest.current = value;

  // On open (and when the form or user changes): drop expired entries, and offer one that is still fresh.
  useEffect(() => {
    if (!storageKey || !enabled) return;
    openedIn.current = generation;
    purgeExpiredDrafts();
    baseline.current = JSON.stringify(value);
    const saved = read(storageKey);
    if (saved && JSON.stringify(saved.data) !== baseline.current && (!hasContent || hasContent(saved.data))) {
      deciding.current = true;
      setOffer(saved);
    } else {
      deciding.current = false;
      setOffer(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey, enabled]);

  const saveNow = useCallback(() => {
    if (!storageKey || !enabled || deciding.current || baseline.current === null || openedIn.current !== generation) return;
    const json = JSON.stringify(latest.current);
    if (json === baseline.current || (hasContent && !hasContent(latest.current))) remove(storageKey); // nothing to keep
    else write(storageKey, latest.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey, enabled]);

  // Save a moment after each change.
  const serialized = JSON.stringify(value);
  useEffect(() => {
    if (!storageKey || !enabled || deciding.current) return undefined;
    clearTimeout(timer.current);
    timer.current = setTimeout(saveNow, SAVE_DELAY_MS);
    return () => clearTimeout(timer.current);
  }, [serialized, storageKey, enabled, saveNow]);

  // And when the page is left or hidden (the delay above might not have run yet).
  useEffect(() => {
    const flush = () => { clearTimeout(timer.current); saveNow(); };
    const onHide = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHide);
    return () => { window.removeEventListener('pagehide', flush); document.removeEventListener('visibilitychange', onHide); flush(); };
  }, [saveNow]);

  const restore = useCallback(() => {
    if (!offer) return;
    deciding.current = false;
    onRestore?.(offer.data);
    setOffer(null);
  }, [offer, onRestore]);

  const discard = useCallback(() => {
    if (storageKey) remove(storageKey);
    deciding.current = false;
    setOffer(null);
  }, [storageKey]);

  const clear = useCallback(() => {
    clearTimeout(timer.current);
    if (storageKey) remove(storageKey);
    baseline.current = null; // stop saving: the form was submitted
    deciding.current = false;
    setOffer(null);
  }, [storageKey]);

  return { offer, restore, discard, clear, note };
}
