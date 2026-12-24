const CACHE_NAME = 'heatsnohit-pwa-v1';
const SHELL_URLS = [
  '/',
  '/manifest.json',
  '/icon.svg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/apple-touch-icon.png',
];

const MEDIA_CHANNEL_NAME = 'heatsnohit-bg-media';
const NOTIF_TAG = 'heatsnohit-bg-playback';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (req.headers.has('range')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() =>
        caches.match('/').then((cached) => cached || caches.match(req))
      )
    );
    return;
  }

  if (
    SHELL_URLS.includes(url.pathname) ||
    /\.(png|svg|ico|webp)$/i.test(url.pathname)
  ) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const netFetch = fetch(req)
          .then((resp) => {
            if (resp && resp.ok && resp.type === 'basic') {
              const copy = resp.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
            }
            return resp;
          })
          .catch(() => cached);
        return cached || netFetch;
      })
    );
  }
});

async function broadcastMediaAction(action, focusClient) {
  try {
    if ('BroadcastChannel' in self) {
      const ch = new BroadcastChannel(MEDIA_CHANNEL_NAME);
      ch.postMessage({ type: 'HNH_BG_NOTIF_ACTION', action, ts: Date.now() });
      ch.close();
    }
  } catch (_) {}

  const windowClients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });

  for (const client of windowClients) {
    try {
      client.postMessage({ type: 'HNH_BG_NOTIF_ACTION', action, ts: Date.now() });
    } catch (_) {}
  }

  if (focusClient && windowClients.length > 0) {
    const target = windowClients.find((c) => 'focus' in c) || windowClients[0];
    if (target && typeof target.focus === 'function') {
      try {
        await target.focus();
      } catch (_) {}
    }
  } else if (focusClient && self.clients.openWindow) {
    try {
      await self.clients.openWindow('/');
    } catch (_) {}
  }
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data.type !== 'string') return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'SHOW_PLAYBACK_NOTIFICATION') {
    const title = String(data.title || 'GlassKit Audio Player');
    const artist = String(data.artist || 'Background Playback Active');
    const playing = Boolean(data.playing);
    const icon = typeof data.icon === 'string' && data.icon ? data.icon : '/pwa-192x192.png';
    const image = typeof data.image === 'string' && data.image ? data.image : undefined;
    const statusLabel = playing ? 'Playing in background' : 'Paused';

    const options = {
      body: `${artist} • ${statusLabel}\nTap controls below or open Robotic DJ`,
      icon,
      badge: '/pwa-192x192.png',
      tag: NOTIF_TAG,
      renotify: false,
      requireInteraction: playing,
      silent: true,
      data: { action: 'focus', playing },
      actions: [
        { action: 'prev', title: '⏮ Prev' },
        { action: 'toggle', title: playing ? '⏸ Pause' : '▶ Play' },
        { action: 'next', title: '⏭ Next' },
        { action: 'dancers', title: 'Robotic DJ' },
      ],
    };

    if (image) {
      options.image = image;
    }

    event.waitUntil(
      self.registration.showNotification(title, options).catch(() => {
        delete options.image;
        delete options.actions;
        return self.registration.showNotification(title, options).catch(() => {});
      })
    );
    return;
  }

  if (data.type === 'CLOSE_PLAYBACK_NOTIFICATION') {
    event.waitUntil(
      self.registration.getNotifications({ tag: NOTIF_TAG })
        .then((list) => list.forEach((n) => n.close()))
        .catch(() => {})
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  const action = event.action || '';
  if (!action) {
    event.notification.close();
    event.waitUntil(broadcastMediaAction('focus', true));
    return;
  }

  if (action === 'dancers') {
    event.waitUntil(broadcastMediaAction('dancers', true));
    return;
  }

  // Keep notification bar alive cleanly for prev / toggle / next while backgrounded
  event.waitUntil(broadcastMediaAction(action, false));
});
