// Safari iPhone-first Video Rendering Engine.
// Strategy priority:
// 1. WebCodecs (VideoEncoder H.264 + AudioEncoder AAC) -> pure-JS SimpleMp4Muxer => real MP4!
// 2. Local FFmpeg WASM slot (only if user placed local assets in /vendor/ffmpeg/).
// 3. Browser Media APIs (MediaRecorder + canvas.captureStream + Web Audio) => exact native format.
// NEVER renames .webm to .mp4. Always reports the genuine container & codec created.

import { probeWebCodecsMp4, detectMediaRecorderFormats } from './capabilities.js';
import { SimpleMp4Muxer } from './mp4-muxer.js';
import { drawSubtitleOnCanvas } from './subtitles.js';
import { clamp, sleep, safeFileName } from './utils.js';

export const RESOLUTION_PRESETS = {
  '540p': { id: '540p', label: '540p (Ultra Ringan)', width: 540, height: 960, bitrate: 1_800_000, fps: 24 },
  '720p': { id: '720p', label: '720p HD (Default)', width: 720, height: 1280, bitrate: 2_800_000, fps: 30 },
  '1080p': { id: '1080p', label: '1080p Full HD', width: 1080, height: 1920, bitrate: 4_800_000, fps: 30 },
};

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Rendering dibatalkan.');
    err.name = 'AbortError';
    throw err;
  }
}

// Draw video frame cropped into portrait 9:16 with horizontal pan (cropX: 0..1) and zoom (1..2.2).
// Shared identically between Editor live preview and final Render canvas.
export function drawCroppedPortraitFrame(ctx, video, canvasW, canvasH, cropX = 0.5, cropZoom = 1.0) {
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const targetAspect = canvasW / canvasH; // 9 / 16 = 0.5625
  const srcAspect = vw / vh;
  const zoom = clamp(Number(cropZoom) || 1.0, 1.0, 2.2);

  let sw, sh;
  if (srcAspect > targetAspect) {
    sh = vh / zoom;
    sw = sh * targetAspect;
  } else {
    sw = vw / zoom;
    sh = sw / targetAspect;
  }

  const maxX = Math.max(0, vw - sw);
  const maxY = Math.max(0, vh - sh);
  const sx = clamp(Number(cropX ?? 0.5), 0, 1) * maxX;
  const sy = maxY * 0.5;

  ctx.fillStyle = '#05070f';
  ctx.fillRect(0, 0, canvasW, canvasH);
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvasW, canvasH);
}

function waitVideoEvent(video, eventName, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => {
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
      clearTimeout(t);
      video.removeEventListener(eventName, ok);
      video.removeEventListener('error', fail);
    };
    video.addEventListener(eventName, ok, { once: true });
    video.addEventListener('error', fail, { once: true });
  });
}

// Decode just the audio range [start, end] for WebCodecs AAC muxing (skipped safely on very large files)
async function extractAudioSlice(file, startSec, endSec, maxMB = 140) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx || !file || file.size / (1024 * 1024) > maxMB) return null;
  let ctx = null;
  try {
    const ab = await file.arrayBuffer();
    ctx = new AudioCtx();
    const decoded = await ctx.decodeAudioData(ab.slice(0));
    const sr = decoded.sampleRate;
    const sIdx = Math.max(0, Math.floor(startSec * sr));
    const eIdx = Math.min(decoded.length, Math.floor(endSec * sr));
    const len = Math.max(0, eIdx - sIdx);
    if (!len) return null;

    const channels = Math.min(2, decoded.numberOfChannels);
    const channelData = [];
    for (let c = 0; c < channels; c++) {
      channelData.push(decoded.getChannelData(c).slice(sIdx, eIdx));
    }
    return { sampleRate: sr, channels, length: len, channelData };
  } catch {
    return null;
  } finally {
    if (ctx?.close) {
      try {
        await ctx.close();
      } catch {
        // Ignore
      }
    }
  }
}

