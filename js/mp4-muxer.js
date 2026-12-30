// Minimal, zero-dependency ISO BMFF MP4 Muxer for WebCodecs (H.264 avc1 + AAC mp4a).
// Produces standards-compliant, fast-playing, seekable MP4 files 100% locally in the browser.

function concatBytes(arrays) {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.byteLength;
  }
  return out;
}

function u8(n) {
  return new Uint8Array([n & 0xff]);
}

function u16(n) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, false);
  return b;
}

function u24(n) {
  return new Uint8Array([(n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
}

function i16(n) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setInt16(0, n, false);
  return b;
}

function fourcc(str) {
  return new Uint8Array([
    str.charCodeAt(0),
    str.charCodeAt(1),
    str.charCodeAt(2),
    str.charCodeAt(3),
  ]);
}

function box(type, ...payloads) {
  const body = concatBytes(payloads);
  return concatBytes([u32(body.byteLength + 8), fourcc(type), body]);
}

function fullBox(type, version, flags, ...payloads) {
  return box(type, u8(version), u24(flags), ...payloads);
}

// Convert Annex-B H.264 byte stream (00 00 01 or 00 00 00 01) into AVCC length-prefixed NALUs
function splitAnnexB(data) {
  const nalus = [];
  let i = 0;
  const len = data.length;
  const findStart = (from) => {
    for (let k = from; k < len - 3; k++) {
      if (data[k] === 0 && data[k + 1] === 0) {
        if (data[k + 2] === 1) return { idx: k, size: 3 };
        if (k < len - 4 && data[k + 2] === 0 && data[k + 3] === 1) return { idx: k, size: 4 };
      }
    }
    return null;
  };
  let cur = findStart(0);
  if (!cur) return null; // Not Annex-B
  while (cur) {
    const start = cur.idx + cur.size;
    const next = findStart(start);
    const end = next ? next.idx : len;
    if (end > start) nalus.push(data.subarray(start, end));
    cur = next;
  }
  return nalus;
}

function buildAvccFromSpsPps(sps, pps) {
  const profile = sps.length > 1 ? sps[1] : 0x42;
  const compat = sps.length > 2 ? sps[2] : 0x00;
  const level = sps.length > 3 ? sps[3] : 0x1f;
  return concatBytes([
    u8(1), // configurationVersion
    u8(profile),
    u8(compat),
    u8(level),
    u8(0xff), // lengthSizeMinusOne = 3 (4-byte NAL length)
    u8(0xe1), // numOfSequenceParameterSets = 1
    u16(sps.byteLength),
    sps,
    u8(1), // numOfPictureParameterSets = 1
    u16(pps.byteLength),
    pps,
  ]);
}

function annexBToAvcc(data) {
  const nalus = splitAnnexB(data);
  if (!nalus) return { avccData: data, sps: null, pps: null };
  let sps = null;
  let pps = null;
  const parts = [];
  for (const nalu of nalus) {
    const nalType = nalu[0] & 0x1f;
    if (nalType === 7) sps = nalu;
    else if (nalType === 8) pps = nalu;
    else if (nalType === 9) continue; // AUD skip
    parts.push(u32(nalu.byteLength), nalu);
  }
  return { avccData: concatBytes(parts), sps, pps };
}

function defaultAacAsc(sampleRate = 44100, channels = 2) {
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  let idx = rates.indexOf(sampleRate);
  if (idx < 0) idx = 4; // 44100 Hz
  const audioObjectType = 2; // AAC-LC
  const byte0 = (audioObjectType << 3) | (idx >> 1);
  const byte1 = ((idx & 1) << 7) | ((channels & 0x0f) << 3);
  return new Uint8Array([byte0, byte1]);
}

function buildEsds(asc) {
  const ascLen = asc.byteLength;
  const decSpecificInfo = concatBytes([u8(0x05), u8(ascLen), asc]);
  const decConfigBody = concatBytes([
    u8(0x40), // objectTypeIndication: MPEG-4 Audio
    u8(0x15), // streamType: AudioStream (5 << 2 | 1)
    u24(0),
    u32(128000),
    u32(128000),
    decSpecificInfo,
  ]);
  const decConfig = concatBytes([u8(0x04), u8(decConfigBody.byteLength), decConfigBody]);
  const slConfig = new Uint8Array([0x06, 0x01, 0x02]);
  const esBody = concatBytes([u16(2), u8(0x00), decConfig, slConfig]);
  return fullBox('esds', 0, 0, u8(0x03), u8(esBody.byteLength), esBody);
}

const IDENTITY_MATRIX = concatBytes([
  u32(0x00010000), u32(0), u32(0),
  u32(0), u32(0x00010000), u32(0),
  u32(0), u32(0), u32(0x40000000),
]);

function buildStts(samples, timescale, fallbackDelta) {
  const entries = [];
  for (let i = 0; i < samples.length; i++) {
    const dur = Math.max(1, Math.round(samples[i].durationSec * timescale) || fallbackDelta);
    if (entries.length && entries[entries.length - 1].delta === dur) {
      entries[entries.length - 1].count++;
    } else {
      entries.push({ count: 1, delta: dur });
    }
  }
  const body = concatBytes([
    u32(entries.length),
    ...entries.map((e) => concatBytes([u32(e.count), u32(e.delta)])),
  ]);
  return fullBox('stts', 0, 0, body);
}

function buildStss(samples) {
  const keys = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].isKey) keys.push(i + 1);
  }
  if (!keys.length) return new Uint8Array(0);
  return fullBox('stss', 0, 0, u32(keys.length), ...keys.map((k) => u32(k)));
}

