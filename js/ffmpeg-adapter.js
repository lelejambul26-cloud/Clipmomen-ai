// Optional local FFmpeg WASM compatibility adapter.
// Never loads FFmpeg from external CDNs and never assumes SharedArrayBuffer works on Safari iOS.

export async function probeLocalFfmpegWasm() {
  const hasSharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined' && Boolean(window.crossOriginIsolated);
  let hasLocalAssets = false;
  try {
    const resp = await fetch('./vendor/manifest.json', { cache: 'no-store' });
    if (resp.ok) {
      const m = await resp.json();
      hasLocalAssets = Boolean(m?.ffmpegWasm);
    }
  } catch {
    hasLocalAssets = false;
  }

  return {
    available: hasLocalAssets,
    multiThreadCapable: hasSharedArrayBuffer,
    reason: hasLocalAssets
      ? hasSharedArrayBuffer
        ? 'FFmpeg WASM lokal siap (multi-thread).'
        : 'FFmpeg WASM lokal ditemukan (single-thread — aman tanpa SharedArrayBuffer).'
      : 'Asset FFmpeg WASM lokal (~25–30 MB) tidak dibundel agar aplikasi tetap ringan di Safari iPhone. Menggunakan WebCodecs MP4 / MediaRecorder native.',
  };
}
