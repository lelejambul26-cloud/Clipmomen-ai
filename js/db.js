// IndexedDB local storage layer for CLIPMOMEN AI.
// Stores project metadata, clips, render records, and settings strictly on-device.
// Large video blobs are NOT saved permanently unless the user explicitly enables it.

const DB_NAME = 'clipmomen_ai_db';
const DB_VERSION = 1;

export const DEFAULT_SETTINGS = {
  id: 'app_settings',
  preset: 'normal', // 'ringan' | 'normal' | 'maksimal'
  clipCount: 5,
  clipDuration: 30,
  resolution: '720p', // '540p' | '720p' | '1080p'
  renderEngine: 'auto', // 'auto' | 'webcodecs' | 'mediarecorder'
  saveRenderBlobs: false, // explicit consent required!
  defaultSubtitleStyle: 'viral_podcast',
  defaultSubtitleSize: 1.0,
  defaultSubtitlePosition: 78, // % from top
  defaultTextColor: '#ffffff',
  defaultHighlightColor: '#facc15',
  defaultBgEnabled: true,
  defaultBgOpacity: 0.55,
};

let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB tidak tersedia pada browser ini.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('projects')) {
        const s = db.createObjectStore('projects', { keyPath: 'id' });
        s.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('clips')) {
        const s = db.createObjectStore('clips', { keyPath: 'id' });
        s.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains('renders')) {
        const s = db.createObjectStore('renders', { keyPath: 'id' });
        s.createIndex('projectId', 'projectId', { unique: false });
        s.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Gagal membuka IndexedDB.'));
  });
  return dbPromise;
}

async function txStore(storeName, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    try {
      result = fn(store);
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve(result?.result !== undefined ? result.result : result);
    tx.onerror = () => reject(tx.error || new Error(`IndexedDB error (${storeName})`));
    tx.onabort = () => reject(tx.error || new Error(`IndexedDB abort (${storeName})`));
  });
}

export async function getSettings() {
  try {
    const saved = await txStore('settings', 'readonly', (s) => s.get('app_settings'));
    return { ...DEFAULT_SETTINGS, ...(saved || {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(partial) {
  const merged = { ...(await getSettings()), ...partial, id: 'app_settings' };
  try {
    await txStore('settings', 'readwrite', (s) => s.put(merged));
  } catch {
    // Non-fatal in private browsing if storage quota is blocked
  }
  return merged;
}

export async function saveProject(project) {
  const record = { ...project, updatedAt: Date.now() };
  await txStore('projects', 'readwrite', (s) => s.put(record));
  return record;
}

export async function listProjects() {
  try {
    const items = await txStore('projects', 'readonly', (s) => s.getAll());
    return (items || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch {
    return [];
  }
}

export async function getProject(projectId) {
  return txStore('projects', 'readonly', (s) => s.get(projectId));
}

export async function saveClips(projectId, clips) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('clips', 'readwrite');
    const store = tx.objectStore('clips');
    // Remove previous clips for this project before saving new set
    const idx = store.index('projectId');
    const cursorReq = idx.openCursor(IDBKeyRange.only(projectId));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      } else {
        for (const clip of clips) {
          store.put({ ...clip, projectId });
        }
      }
    };
    tx.oncomplete = () => resolve(clips);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getClipsByProject(projectId) {
  try {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('clips', 'readonly');
      const req = tx.objectStore('clips').index('projectId').getAll(IDBKeyRange.only(projectId));
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => (b.score || 0) - (a.score || 0)));
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function saveRenderRecord(record, blobToPersist = null) {
  const entry = {
    ...record,
    createdAt: record.createdAt || Date.now(),
    blob: blobToPersist || null,
    hasSavedBlob: Boolean(blobToPersist),
  };
  await txStore('renders', 'readwrite', (s) => s.put(entry));
  return entry;
}

export async function listRenders() {
  try {
    const items = await txStore('renders', 'readonly', (s) => s.getAll());
    return (items || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  } catch {
    return [];
  }
}

export async function deleteProject(projectId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['projects', 'clips', 'renders'], 'readwrite');
    tx.objectStore('projects').delete(projectId);

    const clipIdx = tx.objectStore('clips').index('projectId');
    const cReq = clipIdx.openCursor(IDBKeyRange.only(projectId));
    cReq.onsuccess = () => {
      const c = cReq.result;
      if (c) {
        c.delete();
        c.continue();
      }
    };

    const renIdx = tx.objectStore('renders').index('projectId');
    const rReq = renIdx.openCursor(IDBKeyRange.only(projectId));
    rReq.onsuccess = () => {
      const c = rReq.result;
      if (c) {
        c.delete();
        c.continue();
      }
    };

    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteRender(renderId) {
  await txStore('renders', 'readwrite', (s) => s.delete(renderId));
}

export async function clearHistory() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['projects', 'clips', 'renders'], 'readwrite');
    tx.objectStore('projects').clear();
    tx.objectStore('clips').clear();
    tx.objectStore('renders').clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearAppCaches() {
  if ('caches' in window) {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    return keys.length;
  }
  return 0;
}

export async function getStorageInfo() {
  if (!navigator.storage?.estimate) {
    return { supported: false, usage: 0, quota: 0, percent: 0 };
  }
  try {
    const est = await navigator.storage.estimate();
    const usage = est.usage || 0;
    const quota = est.quota || 0;
    const percent = quota > 0 ? Math.min(100, (usage / quota) * 100) : 0;
    return { supported: true, usage, quota, percent };
  } catch {
    return { supported: false, usage: 0, quota: 0, percent: 0 };
  }
}