function buildStsc(count) {
  // Single chunk per sample for simplicity & rock-solid compatibility
  if (count === 0) return fullBox('stsc', 0, 0, u32(0));
  return fullBox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
}

function buildStsz(samples) {
  return fullBox('stsz', 0, 0, u32(0), u32(samples.length), ...samples.map((s) => u32(s.data.byteLength)));
}

function buildStco(offsets) {
  return fullBox('stco', 0, 0, u32(offsets.length), ...offsets.map((o) => u32(o)));
}

export class SimpleMp4Muxer {
  constructor({ width, height, fps = 30, sampleRate = 44100, channels = 2, hasAudio = false }) {
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.videoTimescale = 90000;
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.hasAudio = hasAudio;
    this.videoSamples = [];
    this.audioSamples = [];
    this.avccDescription = null;
    this.audioAsc = null;
  }

  addVideoChunk(bytes, { isKey = false, timestampUs = 0, durationUs = 0, description = null } = {}) {
    let data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (description) {
      this.avccDescription = description instanceof Uint8Array ? description : new Uint8Array(description);
    } else if (!this.avccDescription || (data[0] === 0 && data[1] === 0 && (data[2] === 1 || (data[2] === 0 && data[3] === 1)))) {
      const converted = annexBToAvcc(data);
      if (converted.sps && converted.pps && !this.avccDescription) {
        this.avccDescription = buildAvccFromSpsPps(converted.sps, converted.pps);
      }
      data = converted.avccData;
    }
    const durationSec = durationUs > 0 ? durationUs / 1_000_000 : 1 / this.fps;
    this.videoSamples.push({ data, isKey, timestampUs, durationSec });
  }

