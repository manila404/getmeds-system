import React, { useState } from 'react';
import { useAuth } from '../hooks/useAuth';
import client from '../api/client';
import toast from 'react-hot-toast';
import { UserRound, ShieldCheck, Loader2, BellRing, Smartphone } from 'lucide-react';
import { usePushNotifications } from '../hooks/usePushNotifications';
import { DIVISIONS, SUB_DIVISIONS_BY_DIVISION } from '../constants/divisions';
import { roleLabel } from '../constants/roles';
import TwoFactorSetup from '../components/auth/TwoFactorSetup';

/**
 * Profile Settings — Sep 5, 2026.
 *
 * A signed-in user editing their own account: display name, division,
 * sub-division, and password. Reachable via the Topbar's user menu
 * (Topbar.jsx) for every role — this page has no allowedRoles restriction
 * in App.jsx, since "edit my own account" is not a role-gated action.
 *
 * Deliberately NOT here: first/middle/last legal name (set when an admin
 * creates the account, not shown or used anywhere else, so there's nothing this page
 * would keep in sync by exposing them), email (the login identifier —
 * changing it safely needs its own verification step), and role (an
 * admin-only decision, made from /admin/users).
 *
 * The Division/Display Name pair matters beyond cosmetics: `salesperson` is
 * a GENERATED column, "<division> | <display name>", and it's the exact
 * value LiveZohoAdapter puts on every Sales Order this account creates —
 * see the column comment in schema.pg.sql. Editing either field here
 * changes what gets sent to Zoho on the next order, which is why both are
 * shown next to a live preview of the resulting Salesperson string.
 */
const MIN_PASSWORD_LENGTH = 8;

const inputClass =
  'w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm text-ink-primary focus:outline-none focus:border-getmeds-blue focus:ring-1 focus:ring-getmeds-blue shadow-2xs transition-colors disabled:bg-surface disabled:text-ink-secondary';
const readOnlyPillClass =
  'w-full bg-surface border border-slate-200 rounded-lg px-3 py-2 text-sm font-semibold text-ink-primary flex items-center gap-2';

const Field = ({ label, required, help, children }) => (
  <div>
    <label className="block text-xs font-bold uppercase tracking-wide text-ink-secondary mb-1.5">
      {label} {required && <span className="text-state-error">*</span>}
    </label>
    {children}
    {help && <p className="text-[11px] text-ink-secondary mt-1">{help}</p>}
  </div>
);

const buildSalesperson = (division, displayName) => {
  const d = (division || '').trim();
  const n = (displayName || '').trim();
  return d && n ? `${d} | ${n}` : '';
};

/** Dec 4, 2026: two-factor sign-in on/off for your own account. */
const TwoFactorCard = ({ user, refreshUser }) => {
  const [setting, setSetting] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [form, setForm] = useState({ password: '', code: '' });
  const [busy, setBusy] = useState(false);
  const on = !!user?.totp_enabled;

  const turnOff = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await client.post('/api/auth/2fa/disable', form);
      await refreshUser();
      toast.success('Two-factor sign-in is off.');
      setDisabling(false);
      setForm({ password: '', code: '' });
    } catch (err) {
      toast.error(err.response?.data?.error?.message || 'Could not turn it off.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-6 sm:p-8 space-y-4">
      <div className="flex items-center gap-2.5 pb-2 border-b border-slate-100">
        <div className="w-7 h-7 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
          <Smartphone size={16} />
        </div>
        <h2 className="text-base font-bold text-ink-primary">Two-factor sign-in</h2>
        <span className={`ml-auto text-xs font-semibold px-2 py-0.5 rounded-full ${on ? 'bg-pharmacy-green/15 text-pharmacy-green-dark' : 'bg-slate-100 text-ink-secondary'}`}>
          {on ? 'On' : 'Off'}
        </span>
      </div>
      <p className="text-sm text-ink-secondary">
        {on
          ? 'Signing in asks for a 6-digit code from the authenticator app on your phone, as well as your password.'
          : 'Add a 6-digit code from your phone to every sign-in, so a stolen password is not enough.'}
        {on && user?.totp_required ? ' Your administrator requires it on this account.' : ''}
      </p>

      {!on && !setting && (
        <button type="button" onClick={() => setSetting(true)} className="px-4 py-2 rounded-lg bg-getmeds-blue text-white text-xs font-bold hover:bg-getmeds-blue-dark">
          Set up two-factor sign-in
        </button>
      )}
      {!on && setting && (
        <TwoFactorSetup
          onCancel={() => setSetting(false)}
          onDone={async () => { await refreshUser(); setSetting(false); toast.success('Two-factor sign-in is on.'); }}
        />
      )}

      {on && !user?.totp_required && !disabling && (
        <button type="button" onClick={() => setDisabling(true)} className="px-4 py-2 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-ink-primary hover:bg-slate-50">
          Turn off
        </button>
      )}
      {on && disabling && (
        <form onSubmit={turnOff} className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
          <Field label="Password">
            <input type="password" autoComplete="current-password" required className={inputClass}
              value={form.password} onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))} />
          </Field>
          <Field label="Code from your app">
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} required className={`${inputClass} font-mono tracking-widest`}
              value={form.code} onChange={(e) => setForm((f) => ({ ...f, code: e.target.value.replace(/\D/g, '').slice(0, 6) }))} />
          </Field>
          <div className="sm:col-span-2 flex gap-2">
            <button type="submit" disabled={busy} className="px-4 py-2 rounded-lg bg-red-600 text-white text-xs font-bold hover:bg-red-700 disabled:opacity-50">
              {busy ? 'Turning off…' : 'Turn off two-factor sign-in'}
            </button>
            <button type="button" disabled={busy} onClick={() => setDisabling(false)} className="px-4 py-2 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-ink-primary hover:bg-slate-50">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

