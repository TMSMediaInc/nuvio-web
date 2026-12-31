// Page start-up: chosen language, failure message, and the installable app's service worker.
(() => {
  const language = localStorage.getItem('nuvio.language');
  if (language) {
    Object.defineProperty(navigator, 'language', { configurable: true, get: () => language });
    Object.defineProperty(navigator, 'languages', { configurable: true, get: () => [language] });
    document.documentElement.lang = language;
  }

  const fail = (text) => {
    if (globalThis.__nuvioStarted) return;
    document.body.classList.add('failed');
    document.getElementById('splash-text').textContent = text;
  };
  const wasmGc = () => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 95, 1, 120, 0]));
  if (typeof WebAssembly !== 'object' || !wasmGc()) fail('Nuvio needs a newer browser. Update it (iPhone: iOS 18.2 or later) and try again.');
  addEventListener('error', () => fail('Nuvio could not start. Reload the page to try again.'));
  addEventListener('unhandledrejection', () => fail('Nuvio could not start. Reload the page to try again.'));

  // The plugins' JavaScript engine, fetched when the first plugin runs.
  globalThis.nuvioQuickJs = () => import('/vendor/quickjs.js').then((module) => module.createEngine());

  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js');
})();
