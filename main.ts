// png-squeeze entry: lossless PNG recompression for 1280x720 screenshots.
// Reads /input/<id>/image.png, writes the smallest exact PNG it can find to /output/<id>/image.png.
// Strategy: decode to RGBA, try every legal colour-type form (palette by count / by luminance,
// grey, grey+alpha, RGB, RGBA, single-colour tRNS key), filter each form several ways
// (fixed filters, minimum-sum, fewest-pairs, brute-force per row weighed by zlib with the
// preceding bytes as dictionary), compress with zlib level 9 variants and keep the smallest file.
// Deterministic: work is bounded by the image size only; no clock, no randomness, no environment.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TAB = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TAB[n] = c;
}
function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TAB[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG decode (the accepted subset: 8-bit, non-interlaced, types 0/2/3/4/6) ----------
const CH = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as const;

function paethPred(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded { width: number; height: number; rgba: Uint8Array }

function decode(bytes: Uint8Array): Decoded {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad signature');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let w = 0, h = 0, ct = -1;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = dv.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      w = dv.getUint32(at - 12 - len + 8);
      h = dv.getUint32(at - 12 - len + 12);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      ct = data[9];
    } else if (type === 'PLTE') plte = data.slice();
    else if (type === 'tRNS') trns = data.slice();
    else if (type === 'IDAT') idat.push(data.slice());
    else if (type === 'IEND') break;
  }
  const bpp = CH[ct as keyof typeof CH];
  const stride = w * bpp;
  const raw = inflateSync(Buffer.concat(idat.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength))));
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? samples[o + i - bpp] : 0;
      const up = y > 0 ? samples[p + i] : 0;
      const upLeft = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      let v = raw[src + i];
      if (ft === 1) v += left;
      else if (ft === 2) v += up;
      else if (ft === 3) v += (left + up) >> 1;
      else if (ft === 4) v += paethPred(left, up, upLeft);
      samples[o + i] = v;
    }
  }
  const n = w * h;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s]; rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (plte as Uint8Array).length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = (plte as Uint8Array)[e * 3];
      rgba[d + 1] = (plte as Uint8Array)[e * 3 + 1];
      rgba[d + 2] = (plte as Uint8Array)[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
      void entries;
    }
  }
  return { width: w, height: h, rgba };
}

// ---------- PNG encode ----------
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function buildPng(w: number, h: number, ct: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  ihdr[8] = 8; ihdr[9] = ct;
  const parts: Uint8Array[] = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat), chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------- image analysis ----------
interface Colour { r: number; g: number; b: number; a: number; word: number; count: number }

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const aligned = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(aligned.buffer, aligned.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      colours.push({ r: b[0], g: b[1], b: b[2], a: b[3], word, count });
    }
  }
  return { opaque, grey, colours };
}

function singleTransparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

// ---------- forms ----------
interface Form {
  ct: number; bpp: number; samples: Uint8Array;
  plte: Uint8Array | null; trns: Uint8Array | null;
  overhead: number; // PLTE + tRNS chunk bytes in the file
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let lastTrans = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTrans = i + 1;
  });
  const trns = lastTrans === 0 ? null : Uint8Array.from(entries.slice(0, lastTrans), (c) => c.a);
  const aligned = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(aligned.buffer, aligned.byteOffset, rgba.length >>> 2);
  const indices = new Uint8Array(u32.length);
  for (let i = 0; i < u32.length; i++) indices[i] = index.get(u32[i]) as number;
  return { ct: 3, bpp: 1, samples: indices, plte, trns, overhead: 12 + plte.length + (trns === null ? 0 : 12 + trns.length) };
}

function channelForm(rgba: Uint8Array, ct: number, trns: Uint8Array | null): Form {
  const n = rgba.length >>> 2;
  const ch = CH[ct as keyof typeof CH];
  let samples: Uint8Array;
  if (ct === 6) samples = rgba;
  else {
    samples = new Uint8Array(n * ch);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
      if (ct === 0) samples[s] = rgba[d];
      else if (ct === 4) { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 3]; }
      else { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2]; }
    }
  }
  return { ct, bpp: ch, samples, plte: null, trns, overhead: trns === null ? 0 : 12 + trns.length };
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? -1 : singleTransparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push(channelForm(rgba, ct, trns));
  return forms;
}

