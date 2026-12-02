// Tests for the service worker and the files it depends on.
// Run from the repo root with: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'http://localhost';
const SCOPE = `${ORIGIN}/`;

const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');

// Map a URL inside the app scope to a file in the repo ('/' is index.html).
function fileForUrl(url) {
  const { pathname } = new URL(url, SCOPE);
  return pathname === '/' ? 'index.html' : pathname.slice(1);
}

// Minimal in-memory Cache Storage. addAll() fails like the real one does when a
// file is missing, which is what broke the install before.
function createCaches() {
  const stores = new Map();
  const keyFor = (req, ignoreSearch) => {
    const url = new URL(typeof req === 'string' ? req : req.url, SCOPE);
    if (ignoreSearch) url.search = '';
    return url.href;
  };
  const makeCache = () => {
    const entries = new Map();
    return {
      entries,
      async addAll(requests) {
        for (const req of requests) {
          const file = path.join(ROOT, fileForUrl(req));
          if (!existsSync(file)) {
            throw new TypeError(`Failed to fetch ${req} (404)`);
          }
          entries.set(keyFor(req), new Response(readFileSync(file)));
        }
      },
      async put(req, response) {
        entries.set(keyFor(req), response);
      },
      async match(req, options = {}) {
        const hit = entries.get(keyFor(req, options.ignoreSearch));
        return hit ? hit.clone() : undefined;
      }
    };
  };
  return {
    stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, makeCache());
      return stores.get(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    }
  };
}

// Load sw.js in a sandbox and capture its event listeners.
function loadServiceWorker({ fetchImpl } = {}) {
  const listeners = {};
  const caches = createCaches();
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} }
  };
  const fetchCalls = [];
  const context = vm.createContext({
    self,
    caches,
    URL,
    Request,
    Response,
    console,
    fetch: async (req) => {
      fetchCalls.push(req.url);
      if (!fetchImpl) throw new TypeError('Failed to fetch (offline)');
      return fetchImpl(req);
    }
  });
  const assets = vm.runInContext(`${read('sw.js')}\n;ASSETS_TO_CACHE`, context);
  const cacheName = vm.runInContext('CACHE_NAME', context);
  return { listeners, caches, assets: [...assets], cacheName, fetchCalls };
}

function extendableEvent(extra = {}) {
  const pending = [];
  return {
    ...extra,
    pending,
    waitUntil(promise) { pending.push(promise); },
    async settle() {
      // waitUntil() can be called again while earlier promises run.
      for (let i = 0; i < pending.length; i++) await pending[i];
    }
  };
}

function fetchEvent(url, { method = 'GET', mode = 'no-cors' } = {}) {
  const event = extendableEvent({
    request: { url: new URL(url, SCOPE).href, method, mode },
    responded: null,
    respondWith(promise) { this.responded = Promise.resolve(promise); }
  });
  return event;
}

async function install(sw) {
  const event = extendableEvent();
  sw.listeners.install(event);
  await event.settle();
}

// Local files the page pulls in: <script src>, <link href>, plus manifest icons.
function localAssetsUsedByPage() {
  const html = read('index.html');
  const refs = new Set();
  for (const [, ref] of html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)) {
    if (!/^[a-z]+:|^\/\//i.test(ref)) refs.add(ref);
  }
  const manifest = JSON.parse(read('manifest.json'));
  for (const icon of manifest.icons) refs.add(icon.src);
  refs.add(manifest.start_url);
  return [...refs].map((ref) => new URL(ref, SCOPE).href);
}

test('every file the page needs is precached', () => {
  const { assets } = loadServiceWorker();
  const cached = new Set(assets.map((a) => new URL(a, SCOPE).href));
  const missing = localAssetsUsedByPage().filter((url) => !cached.has(url));
  assert.deepEqual(missing, [], 'add these to ASSETS_TO_CACHE in sw.js');
});

test('every precached file exists, so install does not fail', async () => {
  const sw = loadServiceWorker();
  const missing = sw.assets.filter((a) => !existsSync(path.join(ROOT, fileForUrl(a))));
  assert.deepEqual(missing, []);
  await install(sw);
  assert.equal(sw.caches.stores.get(sw.cacheName).entries.size, sw.assets.length);
});