const ProfilePage = () => {
  const { user, refreshUser, adoptSession } = useAuth();
  const push = usePushNotifications();

  const [profileForm, setProfileForm] = useState({
    display_name: user?.name || '',
    division: user?.division || '',
    sub_division: user?.sub_division || '',
  });
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  const [passwordForm, setPasswordForm] = useState({
    current_password: '',
    new_password: '',
    confirm: '',
  });
  const [showPasswords, setShowPasswords] = useState(false);
  const [isSavingPassword, setIsSavingPassword] = useState(false);

  const salesperson = buildSalesperson(profileForm.division, profileForm.display_name);

  // Sep 5, 2026: an account may already carry a division from before this
  // became a fixed list (e.g. the seeded accounts' 'TEST'). Rather than
  // silently dropping it from the dropdown (which would either blank the
  // field or force a save to change it), it's added as its own option so
  // it stays visible and selectable until the user actually picks a real
  // one — updateProfile() on the backend allows keeping it unchanged but
  // rejects moving it to any OTHER off-list value.
  const legacyDivision = (user?.division || '').trim();
  const divisionOptions =
    legacyDivision && !DIVISIONS.includes(legacyDivision) ? [legacyDivision, ...DIVISIONS] : DIVISIONS;

  // null when the currently-selected Division has no fixed Sub-division
  // list — the field below renders free text in that case, same as always.
  const subDivisionOptions = SUB_DIVISIONS_BY_DIVISION[profileForm.division] || null;

  // Same legacy carve-out as Division just above, but only shown while the
  // form still has the account's ORIGINAL division selected — if the user
  // has switched to a different Division (which clears Sub-division via
  // handleDivisionChange below), the old value no longer means anything and
  // shouldn't be offered as if it still applied.
  // Sep 9, 2026: legacySubDivision / subDivisionSelectOptions are gone with the
  // dropdown they existed for. They prepended the account's current value to
  // the fixed list so an off-list value would not silently be lost on save —
  // a problem that only exists when there IS a list to be off.

  // Sep 5, 2026 (2): Sub-division's own options depend on which Division is
  // selected — clear it on every Division change so a value that doesn't
  // belong to the newly chosen Division is never silently carried over and
  // submitted.
  const handleDivisionChange = (e) => {
    setProfileForm((f) => ({ ...f, division: e.target.value, sub_division: '' }));
  };

  const handleProfileSubmit = async (e) => {
    e.preventDefault();
    const displayName = profileForm.display_name.trim();
    const division = profileForm.division.trim();
    if (!displayName || !division) {
      toast.error('Display Name and Division are required.');
      return;
    }

    setIsSavingProfile(true);
    try {
      await client.patch('/api/auth/profile', {
        display_name: displayName,
        division,
        sub_division: profileForm.sub_division.trim(),
      });
      // Re-fetches /me so the Topbar's name/role and the New Order form's
      // Salesperson/Division fields all pick up the change immediately,
      // without a page reload.
      await refreshUser();
      toast.success('Profile updated.');
    } catch (err) {
      toast.error(err.response?.data?.error?.message || 'Could not update profile.');
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handlePasswordSubmit = async (e) => {
    e.preventDefault();
    if (passwordForm.new_password.length < MIN_PASSWORD_LENGTH) {
      toast.error(`New password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (passwordForm.new_password !== passwordForm.confirm) {
      toast.error('The two new passwords do not match.');
      return;
    }

    setIsSavingPassword(true);
    try {
      const { data } = await client.patch('/api/auth/password', {
        current_password: passwordForm.current_password,
        new_password: passwordForm.new_password,
      });
      // Dec 4, 2026: a new password signs out every other device; this tab gets a fresh token.
      if (data.data?.token) adoptSession(data.data);
      toast.success('Password updated. Other devices were signed out.');
      setPasswordForm({ current_password: '', new_password: '', confirm: '' });
    } catch (err) {
      toast.error(err.response?.data?.error?.message || 'Could not update password.');
    } finally {
      setIsSavingPassword(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-ink-primary">Profile Settings</h1>
        <p className="text-sm text-ink-secondary mt-1">Manage your account details and password.</p>
      </div>

      {/* Profile Information */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-visible">
        <form onSubmit={handleProfileSubmit} className="p-6 sm:p-8 space-y-5">
          <div className="flex items-center gap-2.5 pb-2 border-b border-slate-100">
            <div className="w-7 h-7 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
              <UserRound size={16} />
            </div>
            <h2 className="text-base font-bold text-ink-primary">Profile Information</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Email">
              <span className={readOnlyPillClass}>{user?.email}</span>
            </Field>
            <Field label="Role" help="Set by an administrator.">
              <span className={`${readOnlyPillClass} capitalize`}>{roleLabel(user?.role)}</span>
            </Field>
          </div>

          <Field
            label="Display Name"
            required
            help="Shown throughout the app, and used to build your Salesperson name for Zoho."
          >
            <input
              type="text"
              value={profileForm.display_name}
              onChange={(e) => setProfileForm((f) => ({ ...f, display_name: e.target.value }))}
              className={inputClass}
              required
            />
          </Field>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Division" required>
              <select
                value={profileForm.division}
                onChange={handleDivisionChange}
                className={inputClass}
                required
              >
                <option value="">-- Select division --</option>
                {divisionOptions.map((d) => (
                  <option key={d} value={d}>
                    {d}
                    {d === legacyDivision && !DIVISIONS.includes(d) ? ' (current — not in standard list)' : ''}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Sub-division" help="Optional. Type any value — separate several with commas.">
              {/* Sep 9, 2026: free text, with the fixed lists demoted to
                  datalist suggestions — see constants/divisions.js for why. The
                  "(current — not in standard list)" carve-out that used to be
                  needed here is gone with the restriction it worked around:
                  when every value is accepted, no value is off-list. */}
              <input
                type="text"
                list="profile-sub-division-options"
                placeholder="e.g. GENSAN, or GENSAN, BAGUIO"
                value={profileForm.sub_division}
                onChange={(e) => setProfileForm((f) => ({ ...f, sub_division: e.target.value }))}
                className={inputClass}
              />
              {subDivisionOptions && (
                <datalist id="profile-sub-division-options">
                  {subDivisionOptions.map((sd) => (
                    <option key={sd} value={sd} />
                  ))}
                </datalist>
              )}
            </Field>
          </div>

          {/* Read-only: the database derives this from Division + Display
              name. */}
          <Field
            label="Salesperson"
            help="Built automatically from Division + Display Name — this is what's sent to Zoho on your Sales Orders."
          >
            <div className={readOnlyPillClass}>
              {salesperson || <span className="text-ink-secondary font-normal">Division | Display Name</span>}
            </div>
          </Field>

          <div className="flex justify-end pt-2">
            <button
              type="submit"
              disabled={isSavingProfile}
              className="flex items-center gap-2 px-6 py-2.5 bg-getmeds-blue text-white rounded-lg text-sm font-bold hover:bg-getmeds-blue-hover disabled:opacity-60 shadow-md shadow-getmeds-blue/20"
            >
              {isSavingProfile && <Loader2 size={15} className="animate-spin" />}
              Save Changes
            </button>
          </div>
        </form>
      </div>

      {/* Change Password */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-visible">
        <form onSubmit={handlePasswordSubmit} className="p-6 sm:p-8 space-y-5">
          <div className="flex items-center gap-2.5 pb-2 border-b border-slate-100">
            <div className="w-7 h-7 rounded-md bg-getmeds-blue/15 flex items-center justify-center text-getmeds-blue">
              <ShieldCheck size={16} />
            </div>
            <h2 className="text-base font-bold text-ink-primary">Change Password</h2>
          </div>

          <Field label="Current Password" required>
            <input
              type={showPasswords ? 'text' : 'password'}
              autoComplete="current-password"
              value={passwordForm.current_password}
              onChange={(e) => setPasswordForm((f) => ({ ...f, current_password: e.target.value }))}
              className={inputClass}
              required
            />
          </Field>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="New Password" required help={`At least ${MIN_PASSWORD_LENGTH} characters.`}>
              <input
                type={showPasswords ? 'text' : 'password'}
                autoComplete="new-password"
                minLength={MIN_PASSWORD_LENGTH}
                value={passwordForm.new_password}
                onChange={(e) => setPasswordForm((f) => ({ ...f, new_password: e.target.value }))}
                className={inputClass}
                required
              />
            </Field>
            <Field label="Confirm New Password" required>
              <input
                type={showPasswords ? 'text' : 'password'}
                autoComplete="new-password"
                value={passwordForm.confirm}
                onChange={(e) => setPasswordForm((f) => ({ ...f, confirm: e.target.value }))}
                className={inputClass}
                required
              />
            </Field>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-ink-secondary cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showPasswords}
              onChange={(e) => setShowPasswords(e.target.checked)}
              className="rounded border-slate-300 text-getmeds-blue focus:ring-getmeds-blue"
            />
            Show passwords
          </label>

          <div className="flex justify-end pt-2">
            <button
              type="submit"
              disabled={isSavingPassword}
              className="flex items-center gap-2 px-6 py-2.5 bg-getmeds-blue text-white rounded-lg text-sm font-bold hover:bg-getmeds-blue-hover disabled:opacity-60 shadow-md shadow-getmeds-blue/20"
            >
              {isSavingPassword && <Loader2 size={15} className="animate-spin" />}
              Update Password
            </button>
          </div>
        </form>
      </div>

      {/* Phone & Browser Notification Bar Alerts */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-visible">
        <div className="p-6 sm:p-8 space-y-4">
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-md bg-sky-100 flex items-center justify-center text-sky-700">
                <Smartphone size={16} />
              </div>
              <div>
                <h2 className="text-base font-bold text-ink-primary">Phone &amp; Browser Hold Alerts</h2>
                <p className="text-xs text-ink-secondary">
                  Show held-order alerts directly in your phone&apos;s notification bar even when the browser is minimized.
                </p>
              </div>
            </div>
            <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold border shrink-0 ${
              push.isSubscribed
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-slate-100 text-slate-600 border-slate-200'
            }`}>
              {push.isSubscribed ? 'Enabled on This Device' : 'Off on This Device'}
            </span>
          </div>

          {push.needsIosSafariSwitch ? (
            <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2.5 leading-relaxed">
              On iPhone / iPad, please open <strong>hub.getmeds.ph</strong> in <strong>Safari</strong> first, tap <strong>Share → Add to Home Screen</strong>, then open <strong>Getmeds Hub</strong> from your Home Screen icon to enable notification-bar alerts.
            </p>
          ) : push.needsIosInstall ? (
            <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2.5 leading-relaxed">
              On iPhone / iPad, Apple requires installing the web app first: tap <strong>Share → Add to Home Screen</strong>, open <strong>Getmeds Hub</strong> from your Home Screen icon, and then return here to enable alerts.
            </p>
          ) : push.needsAndroidChromeSwitch ? (
            <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2.5 leading-relaxed">
              You are viewing this inside an in-app browser. Tap menu (<strong>⋮ → Open in Chrome</strong>) to enable phone notification-bar alerts.
            </p>
          ) : !push.isSupported ? (
            <p className="text-xs text-ink-secondary">
              This browser does not support Web Push notifications. Use Chrome, Edge, or Safari (16.4+ on iOS Home Screen).
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              {push.isSubscribed ? (
                <>
                  <button
                    type="button"
                    disabled={push.isBusy}
                    onClick={async () => {
                      const r = await push.sendTestPush();
                      if (r.ok) toast.success('Test notification sent! Check your notification bar.');
                      else if (r.message) toast.error(r.message);
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-getmeds-blue text-white text-xs font-bold hover:bg-getmeds-blue-dark disabled:opacity-50"
                  >
                    <BellRing size={14} /> Send Test Alert
                  </button>
                  <button
                    type="button"
                    disabled={push.isBusy}
                    onClick={async () => {
                      const r = await push.disablePush();
                      if (r.ok) toast.success('Phone alerts turned off on this device.');
                      else if (r.message) toast.error(r.message);
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-ink-primary hover:bg-slate-50 disabled:opacity-50"
                  >
                    Turn Off on This Device
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={push.isBusy}
                  onClick={async () => {
                    const r = await push.enablePush();
                    if (r.ok) toast.success('Phone notification bar alerts enabled!');
                    else if (r.message) toast.error(r.message);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-getmeds-blue text-white text-xs font-bold hover:bg-getmeds-blue-dark disabled:opacity-50"
                >
                  <BellRing size={14} /> {push.isBusy ? 'Enabling…' : 'Enable Notification Bar Alerts'}
                </button>
              )}
              {push.subscriptionCount > 0 && (
                <span className="text-xs text-ink-secondary">
                  {push.subscriptionCount} active device{push.subscriptionCount === 1 ? '' : 's'} registered on your account
                </span>
              )}
            </div>
          )}

          {push.error && (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {push.error}
            </p>
          )}
        </div>
      </div>

      {/* Dec 4, 2026: two-factor sign-in */}
      <TwoFactorCard user={user} refreshUser={refreshUser} />
    </div>
  );
};

export default ProfilePage;
