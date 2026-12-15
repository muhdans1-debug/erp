// pos-mvp/public/sw.js
/**
 * Askar Supermarket PWA - Service Worker & Push Notification Handler
 * Provides background notification delivery and instant notification display
 * for all retail transactions (Sales, Khata Debt Payments, Refunds, Expenses).
 */

const CACHE_NAME = 'askar-pwa-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Handle incoming Web Push events (triggered from server or cloud push)
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    try {
      data = { title: 'Transaction Notice', message: event.data ? event.data.text() : 'New transaction recorded' };
    } catch (_) {}
  }

  const title = data.title || 'Askar POS Transaction';
  const options = {
    body: data.message || (data.amount ? `${data.amount} BHD` : 'New transaction recorded'),
    icon: '/vite.svg',
    badge: '/vite.svg',
    vibrate: [100, 50, 100],
    data: data,
    tag: data.id || 'askar-transaction',
    renotify: true,
    requireInteraction: false
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// Handle custom messages posted from the main thread
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SHOW_NOTIFICATION') {
    const { title, options } = event.data;
    self.registration.showNotification(title || 'Askar POS', {
      icon: '/vite.svg',
      badge: '/vite.svg',
      vibrate: [100, 50, 100],
      ...options
    });
  }
});

// Handle clicking on the notification
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  const targetUrl = data.url 
    ? data.url 
    : (data.customerId && data.customerId !== 'ALL')
      ? `/tab/${data.customerId}?auth=true`
      : '/statement';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // Focus existing window if open and navigate to the target URL
      for (const client of clientList) {
        if ('focus' in client) {
          if ('navigate' in client && targetUrl) {
            client.navigate(targetUrl);
          }
          return client.focus();
        }
      }
      // Otherwise open a new window
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