// ---------- filters ----------
function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPred(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

const BRUTE_CTX = 32768;
const BRUTE_LEVEL = 4;

// Build every candidate filtered dataset for one form in a single row pass:
// the 5 fixed-filter datasets plus the two per-row heuristic picks. The fixed
// datasets double as the brute-force trial rows, so filters are computed once.
function buildCandidates(samples: Uint8Array, w: number, h: number, bpp: number): { fixed: Uint8Array[]; minsum: Uint8Array; pairs: Uint8Array } {
  const stride = w * bpp;
  const fixed: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) fixed.push(new Uint8Array(h * (stride + 1)));
  const minsum = new Uint8Array(h * (stride + 1));
  const pairs = new Uint8Array(h * (stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let msBest = 0, msCost = Infinity, prBest = 0, prCost = Infinity;
    for (let t = 0; t < 5; t++) {
      const dst = fixed[t];
      dst[at] = t;
      filterRowInto(t, cur, prev, bpp, dst.subarray(at + 1, at + 1 + stride));
      const row = dst.subarray(at + 1, at + 1 + stride);
      const ms = signedSum(row);
      if (ms < msCost) { msCost = ms; msBest = t; }
      stamp++;
      let cnt = 0;
      for (let i = 1; i < row.length; i++) {
        const pair = (row[i - 1] << 8) | row[i];
        if (seen[pair] !== stamp) { seen[pair] = stamp; cnt++; }
      }
      if (cnt < prCost) { prCost = cnt; prBest = t; }
    }
    minsum.set(fixed[msBest].subarray(at, at + stride + 1), at);
    pairs.set(fixed[prBest].subarray(at, at + stride + 1), at);
  }
  return { fixed, minsum, pairs };
}

// Brute-force per-row filters reusing the fixed datasets as trial rows.
function bruteFromFixed(fixed: Uint8Array[], w: number, h: number, bpp: number): Uint8Array {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - BRUTE_CTX), at);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      const row = fixed[t].subarray(at, at + stride + 1);
      const cost = deflateSync(row, before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < bestCost) { bestCost = cost; bestType = t; }
    }
    raw.set(fixed[bestType].subarray(at, at + stride + 1), at);
  }
  return raw;
}

// ---------- compression: screen every form x filter, keep the smallest file ----------
const SCREEN_Z = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_Z: { level: number; memLevel: number; strategy: number }[] = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_RLE },
];

function zlibOnce(data: Uint8Array, opts: { level: number; memLevel: number; strategy: number }): Uint8Array {
  const z = deflateSync(data, opts);
  return new Uint8Array(z.buffer, z.byteOffset, z.length);
}

function bestFinalZlib(data: Uint8Array): Uint8Array {
  let best: Uint8Array | null = null;
  for (const v of FINAL_Z) {
    const z = zlibOnce(data, v);
    if (best === null || z.length < best.length) best = z;
  }
  return best as Uint8Array;
}

function compress(rgba: Uint8Array, w: number, h: number): Uint8Array {
  // Phase A: cheap filters for every form, one zlib setting.
  let best: { form: Form; data: Uint8Array; weight: number; fixed: Uint8Array[] } | null = null;
  for (const form of formsOf(rgba)) {
    const cand = buildCandidates(form.samples, w, h, form.bpp);
    const datasets = form.ct === 3
      ? [cand.fixed[0], cand.minsum, cand.pairs]
      : [...cand.fixed, cand.minsum, cand.pairs];
    for (const data of datasets) {
      const weight = zlibOnce(data, SCREEN_Z).length + form.overhead;
      if (best === null || weight < best.weight) best = { form, data, weight, fixed: cand.fixed };
    }
  }
  const winner = best as { form: Form; data: Uint8Array; weight: number; fixed: Uint8Array[] };
  // Phase B: brute-force per-row filters on the winning form only.
  const bruteData = bruteFromFixed(winner.fixed, w, h, winner.form.bpp);
  const bruteWeight = zlibOnce(bruteData, SCREEN_Z).length + winner.form.overhead;
  const finalData = bruteWeight < winner.weight ? bruteData : winner.data;
  // Phase C: final zlib variants vs optimal-parse deflate on the winning data; keep the smaller.
  const z = bestFinalZlib(finalData);
  const opt = optimalDeflate(finalData);
  const idat = opt.length < z.length ? opt : z;
  return buildPng(w, h, winner.form.ct, winner.form.plte, winner.form.trns, idat);
}

