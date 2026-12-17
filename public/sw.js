// 共有シートから送られた画像を受け取り、IndexedDB の受信箱に入れる。
// 画面側（src/db.js）と同じ DB 名とストア名を使う。
const DB_NAME = 'face-grid-9';
const STORE = 'kv';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function putInbox(files) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const t = db.transaction(STORE, 'readwrite');
    const s = t.objectStore(STORE);
    files.forEach((f, n) => s.put(f, `inbox:${Date.now()}-${n}`));
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'POST' || !url.pathname.endsWith('/share-target')) return;
  e.respondWith(
    (async () => {
      const form = await e.request.formData();
      const files = form.getAll('image').filter((f) => f instanceof File && f.type.startsWith('image/'));
      if (files.length) await putInbox(files);
      return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
    })(),
  );
});