// Engine 1: WebCodecs H.264 (+ AAC when supported) -> SimpleMp4Muxer
async function renderWithWebCodecs({
  file,
  videoUrl,
  clip,
  subtitleConfig,
  resPreset,
  onProgress,
  signal,
}) {
  const probe = await probeWebCodecsMp4(resPreset.width, resPreset.height);
  if (!probe.available || !probe.videoConfig) {
    throw new Error('WebCodecs H.264 tidak tersedia di resolusi ini.');
  }

  const start = clamp(clip.start, 0, Math.max(0, clip.end - 0.5));
  const end = Math.max(start + 0.5, clip.end);
  const clipDur = end - start;
  const fps = resPreset.fps;
  const totalFrames = Math.max(1, Math.round(clipDur * fps));

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.preload = 'auto';
  video.src = videoUrl;

  const ready = await waitVideoEvent(video, 'loadedmetadata', 8000);
  if (!ready || !video.videoWidth) {
    throw new Error('Video tidak dapat dimuat oleh browser untuk rendering WebCodecs.');
  }

  const canvas = document.createElement('canvas');
  canvas.width = resPreset.width;
  canvas.height = resPreset.height;
  const ctx = canvas.getContext('2d');

  // Audio is required: if AAC decode/encode is unavailable, fall back to MediaRecorder.
  // Never silently produce a muted MP4 when the source clip contains audio.
  let audioSlice = null;
  let audioEncoder = null;
  let encodeAudio = false;
  if (!probe.audioConfig || typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    throw new Error('AAC WebCodecs tidak tersedia; beralih ke perekam audio native.');
  }
  onProgress?.({ pct: 6, message: 'Menyiapkan trek audio AAC lokal…', frame: 0, totalFrames });
  audioSlice = await extractAudioSlice(file, start, end);
  if (!audioSlice) {
    throw new Error('Safari tidak dapat membaca audio sumber; mencoba perekam native.');
  }
  const aCfg = {
    codec: 'mp4a.40.2',
    sampleRate: audioSlice.sampleRate,
    numberOfChannels: audioSlice.channels,
    bitrate: audioSlice.channels === 1 ? 96_000 : 128_000,
  };
  let audioSupport;
  try {
    audioSupport = await AudioEncoder.isConfigSupported(aCfg);
  } catch {
    throw new Error('Pemeriksaan encoder AAC gagal; mencoba perekam native.');
  }
  if (!audioSupport?.supported) {
    throw new Error('Encoder AAC tidak didukung; mencoba perekam native.');
  }
  encodeAudio = true;

  const muxer = new SimpleMp4Muxer({
    width: resPreset.width,
    height: resPreset.height,
    fps,
    sampleRate: audioSlice?.sampleRate || 44100,
    channels: audioSlice?.channels || 2,
    hasAudio: encodeAudio,
  });

  let encoderError = null;
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      muxer.addVideoChunk(buf, {
        isKey: chunk.type === 'key',
        timestampUs: chunk.timestamp,
        durationUs: chunk.duration || Math.round(1_000_000 / fps),
        description: meta?.decoderConfig?.description || null,
      });
    },
    error: (err) => {
      encoderError = err;
    },
  });

  const vCfg = {
    ...probe.videoConfig,
    width: resPreset.width,
    height: resPreset.height,
    bitrate: resPreset.bitrate,
    framerate: fps,
  };
  videoEncoder.configure(vCfg);

  let audioEncoderError = null;
  try {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        const buf = new Uint8Array(chunk.byteLength);
        chunk.copyTo(buf);
        muxer.addAudioChunk(buf, {
          timestampUs: chunk.timestamp,
          durationUs: chunk.duration || Math.round((1024 / audioSlice.sampleRate) * 1_000_000),
          description: meta?.decoderConfig?.description || null,
        });
      },
      error: (err) => {
        audioEncoderError = err || new Error('Encoder AAC gagal.');
      },
    });
    audioEncoder.configure(aCfg);
  } catch (err) {
    try { audioEncoder?.close(); } catch { /* Ignore */ }
    try { videoEncoder.close(); } catch { /* Ignore */ }
    video.pause();
    video.removeAttribute('src');
    video.load();
    canvas.width = 0;
    canvas.height = 0;
    throw new Error(`Encoder AAC gagal disiapkan: ${err?.message || 'tidak diketahui'}`);
  }

  try {
    // Encode frames deterministically one-by-one (zero frame drops, bounded RAM!)
    const startTs = performance.now();
    for (let i = 0; i < totalFrames; i++) {
      throwIfAborted(signal);
      if (encoderError) throw encoderError;

      const relSec = i / fps;
      video.currentTime = Math.min(video.duration || end, start + relSec);
      await waitVideoEvent(video, 'seeked', 4000);
      throwIfAborted(signal);

      drawCroppedPortraitFrame(ctx, video, canvas.width, canvas.height, clip.cropX, clip.cropZoom);
      drawSubtitleOnCanvas(ctx, canvas.width, canvas.height, clip.subtitles, relSec, subtitleConfig);

      const frameTsUs = Math.round(relSec * 1_000_000);
      const frame = new VideoFrame(canvas, { timestamp: frameTsUs });
      videoEncoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();

      // Backpressure guard so memory stays tiny on iPhone Safari
      while (videoEncoder.encodeQueueSize > 4) {
        await sleep(8);
        throwIfAborted(signal);
      }

      if (i % 3 === 0 || i === totalFrames - 1) {
        const pct = 10 + Math.round(((i + 1) / totalFrames) * 72);
        const elapsed = (performance.now() - startTs) / 1000;
        const rate = (i + 1) / Math.max(0.1, elapsed);
        const etaSec = Math.max(0, Math.round((totalFrames - (i + 1)) / Math.max(0.5, rate)));
        onProgress?.({
          pct,
          message: `Render frame ${i + 1}/${totalFrames} (WebCodecs MP4)…`,
          frame: i + 1,
          totalFrames,
          etaSec,
        });
      }
    }

    onProgress?.({ pct: 86, message: 'Menyelesaikan encoding video H.264…', frame: totalFrames, totalFrames });
    await videoEncoder.flush();

    if (encodeAudio && audioEncoder && audioSlice) {
      onProgress?.({ pct: 91, message: 'Meng-encode audio AAC…', frame: totalFrames, totalFrames });
      const chunkFrames = 4096;
      for (let off = 0; off < audioSlice.length; off += chunkFrames) {
        throwIfAborted(signal);
        const count = Math.min(chunkFrames, audioSlice.length - off);
        const planar = new Float32Array(count * audioSlice.channels);
        for (let ch = 0; ch < audioSlice.channels; ch++) {
          planar.set(audioSlice.channelData[ch].subarray(off, off + count), ch * count);
        }
        const ad = new AudioData({
          format: 'f32-planar',
          sampleRate: audioSlice.sampleRate,
          numberOfFrames: count,
          numberOfChannels: audioSlice.channels,
          timestamp: Math.round((off / audioSlice.sampleRate) * 1_000_000),
          data: planar,
        });
        audioEncoder.encode(ad);
        ad.close();
      }
      await audioEncoder.flush();
      if (audioEncoderError) {
        throw new Error(`Encoding audio AAC gagal: ${audioEncoderError.message || 'error'}`);
      }
    }

    onProgress?.({ pct: 96, message: 'Membungkus file MP4 lokal…', frame: totalFrames, totalFrames });
    const mp4Bytes = muxer.finalize();
    const blob = new Blob([mp4Bytes], { type: 'video/mp4' });
    const fileName = `${safeFileName(clip.title)}_${resPreset.id}.mp4`;

    return {
      blob,
      fileName,
      mimeType: 'video/mp4',
      container: 'mp4',
      ext: 'mp4',
      codecLabel: encodeAudio ? 'MP4 (H.264 + AAC)' : 'MP4 (H.264, tanpa audio)',
      engineUsed: 'WebCodecs + Local MP4 Muxer',
      width: resPreset.width,
      height: resPreset.height,
      duration: clipDur,
      size: blob.size,
      note: encodeAudio
        ? null
        : 'Video MP4 berhasil dibuat tanpa trek audio karena encoder AAC/decode audio tidak tersedia pada perangkat ini.',
    };
  } finally {
    try {
      videoEncoder.close();
    } catch {
      // Ignore
    }
    if (audioEncoder) {
      try {
        audioEncoder.close();
      } catch {
        // Ignore
      }
    }
    video.pause();
    video.removeAttribute('src');
    video.load();
    canvas.width = 0;
    canvas.height = 0;
  }
}

