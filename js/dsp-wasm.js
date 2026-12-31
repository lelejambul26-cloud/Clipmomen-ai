// Loader & safe JS fallback for /wasm/clipmomen_dsp.wasm
// Computes RMS, Peak, Zero-Crossing Rate, and L1 RGBA frame difference locally.

let wasmInstance = null;
let loadAttempted = false;
let loadPromise = null;
let wasmActive = false;

function ensureCapacity(memory, requiredBytes) {
  const current = memory.buffer.byteLength;
  if (requiredBytes <= current) return true;
  const pageSize = 65536;
  const extraPages = Math.ceil((requiredBytes - current) / pageSize);
  try {
    memory.grow(extraPages);
    return true;
  } catch {
    return false;
  }
}

export async function initDspWasm(baseUrl = './wasm/clipmomen_dsp.wasm') {
  if (loadAttempted) return wasmActive;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    loadAttempted = true;
    if (typeof WebAssembly !== 'object' || typeof WebAssembly.instantiate !== 'function') {
      wasmActive = false;
      return false;
    }
    try {
      const resp = await fetch(baseUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes);
      if (
        instance?.exports?.memory &&
        typeof instance.exports.computeRms === 'function' &&
        typeof instance.exports.computePeak === 'function' &&
        typeof instance.exports.computeZcr === 'function' &&
        typeof instance.exports.computeFrameDiff === 'function'
      ) {
        wasmInstance = instance;
        wasmActive = true;
        return true;
      }
    } catch {
      wasmActive = false;
    }
    return false;
  })();

  return loadPromise;
}

export function isWasmActive() {
  return wasmActive;
}

export function computeAudioStats(samples) {
  const len = samples.length;
  if (len === 0) return { rms: 0, peak: 0, zcr: 0 };

  if (wasmActive && wasmInstance) {
    const byteLen = len * 4;
    if (ensureCapacity(wasmInstance.exports.memory, byteLen)) {
      const view = new Float32Array(wasmInstance.exports.memory.buffer, 0, len);
      view.set(samples);
      return {
        rms: wasmInstance.exports.computeRms(0, len),
        peak: wasmInstance.exports.computePeak(0, len),
        zcr: wasmInstance.exports.computeZcr(0, len),
      };
    }
  }

  // Exact JavaScript fallback
  let sum = 0;
  let peak = 0;
  let crossings = 0;
  let prev = samples[0];
  for (let i = 0; i < len; i++) {
    const s = samples[i];
    sum += s * s;
    const a = s < 0 ? -s : s;
    if (a > peak) peak = a;
    if (i > 0) {
      if (prev * s < 0) crossings++;
      prev = s;
    }
  }
  return {
    rms: Math.sqrt(sum / len),
    peak,
    zcr: len > 1 ? crossings / (len - 1) : 0,
  };
}

export function computeFrameDiff(prevBytes, currBytes) {
  const byteLen = Math.min(prevBytes.length, currBytes.length);
  if (byteLen < 4) return 0;

  if (wasmActive && wasmInstance) {
    const alignedPrev = 0;
    const alignedCurr = Math.ceil(byteLen / 8) * 8;
    const needed = alignedCurr + byteLen;
    if (ensureCapacity(wasmInstance.exports.memory, needed)) {
      const mem = new Uint8Array(wasmInstance.exports.memory.buffer);
      mem.set(prevBytes.subarray(0, byteLen), alignedPrev);
      mem.set(currBytes.subarray(0, byteLen), alignedCurr);
      return wasmInstance.exports.computeFrameDiff(alignedPrev, alignedCurr, byteLen);
    }
  }

  // Exact JavaScript fallback
  let sum = 0;
  let pixels = 0;
  for (let i = 0; i < byteLen; i += 4) {
    sum += Math.abs(prevBytes[i] - currBytes[i]);
    sum += Math.abs(prevBytes[i + 1] - currBytes[i + 1]);
    sum += Math.abs(prevBytes[i + 2] - currBytes[i + 2]);
    pixels++;
  }
  return pixels > 0 ? sum / (pixels * 765) : 0;
}