  addAudioChunk(bytes, { timestampUs = 0, durationUs = 0, description = null } = {}) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (description && !this.audioAsc) {
      this.audioAsc = description instanceof Uint8Array ? description : new Uint8Array(description);
    }
    const durationSec = durationUs > 0 ? durationUs / 1_000_000 : 1024 / this.sampleRate;
    this.audioSamples.push({ data, isKey: true, timestampUs, durationSec });
  }

  finalize() {
    if (!this.videoSamples.length) {
      throw new Error('Tidak ada frame video yang dirender.');
    }

    const ftyp = box(
      'ftyp',
      fourcc('isom'),
      u32(0x200),
      fourcc('isom'),
      fourcc('iso2'),
      fourcc('avc1'),
      fourcc('mp41')
    );

    const movieTimescale = 1000;
    const videoDurSec = this.videoSamples.reduce((s, x) => s + x.durationSec, 0);
    const videoDurMovie = Math.max(1, Math.round(videoDurSec * movieTimescale));
    const videoDurTrack = Math.max(1, Math.round(videoDurSec * this.videoTimescale));

    const includeAudio = this.hasAudio && this.audioSamples.length > 0;
    const audioDurSec = includeAudio ? this.audioSamples.reduce((s, x) => s + x.durationSec, 0) : 0;
    const audioDurMovie = Math.max(1, Math.round(audioDurSec * movieTimescale));
    const audioDurTrack = Math.max(1, Math.round(audioDurSec * this.sampleRate));
    const totalMovieDur = Math.max(videoDurMovie, audioDurMovie);

    // Interleave sample offsets in mdat (video samples then audio samples)
    const mdatPayloads = [];
    const videoOffsets = [];
    const audioOffsets = [];

    const buildMoov = (vOff, aOff) => {
      const mvhd = fullBox(
        'mvhd', 0, 0,
        u32(0), u32(0),
        u32(movieTimescale),
        u32(totalMovieDur),
        u32(0x00010000), // rate 1.0
        u16(0x0100), // volume 1.0
        new Uint8Array(10),
        IDENTITY_MATRIX,
        new Uint8Array(24),
        u32(includeAudio ? 3 : 2)
      );

      // Video track
      const vTkhd = fullBox(
        'tkhd', 0, 3,
        u32(0), u32(0),
        u32(1), u32(0),
        u32(videoDurMovie),
        new Uint8Array(8),
        i16(0), i16(0), i16(0), u16(0),
        IDENTITY_MATRIX,
        u32(this.width << 16),
        u32(this.height << 16)
      );
      const vMdhd = fullBox(
        'mdhd', 0, 0,
        u32(0), u32(0),
        u32(this.videoTimescale),
        u32(videoDurTrack),
        u16(0x55c4), u16(0)
      );
      const vHdlr = fullBox(
        'hdlr', 0, 0,
        u32(0), fourcc('vide'),
        new Uint8Array(12),
        new TextEncoder().encode('CLIPMOMEN Video\0')
      );
      const avccBox = this.avccDescription ? box('avcC', this.avccDescription) : new Uint8Array(0);
      const avc1 = box(
        'avc1',
        new Uint8Array(6), u16(1),
        u16(0), u16(0), new Uint8Array(12),
        u16(this.width), u16(this.height),
        u32(0x00480000), u32(0x00480000),
        u32(0), u16(1),
        new Uint8Array(32),
        u16(0x0018), i16(-1),
        avccBox
      );
      const vStsd = fullBox('stsd', 0, 0, u32(1), avc1);
      const vStbl = box(
        'stbl',
        vStsd,
        buildStts(this.videoSamples, this.videoTimescale, Math.round(this.videoTimescale / this.fps)),
        buildStss(this.videoSamples),
        buildStsc(this.videoSamples.length),
        buildStsz(this.videoSamples),
        buildStco(vOff)
      );
      const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
      const vMinf = box('minf', fullBox('vmhd', 0, 1, u16(0), new Uint8Array(6)), dinf, vStbl);
      const vTrak = box('trak', vTkhd, box('mdia', vMdhd, vHdlr, vMinf));

      const tracks = [vTrak];

      if (includeAudio) {
        const aTkhd = fullBox(
          'tkhd', 0, 3,
          u32(0), u32(0),
          u32(2), u32(0),
          u32(audioDurMovie),
          new Uint8Array(8),
          i16(0), i16(0), i16(0x0100), u16(0),
          IDENTITY_MATRIX,
          u32(0), u32(0)
        );
        const aMdhd = fullBox(
          'mdhd', 0, 0,
          u32(0), u32(0),
          u32(this.sampleRate),
          u32(audioDurTrack),
          u16(0x55c4), u16(0)
        );
        const aHdlr = fullBox(
          'hdlr', 0, 0,
          u32(0), fourcc('soun'),
          new Uint8Array(12),
          new TextEncoder().encode('CLIPMOMEN Audio\0')
        );
        const asc = this.audioAsc || defaultAacAsc(this.sampleRate, this.channels);
        const mp4a = box(
          'mp4a',
          new Uint8Array(6), u16(1),
          new Uint8Array(8),
          u16(this.channels),
          u16(16),
          u16(0), u16(0),
          u32(this.sampleRate << 16),
          buildEsds(asc)
        );
        const aStsd = fullBox('stsd', 0, 0, u32(1), mp4a);
        const aStbl = box(
          'stbl',
          aStsd,
          buildStts(this.audioSamples, this.sampleRate, 1024),
          buildStsc(this.audioSamples.length),
          buildStsz(this.audioSamples),
          buildStco(aOff)
        );
        const aMinf = box('minf', fullBox('smhd', 0, 0, u16(0), u16(0)), dinf, aStbl);
        tracks.push(box('trak', aTkhd, box('mdia', aMdhd, aHdlr, aMinf)));
      }

      return box('moov', mvhd, ...tracks);
    };

    // First pass to know moov byte length so stco offsets point accurately into mdat!
    const dummyVOff = this.videoSamples.map(() => 0);
    const dummyAOff = this.audioSamples.map(() => 0);
    const moovSize = buildMoov(dummyVOff, dummyAOff).byteLength;
    const mdatHeaderStart = ftyp.byteLength + moovSize;
    let dataOffset = mdatHeaderStart + 8;

    for (const s of this.videoSamples) {
      videoOffsets.push(dataOffset);
      mdatPayloads.push(s.data);
      dataOffset += s.data.byteLength;
    }
    if (includeAudio) {
      for (const s of this.audioSamples) {
        audioOffsets.push(dataOffset);
        mdatPayloads.push(s.data);
        dataOffset += s.data.byteLength;
      }
    }

    const moov = buildMoov(videoOffsets, audioOffsets);
    const mdat = box('mdat', ...mdatPayloads);
    return concatBytes([ftyp, moov, mdat]);
  }
}

