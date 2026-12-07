import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeftRight, Settings, ShieldCheck, UserPlus, LogOut, Check, Loader2 } from 'lucide-react';
import { useAuth } from '../../hooks/useAuth';
import Modal from '../ui/Modal';
import { roleLabel } from '../../constants/roles';
import { switchTo, forget, MAX_SIGNED_IN } from '../../auth/accountsHere';
import { useAccountsHere, AccountAvatar, AccountRow } from './AccountsHere';

/**
 * What the profile button opens (Dec 7, 2026), laid out as Google's account switcher, as in
 * crmnew-structure: the account in use on top with Switch in the same row, Profile Settings and
 * Security, then the other accounts on this browser (press to switch, x to sign it out here),
 * accounts signed out or expired (Sign in / Remove), Add another account, and Sign out (asked first).
 */
const AccountMenu = ({ onDone, onAskSignOut }) => {
  const { user, signOutOf } = useAuth();
  const navigate = useNavigate();
  const all = useAccountsHere();
  const [busy, setBusy] = useState(null);
  const others = all.filter((a) => a.id !== user?.id);
  const signedIn = others.filter((a) => a.token);
  const remembered = others.filter((a) => !a.token);
  const count = all.filter((a) => a.token).length;

  const open = (a) => { setBusy(a.id); if (!switchTo(a.id)) setBusy(null); };
  const addAccount = (email) => { onDone(); navigate('/signin?add=1', { state: email ? { email } : null }); };
  const go = (to) => { onDone(); navigate(to); };
  const row = 'flex h-10 w-full items-center gap-3 rounded-lg px-2 text-left text-sm text-ink-primary hover:bg-surface';

  return (
    <div className="space-y-1.5">
      <div className="rounded-2xl bg-white p-3 shadow-xl border border-slate-200">
        <div className="flex items-center gap-3">
          <AccountAvatar account={user} size="md" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-ink-primary">{user?.name}</p>
            <p className="truncate text-xs text-ink-secondary">{user?.email}</p>
            <p className="truncate text-xs text-ink-secondary">{roleLabel(user?.role)}</p>
          </div>
          <button
            type="button"
            disabled={busy != null}
            // Another account here: it opens at once (the first below); none yet: add one.
            onClick={() => (signedIn[0] ? open(signedIn[0]) : addAccount())}
            title={signedIn[0] ? `Switch to ${signedIn[0].name}` : 'Add an account to switch to'}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-slate-200 px-3 text-xs font-semibold text-ink-secondary hover:bg-surface disabled:opacity-60"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" /> Switch
          </button>
        </div>
        <div className="mt-2 flex flex-col border-t border-slate-100 pt-1">
          <button type="button" onClick={() => go('/profile')} className={row}>
            <Settings className="w-4 h-4 text-ink-secondary" /> Profile Settings
          </button>
          <button type="button" onClick={() => go('/profile')} className={row}>
            <ShieldCheck className="w-4 h-4 text-ink-secondary" />
            <span className="flex-1">Security</span>
            <span className={`text-xs font-semibold ${user?.totp_enabled ? 'text-emerald-600' : 'text-amber-600'}`}>{user?.totp_enabled ? '2FA on' : '2FA off'}</span>
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl bg-white shadow-xl border border-slate-200">
        {signedIn.length > 0 && <p className="px-4 pt-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-secondary">Switch to</p>}
        {signedIn.map((a) => (
          <AccountRow key={a.id} account={busy === a.id ? { ...a, name: 'Opening…' } : a} busy={busy != null}
            onOpen={() => open(a)} onSignOut={() => signOutOf(a.id)} />
        ))}
        {remembered.map((a) => (
          <div key={a.id} className="border-t border-slate-100">
            <AccountRow account={a} busy={busy != null} onSignIn={() => addAccount(a.email)} onRemove={() => forget(a.id)} />
          </div>
        ))}
        {count < MAX_SIGNED_IN && (
          <button type="button" onClick={() => addAccount()}
            className={`flex h-12 w-full items-center gap-3 px-4 text-left text-sm text-ink-primary hover:bg-surface ${others.length ? 'border-t border-slate-100' : ''}`}>
            <span className="grid w-8 h-8 place-items-center rounded-full bg-slate-100"><UserPlus className="w-4 h-4" /></span>
            Add another account
          </button>
        )}
        <button type="button" onClick={onAskSignOut}
          className="flex h-11 w-full items-center justify-center gap-2 border-t border-slate-100 text-sm font-medium text-state-error hover:bg-state-error-light">
          <LogOut className="w-4 h-4" /> {signedIn.length ? 'Sign out of all accounts' : 'Sign out'}
        </button>
      </div>
    </div>
  );
};

/**
 * Signing out, asked first: one account here, a plain "Sign out?"; several, a tick for each (all
 * ticked at first) and only the ticked ones are signed out. The one in use, ticked while others
 * stay, makes the next one open.
 */
export const SignOutDialog = ({ onClose }) => {
  const { user, signOutAll, signOutOf } = useAuth();
  const accounts = useAccountsHere().filter((a) => a.token || a.id === user?.id);
  const [picked, setPicked] = useState(() => accounts.map((a) => a.id));
  const [busy, setBusy] = useState(false);
  const several = accounts.length > 1;
  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const confirm = () => {
    setBusy(true);
    if (!several || picked.length === accounts.length) { signOutAll(); return; }
    // The others first; the one in use last, so the page opens on one still signed in.
    picked.filter((id) => id !== user?.id).forEach((id) => signOutOf(id));
    if (picked.includes(user?.id)) { signOutOf(user.id); return; }
    onClose();
  };

  return (
    <Modal isOpen onClose={onClose} title={several ? 'Sign out of which accounts?' : 'Sign out?'}>
      <div className="space-y-4 pt-3">
        <p className="text-sm text-ink-secondary">
          {several ? 'The ticked accounts are signed out of this browser. They stay listed, to sign in again.' : 'You will be signed out of the Getmeds system on this browser.'}
        </p>
        {several && (
          <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
            {accounts.map((a) => (
              <button key={a.id} type="button" onClick={() => toggle(a.id)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-surface">
                <span className={`grid w-5 h-5 place-items-center rounded border ${picked.includes(a.id) ? 'bg-getmeds-blue border-getmeds-blue text-white' : 'border-slate-300'}`}>
                  {picked.includes(a.id) && <Check className="w-3.5 h-3.5" />}
                </span>
                <AccountAvatar account={a} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{a.name}{a.id === user?.id && <span className="ml-1.5 text-[11px] text-ink-secondary">(in use)</span>}</span>
                  <span className="block truncate text-xs text-ink-secondary">{a.email}</span>
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-semibold text-ink-secondary hover:bg-surface">Cancel</button>
          <button type="button" disabled={busy || (several && !picked.length)} onClick={confirm}
            className="inline-flex items-center gap-1.5 rounded-lg bg-state-error px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50">
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            {several ? `Sign out${picked.length === accounts.length ? ' of all' : ` (${picked.length})`}` : 'Sign out'}
          </button>
        </div>
      </div>
    </Modal>
  );
};

export default AccountMenu;
