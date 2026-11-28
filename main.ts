// png-squeeze entry: re-encode each screenshot PNG losslessly, as small as possible.
// Written for make.fun competition png-squeeze-01-run-20261127.
// Node standard library only. Reads /input/<id>/image.png (env MAKEFUN_INPUT_DIR),
// writes /output/<id>/image.png (env MAKEFUN_OUTPUT_DIR).
//
// Method, in one paragraph: decode the stored RGBA screenshot to pixels, look at
// what the image actually is (flat colour? grey? fully opaque? one transparent
// key colour?), pick the cheapest PNG colour type that can hold it exactly
// (palette / grey / grey+alpha / RGB / RGB+tRNS / RGBA), filter every row with
// the best of the five PNG filters under two different row heuristics, deflate
// each candidate with a few zlib settings, and keep the smallest whole file.
// Every step is lossless: the decoded pixels of the output equal the input's,
// including the RGB of fully transparent pixels.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Small PNG plumbing (signature, CRC-32, chunk framing)
// ---------------------------------------------------------------------------

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrBytes(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

function assemblePng(width, height, colourType, extraChunks, idatPayload) {
  const parts = [PNG_SIG, chunkBytes('IHDR', ihdrBytes(width, height, colourType))];
  for (const [type, data] of extraChunks) parts.push(chunkBytes(type, data));
  parts.push(chunkBytes('IDAT', idatPayload));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Decoder: any PNG the contest format allows -> { width, height, rgba }
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('bad PNG signature');
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let at = 8;
  while (at + 12 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + at, 8);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const hv = new DataView(bytes.buffer, bytes.byteOffset + at + 8, 13);
      width = hv.getUint32(0);
      height = hv.getUint32(4);
      if (data[8] !== 8) throw new Error('only bit depth 8 is supported');
      colourType = data[9];
      if (data[11] !== 0 || data[12] !== 0) throw new Error('compression/interlace not supported');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (colourType < 0) throw new Error('no IHDR found');
  const ch = CHANNELS[colourType];
  if (ch === undefined) throw new Error('unsupported colour type ' + colourType);
  const rowBytes = width * ch;
  const raw = inflateSync(Buffer.concat(idatParts));
  const samples = new Uint8Array(rowBytes * height);
  const bpp = ch;
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const rowStart = y * (rowBytes + 1) + 1;
    const outStart = y * rowBytes;
    const upStart = outStart - rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const x = raw[rowStart + i];
      const left = i >= bpp ? samples[outStart + i - bpp] : 0;
      const up = y > 0 ? samples[upStart + i] : 0;
      const upLeft = y > 0 && i >= bpp ? samples[upStart + i - bpp] : 0;
      let v;
      if (filter === 0) v = x;
      else if (filter === 1) v = x + left;
      else if (filter === 2) v = x + up;
      else if (filter === 3) v = x + ((left + up) >> 1);
      else if (filter === 4) v = x + paeth(left, up, upLeft);
      else throw new Error('unknown filter ' + filter);
      samples[outStart + i] = v & 0xff;
    }
  }
  // Expand the samples to RGBA, honouring palette and tRNS exactly.
  const rgba = new Uint8Array(width * height * 4);
  const trnsGrey = trns && colourType === 0 ? (trns[0] << 8) | trns[1] : -1;
  const trnsRgb =
    trns && colourType === 2
      ? [((trns[0] << 8) | trns[1]) & 0xff, ((trns[2] << 8) | trns[3]) & 0xff, ((trns[4] << 8) | trns[5]) & 0xff]
      : null;
  for (let px = 0, s = 0, d = 0; px < width * height; px++, d += 4) {
    if (colourType === 0) {
      const g = samples[s++];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === trnsGrey ? 0 : 255;
    } else if (colourType === 2) {
      const r = samples[s++];
      const g = samples[s++];
      const b = samples[s++];
      rgba[d] = r;
      rgba[d + 1] = g;
      rgba[d + 2] = b;
      rgba[d + 3] = trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2] ? 0 : 255;
    } else if (colourType === 3) {
      const idx = samples[s++];
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else if (colourType === 4) {
      const g = samples[s++];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s++];
    } else {
      rgba[d] = samples[s++];
      rgba[d + 1] = samples[s++];
      rgba[d + 2] = samples[s++];
      rgba[d + 3] = samples[s++];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: what reductions are exact for this image?
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const pixelCount = rgba.length >>> 2;
  let allGrey = true;
  let allOpaque = true;
  const counts = new Map();
  let tooManyColours = false;
  for (let d = 0; d < rgba.length; d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || r !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (!tooManyColours) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const seen = counts.get(key);
      if (seen === undefined) {
        if (counts.size === 256) tooManyColours = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, seen + 1);
    }
    }
  }
  const colours = tooManyColours
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        key,
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        count,
      }));
  return { pixelCount, allGrey, allOpaque, colours };
}

