// Service worker: офлайн-оболочка приложения и push-уведомления с кнопками «Разрешить / Отклонить».
const SHELL = 'pcr-shell-v2';
const META = 'pcr-meta';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== META).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

// Оболочку отдаём из сети, а при отсутствии связи — из кэша. API и /dl никогда не кэшируем.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api') || url.pathname.startsWith('/d/') || url.pathname.startsWith('/dl') || url.pathname.startsWith('/ws')) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(SHELL).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('index.html'))),
  );
});

self.addEventListener('message', (e) => {
  if (e.data?.type === 'token')
    caches.open(META).then((c) => c.put('/__token', new Response(JSON.stringify({ token: e.data.token, base: e.data.base || '' }))));
});

async function getPair() {
  const r = await (await caches.open(META)).match('/__token');
  try {
    return r ? JSON.parse(await r.text()) : {};
  } catch {
    return {};
  }
}

self.addEventListener('push', (e) => {
  let data = {};
  try {
    data = e.data.json();
  } catch {
    data = { title: 'PC Remote', body: e.data?.text() };
  }
  const opts = {
    body: data.body,
    tag: data.tag,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    data,
    requireInteraction: !!data.approvalId,
    renotify: true,
  };
  if (data.approvalId) opts.actions = [
    { action: 'allow', title: '✅ Разрешить' },
    { action: 'deny', title: '❌ Отклонить' },
  ];
  e.waitUntil(self.registration.showNotification(data.title || 'PC Remote', opts));
});

self.addEventListener('notificationclick', (e) => {
  const data = e.notification.data || {};
  e.notification.close();
  if (data.approvalId && (e.action === 'allow' || e.action === 'deny')) {
    e.waitUntil(
      getPair().then(({ token, base = '' }) =>
        fetch(base + '/api/approvals/' + data.approvalId, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ decision: e.action }),
        }),
      ).catch(() => {}),
    );
    return;
  }
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const c = list.find((x) => new URL(x.url).origin === location.origin);
      if (c) {
        c.postMessage({ type: 'open-approvals' });
        return c.focus();
      }
      return self.clients.openWindow(data.url || '/');
    }),
  );
});
