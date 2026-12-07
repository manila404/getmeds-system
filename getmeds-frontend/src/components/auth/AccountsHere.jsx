import React, { useEffect, useState } from 'react';
import { X, LogIn } from 'lucide-react';
import { loadAccounts, onAccountsChanged } from '../../auth/accountsHere';
import { roleLabel } from '../../constants/roles';

/**
 * Pieces of the account switcher (Dec 7, 2026; see auth/accountsHere.js): the list of accounts on
 * this browser, kept live, and how one account is shown.
 */
export function useAccountsHere() {
  const [list, setList] = useState(loadAccounts);
  useEffect(() => onAccountsChanged(() => setList(loadAccounts())), []);
  return list;
}

const COLORS = ['bg-sky-600', 'bg-emerald-600', 'bg-violet-600', 'bg-amber-600', 'bg-rose-600', 'bg-teal-600', 'bg-indigo-600'];
const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

export const AccountAvatar = ({ account, size = 'sm', muted = false }) => {
  const box = size === 'md' ? 'w-10 h-10 text-sm' : 'w-8 h-8 text-xs';
  const color = muted ? 'bg-slate-300' : COLORS[Number(account?.id || 0) % COLORS.length];
  return (
    <span className={`${box} ${color} rounded-full text-white font-semibold grid place-items-center shrink-0`} aria-hidden="true">
      {initials(account?.name)}
    </span>
  );
};

const STATE = { signed_out: 'Signed out', expired: 'Session expired' };

/**
 * One account on this browser. Signed in: press to switch, x signs it out of this browser (it stays
 * listed). Signed out / expired: Sign in (its email filled in) and Remove (forgotten here).
 */
export const AccountRow = ({ account, busy, onOpen, onSignOut, onSignIn, onRemove }) => {
  const signedIn = Boolean(account.token);
  return (
    <div className="group flex items-center hover:bg-surface">
      <button
        type="button"
        disabled={busy}
        onClick={signedIn ? onOpen : onSignIn}
        title={signedIn ? `Switch to ${account.name}` : `Sign in as ${account.name}`}
        className="flex min-h-[3.25rem] min-w-0 flex-1 items-center gap-3 px-4 py-2 text-left disabled:opacity-60"
      >
        <AccountAvatar account={account} muted={!signedIn} />
        <span className="min-w-0 flex-1">
          <span className={`block truncate text-sm font-medium ${signedIn ? 'text-ink-primary' : 'text-ink-secondary'}`}>{account.name}</span>
          <span className="block truncate text-xs text-ink-secondary">
            {signedIn ? (account.email || roleLabel(account.role)) : (
              <>
                <span className="font-semibold text-amber-700">{STATE[account.out] || 'Signed out'}</span>
                {account.email ? ` · ${account.email}` : ''}
              </>
            )}
          </span>
        </span>
        {!signedIn && <span className="inline-flex items-center gap-1 text-xs font-semibold text-getmeds-blue"><LogIn className="w-3.5 h-3.5" />Sign in</span>}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={signedIn ? onSignOut : onRemove}
        aria-label={signedIn ? `Sign ${account.name} out of this browser` : `Remove ${account.name} from this browser`}
        title={signedIn ? 'Sign out of this browser (it stays listed)' : 'Remove from this browser'}
        className="mr-2 grid w-8 h-8 shrink-0 place-items-center rounded-full text-slate-400 hover:bg-white hover:text-rose-600 disabled:opacity-60"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
};
