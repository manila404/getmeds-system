import React, { useState, useRef, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../../hooks/useAuth';
import { useNotifications } from '../../hooks/useNotifications';
import { useAlertSounds } from '../../hooks/useAlertSounds';
import { usePushNotifications } from '../../hooks/usePushNotifications';
import toast from 'react-hot-toast';
import { isAlertSoundOn, setAlertSoundOn, playAlertSound, isAlertSoundLocked, onAlertSoundLockChange, unlockAlertSound } from '../../utils/alertSound';
import NotificationBell from '../ui/NotificationBell';
import ConfirmDialog from '../ui/ConfirmDialog';
import client from '../../api/client';
import {
  LogOut,
  User,
  CheckCheck,
  Package,
  Clock,
  AlertTriangle,
  Menu,
  Search,
  Settings,
  ChevronDown,
  Users,
  Pill,
  Loader2,
  Volume2,
  VolumeX,
  Smartphone,
  BellRing,
  X
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { formatPHT } from '../../utils/dateUtils';
import { roleLabel } from '../../constants/roles';

const roleBadgeStyles = {
  medrep: 'bg-getmeds-blue/10 text-getmeds-blue-dark border-getmeds-blue/30',
  finance: 'bg-pharmacy-green/15 text-pharmacy-green-dark border-pharmacy-green/30',
  dispatch: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  management: 'bg-purple-50 text-purple-800 border-purple-200',
  admin: 'bg-slate-900 text-white border-slate-900',
};

const Topbar = ({ onToggleSidebar }) => {
  const { user, logout } = useAuth();
  const { notifications, unreadCount, markAsRead, markAllAsRead, isLoading: notificationsLoading } = useNotifications();
  // Nov 27, 2026: the "order on hold" / "order to approve" sounds.
  useAlertSounds({ role: user?.role, notifications, notificationsLoaded: !notificationsLoading });
  const [soundOn, setSoundOn] = useState(isAlertSoundOn);
  // Nov 27, 2026 (2): the browser blocks sound until the page is clicked once.
  // Until then, a button beside the bell says so (the click itself unlocks it).
  const [soundLocked, setSoundLocked] = useState(isAlertSoundLocked);
  useEffect(() => onAlertSoundLockChange(() => setSoundLocked(isAlertSoundLocked())), []);
  const soundRole = ['medrep', 'team_lead', 'finance', 'management', 'dispatch'].includes(String(user?.role || '').toLowerCase());
  const [isLogoutDialogOpen, setIsLogoutDialogOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  // Sep 5, 2026: the user identity block became a dropdown (Profile
  // Settings + Sign Out) rather than a standalone logout icon — see the
  // render below.
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const dropdownRef = useRef(null);
  const userMenuRef = useRef(null);
  const navigate = useNavigate();

  // Sep 19, 2026: the search box itself has existed since before this —
  // this is the first time it's ever had a value, a handler, or an endpoint
  // behind it. Debounced so typing "amoxicillin" doesn't fire six requests.
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isMobileSearchOpen, setIsMobileSearchOpen] = useState(false);
  const searchRef = useRef(null);
  const mobileSearchRef = useRef(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(searchQuery.trim()), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  const { data: searchData, isFetching: isSearching } = useQuery({
    queryKey: ['global-search', debouncedQuery],
    queryFn: () => client.get('/api/search', { params: { q: debouncedQuery } }).then((r) => r.data),
    enabled: debouncedQuery.length >= 2,
    staleTime: 15000,
  });
  const searchResults = searchData?.data || { orders: [], customers: [], products: [] };
  const hasSearchResults =
    (searchResults.orders?.length || 0) + (searchResults.customers?.length || 0) + (searchResults.products?.length || 0) > 0;

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (searchRef.current && !searchRef.current.contains(e.target)) setIsSearchOpen(false);
      if (mobileSearchRef.current && !mobileSearchRef.current.contains(e.target)) {
        setIsMobileSearchOpen(false);
      }
    };
    if (isSearchOpen || isMobileSearchOpen) document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isSearchOpen, isMobileSearchOpen]);

  const goToOrder = (order) => {
    setIsSearchOpen(false);
    setSearchQuery('');
    // The route (and GET /api/orders/:id) takes the numeric row id, not the
    // human-readable order number — every other working order link in this
    // app uses order.id; this one didn't, and 500'd on click. Fixed here and
    // everywhere else that copied the same wrong assumption.
    navigate(`/orders/${order.id}`);
  };

  // Close notification popover on outside click
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
        setIsNotificationsOpen(false);
      }
    };
    if (isNotificationsOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isNotificationsOpen]);

  // Same click-outside pattern as the notifications popover above, scoped
  // to its own ref so opening one never closes the other.
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target)) {
        setIsUserMenuOpen(false);
      }
    };
    if (isUserMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isUserMenuOpen]);

  const handleNotificationClick = (n) => {
    if (!n.is_read) {
      markAsRead(n.id);
    }
    setIsNotificationsOpen(false);
    if (n.order_id) {
      navigate(`/orders/${n.order_id}`);
      return;
    }
    // Dec 3, 2026: notices that are not about an order (Marketing Activities) carry their own link.
    try {
      const p = typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload;
      if (p && typeof p.link === 'string' && p.link.startsWith('/')) navigate(p.link);
    } catch { /* no link */ }
  };

  const formatTimestamp = (dateStr) => {
    return formatPHT(dateStr, 'timeline');
  };

  const roleKey = (user?.role || '').toLowerCase();
  const push = usePushNotifications();
  const showPhonePushToggle = roleKey === 'medrep' || roleKey === 'team_lead';
  const roleBadgeStyle = roleBadgeStyles[roleKey] || 'bg-slate-100 text-slate-800 border-slate-200';
  const hasExceptionAlert = notifications?.some(n => !n.is_read && (n.message?.toLowerCase().includes('exception') || n.message?.toLowerCase().includes('hold')));

  const renderSearchResults = () => (
    <div className="bg-white rounded-xl shadow-xl border border-slate-200 py-1.5 max-h-96 overflow-y-auto animate-in fade-in slide-in-from-top-2 duration-150">
      {isSearching && !hasSearchResults ? (
        <div className="py-8 flex items-center justify-center gap-2 text-xs text-ink-secondary">
          <Loader2 size={14} className="animate-spin" /> Searching…
        </div>
      ) : !hasSearchResults ? (
        <div className="py-8 text-center text-xs text-ink-secondary">
          No matches for &ldquo;{searchQuery.trim()}&rdquo;
        </div>
      ) : (
        <>
          {searchResults.orders?.length > 0 && (
            <div className="pb-1.5">
              <p className="px-3.5 pt-1.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-ink-secondary">Orders</p>
              {searchResults.orders.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => {
                    goToOrder(o);
                    setIsMobileSearchOpen(false);
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3.5 py-2 text-left hover:bg-surface transition-colors"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-getmeds-blue truncate">
                      {o.getmeds_order_id}{o.zoho_so_number ? <span className="font-normal text-ink-secondary"> · {o.zoho_so_number}</span> : null}
                    </span>
                    <span className="block text-[11px] text-ink-secondary truncate">
                      {o.customer_name || '—'}{o.intake_receiver ? <> · <span className="text-ink-primary">Receiver: {o.intake_receiver}</span></> : null}
                    </span>
                  </span>
                  <span className="shrink-0 text-[11px] font-medium text-ink-secondary">
                    ₱{(Number(o.total_amount) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}
                  </span>
                </button>
              ))}
            </div>
          )}
          {searchResults.customers?.length > 0 && (
            <div className="pb-1.5 border-t border-slate-100">
              <p className="px-3.5 pt-1.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-ink-secondary">Clients</p>
              {searchResults.customers.map((c) => (
                <div key={c.id} className="flex items-center gap-2 px-3.5 py-2">
                  <Users size={13} className="text-ink-secondary shrink-0" />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-ink-primary truncate">{c.name}</span>
                    {c.contact_number && <span className="block text-[11px] text-ink-secondary truncate">{c.contact_number}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}
          {searchResults.products?.length > 0 && (
            <div className="border-t border-slate-100">
              <p className="px-3.5 pt-1.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-ink-secondary">Products</p>
              {searchResults.products.map((p) => (
                <div key={p.id} className="flex items-center gap-2 px-3.5 py-2">
                  <Pill size={13} className="text-ink-secondary shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-medium text-ink-primary truncate">{p.name}</span>
                    {p.sku && <span className="block text-[11px] text-ink-secondary truncate">SKU: {p.sku}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}
          <p className="px-3.5 pt-1.5 text-[10px] text-ink-secondary/70 border-t border-slate-100">
            Clients and products aren&rsquo;t clickable yet — open Order or Products from the menu to work with them.
          </p>
        </>
      )}
    </div>
  );

  return (
    <header className="relative h-16 bg-white border-b border-slate-200 flex items-center justify-between px-3 sm:px-6 shadow-2xs z-20 flex-shrink-0">
      {/* Mobile Search Overlay */}
      {isMobileSearchOpen && (
        <div ref={mobileSearchRef} className="absolute inset-0 bg-white z-30 px-3 flex items-center gap-2 border-b border-slate-200">
          <button
            type="button"
            onClick={() => {
              setIsMobileSearchOpen(false);
              setIsSearchOpen(false);
            }}
            className="p-1.5 text-ink-secondary hover:text-ink-primary hover:bg-surface rounded-lg transition-colors"
            aria-label="Close search"
          >
            <X size={20} />
          </button>
          <div className="relative flex-1">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="search"
              autoFocus
              placeholder="Search orders, clients, products..."
              aria-label="Search"
              value={searchQuery}
              onChange={(e) => { setSearchQuery(e.target.value); setIsSearchOpen(true); }}
              onFocus={() => setIsSearchOpen(true)}
              onKeyDown={(e) => { if (e.key === 'Escape') { setIsMobileSearchOpen(false); setIsSearchOpen(false); } }}
              className="w-full pl-9 pr-8 py-2 rounded-full border border-slate-200 bg-slate-50 text-xs text-ink-primary placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-getmeds-blue/40 focus:bg-white transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-ink-primary"
              >
                <X size={14} />
              </button>
            )}
          </div>
          {isSearchOpen && searchQuery.trim().length >= 2 && (
            <div className="absolute top-full left-3 right-3 mt-1.5 z-50">
              {renderSearchResults()}
            </div>
          )}
        </div>
      )}

      {/* Left Area: Mobile Hamburger Button */}
      <div className="flex items-center space-x-2 sm:space-x-3">
        {/* Hamburger Menu Button (visible on mobile / tablet < lg) */}
        <button
          type="button"
          onClick={onToggleSidebar}
          className="lg:hidden p-2 rounded-lg text-ink-secondary hover:text-ink-primary hover:bg-surface focus:outline-none focus:ring-2 focus:ring-getmeds-blue transition-colors"
          aria-label="Open sidebar navigation"
          title="Toggle Navigation Menu"
        >
          <Menu size={22} />
        </button>
      </div>

      {/* Right Area: Mobile Search Toggle, Notification Bell & User Identity */}
      <div className="flex items-center space-x-1.5 sm:space-x-4">
        {/* Mobile Search Toggle Button */}
        <button
          type="button"
          onClick={() => {
            setIsMobileSearchOpen(true);
            setIsSearchOpen(true);
          }}
          className="md:hidden p-2 rounded-lg text-ink-secondary hover:text-ink-primary hover:bg-surface focus:outline-none focus:ring-2 focus:ring-getmeds-blue transition-colors"
          aria-label="Open search"
          title="Search"
        >
          <Search size={20} />
        </button>

        {/* Global Search (Desktop) */}
        <div className="relative hidden md:block" ref={searchRef}>
          <Search
            size={16}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
          />
          <input
            type="search"
            placeholder="Search orders, clients, products..."
            aria-label="Search"
            value={searchQuery}
            onChange={(e) => { setSearchQuery(e.target.value); setIsSearchOpen(true); }}
            onFocus={() => setIsSearchOpen(true)}
            onKeyDown={(e) => { if (e.key === 'Escape') setIsSearchOpen(false); }}
            className="w-48 lg:w-72 pl-9 pr-4 py-2 rounded-full border border-slate-100 bg-slate-50 text-xs text-ink-primary placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-getmeds-blue/40 focus:border-getmeds-blue/40 focus:bg-white transition-colors"
          />
          {isSearchOpen && searchQuery.trim().length >= 2 && (
            <div className="absolute top-full left-0 mt-1.5 w-80 z-50">
              {renderSearchResults()}
            </div>
          )}
        </div>

        {/* Nov 27, 2026 (2): sound alerts are on, but the browser has not let this page play them yet. */}
        {soundRole && soundOn && soundLocked && (
          <button
            type="button"
            onClick={() => {
              unlockAlertSound();
              playAlertSound(['finance', 'management'].includes(roleKey) ? 'approval' : 'hold', { force: true });
            }}
            title="Your browser plays sound only after you click on the page once"
            className="hidden sm:inline-flex items-center gap-1.5 mr-1 px-2.5 py-1 rounded-full border border-amber-300 bg-amber-50 text-amber-900 text-xs font-semibold hover:bg-amber-100 animate-pulse"
          >
            <Volume2 size={14} /> Click to turn on sound
          </button>
        )}

        {/* Notification Bell & Dropdown */}
        <div ref={dropdownRef}>
          <NotificationBell
            count={unreadCount}
            hasException={hasExceptionAlert}
            onClick={() => setIsNotificationsOpen(!isNotificationsOpen)}
          />

          {isNotificationsOpen && (
            <div className="absolute top-full right-2 sm:right-6 w-[calc(100vw-1rem)] sm:w-96 max-w-[380px] bg-white rounded-xl shadow-xl border border-slate-200 py-2 z-50 animate-in fade-in slide-in-from-top-2 duration-150">
              <div className="px-4 py-2.5 border-b border-slate-100 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <h4 className="text-sm font-semibold text-ink-primary">Alerts & Notifications</h4>
                  {unreadCount > 0 && (
                    <span className="bg-getmeds-blue/15 text-getmeds-blue-dark text-xs px-2 py-0.5 rounded-full font-semibold">
                      {unreadCount} new
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-3">
                  {/* Nov 27, 2026: alert sounds on/off (this browser). Turning them on plays a sample. */}
                  <button
                    type="button"
                    onClick={() => {
                      const next = !soundOn;
                      setAlertSoundOn(next);
                      setSoundOn(next);
                      if (next) playAlertSound(['finance', 'management'].includes(roleKey) ? 'approval' : 'hold', { force: true });
                    }}
                    title={soundOn ? 'Alert sounds are on — click to turn off' : 'Alert sounds are off — click to turn on'}
                    className="text-xs text-ink-secondary hover:text-ink-primary flex items-center gap-1 font-medium"
                  >
                    {soundOn ? <Volume2 size={14} /> : <VolumeX size={14} />} Sound {soundOn ? 'on' : 'off'}
                  </button>
                  {unreadCount > 0 && (
                    <button
                      onClick={() => markAllAsRead()}
                      className="text-xs text-getmeds-blue hover:text-getmeds-blue-dark flex items-center gap-1 font-medium"
                    >
                      <CheckCheck size={14} /> Mark all
                    </button>
                  )}
                </div>
              </div>

              <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
                {showPhonePushToggle && (push.isSupported || push.needsIosInstall || push.needsAndroidChromeSwitch) && (
                  <div className="px-3.5 py-2.5 bg-sky-50/70 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Smartphone size={14} className="text-sky-700 shrink-0" />
                      <div className="min-w-0">
                        <p className="text-[11px] font-semibold text-sky-950 truncate">
                          Phone notification bar alerts
                        </p>
                        <p className="text-[10px] text-sky-800 leading-tight">
                          {push.isSubscribed
                            ? 'Active for held orders on this device'
                            : push.needsIosSafariSwitch
                              ? 'Open in Safari → Share → Add to Home Screen'
                              : push.needsIosInstall
                                ? 'Tap Share → Add to Home Screen on iPhone first'
                                : push.needsAndroidChromeSwitch
                                  ? 'Open in Chrome (⋮ → Open in Chrome) to enable'
                                  : push.permission === 'denied'
                                    ? 'Blocked in browser site settings'
                                    : 'Get alerted even when minimized'}
                        </p>
                      </div>
                    </div>
                    {!push.needsIosInstall && !push.needsAndroidChromeSwitch && push.permission !== 'denied' && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        {push.isSubscribed ? (
                          <button
                            type="button"
                            disabled={push.isBusy}
                            onClick={async () => {
                              const r = await push.sendTestPush();
                              if (r.ok) toast.success('Test notification sent to this device.');
                              else if (r.message) toast.error(r.message);
                            }}
                            className="px-2 py-1 rounded-md text-[10px] font-semibold bg-white border border-sky-200 text-sky-900 hover:bg-sky-100"
                          >
                            Test
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={push.isBusy}
                            onClick={async () => {
                              const r = await push.enablePush();
                              if (r.ok) toast.success('Phone alerts enabled!');
                              else if (r.message) toast.error(r.message);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-semibold bg-getmeds-blue text-white hover:bg-getmeds-blue-dark"
                          >
                            <BellRing size={11} /> Enable
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {notifications && notifications.length > 0 ? (
                  notifications.map((n) => {
                    const isException = n.message?.toLowerCase().includes('exception') || n.message?.toLowerCase().includes('hold');
                    return (
                      <div
                        key={n.id}
                        onClick={() => handleNotificationClick(n)}
                        className={`p-3 hover:bg-surface cursor-pointer transition-colors flex items-start gap-3 ${
                          !n.is_read ? (isException ? 'bg-state-error-light/50' : 'bg-getmeds-blue/5') : ''
                        }`}
                      >
                        <div className={`mt-0.5 p-1.5 rounded-full ${
                          !n.is_read 
                            ? (isException ? 'bg-state-error-light text-state-error' : 'bg-getmeds-blue/15 text-getmeds-blue')
                            : 'bg-slate-100 text-ink-secondary'
                        }`}>
                          {isException ? <AlertTriangle size={14} /> : <Package size={14} />}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className={`text-xs ${!n.is_read ? 'font-semibold text-ink-primary' : 'text-ink-secondary'} leading-snug`}>
                            {n.message}
                          </p>
                          <div className="flex items-center gap-1 mt-1 text-[11px] text-ink-secondary/70">
                            <Clock size={11} />
                            <span>{formatTimestamp(n.sent_at)}</span>
                          </div>
                        </div>
                        {!n.is_read && (
                          <div className={`w-2 h-2 rounded-full mt-1.5 flex-shrink-0 ${isException ? 'bg-state-error' : 'bg-getmeds-blue'}`} />
                        )}
                      </div>
                    );
                  })
                ) : (
                  <div className="py-8 text-center text-xs text-ink-secondary">
                    No active notifications or alerts
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        
        {/* User Identity Display — click to open Profile Settings / Sign Out */}
        <div className="relative border-l pl-2 sm:pl-4 border-slate-200" ref={userMenuRef}>
          <button
            type="button"
            onClick={() => setIsUserMenuOpen((v) => !v)}
            aria-haspopup="true"
            aria-expanded={isUserMenuOpen}
            className="flex items-center space-x-1.5 sm:space-x-3 rounded-lg py-1 pr-1 hover:bg-surface transition-colors focus:outline-none focus:ring-2 focus:ring-getmeds-blue/40"
          >
            <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-getmeds-blue/15 border border-getmeds-blue/30 flex items-center justify-center text-getmeds-blue flex-shrink-0">
              <User size={16} />
            </div>
            <div className="flex flex-col items-start min-w-0">
              <span className="text-xs sm:text-sm font-medium text-ink-primary leading-tight truncate max-w-[70px] sm:max-w-[140px]">
                {user?.name}
              </span>
              <div className="hidden sm:flex items-center gap-1.5 mt-0.5">
                <span className={`inline-flex items-center px-1.5 sm:px-2 py-0.5 rounded text-[9px] sm:text-[10px] font-bold uppercase tracking-wider border ${roleBadgeStyle}`}>
                  {roleLabel(user?.role)}
                </span>
              </div>
            </div>
            <ChevronDown
              size={14}
              className={`text-ink-secondary shrink-0 transition-transform ${isUserMenuOpen ? 'rotate-180' : ''}`}
            />
          </button>

          {isUserMenuOpen && (
            <div className="absolute top-full right-0 mt-1.5 w-56 max-w-[calc(100vw-1rem)] bg-white rounded-xl shadow-xl border border-slate-200 py-1.5 z-50 animate-in fade-in slide-in-from-top-2 duration-150">
              <div className="px-3.5 py-2 border-b border-slate-100">
                <p className="text-sm font-semibold text-ink-primary truncate">{user?.name}</p>
                <p className="text-xs text-ink-secondary truncate">{user?.email}</p>
                <div className="mt-1 sm:hidden">
                  <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider border ${roleBadgeStyle}`}>
                    {roleLabel(user?.role)}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsUserMenuOpen(false);
                  navigate('/profile');
                }}
                className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-sm text-ink-primary hover:bg-surface transition-colors"
              >
                <Settings size={15} className="text-ink-secondary" />
                Profile Settings
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsUserMenuOpen(false);
                  setIsLogoutDialogOpen(true);
                }}
                className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-sm text-state-error hover:bg-state-error-light transition-colors"
              >
                <LogOut size={15} />
                Sign Out
              </button>
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={isLogoutDialogOpen}
        onClose={() => setIsLogoutDialogOpen(false)}
        onConfirm={logout}
        title="Sign Out Confirmation"
        message="Are you sure you want to sign out of the Getmeds system?"
        confirmText="Sign Out"
        cancelText="Cancel"
        variant="danger"
      />
    </header>
  );
};

export default Topbar;
