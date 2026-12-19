// The preview link's former Service Worker (it kept content-named files in the Cache API, in secure contexts only).
// Files are now kept by the page's own store (MediaStore.js: IndexedDB, plain http and https alike), so a browser that
// still runs this worker for a link drops its cache and removes itself; the page also unregisters it.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith("studio-preview-")) await caches.delete(k);
  await self.registration.unregister();
})()));
