// 電波が無くても開けるように、アプリの部品を端末に置いておく。
// 先にネットを見て、取れたら置き直す(直した版がすぐ届く)。取れない時だけ置いた物を使う。
const CACHE = "runmenu-v13";
const FILES = ["./", "./index.html", "./paragon-ftms.js?v=1.2.0", "./manifest.json", "./icon-180.png", "./icon-192.png", "./icon-512.png"];
self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request, { cache: "no-cache" }).then(r => {   // 端末の古い控えを使わず、毎回新しい版か確かめる
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match("./index.html")))
  );
});
