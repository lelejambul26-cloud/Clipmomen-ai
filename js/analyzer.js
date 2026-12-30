// Memory-safe local Audio + Visual + Transcript analyzer for Safari iPhone.
// - Never loads all video frames into RAM (reuses one tiny canvas).
// - Uses real clipmomen_dsp.wasm module with transparent JS fallback.
// - Supports AbortController cancellation and Ringan / Normal / Maksimal presets.

import { initDspWasm, computeAudioStats, computeFrameDiff, isWasmActive } from './dsp-wasm.js';
import { parseTranscript, selectAutoClips } from './clipper.js';
import { sleep } from './utils.js';

export const PRESET_CONFIG = {
  ringan: {
    id: 'ringan',
    label: 'Ringan',
    desc: 'Hemat RAM & cepat untuk video pendek',
    binDuration: 0.5,
    maxDecodeMB: 110,
    maxFrames: 36,
    canvasW: 64,
    canvasH: 36,
    skipVisualIfLongSec: 360,
  },
  normal: {
    id: 'normal',
    label: 'Normal',
    desc: 'Seimbang: analisis audio & visual bertahap',
    binDuration: 0.5,
    maxDecodeMB: 200,
    maxFrames: 72,
    canvasW: 88,
    canvasH: 50,
    skipVisualIfLongSec: 900,
  },
  maksimal: {
    id: 'maksimal',
    label: 'Maksimal',
    desc: 'Sampling visual lebih detail (RAM lebih besar)',
    binDuration: 0.25,
    maxDecodeMB: 340,
    maxFrames: 128,
    canvasW: 112,
    canvasH: 64,
    skipVisualIfLongSec: 1800,
  },
};

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Analisis dibatalkan oleh pengguna.');
    err.name = 'AbortError';
    throw err;
  }
}

// Compute simple RGB histogram difference (scene cut detector) using 24 bins
function computeHistDiff(prevBytes, currBytes) {
  const bins = 8; // 8 bins per channel = 24 total
  const hA = new Float32Array(bins * 3);
  const hB = new Float32Array(bins * 3);
  const n = Math.min(prevBytes.length, currBytes.length);
  let pixels = 0;
  for (let i = 0; i < n; i += 4) {
    hA[(prevBytes[i] >> 5)]++;
    hA[bins + (prevBytes[i + 1] >> 5)]++;
    hA[bins * 2 + (prevBytes[i + 2] >> 5)]++;
    hB[(currBytes[i] >> 5)]++;
    hB[bins + (currBytes[i + 1] >> 5)]++;
    hB[bins * 2 + (currBytes[i + 2] >> 5)]++;
    pixels++;
  }
  if (!pixels) return 0;
  let diff = 0;
  for (let k = 0; k < hA.length; k++) {
    diff += Math.abs(hA[k] - hB[k]) / pixels;
  }
  return Math.min(1, diff / 3);
}

// Segmented local audio extraction via Web Audio API decodeAudioData
async function analyzeAudio(file, duration, cfg, onProgress, signal) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    return { bins: [], warning: 'Web Audio API tidak tersedia — hanya memakai analisis visual/teks.' };
  }

  const sizeMB = file.size / (1024 * 1024);
  if (sizeMB > cfg.maxDecodeMB) {
    return {
      bins: [],
      warning: `Ukuran file (${sizeMB.toFixed(0)} MB) melampaui batas aman mode ${cfg.label} (${cfg.maxDecodeMB} MB). Analisis audio dilewati agar Safari iPhone tidak kehabisan memori — menggunakan analisis visual.`,
    };
  }

  onProgress?.({ stage: 'audio', pct: 12, message: 'Membaca data audio lokal…' });
  throwIfAborted(signal);

  let arrayBuf = null;
  let ctx = null;
  let audioBuffer = null;

  try {
    arrayBuf = await file.arrayBuffer();
    throwIfAborted(signal);

    ctx = new AudioCtx();
    audioBuffer = await ctx.decodeAudioData(arrayBuf.slice(0));
    arrayBuf = null; // Free raw copy immediately for iPhone RAM hygiene!
    throwIfAborted(signal);

    const sampleRate = audioBuffer.sampleRate;
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
    const totalSamples = ch0.length;
    const winSamples = Math.max(256, Math.floor(sampleRate * cfg.binDuration));
    const totalBins = Math.ceil(totalSamples / winSamples);
    const bins = [];

    // Downsample chunk buffer to cap memory & keep DSP blazing fast
    const maxChunkEval = 4096;
    const chunk = new Float32Array(maxChunkEval);

    for (let b = 0; b < totalBins; b++) {
      throwIfAborted(signal);
      const start = b * winSamples;
      const end = Math.min(totalSamples, start + winSamples);
      const span = end - start;
      const stride = Math.max(1, Math.floor(span / maxChunkEval));
      let len = 0;
      for (let i = start; i < end && len < maxChunkEval; i += stride) {
        chunk[len++] = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      }
      const stats = computeAudioStats(chunk.subarray(0, len));
      bins.push({
        t: b * cfg.binDuration,
        rms: stats.rms,
        peak: stats.peak,
        zcr: stats.zcr,
      });

      if (b % 40 === 0) {
        const pct = 15 + Math.round((b / Math.max(1, totalBins)) * 30);
        onProgress?.({
          stage: 'audio',
          pct,
          message: `Menganalisis energi audio ${Math.round((b / totalBins) * 100)}% (${isWasmActive() ? 'WASM' : 'JS'})…`,
        });
        await sleep(0); // Yield to UI thread so Cancel stays responsive
      }
    }

    return { bins, warning: null };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return {
      bins: [],
      warning: `Decode audio penuh gagal (${err?.message || 'format/memori'}). Melanjutkan dengan analisis visual lokal.`,
    };
  } finally {
    arrayBuf = null;
    audioBuffer = null;
    if (ctx && typeof ctx.close === 'function') {
      try {
        await ctx.close();
      } catch {
        // Ignore
      }
    }
  }
}

