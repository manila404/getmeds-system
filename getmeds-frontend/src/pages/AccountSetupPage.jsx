import React, { useState } from 'react';
import toast from 'react-hot-toast';
import { KeyRound, ShieldCheck } from 'lucide-react';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import TwoFactorSetup from '../components/auth/TwoFactorSetup';

const MIN_PASSWORD_LENGTH = 8;

/**
 * Shown instead of the app (Dec 4, 2026) while an account owes one of:
 *   - a new password (Admin gave a temporary one), or
 *   - two-factor sign-in setup (Admin requires it).
 * The backend refuses everything else until it is done (middleware/auth.js GATE_OPEN).
 */
const AccountSetupPage = () => {
  const { user, logout, refreshUser, adoptSession } = useAuth();
  const [form, setForm] = useState({ current_password: '', new_password: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const changePassword = async (e) => {
    e.preventDefault();
    setError(null);
    if (form.new_password.length < MIN_PASSWORD_LENGTH) return setError(`The new password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (form.new_password !== form.confirm) return setError('The two new passwords do not match.');
    if (form.new_password === form.current_password) return setError('Pick a password different from the temporary one.');
    setBusy(true);
    try {
      const { data } = await client.patch('/api/auth/password', {
        current_password: form.current_password,
        new_password: form.new_password,
      });
      if (data.data?.token) adoptSession(data.data);
      else await refreshUser();
      toast.success('Password updated.');
    } catch (err) {
      setError(err.response?.data?.error?.message || 'Could not update the password.');
    } finally {
      setBusy(false);
    }
  };

  const needsPassword = user?.must_change_password;
  const input = 'w-full px-4 py-3 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-getmeds-blue';

  return (
    <div className="min-h-screen flex items-center justify-center bg-surface px-4 py-10">
      <div className="w-full max-w-lg bg-white rounded-2xl shadow-sm border border-slate-200 p-6 sm:p-8">
        <div className="flex items-center gap-2.5 mb-1">
          <div className="w-8 h-8 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
            {needsPassword ? <KeyRound size={18} /> : <ShieldCheck size={18} />}
          </div>
          <h1 className="text-lg font-bold text-ink-primary">
            {needsPassword ? 'Set a new password' : 'Set up two-factor sign-in'}
          </h1>
        </div>
        <p className="text-sm text-ink-secondary mb-6">
          {needsPassword
            ? 'Your administrator gave you a temporary password. Choose your own to continue.'
            : 'Your administrator requires a code from your phone each time you sign in. Set it up to continue.'}
        </p>

        {needsPassword ? (
          <form onSubmit={changePassword} className="space-y-4">
            <div>
              <label htmlFor="setup-current" className="block text-[13px] font-semibold text-ink-primary mb-1.5">Temporary password</label>
              <input id="setup-current" type="password" autoComplete="current-password" required className={input}
                value={form.current_password} onChange={(e) => setForm((f) => ({ ...f, current_password: e.target.value }))} />
            </div>
            <div>
              <label htmlFor="setup-new" className="block text-[13px] font-semibold text-ink-primary mb-1.5">New password</label>
              <input id="setup-new" type="password" autoComplete="new-password" required className={input}
                value={form.new_password} onChange={(e) => setForm((f) => ({ ...f, new_password: e.target.value }))} />
              <p className="text-[11px] text-ink-secondary mt-1">At least {MIN_PASSWORD_LENGTH} characters.</p>
            </div>
            <div>
              <label htmlFor="setup-confirm" className="block text-[13px] font-semibold text-ink-primary mb-1.5">Confirm new password</label>
              <input id="setup-confirm" type="password" autoComplete="new-password" required className={input}
                value={form.confirm} onChange={(e) => setForm((f) => ({ ...f, confirm: e.target.value }))} />
            </div>
            {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
            <button type="submit" disabled={busy} className="w-full bg-getmeds-blue text-white rounded-xl py-3 text-sm font-semibold hover:bg-getmeds-blue-hover disabled:opacity-60">
              {busy ? 'Saving…' : 'Save and continue'}
            </button>
          </form>
        ) : (
          <TwoFactorSetup onDone={async () => { await refreshUser(); toast.success('Two-factor sign-in is on.'); }} />
        )}

        <button type="button" onClick={logout} className="mt-6 text-xs font-semibold text-ink-secondary hover:text-ink-primary">
          Sign out
        </button>
      </div>
    </div>
  );
};

export default AccountSetupPage;
