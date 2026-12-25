// 每次改動程式都要更新這個版本號，手機才會抓新版
const V = 'ridge-1.16.10';
const FILES = ['./', 'index.html', 'app.css', 'app.js', 'geo.js', 'router.js', 'recorder.js', 'store.js', 'coords.js', 'routes.json', 'import-worker.js', 'search-worker.js', 'manifest.webmanifest',
  'vendor/maplibre-gl.js', 'vendor/maplibre-gl.css', 'vendor/pmtiles.js', 'vendor/fflate.js',
  'style/style.json', 'style/paper.json',
  ...['sprite', 'sprite-paper'].flatMap(d => ['', '@2x'].flatMap(x => [`style/${d}/sprite${x}.json`, `style/${d}/sprite${x}.png`])),
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];
oninstall = e => e.waitUntil(caches.open(V).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
onactivate = e => e.waitUntil(caches.keys()
  .then(ks => Promise.all(ks.filter(k => k.startsWith('ridge-') && k !== V).map(k => caches.delete(k))))
  .then(() => clients.claim()));
onmessage = e => { if (e.data === 'update') skipWaiting(); };
onfetch = e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(caches.open(V).then(async c =>
    await c.match(e.request, { ignoreSearch: true }) ||
    (e.request.mode === 'navigate' && await c.match('index.html')) || fetch(e.request)));
};