// Memory-safe visual frame sampler (single tiny canvas reused across seeks)
async function analyzeVisual(videoUrl, duration, cfg, hasFaceDetector, onProgress, signal) {
  if (!videoUrl || duration <= 0) return { samples: [], warning: null };
  if (duration > cfg.skipVisualIfLongSec && cfg.id === 'ringan') {
    return { samples: [], warning: 'Video panjang pada mode Ringan — sampling visual dikurangi.' };
  }

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.preload = 'metadata';
  video.src = videoUrl;

  const waitEvent = (target, name, timeoutMs = 6000) =>
    new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          cleanup();
          resolve(false);
        }
      }, timeoutMs);
      const ok = () => {
        if (!done) {
          done = true;
          cleanup();
          resolve(true);
        }
      };
      const fail = () => {
        if (!done) {
          done = true;
          cleanup();
          resolve(false);
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        target.removeEventListener(name, ok);
        target.removeEventListener('error', fail);
      };
      target.addEventListener(name, ok, { once: true });
      target.addEventListener('error', fail, { once: true });
    });

  const loaded = await waitEvent(video, 'loadedmetadata', 7000);
  if (!loaded || !video.videoWidth) {
    video.src = '';
    return { samples: [], warning: 'Metadata video tidak terbaca untuk sampling visual.' };
  }

  const canvas = document.createElement('canvas');
  canvas.width = cfg.canvasW;
  canvas.height = cfg.canvasH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  let faceDetector = null;
  if (hasFaceDetector) {
    try {
      faceDetector = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 3 });
    } catch {
      faceDetector = null;
    }
  }

  const frameCount = Math.max(8, Math.min(cfg.maxFrames, Math.floor(duration / Math.max(0.8, duration / cfg.maxFrames))));
  const samples = [];
  let prevBytes = null;

  try {
    for (let i = 0; i < frameCount; i++) {
      throwIfAborted(signal);
      const t = Math.min(Math.max(0, duration - 0.1), (i / Math.max(1, frameCount - 1)) * duration);
      video.currentTime = t;
      await waitEvent(video, 'seeked', 4500);
      throwIfAborted(signal);

      ctx.drawImage(video, 0, 0, cfg.canvasW, cfg.canvasH);
      const imgData = ctx.getImageData(0, 0, cfg.canvasW, cfg.canvasH);
      const currBytes = imgData.data;

      let diff = 0;
      let sceneCut = 0;
      if (prevBytes) {
        diff = computeFrameDiff(prevBytes, currBytes);
        sceneCut = computeHistDiff(prevBytes, currBytes);
      }

      // Compute average luminance
      let lumSum = 0;
      const stepPx = 16;
      let lumCnt = 0;
      for (let p = 0; p < currBytes.length; p += stepPx) {
        lumSum += currBytes[p] * 0.299 + currBytes[p + 1] * 0.587 + currBytes[p + 2] * 0.114;
        lumCnt++;
      }
      const brightness = lumCnt ? lumSum / (lumCnt * 255) : 0;

      // Optional native FaceDetector (only if browser exposes it)
      let faceCount = 0;
      if (faceDetector && i % 3 === 0) {
        try {
          const faces = await faceDetector.detect(canvas);
          faceCount = faces?.length || 0;
        } catch {
          faceDetector = null;
        }
      }

      // Store compact copy only for next comparison — never accumulate frame buffers!
      prevBytes = new Uint8ClampedArray(currBytes);

      samples.push({ t, diff, sceneCut, brightness, faceCount });

      const pct = 48 + Math.round(((i + 1) / frameCount) * 34);
      onProgress?.({
        stage: 'visual',
        pct,
        message: `Sampling frame visual ${i + 1}/${frameCount} (${cfg.canvasW}×${cfg.canvasH})…`,
      });
      await sleep(0);
    }
    return { samples, warning: null };
  } finally {
    prevBytes = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    canvas.width = 0;
    canvas.height = 0;
  }
}