// ---------- optimal-parse deflate (zopfli-style, written for this entry) ----------
// LZ77 with hash chains, then a shortest-path parse under Huffman bit costs,
// iterated: parse -> count symbols -> rebuild code lengths -> re-parse.
// The result is emitted as dynamic-Huffman deflate blocks inside a zlib stream
// and kept only when it beats zlib's own output.

function adler32(buf: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len: number): number {
  if (len === 258) return 285;
  let s = 28;
  while (LEN_BASE[s] > len) s--;
  return 257 + s;
}
function distSymbol(d: number): number {
  let s = 29;
  while (DIST_BASE[s] > d) s--;
  return s;
}

interface Matches { longestLen: Uint16Array; longestDist: Uint16Array; nearLen: Uint16Array; nearDist: Uint16Array }

function findMatches(data: Uint8Array): Matches {
  const n = data.length;
  const longestLen = new Uint16Array(n);
  const longestDist = new Uint16Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint16Array(n);
  const HSIZE = 1 << 17;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const CHAIN = n <= 1258291 ? 32 : 24;
  const hashAt = (i: number) => (((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]) * 2654435761 >>> 15) & (HSIZE - 1);
  for (let i = 0; i + 2 < n; i++) {
    const h = hashAt(i);
    // Inside a long match, the shifted match (len-1, same dist) is a valid
    // lower bound; skip the chain search there (still insert the position).
    if (i > 0 && longestLen[i - 1] > 8) {
      const d = longestDist[i - 1];
      let l = longestLen[i - 1] - 1;
      const maxL = Math.min(258, n - i);
      while (l < maxL && data[i + l] === data[i - d + l]) l++;
      longestLen[i] = l;
      longestDist[i] = d;
      nearLen[i] = l;
      nearDist[i] = d;
      prev[i] = head[h];
      head[h] = i;
      continue;
    }
    let cand = head[h];
    let bestLen = 0, bestDist = 0, nLen = 0, nDist = 0;
    const maxLen = Math.min(258, n - i);
    let steps = 0;
    while (cand >= 0 && i - cand <= 32768 && steps < CHAIN) {
      steps++;
      // quick reject: byte at bestLen must match
      if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l >= 3) {
          if (nLen === 0) { nLen = l; nDist = i - cand; }
          if (l > bestLen) {
            bestLen = l; bestDist = i - cand;
            if (l >= maxLen || l >= 64) break;
          }
        }
      }
      cand = prev[cand];
    }
    longestLen[i] = bestLen; longestDist[i] = bestDist;
    nearLen[i] = nLen; nearDist[i] = nDist;
    prev[i] = head[h];
    head[h] = i;
  }
  return { longestLen, longestDist, nearLen, nearDist };
}

interface Sym { lit: number; len: number; dist: number } // dist 0 => literal `lit`

const TRY_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const TRY_SET = new Uint8Array(259);
for (const l of TRY_LENS) TRY_SET[l] = 1;
const LEN_SYM = new Int32Array(259);
for (let l = 3; l <= 258; l++) LEN_SYM[l] = lenSymbol(l);
const DIST_SYM = new Int32Array(32769);
for (let d = 1; d <= 32768; d++) DIST_SYM[d] = distSymbol(d);

