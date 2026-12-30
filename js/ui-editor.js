// Full-screen iPhone-friendly Mobile Clip Editor for CLIPMOMEN AI.
// Live 9:16 portrait preview (touch pan), interactive waveform timeline,
// trim start/end, subtitle editor, 5 subtitle styles, local rendering, Save & Share.

import { drawCroppedPortraitFrame, renderClipLocally, RESOLUTION_PRESETS } from './renderer.js';
import {
  SUBTITLE_STYLES,
  getSubtitleStyle,
  drawSubtitleOnCanvas,
  importSubtitlesText,
  exportSubtitlesSrt,
  exportSubtitlesVtt,
  generateSpeechTemplateCues,
  checkLocalWhisperAvailability,
} from './subtitles.js';
import { blobRegistry } from './blob-registry.js';
import { saveRenderRecord } from './db.js';
import {
  escapeHtml,
  formatTimePrecise,
  formatBytes,
  clamp,
  showToast,
  icon,
  uid,
  safeFileName,
} from './utils.js';

export function createMobileEditor({
  modalEl,
  getContext,
  onClipUpdated,
  onRenderSaved,
}) {
  let clip = null;
  let activeTab = 'trim';
  let previewVideo = null;
  let previewCanvas = null;
  let previewCtx = null;
  let rafId = null;
  let isPlaying = false;
  let loopEnabled = true;
  let renderAbort = null;
  let isRendering = false;
  let renderedResult = null;
  let renderedUrl = null;
  let whisperStatus = null;
  let selectedRes = '720p';
  let subCfg = null;

  function buildSubCfg(targetClip, settings) {
    const baseStyle = getSubtitleStyle(targetClip.subtitleStyle || settings.defaultSubtitleStyle || 'viral_podcast');
    return {
      styleId: baseStyle.id,
      size: targetClip.subtitleSize ?? settings.defaultSubtitleSize ?? 1.0,
      position: targetClip.subtitlePosition ?? settings.defaultSubtitlePosition ?? 78,
      textColor: targetClip.subtitleTextColor || baseStyle.defaultText,
      highlightColor: targetClip.subtitleHighlightColor || baseStyle.defaultHighlight,
      bgEnabled: targetClip.subtitleBgEnabled ?? baseStyle.defaultBg,
      bgOpacity: targetClip.subtitleBgOpacity ?? settings.defaultBgOpacity ?? 0.6,
    };
  }

  function syncSubCfgToClip() {
    if (!clip || !subCfg) return;
    clip.subtitleStyle = subCfg.styleId;
    clip.subtitleSize = subCfg.size;
    clip.subtitlePosition = subCfg.position;
    clip.subtitleTextColor = subCfg.textColor;
    clip.subtitleHighlightColor = subCfg.highlightColor;
    clip.subtitleBgEnabled = subCfg.bgEnabled;
    clip.subtitleBgOpacity = subCfg.bgOpacity;
    onClipUpdated?.(clip);
  }

  function stopPreviewLoop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function drawCurrentFrame() {
    if (!previewCtx || !previewVideo || !clip) return;
    if (previewVideo.readyState >= 2) {
      drawCroppedPortraitFrame(previewCtx, previewVideo, previewCanvas.width, previewCanvas.height, clip.cropX, clip.cropZoom);
      const rel = clamp(previewVideo.currentTime - clip.start, 0, Math.max(0.1, clip.end - clip.start));
      drawSubtitleOnCanvas(previewCtx, previewCanvas.width, previewCanvas.height, clip.subtitles, rel, subCfg);
    }
    updatePlayheadUi();
  }

  function startPreviewLoop() {
    stopPreviewLoop();
    const tick = () => {
      if (!modalEl.classList.contains('is-open') || !previewVideo || !clip) return;
      if (isPlaying && previewVideo.currentTime >= clip.end) {
        if (loopEnabled) {
          previewVideo.currentTime = clip.start;
        } else {
          previewVideo.pause();
          isPlaying = false;
          updatePlayButtonUi();
        }
      }
      drawCurrentFrame();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function updatePlayButtonUi() {
    const btn = modalEl.querySelector('#edPlayBtn');
    if (!btn) return;
    btn.innerHTML = isPlaying ? `${icon('pause', 18)} Jeda` : `${icon('play', 18)} Putar`;
  }

  function updatePlayheadUi() {
    const ph = modalEl.querySelector('#edPlayhead');
    const lbl = modalEl.querySelector('#edCurrTime');
    const { duration } = getContext();
    if (ph && previewVideo && duration > 0) {
      const pct = clamp((previewVideo.currentTime / duration) * 100, 0, 100);
      ph.style.left = `${pct}%`;
    }
    if (lbl && previewVideo) {
      lbl.textContent = formatTimePrecise(previewVideo.currentTime);
    }
  }

  function updateTimelineSelectionUi() {
    const { duration } = getContext();
    const sel = modalEl.querySelector('#edTimelineSel');
    if (sel && clip && duration > 0) {
      const left = clamp((clip.start / duration) * 100, 0, 100);
      const width = clamp(((clip.end - clip.start) / duration) * 100, 1, 100 - left);
      sel.style.left = `${left}%`;
      sel.style.width = `${width}%`;
    }
    modalEl.querySelectorAll('.timeline-bars .t-bar').forEach((bar) => {
      const t = Number(bar.dataset.time || 0);
      bar.classList.toggle('is-in-range', t >= clip.start && t <= clip.end);
    });
    const durEl = modalEl.querySelector('#edClipDurLabel');
    if (durEl) durEl.textContent = `${(clip.end - clip.start).toFixed(1)}s`;
    const sEl = modalEl.querySelector('#edStartVal');
    if (sEl) sEl.textContent = formatTimePrecise(clip.start);
    const eEl = modalEl.querySelector('#edEndVal');
    if (eEl) eEl.textContent = formatTimePrecise(clip.end);
  }

  function renderCueList() {
    const list = modalEl.querySelector('#edCueList');
    if (!list || !clip) return;
    if (!clip.subtitles || !clip.subtitles.length) {
      list.innerHTML = `<p class="muted" style="text-align:center;padding:12px 0;">Belum ada subtitle. Tambah manual, impor SRT/VTT, atau gunakan Auto-Segmen Jeda Suara lokal.</p>`;
      return;
    }
    const maxDur = Math.max(1, clip.end - clip.start);
    list.innerHTML = clip.subtitles
      .map(
        (cue, idx) => `
      <div class="cue-item" data-cue-idx="${idx}">
        <div class="cue-times">
          <input type="number" step="0.1" min="0" max="${maxDur.toFixed(1)}" class="input cue-start" value="${Number(cue.start).toFixed(1)}" aria-label="Mulai subtitle ${idx + 1}" />
          <span class="tiny">→</span>
          <input type="number" step="0.1" min="0.1" max="${maxDur.toFixed(1)}" class="input cue-end" value="${Number(cue.end).toFixed(1)}" aria-label="Akhir subtitle ${idx + 1}" />
          <button type="button" class="btn btn-secondary btn-sm cue-seek" title="Lompat ke detik ini">Lihat</button>
          <button type="button" class="btn btn-danger btn-icon btn-sm cue-del" title="Hapus subtitle" aria-label="Hapus">${icon('trash', 14)}</button>
        </div>
        <textarea class="input cue-text" rows="2" placeholder="Ketik subtitle Bahasa Indonesia…">${escapeHtml(cue.text)}</textarea>
      </div>`
      )
      .join('');

    list.querySelectorAll('.cue-item').forEach((row) => {
      const idx = Number(row.dataset.cueIdx);
      const startIn = row.querySelector('.cue-start');
      const endIn = row.querySelector('.cue-end');
      const textIn = row.querySelector('.cue-text');

      startIn.addEventListener('change', () => {
        const v = clamp(Number(startIn.value) || 0, 0, Math.max(0, maxDur - 0.2));
        clip.subtitles[idx].start = Number(v.toFixed(2));
        if (clip.subtitles[idx].end <= v) clip.subtitles[idx].end = Number(Math.min(maxDur, v + 1).toFixed(2));
        onClipUpdated?.(clip);
        drawCurrentFrame();
      });
      endIn.addEventListener('change', () => {
        const v = clamp(Number(endIn.value) || 0.5, clip.subtitles[idx].start + 0.2, maxDur);
        clip.subtitles[idx].end = Number(v.toFixed(2));
        onClipUpdated?.(clip);
        drawCurrentFrame();
      });
      textIn.addEventListener('input', () => {
        clip.subtitles[idx].text = textIn.value;
        onClipUpdated?.(clip);
        drawCurrentFrame();
      });
      row.querySelector('.cue-seek').addEventListener('click', () => {
        if (previewVideo) {
          previewVideo.currentTime = clamp(clip.start + clip.subtitles[idx].start + 0.05, clip.start, clip.end);
          drawCurrentFrame();
        }
      });
      row.querySelector('.cue-del').addEventListener('click', () => {
        clip.subtitles.splice(idx, 1);
        onClipUpdated?.(clip);
        renderCueList();
        drawCurrentFrame();
      });
    });
  }

  function renderResultBox() {
    const box = modalEl.querySelector('#edRenderResult');
    if (!box) return;
    if (!renderedResult || !renderedUrl) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const { capabilities } = getContext();
    const canShare = Boolean(capabilities?.canShareFiles);
    box.classList.remove('hidden');
    box.innerHTML = `
      <div class="card card-highlight" style="display:flex;flex-direction:column;gap:12px;">
        <div class="card-header" style="margin-bottom:0;">
          <h3 class="card-title">Preview Hasil Render</h3>
          <span class="chip ${renderedResult.container === 'mp4' ? 'chip-green' : 'chip-amber'}">${escapeHtml(renderedResult.codecLabel)}</span>
        </div>
        <div class="video-preview-wrap" style="max-width:240px;margin:0 auto;">
          <video id="edResultVideo" src="${renderedUrl}" controls playsinline webkit-playsinline style="max-height:360px;"></video>
        </div>
        <div class="meta-grid" style="margin-top:0;">
          <div class="meta-item"><span class="meta-label">File</span><span class="meta-val" title="${escapeHtml(renderedResult.fileName)}">${escapeHtml(renderedResult.fileName)}</span></div>
          <div class="meta-item"><span class="meta-label">Ukuran</span><span class="meta-val">${formatBytes(renderedResult.size)}</span></div>
          <div class="meta-item"><span class="meta-label">Resolusi</span><span class="meta-val">${renderedResult.width}×${renderedResult.height} (9:16)</span></div>
          <div class="meta-item"><span class="meta-label">Mesin</span><span class="meta-val">${escapeHtml(renderedResult.engineUsed)}</span></div>
        </div>
        ${renderedResult.note ? `<div class="notice notice-warn">${icon('alert', 16)}<span>${escapeHtml(renderedResult.note)}</span></div>` : ''}
        <div class="btn-row">
          <button type="button" class="btn btn-primary btn-lg" id="edSaveVideoBtn">${icon('download', 18)} SIMPAN VIDEO</button>
        </div>
        ${
          canShare
            ? `<button type="button" class="btn btn-secondary btn-full" id="edShareVideoBtn">${icon('share', 18)} Bagikan / Simpan ke Foto (iPhone)</button>`
            : `<p class="tiny" style="text-align:center;">Tips iPhone Safari: ketuk SIMPAN VIDEO, lalu buka Unduhan di aplikasi <strong>Files</strong> → ketuk ikon Bagikan → Simpan Video ke Foto.</p>`
        }
        <p class="tiny" id="edSaveStatus" style="text-align:center;"></p>
      </div>
    `;

    box.querySelector('#edSaveVideoBtn').addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = renderedUrl;
      a.download = renderedResult.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      const st = box.querySelector('#edSaveStatus');
      if (st) {
        st.textContent =
          'Unduhan dimulai. Silakan konfirmasi & periksa folder Unduhan di aplikasi Files iPhone untuk memastikan file sudah tersimpan.';
      }
      showToast('Unduhan video lokal dimulai — cek Files iPhone.', 'success');
    });

    const shareBtn = box.querySelector('#edShareVideoBtn');
    if (shareBtn) {
      shareBtn.addEventListener('click', async () => {
        try {
          const shareFile = new File([renderedResult.blob], renderedResult.fileName, {
            type: renderedResult.mimeType || `video/${renderedResult.ext}`,
          });
          if (navigator.canShare && navigator.canShare({ files: [shareFile] })) {
            await navigator.share({
              files: [shareFile],
              title: clip.title,
              text: 'Klip video hasil CLIPMOMEN AI (diproses lokal di iPhone).',
            });
            const st = box.querySelector('#edSaveStatus');
            if (st) st.textContent = 'Sheet berbagi iPhone selesai dijalankan.';
          } else {
            showToast('Perangkat ini tidak mendukung berbagi file video langsung.', 'warn');
          }
        } catch (err) {
          if (err?.name !== 'AbortError') {
            showToast('Gagal membuka Share Sheet. Gunakan tombol SIMPAN VIDEO.', 'warn');
          }
        }
      });
    }
  }

  function renderMarkup() {
    const { duration, waveformBars, settings, capabilities } = getContext();
    const bars = (waveformBars && waveformBars.length ? waveformBars : Array(64).fill(0.4))
      .map((amp, i, arr) => {
        const t = (i / arr.length) * duration;
        const h = Math.max(12, Math.round(amp * 92));
        return `<div class="t-bar ${t >= clip.start && t <= clip.end ? 'is-in-range' : ''}" data-time="${t.toFixed(2)}" style="height:${h}%"></div>`;
      })
      .join('');

    const styleCards = SUBTITLE_STYLES.map(
      (s) => `
      <button type="button" class="style-card ${subCfg.styleId === s.id ? 'is-active' : ''}" data-style-id="${s.id}">
        <span class="style-preview-txt" style="color:${s.defaultHighlight};">${escapeHtml(s.name)}</span>
        <span class="tiny">${escapeHtml(s.desc)}</span>
      </button>`
    ).join('');

    const resWarn =
      selectedRes === '1080p' && capabilities?.lowMemoryLikely
        ? `<div class="notice notice-warn">${icon('alert', 16)}<span>Peringatan RAM: 1080p membutuhkan memori lebih besar pada Safari iPhone. Gunakan <strong>720p</strong> jika render terasa lambat atau terhenti.</span></div>`
        : '';

    const engineBadge =
      capabilities?.recommendedRenderEngine === 'webcodecs'
        ? 'Prioritas: WebCodecs MP4 (H.264)'
        : capabilities?.recorder?.supportsMp4
        ? 'Prioritas: Safari MediaRecorder MP4'
        : 'Prioritas: MediaRecorder (WebM jujur)';

    modalEl.innerHTML = `
      <div class="editor-topbar">
        <button type="button" class="btn btn-secondary btn-sm" id="edCloseBtn">${icon('back', 16)} Tutup</button>
        <div style="text-align:center;min-width:0;">
          <div style="font-size:13.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(clip.title)}</div>
          <div class="tiny">Skor ${clip.score}/100 · ${escapeHtml(clip.categoryLabel)}</div>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="edQuickRenderBtn">Render</button>
      </div>

      <div class="editor-body">
        <!-- 9:16 Portrait Live Canvas Preview -->
        <div class="portrait-stage" id="edStage">
          <canvas id="edPreviewCanvas" width="360" height="640"></canvas>
          <span class="stage-hint">Geser kiri/kanan untuk crop 9:16</span>
        </div>

        <!-- Playback Controls -->
        <div class="btn-row" style="align-items:center;">
          <button type="button" class="btn btn-secondary btn-sm" id="edJumpStart">Awal</button>
          <button type="button" class="btn btn-primary btn-sm" id="edPlayBtn">${icon('play', 16)} Putar</button>
          <button type="button" class="btn btn-secondary btn-sm" id="edLoopBtn">${loopEnabled ? 'Loop: ON' : 'Loop: OFF'}</button>
          <span class="tiny" id="edCurrTime" style="min-width:44px;text-align:right;font-variant-numeric:tabular-nums;">00:00.0</span>
        </div>

        <!-- Simple Touch Timeline -->
        <div class="card card-compact">
          <div class="field-label" style="margin-bottom:6px;">
            <span>Timeline (<span id="edStartVal">${formatTimePrecise(clip.start)}</span> – <span id="edEndVal">${formatTimePrecise(clip.end)}</span>)</span>
            <span class="chip chip-blue" id="edClipDurLabel">${(clip.end - clip.start).toFixed(1)}s</span>
          </div>
          <div class="timeline-box" id="edTimelineBox" role="slider" aria-label="Timeline video">
            <div class="timeline-bars">${bars}</div>
            <div class="timeline-selection" id="edTimelineSel"></div>
            <div class="timeline-playhead" id="edPlayhead"></div>
          </div>
        </div>

        <!-- Editor Sub-Tabs -->
        <div class="tabs" role="tablist">
          <button type="button" class="tab-btn ${activeTab === 'trim' ? 'is-active' : ''}" data-ed-tab="trim">Potong</button>
          <button type="button" class="tab-btn ${activeTab === 'subtitle' ? 'is-active' : ''}" data-ed-tab="subtitle">Subtitle</button>
          <button type="button" class="tab-btn ${activeTab === 'style' ? 'is-active' : ''}" data-ed-tab="style">Gaya</button>
          <button type="button" class="tab-btn ${activeTab === 'render' ? 'is-active' : ''}" data-ed-tab="render">Render</button>
        </div>

        <!-- TAB: TRIM & CROP -->
        <div class="tab-pane ${activeTab === 'trim' ? 'is-active' : ''}" data-ed-pane="trim">
          <div class="card card-compact" style="display:flex;flex-direction:column;gap:10px;">
            <div class="field">
              <div class="field-label"><span>Trim Start</span><span id="edTrimStartLbl">${formatTimePrecise(clip.start)}</span></div>
              <input type="range" id="edTrimStart" min="0" max="${Math.max(0.5, duration - 1).toFixed(2)}" step="0.1" value="${clip.start}" />
              <div class="btn-row">
                <button type="button" class="btn btn-secondary btn-sm" data-nudge="start:-0.5">-0.5d</button>
                <button type="button" class="btn btn-secondary btn-sm" data-nudge="start:0.5">+0.5d</button>
              </div>
            </div>
            <div class="field">
              <div class="field-label"><span>Trim End</span><span id="edTrimEndLbl">${formatTimePrecise(clip.end)}</span></div>
              <input type="range" id="edTrimEnd" min="1" max="${duration.toFixed(2)}" step="0.1" value="${clip.end}" />
              <div class="btn-row">
                <button type="button" class="btn btn-secondary btn-sm" data-nudge="end:-0.5">-0.5d</button>
                <button type="button" class="btn btn-secondary btn-sm" data-nudge="end:0.5">+0.5d</button>
              </div>
            </div>
            <div class="divider"></div>
            <div class="field">
              <div class="field-label"><span>Posisi Crop 9:16 (Horizontal)</span><span id="edCropXLbl">${Math.round((clip.cropX ?? 0.5) * 100)}%</span></div>
              <input type="range" id="edCropX" min="0" max="1" step="0.01" value="${clip.cropX ?? 0.5}" />
            </div>
            <div class="field">
              <div class="field-label"><span>Zoom Video</span><span id="edZoomLbl">${Number(clip.cropZoom ?? 1).toFixed(2)}×</span></div>
              <input type="range" id="edCropZoom" min="1" max="2.2" step="0.05" value="${clip.cropZoom ?? 1}" />
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="edResetCropBtn">Reset Crop Tengah</button>
          </div>
        </div>

        <!-- TAB: SUBTITLE -->
        <div class="tab-pane ${activeTab === 'subtitle' ? 'is-active' : ''}" data-ed-pane="subtitle">
          <div class="notice">${icon('captions', 16)}<span>${escapeHtml(whisperStatus?.reason || 'Editor subtitle berjalan 100% lokal tanpa mengirim audio ke layanan eksternal.')}</span></div>
          <div class="btn-row">
            <button type="button" class="btn btn-secondary btn-sm" id="edAddCueBtn">${icon('plus', 15)} Tambah Baris</button>
            <button type="button" class="btn btn-secondary btn-sm" id="edAutoSegCueBtn">Auto-Segmen Jeda</button>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-secondary btn-sm" id="edImportSubBtn">Impor SRT/VTT</button>
            <button type="button" class="btn btn-secondary btn-sm" id="edExportSrtBtn">Ekspor SRT</button>
            <button type="button" class="btn btn-secondary btn-sm" id="edExportVttBtn">Ekspor VTT</button>
          </div>
          <div id="edCueList" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>

        <!-- TAB: GAYA SUBTITLE -->
        <div class="tab-pane ${activeTab === 'style' ? 'is-active' : ''}" data-ed-pane="style">
          <div class="style-grid" id="edStyleGrid">${styleCards}</div>
          <div class="card card-compact" style="display:flex;flex-direction:column;gap:10px;">
            <div class="field">
              <div class="field-label"><span>Ukuran Teks</span><span id="edSubSizeLbl">${Math.round(subCfg.size * 100)}%</span></div>
              <input type="range" id="edSubSize" min="0.7" max="1.6" step="0.05" value="${subCfg.size}" />
            </div>
            <div class="field">
              <div class="field-label"><span>Posisi Vertikal (dari atas)</span><span id="edSubPosLbl">${subCfg.position}%</span></div>
              <input type="range" id="edSubPos" min="18" max="88" step="1" value="${subCfg.position}" />
            </div>
            <div class="btn-row" style="align-items:center;">
              <label class="field" style="flex:1;">
                <span class="field-label">Warna Teks</span>
                <input type="color" id="edTextColor" value="${subCfg.textColor}" />
              </label>
              <label class="field" style="flex:1;">
                <span class="field-label">Highlight Kata</span>
                <input type="color" id="edHighlightColor" value="${subCfg.highlightColor}" />
              </label>
            </div>
            <div class="toggle-row">
              <div>
                <div style="font-size:13px;font-weight:700;">Background Subtitle</div>
                <div class="tiny">Latar gelap semi-transparan agar mudah dibaca</div>
              </div>
              <label class="switch">
                <input type="checkbox" id="edBgToggle" ${subCfg.bgEnabled ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>
            <div class="field">
              <div class="field-label"><span>Transparansi Background</span><span id="edBgOpLbl">${Math.round(subCfg.bgOpacity * 100)}%</span></div>
              <input type="range" id="edBgOpacity" min="0.1" max="0.92" step="0.02" value="${subCfg.bgOpacity}" />
            </div>
          </div>
        </div>

        <!-- TAB: RENDER & SAVE -->
        <div class="tab-pane ${activeTab === 'render' ? 'is-active' : ''}" data-ed-pane="render">
          <div class="card card-compact" style="display:flex;flex-direction:column;gap:12px;">
            <div class="card-header" style="margin-bottom:0;">
              <h3 class="card-title">Resolusi & Ekspor Lokal</h3>
              <span class="chip chip-purple">9:16 Portrait</span>
            </div>
            <div class="seg-group seg-3" id="edResGroup">
              <button type="button" class="seg-btn ${selectedRes === '540p' ? 'is-active' : ''}" data-res="540p">540p<small>Ultra ringan</small></button>
              <button type="button" class="seg-btn ${selectedRes === '720p' ? 'is-active' : ''}" data-res="720p">720p<small>Default HD</small></button>
              <button type="button" class="seg-btn ${selectedRes === '1080p' ? 'is-active' : ''}" data-res="1080p">1080p<small>RAM besar</small></button>
            </div>
            <div class="tiny">Mesin aktif: <strong>${escapeHtml(engineBadge)}</strong></div>
            ${resWarn}
            <div id="edRenderProgressWrap" class="hidden" style="display:flex;flex-direction:column;gap:8px;">
              <div class="progress-track"><div class="progress-fill" id="edRenderFill"></div></div>
              <div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;">
                <span id="edRenderMsg">Menyiapkan renderer…</span>
                <span id="edRenderPct" style="font-weight:700;">0%</span>
              </div>
              <button type="button" class="btn btn-danger btn-sm" id="edCancelRenderBtn">Batalkan Render</button>
            </div>
            <button type="button" class="btn btn-primary btn-lg btn-full" id="edStartRenderBtn">${icon('bolt', 18)} RENDER KLIP LOKAL</button>
            <p class="tiny" style="text-align:center;">
              ${settings.saveRenderBlobs ? 'Mode simpan salinan video di IndexedDB aktif.' : 'Video hasil hanya disimpan di sesi ini (tidak memenuhi memori iPhone tanpa izin).'}
            </p>
          </div>
          <div id="edRenderResult" class="hidden"></div>
        </div>
      </div>
    `;

    // Bind canvas & video preview element
    previewCanvas = modalEl.querySelector('#edPreviewCanvas');
    previewCtx = previewCanvas.getContext('2d');
    updateTimelineSelectionUi();
    renderCueList();
    renderResultBox();
    bindEditorEvents();
    drawCurrentFrame();
  }

  function switchTab(tabId) {
    activeTab = tabId;
    modalEl.querySelectorAll('[data-ed-tab]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.edTab === tabId);
    });
    modalEl.querySelectorAll('[data-ed-pane]').forEach((p) => {
      p.classList.toggle('is-active', p.dataset.edPane === tabId);
    });
  }

  function applyTrim(newStart, newEnd) {
    const { duration } = getContext();
    const s = clamp(Number(newStart), 0, Math.max(0, duration - 1));
    const e = clamp(Number(newEnd), s + 1, duration);
    clip.start = Number(s.toFixed(2));
    clip.end = Number(e.toFixed(2));
    clip.duration = Number((clip.end - clip.start).toFixed(2));

    const ts = modalEl.querySelector('#edTrimStart');
    const te = modalEl.querySelector('#edTrimEnd');
    if (ts) ts.value = clip.start;
    if (te) te.value = clip.end;
    const tsl = modalEl.querySelector('#edTrimStartLbl');
    const tel = modalEl.querySelector('#edTrimEndLbl');
    if (tsl) tsl.textContent = formatTimePrecise(clip.start);
    if (tel) tel.textContent = formatTimePrecise(clip.end);

    updateTimelineSelectionUi();
    onClipUpdated?.(clip);
    drawCurrentFrame();
  }

  function bindEditorEvents() {
    modalEl.querySelector('#edCloseBtn').addEventListener('click', close);
    modalEl.querySelector('#edQuickRenderBtn').addEventListener('click', () => {
      switchTab('render');
      modalEl.querySelector('#edStartRenderBtn')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    modalEl.querySelectorAll('[data-ed-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.edTab));
    });

    // Playback
    modalEl.querySelector('#edJumpStart').addEventListener('click', () => {
      if (previewVideo) {
        previewVideo.currentTime = clip.start;
        drawCurrentFrame();
      }
    });

    modalEl.querySelector('#edPlayBtn').addEventListener('click', async () => {
      if (!previewVideo) return;
      if (isPlaying) {
        previewVideo.pause();
        isPlaying = false;
      } else {
        if (previewVideo.currentTime < clip.start || previewVideo.currentTime >= clip.end - 0.1) {
          previewVideo.currentTime = clip.start;
        }
        try {
          await previewVideo.play();
          isPlaying = true;
        } catch {
          showToast('Ketuk ulang tombol Putar untuk memulai preview di Safari.', 'warn');
        }
      }
      updatePlayButtonUi();
    });

    modalEl.querySelector('#edLoopBtn').addEventListener('click', (e) => {
      loopEnabled = !loopEnabled;
      e.currentTarget.textContent = loopEnabled ? 'Loop: ON' : 'Loop: OFF';
    });

    // Drag/tap on 9:16 portrait stage to pan cropX horizontally
    const stage = modalEl.querySelector('#edStage');
    let draggingStage = false;
    let dragStartX = 0;
    let initialCropX = 0.5;
    stage.addEventListener('pointerdown', (e) => {
      draggingStage = true;
      dragStartX = e.clientX;
      initialCropX = clip.cropX ?? 0.5;
      stage.setPointerCapture?.(e.pointerId);
    });
    stage.addEventListener('pointermove', (e) => {
      if (!draggingStage) return;
      const dx = e.clientX - dragStartX;
      const next = clamp(initialCropX - dx / 180, 0, 1);
      clip.cropX = Number(next.toFixed(2));
      const sl = modalEl.querySelector('#edCropX');
      const lb = modalEl.querySelector('#edCropXLbl');
      if (sl) sl.value = clip.cropX;
      if (lb) lb.textContent = `${Math.round(clip.cropX * 100)}%`;
      drawCurrentFrame();
    });
    const endStageDrag = () => {
      if (draggingStage) {
        draggingStage = false;
        onClipUpdated?.(clip);
      }
    };
    stage.addEventListener('pointerup', endStageDrag);
    stage.addEventListener('pointercancel', endStageDrag);

    // Touch scrub timeline
    const tl = modalEl.querySelector('#edTimelineBox');
    let scrubbing = false;
    const seekFromClientX = (clientX) => {
      const { duration } = getContext();
      const rect = tl.getBoundingClientRect();
      const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      if (previewVideo && duration > 0) {
        previewVideo.currentTime = ratio * duration;
        drawCurrentFrame();
      }
    };
    tl.addEventListener('pointerdown', (e) => {
      scrubbing = true;
      tl.setPointerCapture?.(e.pointerId);
      seekFromClientX(e.clientX);
    });
    tl.addEventListener('pointermove', (e) => {
      if (scrubbing) seekFromClientX(e.clientX);
    });
    tl.addEventListener('pointerup', () => (scrubbing = false));
    tl.addEventListener('pointercancel', () => (scrubbing = false));

    // Trim & Crop controls
    const trimStartIn = modalEl.querySelector('#edTrimStart');
    const trimEndIn = modalEl.querySelector('#edTrimEnd');
    trimStartIn.addEventListener('input', () => {
      applyTrim(Number(trimStartIn.value), Math.max(clip.end, Number(trimStartIn.value) + 1));
      if (previewVideo) previewVideo.currentTime = clip.start;
    });
    trimEndIn.addEventListener('input', () => {
      applyTrim(Math.min(clip.start, Number(trimEndIn.value) - 1), Number(trimEndIn.value));
      if (previewVideo) previewVideo.currentTime = Math.max(clip.start, clip.end - 0.15);
    });

    modalEl.querySelectorAll('[data-nudge]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [side, deltaStr] = btn.dataset.nudge.split(':');
        const delta = Number(deltaStr);
        if (side === 'start') applyTrim(clip.start + delta, clip.end);
        else applyTrim(clip.start, clip.end + delta);
      });
    });

    const cropXIn = modalEl.querySelector('#edCropX');
    cropXIn.addEventListener('input', () => {
      clip.cropX = Number(cropXIn.value);
      modalEl.querySelector('#edCropXLbl').textContent = `${Math.round(clip.cropX * 100)}%`;
      onClipUpdated?.(clip);
      drawCurrentFrame();
    });
    const cropZoomIn = modalEl.querySelector('#edCropZoom');
    cropZoomIn.addEventListener('input', () => {
      clip.cropZoom = Number(cropZoomIn.value);
      modalEl.querySelector('#edZoomLbl').textContent = `${clip.cropZoom.toFixed(2)}×`;
      onClipUpdated?.(clip);
      drawCurrentFrame();
    });
    modalEl.querySelector('#edResetCropBtn').addEventListener('click', () => {
      clip.cropX = 0.5;
      clip.cropZoom = 1.0;
      cropXIn.value = 0.5;
      cropZoomIn.value = 1.0;
      modalEl.querySelector('#edCropXLbl').textContent = '50%';
      modalEl.querySelector('#edZoomLbl').textContent = '1.00×';
      onClipUpdated?.(clip);
      drawCurrentFrame();
    });

    // Subtitle tab actions
    modalEl.querySelector('#edAddCueBtn').addEventListener('click', () => {
      const maxDur = Math.max(1, clip.end - clip.start);
      const lastEnd = clip.subtitles.length ? clip.subtitles[clip.subtitles.length - 1].end : 0;
      const s = clamp(lastEnd, 0, Math.max(0, maxDur - 1));
      const e = clamp(s + 3, s + 0.5, maxDur);
      clip.subtitles.push({
        id: uid('sub'),
        start: Number(s.toFixed(2)),
        end: Number(e.toFixed(2)),
        text: 'Teks subtitle baru',
      });
      onClipUpdated?.(clip);
      renderCueList();
      drawCurrentFrame();
    });

    modalEl.querySelector('#edAutoSegCueBtn').addEventListener('click', () => {
      const { silences } = getContext();
      const cues = generateSpeechTemplateCues(silences, clip.start, clip.end);
      clip.subtitles = cues;
      onClipUpdated?.(clip);
      renderCueList();
      drawCurrentFrame();
      showToast(`${cues.length} blok subtitle dibuat dari jeda suara lokal.`, 'success');
    });

    modalEl.querySelector('#edImportSubBtn').addEventListener('click', () => {
      const input = document.getElementById('subtitleImportInput');
      input.value = '';
      input.onchange = async () => {
        const f = input.files?.[0];
        if (!f) return;
        const txt = await f.text();
        const cues = importSubtitlesText(txt, clip.end - clip.start);
        if (cues.length) {
          clip.subtitles = cues;
          onClipUpdated?.(clip);
          renderCueList();
          drawCurrentFrame();
          showToast(`${cues.length} baris subtitle berhasil diimpor.`, 'success');
        } else {
          showToast('File subtitle kosong atau format tidak terbaca.', 'warn');
        }
      };
      input.click();
    });

    modalEl.querySelector('#edExportSrtBtn').addEventListener('click', () => {
      if (!clip.subtitles?.length) return showToast('Belum ada subtitle untuk diekspor.', 'warn');
      downloadText(exportSubtitlesSrt(clip.subtitles), `${safeFileName(clip.title)}.srt`, 'text/plain;charset=utf-8');
      showToast('File SRT lokal diunduh.', 'success');
    });

    modalEl.querySelector('#edExportVttBtn').addEventListener('click', () => {
      if (!clip.subtitles?.length) return showToast('Belum ada subtitle untuk diekspor.', 'warn');
      downloadText(exportSubtitlesVtt(clip.subtitles), `${safeFileName(clip.title)}.vtt`, 'text/vtt;charset=utf-8');
      showToast('File VTT lokal diunduh.', 'success');
    });

    // Style tab
    modalEl.querySelectorAll('[data-style-id]').forEach((card) => {
      card.addEventListener('click', () => {
        const st = getSubtitleStyle(card.dataset.styleId);
        subCfg.styleId = st.id;
        subCfg.textColor = st.defaultText;
        subCfg.highlightColor = st.defaultHighlight;
        subCfg.bgEnabled = st.defaultBg;
        modalEl.querySelectorAll('[data-style-id]').forEach((c) => c.classList.toggle('is-active', c === card));
        const tc = modalEl.querySelector('#edTextColor');
        const hc = modalEl.querySelector('#edHighlightColor');
        const bg = modalEl.querySelector('#edBgToggle');
        if (tc) tc.value = subCfg.textColor;
        if (hc) hc.value = subCfg.highlightColor;
        if (bg) bg.checked = subCfg.bgEnabled;
        syncSubCfgToClip();
        drawCurrentFrame();
      });
    });

    modalEl.querySelector('#edSubSize').addEventListener('input', (e) => {
      subCfg.size = Number(e.target.value);
      modalEl.querySelector('#edSubSizeLbl').textContent = `${Math.round(subCfg.size * 100)}%`;
      syncSubCfgToClip();
      drawCurrentFrame();
    });
    modalEl.querySelector('#edSubPos').addEventListener('input', (e) => {
      subCfg.position = Number(e.target.value);
      modalEl.querySelector('#edSubPosLbl').textContent = `${subCfg.position}%`;
      syncSubCfgToClip();
      drawCurrentFrame();
    });
    modalEl.querySelector('#edTextColor').addEventListener('input', (e) => {
      subCfg.textColor = e.target.value;
      syncSubCfgToClip();
      drawCurrentFrame();
    });
    modalEl.querySelector('#edHighlightColor').addEventListener('input', (e) => {
      subCfg.highlightColor = e.target.value;
      syncSubCfgToClip();
      drawCurrentFrame();
    });
    modalEl.querySelector('#edBgToggle').addEventListener('change', (e) => {
      subCfg.bgEnabled = e.target.checked;
      syncSubCfgToClip();
      drawCurrentFrame();
    });
    modalEl.querySelector('#edBgOpacity').addEventListener('input', (e) => {
      subCfg.bgOpacity = Number(e.target.value);
      modalEl.querySelector('#edBgOpLbl').textContent = `${Math.round(subCfg.bgOpacity * 100)}%`;
      syncSubCfgToClip();
      drawCurrentFrame();
    });

    // Render tab
    modalEl.querySelectorAll('[data-res]').forEach((b) => {
      b.addEventListener('click', () => {
        selectedRes = b.dataset.res;
        renderMarkup();
      });
    });

    modalEl.querySelector('#edStartRenderBtn').addEventListener('click', startLocalRender);
    modalEl.querySelector('#edCancelRenderBtn').addEventListener('click', () => {
      if (renderAbort) renderAbort.abort();
    });
  }

  function downloadText(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = blobRegistry.create(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => blobRegistry.revokeUrl(url), 4000);
  }

  async function startLocalRender() {
    if (isRendering) return;
    const { file, videoUrl, projectId, settings } = getContext();
    if (!videoUrl) {
      showToast('Video sumber tidak tersedia di sesi ini. Pilih ulang video dari iPhone.', 'error');
      return;
    }

    if (previewVideo && isPlaying) {
      previewVideo.pause();
      isPlaying = false;
      updatePlayButtonUi();
    }

    isRendering = true;
    renderAbort = new AbortController();

    const startBtn = modalEl.querySelector('#edStartRenderBtn');
    const progWrap = modalEl.querySelector('#edRenderProgressWrap');
    const fill = modalEl.querySelector('#edRenderFill');
    const msg = modalEl.querySelector('#edRenderMsg');
    const pctEl = modalEl.querySelector('#edRenderPct');

    if (startBtn) startBtn.disabled = true;
    if (progWrap) progWrap.classList.remove('hidden');

    try {
      const result = await renderClipLocally({
        file,
        videoUrl,
        clip,
        subtitleConfig: subCfg,
        resolution: selectedRes,
        preferredEngine: settings.renderEngine || 'auto',
        signal: renderAbort.signal,
        onProgress: (p) => {
          if (fill) fill.style.width = `${p.pct || 0}%`;
          if (pctEl) pctEl.textContent = `${p.pct || 0}%`;
          if (msg) {
            const eta = p.etaSec !== undefined ? ` (~${p.etaSec}d)` : '';
            msg.textContent = `${p.message || 'Memproses…'}${eta}`;
          }
        },
      });

      // Release previous render Blob URL before creating a new one
      if (renderedUrl) blobRegistry.revokeUrl(renderedUrl);
      renderedResult = result;
      renderedUrl = blobRegistry.create(result.blob, `render_${clip.id}`);

      const record = {
        id: uid('ren'),
        projectId: projectId || 'session',
        clipId: clip.id,
        clipTitle: clip.title,
        fileName: result.fileName,
        mimeType: result.mimeType,
        container: result.container,
        codecLabel: result.codecLabel,
        engineUsed: result.engineUsed,
        width: result.width,
        height: result.height,
        duration: result.duration,
        size: result.size,
        createdAt: Date.now(),
      };

      try {
        await saveRenderRecord(record, settings.saveRenderBlobs ? result.blob : null);
      } catch {
        // Non-fatal if IndexedDB quota is tight
      }

      onRenderSaved?.(record, renderedUrl, result);
      renderResultBox();
      if (fill) fill.style.width = '100%';
      if (pctEl) pctEl.textContent = '100%';
      if (msg) msg.textContent = `Selesai! ${result.codecLabel} (${formatBytes(result.size)})`;
      showToast(`Render selesai (${result.ext.toUpperCase()})! Ketuk SIMPAN VIDEO.`, 'success', 4200);
    } catch (err) {
      if (err?.name === 'AbortError') {
        showToast('Render dibatalkan.', 'info');
        if (msg) msg.textContent = 'Dibatalkan oleh pengguna.';
      } else {
        showToast(`Render gagal: ${err?.message || 'Coba resolusi 540p/720p.'}`, 'error', 5000);
        if (msg) msg.textContent = `Gagal: ${err?.message || 'Error tidak dikenal'}`;
      }
    } finally {
      isRendering = false;
      renderAbort = null;
      if (startBtn) startBtn.disabled = false;
    }
  }

  async function open(targetClip, initialTab = 'trim') {
    const { videoUrl, settings } = getContext();
    if (!videoUrl) {
      showToast('Video sumber belum dipilih ulang pada sesi ini.', 'warn');
      return;
    }
    clip = targetClip;
    activeTab = initialTab;
    selectedRes = settings.resolution && RESOLUTION_PRESETS[settings.resolution] ? settings.resolution : '720p';
    subCfg = buildSubCfg(clip, settings);
    renderedResult = null;
    if (renderedUrl) {
      blobRegistry.revokeUrl(renderedUrl);
      renderedUrl = null;
    }

    if (!whisperStatus) {
      whisperStatus = await checkLocalWhisperAvailability();
    }

    // Create dedicated hidden preview video element
    if (previewVideo) {
      previewVideo.pause();
      previewVideo.removeAttribute('src');
      previewVideo.load();
    }
    previewVideo = document.createElement('video');
    previewVideo.playsInline = true;
    previewVideo.setAttribute('playsinline', '');
    previewVideo.setAttribute('webkit-playsinline', '');
    previewVideo.preload = 'auto';
    previewVideo.src = videoUrl;
    previewVideo.addEventListener('loadeddata', () => {
      previewVideo.currentTime = clip.start;
      drawCurrentFrame();
    }, { once: true });
    previewVideo.addEventListener('seeked', drawCurrentFrame);

    modalEl.classList.add('is-open');
    document.body.style.overflow = 'hidden';
    renderMarkup();
    startPreviewLoop();
  }

  function close() {
    if (isRendering && renderAbort) {
      renderAbort.abort();
    }
    stopPreviewLoop();
    if (previewVideo) {
      previewVideo.pause();
      previewVideo.removeAttribute('src');
      previewVideo.load();
      previewVideo = null;
    }
    isPlaying = false;
    modalEl.classList.remove('is-open');
    document.body.style.overflow = '';
  }

  return { open, close };
}
