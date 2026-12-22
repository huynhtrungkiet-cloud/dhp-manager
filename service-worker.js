/* DHP Manager — Service Worker (v5 — KHÔNG cache + thông báo đẩy)
   Lý do không cache: trước đây cache giữ bản cũ gây trắng trang / không cập nhật.
   SW này chỉ "đi thẳng ra mạng" (network-only) + tự thay thế bản SW cũ.
   21-12-2026: nhận thông báo đẩy (Web Push) từ Edge Function "push" → hiện thông báo, bấm vào mở app bản điện thoại. */
const VERSION = 'dhp-v5-push';

self.addEventListener('install', e => { self.skipWaiting(); });

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // Xóa sạch mọi cache cũ (bản v1/v2/v3 cache-first đã gây kẹt)
    const keys = await caches.keys();
    await Promise.all(keys.map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  // Luôn lấy từ mạng; nếu offline mới báo lỗi (không phục vụ bản cache cũ)
  e.respondWith(fetch(e.request).catch(() => new Response(
    'Mất kết nối mạng. Vui lòng kết nối lại rồi tải lại trang.',
    { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
  )));
});

// ===== Thông báo đẩy =====
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'DHP Manager';
  const opt = {
    body: d.body || '',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || './index.html' },
  };
  e.waitUntil((async () => {
    await self.registration.showNotification(title, opt);
    try { if (self.navigator && self.navigator.setAppBadge) await self.navigator.setAppBadge(); } catch (err) {}
    // báo cho app đang mở: có tin mới → tải lại dữ liệu
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    cs.forEach(c => { try { c.postMessage({ type: 'dhp-push', title, body: opt.body }); } catch (err) {} });
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './index.html', self.registration.scope).href;
  e.waitUntil((async () => {
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of cs) {
      if (c.url.startsWith(self.registration.scope) && 'focus' in c) { try { c.postMessage({ type: 'dhp-push-open' }); } catch (err) {} return c.focus(); }
    }
    return self.clients.openWindow(url);
  })());
});