function parseOptimal(data: Uint8Array, m: Matches, litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array): Sym[] {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  // Full match costs per length / distance under the current code lengths.
  const lenFull = new Float64Array(259);
  for (let l = 3; l <= 258; l++) { const li = LEN_SYM[l] - 257; lenFull[l] = lenCost[li] + LEN_EXTRA[li]; }
  const distFull = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) { const ds = DIST_SYM[d]; distFull[d] = distCost[ds] + DIST_EXTRA[ds]; }
  const ll = m.longestLen, ld = m.longestDist, nl = m.nearLen, nd = m.nearDist;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (!isFinite(ci)) continue;
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; choiceDist[i + 1] = 0; }
    const maxL = ll[i];
    if (maxL >= 3) {
      const dc = distFull[ld[i]];
      const dist = ld[i];
      for (let t = 0; t < TRY_LENS.length; t++) {
        const l = TRY_LENS[t];
        if (l > maxL) break;
        const c = ci + lenFull[l] + dc;
        if (c < cost[i + l]) { cost[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = dist; }
      }
      if (!TRY_SET[maxL]) {
        const c = ci + lenFull[maxL] + dc;
        if (c < cost[i + maxL]) { cost[i + maxL] = c; choiceLen[i + maxL] = maxL; choiceDist[i + maxL] = dist; }
      }
    }
    const nMaxL = nl[i];
    if (nMaxL >= 3 && nd[i] !== ld[i]) {
      const dc = distFull[nd[i]];
      const dist = nd[i];
      for (let t = 0; t < TRY_LENS.length; t++) {
        const l = TRY_LENS[t];
        if (l > nMaxL) break;
        const c = ci + lenFull[l] + dc;
        if (c < cost[i + l]) { cost[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = dist; }
      }
      if (!TRY_SET[nMaxL]) {
        const c = ci + lenFull[nMaxL] + dc;
        if (c < cost[i + nMaxL]) { cost[i + nMaxL] = c; choiceLen[i + nMaxL] = nMaxL; choiceDist[i + nMaxL] = dist; }
      }
    }
  }
  const syms: Sym[] = [];
  let i = n;
  const rev: Sym[] = [];
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) { rev.push({ lit: data[i - 1], len: 0, dist: 0 }); i -= 1; }
    else { rev.push({ lit: 0, len: l, dist: choiceDist[i] }); i -= l; }
  }
  for (let k = rev.length - 1; k >= 0; k--) syms.push(rev[k]);
  return syms;
}

// Package-merge: length-limited Huffman code lengths from frequencies.
function huffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  // Boundary package-merge.
  type Item = { w: number; syms: number[] };
  let level: Item[] = used.map((s) => ({ w: freq[s], syms: [s] })).sort((a, b) => a.w - b.w);
  const allLevels: Item[][] = [level];
  for (let d = 1; d < maxBits; d++) {
    const packaged: Item[] = [];
    for (let i = 0; i + 1 < level.length; i += 2) {
      packaged.push({ w: level[i].w + level[i + 1].w, syms: [...level[i].syms, ...level[i + 1].syms] });
    }
    const leaves: Item[] = used.map((s) => ({ w: freq[s], syms: [s] }));
    level = [...packaged, ...leaves].sort((a, b) => a.w - b.w);
    allLevels.push(level);
  }
  const need = used.length * 2 - 2;
  const take = level.slice(0, need);
  for (const item of take) for (const s of item.syms) lengths[s]++;
  return lengths;
}

