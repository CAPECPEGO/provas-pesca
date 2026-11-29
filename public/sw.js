/* Provas de Pesca: funciona sem internet e atualiza-se sozinha quando há internet. */
var CACHE = 'provas-pesca-app';
var FICHEIROS = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(FICHEIROS); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var r = e.request;
  if (r.method !== 'GET') return;
  if (new URL(r.url).pathname.indexOf('/api/') === 0) return;
  var mesma = new URL(r.url).origin === self.location.origin;
  /* Primeiro a rede (versão mais recente); se não houver rede ou demorar mais de 4 s, usa a cópia guardada. */
  var rede = mesma
    ? Promise.race([fetch(r, { cache: 'no-cache' }), new Promise(function (_, rej) { setTimeout(rej, 4000); })])
    : fetch(r);
  e.respondWith(rede.then(function (res) {
    if (res && (res.ok || res.type === 'opaque')) { var cp = res.clone(); caches.open(CACHE).then(function (c) { c.put(r, cp); }); }
    return res;
  }).catch(function () {
    return caches.match(r, { ignoreSearch: true }).then(function (m) { return m || (mesma ? caches.match('index.html') : Response.error()); });
  }));
});
