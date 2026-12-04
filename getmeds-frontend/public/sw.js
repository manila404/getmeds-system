/* eslint-disable no-restricted-globals */
/**
 * Dec 4, 2026: Minimal Service Worker for Getmeds Hub Web Push notifications.
 * Deliberately defines NO `fetch` handler so browser/network caching for app
 * updates and API calls stays untouched across Coolify deploys.
 */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {
      title: 'Getmeds Order Alert',
      body: event.data ? event.data.text() : 'An order requires your attention.',
    };
  }

  const title = payload.title || 'Getmeds Order Alert';
  const options = {
    body: payload.body || 'An order requires your attention.',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: payload.tag || 'getmeds-alert',
    renotify: payload.renotify !== false,
    requireInteraction: Boolean(payload.requireInteraction),
    data: {
      url: payload.url || '/orders',
      orderId: payload.orderId || null,
      eventType: payload.eventType || null,
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetPath = (event.notification.data && event.notification.data.url) || '/orders';
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsArr) => {
      for (const client of clientsArr) {
        if ('focus' in client) {
          client.focus();
          if ('navigate' in client) return client.navigate(targetUrl);
          return client;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
