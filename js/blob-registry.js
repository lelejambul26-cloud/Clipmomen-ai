// Centralized Object URL lifecycle manager.
// Ensures Blob URLs are promptly revoked to prevent memory leaks on iPhone Safari.

class BlobRegistry {
  constructor() {
    this.map = new Map(); // tag -> url
    this.all = new Set();
  }

  create(blob, tag = '') {
    if (tag && this.map.has(tag)) {
      this.revoke(tag);
    }
    const url = URL.createObjectURL(blob);
    if (tag) {
      this.map.set(tag, url);
    }
    this.all.add(url);
    return url;
  }

  revoke(tag) {
    const url = this.map.get(tag);
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore already-revoked URL errors
      }
      this.map.delete(tag);
      this.all.delete(url);
    }
  }

  revokeUrl(url) {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore
    }
    this.all.delete(url);
    for (const [tag, u] of this.map.entries()) {
      if (u === url) this.map.delete(tag);
    }
  }

  revokePrefix(prefix) {
    for (const tag of [...this.map.keys()]) {
      if (tag.startsWith(prefix)) this.revoke(tag);
    }
  }

  revokeAll() {
    for (const url of this.all) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore
      }
    }
    this.map.clear();
    this.all.clear();
  }

  get activeCount() {
    return this.all.size;
  }
}

export const blobRegistry = new BlobRegistry();

// Clean up any dangling Blob URLs when the page is unloaded
window.addEventListener('pagehide', () => {
  blobRegistry.revokeAll();
});
