// Only here so browsers offer to install the app. Nothing is cached: the HTTP cache already keeps
// the large files, and a stale copy would outlive an update.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
