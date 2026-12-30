// Web Worker running Smart Moment scoring & Auto Clip selection off the main thread.
// Keeps iPhone Safari UI smooth and responsive during local analysis.
import { selectAutoClips } from '../clipper.js';

self.onmessage = (event) => {
  const { id, type, payload } = event.data || {};
  if (type === 'score') {
    try {
      const result = selectAutoClips(payload);
      self.postMessage({ id, ok: true, result });
    } catch (err) {
      self.postMessage({ id, ok: false, error: err?.message || String(err) });
    }
  }
};
