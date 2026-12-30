// CLIPMOMEN AI — Main application controller (100% local Safari iPhone PWA).
// Zero backend, zero cloud upload, zero external AI APIs.

import { detectCapabilities } from './capabilities.js';
import { initDspWasm, isWasmActive } from './dsp-wasm.js';
import { probeLocalFfmpegWasm } from './ffmpeg-adapter.js';
import { checkLocalWhisperAvailability } from './subtitles.js';
import { analyzeVideoLocally, PRESET_CONFIG } from './analyzer.js';
import { blobRegistry } from './blob-registry.js';
import {
  getSettings,
  saveSettings,
  saveProject,
  listProjects,
  getClipsByProject,
  saveClips,
  listRenders,
  deleteProject,
  deleteRender,
  clearHistory,
  clearAppCaches,
  getStorageInfo,
} from './db.js';
import { createMobileEditor } from './ui-editor.js';
import { registerPwa, promptInstallPwa, isAppShellCached } from './pwa.js';
import {
  escapeHtml,
  formatTime,
  formatBytes,
  formatDateId,
  showToast,
  icon,
  uid,
} from './utils.js';

const state = {
  route: 'home',
  capabilities: null,
  settings: null,
  ffmpegInfo: null,
  whisperInfo: null,
  shellCached: false,
  installAvailable: false,
  storageInfo: { supported: false, usage: 0, quota: 0, percent: 0 },

  // Active video queue (supports single or optional multiple selection from iPhone)
  videos: [], // [{ id, file, url, meta: { name, size, duration, width, height, type } }]
  activeVideoId: null,
  activeProjectId: null,

  // Analysis settings & progress
  transcriptText: '',
  isAnalyzing: false,
  analysisAbort: null,
  analysisProgress: { stage: 'idle', pct: 0, message: '' },
  analysisWarnings: [],
  lastModeSummary: null,
  timeline: [],
  waveformBars: [],
  silences: [],

  // Results & History
  clips: [],
  sessionRenders: new Map(), // renderId -> { url, blob, fileName }
  projects: [],
  renders: [],
};

let editor = null;

function getActiveVideo() {
  return state.videos.find((v) => v.id === state.activeVideoId) || null;
}

function hydrateIcons() {
  document.querySelectorAll('[data-icon]').forEach((el) => {
    el.innerHTML = icon(el.dataset.icon, 20);
  });
}

function setRoute(route) {
  state.route = route;
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('is-active', sec.id === `view-${route}`);
  });
  document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.nav === route);
  });
  window.scrollTo({ top: 0, behavior: 'instant' });
  renderActiveRoute();
}

