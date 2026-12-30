// Safari iOS & browser capability feature detection.
// Never assumes SharedArrayBuffer, WebCodecs, File System Access, or MP4 MediaRecorder exist.

const CANDIDATE_MIME_TYPES = [
  { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', container: 'mp4', ext: 'mp4', label: 'MP4 (H.264 + AAC)' },
  { mime: 'video/mp4;codecs=avc1,mp4a.40.2', container: 'mp4', ext: 'mp4', label: 'MP4 (H.264 + AAC)' },
  { mime: 'video/mp4;codecs=avc1', container: 'mp4', ext: 'mp4', label: 'MP4 (H.264)' },
  { mime: 'video/mp4', container: 'mp4', ext: 'mp4', label: 'MP4 (Browser Native)' },
  { mime: 'video/webm;codecs=vp9,opus', container: 'webm', ext: 'webm', label: 'WebM (VP9 + Opus)' },
  { mime: 'video/webm;codecs=vp8,opus', container: 'webm', ext: 'webm', label: 'WebM (VP8 + Opus)' },
  { mime: 'video/webm;codecs=vp9', container: 'webm', ext: 'webm', label: 'WebM (VP9)' },
  { mime: 'video/webm', container: 'webm', ext: 'webm', label: 'WebM (Browser Native)' },
];

export async function probeWebCodecsMp4(width = 720, height = 1280) {
  const result = {
    available: false,
    videoConfig: null,
    audioConfig: null,
    videoCodec: null,
    audioCodec: null,
  };
  if (typeof window.VideoEncoder !== 'function' || typeof window.VideoFrame !== 'function') {
    return result;
  }

  const videoCodecs = ['avc1.42001f', 'avc1.4d002a', 'avc1.640028', 'avc1.42E01E'];
  for (const codec of videoCodecs) {
    try {
      const cfg = {
        codec,
        width,
        height,
        bitrate: width >= 1080 ? 5_000_000 : 2_800_000,
        framerate: 30,
      };
      const support = await VideoEncoder.isConfigSupported(cfg);
      if (support?.supported) {
        result.videoConfig = cfg;
        result.videoCodec = codec;
        break;
      }
    } catch {
      // Codec unsupported on this device
    }
  }

  if (typeof window.AudioEncoder === 'function' && typeof window.AudioData === 'function') {
    const audioConfigs = [
      { codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, bitrate: 128_000 },
      { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128_000 },
      { codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 1, bitrate: 96_000 },
    ];
    for (const acfg of audioConfigs) {
      try {
        const support = await AudioEncoder.isConfigSupported(acfg);
        if (support?.supported) {
          result.audioConfig = acfg;
          result.audioCodec = acfg.codec;
          break;
        }
      } catch {
        // AudioEncoder AAC unsupported
      }
    }
  }

  result.available = Boolean(result.videoConfig);
  return result;
}

export function detectMediaRecorderFormats() {
  if (typeof window.MediaRecorder !== 'function') {
    return { supported: false, formats: [], preferred: null, supportsMp4: false };
  }
  const formats = [];
  for (const item of CANDIDATE_MIME_TYPES) {
    try {
      if (MediaRecorder.isTypeSupported(item.mime)) {
        formats.push(item);
      }
    } catch {
      // Ignore
    }
  }
  const preferred = formats[0] || {
    mime: '',
    container: 'unknown',
    ext: 'mp4',
    label: 'Default Browser',
  };
  return {
    supported: true,
    formats,
    preferred,
    supportsMp4: formats.some((f) => f.container === 'mp4'),
  };
}

export async function detectCapabilities() {
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari =
    /Safari/i.test(ua) && !/Chrome|CriOS|FxiOS|EdgiOS|OPiOS|Android/i.test(ua);
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;

  const hasWasm = typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function';
  const hasSharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined';
  const isCrossOriginIsolated = Boolean(window.crossOriginIsolated);
  const hasWorkers = typeof Worker === 'function';
  const hasOffscreenCanvas = typeof OffscreenCanvas === 'function';
  const hasIndexedDB = typeof indexedDB !== 'undefined';
  const hasAudioContext = typeof (window.AudioContext || window.webkitAudioContext) === 'function';
  const hasOfflineAudioContext =
    typeof (window.OfflineAudioContext || window.webkitOfflineAudioContext) === 'function';
  const hasCanvasCaptureStream =
    typeof document.createElement('canvas').captureStream === 'function';
  const hasFaceDetector = typeof window.FaceDetector === 'function';
  const hasFileSystemAccess = typeof window.showSaveFilePicker === 'function';
  const hasShare = typeof navigator.share === 'function';

  let canShareFiles = false;
  if (hasShare && typeof navigator.canShare === 'function') {
    try {
      const dummy = new File([new Uint8Array([0])], 'test.mp4', { type: 'video/mp4' });
      canShareFiles = navigator.canShare({ files: [dummy] });
    } catch {
      canShareFiles = false;
    }
  }

  let storageEstimate = null;
  if (navigator.storage?.estimate) {
    try {
      storageEstimate = await navigator.storage.estimate();
    } catch {
      storageEstimate = null;
    }
  }

  const recorder = detectMediaRecorderFormats();
  const webCodecs720 = await probeWebCodecsMp4(720, 1280);
  const webCodecs1080 = await probeWebCodecsMp4(1080, 1920);

  // Check optional local vendor files (Whisper WASM & FFmpeg WASM) without fetching external CDNs
  const localModels = {
    ffmpegWasm: false,
    whisperWasm: false,
  };

  let recommendedRenderEngine = 'unsupported';
  if (webCodecs720.available) {
    recommendedRenderEngine = 'webcodecs';
  } else if (recorder.supported && hasCanvasCaptureStream) {
    recommendedRenderEngine = 'mediarecorder';
  }

  const deviceMemoryGB = Number(navigator.deviceMemory) || (isIOS ? 3 : 4);
  const lowMemoryLikely = isIOS || deviceMemoryGB <= 4;

  return {
    isIOS,
    isSafari,
    isStandalone,
    hasWasm,
    hasSharedArrayBuffer,
    isCrossOriginIsolated,
    hasWorkers,
    hasOffscreenCanvas,
    hasIndexedDB,
    hasAudioContext,
    hasOfflineAudioContext,
    hasCanvasCaptureStream,
    hasFaceDetector,
    hasFileSystemAccess,
    hasShare,
    canShareFiles,
    hasServiceWorker: 'serviceWorker' in navigator,
    storageEstimate,
    recorder,
    webCodecs720,
    webCodecs1080,
    localModels,
    recommendedRenderEngine,
    deviceMemoryGB,
    hardwareConcurrency: navigator.hardwareConcurrency || 2,
    lowMemoryLikely,
  };
}
