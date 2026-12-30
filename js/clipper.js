// Pure, deterministic Smart Moment Detector scoring & Auto Clip Engine.
// Used identically inside Web Worker (analysis-worker.js) and main-thread fallback.

export const CATEGORIES = [
  { id: 'lucu', label: 'Lucu', color: '#facc15', emoji: '😄' },
  { id: 'mengejutkan', label: 'Mengejutkan', color: '#fb7185', emoji: '⚡' },
  { id: 'emosional', label: 'Emosional', color: '#f472b6', emoji: '💜' },
  { id: 'inspiratif', label: 'Inspiratif', color: '#38bdf8', emoji: '✨' },
  { id: 'informatif', label: 'Informatif', color: '#4ade80', emoji: '💡' },
  { id: 'reaksi', label: 'Reaksi Menarik', color: '#a855f7', emoji: '🔥' },
];

export const CATEGORY_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.id, c]));

// Indonesian + general bilingual keyword banks for optional local transcript analysis
const KEYWORD_BANKS = {
  lucu: [
    'lucu', 'ngakak', 'ketawa', 'kocak', 'gokil', 'haha', 'wkwk', 'receh',
    'jokes', 'komedi', 'parah banget', 'aneh banget', 'funny', 'laugh', 'bikin ketawa',
    'salah tingkah', 'baper', 'nyesel', 'konyol', 'gemes',
  ],
  mengejutkan: [
    'ternyata', 'serius', 'kaget', 'astaga', 'ya ampun', 'gila', 'plot twist',
    'tidak sangka', 'gak nyangka', 'parah', 'shock', 'wow', 'omg', 'waduh',
    'hah', 'masa sih', 'rahasia', 'beneran', 'tiba-tiba', 'breaking',
  ],
  emosional: [
    'nangis', 'sedih', 'haru', 'terharu', 'rindu', 'kangen', 'sayang', 'cinta',
    'maaf', 'kehilangan', 'ibu', 'ayah', 'orang tua', 'keluarga', 'sakit hati',
    'berat banget', 'bangga', 'bersyukur', 'ikhlas', 'tulus', 'peluk',
  ],
  inspiratif: [
    'sukses', 'berhasil', 'mimpi', 'jangan menyerah', 'semangat', 'konsisten',
    'proses', 'pelajaran', 'bangkit', 'motivasi', 'percaya diri', 'tujuan',
    'masa depan', 'kerja keras', 'disiplin', 'perubahan', 'fokus', 'kunci',
  ],
  informatif: [
    'tips', 'cara', 'rahasia', 'fakta', 'langkah', 'pertama', 'kedua', 'ketiga',
    'penting', 'strategi', 'metode', 'contoh', 'karena', 'solusi', 'hasilnya',
    'tutorial', 'panduan', 'sebenarnya', 'alasannya', 'beda', 'kesimpulan',
  ],
  reaksi: [
    'lihat ini', 'gokil banget', 'keren', 'mantap', 'anjay', 'gilaa', 'bagus banget',
    'luar biasa', 'gagal', 'menang', 'reaksi', 'coba', 'langsung', 'wah', 'buset',
    'epic', 'detik-detik', 'momen',
  ],
};

