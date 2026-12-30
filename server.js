import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { assertHostAllowed, safeLookup } from './lib/guard.js';
import { escapeHtml, fromProxyPath, PREFIX, rewriteCss, rewriteHtml, rewriteJs, rewriteUrl } from './lib/rewrite.js';

const MAX_TEXT_BYTES = 10 * 1024 * 1024; // pages we rewrite are held in memory
const TIMEOUT_MS = 20_000;

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/shim.js': ['shim.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};

// Every proxied site is served from UMP's own address, so without this the
// browser would treat them all as one site. "sandbox" gives each page its own
// throwaway identity: it can't touch UMP or other sites. "default-src" stops
// pages from loading anything directly, behind the proxy's back.
const PROXY_CSP = [
  'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock',
  "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'",
  "form-action 'self'",
].join('; ');

const HOME_CSP = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const DROP_REQUEST_HEADERS = /^(host|connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|expect|cookie|origin|referer|sec-.*|forwarded|x-forwarded-.*|x-real-ip|cf-.*|via|accept-encoding|upgrade-insecure-requests)$/;
const KEEP_RESPONSE_HEADERS = [
  'content-type', 'content-language', 'content-disposition', 'content-range', 'accept-ranges',
  'cache-control', 'expires', 'etag', 'last-modified', 'x-content-type-options', 'retry-after',
];

function proxyHeaders() {
  return {
    'content-security-policy': PROXY_CSP,
    'referrer-policy': 'same-origin',
    // Sandboxed pages have the origin "null".
    'access-control-allow-origin': 'null',
    'access-control-expose-headers': '*',
  };
}

function sendError(res, status, title, detail, page) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { ...proxyHeaders(), 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(title)}</title><link rel="stylesheet" href="/style.css">
${page ? `<script src="/shim.js" data-page="${escapeHtml(page)}"></script>` : ''}
<main class="error"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main>`);
}

function explain(err, host) {
  switch (err.code) {
    case 'UMP_BLOCKED': return [403, 'Blocked address', `${err.message}. UMP only opens public websites.`];
    case 'ENOTFOUND': case 'EAI_AGAIN': return [502, 'Site not found', `No website answers to ${host}. Check the spelling.`];
    case 'ECONNREFUSED': return [502, 'Connection refused', `${host} exists, but it isn't accepting connections.`];
    case 'UMP_TIMEOUT': return [504, 'Too slow', `${host} took more than ${TIMEOUT_MS / 1000} seconds to answer. Try reloading.`];
    case 'UMP_TOO_BIG': return [502, 'Page too big', `This page from ${host} is over ${MAX_TEXT_BYTES / 1024 / 1024} MB, which is UMP's limit.`];
    default: return [502, "Couldn't load the site", `Connecting to ${host} failed (${err.code ?? err.message}).`];
  }
}

function coded(code) {
  return Object.assign(new Error(code), { code });
}

function decoderFor(encoding) {
  switch ((encoding ?? '').trim().toLowerCase()) {
    case 'gzip': case 'x-gzip': return zlib.createGunzip();
    case 'br': return zlib.createBrotliDecompress();
    case 'deflate': return zlib.createInflate();
    default: return null;
  }
}

// Unzips and collects a response. The limit counts unzipped bytes, so a tiny
// "zip bomb" can't fill up memory.
function readBody(upstream) {
  return new Promise((resolve, reject) => {
    const decoder = decoderFor(upstream.headers['content-encoding']);
    const source = decoder ? pipeline(upstream, decoder, (err) => err && reject(err)) : upstream;
    const chunks = [];
    let size = 0;
    source.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_TEXT_BYTES) {
        reject(coded('UMP_TOO_BIG'));
        upstream.destroy();
        return;
      }
      chunks.push(chunk);
    });
    source.on('end', () => resolve(Buffer.concat(chunks)));
    source.on('error', reject);
    upstream.on('aborted', () => reject(coded('ECONNRESET')));
  });
}

