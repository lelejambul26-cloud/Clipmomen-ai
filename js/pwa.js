// Service Worker registration & offline status tracker
let deferredInstallPrompt = null;

export function registerPwa({ onUpdate, onInstallAvailable } = {}) {
  if ('serviceWorker' in navigator) {
    const doRegister = async () => {
      try {
        const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
        reg.addEventListener('updatefound', () => {
          const worker = reg.installing;
          if (!worker) return;
          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              onUpdate?.(reg);
            }
          });
        });
      } catch {
        // Non-fatal on non-HTTPS dev origins
      }
    };
    if (document.readyState === 'complete') {
      doRegister();
    } else {
      window.addEventListener('load', doRegister);
    }
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    onInstallAvailable?.(true);
  });
}

export async function promptInstallPwa() {
  if (!deferredInstallPrompt) return false;
  deferredInstallPrompt.prompt();
  const choice = await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  return choice?.outcome === 'accepted';
}

export async function isAppShellCached() {
  if (!('caches' in window)) return false;
  const keys = await caches.keys();
  return keys.some((k) => k.startsWith('clipmomen-ai-'));
}
