import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
const origin = 'https://kharu.app';
const play = 'https://play.google.com/store/apps/details?id=app.kharu';
const config = JSON.parse(read('vercel.json'));
const redirects = new Map(config.redirects.map((route) => [route.source, route.destination]));
const rewrites = new Map(config.rewrites.map((route) => [route.source, route.destination]));
const routeFile = (path) => {
  const direct = rewrites.get(path) ?? path;
  const candidate = join(root, direct);
  return existsSync(candidate) && statSync(candidate).isDirectory() ? direct.replace(/\/$/, '') + '/index.html' : direct;
};
const files = [...read('sitemap.xml').matchAll(/<loc>https:\/\/kharu\.app\/([^<]+)<\/loc>/g)].map(([, path]) => path);
const sitemap = files.flatMap((path) => [...read(path).matchAll(/<loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/g)]);
const paths = new Set(sitemap.map(([, url]) => new URL(url).pathname));
const types = (node) => [].concat(node['@type'] ?? []);
const schema = (html) => [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)]
  .flatMap(([, json]) => { const node = JSON.parse(json); return node['@graph'] ?? [node]; });
const unescape = (content) => content.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').trim();

test('sitemaps and routes agree on canonical, server-rendered indexable pages', () => {
  assert.equal(files.length, 2);
  assert.equal(paths.size, sitemap.length);
  assert.equal(paths.size, 22);
  const titles = new Set();
  const descriptions = new Set();
  for (const [, url, lastmod] of sitemap) {
    const u = new URL(url);
    assert.equal(u.origin, origin);
    assert.ok(!redirects.has(u.pathname), url);
    assert.match(lastmod, /^\d{4}-\d{2}-\d{2}$/);
    const html = read(routeFile(u.pathname));
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`), url);
    assert.ok(html.includes(`<meta property="og:url" content="${url}">`), url);
    assert.doesNotMatch(html, /<meta[^>]*content="[^"]*noindex/i, url);
    assert.match(html, /<main id="main">/);
    assert.equal([...html.matchAll(/<h1>/g)].length, 1, url);
    const title = html.match(/<title>([^<]+)<\/title>/)[1];
    const description = html.match(/name="description" content="([^"]+)"/)[1];
    assert.ok(!titles.has(title) && !descriptions.has(description), url);
    titles.add(title);
    descriptions.add(description);
    for (const key of ['og:title', 'og:description', 'og:image', 'twitter:card']) {
      assert.ok(html.includes(`="${key}"`), `${url} missing ${key}`);
    }
    for (const article of schema(html).filter((node) => types(node).includes('Article') && node.dateModified)) {
      assert.equal(article.dateModified, lastmod, url);
      assert.ok(html.includes(`datetime="${lastmod}"`), url);
    }
  }
});

test('directory aliases and legacy policy routes redirect in one hop', () => {
  for (const { source, destination, permanent } of config.redirects) {
    assert.equal(permanent, true, source);
    assert.ok(!redirects.has(destination), source);
    assert.ok(paths.has(destination), source);
    assert.ok(existsSync(join(root, routeFile(destination))), source);
  }
  assert.equal(redirects.get('/privacy.html'), '/privacy');
  assert.equal(redirects.get('/delete-data.html'), '/delete-data');
  assert.equal(redirects.get('/guides'), '/guides/');
  assert.equal(redirects.get('/features/screen-time-reminders/'), '/features/screen-time-reminders');
  assert.ok(!paths.has('/404.html') && !paths.has('/tests/'));
  assert.match(read('.vercelignore'), /\/tests\//);
});

test('internal links, images, and installation destinations resolve', () => {
  for (const path of paths) {
    const html = read(routeFile(path));
    for (const [, ref] of html.matchAll(/(?:href|src|srcset)="([^"]+)"/g)) {
      const u = new URL(ref, origin + path);
      if (u.origin === origin) {
        assert.ok(existsSync(join(root, routeFile(u.pathname))), `${path}: ${ref}`);
        assert.ok(!redirects.has(u.pathname), `${path}: redirected ${ref}`);
        if (u.hash) assert.ok(read(routeFile(u.pathname)).includes(`id="${u.hash.slice(1)}"`), `${path}: missing fragment ${ref}`);
      } else if (u.hostname === 'play.google.com' && u.pathname === '/store/apps/details') {
        assert.ok(ref === play || path === '/compare/screenzen-one-sec' && ref === 'https://play.google.com/store/apps/details?id=com.screenzen', path);
      }
    }
    for (const [image] of html.matchAll(/<img\b[^>]+>/g)) {
      assert.match(image, /\balt="[^"]*"/, path);
      if (image.includes('/app-captures/')) {
        assert.match(image, /alt="[^"]+"/, path);
        assert.match(image, /width="480" height="960"/, path);
      }
    }
    assert.doesNotMatch(html, /googletagmanager|google-analytics|gtag\(|facebook\.net|plausible\.io/i, path);
  }
});

test('FAQ markup matches visible Q&A and the app entity has truthful installation details', () => {
  for (const path of paths) {
    const html = read(routeFile(path));
    const faq = schema(html).find((node) => types(node).includes('FAQPage'));
    if (!faq) continue;
    const pattern = path === '/faq/'
      ? /<h3 id="[^"]+">(.*?)<\/h3>\s*<p>(.*?)<\/p>/gs
      : path === '/support'
        ? /<div class="info-card"><h3>(.*?)<\/h3><p>(.*?)<\/p><\/div>/gs
        : /<details><summary>(.*?)<\/summary><p>(.*?)<\/p><\/details>/gs;
    const visible = [...html.matchAll(pattern)].map(([, q, a]) => [unescape(q), unescape(a)]);
    assert.deepEqual(faq.mainEntity.map((q) => [q.name, q.acceptedAnswer.text]), visible, path);
  }
  const home = read('index.html');
  const all = schema(home);
  const app = all.find((node) => types(node).includes('MobileApplication'));
  assert.equal(app.identifier, 'app.kharu');
  assert.equal(app.alternateName, 'Kharu: Reduce Screen Time');
  assert.equal(app.installUrl, play);
  assert.equal(app.downloadUrl, play);
  assert.ok(home.includes(app.description));
  assert.equal(String(app.offers.price), '0');
  assert.equal(app.operatingSystem, 'Android 9 or later');
  assert.ok(all.some((node) => node['@id'] === app.publisher['@id'] && node.name === 'Tuftlight Studio'));
  assert.doesNotMatch(home, /"aggregateRating"|"ratingValue"|"review"/);
  assert.ok(read('llms.txt').includes(app.description));
  for (const [, url] of read('llms.txt').matchAll(/\(https:\/\/kharu\.app(\/[^)#]*)\)/g)) assert.ok(paths.has(url), url);
});

test('crawler policy retains the owner baseline', () => {
  assert.equal(read('robots.txt'), 'User-agent: *\nAllow: /\n\nSitemap: https://kharu.app/sitemap.xml\n');
});
