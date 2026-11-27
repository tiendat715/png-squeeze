// png-squeeze: lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Reads every <input>/<id>/image.png, analyses its pixels, picks the
// smallest legal PNG representation for that image (palette, grey,
// grey+alpha, RGB, RGB with a tRNS key, or RGBA), filters its rows and
// deflates the result. The output decodes pixel-for-pixel to the input,
// including the colour stored in fully transparent pixels.
//
// Contract (program/v1): MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR select
// the input and output roots (defaults /input and /output); each answer
// is written to <output>/<id>/image.png. Deterministic: no clock, no
// randomness, every tie is broken by a fixed rule.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- PNG in

const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const CHANNELS_OF: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Undo one row's filter in place. `row` starts at the row's first sample
// inside `raw`; `prev` is the already-reconstructed row above (or null).
function unfilterRow(
  type: number,
  raw: Uint8Array,
  rowStart: number,
  stride: number,
  bpp: number,
  prevStart: number,
): void {
  if (type === 0) return;
  for (let i = 0; i < stride; i++) {
    const at = rowStart + i;
    const left = i >= bpp ? raw[at - bpp] : 0;
    const up = prevStart >= 0 ? raw[prevStart + i] : 0;
    const upLeft = prevStart >= 0 && i >= bpp ? raw[prevStart + i - bpp] : 0;
    let add = 0;
    if (type === 1) add = left;
    else if (type === 2) add = up;
    else if (type === 3) add = (left + up) >> 1;
    else if (type === 4) add = paethPredictor(left, up, upLeft);
    else throw new Error(`unknown filter type ${type}`);
    raw[at] = (raw[at] + add) & 0xff;
  }
}

