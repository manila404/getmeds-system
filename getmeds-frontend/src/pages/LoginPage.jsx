import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate, useLocation, Link, Navigate } from 'react-router-dom';
import { switchTo, forget, markSignedOut, MAX_SIGNED_IN } from '../auth/accountsHere';
import { useAccountsHere, AccountRow } from '../components/auth/AccountsHere';
import ErrorMessage from '../components/ui/ErrorMessage';
import LoadingSpinner from '../components/ui/LoadingSpinner';
import { Eye, EyeOff, FlaskConical, ArrowRight } from 'lucide-react';
import employeeBg from '../assets/employee.jpg';
import SampleAccountsPicker from '../components/auth/SampleAccountsPicker';

const LoginPage = () => {
  const location = useLocation();
  // Dec 7, 2026: "Add another account" (and Sign in on a signed-out account) open this page with
  // ?add=1, the email filled in; the account in use stays signed in, to switch between.
  const [email, setEmail] = useState(location.state?.email || '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  // Sep 3, 2026: the reveal button on this page had no state and no onClick —
  // it was a static EyeOff icon over an input hard-coded to type="password",
  // so it looked like a control and did nothing, on local and on the deployed
  // site alike.
  const [showPassword, setShowPassword] = useState(false);
  // Dec 4, 2026: set when the password was right and the account uses two-factor sign-in.
  const [mfaToken, setMfaToken] = useState(null);
  const [code, setCode] = useState('');
  const { user, login, verifyTwoFactor, quickLogin } = useAuth();
  const navigate = useNavigate();
  const adding = Boolean(user) && new URLSearchParams(location.search).get('add') === '1';
  const here = useAccountsHere();
  const full = adding && here.filter((a) => a.token).length >= MAX_SIGNED_IN;
  // Signed in: the app opens afresh as the account just added, nothing of the other one on screen.
  const done = () => (adding ? window.location.assign('/dashboard') : navigate('/'));

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    setIsLoading(true);
    
    try {
      if (mfaToken) {
        await verifyTwoFactor(mfaToken, code);
        done();
        return;
      }
      const result = await login(email, password);
      if (result?.mfaRequired) {
        setMfaToken(result.mfaToken);
        setCode('');
        return;
      }
      done();
    } catch (err) {
      // An expired code step goes back to the password.
      if (err.response?.data?.error?.code === 'MFA_EXPIRED') { setMfaToken(null); setPassword(''); }
      if (mfaToken) setCode('');
      setError(err.response?.data?.error?.message || err.response?.data?.message || 'Failed to log in. Please check your credentials.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleTestHubLogin = async () => {
    setError(null);
    setIsLoading(true);
    try {
      if (quickLogin) {
        await quickLogin('admin@getmeds.ph');
      } else {
        await login('admin@getmeds.ph', 'demo123');
      }
      navigate('/dashboard');
    } catch (err) {
      try {
        await login('admin@getmeds.ph', 'demo123');
        navigate('/dashboard');
      } catch (fallbackErr) {
        setError(err.response?.data?.error?.message || err.response?.data?.message || 'God-Mode login failed');
      }
    } finally {
      setIsLoading(false);
    }
  };

  // Signed in already and not adding an account: nothing to do here.
  if (user && !adding && !isLoading) return <Navigate to="/dashboard" replace />;

  return (
    <div className="min-h-screen w-full flex font-sans relative overflow-y-auto bg-gray-900">
      
      {/* Full Screen Background Image */}
      <div 
        className="absolute inset-0 z-0 bg-cover bg-center"
        style={{ backgroundImage: `url(${employeeBg})` }}
      ></div>
      
      {/* Blue Shadow / Overlay */}
      <div className="absolute inset-0 z-0 bg-gradient-to-r from-getmeds-blue-dark/90 to-getmeds-blue/40 mix-blend-multiply"></div>
      <div className="absolute inset-0 z-0 bg-getmeds-blue-dark/30"></div> {/* Extra tint */}

      {/* Content Container */}
      <div className="relative z-10 flex flex-col md:flex-row items-center justify-center md:justify-between w-full min-h-screen max-w-7xl mx-auto px-4 py-8 sm:p-6 md:p-12">
        
        {/* Left Side: Texts */}
        <div className="flex-1 flex flex-col justify-center md:pr-10 text-white mb-6 md:mb-0 text-center md:text-left">
          <h1 className="text-3xl sm:text-4xl md:text-5xl font-semibold mb-2 sm:mb-4 tracking-tight leading-tight">
            Getmeds System
          </h1>
          <p className="text-sm sm:text-base md:text-lg text-blue-100/90 max-w-lg font-medium mx-auto md:mx-0">
            Your centralized portal for seamless order encoding and real-time tracking
          </p>
        </div>

        {/* Right Side: Login Form Container */}
        <div className="w-full max-w-[420px] bg-white rounded-2xl p-6 sm:p-8 md:p-10 shadow-2xl">
          
          <div className="w-full mx-auto">
            {/* Dec 3, 2026: the sample-accounts icon sits at the heading's right edge (local `npm run dev` only;
                a production build drops it). The heading stays centred. */}
            {/* z-30 puts this row (and the list that opens from it) above the form below; no transform on the
                icon's wrapper, since a transform would trap the list's z-index under the password field. */}
            <div className="relative z-30">
              <h2 className="text-2xl sm:text-[26px] font-semibold text-center text-ink-primary">
                Welcome Back!
              </h2>
              {import.meta.env.DEV && (
                <div className="absolute right-0 inset-y-0 flex items-center">
                  <SampleAccountsPicker
                    disabled={isLoading}
                    onPick={(e, p) => { setEmail(e); setPassword(p); setError(null); }}
                  />
                </div>
              )}
            </div>
            <p className="text-xs sm:text-[14px] text-ink-secondary text-center mt-1.5 mb-6 sm:mb-8">
              {adding ? 'Sign in to another account.' : 'We missed you! Please enter your details.'}
            </p>

            {adding && (
              <div className="mb-5 rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs text-ink-secondary">
                Adding another account. <b className="text-ink-primary">{user.name}</b> stays signed in: switch between them from your name at the top right.{' '}
                <Link to="/dashboard" className="font-semibold text-getmeds-blue hover:underline">Cancel</Link>
                {full && <p className="mt-1.5 font-semibold text-amber-700">At most {MAX_SIGNED_IN} accounts can be signed in here. Sign one out first.</p>}
              </div>
            )}

            {/* Dec 7, 2026: the accounts on this browser, as Google's sign-in lists them. */}
            {!adding && !mfaToken && here.length > 0 && (
              <div className="mb-6 overflow-hidden rounded-xl border border-slate-200">
                <p className="px-4 pt-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-secondary">Accounts on this browser</p>
                {here.map((a) => (
                  <div key={a.id} className="border-t border-slate-100">
                    <AccountRow account={a} busy={isLoading}
                      onOpen={() => switchTo(a.id)} onSignOut={() => markSignedOut([a.id])}
                      onSignIn={() => { setEmail(a.email || ''); setPassword(''); setError(null); }}
                      onRemove={() => forget(a.id)} />
                  </div>
                ))}
              </div>
            )}

            {import.meta.env.VITE_TEST_MODE === 'true' && (
              <div className="mb-6">
                <button
                  type="button"
                  onClick={handleTestHubLogin}
                  disabled={isLoading}
                  className="w-full py-2.5 px-4 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 font-semibold text-xs transition-all flex items-center justify-center gap-2 shadow-2xs group disabled:opacity-50"
                  title="Enter Test Hub"
                >
                  <FlaskConical size={16} className="text-amber-700 group-hover:rotate-12 transition-transform" />
                  <span>Enter Test Hub</span>
                  <ArrowRight size={14} className="text-amber-700 group-hover:translate-x-0.5 transition-transform" />
                </button>
              </div>
            )}

            <form className="space-y-6" onSubmit={handleSubmit}>
              <ErrorMessage message={error} onClose={() => setError(null)} />
              
              {mfaToken ? (
                <div className="space-y-2">
                  <label htmlFor="login-code" className="block text-[13px] font-semibold text-ink-primary">Authentication code</label>
                  <p className="text-xs text-ink-secondary">Enter the 6-digit code from the authenticator app on your phone.</p>
                  <input
                    id="login-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    autoFocus
                    required
                    maxLength={6}
                    placeholder="123456"
                    className="w-full px-4 py-3.5 rounded-xl border border-slate-200 text-lg tracking-[0.4em] text-center font-mono focus:outline-none focus:ring-2 focus:ring-getmeds-blue focus:border-transparent placeholder-ink-secondary/40"
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  />
                  <button
                    type="button"
                    onClick={() => { setMfaToken(null); setCode(''); setError(null); }}
                    className="text-xs font-semibold text-getmeds-blue hover:underline"
                  >
                    Use a different account
                  </button>
                  <p className="text-[11px] text-ink-secondary">Lost your phone? Ask your administrator to reset two-factor sign-in.</p>
                </div>
              ) : (
              <div className="space-y-4">
                <div>
                  <label className="block text-[13px] font-semibold text-ink-primary mb-1.5">Email</label>
                  <input
                    type="email"
                    required
                    placeholder="Enter your Email"
                    className="w-full px-4 py-3.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-getmeds-blue focus:border-transparent placeholder-ink-secondary/50"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                
                <div>
                  <label className="block text-[13px] font-semibold text-ink-primary mb-1.5">Password</label>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      autoComplete="current-password"
                      placeholder="Enter Password"
                      className="w-full px-4 py-3.5 pr-12 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-getmeds-blue focus:border-transparent placeholder-ink-secondary/50"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      className="absolute right-4 top-3.5 text-ink-secondary hover:text-ink-primary focus:outline-none focus:ring-2 focus:ring-getmeds-blue rounded"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {/*
                        Eye means "reveal", EyeOff means "hide" — the icon names
                        the action the click performs, matching the aria-label
                        beside it. Showing EyeOff while the label reads "Show
                        password" contradicts itself.
                      */}
                      {showPassword
                        ? <EyeOff className="h-5 w-5 mt-0.5" />
                        : <Eye className="h-5 w-5 mt-0.5" />}
                    </button>
                  </div>
                </div>
              </div>
              )}

              <div className="pt-4">
                <button
                  type="submit"
                  disabled={isLoading || full}
                  className="w-full bg-getmeds-blue text-white rounded-xl py-3.5 text-[15px] font-medium hover:bg-getmeds-blue-hover transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-getmeds-blue disabled:opacity-70 flex items-center justify-center shadow-lg shadow-getmeds-blue/25"
                >
                  {isLoading ? <LoadingSpinner size="sm" className="mr-2" /> : null}
                  {mfaToken ? 'Verify' : 'Sign in'}
                </button>
              </div>

              {/* Sep 11, 2026: there is no self-service sign-up. Accounts are
                  created by an admin on /admin/users and handed out, so all
                  someone without one needs to know is who to ask. */}
              <p className="text-[13px] text-ink-secondary text-center">
                Need an account? Ask your administrator.
              </p>
            </form>
          </div>

        </div>
      </div>
    </div>
  );
};

export default LoginPage;