function parseTimestamp(str) {
  // Supports HH:MM:SS,mmm | HH:MM:SS.mmm | MM:SS.mmm | MM:SS
  const clean = String(str).trim().replace(',', '.');
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

export function parseTranscript(rawText, totalDuration = 0) {
  const text = String(rawText || '').trim();
  if (!text) return [];

  // Detect SRT / VTT cue blocks
  const blocks = text.replace(/\r\n/g, '\n').replace(/^WEBVTT[^\n]*\n+/i, '').split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const tsIdx = lines.findIndex((l) => l.includes('-->'));
    if (tsIdx >= 0) {
      const [sRaw, eRaw] = lines[tsIdx].split('-->');
      const start = parseTimestamp(sRaw.trim());
      const end = parseTimestamp(eRaw.trim().split(/\s+/)[0]);
      const body = lines.slice(tsIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
      if (body && end > start) {
        cues.push({ start, end, text: body });
      }
    }
  }
  if (cues.length > 0) return cues;

  // Fallback: plain text split into sentences mapped proportionally over video duration
  const sentences = text
    .replace(/\r\n/g, ' ')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
  if (!sentences.length) return [];

  const dur = totalDuration > 0 ? totalDuration : sentences.length * 4;
  const totalChars = sentences.reduce((acc, s) => acc + Math.max(8, s.length), 0);
  let cursor = 0;
  return sentences.map((s) => {
    const share = (Math.max(8, s.length) / totalChars) * dur;
    const start = cursor;
    const end = Math.min(dur, cursor + share);
    cursor = end;
    return { start, end, text: s };
  });
}

function normalizeArray(arr) {
  if (!arr.length) return [];
  let max = 0;
  let min = Infinity;
  for (const v of arr) {
    if (v > max) max = v;
    if (v < min) min = v;
  }
  const span = max - min;
  if (span < 1e-6) return arr.map(() => (max > 0 ? 0.5 : 0));
  return arr.map((v) => (v - min) / span);
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

function scoreTranscriptWindow(cues, start, end) {
  if (!cues || !cues.length) {
    return { score: 0, categoryHits: {}, cueCount: 0, textSnippet: '' };
  }
  const overlapping = cues.filter((c) => c.end > start && c.start < end);
  if (!overlapping.length) {
    return { score: 0, categoryHits: {}, cueCount: 0, textSnippet: '' };
  }
  const combined = overlapping.map((c) => c.text).join(' ');
  const lower = combined.toLowerCase();
  const categoryHits = {};
  let totalHits = 0;

  for (const [cat, words] of Object.entries(KEYWORD_BANKS)) {
    let hits = 0;
    for (const w of words) {
      if (lower.includes(w)) hits++;
    }
    categoryHits[cat] = hits;
    totalHits += hits;
  }

  const exclamations = (combined.match(/[!]/g) || []).length;
  const questions = (combined.match(/[?]/g) || []).length;
  const wordsCount = combined.split(/\s+/).filter(Boolean).length;
  const dur = Math.max(1, end - start);
  const wordsPerSec = wordsCount / dur;
  // Optimal Indonesian conversational pacing ~2.0 - 4.0 words/sec
  const pacingBonus = wordsPerSec >= 1.8 && wordsPerSec <= 4.5 ? 0.25 : wordsPerSec > 0.8 ? 0.12 : 0;

  const raw = Math.min(1, totalHits * 0.22 + exclamations * 0.16 + questions * 0.1 + pacingBonus);
  return {
    score: raw,
    categoryHits,
    cueCount: overlapping.length,
    textSnippet: combined.slice(0, 140),
  };
}

function classifyMoment(features, textResult) {
  // Choose top category using transparent explainable rules
  const scores = {
    lucu: 0.1,
    mengejutkan: 0.1,
    emosional: 0.1,
    inspiratif: 0.1,
    informatif: 0.1,
    reaksi: 0.1,
  };

  // Text keyword signal
  for (const [cat, hits] of Object.entries(textResult.categoryHits || {})) {
    if (scores[cat] !== undefined) scores[cat] += hits * 0.55;
  }

  // Audio + Visual heuristic signal mapping
  if (features.jump > 0.65) scores.mengejutkan += 0.6;
  if (features.jump > 0.45 && features.motion > 0.5) scores.reaksi += 0.55;
  if (features.peak > 0.72 && features.tempoVar > 0.55) scores.lucu += 0.42;
  if (features.sceneCut > 0.55 && features.motion > 0.45) scores.reaksi += 0.35;
  if (features.energy > 0.4 && features.energy < 0.78 && features.tempoVar < 0.42 && features.jump < 0.4) {
    scores.informatif += 0.42;
  }
  if (features.energy > 0.35 && features.energy < 0.75 && features.motion < 0.4 && features.silenceBefore) {
    scores.emosional += 0.38;
  }
  if (features.energy > 0.52 && features.tempoVar >= 0.35 && features.tempoVar <= 0.68 && !features.silenceHeavy) {
    scores.inspiratif += 0.34;
  }
  if (features.hasFace && features.energy > 0.5) {
    scores.emosional += 0.15;
    scores.reaksi += 0.15;
  }

  let bestCat = 'informatif';
  let bestVal = -1;
  for (const [cat, val] of Object.entries(scores)) {
    if (val > bestVal) {
      bestVal = val;
      bestCat = cat;
    }
  }
  return bestCat;
}

export function detectSilenceRanges(rmsBins, binDuration, thresholdRatio = 0.24) {
  if (!rmsBins.length) return [];
  const p70 = percentile(rmsBins, 0.7);
  const threshold = Math.max(0.012, p70 * thresholdRatio);
  const ranges = [];
  let start = null;

  for (let i = 0; i < rmsBins.length; i++) {
    const quiet = rmsBins[i] <= threshold;
    if (quiet && start === null) {
      start = i * binDuration;
    } else if (!quiet && start !== null) {
      const end = i * binDuration;
      if (end - start >= 0.25) ranges.push({ start, end, mid: (start + end) / 2 });
      start = null;
    }
  }
  if (start !== null) {
    const end = rmsBins.length * binDuration;
    if (end - start >= 0.25) ranges.push({ start, end, mid: (start + end) / 2 });
  }
  return ranges;
}

function snapToBoundary(targetTime, direction, silences, cues, videoDuration, maxShift = 4.0) {
  let best = targetTime;
  let bestDist = maxShift + 0.001;

  // Prefer sentence boundaries from transcript if available
  if (cues && cues.length) {
    for (const cue of cues) {
      const cand = direction === 'start' ? cue.start : cue.end;
      const dist = Math.abs(cand - targetTime);
      if (dist <= maxShift && dist < bestDist) {
        best = cand;
        bestDist = dist;
      }
    }
    if (bestDist <= maxShift) {
      return Math.max(0, Math.min(videoDuration, best));
    }
  }

  // Otherwise snap to nearest detected silence valley so we don't cut mid-sentence
  for (const s of silences) {
    const cand = direction === 'start' ? s.end - 0.15 : s.start + 0.25;
    const dist = Math.abs(cand - targetTime);
    if (dist <= maxShift && dist < bestDist) {
      best = cand;
      bestDist = dist;
    }
  }
  return Math.max(0, Math.min(videoDuration, best));
}

export function selectAutoClips(payload) {
  const {
    duration,
    audioBins = [], // [{ t, rms, peak, zcr }]
    binDuration = 0.5,
    visualSamples = [], // [{ t, diff, sceneCut, brightness, faceCount }]
    transcriptCues = [],
    clipCount = 5,
    clipDuration = 30,
  } = payload;

  const safeDur = Math.max(1, Number(duration) || 1);
  const effClipDur = Math.min(safeDur, Math.max(5, Number(clipDuration) || 30));
  const maxPossible = Math.max(1, Math.floor(safeDur / Math.max(5, effClipDur * 0.65)));
  const targetCount = Math.min(Number(clipCount) || 5, maxPossible);

  const hasAudio = audioBins.length > 0;
  const hasVisual = visualSamples.length > 0;
  const hasText = transcriptCues.length > 0;

  // Build unified timeline bins matching audio bins (or 0.5s grid if audio unavailable)
  const step = hasAudio ? binDuration : 0.5;
  const totalBins = Math.max(1, Math.ceil(safeDur / step));

  const rawRms = [];
  const rawPeak = [];
  const rawZcr = [];
  const rawMotion = [];
  const rawCut = [];
  const rawFace = [];

  for (let i = 0; i < totalBins; i++) {
    const t = i * step + step * 0.5;
    if (hasAudio) {
      const aIdx = Math.min(audioBins.length - 1, Math.floor((t / safeDur) * audioBins.length));
      rawRms.push(audioBins[aIdx]?.rms || 0);
      rawPeak.push(audioBins[aIdx]?.peak || 0);
      rawZcr.push(audioBins[aIdx]?.zcr || 0);
    } else {
      rawRms.push(0);
      rawPeak.push(0);
      rawZcr.push(0);
    }

    if (hasVisual) {
      // Find nearest visual sample
      let nearest = visualSamples[0];
      let minD = Math.abs(nearest.t - t);
      for (let j = 1; j < visualSamples.length; j++) {
        const d = Math.abs(visualSamples[j].t - t);
        if (d < minD) {
          minD = d;
          nearest = visualSamples[j];
        }
      }
      rawMotion.push(nearest?.diff || 0);
      rawCut.push(nearest?.sceneCut || 0);
      rawFace.push(nearest?.faceCount || 0);
    } else {
      rawMotion.push(0);
      rawCut.push(0);
      rawFace.push(0);
    }
  }

  const normRms = hasAudio ? normalizeArray(rawRms) : rawRms;
  const normPeak = hasAudio ? normalizeArray(rawPeak) : rawPeak;
  const normZcr = hasAudio ? normalizeArray(rawZcr) : rawZcr;
  const normMotion = hasVisual ? normalizeArray(rawMotion) : rawMotion;
  const normCut = hasVisual ? normalizeArray(rawCut) : rawCut;

  // Intensity jump (sudden rise vs preceding 2-second average)
  const lookback = Math.max(1, Math.round(2.0 / step));
  const jumps = rawRms.map((val, i) => {
    if (!hasAudio || i === 0) return 0;
    const start = Math.max(0, i - lookback);
    let sum = 0;
    for (let k = start; k < i; k++) sum += rawRms[k];
    const prevAvg = sum / (i - start);
    return Math.max(0, val - prevAvg);
  });
  const normJump = hasAudio ? normalizeArray(jumps) : jumps;

  // Tempo / cadence variance across local 4-bin neighborhood
  const tempoVarRaw = normZcr.map((z, i) => {
    const lo = Math.max(0, i - 2);
    const hi = Math.min(normZcr.length - 1, i + 2);
    let sum = 0;
    let cnt = 0;
    for (let k = lo; k <= hi; k++) {
      sum += normZcr[k];
      cnt++;
    }
    const mean = sum / Math.max(1, cnt);
    let variance = 0;
    for (let k = lo; k <= hi; k++) variance += (normZcr[k] - mean) ** 2;
    return Math.sqrt(variance / Math.max(1, cnt)) * 0.7 + z * 0.3;
  });
  const normTempo = hasAudio ? normalizeArray(tempoVarRaw) : tempoVarRaw;

  const silences = hasAudio ? detectSilenceRanges(rawRms, step) : [];

  // Weighted fusion adapting honestly to which signals are actually available
  let wAudio = hasAudio ? 0.48 : 0;
  let wVisual = hasVisual ? 0.34 : 0;
  let wText = hasText ? 0.18 : 0;
  const wSum = wAudio + wVisual + wText;
  if (wSum > 0) {
    wAudio /= wSum;
    wVisual /= wSum;
    wText /= wSum;
  }

  const timeline = [];
  for (let i = 0; i < totalBins; i++) {
    const t = Math.min(safeDur, i * step);
    const audioScore = hasAudio
      ? normRms[i] * 0.32 + normPeak[i] * 0.24 + normJump[i] * 0.28 + normTempo[i] * 0.16
      : 0;
    const visualScore = hasVisual
      ? normMotion[i] * 0.52 + normCut[i] * 0.33 + (rawFace[i] > 0 ? 0.15 : 0)
      : 0;
    const textInfo = hasText ? scoreTranscriptWindow(transcriptCues, t - 2, t + 4) : { score: 0 };

    const combined = wSum > 0
      ? audioScore * wAudio + visualScore * wVisual + textInfo.score * wText
      : 0.4;

    timeline.push({
      t,
      score: combined,
      audio: audioScore,
      visual: visualScore,
      tempo: normTempo[i] || 0,
      text: textInfo.score,
      jump: normJump[i] || 0,
      peak: normPeak[i] || 0,
      motion: normMotion[i] || 0,
      sceneCut: normCut[i] || 0,
      energy: normRms[i] || 0,
      hasFace: rawFace[i] > 0,
    });
  }

  // Smooth timeline lightly with a 3-bin kernel so peaks represent moments, not single glitches
  const smoothed = timeline.map((pt, i) => {
    const prev = timeline[Math.max(0, i - 1)].score;
    const next = timeline[Math.min(timeline.length - 1, i + 1)].score;
    return { ...pt, smooth: prev * 0.25 + pt.score * 0.5 + next * 0.25 };
  });

  // Sort candidate peak timestamps descending
  const candidates = [...smoothed].sort((a, b) => b.smooth - a.smooth);
  const selected = [];
  const minOverlapRatio = 0.25;

  for (const peak of candidates) {
    if (selected.length >= targetCount) break;

    // Anchor with natural pre-roll (~32% before peak) & post-roll
    const preRoll = effClipDur * 0.32;
    let start = Math.max(0, peak.t - preRoll);
    let end = start + effClipDur;
    if (end > safeDur) {
      end = safeDur;
      start = Math.max(0, end - effClipDur);
    }

    // Snap boundaries to silence or sentence endings to avoid awkward mid-sentence cuts
    start = snapToBoundary(start, 'start', silences, transcriptCues, safeDur, 3.5);
    end = snapToBoundary(end, 'end', silences, transcriptCues, safeDur, 3.5);
    if (end - start < Math.min(8, safeDur)) {
      end = Math.min(safeDur, start + effClipDur);
    }
    if (end - start > effClipDur * 1.25) {
      end = Math.min(safeDur, start + effClipDur);
    }

    // Prevent repeating the same moment
    const overlapsExisting = selected.some((existing) => {
      const ovStart = Math.max(existing.start, start);
      const ovEnd = Math.min(existing.end, end);
      const ovLen = Math.max(0, ovEnd - ovStart);
      const minLen = Math.min(existing.end - existing.start, end - start);
      return ovLen > minLen * minOverlapRatio;
    });
    if (overlapsExisting) continue;

    // Gather window summary metrics
    const winBins = smoothed.filter((p) => p.t >= start && p.t <= end);
    const avg = (fn) => (winBins.length ? winBins.reduce((s, x) => s + fn(x), 0) / winBins.length : 0);
    const maxOf = (fn) => (winBins.length ? Math.max(...winBins.map(fn)) : 0);

    const avgAudio = avg((x) => x.audio);
    const avgVisual = avg((x) => x.visual);
    const avgTempo = avg((x) => x.tempo);
    const peakJump = maxOf((x) => x.jump);
    const silenceBefore = silences.some((s) => s.end >= peak.t - 4 && s.end <= peak.t);
    const silenceLen = silences.reduce((acc, s) => {
      const ov = Math.max(0, Math.min(end, s.end) - Math.max(start, s.start));
      return acc + ov;
    }, 0);
    const silenceHeavy = silenceLen > (end - start) * 0.45;

    const textResult = scoreTranscriptWindow(transcriptCues, start, end);
    const features = {
      energy: avg((x) => x.energy),
      peak: maxOf((x) => x.peak),
      jump: peakJump,
      tempoVar: avgTempo,
      motion: avg((x) => x.motion),
      sceneCut: maxOf((x) => x.sceneCut),
      hasFace: winBins.some((x) => x.hasFace),
      silenceBefore,
      silenceHeavy,
    };

    const categoryId = classifyMoment(features, textResult);
    const category = CATEGORY_MAP[categoryId] || CATEGORY_MAP.informatif;

    // Honest heuristic score scaled to 35..97 range (never 100%, never guaranteed viral)
    const rawScore = (peak.smooth * 0.55 + avg((x) => x.smooth) * 0.45);
    const score = Math.round(Math.min(97, Math.max(32, 32 + rawScore * 64)));

    // Build human-readable Indonesian explanation tags
    const reasons = [];
    if (peakJump > 0.55) reasons.push('Lonjakan intensitas suara');
    else if (avgAudio > 0.52) reasons.push('Energi audio kuat');
    if (avgVisual > 0.48) reasons.push('Perubahan visual dinamis');
    if (features.sceneCut > 0.6) reasons.push('Pergantian adegan jelas');
    if (features.hasFace) reasons.push('Wajah terdeteksi lokal');
    if (textResult.cueCount > 0 && textResult.score > 0.25) reasons.push('Kata kunci transkrip cocok');
    if (silenceBefore) reasons.push('Diawali jeda natural');
    if (!reasons.length) reasons.push('Segmen paling stabil & aktif');

    // Slice subtitle cues inside this clip range (shifted relative to clip start = 0)
    const clipSubtitles = transcriptCues
      .filter((c) => c.end > start && c.start < end)
      .map((c, idx) => ({
        id: `sub_${selected.length + 1}_${idx}`,
        start: Number(Math.max(0, c.start - start).toFixed(2)),
        end: Number(Math.min(end - start, c.end - start).toFixed(2)),
        text: c.text,
      }));

    selected.push({
      id: `clip_${Date.now().toString(36)}_${selected.length + 1}`,
      rank: 0,
      title: `${category.label} #${selected.length + 1}`,
      categoryId,
      categoryLabel: category.label,
      categoryColor: category.color,
      score,
      start: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      peakTime: Number(peak.t.toFixed(2)),
      duration: Number((end - start).toFixed(2)),
      signals: {
        audio: Math.round(avgAudio * 100),
        visual: Math.round(avgVisual * 100),
        tempo: Math.round(avgTempo * 100),
        text: Math.round(textResult.score * 100),
      },
      reasons,
      snippet: textResult.textSnippet || '',
      cropX: 0.5, // horizontal center 0..1
      cropZoom: 1.0,
      subtitles: clipSubtitles,
      subtitleStyle: null, // inherits global default unless customized
    });
  }

  // Fallback if video is very short so selected is never empty
  if (!selected.length) {
    selected.push({
      id: `clip_${Date.now().toString(36)}_1`,
      rank: 1,
      title: 'Momen Utama #1',
      categoryId: 'informatif',
      categoryLabel: 'Informatif',
      categoryColor: '#4ade80',
      score: 60,
      start: 0,
      end: Number(Math.min(safeDur, effClipDur).toFixed(2)),
      peakTime: Number((Math.min(safeDur, effClipDur) / 2).toFixed(2)),
      duration: Number(Math.min(safeDur, effClipDur).toFixed(2)),
      signals: { audio: hasAudio ? 50 : 0, visual: hasVisual ? 50 : 0, tempo: 0, text: 0 },
      reasons: ['Video pendek — diambil segmen penuh'],
      snippet: '',
      cropX: 0.5,
      cropZoom: 1.0,
      subtitles: transcriptCues.map((c, idx) => ({
        id: `sub_1_${idx}`,
        start: Number(Math.max(0, c.start).toFixed(2)),
        end: Number(Math.min(effClipDur, c.end).toFixed(2)),
        text: c.text,
      })),
      subtitleStyle: null,
    });
  }

  // Sort strictly descending by score
  selected.sort((a, b) => b.score - a.score);
  selected.forEach((c, idx) => {
    c.rank = idx + 1;
    c.title = `${c.categoryLabel} #${idx + 1}`;
  });

  return {
    clips: selected,
    timeline: smoothed.map((p) => ({ t: p.t, s: Number(p.smooth.toFixed(3)), a: Number(p.audio.toFixed(3)), v: Number(p.visual.toFixed(3)) })),
    silences,
    modeSummary: {
      hasAudio,
      hasVisual,
      hasText,
      label: [
        hasAudio ? 'Audio' : null,
        hasVisual ? 'Visual' : null,
        hasText ? 'Transkrip' : null,
      ].filter(Boolean).join(' + ') || 'Segmentasi Dasar',
    },
    meta: {
      requestedCount: Number(clipCount) || 5,
      producedCount: selected.length,
      targetDuration: effClipDur,
      adaptedShortVideo: selected.length < (Number(clipCount) || 5),
    },
  };
}