// Parse a PNG of any accepted colour type into a plain RGBA buffer.
// The contest inputs are stored type-6 files, but the reader handles
// filtered rows, palettes and tRNS so it never leans on that promise.
function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80) {
    throw new Error('not a PNG file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let at = 8;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const dataStart = at + 8;
    if (type === 'IHDR') {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      if (bytes[dataStart + 8] !== 8) throw new Error('bit depth is not 8');
      colourType = bytes[dataStart + 9];
      if (bytes[dataStart + 12] !== 0) throw new Error('interlaced input');
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataStart + len);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataStart + len);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const channels = CHANNELS_OF[colourType];
  if (!channels || width === 0) throw new Error(`unsupported colour type ${colourType}`);
  let compressedLength = 0;
  for (const part of idatParts) compressedLength += part.length;
  const compressed = new Uint8Array(compressedLength);
  let fill = 0;
  for (const part of idatParts) {
    compressed.set(part, fill);
    fill += part.length;
  }
  const raw = new Uint8Array(inflateSync(compressed));
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1) + 1;
    const prevStart = y === 0 ? -1 : (y - 1) * (stride + 1) + 1;
    unfilterRow(raw[y * (stride + 1)], raw, rowStart, stride, channels, prevStart);
  }
  // Expand the unfiltered samples to RGBA, applying PLTE / tRNS.
  const rgba = new Uint8Array(width * height * 4);
  let trnsGrey = -1;
  let trnsR = -1;
  let trnsG = -1;
  let trnsB = -1;
  if (trns !== null && colourType === 0 && trns.length >= 2) {
    trnsGrey = (trns[0] << 8) | trns[1];
  }
  if (trns !== null && colourType === 2 && trns.length >= 6) {
    trnsR = (trns[0] << 8) | trns[1];
    trnsG = (trns[2] << 8) | trns[3];
    trnsB = (trns[4] << 8) | trns[5];
  }
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1) + 1;
    let dst = y * width * 4;
    for (let x = 0; x < width; x++, dst += 4) {
      const s = srcRow + x * channels;
      if (colourType === 6) {
        rgba[dst] = raw[s];
        rgba[dst + 1] = raw[s + 1];
        rgba[dst + 2] = raw[s + 2];
        rgba[dst + 3] = raw[s + 3];
      } else if (colourType === 2) {
        rgba[dst] = raw[s];
        rgba[dst + 1] = raw[s + 1];
        rgba[dst + 2] = raw[s + 2];
        rgba[dst + 3] =
          raw[s] === trnsR && raw[s + 1] === trnsG && raw[s + 2] === trnsB ? 0 : 255;
      } else if (colourType === 0) {
        const g = raw[s];
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = g === trnsGrey ? 0 : 255;
      } else if (colourType === 4) {
        rgba[dst] = raw[s];
        rgba[dst + 1] = raw[s];
        rgba[dst + 2] = raw[s];
        rgba[dst + 3] = raw[s + 1];
      } else {
        // Colour type 3: one palette index a pixel.
        const idx = raw[s];
        if (palette === null || idx * 3 + 2 >= palette.length) {
          throw new Error('palette index out of range');
        }
        rgba[dst] = palette[idx * 3];
        rgba[dst + 1] = palette[idx * 3 + 1];
        rgba[dst + 2] = palette[idx * 3 + 2];
        rgba[dst + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------- analysis

interface Analysis {
  opaque: boolean;
  grey: boolean;
  // Non-null when the image holds at most 256 distinct RGBA colours:
  // the colour words (r | g<<8 | b<<16 | a<<24) with their counts.
  colourCounts: Map<number, number> | null;
  // The single RGBA word every non-opaque pixel has, when all of them
  // are fully transparent and share it; -1 otherwise.
  transparentWord: number;
  transparentCount: number;
}

function analyse(rgba: Uint8Array): Analysis {
  const counts = new Map<number, number>();
  let overflow = false;
  let opaque = true;
  let grey = true;
  let transparentWord = -1;
  let transparentCount = 0;
  let transparentUniform = true;
  for (let d = 0; d < rgba.length; d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || r !== b) grey = false;
    if (a !== 255) {
      opaque = false;
      if (a !== 0) {
        transparentUniform = false;
      } else {
        const word = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
        if (transparentWord === -1) transparentWord = word;
        else if (transparentWord !== word) transparentUniform = false;
        transparentCount++;
      }
    }
    if (!overflow) {
      const word = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const seen = counts.get(word);
      if (seen === undefined) {
        if (counts.size === 256) overflow = true;
        else counts.set(word, 1);
      } else {
        counts.set(word, seen + 1);
      }
    }
  }
  if (!transparentUniform) transparentWord = -1;
  return {
    opaque,
    grey,
    colourCounts: overflow ? null : counts,
    transparentWord,
    transparentCount,
  };
}

// ------------------------------------------------------- representations

interface Candidate {
  colourType: number;
  bpp: number; // samples per pixel in the stored rows
  samples: Uint8Array; // height rows of width*bpp samples, unfiltered
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  overhead: number; // PLTE + tRNS chunk bytes, for tie-breaking estimates
}

function chunkCost(dataLength: number): number {
  return dataLength === 0 ? 0 : 12 + dataLength;
}

// Palette form: colours with alpha < 255 first (so the tRNS chunk can
// stop at the last of them), each group ordered by descending count so
// the commonest indices are the small numbers filters like best.
function paletteCandidate(info: Analysis, rgba: Uint8Array, pixels: number): Candidate {
  const entries = [...(info.colourCounts as Map<number, number>).entries()];
  entries.sort((x, y) => {
    const ax = (x[0] >>> 24) === 255 ? 1 : 0;
    const ay = (y[0] >>> 24) === 255 ? 1 : 0;
    if (ax !== ay) return ax - ay;
    if (y[1] !== x[1]) return y[1] - x[1];
    return x[0] - y[0];
  });
  const plte = new Uint8Array(entries.length * 3);
  const indexOf = new Map<number, number>();
  let lastTransparent = -1;
  entries.forEach(([word], i) => {
    indexOf.set(word, i);
    plte[i * 3] = word & 0xff;
    plte[i * 3 + 1] = (word >>> 8) & 0xff;
    plte[i * 3 + 2] = (word >>> 16) & 0xff;
    if ((word >>> 24) !== 255) lastTransparent = i;
  });
  let trns: Uint8Array | null = null;
  if (lastTransparent >= 0) {
    trns = new Uint8Array(lastTransparent + 1);
    entries.forEach(([word], i) => {
      if (i <= lastTransparent) trns[i] = (word >>> 24) & 0xff;
    });
  }
  const samples = new Uint8Array(pixels);
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    const word =
      (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    samples[i] = indexOf.get(word) as number;
  }
  return {
    colourType: 3,
    bpp: 1,
    samples,
    plte,
    trns,
    overhead: chunkCost(plte.length) + (trns ? chunkCost(trns.length) : 0),
  };
}

function greyCandidate(info: Analysis, rgba: Uint8Array, pixels: number): Candidate {
  // Every pixel is grey. With one transparent value and everything else
  // opaque, a tRNS key on plain grey beats carrying an alpha channel.
  if (info.transparentWord >= 0) {
    const keyWord = info.transparentWord;
    let keyUsedByOpaque = false;
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && rgba[d] === (keyWord & 0xff)) keyUsedByOpaque = true;
    }
    if (!keyUsedByOpaque) {
      const samples = new Uint8Array(pixels);
      for (let i = 0, d = 0; i < pixels; i++, d += 4) samples[i] = rgba[d];
      const trns = new Uint8Array(2);
      trns[1] = keyWord & 0xff;
      return { colourType: 0, bpp: 1, samples, plte: null, trns, overhead: chunkCost(2) };
    }
  }
  if (info.opaque) {
    const samples = new Uint8Array(pixels);
    for (let i = 0, d = 0; i < pixels; i++, d += 4) samples[i] = rgba[d];
    return { colourType: 0, bpp: 1, samples, plte: null, trns: null, overhead: 0 };
  }
  const samples = new Uint8Array(pixels * 2);
  for (let i = 0, d = 0; i < pixels; i++, d += 4) {
    samples[i * 2] = rgba[d];
    samples[i * 2 + 1] = rgba[d + 3];
  }
  return { colourType: 4, bpp: 2, samples, plte: null, trns: null, overhead: 0 };
}

