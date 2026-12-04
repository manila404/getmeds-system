import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import client from '../api/client';
import { useAuth } from './useAuth';

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function detectPushEnvironment() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      isSupported: false,
      isIos: false,
      isStandalone: false,
      isInAppBrowser: false,
      needsIosInstall: false,
      needsIosSafariSwitch: false,
      needsAndroidChromeSwitch: false,
    };
  }
  const ua = navigator.userAgent || '';
  const isIos = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator?.standalone === true);
  const isInAppBrowser = /FBAN|FBAV|Instagram|Line\/|Viber|WhatsApp|Messenger|MicroMessenger/i.test(ua);
  const isIosOtherBrowser = isIos && (/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua) || isInAppBrowser);
  const hasPushApi = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const needsIosInstall = isIos && !isStandalone;
  const needsIosSafariSwitch = needsIosInstall && isIosOtherBrowser;
  const needsAndroidChromeSwitch = !isIos && isInAppBrowser;
  return {
    isSupported: hasPushApi && !needsIosInstall && !needsAndroidChromeSwitch,
    isIos,
    isStandalone,
    isInAppBrowser,
    needsIosInstall,
    needsIosSafariSwitch,
    needsAndroidChromeSwitch,
  };
}

export function usePushNotifications() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const env = detectPushEnvironment();
  const [permission, setPermission] = useState(() => (
    typeof Notification !== 'undefined' ? Notification.permission : 'default'
  ));
  const [localEndpoint, setLocalEndpoint] = useState(null);
  const [deviceChecked, setDeviceChecked] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState(null);
  const syncedKeyRef = useRef(null);

  const configQuery = useQuery({
    queryKey: ['push-config', user?.id],
    queryFn: async () => (await client.get('/api/notifications/push/config')).data.data,
    enabled: Boolean(user?.id),
    staleTime: 60_000,
  });

  const publicKey = configQuery.data?.publicKey || null;
  const serverEndpoints = configQuery.data?.endpoints || [];
  const isSubscribed = Boolean(
    permission === 'granted' &&
    localEndpoint &&
    (serverEndpoints.length ? serverEndpoints.includes(localEndpoint) : configQuery.data?.subscribed)
  );

  // Inspect this browser's existing Service Worker subscription (per-device).
  useEffect(() => {
    if (!env.isSupported || !('serviceWorker' in navigator)) {
      setDeviceChecked(true);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const reg = await navigator.serviceWorker.getRegistration('/');
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (!cancelled) {
          setLocalEndpoint(sub ? sub.endpoint : null);
          setDeviceChecked(true);
        }
      } catch {
        if (!cancelled) setDeviceChecked(true);
      }
    })();
    return () => { cancelled = true; };
  }, [env.isSupported, user?.id]);

  // Keep this device synced quietly with backend if user already granted permission.
  useEffect(() => {
    if (!user?.id || !env.isSupported || !publicKey || !deviceChecked) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (localEndpoint && serverEndpoints.includes(localEndpoint)) return;

    const syncMarker = `${user.id}:${publicKey}:${localEndpoint || 'none'}`;
    if (syncedKeyRef.current === syncMarker) return;
    syncedKeyRef.current = syncMarker;

    let cancelled = false;
    (async () => {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        const readyReg = await navigator.serviceWorker.ready;
        let sub = await (readyReg || reg).pushManager.getSubscription();
        if (!sub) {
          sub = await (readyReg || reg).pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicKey),
          });
        }
        if (sub && !cancelled) {
          setLocalEndpoint(sub.endpoint);
          await client.post('/api/notifications/push/subscribe', { subscription: sub.toJSON() });
          qc.invalidateQueries({ queryKey: ['push-config', user.id] });
        }
      } catch {
        // Silent background sync — explicit enablePush surfaces errors to user.
      }
    })();

    return () => { cancelled = true; };
  }, [user?.id, env.isSupported, publicKey, deviceChecked, localEndpoint, serverEndpoints, qc]);

  const enablePush = useCallback(async () => {
    setError(null);
    if (env.needsIosSafariSwitch) {
      const msg = 'On iPhone: open hub.getmeds.ph in Safari first, tap Share → Add to Home Screen, then open Getmeds Hub from your home screen.';
      setError(msg);
      return { ok: false, reason: 'ios_safari_required', message: msg };
    }
    if (env.needsIosInstall) {
      const msg = 'On iPhone/iPad: tap Share → Add to Home Screen, then open Getmeds Hub from your Home Screen to enable alerts.';
      setError(msg);
      return { ok: false, reason: 'ios_install_required', message: msg };
    }
    if (env.needsAndroidChromeSwitch) {
      const msg = 'Open Getmeds Hub in Chrome (tap menu ⋮ → Open in Chrome) so alerts appear in your phone notification bar.';
      setError(msg);
      return { ok: false, reason: 'android_chrome_required', message: msg };
    }
    if (!env.isSupported) {
      const msg = 'This browser does not support mobile push notifications.';
      setError(msg);
      return { ok: false, reason: 'unsupported', message: msg };
    }
    if (!publicKey) {
      const msg = 'Notification configuration is still loading. Try again in a second.';
      setError(msg);
      return { ok: false, reason: 'no_key', message: msg };
    }

    setIsBusy(true);
    try {
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result !== 'granted') {
        const msg = result === 'denied'
          ? 'Notifications are blocked in your browser site settings. Allow notifications for this site to receive phone alerts.'
          : 'Notification permission was dismissed.';
        setError(msg);
        return { ok: false, reason: result, message: msg };
      }

      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      const readyReg = await navigator.serviceWorker.ready;
      const pm = (readyReg || reg).pushManager;
      let sub = await pm.getSubscription();
      if (!sub) {
        sub = await pm.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
      }
      setLocalEndpoint(sub.endpoint);
      await client.post('/api/notifications/push/subscribe', { subscription: sub.toJSON() });
      await qc.invalidateQueries({ queryKey: ['push-config', user?.id] });
      return { ok: true };
    } catch (err) {
      const msg = err?.response?.data?.error?.message || err?.message || 'Could not enable phone notifications.';
      setError(msg);
      return { ok: false, reason: 'error', message: msg };
    } finally {
      setIsBusy(false);
    }
  }, [env.needsIosSafariSwitch, env.needsIosInstall, env.needsAndroidChromeSwitch, env.isSupported, publicKey, qc, user?.id]);

  const disablePush = useCallback(async () => {
    setError(null);
    setIsBusy(true);
    try {
      let endpoint = localEndpoint;
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration('/');
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (sub) {
          endpoint = sub.endpoint;
          await sub.unsubscribe().catch(() => {});
        }
      }
      setLocalEndpoint(null);
      await client.post('/api/notifications/push/unsubscribe', { endpoint });
      await qc.invalidateQueries({ queryKey: ['push-config', user?.id] });
      return { ok: true };
    } catch (err) {
      const msg = err?.response?.data?.error?.message || err?.message || 'Could not disable phone notifications.';
      setError(msg);
      return { ok: false, message: msg };
    } finally {
      setIsBusy(false);
    }
  }, [localEndpoint, qc, user?.id]);

  const sendTestPush = useCallback(async () => {
    setError(null);
    setIsBusy(true);
    try {
      const res = await client.post('/api/notifications/push/test');
      return { ok: true, data: res.data?.data };
    } catch (err) {
      const msg = err?.response?.data?.error?.message || err?.message || 'Could not send test alert.';
      setError(msg);
      return { ok: false, message: msg };
    } finally {
      setIsBusy(false);
    }
  }, []);

  return {
    ...env,
    permission,
    publicKey,
    isSubscribed,
    accountSubscribed: Boolean(configQuery.data?.subscribed),
    subscriptionCount: Number(configQuery.data?.count || 0),
    isLoading: configQuery.isLoading || !deviceChecked,
    isBusy,
    error,
    enablePush,
    disablePush,
    sendTestPush,
  };
}
