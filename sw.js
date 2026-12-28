// Meu VS — funciona offline: guarda os arquivos do app no aparelho.
const CACHE = 'meu-vs-v2.12.0';
const FILES = ['./', 'index.html', 'style.css', 'theme.css', 'app.js', 'analysis.js', 'voice.js', 'pads.js', 'metro.js', 'editview.js', 'arranjo.js', 'ensaio.js', 'capas.js', 'padrao.js', 'backup.js', 'juntar.js', 'sync.js', 'worklet.js', 'manifest.json', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'logo.jpg', ...['intro', 'verso', 'versob', 'pre', 'refrao', 'ponte', 'final', '1', '2', '3', '4'].map((c) => `cues/${c}.wav`)];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== 'meu-vs-cdn').map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Usa a cópia salva na hora (rápido e offline) e atualiza em segundo plano.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  // motor do reconhecedor de voz (CDN): guarda no aparelho na 1ª vez e usa offline depois
  if (new URL(req.url).hostname === 'cdn.jsdelivr.net') {
    e.respondWith(caches.open('meu-vs-cdn').then((cache) => cache.match(req).then((hit) => hit || fetch(req).then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; }))));
    return;
  }
  if (new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(req, { ignoreSearch: true }).then((hit) => {
        const net = fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => hit);
        return hit || net;
      })
    )
  );
});