function canonicalCodes(lengths: Uint8Array): { codes: Uint32Array; lens: Uint8Array } {
  const maxBits = 15;
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, lens: lengths };
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0; nbits = 0;
  write(value: number, len: number): void {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeHuff(code: number, len: number): void { this.write(reverseBits(code, len), len); }
  finish(): Uint8Array {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(bw: BitWriter, syms: Sym[], isFinal: boolean): void {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  litFreq[256] = 1;
  for (const s of syms) {
    if (s.dist === 0) litFreq[s.lit]++;
    else { litFreq[lenSymbol(s.len)]++; distFreq[distSymbol(s.dist)]++; }
  }
  let hlit = 288;
  while (hlit > 257 && litFreq[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distFreq[hdist - 1] === 0) hdist--;
  if (distFreq[0] === 0 && hdist === 1) distFreq[0] = 1; // a block with no matches still needs one distance code
  const litLens = huffmanLengths(litFreq.subarray(0, hlit), 15);
  const distLens = huffmanLengths(distFreq.subarray(0, hdist), 15);
  // RLE-encode the code-length sequence.
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLens[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLens[i]);
  const rle: { sym: number; extra: number; ebits: number }[] = [];
  const clFreq = new Uint32Array(19);
  const pushRle = (sym: number, extra: number, ebits: number) => { rle.push({ sym, extra, ebits }); clFreq[sym]++; };
  for (let i = 0; i < seq.length;) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(138, r); pushRle(18, take - 11, 7); r -= take; }
      if (r >= 3) { pushRle(17, r - 3, 3); r = 0; }
      while (r-- > 0) pushRle(0, 0, 0);
    } else {
      pushRle(v, 0, 0);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(6, r); pushRle(16, take - 3, 2); r -= take; }
      while (r-- > 0) pushRle(v, 0, 0);
    }
    i += run;
  }
  const clLensFull = huffmanLengths(clFreq, 7);
  const clLens = new Uint8Array(19);
  clLens.set(clLensFull);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  const clCodes = canonicalCodes(clLens);
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2); // dynamic Huffman
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clLens[CL_ORDER[i]], 3);
  for (const r of rle) {
    bw.writeHuff(clCodes.codes[r.sym], clCodes.lens[r.sym]);
    if (r.ebits > 0) bw.write(r.extra, r.ebits);
  }
  for (const s of syms) {
    if (s.dist === 0) {
      bw.writeHuff(litCodes.codes[s.lit], litCodes.lens[s.lit]);
    } else {
      const ls = lenSymbol(s.len);
      bw.writeHuff(litCodes.codes[ls], litCodes.lens[ls]);
      const li = ls - 257;
      if (LEN_EXTRA[li] > 0) bw.write(s.len - LEN_BASE[li], LEN_EXTRA[li]);
      const ds = distSymbol(s.dist);
      bw.writeHuff(distCodes.codes[ds], distCodes.lens[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(s.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeHuff(litCodes.codes[256], litCodes.lens[256]);
}

// Cheap greedy+lazy parse, only to estimate symbol frequencies for the DP costs.
function parseGreedy(data: Uint8Array, m: Matches): Sym[] {
  const n = data.length;
  const syms: Sym[] = [];
  let i = 0;
  while (i < n) {
    const l = m.longestLen[i];
    if (l >= 3) {
      // Lazy: a longer match starting one byte later wins a literal first.
      if (i + 1 < n && m.longestLen[i + 1] > l) { syms.push({ lit: data[i], len: 0, dist: 0 }); i++; continue; }
      syms.push({ lit: 0, len: l, dist: m.longestDist[i] });
      i += l;
    } else {
      syms.push({ lit: data[i], len: 0, dist: 0 });
      i++;
    }
  }
  return syms;
}

function optimalDeflate(data: Uint8Array): Uint8Array {
  const m = findMatches(data);
  // Start from fixed-Huffman bit costs.
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = i < 144 ? 8 : 9;
  const lenCost = new Float64Array(29);
  for (let i = 0; i < 29; i++) { const s = 257 + i; lenCost[i] = s <= 279 ? 7 : 8; }
  const distCost = new Float64Array(30).fill(5);
  let syms = parseGreedy(data, m);
  for (let iter = 0; iter < 1; iter++) {
    const litFreq = new Uint32Array(288);
    const distFreq = new Uint32Array(30);
    litFreq[256] = 1;
    for (const s of syms) {
      if (s.dist === 0) litFreq[s.lit]++;
      else { litFreq[lenSymbol(s.len)]++; distFreq[distSymbol(s.dist)]++; }
    }
    const ll = huffmanLengths(litFreq, 15);
    const dl = huffmanLengths(distFreq, 15);
    for (let i = 0; i < 256; i++) litCost[i] = ll[i] > 0 ? ll[i] : 15;
    for (let i = 0; i < 29; i++) lenCost[i] = ll[257 + i] > 0 ? ll[257 + i] : 15;
    for (let i = 0; i < 30; i++) distCost[i] = dl[i] > 0 ? dl[i] : 15;
    syms = parseOptimal(data, m, litCost, lenCost, distCost);
  }
  // Split the symbol stream into blocks of ~256KB raw coverage.
  const bw = new BitWriter();
  let block: Sym[] = [];
  let covered = 0;
  const blocks: Sym[][] = [];
  for (const s of syms) {
    block.push(s);
    covered += s.dist === 0 ? 1 : s.len;
    if (covered >= 262144) { blocks.push(block); block = []; covered = 0; }
  }
  if (block.length > 0 || blocks.length === 0) blocks.push(block);
  blocks.forEach((b, i) => emitBlock(bw, b, i === blocks.length - 1));
  const deflated = bw.finish();
  const out = new Uint8Array(2 + deflated.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(deflated, 2);
  new DataView(out.buffer).setUint32(2 + deflated.length, adler32(data));
  return out;
}

// ---------- main ----------
for (const id of readdirSync(IN_DIR).sort()) {
  const img = decode(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), compress(img.rgba, img.width, img.height));
}