// Engine 3: Browser native MediaRecorder + canvas.captureStream() + Web Audio routing
async function renderWithMediaRecorder({
  videoUrl,
  clip,
  subtitleConfig,
  resPreset,
  onProgress,
  signal,
}) {
  const recInfo = detectMediaRecorderFormats();
  if (!recInfo.supported) {
    throw new Error('MediaRecorder tidak didukung pada browser ini.');
  }

  const canvas = document.createElement('canvas');
  canvas.width = resPreset.width;
  canvas.height = resPreset.height;
  const ctx = canvas.getContext('2d');
  if (typeof canvas.captureStream !== 'function') {
    throw new Error('canvas.captureStream() tidak didukung pada browser ini.');
  }

  const start = clamp(clip.start, 0, Math.max(0, clip.end - 0.5));
  const end = Math.max(start + 0.5, clip.end);
  const clipDur = end - start;

  const video = document.createElement('video');
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.preload = 'auto';
  if (!String(videoUrl).startsWith('blob:')) {
    video.crossOrigin = 'anonymous';
  }
  video.src = videoUrl;
  video.muted = false;

  const ready = await waitVideoEvent(video, 'loadedmetadata', 8000);
  if (!ready || !video.videoWidth) {
    throw new Error('Video tidak dapat dimuat untuk perekaman MediaRecorder.');
  }

  video.currentTime = start;
  await waitVideoEvent(video, 'seeked', 5000);

  const canvasStream = canvas.captureStream(resPreset.fps);
  const tracks = [...canvasStream.getVideoTracks()];

  // Try routing original audio cleanly through Web Audio API so speaker isn't blasting while rendering
  let audioCtx = null;
  let audioConnected = false;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (AudioCtx) {
    try {
      audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      const source = audioCtx.createMediaElementSource(video);
      const dest = audioCtx.createMediaStreamDestination();
      source.connect(dest);
      // Do NOT connect to audioCtx.destination to keep recording quiet & clean
      const audioTracks = dest.stream.getAudioTracks();
      if (audioTracks.length) {
        tracks.push(audioTracks[0]);
        audioConnected = true;
      }
    } catch {
      video.muted = true;
      audioConnected = false;
    }
  } else {
    video.muted = true;
  }

  if (!audioConnected) {
    canvasStream.getTracks().forEach((track) => track.stop());
    if (audioCtx?.close) {
      try { await audioCtx.close(); } catch { /* Ignore */ }
    }
    video.pause();
    video.removeAttribute('src');
    video.load();
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('Audio tidak dapat dihubungkan ke perekam native pada browser ini. Coba Safari terbaru dan pastikan video sumber memiliki audio.');
  }

  const combinedStream = new MediaStream(tracks);
  const chosen = recInfo.preferred;
  const opts = { videoBitsPerSecond: resPreset.bitrate };
  if (chosen.mime) opts.mimeType = chosen.mime;

  let recorder;
  try {
    recorder = new MediaRecorder(combinedStream, opts);
  } catch {
    recorder = new MediaRecorder(combinedStream);
  }

  const actualMime = recorder.mimeType || chosen.mime || 'video/webm';
  const isMp4 = actualMime.includes('mp4');
  const ext = isMp4 ? 'mp4' : 'webm';
  const chunks = [];

  return new Promise((resolve, reject) => {
    let rafId = null;
    let finished = false;

    const cleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      video.pause();
      combinedStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // Ignore
        }
      });
      if (audioCtx?.close) {
        try {
          audioCtx.close();
        } catch {
          // Ignore
        }
      }
      video.removeAttribute('src');
      video.load();
      canvas.width = 0;
      canvas.height = 0;
    };

    const abortHandler = () => {
      if (finished) return;
      finished = true;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // Ignore
      }
      cleanup();
      const err = new Error('Rendering dibatalkan.');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', abortHandler, { once: true });

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    recorder.onerror = (ev) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abortHandler);
      cleanup();
      reject(ev.error || new Error('Gagal merekam video pada MediaRecorder.'));
    };

    recorder.onstop = () => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abortHandler);
      cleanup();
      const blob = new Blob(chunks, { type: actualMime });
      const fileName = `${safeFileName(clip.title)}_${resPreset.id}.${ext}`;
      resolve({
        blob,
        fileName,
        mimeType: actualMime,
        container: isMp4 ? 'mp4' : 'webm',
        ext,
        codecLabel: isMp4
          ? `MP4 (${audioConnected ? 'Native + Audio' : 'Native Video'})`
          : `WebM (${audioConnected ? 'VP8/VP9 + Audio' : 'VP8/VP9 Video'})`,
        engineUsed: 'MediaRecorder Native',
        width: resPreset.width,
        height: resPreset.height,
        duration: clipDur,
        size: blob.size,
        note: isMp4
          ? null
          : 'Browser/perangkat ini tidak mendukung ekspor MP4 langsung melalui MediaRecorder. File diekspor jujur sebagai WebM (bukan ekstensi MP4 palsu). Untuk MP4 langsung di iPhone, gunakan Safari iOS terbaru.',
      });
    };

    const drawLoop = () => {
      if (finished) return;
      const rel = clamp(video.currentTime - start, 0, clipDur);
      drawCroppedPortraitFrame(ctx, video, canvas.width, canvas.height, clip.cropX, clip.cropZoom);
      drawSubtitleOnCanvas(ctx, canvas.width, canvas.height, clip.subtitles, rel, subtitleConfig);

      const pct = Math.min(98, Math.round((rel / clipDur) * 98));
      const etaSec = Math.max(0, Math.round(clipDur - rel));
      onProgress?.({
        pct,
        message: `Merekam klip ${rel.toFixed(1)}s / ${clipDur.toFixed(1)}s (${ext.toUpperCase()})…`,
        etaSec,
      });

      if (video.currentTime >= end || video.ended) {
        if (recorder.state !== 'inactive') recorder.stop();
        return;
      }
      rafId = requestAnimationFrame(drawLoop);
    };

    // Draw first frame immediately before starting recorder
    drawCroppedPortraitFrame(ctx, video, canvas.width, canvas.height, clip.cropX, clip.cropZoom);
    drawSubtitleOnCanvas(ctx, canvas.width, canvas.height, clip.subtitles, 0, subtitleConfig);

    recorder.start(250);
    video.play().then(() => {
      rafId = requestAnimationFrame(drawLoop);
    }).catch((err) => {
      if (finished) return;
      // Retry muted if autoplay policy blocked unmuted play
      video.muted = true;
      video.play().then(() => {
        rafId = requestAnimationFrame(drawLoop);
      }).catch(() => {
        abortHandler();
        reject(new Error(`Browser memblokir pemutaran video otomatis untuk rendering (${err?.message || 'autoplay'}).`));
      });
    });
  });
}

