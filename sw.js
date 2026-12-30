// CLIPMOMEN AI Service Worker — caches core app shell & local WASM DSP for offline use.
// Note: Optional large AI models (Whisper/FFmpeg WASM) are NOT pre-cached unless placed locally.

const CACHE_NAME = 'clipmomen-ai-v1.0.1';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/favicon.svg',
  './wasm/clipmomen_dsp.wasm',
  './js/app.js',
  './js/utils.js',
  './js/blob-registry.js',
  './js/capabilities.js',
  './js/dsp-wasm.js',
  './js/db.js',
  './js/clipper.js',
  './js/analyzer.js',
  './js/subtitles.js',
  './js/mp4-muxer.js',
  './js/ffmpeg-adapter.js',
  './js/renderer.js',
  './js/pwa.js',
  './js/ui-editor.js',
  './js/workers/analysis-worker.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Strictly ignore external origins — zero network upload/telemetry
  if (url.origin !== self.location.origin) return;

  // Never cache local video probe requests
  if (url.pathname.includes('/vendor/')) {
    event.respondWith(fetch(req));
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((resp) => {
          if (resp && resp.status === 200 && resp.type === 'basic') {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return resp;
        })
        .catch(() => {
          if (req.mode === 'navigate') return caches.match('./index.html');
          return new Response('Offline', { status: 503 });
        });
    })
  );
});
