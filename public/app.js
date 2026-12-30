const $ = (id) => document.getElementById(id);
const STORE = 'ump.sites';
const DEFAULT_SITES = [
  { name: 'Warframe Wiki', url: 'https://wiki.warframe.com/' },
  { name: 'Minecraft Wiki', url: 'https://minecraft.wiki/' },
  { name: 'Arduino docs', url: 'https://docs.arduino.cc/' },
  { name: 'Wikipedia', url: 'https://en.wikipedia.org/' },
];

let frame = null;
let current = { url: '', title: '' };

// "minecraft.wiki" -> a URL. "how to solder" -> a search.
function toUrl(text) {
  text = text.trim();
  const hasScheme = /^https?:\/\//i.test(text);
  if (hasScheme || /^[^\s/]+\.[^\s/.]{2,}(:\d+)?([/?#]\S*)?$/.test(text)) {
    try { return new URL(hasScheme ? text : `https://${text}`).href; } catch { /* search instead */ }
  }
  return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(text)}`;
}

function proxied(href) {
  const url = new URL(href);
  return `/p/${url.protocol.slice(0, -1)}/${url.host}${url.pathname}${url.search}${url.hash}`;
}

// ---- moving between the start page and a site ----

function setCurrent(url, title = '') {
  current = { url, title };
  const input = $('bar-form').q;
  if (document.activeElement !== input) input.value = url;
  document.title = `${title || new URL(url).host} - UMP`;
  showSaved();
}

function showSite(url) {
  if (frame) {
    frame.src = proxied(url);
  } else {
    // A fresh iframe each time keeps an empty page out of the Back history.
    frame = document.createElement('iframe');
    frame.title = 'Website';
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock');
    frame.allow = 'fullscreen';
    frame.src = proxied(url);
    $('view').append(frame);
  }
  $('start').hidden = true;
  $('bar').hidden = $('view').hidden = false;
  setCurrent(url);
}

function showStart() {
  frame?.remove();
  frame = null;
  $('start').hidden = false;
  $('bar').hidden = $('view').hidden = true;
  document.title = 'Ultra Mega Proxy';
  renderSites();
  $('q').focus();
}

function visit(text) {
  if (!text.trim()) return;
  const url = toUrl(text);
  if (!frame) history.pushState(null, '', `#${url}`);
  showSite(url);
}

function route() {
  const url = location.hash.slice(1);
  if (!/^https?:\/\//.test(url) || !URL.canParse(url)) showStart();
  else if (!frame) showSite(url);
}

addEventListener('popstate', route);

// The shim inside the proxied page tells us its real address and title.
addEventListener('message', (event) => {
  if (!frame || event.source !== frame.contentWindow || event.data?.ump !== true) return;
  const { url, title } = event.data;
  if (typeof url !== 'string' || !/^https?:\/\//.test(url) || !URL.canParse(url)) return;
  setCurrent(url, String(title ?? '').slice(0, 200));
  history.replaceState(null, '', `#${url}`);
});

// ---- saved sites ----

function loadSites() {
  try {
    const sites = JSON.parse(localStorage.getItem(STORE));
    if (Array.isArray(sites)) return sites.filter((s) => /^https?:\/\//.test(s?.url) && URL.canParse(s.url));
  } catch { /* fall through to defaults */ }
  return DEFAULT_SITES;
}

function storeSites(sites) {
  localStorage.setItem(STORE, JSON.stringify(sites));
}

function showSaved() {
  $('save').textContent = loadSites().some((s) => s.url === current.url) ? 'Unsave' : 'Save';
}

function renderSites() {
  const items = loadSites().map((site) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    const host = document.createElement('span');
    const remove = document.createElement('button');
    link.href = `#${site.url}`;
    link.append(site.name, host);
    host.textContent = new URL(site.url).host;
    link.addEventListener('click', (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      visit(site.url);
    });
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove ${site.name}`);
    remove.addEventListener('click', () => {
      storeSites(loadSites().filter((s) => s.url !== site.url));
      renderSites();
    });
    item.append(link, remove);
    return item;
  });
  if (!items.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No saved sites. Open a site and press Save to add it here.';
    items.push(empty);
  }
  $('sites').replaceChildren(...items);
}

// ---- buttons ----

for (const form of document.querySelectorAll('.go')) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = form.q.value;
    form.q.blur();
    visit(text);
  });
}
$('home').addEventListener('click', () => {
  history.pushState(null, '', location.pathname);
  showStart();
});
$('back').addEventListener('click', () => history.back());
$('forward').addEventListener('click', () => history.forward());
$('reload').addEventListener('click', () => { frame.src = proxied(current.url); });
$('save').addEventListener('click', () => {
  const sites = loadSites();
  const kept = sites.filter((s) => s.url !== current.url);
  if (kept.length === sites.length) kept.push({ name: current.title || new URL(current.url).host, url: current.url });
  storeSites(kept);
  showSaved();
});

route();
