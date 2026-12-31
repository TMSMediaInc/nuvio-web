// The app's settings and caches. Kotlin reads them synchronously, so everything is loaded into memory
// at start-up and each change is saved to IndexedDB, which has room for plugins and long histories
// (localStorage stops at 5 MB).
(() => {
  const values = new Map();
  let db = null;
  let changed = new Set();
  let scheduled = false;

  const finished = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const open = async () => {
    const request = indexedDB.open('nuvio', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('values');
    db = await finished(request);
    db.onversionchange = () => db.close();
    const store = db.transaction('values').objectStore('values');
    const [keys, items] = await Promise.all([finished(store.getAllKeys()), finished(store.getAll())]);
    keys.forEach((key, index) => values.set(key, items[index]));
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  };

  const save = () => {
    scheduled = false;
    if (!db || !changed.size) return;
    const keys = changed;
    changed = new Set();
    try {
      const transaction = db.transaction('values', 'readwrite');
      const store = transaction.objectStore('values');
      for (const key of keys) {
        if (values.has(key)) store.put(values.get(key), key); else store.delete(key);
      }
      transaction.onabort = () => console.warn('Nuvio could not save its settings', transaction.error);
      if (transaction.commit) transaction.commit();
    } catch (error) {
      console.warn('Nuvio could not save its settings', error);
    }
  };
  const mark = (key) => {
    changed.add(key);
    if (!scheduled) { scheduled = true; setTimeout(save, 0); }
  };
  addEventListener('pagehide', save);

  globalThis.nuvioStorage = {
    // Private windows may refuse storage; the app then runs without remembering anything.
    ready: open().catch((error) => { console.warn('Nuvio cannot store settings here', error); }),
    get: (key) => values.get(key) ?? null,
    set(key, value) {
      if (value == null ? !values.has(key) : values.get(key) === value) return;
      if (value == null) values.delete(key); else values.set(key, value);
      mark(key);
    },
    clear(prefix) {
      for (const key of [...values.keys()]) if (key.startsWith(prefix)) { values.delete(key); mark(key); }
    },
  };
})();