function updateResultsBadge() {
  const badge = document.getElementById('resultsBadge');
  if (!badge) return;
  if (state.clips.length > 0) {
    badge.textContent = String(state.clips.length);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

function renderActiveRoute() {
  updateResultsBadge();
  switch (state.route) {
    case 'home':
      renderHome();
      break;
    case 'clipper':
      renderClipper();
      break;
    case 'results':
      renderResults();
      break;
    case 'history':
      renderHistory();
      break;
    case 'settings':
      renderSettings();
      break;
  }
}

// =============================================================================
// 1. HOME VIEW
// =============================================================================
function renderHome() {
  const el = document.getElementById('view-home');
  const active = getActiveVideo();
  const multiStrip =
    state.videos.length > 1
      ? `<div class="file-strip" aria-label="Daftar video dipilih">
          ${state.videos
            .map(
              (v) =>
                `<button type="button" class="file-pill ${v.id === state.activeVideoId ? 'is-active' : ''}" data-pick-vid="${v.id}">${escapeHtml(v.meta.name)}</button>`
            )
            .join('')}
        </div>`
      : '';

  const previewCard = active
    ? `
      <div class="card card-highlight" style="display:flex;flex-direction:column;gap:12px;">
        <div class="card-header" style="margin-bottom:0;">
          <h3 class="card-title">Video Aktif di Perangkat</h3>
          <button type="button" class="btn btn-danger btn-sm" id="removeVideoBtn">${icon('trash', 14)} Hapus</button>
        </div>
        ${multiStrip}
        <div class="video-preview-wrap">
          <video src="${active.url}" controls playsinline webkit-playsinline preload="metadata"></video>
        </div>
        <div class="meta-grid" style="margin-top:0;">
          <div class="meta-item"><span class="meta-label">Nama File</span><span class="meta-val" title="${escapeHtml(active.meta.name)}">${escapeHtml(active.meta.name)}</span></div>
          <div class="meta-item"><span class="meta-label">Ukuran</span><span class="meta-val">${formatBytes(active.meta.size)}</span></div>
          <div class="meta-item"><span class="meta-label">Durasi</span><span class="meta-val">${formatTime(active.meta.duration)}</span></div>
          <div class="meta-item"><span class="meta-label">Resolusi</span><span class="meta-val">${active.meta.width ? `${active.meta.width}×${active.meta.height}` : 'Membaca…'}</span></div>
          <div class="meta-item"><span class="meta-label">Format</span><span class="meta-val">${escapeHtml(active.meta.formatLabel)}</span></div>
          <div class="meta-item"><span class="meta-label">Status Privasi</span><span class="meta-val" style="color:var(--green);">Lokal di iPhone</span></div>
        </div>
        ${
          active.meta.size > 200 * 1024 * 1024
            ? `<div class="notice notice-warn">${icon('alert', 16)}<span>Video cukup besar (${formatBytes(active.meta.size)}). Disarankan memakai preset <strong>Ringan</strong> agar Safari iPhone tetap stabil.</span></div>`
            : ''
        }
        <button type="button" class="btn btn-primary btn-lg btn-full" id="homeStartClipperBtn">${icon('sparkles', 20)} BUAT KLIP OTOMATIS</button>
      </div>`
    : `
      <div class="card card-compact" style="display:flex;flex-direction:column;gap:10px;">
        <h3 class="card-title">Alur Kerja 100% Lokal</h3>
        <div class="stepper">
          <span class="step-pill is-active">1. Pilih Video</span>
          <span class="step-pill">2. Analisis Audio & Visual</span>
          <span class="step-pill">3. Skor Momen</span>
          <span class="step-pill">4. Potong & Subtitle</span>
          <span class="step-pill">5. Render Lokal</span>
          <span class="step-pill">6. Simpan ke Files</span>
        </div>
        <p class="muted">Tidak ada server, tidak ada cloud storage, tidak ada API berbayar. Semua frame & audio diproses langsung di memori Safari iPhone Anda.</p>
      </div>`;

  const caps = state.capabilities;
  const safariHint =
    caps && caps.isIOS && !caps.isStandalone
      ? `<div class="notice">${icon('book', 16)}<span><strong>Tips Install iPhone:</strong> Ketuk ikon <strong>Bagikan</strong> di Safari → pilih <strong>Tambah ke Layar Utama</strong> agar bisa dibuka seperti aplikasi native & tetap aktif offline.</span></div>`
      : '';

  el.innerHTML = `
    <div class="hero-card card">
      <div class="hero-pills">
        <span class="chip chip-purple">${icon('cpu', 12)} WebAssembly DSP</span>
        <span class="chip chip-blue">9:16 Portrait</span>
        <span class="chip chip-green">${icon('shield', 12)} Zero Upload</span>
      </div>
      <h1 class="hero-title">Potong Klip Terbaik Langsung di iPhone</h1>
      <p class="muted">Ubah video panjang menjadi klip pendek siap Reels, Shorts, & TikTok dengan deteksi momen cerdas dan subtitle stylish — 100% di browser Safari.</p>
      <button type="button" class="btn btn-upload btn-full" id="pickVideoBtn">
        ${icon('upload', 26)}
        <span style="font-size:15.5px;font-weight:800;letter-spacing:0.01em;">PILIH VIDEO DARI IPHONE</span>
        <span class="upload-sub">Dari Photos Library atau aplikasi Files · Bisa pilih lebih dari 1 file</span>
      </button>
    </div>

    ${previewCard}

    <div class="meta-grid" style="margin-top:0;">
      <div class="card card-compact">
        <span class="meta-label">Klip Ditemukan</span>
        <div style="font-size:24px;font-weight:800;margin-top:2px;">${state.clips.length}</div>
        <span class="tiny">Sesi aktif saat ini</span>
      </div>
      <div class="card card-compact">
        <span class="meta-label">Riwayat Proyek</span>
        <div style="font-size:24px;font-weight:800;margin-top:2px;">${state.projects.length}</div>
        <span class="tiny">Tersimpan di IndexedDB</span>
      </div>
    </div>

    ${safariHint}
  `;

  el.querySelector('#pickVideoBtn').addEventListener('click', () => {
    const input = document.getElementById('videoFileInput');
    input.value = '';
    input.click();
  });

  el.querySelectorAll('[data-pick-vid]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeVideoId = btn.dataset.pickVid;
      renderHome();
    });
  });

  const rmBtn = el.querySelector('#removeVideoBtn');
  if (rmBtn) {
    rmBtn.addEventListener('click', () => removeActiveVideo());
  }

  const goBtn = el.querySelector('#homeStartClipperBtn');
  if (goBtn) {
    goBtn.addEventListener('click', () => setRoute('clipper'));
  }
}