// Run scoring in Web Worker when available, else on main thread seamlessly
async function runScoringInWorker(payload) {
  if (typeof Worker !== 'function') {
    return selectAutoClips(payload);
  }
  return new Promise((resolve) => {
    let worker = null;
    let settled = false;
    const fallback = () => {
      if (settled) return;
      settled = true;
      if (worker) {
        try {
          worker.terminate();
        } catch {
          // Ignore
        }
      }
      resolve(selectAutoClips(payload));
    };

    try {
      worker = new Worker('./js/workers/analysis-worker.js', { type: 'module' });
      const timer = setTimeout(fallback, 12000);
      worker.onmessage = (e) => {
        if (settled) return;
        clearTimeout(timer);
        settled = true;
        worker.terminate();
        if (e.data?.ok) {
          resolve(e.data.result);
        } else {
          resolve(selectAutoClips(payload));
        }
      };
      worker.onerror = () => {
        clearTimeout(timer);
        fallback();
      };
      worker.postMessage({ id: 1, type: 'score', payload });
    } catch {
      fallback();
    }
  });
}

export async function analyzeVideoLocally({
  file,
  videoUrl,
  duration,
  preset = 'normal',
  clipCount = 5,
  clipDuration = 30,
  transcriptText = '',
  hasFaceDetector = false,
  onProgress,
  signal,
}) {
  const cfg = PRESET_CONFIG[preset] || PRESET_CONFIG.normal;
  const warnings = [];

  onProgress?.({ stage: 'init', pct: 5, message: 'Menyiapkan modul WebAssembly DSP lokal…' });
  const wasmReady = await initDspWasm('./wasm/clipmomen_dsp.wasm');
  throwIfAborted(signal);

  // 1. Audio Analysis (segmented & memory-guarded)
  const audioRes = await analyzeAudio(file, duration, cfg, onProgress, signal);
  if (audioRes.warning) warnings.push(audioRes.warning);
  throwIfAborted(signal);

  // 2. Visual Analysis (bounded frame sampling)
  onProgress?.({ stage: 'visual', pct: 46, message: 'Memulai analisis visual frame-demi-frame…' });
  const visualRes = await analyzeVisual(videoUrl, duration, cfg, hasFaceDetector, onProgress, signal);
  if (visualRes.warning) warnings.push(visualRes.warning);
  throwIfAborted(signal);

  // 3. Text / Transcript Analysis (optional local SRT/VTT/plain text)
  onProgress?.({ stage: 'text', pct: 85, message: 'Menganalisis transkrip & pola kalimat…' });
  const transcriptCues = parseTranscript(transcriptText, duration);
  throwIfAborted(signal);

  // 4. Score & Auto-Select clips (Web Worker)
  onProgress?.({ stage: 'scoring', pct: 92, message: 'Menghitung skor & memilih momen terbaik…' });
  const result = await runScoringInWorker({
    duration,
    audioBins: audioRes.bins,
    binDuration: cfg.binDuration,
    visualSamples: visualRes.samples,
    transcriptCues,
    clipCount,
    clipDuration,
  });
  throwIfAborted(signal);

  // Build compact waveform bars (max 96 bars) for touch timeline UI
  const waveformBars = [];
  const barCount = 96;
  if (audioRes.bins.length) {
    let maxRms = 0.001;
    for (const b of audioRes.bins) if (b.rms > maxRms) maxRms = b.rms;
    for (let i = 0; i < barCount; i++) {
      const start = Math.floor((i / barCount) * audioRes.bins.length);
      const end = Math.max(start + 1, Math.floor(((i + 1) / barCount) * audioRes.bins.length));
      let peak = 0;
      for (let j = start; j < end && j < audioRes.bins.length; j++) {
        if (audioRes.bins[j].rms > peak) peak = audioRes.bins[j].rms;
      }
      waveformBars.push(Number((peak / maxRms).toFixed(3)));
    }
  } else {
    for (let i = 0; i < barCount; i++) {
      const t = (i / barCount) * duration;
      const pt = result.timeline.find((p) => p.t >= t) || result.timeline[0];
      waveformBars.push(pt ? Number(Math.max(0.15, pt.s).toFixed(3)) : 0.35);
    }
  }

  onProgress?.({ stage: 'done', pct: 100, message: `Selesai! ${result.clips.length} klip kandidat ditemukan.` });

  return {
    ...result,
    waveformBars,
    warnings,
    usedWasm: wasmReady,
    presetUsed: cfg.id,
    analyzedAt: Date.now(),
    transcriptRaw: transcriptText,
  };
}
