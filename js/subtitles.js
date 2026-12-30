// Subtitle engine, 5 visual styles, Canvas burner, SRT/VTT import-export,
// and honest local Whisper WASM availability checker (zero external APIs).

import { formatSrtTime, clamp } from './utils.js';
import { parseTranscript } from './clipper.js';

export const SUBTITLE_STYLES = [
  {
    id: 'viral_podcast',
    name: 'Viral Podcast',
    desc: 'Kata aktif menyala kuning + pill gelap modern',
    fontWeight: 800,
    fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    uppercase: true,
    defaultText: '#ffffff',
    defaultHighlight: '#facc15',
    defaultBg: true,
    bgColor: 'rgba(7, 10, 20, 0.72)',
    strokeWidth: 0.08,
    karaoke: true,
    pill: true,
  },
  {
    id: 'bold_caption',
    name: 'Bold Caption',
    desc: 'Tebal kontras tinggi dengan aksen ungu neon',
    fontWeight: 900,
    fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, "Arial Black", sans-serif',
    uppercase: true,
    defaultText: '#ffffff',
    defaultHighlight: '#c084fc',
    defaultBg: false,
    bgColor: 'rgba(7, 10, 20, 0.5)',
    strokeWidth: 0.14,
    karaoke: true,
    pill: false,
  },
  {
    id: 'cinematic',
    name: 'Cinematic',
    desc: 'Rapi elegan dengan bayangan lembut film',
    fontWeight: 500,
    fontFamily: 'Georgia, "Times New Roman", serif',
    uppercase: false,
    defaultText: '#f8fafc',
    defaultHighlight: '#38bdf8',
    defaultBg: true,
    bgColor: 'rgba(0, 0, 0, 0.45)',
    strokeWidth: 0.03,
    karaoke: false,
    pill: false,
  },
  {
    id: 'minimalist',
    name: 'Minimalist',
    desc: 'Bersih & ringan dibaca di layar iPhone',
    fontWeight: 600,
    fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    uppercase: false,
    defaultText: '#f1f5f9',
    defaultHighlight: '#38bdf8',
    defaultBg: true,
    bgColor: 'rgba(15, 23, 42, 0.62)',
    strokeWidth: 0,
    karaoke: false,
    pill: true,
  },
  {
    id: 'karaoke',
    name: 'Karaoke',
    desc: 'Highlight kata per kata mengikuti waktu bicara',
    fontWeight: 800,
    fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    uppercase: false,
    defaultText: '#cbd5e1',
    defaultHighlight: '#38bdf8',
    defaultBg: true,
    bgColor: 'rgba(7, 10, 20, 0.78)',
    strokeWidth: 0.08,
    karaoke: true,
    pill: true,
  },
];

export function getSubtitleStyle(styleId) {
  return SUBTITLE_STYLES.find((s) => s.id === styleId) || SUBTITLE_STYLES[0];
}

export function importSubtitlesText(rawText, clipDuration) {
  return parseTranscript(rawText, clipDuration).map((c, idx) => ({
    id: `sub_${Date.now().toString(36)}_${idx}`,
    start: Number(clamp(c.start, 0, clipDuration).toFixed(2)),
    end: Number(clamp(c.end, 0, clipDuration).toFixed(2)),
    text: c.text,
  }));
}

export function exportSubtitlesSrt(cues) {
  return (cues || [])
    .filter((c) => c.text && c.text.trim())
    .sort((a, b) => a.start - b.start)
    .map((c, idx) => `${idx + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text.trim()}\n`)
    .join('\n');
}