// =============================================================================
// 2. AUTO CLIPPER VIEW
// =============================================================================
function renderClipper() {
  const el = document.getElementById('view-clipper');
  const active = getActiveVideo();
  const s = state.settings;

  if (!active) {
    el.innerHTML = `
      <div class="card empty-state">
        <div class="empty-icon">${icon('film', 26)}</div>
        <h2 class="section-title">Belum Ada Video Dipilih</h2>
        <p class="muted">Pilih video dari iPhone terlebih dahulu untuk menjalankan deteksi momen otomatis secara lokal.</p>
        <button type="button" class="btn btn-primary btn-lg" id="clGoPickBtn">${icon('upload', 18)} PILIH VIDEO DARI IPHONE</button>
      </div>`;
    el.querySelector('#clGoPickBtn').addEventListener('click', () => {
      const input = document.getElementById('videoFileInput');
      input.value = '';
      input.click();
    });
    return;
  }

  const p = state.analysisProgress;
  const stageIdx = { idle: -1, init: 0, audio: 1, visual: 2, text: 3, scoring: 4, done: 5 }[p.stage] ?? -1;
  const stepNames = ['WASM', 'Audio', 'Visual', 'Transkrip', 'Skor', 'Selesai'];

  const warningsHtml = state.analysisWarnings.length
    ? state.analysisWarnings.map((w) => `<div class="notice notice-warn">${icon('alert', 16)}<span>${escapeHtml(w)}</span></div>`).join('')
    : '';

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <h2 class="section-title">Auto Clipper Lokal</h2>
      <span class="chip chip-blue">${formatTime(active.meta.duration)}</span>
    </div>

    <div class="card card-compact">
      <div class="tiny" style="margin-bottom:4px;">Video aktif</div>
      <div style="font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(active.meta.name)}</div>
      <div class="tiny">${formatBytes(active.meta.size)} · ${active.meta.width}×${active.meta.height} · ${escapeHtml(active.meta.formatLabel)}</div>
    </div>

    <!-- Performance Preset -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:8px;">
      <div class="field-label"><span>Preset Performa iPhone</span><span class="chip chip-purple">${isWasmActive() ? 'WASM Aktif' : 'JS Ready'}</span></div>
      <div class="seg-group seg-3" id="presetGroup">
        ${Object.values(PRESET_CONFIG)
          .map(
            (cfg) => `
          <button type="button" class="seg-btn ${s.preset === cfg.id ? 'is-active' : ''}" data-preset="${cfg.id}">
            ${cfg.label}
            <small>${cfg.id === 'ringan' ? 'Hemat RAM' : cfg.id === 'normal' ? 'Seimbang' : 'Detail'}</small>
          </button>`
          )
          .join('')}
      </div>
      <p class="tiny">${escapeHtml(PRESET_CONFIG[s.preset]?.desc || '')}</p>
    </div>

    <!-- Clip Count & Duration -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:12px;">
      <div class="field">
        <div class="field-label"><span>Jumlah Klip</span></div>
        <div class="seg-group seg-3" id="countGroup">
          ${[3, 5, 10]
            .map(
              (n) =>
                `<button type="button" class="seg-btn ${s.clipCount === n ? 'is-active' : ''}" data-count="${n}">${n} Klip</button>`
            )
            .join('')}
        </div>
      </div>

      <div class="field">
        <div class="field-label"><span>Durasi Target Klip</span></div>
        <div class="seg-group seg-4" id="durGroup">
          ${[15, 30, 45, 60]
            .map(
              (d) =>
                `<button type="button" class="seg-btn ${s.clipDuration === d ? 'is-active' : ''}" data-dur="${d}">${d}d</button>`
            )
            .join('')}
        </div>
      </div>
    </div>

    <!-- Optional Local Transcript -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:8px;">
      <div class="field-label">
        <span>Transkrip Lokal (Opsional)</span>
        <button type="button" class="btn btn-secondary btn-sm" id="importTranscriptBtn">Impor SRT/VTT/TXT</button>
      </div>
      <textarea class="input" id="transcriptInput" placeholder="Tempel transkrip atau file SRT/VTT Bahasa Indonesia di sini untuk analisis kata kunci & pemotongan antar-kalimat yang lebih akurat. Biarkan kosong jika tidak ada.">${escapeHtml(state.transcriptText)}</textarea>
      <p class="tiny">Jika kosong, detektor otomatis memakai analisis audio + visual lokal sebagai fallback.</p>
    </div>

    <!-- Analysis Progress / CTA -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:10px;">
      <div class="stepper">
        ${stepNames
          .map(
            (label, i) =>
              `<span class="step-pill ${i < stageIdx ? 'is-done' : i === stageIdx ? 'is-active' : ''}">${label}</span>`
          )
          .join('')}
      </div>
      ${
        state.isAnalyzing || p.pct > 0
          ? `
        <div class="progress-track"><div class="progress-fill" id="anFill" style="width:${p.pct}%;"></div></div>
        <div style="display:flex;justify-content:space-between;font-size:12.5px;gap:8px;">
          <span id="anMsg">${escapeHtml(p.message || 'Menyiapkan…')}</span>
          <strong id="anPct">${p.pct}%</strong>
        </div>`
          : ''
      }
      ${
        state.isAnalyzing
          ? `<button type="button" class="btn btn-danger btn-lg btn-full" id="cancelAnalyzeBtn">${icon('x', 18)} Batalkan Analisis</button>`
          : `<button type="button" class="btn btn-primary btn-lg btn-full" id="runAnalyzeBtn">${icon('sparkles', 20)} BUAT KLIP OTOMATIS</button>`
      }
      <p class="tiny" style="text-align:center;">Skor 0–100 adalah indikator heuristik lokal — bukan jaminan prediksi viral.</p>
    </div>

    ${warningsHtml}

    ${
      state.timeline.length > 0
        ? `
      <div class="card card-compact">
        <div class="card-header" style="margin-bottom:6px;">
          <h3 class="card-title">Peta Intensitas Momen</h3>
          <span class="chip chip-green">${escapeHtml(state.lastModeSummary?.label || 'Lokal')}</span>
        </div>
        <div class="heatmap-wrap"><canvas id="heatmapCanvas" width="440" height="68"></canvas></div>
        <p class="tiny" style="margin-top:6px;">Garis ungu/biru menunjukkan area kandidat dengan energi audio & gerak visual tertinggi.</p>
      </div>`
        : ''
    }
  `;

  el.querySelectorAll('[data-preset]').forEach((b) => {
    b.addEventListener('click', async () => {
      state.settings = await saveSettings({ preset: b.dataset.preset });
      renderClipper();
    });
  });

  el.querySelectorAll('[data-count]').forEach((b) => {
    b.addEventListener('click', async () => {
      state.settings = await saveSettings({ clipCount: Number(b.dataset.count) });
      renderClipper();
    });
  });

  el.querySelectorAll('[data-dur]').forEach((b) => {
    b.addEventListener('click', async () => {
      state.settings = await saveSettings({ clipDuration: Number(b.dataset.dur) });
      renderClipper();
    });
  });

  el.querySelector('#transcriptInput').addEventListener('input', (e) => {
    state.transcriptText = e.target.value;
  });

  el.querySelector('#importTranscriptBtn').addEventListener('click', () => {
    const input = document.getElementById('transcriptFileInput');
    input.value = '';
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      state.transcriptText = await f.text();
      showToast(`Transkrip "${f.name}" dimuat secara lokal.`, 'success');
      renderClipper();
    };
    input.click();
  });

  const runBtn = el.querySelector('#runAnalyzeBtn');
  if (runBtn) runBtn.addEventListener('click', startAutoClipAnalysis);

  const cancelBtn = el.querySelector('#cancelAnalyzeBtn');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      if (state.analysisAbort) state.analysisAbort.abort();
    });
  }

  if (state.timeline.length > 0) {
    drawHeatmap();
  }
}

function drawHeatmap() {
  const canvas = document.getElementById('heatmapCanvas');
  if (!canvas || !state.timeline.length) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const bars = state.timeline;
  const active = getActiveVideo();
  const dur = active?.meta.duration || bars[bars.length - 1]?.t || 1;

  // Highlight selected clip windows behind the energy curve
  ctx.fillStyle = 'rgba(168, 85, 247, 0.22)';
  for (const c of state.clips) {
    const x1 = (c.start / dur) * w;
    const x2 = (c.end / dur) * w;
    ctx.fillRect(x1, 0, Math.max(2, x2 - x1), h);
  }

  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, '#9333ea');
  grad.addColorStop(0.5, '#6366f1');
  grad.addColorStop(1, '#38bdf8');
  ctx.fillStyle = grad;

  const step = w / Math.max(1, bars.length);
  for (let i = 0; i < bars.length; i++) {
    const val = Math.max(0.05, bars[i].s);
    const bh = val * (h - 8);
    ctx.fillRect(i * step, h - bh, Math.max(1.5, step - 1), bh);
  }
}

async function startAutoClipAnalysis() {
  const active = getActiveVideo();
  if (!active || state.isAnalyzing) return;

  state.isAnalyzing = true;
  state.analysisWarnings = [];
  state.analysisAbort = new AbortController();
  state.analysisProgress = { stage: 'init', pct: 3, message: 'Memulai analisis lokal…' };
  renderClipper();

  try {
    const res = await analyzeVideoLocally({
      file: active.file,
      videoUrl: active.url,
      duration: active.meta.duration,
      preset: state.settings.preset,
      clipCount: state.settings.clipCount,
      clipDuration: state.settings.clipDuration,
      transcriptText: state.transcriptText,
      hasFaceDetector: Boolean(state.capabilities?.hasFaceDetector),
      signal: state.analysisAbort.signal,
      onProgress: (p) => {
        state.analysisProgress = p;
        const fill = document.getElementById('anFill');
        const msg = document.getElementById('anMsg');
        const pct = document.getElementById('anPct');
        if (fill) fill.style.width = `${p.pct}%`;
        if (msg) msg.textContent = p.message;
        if (pct) pct.textContent = `${p.pct}%`;
      },
    });

    state.clips = res.clips;
    state.timeline = res.timeline;
    state.waveformBars = res.waveformBars;
    state.silences = res.silences;
    state.analysisWarnings = res.warnings || [];
    state.lastModeSummary = res.modeSummary;

    // Persist project & clip metadata to IndexedDB (never saving raw big video!)
    const projectId = uid('proj');
    state.activeProjectId = projectId;
    const project = {
      id: projectId,
      name: active.meta.name,
      fileSize: active.meta.size,
      duration: active.meta.duration,
      width: active.meta.width,
      height: active.meta.height,
      formatLabel: active.meta.formatLabel,
      clipCount: res.clips.length,
      preset: res.presetUsed,
      modeLabel: res.modeSummary?.label || 'Lokal',
      usedWasm: res.usedWasm,
      waveformBars: res.waveformBars,
      silences: res.silences,
      timeline: res.timeline,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    try {
      await saveProject(project);
      await saveClips(projectId, res.clips);
      state.projects = await listProjects();
    } catch {
      // Non-fatal in Safari Private Mode
    }

    if (res.meta?.adaptedShortVideo) {
      showToast(
        `Video berdurasi pendek: menghasilkan ${res.clips.length} klip unik tanpa duplikasi.`,
        'info',
        4200
      );
    } else {
      showToast(`Berhasil mendeteksi ${res.clips.length} kandidat momen terbaik!`, 'success');
    }

    setRoute('results');
  } catch (err) {
    if (err?.name === 'AbortError') {
      state.analysisProgress = { stage: 'idle', pct: 0, message: 'Analisis dibatalkan.' };
      showToast('Analisis dibatalkan.', 'info');
    } else {
      state.analysisWarnings.push(`Analisis gagal: ${err?.message || 'Coba preset Ringan.'}`);
      showToast(`Gagal menganalisis video: ${err?.message || 'memori terbatas.'}`, 'error', 4800);
    }
  } finally {
    state.isAnalyzing = false;
    state.analysisAbort = null;
    if (state.route === 'clipper') renderClipper();
  }
}

// =============================================================================
// 3. RESULTS VIEW
// =============================================================================
function renderResults() {
  const el = document.getElementById('view-results');
  if (!state.clips.length) {
    el.innerHTML = `
      <div class="card empty-state">
        <div class="empty-icon">${icon('scissors', 26)}</div>
        <h2 class="section-title">Belum Ada Hasil Klip</h2>
        <p class="muted">Jalankan Auto Clipper untuk mendeteksi momen terbaik secara otomatis dari video iPhone Anda.</p>
        <button type="button" class="btn btn-primary" id="resGoClipperBtn">${icon('sparkles', 18)} Buka Auto Clipper</button>
      </div>`;
    el.querySelector('#resGoClipperBtn').addEventListener('click', () => setRoute('clipper'));
    return;
  }

  const active = getActiveVideo();
  const cardsHtml = state.clips
    .map(
      (c) => `
    <article class="clip-card">
      <div class="clip-card-top">
        <div style="min-width:0;display:flex;flex-direction:column;gap:5px;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="chip" style="color:${c.categoryColor};border-color:${c.categoryColor}55;background:${c.categoryColor}18;">${escapeHtml(c.categoryLabel)}</span>
            <span class="tiny">#${c.rank} · ${formatTime(c.start)} – ${formatTime(c.end)} (${Math.round(c.end - c.start)}d)</span>
          </div>
          <h3 class="card-title">${escapeHtml(c.title)}</h3>
          <div class="tiny">${c.reasons.map(escapeHtml).join(' · ')}</div>
        </div>
        <div class="score-badge" title="Skor potensi heuristik lokal (bukan jaminan viral)">
          <span class="score-num">${c.score}</span>
          <span class="score-lbl">Skor</span>
        </div>
      </div>

      ${c.snippet ? `<div class="tiny" style="background:var(--bg-input);padding:8px 10px;border-radius:10px;color:var(--text-secondary);">“${escapeHtml(c.snippet)}”</div>` : ''}

      <div class="signal-bars">
        <div class="sig-col">
          <div class="sig-label"><span>Audio</span><span>${c.signals.audio}</span></div>
          <div class="sig-track"><div class="sig-fill" style="width:${c.signals.audio}%"></div></div>
        </div>
        <div class="sig-col">
          <div class="sig-label"><span>Visual</span><span>${c.signals.visual}</span></div>
          <div class="sig-track"><div class="sig-fill purple" style="width:${c.signals.visual}%"></div></div>
        </div>
        <div class="sig-col">
          <div class="sig-label"><span>Tempo</span><span>${c.signals.tempo}</span></div>
          <div class="sig-track"><div class="sig-fill amber" style="width:${c.signals.tempo}%"></div></div>
        </div>
        <div class="sig-col">
          <div class="sig-label"><span>Teks</span><span>${c.signals.text}</span></div>
          <div class="sig-track"><div class="sig-fill green" style="width:${c.signals.text}%"></div></div>
        </div>
      </div>

      <div class="btn-row">
        <button type="button" class="btn btn-secondary btn-sm" data-edit-clip="${c.id}" data-tab="trim" ${!active ? 'disabled' : ''}>${icon('crop', 15)} Edit & Subtitle</button>
        <button type="button" class="btn btn-primary btn-sm" data-edit-clip="${c.id}" data-tab="render" ${!active ? 'disabled' : ''}>${icon('bolt', 15)} Render & Simpan</button>
      </div>
    </article>`
    )
    .join('');

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <h2 class="section-title">Hasil Klip (${state.clips.length})</h2>
      <span class="chip chip-green">${escapeHtml(state.lastModeSummary?.label || 'Lokal')}</span>
    </div>
    ${
      !active
        ? `<div class="notice notice-warn">${icon('alert', 16)}<span>Metadata klip dimuat dari Riwayat. Untuk preview atau render ulang, pilih kembali file video aslinya di tab <strong>Home</strong>.</span></div>`
        : ''
    }
    <p class="tiny">Diurutkan berdasarkan skor heuristik lokal tertinggi (0–100, bukan prediksi viral pasti).</p>
    ${cardsHtml}
  `;

  el.querySelectorAll('[data-edit-clip]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = state.clips.find((c) => c.id === btn.dataset.editClip);
      if (target) editor.open(target, btn.dataset.tab || 'trim');
    });
  });
}

