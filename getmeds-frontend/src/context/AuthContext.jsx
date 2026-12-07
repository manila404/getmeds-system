import React, { createContext, useState, useEffect, useContext } from 'react';
import client from '../api/client';
import toast from 'react-hot-toast';
import { roleLabel } from '../constants/roles';
import { clearAllDrafts } from '../hooks/useFormDraft';
import { noteSignedIn, markSignedOut, markExpired, loadAccounts, nextSignedIn, switchTo } from '../auth/accountsHere';

export const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(localStorage.getItem('token'));
  const [isLoading, setIsLoading] = useState(true);
  // Oct 2, 2026: true while the server could not be reached to check the saved
  // login. The session is kept and the check is retried — see below.
  const [connectionError, setConnectionError] = useState(false);

  useEffect(() => {
    if (!token) {
      setIsLoading(false);
      return undefined;
    }

    let cancelled = false;
    let timer;

    // Oct 2, 2026: any failure here used to call logout(), so a brief database
    // problem or a dropped connection at page load signed the person out.
    // Only the server saying the login itself is invalid (401) does that now.
    // Anything else — no connection, 503, a timeout — keeps the saved login and
    // tries again, with the screen saying so (see SessionLoading in App.jsx).
    const fetchUser = async (attempt = 0) => {
      try {
        const { data } = await client.get('/api/auth/me');
        if (cancelled) return;
        setUser(data.data.user);
        noteSignedIn(data.data.user, token);
        setConnectionError(false);
        setIsLoading(false);
      } catch (error) {
        if (cancelled) return;
        if (error.response?.status === 401) {
          markExpired(token);
          logout({ expired: true });
          setIsLoading(false);
          return;
        }
        console.error('Could not check the saved login, will retry', error.message);
        setConnectionError(true);
        timer = setTimeout(() => fetchUser(attempt + 1), Math.min(3000 * (attempt + 1), 15000));
      }
    };
    fetchUser();

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [token]);

  /**
   * Sep 12, 2026: notice when this account's role changes underneath us.
   *
   * The effect above runs only when the TOKEN changes — on login, or a full
   * page load. So an admin changing someone's role reached the server
   * immediately (requireAuth re-reads the user on every request) but never
   * reached that person's open tab: their badge, their navigation and every
   * route guard kept using the role they had when they signed in.
   *
   * The visible symptom was an admin changing a role, watching nothing happen,
   * and changing it again. The database was right the whole time.
   *
   * Checked on focus rather than only on a timer, because the realistic
   * sequence is someone being told "I've changed your role" and switching back
   * to the tab. The interval is the backstop for a tab left open all day.
   *
   * Deliberately does NOT log out on failure: a transient network error is not
   * a revoked session, and signing someone out mid-order to be safe is worse
   * than being a minute late to a role change. The 401 path that DOES mean
   * "your account was disabled" is already handled by the API client.
   */
  useEffect(() => {
    if (!token) return undefined;

    let cancelled = false;

    const recheck = async () => {
      try {
        const { data } = await client.get('/api/auth/me');
        const fresh = data.data.user;
        if (cancelled || !fresh) return;

        setUser((current) => {
          if (!current) return fresh;
          if (current.role === fresh.role) {
            // Dec 4, 2026: Admin may have required 2FA meanwhile; take the new flags without a toast.
            const same = ['totp_enabled', 'totp_required', 'must_change_password'].every((k) => current[k] === fresh[k]);
            return same ? current : fresh;
          }

          // Said out loud: the navigation and the pages available are about to
          // change, and without this it reads as the app breaking.
          toast(`Your role is now ${roleLabel(fresh.role)}. What you can see has changed.`, {
            icon: '🔑',
            duration: 6000,
          });
          return fresh;
        });
      } catch {
        // Ignored on purpose — see the note above.
      }
    };

    const onFocus = () => recheck();
    window.addEventListener('focus', onFocus);
    const timer = setInterval(recheck, 5 * 60_000);

    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      clearInterval(timer);
    };
  }, [token]);

  // Dec 7, 2026: another tab switched account or signed out: this tab follows, so it never shows one
  // account while acting as another.
  useEffect(() => {
    const onStorage = (e) => { if (e.key === 'token' && e.newValue !== token) window.location.reload(); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [token]);

  // Dec 4, 2026: the server answered "set a new password / set up 2FA first" (api/client.js
  // dispatches it): re-read the account so App shows the setup screen.
  useEffect(() => {
    if (!token) return undefined;
    const onGate = () => { client.get('/api/auth/me').then(({ data }) => setUser(data.data.user)).catch(() => {}); };
    window.addEventListener('auth:gate', onGate);
    return () => window.removeEventListener('auth:gate', onGate);
  }, [token]);

  // Shared by login/quickLogin: both return the same { token, user }
  // payload, so the session is established the same way.
  const establishSession = (data) => {
    const { token: newToken, user: userData } = data;
    localStorage.setItem('token', newToken);
    noteSignedIn(userData, newToken);
    setToken(newToken);
    setUser(userData);
    return userData;
  };

  // Dec 4, 2026: with two-factor sign-in on, the password returns { mfa_required, mfa_token }
  // instead of a session; LoginPage then asks for the code and calls verifyTwoFactor.
  const login = async (email, password) => {
    const { data } = await client.post('/api/auth/login', { email, password });
    if (data.success && data.data.mfa_required) return { mfaRequired: true, mfaToken: data.data.mfa_token };
    if (data.success) return establishSession(data.data);
    throw new Error('Login failed');
  };

  const verifyTwoFactor = async (mfaToken, code) => {
    const { data } = await client.post('/api/auth/login/2fa', { mfa_token: mfaToken, code }, { skipAuthRedirect: true });
    if (data.success) return establishSession(data.data);
    throw new Error('Sign-in failed');
  };

  const quickLogin = async (target) => {
    const payload = typeof target === 'string' ? { email: target } : target;
    const { data } = await client.post('/api/test/quick-login', payload);
    if (data.success) return establishSession(data.data);
    throw new Error('Quick login failed');
  };

  // Dec 7, 2026: signing out of the account in use keeps it listed here as "Signed out"; the other
  // accounts on this browser stay signed in (signOutAll for every one).
  const logout = ({ expired = false } = {}) => {
    if (!expired && user) markSignedOut([user.id]);
    localStorage.removeItem('token');
    // Dec 4, 2026: unfinished form entries are kept per browser; signing out removes them (shared
    // computers). An EXPIRED session (api/client.js on 401) keeps them: that is what they are for.
    clearAllDrafts();
    setToken(null);
    setUser(null);
  };

  /** Signs every account on this browser out. */
  const signOutAll = () => {
    markSignedOut(loadAccounts().filter((a) => a.token).map((a) => a.id));
    logout({ expired: true });
    window.location.assign('/');
  };

  /** Signs one account out of this browser; the one in use: the next one opens, else the sign-in. */
  const signOutOf = (id) => {
    if (user && id === user.id) {
      markSignedOut([id]);
      const next = nextSignedIn(id);
      if (next) { switchTo(next.id); return; }
      logout({ expired: true });
      window.location.assign('/');
      return;
    }
    markSignedOut([id]);
  };

  // Sep 5, 2026: Profile Settings needs to update what the rest of the app
  // (Topbar's name/role display, the New Order form's Salesperson/Division
  // fields) sees immediately after a save, without a full page reload.
  // Re-fetching /me rather than trusting the profile-save response's user
  // object keeps this the single source of truth for "what does the session
  // currently look like" — the same call the initial-load effect above uses.
  const refreshUser = async () => {
    const { data } = await client.get('/api/auth/me');
    setUser(data.data.user);
    return data.data.user;
  };

  return (
    <AuthContext.Provider value={{ user, token, login, verifyTwoFactor, quickLogin, logout, signOutAll, signOutOf, refreshUser, adoptSession: establishSession, isLoading, connectionError }}>
      {children}
    </AuthContext.Provider>
  );
};

// ADD THIS EXPORT:
export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
