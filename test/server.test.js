import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createServer } from '../server.js';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
let site, open, guarded, sitePort, ump, guardedUmp;

before(async () => {
  site = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'set-cookie': 'a=b', 'x-frame-options': 'DENY' });
      return res.end(zlib.gzipSync('<a href="/next">é</a>'));
    }
    if (req.url === '/latin') {
      res.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' });
      return res.end(Buffer.from('<p>é</p>', 'latin1'));
    }
    if (req.url === '/bomb') {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
      return res.end(zlib.gzipSync(Buffer.alloc(30 * 1024 * 1024)));
    }
    if (req.url === '/redirect') return res.writeHead(302, { location: '/page' }).end();
    if (req.url === '/binary') return res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([0, 255, 128]));
    if (req.url === '/echo') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  sitePort = await listen(site);
  open = createServer({ allowPrivate: true });
  guarded = createServer();
  ump = `http://127.0.0.1:${await listen(open)}`;
  guardedUmp = `http://127.0.0.1:${await listen(guarded)}`;
});
after(() => { for (const s of [site, open, guarded]) { s.close(); s.closeAllConnections(); } });

const get = (path, init) => fetch(`${ump}/p/http/127.0.0.1:${sitePort}${path}`, init);

test('rewrites a gzipped page and sandboxes it', async () => {
  const res = await get('/page');
  assert.match(await res.text(), new RegExp(`href="/p/http/127.0.0.1:${sitePort}/next">é<`));
  assert.match(res.headers.get('content-security-policy'), /^sandbox (?!.*allow-same-origin)/);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(res.headers.get('x-frame-options'), null);
});

test('converts old text encodings', async () => {
  assert.match(await (await get('/latin')).text(), /<p>é<\/p>/);
});

test('rewrites redirects', async () => {
  const res = await get('/redirect', { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), `/p/http/127.0.0.1:${sitePort}/page`);
});

test('leaves binary files untouched', async () => {
  assert.deepEqual([...new Uint8Array(await (await get('/binary')).arrayBuffer())], [0, 255, 128]);
});

test('forwards POST bodies but not cookies', async () => {
  const res = await get('/echo', { method: 'POST', body: 'hello', headers: { cookie: 'secret=1', 'x-test': 'yes' } });
  const seen = await res.json();
  assert.equal(seen.method, 'POST');
  assert.equal(seen.body, 'hello');
  assert.equal(seen.headers['x-test'], 'yes');
  assert.equal(seen.headers.cookie, undefined);
});

test('stops zip bombs', async () => {
  const res = await get('/bomb');
  assert.equal(res.status, 502);
  assert.match(await res.text(), /too big/);
});

test('blocks private addresses, by IP and by name', async () => {
  for (const host of ['127.0.0.1', 'localhost', '2130706433', '[::1]', '[::ffff:127.0.0.1]']) {
    const res = await fetch(`${guardedUmp}/p/http/${host}:${sitePort}/page`);
    assert.equal(res.status, 403, host);
  }
});

test('serves only its own files', async () => {
  assert.equal((await fetch(`${ump}/`)).status, 200);
  for (const path of ['/server.js', '/..%2fserver.js', '/package.json']) assert.equal((await fetch(ump + path)).status, 404);
});
