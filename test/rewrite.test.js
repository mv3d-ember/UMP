import test from 'node:test';
import assert from 'node:assert/strict';
import { fromProxyPath, rewriteCss, rewriteHtml, rewriteJs, rewriteSrcset, rewriteUrl } from '../lib/rewrite.js';
import { isPublicAddress } from '../lib/guard.js';

const base = 'https://example.com/dir/page.html';

test('URLs survive a round trip', () => {
  for (const url of ['https://example.com/', 'http://a.b:81/x/y?q=1&r=%20', 'https://e.com/a//b?u=https://x.y/z']) {
    assert.equal(fromProxyPath(rewriteUrl(url, base)).href, url);
  }
  assert.equal(fromProxyPath('/p/ftp/example.com/'), null);
  assert.equal(fromProxyPath('/p/https/'), null);
});

test('relative and special URLs', () => {
  assert.equal(rewriteUrl('../a.png', base), '/p/https/example.com/a.png');
  assert.equal(rewriteUrl('//cdn.net/a', base), '/p/https/cdn.net/a');
  for (const same of ['#top', 'mailto:a@b.c', 'data:text/plain,x', 'javascript:void(0)', '']) {
    assert.equal(rewriteUrl(same, base), same);
  }
});

test('srcset', () => {
  assert.equal(rewriteSrcset('a.png 1x, /b,c.png 2x', base),
    '/p/https/example.com/dir/a.png 1x, /p/https/example.com/b,c.png 2x');
});

test('css', () => {
  assert.equal(rewriteCss(`@import "x.css"; a{background:url( '/i.png' )}`, base),
    `@import "/p/https/example.com/dir/x.css"; a{background:url('/p/https/example.com/i.png')}`);
});

test('js: only absolute imports change', () => {
  assert.equal(rewriteJs(`import a from"/a.js";import("https://c.d/e.js");import "./b.js";x="/c"`, base),
    `import a from"/p/https/example.com/a.js";import("/p/https/c.d/e.js");import "./b.js";x="/c"`);
});

test('html: links, entities, quotes and a > inside an attribute', () => {
  const html = rewriteHtml(`<html><head></head><body><a title="a>b" href='/x?a=1&amp;b=2'>1 < 2</a><img src=i.png></body></html>`, base);
  assert.match(html, /^<html><head><script src="\/shim\.js"/);
  assert.match(html, /<a title="a&gt;b" href="\/p\/https\/example\.com\/x\?a=1&amp;b=2">1 < 2<\/a>/);
  assert.match(html, /<img src="\/p\/https\/example\.com\/dir\/i\.png">/);
});

test('html: script text and comments are left alone', () => {
  const script = `<script>var a = "<a href='/x'>";</script><!-- <img src="/y"> -->`;
  assert.ok(rewriteHtml(script, base).endsWith(script));
});

test('html: base, refresh, CSP and integrity', () => {
  const html = rewriteHtml(`<base href="/other/"><meta http-equiv="Content-Security-Policy" content="x"><meta http-equiv=refresh content="0; url='n.html'"><script src=s.js integrity=abc></script>`, base);
  assert.doesNotMatch(html, /Content-Security-Policy|integrity/);
  assert.match(html, /content="0; url=\/p\/https\/example\.com\/other\/n\.html"/);
  assert.match(html, /src="\/p\/https\/example\.com\/other\/s\.js"/);
});

test('html: broken and hostile input finishes quickly', () => {
  const start = Date.now();
  for (const bad of ['<', '<a', '<a href="', '<!--', '<a "', '<script>', '<a =']) {
    rewriteHtml(bad.repeat(50_000), base);
  }
  assert.ok(Date.now() - start < 3000, `took ${Date.now() - start}ms`);
});

test('private addresses are recognised', () => {
  for (const ip of ['127.0.0.1', '10.1.1.1', '192.168.1.1', '172.31.0.1', '169.254.169.254', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', 'nope']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
});
