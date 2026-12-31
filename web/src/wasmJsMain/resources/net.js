// Gives the app the network access the desktop version has. A page may only read other sites that
// allow it, and may not send headers such as User-Agent or Referer, so:
//  - Nuvio sign-in calls go through the server, which holds the family's shared session;
//  - plain reads try the site directly and fall back to the server when the site refuses pages;
//  - everything else goes through the server's /net route.
(() => {
  const nativeFetch = globalThis.fetch.bind(globalThis);
  const config = globalThis.__NUVIO_CONFIG || {};
  const backends = [config.NUVIO_SUPABASE_URL, config.NUVIO_SUPABASE_FALLBACK_URL].filter(Boolean).map((url) => url.replace(/\/+$/, ''));
  const viaServer = new Set(JSON.parse(sessionStorage.getItem('nuvio.viaServer') || '[]'));
  const simpleHeaders = new Set(['accept', 'accept-language', 'accept-charset', 'user-agent']);
  const memory = new Map();

  const headerMap = (headers) => {
    const out = {};
    if (!headers) return out;
    if (headers instanceof Headers) headers.forEach((value, name) => { out[name.toLowerCase()] = value; });
    else for (const [name, value] of Array.isArray(headers) ? headers : Object.entries(headers)) out[name.toLowerCase()] = String(value);
    return out;
  };

  // The site's own headers replace the transport's, so the app sees the answer the site gave.
  const unwrap = (response) => {
    if (response.status === 401 && !response.headers.has('x-nuvio-response-headers') && !response.headers.has('x-nuvio-net-error')) {
      location.href = '/login';
    }
    if (response.headers.has('x-nuvio-net-error')) throw new TypeError('Failed to fetch');
    const raw = response.headers.get('x-nuvio-response-headers');
    if (!raw) return response;
    const headers = new Headers();
    const given = JSON.parse(decodeURIComponent(raw));
    for (const name of Object.keys(given)) {
      // Browsers hide set-cookie from pages; x-nuvio-set-cookie carries it to the plugin code.
      try { headers.set(name === 'set-cookie' ? 'x-nuvio-set-cookie' : name, given[name]); } catch (e) { /* not a legal header value */ }
    }
    headers.set('x-nuvio-final-url', response.headers.get('x-nuvio-final-url') || '');
    const empty = [101, 204, 205, 304].includes(response.status);
    return new Response(empty ? null : response.body, { status: response.status, statusText: response.statusText, headers });
  };

  const through = async (path, init, headers) => {
    const noRedirect = headers['x-nuvio-no-redirect'];
    delete headers['x-nuvio-no-redirect'];
    const sent = { 'x-nuvio-net': '1', 'x-nuvio-headers': encodeURIComponent(JSON.stringify(headers)) };
    if (noRedirect) sent['x-nuvio-no-redirect'] = '1';
    if (init.body != null) sent['content-type'] = 'application/octet-stream';
    return unwrap(await nativeFetch(path, { method: init.method || 'GET', headers: sent, body: init.body, signal: init.signal }));
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin === location.origin) {
      // Text resources are read once per string at start-up; keep them instead of asking again.
      if (/\/strings\.[^/]*\.cvr$/.test(url.pathname)) {
        if (!memory.has(url.pathname)) {
          memory.set(url.pathname, nativeFetch(input, init).then((r) => { if (!r.ok) throw new TypeError('Failed to fetch'); return r.arrayBuffer(); }));
        }
        return new Response(await memory.get(url.pathname));
      }
      return nativeFetch(input, init);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return nativeFetch(input, init);

    const headers = headerMap(init.headers);
    const method = (init.method || 'GET').toUpperCase();
    const backend = backends.find((base) => url.href.startsWith(base + '/'));
    if (backend) {
      const path = url.href.slice(backend.length);
      if (/^\/(auth|functions)\/v1\//.test(path)) return through('/nuvio/backend' + path, init, headers);
      delete headers['user-agent'];
      return nativeFetch(url.href, { ...init, headers, referrerPolicy: 'no-referrer' });
    }

    const plain = method === 'GET' && url.protocol === 'https:' && Object.keys(headers).every((name) => simpleHeaders.has(name));
    if (plain && !viaServer.has(url.host)) {
      try {
        delete headers['user-agent'];
        return await nativeFetch(url.href, { headers, signal: init.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      } catch (error) {
        if (init.signal && init.signal.aborted) throw error;
        viaServer.add(url.host);
        sessionStorage.setItem('nuvio.viaServer', JSON.stringify([...viaServer].slice(-200)));
      }
    }
    return through('/net?url=' + encodeURIComponent(url.href), init, headers);
  };
})();
