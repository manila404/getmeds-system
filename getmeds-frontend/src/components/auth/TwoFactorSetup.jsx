import React, { useEffect, useState } from 'react';
import client from '../../api/client';

/**
 * Turn on two-factor sign-in (Dec 4, 2026): scan the QR in an authenticator app (Google
 * Authenticator, Microsoft Authenticator, Authy…), then type the first 6-digit code it shows.
 * Used by Profile Settings and by the "set up 2FA first" screen an admin can require.
 */
const TwoFactorSetup = ({ onDone, onCancel }) => {
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    client.get('/api/auth/2fa/setup')
      .then(({ data }) => { if (!cancelled) setSetup(data.data); })
      .catch((err) => { if (!cancelled) setError(err.response?.data?.error?.message || 'Could not start the setup.'); });
    return () => { cancelled = true; };
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await client.post('/api/auth/2fa/enable', { code });
      await onDone?.();
    } catch (err) {
      setError(err.response?.data?.error?.message || 'Could not turn on two-factor sign-in.');
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <ol className="list-decimal pl-5 space-y-1 text-sm text-ink-secondary">
        <li>Open an authenticator app on your phone (Google Authenticator, Microsoft Authenticator or Authy).</li>
        <li>Add an account and scan this QR code.</li>
        <li>Type the 6-digit code the app shows.</li>
      </ol>

      <div className="flex flex-col sm:flex-row items-center gap-4">
        <div className="w-[180px] h-[180px] shrink-0 rounded-lg border border-slate-200 bg-white flex items-center justify-center">
          {setup ? <img src={setup.qr} alt="QR code for your authenticator app" className="w-[170px] h-[170px]" /> : <span className="text-xs text-ink-secondary">Loading…</span>}
        </div>
        {setup && (
          <div className="text-xs text-ink-secondary space-y-1 min-w-0">
            <p>Can't scan it? Enter this key in the app instead:</p>
            <p className="font-mono text-sm text-ink-primary break-all select-all">{setup.secret}</p>
          </div>
        )}
      </div>

      <div>
        <label htmlFor="totp-setup-code" className="block text-[13px] font-semibold text-ink-primary mb-1.5">6-digit code</label>
        <input
          id="totp-setup-code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          required
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          className="w-40 px-3 py-2 rounded-lg border border-slate-300 text-lg tracking-[0.3em] font-mono focus:outline-none focus:ring-2 focus:ring-getmeds-blue"
        />
      </div>

      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}

      <div className="flex gap-2">
        <button type="submit" disabled={busy || !setup || code.length !== 6} className="px-4 py-2 rounded-lg bg-getmeds-blue text-white text-sm font-semibold hover:bg-getmeds-blue-hover disabled:opacity-50">
          {busy ? 'Checking…' : 'Turn on'}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={busy} className="px-4 py-2 rounded-lg border border-slate-200 text-sm font-semibold text-ink-secondary hover:bg-surface">
            Cancel
          </button>
        )}
      </div>
    </form>
  );
};

export default TwoFactorSetup;