// The single transparent key colour, when the image is "opaque or fully
// transparent in exactly one colour, and no opaque pixel uses that colour".
// Returns the packed RGB (or grey value in the low byte) or null.
function transparentKeyOf(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Candidate forms: { colourType, channels, samples, extraChunks }
// ---------------------------------------------------------------------------

function stripChannels(rgba, mode) {
  // mode 'grey' -> 1 byte/px, 'greyAlpha' -> 2, 'rgb' -> 3
  const ch = mode === 'grey' ? 1 : mode === 'greyAlpha' ? 2 : 3;
  const out = new Uint8Array((rgba.length >>> 2) * ch);
  for (let d = 0, s = 0; d < rgba.length; d += 4, s += ch) {
    out[s] = rgba[d];
    if (mode === 'greyAlpha') out[s + 1] = rgba[d + 3];
    else if (mode === 'rgb') {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function u16be(v) {
  return Uint8Array.of((v >>> 8) & 0xff, v & 0xff);
}

function paletteForm(rgba, colours, order) {
  // Non-opaque entries go first so the tRNS chunk stays short (it only covers
  // a prefix of the palette). Within each group, order by the chosen key.
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const xT = x.a === 255 ? 1 : 0;
    const yT = y.a === 255 ? 1 : 0;
    if (xT !== yT) return xT - yT;
    if (xT === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const indexOf = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = -1;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i;
  });
  const extra = [['PLTE', plte]];
  if (lastTransparent >= 0) {
    extra.push(['tRNS', Uint8Array.from(entries.slice(0, lastTransparent + 1), (c) => c.a)]);
  }
  const indices = new Uint8Array(rgba.length >>> 2);
  for (let px = 0, d = 0; px < indices.length; px++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[px] = indexOf.get(key);
  }
  return { colourType: 3, channels: 1, samples: indices, extra };
}

function candidateForms(rgba, info) {
  const forms = [];
  const key = transparentKeyOf(rgba, info.allGrey);
  if (info.colours && !info.allGrey) {
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    forms.push(paletteForm(rgba, info.colours, 'frequency'));
  }
  if (info.allGrey) {
    if (info.allOpaque) {
      forms.push({ colourType: 0, channels: 1, samples: stripChannels(rgba, 'grey'), extra: [] });
    } else if (key !== null) {
      const trns = new Uint8Array(2);
      trns.set(u16be(key), 0);
      forms.push({ colourType: 0, channels: 1, samples: stripChannels(rgba, 'grey'), extra: [['tRNS', trns]] });
    } else {
      forms.push({ colourType: 4, channels: 2, samples: stripChannels(rgba, 'greyAlpha'), extra: [] });
    }
  } else if (info.allOpaque) {
    forms.push({ colourType: 2, channels: 3, samples: stripChannels(rgba, 'rgb'), extra: [] });
  } else if (key !== null) {
    const trns = new Uint8Array(6);
    trns.set(u16be((key >>> 16) & 0xff), 0);
    trns.set(u16be((key >>> 8) & 0xff), 2);
    trns.set(u16be(key & 0xff), 4);
    forms.push({ colourType: 2, channels: 3, samples: stripChannels(rgba, 'rgb'), extra: [['tRNS', trns]] });
  }
  // The unreduced RGBA form is exact too, but every reduced form above holds
  // the same pixels in fewer bytes per pixel, so RGBA is only needed when no
  // reduction applied (real alpha, many colours, no key colour).
  if (forms.length === 0) {
    forms.push({ colourType: 6, channels: 4, samples: rgba, extra: [] });
  }
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: build three filtered streams in one pass over the rows.
//   A: per row, the filter with the smallest sum of |signed filtered bytes|
//   B: per row, the filter with the most zero bytes (ties -> smallest A score)
//   C: Paeth on every row
// ---------------------------------------------------------------------------

function filteredStreams(samples, width, height, channels) {
  const rowBytes = width * channels;
  const bpp = channels;
  const stride = rowBytes + 1;
  const rawA = new Uint8Array(stride * height);
  const rawB = new Uint8Array(stride * height);
  const rawC = new Uint8Array(stride * height);
  const cand = [];
  for (let f = 0; f < 5; f++) cand.push(new Uint8Array(rowBytes));
  const scoreMsad = new Float64Array(5);
  const scoreZeros = new Int32Array(5);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    const upStart = rowStart - rowBytes;
    for (let f = 0; f < 5; f++) {
      scoreMsad[f] = 0;
      scoreZeros[f] = 0;
    }
    for (let i = 0; i < rowBytes; i++) {
      const x = samples[rowStart + i];
      const left = i >= bpp ? samples[rowStart + i - bpp] : 0;
      const up = y > 0 ? samples[upStart + i] : 0;
      const upLeft = y > 0 && i >= bpp ? samples[upStart + i - bpp] : 0;
      const vals = [
        x,
        (x - left) & 0xff,
        (x - up) & 0xff,
        (x - ((left + up) >> 1)) & 0xff,
        (x - paeth(left, up, upLeft)) & 0xff,
      ];
      for (let f = 0; f < 5; f++) {
        const v = vals[f];
        cand[f][i] = v;
        scoreMsad[f] += v >= 128 ? 256 - v : v;
        if (v === 0) scoreZeros[f]++;
      }
    }
    let bestA = 0;
    for (let f = 1; f < 5; f++) if (scoreMsad[f] < scoreMsad[bestA]) bestA = f;
    let bestB = 0;
    for (let f = 1; f < 5; f++) {
      if (scoreZeros[f] > scoreZeros[bestB] || (scoreZeros[f] === scoreZeros[bestB] && scoreMsad[f] < scoreMsad[bestB])) bestB = f;
    }
    const outAt = y * stride;
    rawA[outAt] = bestA;
    rawA.set(cand[bestA], outAt + 1);
    rawB[outAt] = bestB;
    rawB.set(cand[bestB], outAt + 1);
    rawC[outAt] = 4;
    rawC.set(cand[4], outAt + 1);
  }
  return [rawA, rawB, rawC];
}

// ---------------------------------------------------------------------------
// One image: try every form x filtered stream x zlib setting, keep smallest.
// ---------------------------------------------------------------------------

const ZLIB_TRIALS = [
  { level: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, strategy: constants.Z_FILTERED },
  { level: 9, strategy: constants.Z_DEFAULT_STRATEGY, memLevel: 9 },
];

function squeeze(image) {
  const { width, height, rgba } = image;
  const info = analyse(rgba);
  let best = null;
  for (const form of candidateForms(rgba, info)) {
    // A reduced form with a bigger sample stream can only win through its
    // extra chunks being negative, which never happens: skip RGBA when a
    // smaller-channel form exists and produced the same pixel count.
    const streams = filteredStreams(form.samples, width, height, form.channels);
    for (const raw of streams) {
      for (const trial of ZLIB_TRIALS) {
        const packed = deflateSync(raw, trial);
        const total = packed.length + form.extra.reduce((n, [, d]) => n + 12 + d.length, 0);
        if (!best || total < best.total) best = { total, packed, form };
      }
    }
  }
  return assemblePng(width, height, best.form.colourType, best.form.extra, best.packed);
}

// ---------------------------------------------------------------------------
// Main: every instance directory under the input dir, in sorted order.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const out = squeeze(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