function rgbCandidate(info: Analysis, rgba: Uint8Array, pixels: number): Candidate {
  if (info.transparentWord >= 0) {
    const kr = info.transparentWord & 0xff;
    const kg = (info.transparentWord >>> 8) & 0xff;
    const kb = (info.transparentWord >>> 16) & 0xff;
    let clash = false;
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) {
        clash = true;
      }
    }
    if (!clash) {
      const samples = new Uint8Array(pixels * 3);
      for (let i = 0, d = 0; i < pixels; i++, d += 4) {
        samples[i * 3] = rgba[d];
        samples[i * 3 + 1] = rgba[d + 1];
        samples[i * 3 + 2] = rgba[d + 2];
      }
      const trns = new Uint8Array(6);
      trns[1] = kr;
      trns[3] = kg;
      trns[5] = kb;
      return { colourType: 2, bpp: 3, samples, plte: null, trns, overhead: chunkCost(6) };
    }
  }
  if (info.opaque) {
    const samples = new Uint8Array(pixels * 3);
    for (let i = 0, d = 0; i < pixels; i++, d += 4) {
      samples[i * 3] = rgba[d];
      samples[i * 3 + 1] = rgba[d + 1];
      samples[i * 3 + 2] = rgba[d + 2];
    }
    return { colourType: 2, bpp: 3, samples, plte: null, trns: null, overhead: 0 };
  }
  return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null, overhead: 0 };
}

function buildCandidates(info: Analysis, rgba: Uint8Array, pixels: number): Candidate[] {
  const out: Candidate[] = [];
  if (info.colourCounts !== null) out.push(paletteCandidate(info, rgba, pixels));
  if (info.grey) {
    // Grey forms are tried even when a palette exists: palette indices
    // are arbitrary numbers, so neighbouring shades land far apart and
    // the row filters cannot predict them, while true grey samples keep
    // neighbouring shades numerically close and filter beautifully.
    // Both forms are encoded and the smaller file wins.
    out.push(greyCandidate(info, rgba, pixels));
  } else if (info.colourCounts === null) {
    out.push(rgbCandidate(info, rgba, pixels));
  }
  return out;
}

// -------------------------------------------------------------- filtering

// The cost a row's filtered bytes are judged by under an adaptive mode:
// mode -1 sums the bytes read as signed values (the classic minimum-sum
// heuristic, which favours small residuals); mode -2 estimates the row's
// entropy in bits from its byte histogram (which favours concentrated
// distributions even when their residuals are larger). Neither estimate
// is the deflated size itself, and which one wins depends on the image,
// so both are produced and the real deflate screen decides.
function rowCost(mode: number, trial: Uint8Array, freq: Int32Array): number {
  if (mode === -1) {
    let cost = 0;
    for (let i = 0; i < trial.length; i++) {
      const v = trial[i];
      cost += v < 128 ? v : 256 - v;
    }
    return cost;
  }
  freq.fill(0);
  for (let i = 0; i < trial.length; i++) freq[trial[i]]++;
  let bits = 0;
  for (let v = 0; v < 256; v++) {
    const f = freq[v];
    if (f > 0) bits -= f * Math.log2(f / trial.length);
  }
  return bits;
}