// =============================================================================
// 4. HISTORY VIEW
// =============================================================================
function renderHistory() {
  const el = document.getElementById('view-history');

  const projHtml = state.projects.length
    ? state.projects
        .map(
          (p) => `
      <div class="card card-compact" style="display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start;">
          <div style="min-width:0;">
            <div style="font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(p.name)}</div>
            <div class="tiny">${formatDateId(p.updatedAt)} · ${formatTime(p.duration)} · ${p.clipCount} klip · ${escapeHtml(p.modeLabel || 'Lokal')}</div>
          </div>
          <span class="chip chip-purple">${escapeHtml(p.preset || 'normal')}</span>
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-secondary btn-sm" data-load-proj="${p.id}">Buka Metadata</button>
          <button type="button" class="btn btn-danger btn-sm" data-del-proj="${p.id}">${icon('trash', 14)} Hapus</button>
        </div>
      </div>`
        )
        .join('')
    : `<div class="card card-compact"><p class="muted" style="text-align:center;">Belum ada riwayat proyek tersimpan di IndexedDB.</p></div>`;

  const rendersHtml = state.renders.length
    ? state.renders
        .map((r) => {
          const sess = state.sessionRenders.get(r.id);
          const hasBlob = Boolean(sess?.url || r.blob);
          return `
      <div class="card card-compact" style="display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;justify-content:space-between;gap:8px;">
          <div style="min-width:0;">
            <div style="font-weight:700;font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.fileName)}</div>
            <div class="tiny">${formatDateId(r.createdAt)} · ${r.width}×${r.height} · ${formatBytes(r.size)}</div>
          </div>
          <span class="chip ${r.container === 'mp4' ? 'chip-green' : 'chip-amber'}">${escapeHtml((r.container || 'vid').toUpperCase())}</span>
        </div>
        <div class="tiny">Mesin: ${escapeHtml(r.engineUsed || '-')} · ${hasBlob ? 'Siap diunduh ulang' : 'Hanya metadata (hemat memori)'}</div>
        <div class="btn-row">
          ${hasBlob ? `<button type="button" class="btn btn-primary btn-sm" data-dl-render="${r.id}">${icon('download', 14)} Unduh Ulang</button>` : ''}
          <button type="button" class="btn btn-danger btn-sm" data-del-render="${r.id}">${icon('trash', 14)} Hapus</button>
        </div>
      </div>`;
        })
        .join('')
    : `<div class="card card-compact"><p class="muted" style="text-align:center;">Belum ada catatan hasil render.</p></div>`;

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <h2 class="section-title">Riwayat Lokal</h2>
      ${state.projects.length || state.renders.length ? `<button type="button" class="btn btn-danger btn-sm" id="clearAllHistBtn">Hapus Semua</button>` : ''}
    </div>
    <p class="tiny">Disimpan di IndexedDB perangkat ini. Video besar sumber tidak pernah disalin permanen.</p>
    <h3 class="card-title">Proyek Analisis</h3>
    ${projHtml}
    <h3 class="card-title" style="margin-top:6px;">Hasil Rendering</h3>
    ${rendersHtml}
  `;

  el.querySelectorAll('[data-load-proj]').forEach((b) => {
    b.addEventListener('click', async () => {
      const p = state.projects.find((x) => x.id === b.dataset.loadProj);
      if (!p) return;
      const clips = await getClipsByProject(p.id);
      state.activeProjectId = p.id;
      state.clips = clips;
      state.waveformBars = p.waveformBars || [];
      state.silences = p.silences || [];
      state.timeline = p.timeline || [];
      state.lastModeSummary = { label: p.modeLabel || 'Lokal' };
      showToast(`Metadata proyek "${p.name}" dimuat.`, 'info');
      setRoute('results');
    });
  });

  el.querySelectorAll('[data-del-proj]').forEach((b) => {
    b.addEventListener('click', async () => {
      await deleteProject(b.dataset.delProj);
      state.projects = await listProjects();
      state.renders = await listRenders();
      showToast('Proyek dihapus dari IndexedDB.', 'info');
      renderHistory();
    });
  });

  el.querySelectorAll('[data-dl-render]').forEach((b) => {
    b.addEventListener('click', () => {
      const r = state.renders.find((x) => x.id === b.dataset.dlRender);
      if (!r) return;
      const sess = state.sessionRenders.get(r.id);
      let url = sess?.url;
      let temp = false;
      if (!url && r.blob) {
        url = blobRegistry.create(r.blob);
        temp = true;
      }
      if (!url) return showToast('Salinan video tidak lagi tersedia.', 'warn');
      const a = document.createElement('a');
      a.href = url;
      a.download = r.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (temp) setTimeout(() => blobRegistry.revokeUrl(url), 4000);
      showToast('Unduhan dimulai — cek folder Unduhan di Files.', 'success');
    });
  });

  el.querySelectorAll('[data-del-render]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.delRender;
      const sess = state.sessionRenders.get(id);
      if (sess?.url) blobRegistry.revokeUrl(sess.url);
      state.sessionRenders.delete(id);
      await deleteRender(id);
      state.renders = await listRenders();
      renderHistory();
    });
  });

  const clrBtn = el.querySelector('#clearAllHistBtn');
  if (clrBtn) {
    clrBtn.addEventListener('click', async () => {
      await clearHistory();
      state.projects = [];
      state.renders = [];
      state.sessionRenders.forEach((v) => blobRegistry.revokeUrl(v.url));
      state.sessionRenders.clear();
      showToast('Semua riwayat lokal telah dihapus.', 'success');
      renderHistory();
    });
  }
}

// =============================================================================
// 5. SETTINGS & COMPATIBILITY VIEW
// =============================================================================
function diagBadge(ok, okLabel = 'Didukung', noLabel = 'Fallback') {
  return `<span class="chip ${ok ? 'chip-green' : 'chip-amber'}">${ok ? okLabel : noLabel}</span>`;
}

function renderSettings() {
  const el = document.getElementById('view-settings');
  const s = state.settings;
  const c = state.capabilities || {};
  const st = state.storageInfo;

  el.innerHTML = `
    <h2 class="section-title">Pengaturan & Diagnostik</h2>

    <!-- Render Defaults -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:12px;">
      <h3 class="card-title">Default Rendering</h3>
      <div class="field">
        <div class="field-label"><span>Resolusi Output Portrait 9:16</span></div>
        <div class="seg-group seg-3" id="setResGroup">
          <button type="button" class="seg-btn ${s.resolution === '540p' ? 'is-active' : ''}" data-set-res="540p">540p</button>
          <button type="button" class="seg-btn ${s.resolution === '720p' ? 'is-active' : ''}" data-set-res="720p">720p<small>Default</small></button>
          <button type="button" class="seg-btn ${s.resolution === '1080p' ? 'is-active' : ''}" data-set-res="1080p">1080p</button>
        </div>
      </div>
      <div class="field">
        <div class="field-label"><span>Prioritas Mesin Render</span></div>
        <select class="input" id="setEngineSelect">
          <option value="auto" ${s.renderEngine === 'auto' ? 'selected' : ''}>Otomatis (WebCodecs → Native)</option>
          <option value="webcodecs" ${s.renderEngine === 'webcodecs' ? 'selected' : ''}>Paksa WebCodecs MP4</option>
          <option value="mediarecorder" ${s.renderEngine === 'mediarecorder' ? 'selected' : ''}>MediaRecorder Native</option>
        </select>
      </div>
      <div class="toggle-row">
        <div>
          <div style="font-size:13px;font-weight:700;">Simpan salinan video render di IndexedDB</div>
          <div class="tiny">Default MATI agar memori iPhone tidak cepat penuh.</div>
        </div>
        <label class="switch">
          <input type="checkbox" id="setSaveBlobs" ${s.saveRenderBlobs ? 'checked' : ''} />
          <span class="switch-track"></span>
        </label>
      </div>
    </div>

    <!-- Local Storage Manager -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:10px;">
      <div class="card-header" style="margin-bottom:0;">
        <h3 class="card-title">Penyimpanan Lokal</h3>
        <span class="tiny">Object URL aktif: ${blobRegistry.activeCount}</span>
      </div>
      ${
        st.supported
          ? `
        <div class="progress-track"><div class="progress-fill" style="width:${Math.max(2, st.percent)}%;"></div></div>
        <div class="tiny">Terpakai: <strong>${formatBytes(st.usage)}</strong> dari estimasi ${formatBytes(st.quota)} (${st.percent.toFixed(1)}%)</div>`
          : `<p class="tiny">Browser ini tidak menyediakan API estimasi kuota penyimpanan.</p>`
      }
      <div class="btn-row">
        <button type="button" class="btn btn-secondary btn-sm" id="clearCacheBtn">Hapus Cache App</button>
        <button type="button" class="btn btn-danger btn-sm" id="clearHistBtn2">Hapus Riwayat</button>
      </div>
    </div>

    <!-- Feature Detection Matrix -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:10px;">
      <h3 class="card-title">Kompatibilitas Perangkat & Safari</h3>
      <div class="diag-list">
        <div class="diag-row"><span>Platform terdeteksi</span><strong>${c.isIOS ? 'iPhone / iPad' : 'Non-iOS'} · ${c.isSafari ? 'Safari' : 'Browser Lain'}</strong></div>
        <div class="diag-row"><span>WebAssembly DSP Lokal</span>${diagBadge(isWasmActive(), 'Aktif (WASM)', 'JS Fallback')}</div>
        <div class="diag-row"><span>WebCodecs MP4 (720p H.264)</span>${diagBadge(c.webCodecs720?.available, 'Siap', 'Fallback')}</div>
        <div class="diag-row"><span>WebCodecs MP4 (1080p)</span>${diagBadge(c.webCodecs1080?.available, 'Siap', 'Terbatas')}</div>
        <div class="diag-row"><span>MediaRecorder MP4 Native</span>${diagBadge(c.recorder?.supportsMp4, 'MP4', c.recorder?.preferred?.ext?.toUpperCase() || 'Tidak')}</div>
        <div class="diag-row"><span>SharedArrayBuffer (COOP/COEP)</span>${diagBadge(c.hasSharedArrayBuffer && c.isCrossOriginIsolated, 'Aktif', 'Tidak perlu')}</div>
        <div class="diag-row"><span>Web Workers</span>${diagBadge(c.hasWorkers, 'Didukung', 'Main Thread')}</div>
        <div class="diag-row"><span>iOS Share Sheet (File Video)</span>${diagBadge(c.canShareFiles, 'Didukung', 'Download Files')}</div>
        <div class="diag-row"><span>FaceDetector Native</span>${diagBadge(c.hasFaceDetector, 'Tersedia', 'Audio+Visual')}</div>
        <div class="diag-row"><span>IndexedDB Lokal</span>${diagBadge(c.hasIndexedDB, 'Aktif', 'Terbatas')}</div>
        <div class="diag-row"><span>Cache App Offline (PWA)</span>${diagBadge(state.shellCached, 'Ter-cache', 'Belum')}</div>
      </div>
    </div>

    <!-- Optional Local AI Models Status -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:8px;">
      <h3 class="card-title">Status Model Lokal Opsional</h3>
      <div class="tiny"><strong>Whisper WASM (Speech-to-Text):</strong> ${escapeHtml(state.whisperInfo?.reason || 'Belum terpasang lokal.')}</div>
      <div class="tiny"><strong>FFmpeg WASM Lokal:</strong> ${escapeHtml(state.ffmpegInfo?.reason || 'Tidak dibundel.')}</div>
      <p class="tiny">Inti aplikasi (upload, DSP WASM, deteksi momen, editor, subtitle manual, render browser) bekerja offline setelah di-cache — tanpa klaim palsu untuk model yang belum terpasang.</p>
    </div>

    <!-- Panduan Penggunaan Tanpa PC -->
    <div class="card card-compact" style="display:flex;flex-direction:column;gap:10px;">
      <h3 class="card-title">${icon('book', 16)} Panduan Penggunaan Tanpa PC (iPhone)</h3>
      <ol class="guide-steps">
        <li><strong>Install ke Home Screen:</strong> Di Safari, ketuk tombol <strong>Bagikan</strong> → pilih <strong>Tambah ke Layar Utama</strong> → Tambah.</li>
        <li><strong>Pilih Video:</strong> Buka <strong>Home</strong> → ketuk <strong>PILIH VIDEO DARI IPHONE</strong> → pilih dari Perpustakaan Foto atau Files.</li>
        <li><strong>Deteksi Momen:</strong> Masuk <strong>Auto Clipper</strong> → pilih preset <em>Ringan</em> untuk video besar, pilih jumlah klip (3/5/10) & durasi → ketuk <strong>BUAT KLIP OTOMATIS</strong>.</li>
        <li><strong>Edit & Subtitle:</strong> Di <strong>Hasil Klip</strong>, ketuk <em>Edit & Subtitle</em> → geser preview 9:16 untuk mengatur posisi pembicara → sesuaikan trim & gaya subtitle.</li>
        <li><strong>Simpan ke iPhone:</strong> Render secara lokal → ketuk <strong>SIMPAN VIDEO</strong> (tersimpan ke Unduhan di aplikasi <em>Files</em>) atau gunakan tombol <strong>Bagikan</strong> untuk langsung menyimpan ke aplikasi <em>Foto</em>.</li>
      </ol>
      ${
        state.installAvailable
          ? `<button type="button" class="btn btn-primary btn-full" id="installPwaBtn">Install CLIPMOMEN AI</button>`
          : ''
      }
    </div>
  `;

  el.querySelectorAll('[data-set-res]').forEach((b) => {
    b.addEventListener('click', async () => {
      state.settings = await saveSettings({ resolution: b.dataset.setRes });
      renderSettings();
    });
  });

  el.querySelector('#setEngineSelect').addEventListener('change', async (e) => {
    state.settings = await saveSettings({ renderEngine: e.target.value });
    showToast('Prioritas mesin render diperbarui.', 'info');
  });

  el.querySelector('#setSaveBlobs').addEventListener('change', async (e) => {
    state.settings = await saveSettings({ saveRenderBlobs: e.target.checked });
    showToast(
      e.target.checked
        ? 'Salinan hasil render akan disimpan ke IndexedDB (memakai ruang iPhone).'
        : 'Salinan hasil render tidak disimpan permanen.',
      'info'
    );
  });

  el.querySelector('#clearCacheBtn').addEventListener('click', async () => {
    const n = await clearAppCaches();
    state.shellCached = await isAppShellCached();
    showToast(`${n} cache aplikasi dibersihkan.`, 'success');
    renderSettings();
  });

  el.querySelector('#clearHistBtn2').addEventListener('click', async () => {
    await clearHistory();
    state.projects = [];
    state.renders = [];
    state.storageInfo = await getStorageInfo();
    showToast('Riwayat lokal dihapus.', 'success');
    renderSettings();
  });

  const instBtn = el.querySelector('#installPwaBtn');
  if (instBtn) {
    instBtn.addEventListener('click', async () => {
      const ok = await promptInstallPwa();
      if (ok) showToast('CLIPMOMEN AI berhasil diinstal!', 'success');
    });
  }
}

// =============================================================================
// VIDEO INGESTION (100% LOCAL)
// =============================================================================
function readVideoMetadata(file, url) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    v.playsInline = true;
    const done = (ok) => {
      const ext = (file.name.split('.').pop() || '').toUpperCase();
      resolve({
        name: file.name,
        size: file.size,
        duration: ok && Number.isFinite(v.duration) ? v.duration : 0,
        width: ok ? v.videoWidth || 0 : 0,
        height: ok ? v.videoHeight || 0 : 0,
        type: file.type || 'video/*',
        formatLabel: file.type ? `${file.type.replace('video/', '').toUpperCase()}${ext ? ` (.${ext})` : ''}` : ext || 'VIDEO',
      });
      v.removeAttribute('src');
      v.load();
    };
    const timer = setTimeout(() => done(false), 6000);
    v.onloadedmetadata = () => {
      clearTimeout(timer);
      done(true);
    };
    v.onerror = () => {
      clearTimeout(timer);
      done(false);
    };
    v.src = url;
  });
}

async function handleSelectedFiles(fileList) {
  const files = [...(fileList || [])].filter((f) => f && (f.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name)));
  if (!files.length) {
    showToast('Pilih file video yang valid (MP4, MOV, M4V, WebM).', 'warn');
    return;
  }

  for (const file of files) {
    const id = uid('vid');
    const url = blobRegistry.create(file, `src_${id}`);
    const meta = await readVideoMetadata(file, url);
    state.videos.push({ id, file, url, meta });
    state.activeVideoId = id;
  }

  // Clear previous analysis when switching to newly imported video
  state.clips = [];
  state.timeline = [];
  state.waveformBars = [];
  state.silences = [];
  state.analysisProgress = { stage: 'idle', pct: 0, message: '' };
  state.analysisWarnings = [];

  showToast(`${files.length} video dimuat secara lokal (tidak diunggah ke internet).`, 'success');
  renderActiveRoute();
}

function removeActiveVideo() {
  const idx = state.videos.findIndex((v) => v.id === state.activeVideoId);
  if (idx < 0) return;
  const [removed] = state.videos.splice(idx, 1);
  blobRegistry.revoke(`src_${removed.id}`);
  state.activeVideoId = state.videos[0]?.id || null;
  state.clips = [];
  state.timeline = [];
  state.waveformBars = [];
  state.silences = [];
  state.analysisProgress = { stage: 'idle', pct: 0, message: '' };
  showToast('Video dihapus dari sesi & memori dibersihkan.', 'info');
  renderActiveRoute();
}

// =============================================================================
// BOOTSTRAP
// =============================================================================
async function init() {
  hydrateIcons();

  // Wire bottom navigation
  document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => setRoute(btn.dataset.nav));
  });

  // Wire hidden global video picker
  document.getElementById('videoFileInput').addEventListener('change', (e) => {
    handleSelectedFiles(e.target.files);
  });

  // Initialize mobile editor modal
  editor = createMobileEditor({
    modalEl: document.getElementById('editorModal'),
    getContext: () => {
      const active = getActiveVideo();
      return {
        file: active?.file || null,
        videoUrl: active?.url || null,
        duration: active?.meta.duration || 0,
        waveformBars: state.waveformBars,
        silences: state.silences,
        projectId: state.activeProjectId,
        settings: state.settings,
        capabilities: state.capabilities,
      };
    },
    onClipUpdated: async (updated) => {
      const idx = state.clips.findIndex((c) => c.id === updated.id);
      if (idx >= 0) state.clips[idx] = updated;
      if (state.activeProjectId) {
        try {
          await saveClips(state.activeProjectId, state.clips);
        } catch {
          // Non-fatal
        }
      }
    },
    onRenderSaved: async (record, url, result) => {
      state.sessionRenders.set(record.id, { url, blob: result.blob, fileName: result.fileName });
      state.renders = await listRenders();
      state.storageInfo = await getStorageInfo();
    },
  });

  // Load settings, local capabilities, WASM DSP, and IndexedDB history in parallel
  const [settings, caps, , ffmpegInfo, whisperInfo, projects, renders, storageInfo, cached] =
    await Promise.all([
      getSettings(),
      detectCapabilities(),
      initDspWasm('./wasm/clipmomen_dsp.wasm'),
      probeLocalFfmpegWasm(),
      checkLocalWhisperAvailability(),
      listProjects(),
      listRenders(),
      getStorageInfo(),
      isAppShellCached(),
    ]);

  state.settings = settings;
  state.capabilities = caps;
  state.ffmpegInfo = ffmpegInfo;
  state.whisperInfo = whisperInfo;
  state.projects = projects;
  state.renders = renders;
  state.storageInfo = storageInfo;
  state.shellCached = cached;

  // Register Service Worker for offline PWA
  registerPwa({
    onUpdate: () => showToast('Versi baru tersedia — muat ulang halaman untuk memperbarui.', 'info', 5000),
    onInstallAvailable: (ok) => {
      state.installAvailable = ok;
      if (state.route === 'settings') renderSettings();
    },
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.ready.then(async () => {
      state.shellCached = await isAppShellCached();
      if (state.route === 'settings') renderSettings();
    }).catch(() => {});
  }

  renderActiveRoute();
}

init();
