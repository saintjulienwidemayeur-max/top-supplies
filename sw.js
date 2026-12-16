// Service worker for the TOP Mail app (mail.html). It only keeps the app's own files so it opens fast and the
// screen shows even with a weak connection. Mail itself always comes from the network and is never stored here.
const CACHE = 'top-mail-v2';
const SHELL = ['/mail.html', '/assets/css/style.css', '/assets/css/admin.css', '/assets/js/vendor/supabase.js',
  '/assets/js/admin-config.js', '/assets/js/admin.js', '/assets/js/admin-data.js', '/assets/js/admin-docs.js',
  '/assets/img/logo-white.png', '/assets/img/favicon.svg', '/assets/img/mail-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(SHELL.map((u) => c.add(u)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;   // Supabase and fonts: straight to the network
  // Pages: network first (so updates arrive), the saved copy only when offline.
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); return res; })
      .catch(() => caches.match(req).then((r) => r || caches.match('/mail.html'))));
    return;
  }
  // Files of the app: saved copy first, refreshed in the background.
  e.respondWith(caches.match(req).then((cached) => {
    const fresh = fetch(req).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); } return res; }).catch(() => cached);
    return cached || fresh;
  }));
});

// A push message from the server (new mail). If the app is open and in front, it only refreshes itself.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { title: 'TOP Mail', body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    if (typeof d.unread === 'number' && self.navigator && self.navigator.setAppBadge) {
      try { if (d.unread > 0) await self.navigator.setAppBadge(d.unread); else await self.navigator.clearAppBadge(); } catch (err) { /* optional */ }
    }
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (d.tag !== 'top-mail-test' && wins.some((w) => w.visibilityState === 'visible' && w.focused)) {
      wins.forEach((w) => w.postMessage({ type: 'new-mail' }));
      return;
    }
    await self.registration.showNotification(String(d.title || 'TOP Mail').slice(0, 80), {
      body: String(d.body || '').slice(0, 160),
      icon: '/assets/img/mail-192.png',
      badge: '/assets/img/mail-192.png',
      tag: d.tag || 'top-mail',
      renotify: true,
      data: { url: typeof d.url === 'string' && d.url.charAt(0) === '/' ? d.url : '/mail.html' }
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/mail.html';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if ('focus' in c) { c.postMessage({ type: 'new-mail' }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