// Write `samples` into a filtered byte stream using one fixed filter
// (fixedType >= 0) or a per-row adaptive heuristic (-1 or -2, see above).
function filterSamples(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  fixedType: number,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  const freq = new Int32Array(256);
  for (let y = 0; y < height; y++) {
    const curAt = y * stride;
    const prevAt = y === 0 ? -1 : (y - 1) * stride;
    const outAt = y * (stride + 1);
    let chosen = fixedType;
    if (fixedType < 0) {
      let bestCost = Infinity;
      for (let t = 0; t < 5; t++) {
        for (let i = 0; i < stride; i++) {
          const cur = samples[curAt + i];
          const left = i >= bpp ? samples[curAt + i - bpp] : 0;
          const up = prevAt >= 0 ? samples[prevAt + i] : 0;
          const upLeft = prevAt >= 0 && i >= bpp ? samples[prevAt + i - bpp] : 0;
          let predicted = 0;
          if (t === 1) predicted = left;
          else if (t === 2) predicted = up;
          else if (t === 3) predicted = (left + up) >> 1;
          else if (t === 4) predicted = paethPredictor(left, up, upLeft);
          trial[i] = (cur - predicted) & 0xff;
        }
        const cost = rowCost(fixedType, trial, freq);
        if (cost < bestCost) {
          bestCost = cost;
          chosen = t;
          best.set(trial);
        }
      }
      raw[outAt] = chosen;
      raw.set(best, outAt + 1);
    } else {
      raw[outAt] = chosen;
      for (let i = 0; i < stride; i++) {
        const cur = samples[curAt + i];
        const left = i >= bpp ? samples[curAt + i - bpp] : 0;
        const up = prevAt >= 0 ? samples[prevAt + i] : 0;
        const upLeft = prevAt >= 0 && i >= bpp ? samples[prevAt + i - bpp] : 0;
        let predicted = 0;
        if (chosen === 1) predicted = left;
        else if (chosen === 2) predicted = up;
        else if (chosen === 3) predicted = (left + up) >> 1;
        else if (chosen === 4) predicted = paethPredictor(left, up, upLeft);
        raw[outAt + 1 + i] = (cur - predicted) & 0xff;
      }
    }
  }
  return raw;
}

// -------------------------------------------------------------- PNG out

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(
  width: number,
  height: number,
  candidate: Candidate,
  idatData: Uint8Array,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = candidate.colourType;
  const parts: Uint8Array[] = [
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk('IHDR', ihdr),
  ];
  if (candidate.plte !== null) parts.push(chunk('PLTE', candidate.plte));
  if (candidate.trns !== null) parts.push(chunk('tRNS', candidate.trns));
  parts.push(chunk('IDAT', idatData));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// --------------------------------------------------------------- squeeze

function squeeze(image: DecodedImage): Uint8Array {
  const { width, height, rgba } = image;
  const pixels = width * height;
  const info = analyse(rgba);
  const candidates = buildCandidates(info, rgba, pixels);
  let winner: Uint8Array | null = null;
  for (const candidate of candidates) {
    // Screen the filterings cheaply at level 6, then spend the
    // expensive level-9 deflate on the two best raw streams: the
    // level-6 ranking is a good guide but not a perfect one, and the
    // runner-up at level 9 occasionally beats the screened winner.
    // Fixed Up earns its place in the screen: screenshots hold large
    // vertical repeats (window bodies, document pages) it predicts
    // exactly, where the per-row heuristics sometimes wander off.
    const screened: { raw: Uint8Array; size: number }[] = [];
    for (const fixedType of [-1, -2, 4, 1, 2]) {
      const raw = filterSamples(candidate.samples, width, height, candidate.bpp, fixedType);
      screened.push({ raw, size: deflateSync(raw, { level: 6 }).length });
    }
    screened.sort((a, b) => a.size - b.size);
    // The surviving raw streams under three deflate strategies: the
    // default search, the filtered strategy (biased to matches in
    // filtered data, which is exactly what a filtered row stream is)
    // and Huffman-only (no LZ77 matches at all, occasionally the
    // winner on near-random filtered bytes where match headers are
    // pure overhead).
    let bestIdat: Uint8Array | null = null;
    for (const { raw } of screened.slice(0, 2)) {
      for (const strategy of [
        constants.Z_DEFAULT_STRATEGY,
        constants.Z_FILTERED,
        constants.Z_HUFFMAN_ONLY,
      ]) {
        const idat = deflateSync(raw, { level: 9, strategy });
        if (bestIdat === null || idat.length < bestIdat.length) {
          bestIdat = new Uint8Array(idat);
        }
      }
    }
    const png = assemblePng(width, height, candidate, bestIdat as Uint8Array);
    if (winner === null || png.length < winner.length) winner = png;
  }
  return winner as Uint8Array;
}

// ------------------------------------------------------------------ main

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const bytes = new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const image = decodePng(bytes);
  const out = squeeze(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