export function exportSubtitlesVtt(cues) {
  const body = exportSubtitlesSrt(cues).replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${body}`;
}

// Local speech-segment helper using detected silence ranges (100% local, zero cloud!)
// Creates editable empty caption blocks aligned to spoken moments inside [clipStart, clipEnd].
export function generateSpeechTemplateCues(silences, clipStart, clipEnd) {
  const dur = Math.max(1, clipEnd - clipStart);
  const inside = (silences || [])
    .filter((s) => s.end > clipStart && s.start < clipEnd)
    .sort((a, b) => a.start - b.start);

  const cues = [];
  let cursor = 0;

  for (const s of inside) {
    const sRel = Math.max(0, s.start - clipStart);
    const eRel = Math.min(dur, s.end - clipStart);
    if (sRel - cursor >= 0.9) {
      cues.push({
        id: `seg_${cues.length + 1}_${Date.now().toString(36)}`,
        start: Number(cursor.toFixed(2)),
        end: Number(sRel.toFixed(2)),
        text: `[Isi dialog ${cues.length + 1}]`,
      });
    }
    cursor = Math.max(cursor, eRel);
  }

  if (dur - cursor >= 0.9) {
    cues.push({
      id: `seg_${cues.length + 1}_${Date.now().toString(36)}`,
      start: Number(cursor.toFixed(2)),
      end: Number(dur.toFixed(2)),
      text: `[Isi dialog ${cues.length + 1}]`,
    });
  }

  // Fallback into even 4-second blocks if no silence boundaries found
  if (!cues.length) {
    const step = Math.min(4, dur);
    for (let t = 0; t < dur; t += step) {
      cues.push({
        id: `seg_${cues.length + 1}_${Date.now().toString(36)}`,
        start: Number(t.toFixed(2)),
        end: Number(Math.min(dur, t + step).toFixed(2)),
        text: `[Isi dialog ${cues.length + 1}]`,
      });
    }
  }
  return cues;
}

// Wrap words into crisp lines fitting maxWidth on canvas
function wrapWords(ctx, words, maxWidth) {
  const lines = [];
  let current = [];
  for (let i = 0; i < words.length; i++) {
    const test = [...current, words[i]].map((w) => w.text).join(' ');
    if (ctx.measureText(test).width > maxWidth && current.length > 0) {
      lines.push(current);
      current = [words[i]];
    } else {
      current.push(words[i]);
    }
  }
  if (current.length) lines.push(current);
  return lines.slice(0, 3); // Cap at 3 lines for mobile readability
}

function drawRoundRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function hexToRgba(hex, alpha = 0.6) {
  const clean = String(hex || '#070a14').replace('#', '');
  if (clean.length !== 6) return `rgba(7, 10, 20, ${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Renders active subtitle cue onto any Canvas 2D context (live preview OR final exported video).
export function drawSubtitleOnCanvas(ctx, width, height, cues, relTime, config = {}) {
  if (!cues || !cues.length) return;
  const cue = cues.find((c) => relTime >= c.start && relTime <= c.end);
  if (!cue || !cue.text || !cue.text.trim()) return;

  const style = getSubtitleStyle(config.styleId);
  const sizeScale = clamp(Number(config.size) || 1.0, 0.65, 1.65);
  const posPct = clamp(Number(config.position) || 78, 15, 90);
  const textColor = config.textColor || style.defaultText;
  const highlightColor = config.highlightColor || style.defaultHighlight;
  const bgEnabled = config.bgEnabled !== undefined ? Boolean(config.bgEnabled) : style.defaultBg;
  const bgOpacity = clamp(Number(config.bgOpacity ?? 0.6), 0, 0.95);
  const bgFill = hexToRgba('#070a14', bgOpacity);

  const fontSize = Math.round(width * 0.056 * sizeScale);
  const lineHeight = fontSize * 1.32;
  const maxWidth = width * 0.84;

  ctx.save();
  ctx.font = `${style.fontWeight} ${fontSize}px ${style.fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  const rawText = style.uppercase ? cue.text.toUpperCase() : cue.text;
  const parts = rawText.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) {
    ctx.restore();
    return;
  }

  const cueDur = Math.max(0.1, cue.end - cue.start);
  const progress = clamp((relTime - cue.start) / cueDur, 0, 0.999);
  const activeIdx = Math.floor(progress * parts.length);

  const words = parts.map((text, idx) => ({
    text,
    idx,
    isActive: style.karaoke && idx === activeIdx,
    isPast: style.karaoke && idx < activeIdx,
  }));

  const lines = wrapWords(ctx, words, maxWidth);
  const blockH = lines.length * lineHeight;
  const centerY = (posPct / 100) * height;
  let startY = centerY - blockH / 2 + lineHeight / 2;

  // Measure widest line for unified pill card when enabled
  const padX = fontSize * 0.48;
  const padY = fontSize * 0.28;
  const spaceW = ctx.measureText(' ').width;
  const lineWidths = lines.map((line) =>
    line.reduce((acc, w, i) => acc + ctx.measureText(w.text).width + (i > 0 ? spaceW : 0), 0)
  );
  const maxLineW = Math.max(...lineWidths, 0);

  if (bgEnabled && style.pill) {
    drawRoundRect(
      ctx,
      width / 2 - maxLineW / 2 - padX,
      centerY - blockH / 2 - padY,
      maxLineW + padX * 2,
      blockH + padY * 2,
      fontSize * 0.42
    );
    ctx.fillStyle = bgFill;
    ctx.fill();
  }

  for (let l = 0; l < lines.length; l++) {
    const line = lines[l];
    const lineW = lineWidths[l];
    let x = width / 2 - lineW / 2;
    const y = startY + l * lineHeight;

    if (bgEnabled && !style.pill) {
      drawRoundRect(ctx, x - padX * 0.7, y - lineHeight / 2 - 2, lineW + padX * 1.4, lineHeight + 4, fontSize * 0.2);
      ctx.fillStyle = bgFill;
      ctx.fill();
    }

    for (let i = 0; i < line.length; i++) {
      const w = line[i];
      const wordW = ctx.measureText(w.text).width;

      // Active word highlight pill in Viral Podcast / Karaoke styles
      if (w.isActive && style.id === 'viral_podcast') {
        drawRoundRect(ctx, x - 6, y - fontSize * 0.56, wordW + 12, fontSize * 1.12, fontSize * 0.22);
        ctx.fillStyle = highlightColor;
        ctx.fill();
      }

      if (style.strokeWidth > 0 && !(w.isActive && style.id === 'viral_podcast')) {
        ctx.lineWidth = Math.max(2, fontSize * style.strokeWidth);
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.88)';
        ctx.strokeText(w.text, x, y);
      }

      if (w.isActive && style.id === 'viral_podcast') {
        ctx.fillStyle = '#070a14';
      } else if (w.isActive) {
        ctx.fillStyle = highlightColor;
      } else if (style.id === 'karaoke' && w.isPast) {
        ctx.fillStyle = '#ffffff';
      } else {
        ctx.fillStyle = textColor;
      }

      ctx.shadowColor = w.isActive && style.id !== 'viral_podcast' ? 'rgba(0,0,0,0.8)' : 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = 6;
      ctx.fillText(w.text, x, y);
      ctx.shadowBlur = 0;

      x += wordW + spaceW;
    }
  }

  ctx.restore();
}

// Honest local Whisper WASM status probe (never phones home to external APIs!)
export async function checkLocalWhisperAvailability() {
  try {
    const resp = await fetch('./vendor/manifest.json', { cache: 'no-store' });
    if (resp.ok) {
      const m = await resp.json();
      if (m?.whisperWasm) {
        return { available: true, reason: 'Model Whisper lokal terkonfigurasi di vendor/whisper/.' };
      }
    }
  } catch {
    // Ignore
  }
  return {
    available: false,
    reason:
      'Model Whisper WASM (~40–150 MB) belum terpasang lokal di perangkat. Gunakan Editor Subtitle Manual, Impor SRT/VTT, atau Auto-Segmen Berbasis Jeda Suara (100% lokal, tanpa upload audio).',
  };
}
