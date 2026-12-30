// Turns the URLs inside HTML and CSS into UMP URLs.
//
//   https://example.com/a?b=1  ->  /p/https/example.com/a?b=1
//
// Keeping the real path visible means most relative URLs still work.

export const PREFIX = '/p/';

export function toProxyPath(url) {
  return `${PREFIX}${url.protocol.slice(0, -1)}/${url.host}${url.pathname}${url.search}${url.hash}`;
}

// Returns null when the path is not a valid proxied URL.
export function fromProxyPath(path) {
  const match = /^\/p\/(https?)\/([^/?#]+)([^#]*)/.exec(path);
  if (!match) return null;
  try {
    const url = new URL(`${match[1]}://${match[2]}${match[3]}`);
    url.username = '';
    url.password = '';
    return url;
  } catch {
    return null;
  }
}

export function rewriteUrl(value, base) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('#')) return value;
  try {
    const url = new URL(trimmed, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return value;
    return toProxyPath(url);
  } catch {
    return value;
  }
}

export function rewriteSrcset(value, base) {
  // Candidates are "url descriptor". URLs may contain commas (data: URLs, CDNs).
  return value.replace(/([^\s,]\S*[^\s,]|[^\s,])(\s+[\d.]+[wxh])?(\s*,|\s*$)/g,
    (_, url, size = '', end) => rewriteUrl(url, base) + size + end);
}

export function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/gi, (_, a, b, c) => {
      const url = rewriteUrl(a ?? b ?? c, base);
      return a !== undefined ? `url("${url}")` : b !== undefined ? `url('${url}')` : `url(${url})`;
    })
    .replace(/(@import\s+)(["'])([^"']+)\2/gi, (_, start, quote, url) =>
      `${start}${quote}${rewriteUrl(url, base)}${quote}`);
}

// JavaScript is mostly left to shim.js, but nothing can intercept import, so
// absolute import paths are changed here. Relative ones already work.
export function rewriteJs(js, base) {
  return js.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])((?:https?:\/)?\/[^"'\s]*)\2/g,
    (_, start, quote, url) => `${start}${quote}${rewriteUrl(url, base)}${quote}`);
}

const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

function decodeEntities(text) {
  return text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(amp|quot|apos|lt|gt));/gi, (all, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

export function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'data', 'background', 'xlink:href']);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);

// Reads one start tag at `start`. Returns null if it never closes.
function readTag(html, start) {
  const nameRe = /[^\s/>]+/y;
  nameRe.lastIndex = start + 1;
  const name = nameRe.exec(html)[0].toLowerCase();
  const attrs = [];
  let pos = nameRe.lastIndex;
  const attrRe = /[\s/]*([^\s/>=][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'][^\s>]*)))?/y;
  const endRe = /[\s/]*>/y;
  while (pos < html.length) {
    endRe.lastIndex = pos;
    if (endRe.test(html)) return { name, attrs, end: endRe.lastIndex };
    attrRe.lastIndex = pos;
    const match = attrRe.exec(html);
    if (match) {
      const raw = match[2] ?? match[3] ?? match[4];
      attrs.push({ name: match[1].toLowerCase(), value: raw === undefined ? null : decodeEntities(raw) });
      pos = attrRe.lastIndex;
    } else {
      pos++; // junk character in broken HTML, skip it
    }
  }
  return null;
}

function writeTag({ name, attrs }) {
  const text = attrs.map((a) => (a.value === null ? ` ${a.name}` : ` ${a.name}="${escapeHtml(a.value)}"`)).join('');
  return `<${name}${text}>`;
}

function rewriteAttrs(tag, base) {
  const attrs = tag.attrs.filter((a) => a.name !== 'integrity' && a.name !== 'nonce');
  const equiv = attrs.find((a) => a.name === 'http-equiv')?.value?.toLowerCase();
  for (const attr of attrs) {
    if (attr.value === null) continue;
    if (URL_ATTRS.has(attr.name)) attr.value = rewriteUrl(attr.value, base);
    else if (attr.name === 'srcset' || attr.name === 'imagesrcset') attr.value = rewriteSrcset(attr.value, base);
    else if (attr.name === 'style') attr.value = rewriteCss(attr.value, base);
    else if (attr.name === 'srcdoc') attr.value = rewriteHtml(attr.value, base);
    else if (attr.name === 'target' && /^_(top|parent)$/i.test(attr.value)) attr.value = '_self';
    else if (attr.name === 'content' && equiv === 'refresh') {
      attr.value = attr.value.replace(/^(\s*[\d.]*\s*[;,]\s*(?:url\s*=\s*)?)(["']?)(.+?)\2\s*$/i,
        (_, start, quote, url) => start + rewriteUrl(url, base));
    }
  }
  return { name: tag.name, attrs };
}

export function rewriteHtml(html, pageUrl) {
  let base = new URL(pageUrl);
  let baseSeen = false;
  const shim = () => `<script src="/shim.js" data-page="${escapeHtml(pageUrl)}"></script>`;
  let shimAdded = false;
  const out = [];
  let pos = 0;

  while (pos < html.length) {
    const open = html.indexOf('<', pos);
    if (open === -1) break;
    out.push(html.slice(pos, open));
    pos = open;

    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      const end = close === -1 ? html.length : close + 3;
      out.push(html.slice(open, end));
      pos = end;
      continue;
    }
    if (!/[a-z]/i.test(html[open + 1] ?? '')) {
      out.push('<');
      pos = open + 1;
      continue;
    }

    const tag = readTag(html, open);
    if (!tag) break;
    pos = tag.end;

    // The shim has to run before any of the page's own scripts.
    if (!shimAdded && tag.name !== 'html' && tag.name !== 'head') {
      out.push(shim());
      shimAdded = true;
    }

    if (tag.name === 'base') {
      const href = tag.attrs.find((a) => a.name === 'href')?.value;
      if (href && !baseSeen && URL.canParse(href, pageUrl)) {
        base = new URL(href, pageUrl);
        baseSeen = true;
      }
      // Kept (rewritten) so scripts that build relative URLs still work.
      out.push(writeTag(rewriteAttrs(tag, new URL(pageUrl))));
      continue;
    }
    if (tag.name === 'meta' && tag.attrs.some((a) => a.name === 'http-equiv' && /^content-security-policy/i.test(a.value ?? ''))) {
      continue; // it would block our rewritten URLs; UMP sends its own policy
    }

    out.push(writeTag(rewriteAttrs(tag, base)));
    if (!shimAdded && tag.name === 'head') {
      out.push(shim());
      shimAdded = true;
    }

    if (RAW_TEXT_TAGS.has(tag.name)) {
      const closeRe = new RegExp(`</${tag.name}(?=[\\s/>])`, 'gi');
      closeRe.lastIndex = pos;
      const end = closeRe.exec(html)?.index ?? html.length;
      const text = html.slice(pos, end);
      out.push(tag.name === 'style' ? rewriteCss(text, base) : tag.name === 'script' ? rewriteJs(text, base) : text);
      pos = end;
    }
  }
  out.push(html.slice(pos));
  return out.join('');
}
