/**
 * The accounts on this browser (Dec 7, 2026), "like Google": add another account, switch between them
 * from the profile menu, and an account signed out (or whose session ran out) stays listed as
 * "Signed out" / "Session expired" with Sign in and Remove. Same behaviour as crmnew-structure's
 * account switcher (apps/web/src/shell.tsx AccountPanel, account/remembered.tsx).
 *
 * The login here is a token in localStorage ('token', read by api/client.js), so the accounts are
 * kept here too: each signed-in account's token, plus its name, email and role for the list. Never a
 * password. 'token' is always the account in use; switching puts another's token there and reloads,
 * so nothing of the previous account stays on screen.
 */

const STORE = 'getmeds:accounts-here';
const CHANGED = 'getmeds:accounts-here-changed';
export const MAX_SIGNED_IN = 5;
const MAX_LISTED = 10;

export function loadAccounts() {
  try {
    const list = JSON.parse(localStorage.getItem(STORE) || '[]');
    return Array.isArray(list) ? list.filter((a) => a && a.id != null && typeof a.name === 'string') : [];
  } catch {
    return [];
  }
}

function save(list) {
  try {
    localStorage.setItem(STORE, JSON.stringify(list.slice(0, MAX_LISTED)));
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    // A private window keeps none.
  }
}

const card = (user) => ({ id: user.id, name: user.name, email: user.email || null, role: user.role || null });

/** Signed in (or seen signed in) as `user` with `token`: first in the list. */
export function noteSignedIn(user, token) {
  if (!user || user.id == null || !token) return;
  const rest = loadAccounts().filter((a) => a.id !== user.id);
  save([{ ...card(user), token, out: null }, ...rest]);
}

/** The account in use is the one whose token is in 'token'. */
export const currentToken = () => localStorage.getItem('token');

/** Signed out of this browser (on purpose): kept, "Signed out". */
export function markSignedOut(ids) {
  save(loadAccounts().map((a) => (ids.includes(a.id) ? { ...a, token: null, out: 'signed_out' } : a)));
}

/** Its session ran out or was ended (401): kept, "Session expired". */
export function markExpired(token) {
  if (!token) return;
  save(loadAccounts().map((a) => (a.token === token ? { ...a, token: null, out: 'expired' } : a)));
}

export function forget(id) {
  save(loadAccounts().filter((a) => a.id !== id));
}

/** Opens the app as `id` (one still signed in here). */
export function switchTo(id, to = '/dashboard') {
  const a = loadAccounts().find((x) => x.id === id && x.token);
  if (!a) return false;
  localStorage.setItem('token', a.token);
  window.location.assign(to);
  return true;
}

/** The next signed-in account after `id` leaves, or null. */
export function nextSignedIn(exceptId) {
  return loadAccounts().find((a) => a.token && a.id !== exceptId) || null;
}

export function onAccountsChanged(fn) {
  window.addEventListener(CHANGED, fn);
  window.addEventListener('storage', fn);
  return () => {
    window.removeEventListener(CHANGED, fn);
    window.removeEventListener('storage', fn);
  };
}