export async function renderClipLocally({
  file,
  videoUrl,
  clip,
  subtitleConfig,
  resolution = '720p',
  preferredEngine = 'auto',
  onProgress,
  signal,
}) {
  const resPreset = RESOLUTION_PRESETS[resolution] || RESOLUTION_PRESETS['720p'];
  throwIfAborted(signal);

  const tryWebCodecs = preferredEngine === 'auto' || preferredEngine === 'webcodecs';
  if (tryWebCodecs) {
    const probe = await probeWebCodecsMp4(resPreset.width, resPreset.height);
    if (probe.available) {
      try {
        return await renderWithWebCodecs({
          file,
          videoUrl,
          clip,
          subtitleConfig,
          resPreset,
          onProgress,
          signal,
        });
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        // Graceful fallback to MediaRecorder if WebCodecs fails at runtime (e.g., iOS encoder quirk)
        onProgress?.({
          pct: 5,
          message: `WebCodecs beralih ke MediaRecorder native (${err?.message || 'fallback'})…`,
        });
      }
    } else if (preferredEngine === 'webcodecs') {
      onProgress?.({
        pct: 5,
        message: 'WebCodecs tidak tersedia di perangkat ini — beralih ke MediaRecorder native…',
      });
    }
  }

  return renderWithMediaRecorder({
    videoUrl,
    clip,
    subtitleConfig,
    resPreset,
    onProgress,
    signal,
  });
}
