const CACHE_NAME = 'digitalizador-shell-v0.4.10';
const ASSET_CACHE_NAME = 'digitalizador-processing-assets-v1';

// Somente dependências públicas, com versões/commits fixados no app.js.
// O cache separado sobrevive às atualizações do shell.
const PINNED_PROCESSING_ASSETS = [
  /^https:\/\/cdn\\.jsdelivr\\.net\/npm\/tesseract\\.js@7\\.0\\.0\//,
  /^https:\/\/cdn\\.jsdelivr\\.net\/npm\/tesseract\\.js-core@7\\.0\\.0\//,
  /^https:\/\/cdn\\.jsdelivr\\.net\/npm\/@tesseract\\.js-data\/por@1\\.0\\.0\//,
  /^https:\/\/cdn\\.jsdelivr\\.net\/npm\/jszip@3\\.10\\.2\//,
  /^https:\/\/cdnjs\\.cloudflare\\.com\/ajax\/libs\/pdf\\.js\/6\\.5\\.438\//,
  /^https:\/\/cdn\\.jsdelivr\\.net\/gh\/LibreOffice\/dictionaries@5cf23af85b47be6e398add826da1a02175be4238\/pt_BR\//,
  /^https:\/\/raw\\.githubusercontent\\.com\/LibreOffice\/dictionaries\/5cf23af85b47be6e398add826da1a02175be4238\/pt_BR\//
];

function isPinnedProcessingAsset(url) {
  return url.protocol === 'https:' && PINNED_PROCESSING_ASSETS.some(pattern => pattern.test(url.href));
}

const APP_SHELL = [
  './', './index.html', './styles.css', './app.js', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './vendor/typo/typo.js'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('digitalizador-shell-') && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // Dependências com URL imutável: cache-first evita novo download após o primeiro uso
  // online. Se a rede falhar e o recurso já tiver sido armazenado, reutiliza a cópia.
  if (isPinnedProcessingAsset(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(ASSET_CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) {
        try { await cache.put(request, response.clone()); }
        catch (_) { /* Quota/armazenamento indisponível: a resposta de rede continua utilizável. */ }
      }
      return response;
    })());
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response.ok && (request.destination === 'script' || request.destination === 'style')) {
          const cache = await caches.open(CACHE_NAME);
          cache.put(request, response.clone());
        }
        return response;
      } catch (error) {
        if (request.mode === 'navigate') return caches.match('./index.html');
        throw error;
      }
    })());
  }
});