test('manifest is linked, valid and its icons match their declared sizes', () => {
  assert.match(read('index.html'), /<link rel="manifest" href="manifest\.json">/);
  const manifest = JSON.parse(read('manifest.json'));
  assert.ok(manifest.name && manifest.start_url && manifest.display);
  const sizes = manifest.icons.map((icon) => icon.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'));
  for (const icon of manifest.icons) {
    const png = readFileSync(path.join(ROOT, icon.src));
    assert.equal(png.toString('latin1', 1, 4), 'PNG', `${icon.src} is not a PNG`);
    // Width and height live in the IHDR chunk at bytes 16-23.
    const actual = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
    assert.equal(actual, icon.sizes, `${icon.src} size`);
  }
});

test('activate removes caches from older versions', async () => {
  const sw = loadServiceWorker();
  await sw.caches.open('mileage-v1');
  await install(sw);
  const event = extendableEvent();
  sw.listeners.activate(event);
  await event.settle();
  assert.deepEqual(await sw.caches.keys(), [sw.cacheName]);
});

test('offline: app files are served from the cache', async () => {
  const sw = loadServiceWorker();
  await install(sw);
  for (const asset of ['./', './index.html', './db.js', './export.js', './analytics.js', './app.js']) {
    const event = fetchEvent(asset);
    sw.listeners.fetch(event);
    const response = await event.responded;
    assert.equal(await response.text(), read(fileForUrl(asset)), asset);
    await event.settle();
  }
});

test('offline: a page load with a query string falls back to the cached page', async () => {
  const sw = loadServiceWorker();
  await install(sw);
  const event = fetchEvent('./index.html?source=pwa', { mode: 'navigate' });
  sw.listeners.fetch(event);
  const response = await event.responded;
  assert.equal(await response.text(), read('index.html'));
});

test('offline: an unknown page load falls back to the app shell', async () => {
  const sw = loadServiceWorker();
  await install(sw);
  const event = fetchEvent('./trips', { mode: 'navigate' });
  sw.listeners.fetch(event);
  const response = await event.responded;
  assert.equal(await response.text(), read('index.html'));
});

test('offline: an uncached non-page request still fails', async () => {
  const sw = loadServiceWorker();
  await install(sw);
  const event = fetchEvent('./missing.js');
  sw.listeners.fetch(event);
  await assert.rejects(event.responded, /Failed to fetch/);
});

test('online: cached copy is returned now and refreshed for next time', async () => {
  const sw = loadServiceWorker({ fetchImpl: async () => new Response('/* new app.js */') });
  await install(sw);

  const first = fetchEvent('./app.js');
  sw.listeners.fetch(first);
  assert.equal(await (await first.responded).text(), read('app.js'));
  await first.settle();
  assert.deepEqual(sw.fetchCalls, [`${ORIGIN}/app.js`]);

  const second = fetchEvent('./app.js');
  sw.listeners.fetch(second);
  assert.equal(await (await second.responded).text(), '/* new app.js */');
  await second.settle();
});

test('online: error responses do not overwrite the cache', async () => {
  const sw = loadServiceWorker({ fetchImpl: async () => new Response('oops', { status: 500 }) });
  await install(sw);
  const first = fetchEvent('./styles.css');
  sw.listeners.fetch(first);
  await first.responded;
  await first.settle();

  const second = fetchEvent('./styles.css');
  sw.listeners.fetch(second);
  assert.equal(await (await second.responded).text(), read('styles.css'));
});

test('cross-origin and non-GET requests are left to the browser', async () => {
  const sw = loadServiceWorker({ fetchImpl: async () => new Response('x') });
  for (const event of [
    fetchEvent('https://example.com/lib.js'),
    fetchEvent('./index.html', { method: 'POST' })
  ]) {
    sw.listeners.fetch(event);
    assert.equal(event.responded, null);
  }
  assert.deepEqual(sw.fetchCalls, []);
});