function decodeText(body, contentType) {
  const charset = /charset\s*=\s*["']?([\w-]+)/i;
  const name = charset.exec(contentType)?.[1] ?? charset.exec(body.subarray(0, 2048).toString('latin1'))?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(name).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

function proxy(req, res, { allowPrivate }) {
  const target = fromProxyPath(req.url);
  if (!target) return sendError(res, 400, "That address doesn't work", 'Go back to UMP and type it again.');

  if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
    res.writeHead(204, {
      ...proxyHeaders(),
      'access-control-allow-methods': req.headers['access-control-request-method'],
      'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '',
      'access-control-max-age': '600',
    });
    return res.end();
  }

  const fail = (err) => {
    if (!res.destroyed) sendError(res, ...explain(err, target.host), target.href);
  };

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!DROP_REQUEST_HEADERS.test(name)) headers[name] = value;
  }
  const accepted = req.headers['accept-encoding'] ?? '';
  headers['accept-encoding'] = ['gzip', 'br'].filter((e) => accepted.includes(e)).join(', ') || 'identity';

  let upstreamReq;
  try {
    if (!allowPrivate) assertHostAllowed(target.hostname);
    upstreamReq = (target.protocol === 'https:' ? https : http).request(target, {
      method: req.method,
      headers,
      ...(allowPrivate ? {} : { lookup: safeLookup }),
    });
  } catch (err) {
    return fail(err);
  }

  upstreamReq.setTimeout(TIMEOUT_MS, () => upstreamReq.destroy(coded('UMP_TIMEOUT')));
  upstreamReq.on('error', fail);
  res.on('close', () => upstreamReq.destroy());

  upstreamReq.on('response', async (upstream) => {
    const status = upstream.statusCode;
    const type = upstream.headers['content-type'] ?? '';
    const out = proxyHeaders();
    for (const name of KEEP_RESPONSE_HEADERS) {
      if (upstream.headers[name] !== undefined) out[name] = upstream.headers[name];
    }
    if (upstream.headers.location) out.location = rewriteUrl(upstream.headers.location, target);

    const rewrite = /^\s*(text\/html|application\/xhtml\+xml)/i.test(type) ? rewriteHtml
      : /^\s*text\/css/i.test(type) ? rewriteCss
      : /^\s*(text|application)\/(x-)?javascript/i.test(type) ? rewriteJs : null;
    const hasBody = req.method !== 'HEAD' && status !== 204 && status !== 304;

    if (rewrite && hasBody && status !== 206) {
      try {
        const text = decodeText(await readBody(upstream), type);
        const body = Buffer.from(rewrite(text, target.href));
        out['content-type'] = `${type.split(';')[0].trim()}; charset=utf-8`;
        out['content-length'] = body.length;
        res.writeHead(status, out);
        res.end(body);
      } catch (err) {
        fail(err);
      }
      return;
    }

    for (const name of ['content-length', 'content-encoding']) {
      if (upstream.headers[name] !== undefined) out[name] = upstream.headers[name];
    }
    res.writeHead(status, out);
    pipeline(upstream, res, () => {});
  });

  pipeline(req, upstreamReq, () => {});
}

async function serveStatic(req, res) {
  const entry = STATIC[req.url.split('?')[0]];
  if (!entry || !['GET', 'HEAD'].includes(req.method)) {
    return sendError(res, 404, 'Nothing here', "This page isn't part of UMP.");
  }
  const body = await readFile(new URL(`./public/${entry[0]}`, import.meta.url));
  res.writeHead(200, {
    'content-type': entry[1],
    'content-length': body.length,
    'cache-control': 'no-cache',
    'content-security-policy': HOME_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

export function createServer({ allowPrivate = false } = {}) {
  return http.createServer((req, res) => {
    if (req.url.startsWith(PREFIX)) return proxy(req, res, { allowPrivate });
    serveStatic(req, res).catch((err) => {
      console.error(err);
      sendError(res, 500, 'UMP broke', 'Look at the terminal running UMP for details.');
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST ?? '127.0.0.1';
  const allowPrivate = process.env.UMP_ALLOW_PRIVATE === '1';
  const server = createServer({ allowPrivate });
  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use. Try: PORT=8081 npm start` : err.message);
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`Ultra Mega Proxy is running: http://${host === '127.0.0.1' ? 'localhost' : host}:${port}`);
    if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
      console.warn('Warning: other devices can reach UMP, and it has no password. Only do this on a network you trust.');
    }
    if (allowPrivate) console.warn('Warning: UMP_ALLOW_PRIVATE is on, so UMP can open private addresses.');
  });
}
