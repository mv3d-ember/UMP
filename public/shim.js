// Runs first inside every proxied page. HTML and CSS are rewritten on the
// server; this catches URLs that the page's own JavaScript creates later.
(() => {
  const page = document.currentScript.dataset.page;
  document.currentScript.remove();
  const match = /^\/p\/(https?)\/([^/]+)/.exec(location.pathname);
  const realOrigin = match ? `${match[1]}://${match[2]}` : new URL(page).origin;

  // Proxied URL -> real URL
  const real = (href) => {
    const url = new URL(href);
    const m = url.origin === new URL(location.href).origin && /^\/p\/(https?)\/([^/]+)(.*)/.exec(url.pathname);
    return m ? `${m[1]}://${m[2]}${m[3]}${url.search}${url.hash}` : null;
  };

  // Any URL the page uses -> proxied URL
  const wrap = (value) => {
    const text = String(value).trim();
    if (!text || text[0] === '#') return value;
    try {
      const url = new URL(text, document.baseURI);
      if (!/^https?:$/.test(url.protocol)) return value;
      let href = url.href;
      if (url.host === location.host) {
        if (url.pathname.startsWith('/p/http')) return href;
        href = realOrigin + url.pathname + url.search + url.hash; // "/thing" means the real site's root
      }
      const target = new URL(href);
      return `${location.protocol}//${location.host}/p/${target.protocol.slice(0, -1)}/${target.host}${target.pathname}${target.search}${target.hash}`;
    } catch {
      return value;
    }
  };

  // --- network calls ---
  const nativeFetch = window.fetch;
  window.fetch = (input, init) => {
    const request = input instanceof Request ? new Request(wrap(input.url), input) : wrap(input);
    return nativeFetch(request, { ...init, credentials: 'omit' });
  };
  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return nativeOpen.call(this, method, wrap(url), ...rest);
  };
  const nativeWindowOpen = window.open;
  window.open = (url, ...rest) => nativeWindowOpen.call(window, url ? wrap(url) : url, ...rest);

  // --- element properties and attributes ---
  const wrapSrcset = (value) => String(value).replace(/([^\s,]\S*[^\s,]|[^\s,])(\s+[\d.]+[wxh])?(\s*,|\s*$)/g,
    (_, url, size = '', end) => wrap(url) + size + end);
  const wrapAttr = (name, value) => {
    if (name === 'srcset') return wrapSrcset(value);
    if (/^(src|href|action|formaction|poster|xlink:href)$/.test(name)) return wrap(value);
    return value;
  };
  const patch = (type, prop) => {
    const proto = window[type]?.prototype;
    const native = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (!native?.set) return;
    Object.defineProperty(proto, prop, {
      ...native,
      set(value) { native.set.call(this, wrapAttr(prop.toLowerCase(), value)); },
    });
  };
  for (const [type, ...props] of [
    ['HTMLImageElement', 'src', 'srcset'], ['HTMLScriptElement', 'src'], ['HTMLIFrameElement', 'src'],
    ['HTMLMediaElement', 'src'], ['HTMLSourceElement', 'src', 'srcset'], ['HTMLVideoElement', 'poster'],
    ['HTMLLinkElement', 'href'], ['HTMLAnchorElement', 'href'], ['HTMLFormElement', 'action'],
    ['HTMLButtonElement', 'formAction'], ['HTMLInputElement', 'src', 'formAction'],
  ]) for (const prop of props) patch(type, prop);

  const nativeSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    return nativeSetAttribute.call(this, name, wrapAttr(String(name).toLowerCase(), value));
  };

  // innerHTML and friends skip the patches above, so tidy up new elements.
  const ATTRS = ['src', 'srcset', 'href', 'action', 'formaction', 'poster'];
  const fix = (el) => {
    for (const name of ATTRS) {
      const value = el.getAttribute(name);
      if (value === null) continue;
      const wrapped = String(wrapAttr(name, value));
      // The server writes "/p/..." and wrap() writes full URLs; both are fine.
      if (wrapped !== value && !value.startsWith('/p/http')) nativeSetAttribute.call(el, name, wrapped);
    }
    if (/^_(top|parent)$/i.test(el.getAttribute('target') ?? '')) nativeSetAttribute.call(el, 'target', '_self');
  };
  new MutationObserver((changes) => {
    for (const change of changes) {
      for (const node of change.addedNodes) {
        if (node.nodeType !== 1) continue;
        fix(node);
        node.querySelectorAll('[src],[srcset],[href],[action],[formaction],[poster],[target]').forEach(fix);
      }
    }
  }).observe(document, { childList: true, subtree: true });

  // --- things the sandbox switches off ---
  // Reading these normally throws an error in a sandboxed page, which crashes
  // many sites. Give them versions that forget everything on reload.
  const memoryStorage = () => {
    const data = new Map();
    const api = {
      getItem: (key) => data.get(String(key)) ?? null,
      setItem: (key, value) => { data.set(String(key), String(value)); },
      removeItem: (key) => { data.delete(String(key)); },
      clear: () => data.clear(),
      key: (index) => [...data.keys()][index] ?? null,
    };
    return new Proxy(api, {
      get: (_, key) => (key === 'length' ? data.size : api[key] ?? data.get(key)),
      set: (_, key, value) => { data.set(String(key), String(value)); return true; },
      deleteProperty: (_, key) => { data.delete(key); return true; },
      has: (_, key) => key in api || data.has(key),
    });
  };
  for (const name of ['localStorage', 'sessionStorage']) {
    const storage = memoryStorage();
    Object.defineProperty(window, name, { configurable: true, get: () => storage });
  }
  const cookies = new Map();
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    set: (text) => {
      const [pair, ...options] = String(text).split(';');
      const [name, ...value] = pair.split('=');
      if (options.some((o) => /^\s*max-age\s*=\s*(0|-)/i.test(o))) cookies.delete(name.trim());
      else cookies.set(name.trim(), value.join('=').trim());
    },
  });

  // --- tell the UMP address bar where we are ---
  const report = () => {
    if (parent !== window) parent.postMessage({ ump: true, url: real(location.href) ?? page, title: document.title }, '*');
  };
  for (const name of ['pushState', 'replaceState']) {
    const native = history[name];
    history[name] = function (state, title, url) {
      try {
        native.call(history, state, title, url == null ? url : wrap(url));
      } catch {
        native.call(history, state, title);
      }
      report();
    };
  }
  addEventListener('DOMContentLoaded', report);
  addEventListener('load', report);
  addEventListener('hashchange', report);
  addEventListener('popstate', report);
})();
