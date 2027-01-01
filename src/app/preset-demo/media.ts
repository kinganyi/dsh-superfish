/**
 * Pure Node media builders for the first-run preset demo.
 * Uses only Node builtins (zlib + typed arrays) with zero external npm dependencies.
 * All outputs are deterministic for the same inputs.
 */
import { deflateSync } from "node:zlib";

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

/** Standard CRC-32 (IEEE 802.3, polynomial 0xEDB88320). */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function clampByte(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "latin1");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** Build a valid RGBA8 PNG with filter type 0 scanlines. */
export function makePng(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => readonly number[],
): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("makePng requires positive integer dimensions");
  }
  const stride = width * 4 + 1;
  const raw = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    let p = rowStart + 1;
    for (let x = 0; x < width; x++) {
      const px = pixelFn(x, y);
      raw[p++] = clampByte(px[0] ?? 0);
      raw[p++] = clampByte(px[1] ?? 0);
      raw[p++] = clampByte(px[2] ?? 0);
      raw[p++] = clampByte(px[3] ?? 255);
    }
  }
  const idat = deflateSync(raw, { level: 6 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const chunks: Buffer[] = [
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
  ];
  const piece = 512 * 1024;
  for (let off = 0; off < idat.length; off += piece) {
    chunks.push(pngChunk("IDAT", idat.subarray(off, Math.min(idat.length, off + piece))));
  }
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

type Rgb = readonly [number, number, number];

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => {
  const k = clamp01(t);
  return [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)];
};
function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax, vy = by - ay;
  const wx = px - ax, wy = py - ay;
  const len2 = vx * vx + vy * vy || 1;
  const t = clamp01((wx * vx + wy * vy) / len2);
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

/** Geometric reading-trend chart PNG (800x560) on warm paper tones, grid + bars + trend line. */
export function makeTrendChartPng(): Buffer {
  const W = 800, H = 560;
  const left = 74, right = 744, top = 108, bottom = 476;
  const seriesA = [32, 46, 41, 63, 78, 92, 118];
  const seriesB = [24, 38, 52, 58, 84, 96, 132];
  const seriesC = [18, 29, 36, 55, 66, 88, 109];
  const maxVal = 150;
  const colors: readonly Rgb[] = [[46, 110, 142], [95, 163, 158], [217, 100, 72]];
  const groups = seriesA.length;
  const slot = (right - left) / groups;
  const barW = 26;
  const barColors = (x: number, y: number): Rgb | null => {
    for (let g = 0; g < groups; g++) {
      const cx = left + slot * (g + 0.5);
      for (let s = 0; s < 3; s++) {
        const val = s === 0 ? seriesA[g]! : s === 1 ? seriesB[g]! : seriesC[g]!;
        const bh = (val / maxVal) * (bottom - top);
        const bx0 = cx - barW * 1.5 - 4 + s * (barW + 4);
        if (x >= bx0 && x <= bx0 + barW && y >= bottom - bh && y <= bottom) {
          const edge = x - bx0 < 3 ? 1.12 : 1;
          return [Math.min(255, colors[s]![0] * edge), Math.min(255, colors[s]![1] * edge), Math.min(255, colors[s]![2] * edge)];
        }
      }
    }
    return null;
  };
  const trendPts = seriesA.map((a, i) => {
    const tot = (a + seriesB[i]! + seriesC[i]!) / 3;
    return [left + slot * (i + 0.5), bottom - (tot / maxVal) * (bottom - top)] as const;
  });
  return makePng(W, H, (x, y) => {
    // Warm paper background
    let col: Rgb = [250, 246, 236];
    if (x < 18 || x > W - 18 || y < 18 || y > H - 18) return [238, 233, 220];
    // Header band and accent rule
    if (y >= 34 && y <= 78) {
      col = [27, 46, 75];
      if (x >= 44 && x <= 188 && y >= 48 && y <= 52) col = [232, 180, 96];
      if (x >= 44 && x <= 320 && y >= 58 && y <= 65) col = [236, 240, 246];
      if (x >= 44 && x <= 248 && y >= 68 && y <= 71) col = [168, 190, 208];
    }
    // Legend swatches top-right
    for (let s = 0; s < 3; s++) {
      const lx = 560 + s * 62;
      if (x >= lx && x <= lx + 18 && y >= 48 && y <= 66) col = colors[s]!;
    }
    // Plot area background
    if (x >= left - 16 && x <= right + 16 && y >= top - 12 && y <= bottom + 16) col = [253, 252, 248];
    // Grid lines and axes
    for (let k = 0; k <= 5; k++) {
      const gy = bottom - ((bottom - top) * k) / 5;
      if (Math.abs(y - gy) < 0.8 && x >= left && x <= right) col = k === 0 ? [96, 108, 126] : [226, 230, 236];
    }
    for (let g = 0; g <= groups; g++) {
      const gx = left + slot * g;
      if (Math.abs(x - gx) < 0.7 && y >= top && y <= bottom) col = [232, 236, 242];
    }
    // Bars
    const b = barColors(x, y);
    if (b) col = b;
    // Trend polyline (warm amber) and vertex dots
    for (let i = 0; i < trendPts.length - 1; i++) {
      const [ax, ay] = trendPts[i]!;
      const [bx, by] = trendPts[i + 1]!;
      const d = segDist(x, y, ax, ay, bx, by);
      if (d < 3.2) col = [218, 156, 66];
    }
    for (const [px, py] of trendPts) {
      const d = Math.hypot(x - px, y - py);
      if (d < 8.5) col = [218, 156, 66];
      if (d < 5.0) col = [255, 250, 236];
      if (d < 2.6) col = [214, 122, 24];
    }
    return [col[0], col[1], col[2], 255];
  });
}

export type PdfSwatch = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly color: readonly [number, number, number];
  readonly label?: string;
};

export type PdfPageSpec = {
  readonly heading: string;
  readonly subheading?: string;
  readonly lines: readonly string[];
  readonly swatches?: readonly PdfSwatch[];
  readonly waveColor?: readonly [number, number, number];
};

function pdfNum(n: number): string {
  return Number(n.toFixed(2)).toString();
}
function pdfRgb(c: readonly [number, number, number], stroke = false): string {
  const op = stroke ? "RG" : "rg";
  return `${(c[0] / 255).toFixed(3)} ${(c[1] / 255).toFixed(3)} ${(c[2] / 255).toFixed(3)} ${op}`;
}
function pdfEsc(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === "\\" || ch === "(" || ch === ")") out += "\\" + ch;
    else if (code >= 32 && code <= 126) out += ch;
    else out += "?";
  }
  return out;
}

function pdfPageStream(spec: PdfPageSpec, pageIndex: number, pageCount: number): string {
  const ops: string[] = [];
  // Header bars
  ops.push(`${pdfRgb([18, 32, 66])} 0 738 595.28 103.89 re f`);
  ops.push(`${pdfRgb([244, 166, 62])} 0 732 595.28 6 re f`);
  ops.push(`BT /F2 22 Tf 1 1 1 rg 40 790 Td (${pdfEsc(spec.heading)}) Tj ET`);
  if (spec.subheading) {
    ops.push(`BT /F1 11 Tf 0.86 0.89 0.95 rg 40 760 Td (${pdfEsc(spec.subheading)}) Tj ET`);
  }
  // Body text lines
  let y = 692;
  for (const line of spec.lines.slice(0, 22)) {
    ops.push(`BT /F1 12 Tf 0.16 0.19 0.26 rg 44 ${pdfNum(y)} Td (${pdfEsc(line)}) Tj ET`);
    y -= 22;
  }
  // Swatch cards and labels
  for (const sw of spec.swatches ?? []) {
    ops.push(`${pdfRgb(sw.color)} ${pdfNum(sw.x)} ${pdfNum(sw.y)} ${pdfNum(sw.w)} ${pdfNum(sw.h)} re f`);
    ops.push(`${pdfRgb([180, 186, 196], true)} 0.8 w ${pdfNum(sw.x)} ${pdfNum(sw.y)} ${pdfNum(sw.w)} ${pdfNum(sw.h)} re S`);
    if (sw.label) {
      ops.push(`BT /F2 10 Tf 0.2 0.22 0.28 rg ${pdfNum(sw.x)} ${pdfNum(sw.y - 16)} Td (${pdfEsc(sw.label)}) Tj ET`);
    }
  }
  // Decorative layered wave curves (Bezier strokes)
  const waveTint = spec.waveColor ?? [36, 104, 156];
  for (let k = 0; k < 3; k++) {
    const base = 118 - k * 24;
    const amp = 12 + k * 3;
    const c: Rgb = mixRgb(waveTint, [244, 166, 62], k * 0.28);
    ops.push(`${pdfRgb(c, true)} ${(1.8 - k * 0.3).toFixed(2)} w 40 ${base} m`);
    let cx = 40;
    const step = 123.82;
    for (let s = 0; s < 4; s++) {
      const ny = base + (s % 2 === 0 ? amp : -amp);
      ops.push(
        `${pdfNum(cx + step * 0.35)} ${pdfNum(base + amp)} ${pdfNum(cx + step * 0.65)} ${pdfNum(ny - amp)} ${pdfNum(cx + step)} ${pdfNum(ny)} c`,
      );
      cx += step;
    }
    ops.push("S");
  }
  // Footer rule and page number
  ops.push(`${pdfRgb([214, 218, 226])} 44 48 507.28 0.8 re f`);
  ops.push(`BT /F1 10 Tf 0.38 0.42 0.5 rg 44 30 Td (Tidal Letter Studio) Tj ET`);
  ops.push(`BT /F1 10 Tf 0.38 0.42 0.5 rg 500 30 Td (Page ${pageIndex + 1} of ${pageCount}) Tj ET`);
  return ops.join("\n") + "\n";
}

/** Build a valid PDF 1.4 document with exact byte-offset xref table. */
export function makePdf(pages: readonly PdfPageSpec[]): Buffer {
  if (!Array.isArray(pages) || pages.length === 0) throw new Error("makePdf needs at least one page");
  const count = pages.length;
  const pageObjStart = 5;
  const infoId = pageObjStart + count * 2;
  const totalObjects = infoId;
  const bodies: Buffer[] = new Array(totalObjects);

  bodies[0] = Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1");
  const kids: string[] = [];
  for (let i = 0; i < count; i++) kids.push(`${pageObjStart + i * 2} 0 R`);
  bodies[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${count} >>`, "latin1");
  bodies[2] = Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>", "latin1");
  bodies[3] = Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>", "latin1");

  for (let i = 0; i < count; i++) {
    const pageId = pageObjStart + i * 2;
    const streamId = pageId + 1;
    bodies[pageId - 1] = Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${streamId} 0 R >>`,
      "latin1",
    );
    const streamBytes = Buffer.from(pdfPageStream(pages[i]!, i, count), "latin1");
    bodies[streamId - 1] = Buffer.concat([
      Buffer.from(`<< /Length ${streamBytes.length} >>\nstream\n`, "latin1"),
      streamBytes,
      Buffer.from("\nendstream", "latin1"),
    ]);
  }
  bodies[infoId - 1] = Buffer.from(
    "<< /Title (Tidal Letter Creative Manual) /Author (Tidal Letter Studio) /Producer (SuperFish Preset Kit) >>",
    "latin1",
  );

  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  let pos = parts[0]!.length;
  const offsets: number[] = new Array(totalObjects + 1).fill(0);
  for (let id = 1; id <= totalObjects; id++) {
    const body = bodies[id - 1]!;
    const head = Buffer.from(`${id} 0 obj\n`, "latin1");
    const tail = Buffer.from("\nendobj\n", "latin1");
    offsets[id] = pos;
    parts.push(head, body, tail);
    pos += head.length + body.length + tail.length;
  }
  const xrefPos = pos;
  const xrefLines = ["xref", `0 ${totalObjects + 1}`, "0000000000 65535 f "];
  for (let id = 1; id <= totalObjects; id++) {
    xrefLines.push(`${String(offsets[id]).padStart(10, "0")} 00000 n `);
  }
  parts.push(Buffer.from(xrefLines.join("\n") + "\n", "latin1"));
  parts.push(Buffer.from(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`,
    "latin1",
  ));
  return Buffer.concat(parts);
}

type BellNote = { readonly start: number; readonly freq: number; readonly gain: number };

const BELLS: readonly BellNote[] = [
  { start: 0.8, freq: 146.83, gain: 0.16 },
  { start: 0.95, freq: 587.33, gain: 0.24 },
  { start: 2.35, freq: 440.0, gain: 0.22 },
  { start: 3.75, freq: 493.88, gain: 0.22 },
  { start: 5.25, freq: 369.99, gain: 0.23 },
  { start: 6.65, freq: 329.63, gain: 0.21 },
  { start: 7.4, freq: 146.83, gain: 0.14 },
  { start: 8.1, freq: 440.0, gain: 0.23 },
  { start: 9.6, freq: 587.33, gain: 0.24 },
  { start: 11.05, freq: 493.88, gain: 0.21 },
  { start: 12.25, freq: 440.0, gain: 0.24 },
];

/** Synthesize a gentle ocean-wave + pentatonic bell mono 16-bit PCM WAV (seconds long). */
export function makeWav(seconds: number, sampleRate = 44100): Buffer {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 120) throw new Error("Invalid WAV duration");
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) throw new Error("Invalid sample rate");
  const frames = Math.round(seconds * sampleRate);
  const dataBytes = frames * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "latin1");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "latin1");
  buf.write("fmt ", 12, "latin1");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "latin1");
  buf.writeUInt32LE(dataBytes, 40);

  let seed = 0x51a7e123;
  let lp1 = 0, lp2 = 0;
  const twoPi = Math.PI * 2;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const white = (seed / 4294967296) * 2 - 1;
    const alpha = 0.016 + 0.024 * (0.5 + 0.5 * Math.sin(twoPi * 0.13 * t));
    lp1 += alpha * (white - lp1);
    lp2 += alpha * (lp1 - lp2);
    const swell = Math.pow(0.5 + 0.5 * Math.sin(twoPi * 0.14 * t - 0.65), 1.7);
    const ocean = lp2 * (2.4 + 3.2 * swell);
    let bell = 0;
    for (let n = 0; n < BELLS.length; n++) {
      const note = BELLS[n]!;
      const dt = t - note.start;
      if (dt < 0 || dt > 5.5) continue;
      const attack = 1 - Math.exp(-dt * 95);
      const env = attack * Math.exp(-dt * 0.95) * note.gain;
      const shimmer = 1 + 0.0015 * Math.sin(twoPi * 4.2 * dt);
      bell += env * (
        Math.sin(twoPi * note.freq * dt) * 0.72
        + Math.sin(twoPi * note.freq * 2 * dt * shimmer) * 0.2 * Math.exp(-dt * 0.5)
        + Math.sin(twoPi * note.freq * 3 * dt) * 0.08 * Math.exp(-dt * 1.2)
      );
    }
    const fadeIn = Math.min(1, t / 0.7);
    const fadeOut = Math.min(1, Math.max(0, (seconds - t) / 1.8));
    const sample = Math.tanh((ocean * (0.55 + 0.45 * swell) + bell * 1.6) * fadeIn * fadeOut);
    const s16 = Math.max(-32767, Math.min(32767, Math.round(sample * 29000)));
    buf.writeInt16LE(s16, 44 + i * 2);
  }
  return buf;
}

export type ZipEntryInput = { readonly name: string; readonly data: Buffer };

function assertZipName(name: string): void {
  if (!name || /[\x00-\x1f\\:]/.test(name)) throw new Error(`Invalid zip entry name: ${name}`);
  for (const part of name.split("/")) {
    if (!part || part === "." || part === "..") throw new Error(`Invalid zip entry segment: ${name}`);
  }
}

/** Build a classic single-disk Store-method (0) ZIP with CRC32 and exact offsets. */
export function makeZip(entries: readonly ZipEntryInput[]): Buffer {
  if (!Array.isArray(entries) || entries.length > 4096) throw new Error("Invalid zip entry list");
  const seen = new Set<string>();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const dosTime = 0x6000; // 12:00:00
  const dosDate = (((2027 - 1980) << 9) | (1 << 5) | 1) & 0xffff;

  for (const entry of entries) {
    assertZipName(entry.name);
    if (seen.has(entry.name)) throw new Error(`Duplicate zip entry: ${entry.name}`);
    seen.add(entry.name);
    const nameBytes = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const crc = crc32(data);
    const flags = 0x0800; // UTF-8 names

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export type XlsxSheetInput = {
  readonly name: string;
  readonly rows: ReadonlyArray<ReadonlyArray<string | number | null>>;
};

function xmlEscape(text: string): string {
  return text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function colLetter(indexZeroBased: number): string {
  let n = indexZeroBased + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** Build a multi-sheet XLSX workbook (shared strings + inline numeric cells, OOXML zip). */
export function makeXlsx(sheets: readonly XlsxSheetInput[]): Buffer {
  if (!Array.isArray(sheets) || sheets.length === 0 || sheets.length > 64) {
    throw new Error("makeXlsx requires 1..64 sheets");
  }
  const shared: string[] = [];
  const sharedIndex = new Map<string, number>();
  const intern = (value: string): number => {
    const found = sharedIndex.get(value);
    if (found !== undefined) return found;
    const id = shared.length;
    shared.push(value);
    sharedIndex.set(value, id);
    return id;
  };

  const sheetXmls: string[] = [];
  for (let s = 0; s < sheets.length; s++) {
    const sheet = sheets[s]!;
    if (!sheet.name || sheet.name.length > 60 || /[\x00-\x1f[\]:*?/\\]/.test(sheet.name)) {
      throw new Error("Invalid worksheet name");
    }
    let rowXml = "";
    for (let r = 0; r < sheet.rows.length; r++) {
      const row = sheet.rows[r]!;
      let cellsXml = "";
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        if (val === null || val === undefined || val === "") continue;
        const ref = `${colLetter(c)}${r + 1}`;
        if (typeof val === "number") {
          if (!Number.isFinite(val)) throw new Error("Non-finite cell number");
          cellsXml += `<c r="${ref}" t="n"><v>${val}</v></c>`;
        } else {
          cellsXml += `<c r="${ref}" t="s"><v>${intern(val)}</v></c>`;
        }
      }
      rowXml += `<row r="${r + 1}">${cellsXml}</row>`;
    }
    sheetXmls.push(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`);
  }

  const overrides = sheets.map((_, i) =>
    `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  ).join("");
  const contentTypes =
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>${overrides}</Types>`;

  const rootRels =
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

  const sheetTags = sheets.map((sheet, i) =>
    `<sheet name="${xmlEscape(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
  ).join("");
  const workbookXml =
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetTags}</sheets></workbook>`;

  const relTags = sheets.map((_, i) =>
    `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
  ).join("");
  const workbookRels =
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relTags}</Relationships>`;

  const siTags = shared.map((s) => `<si><t>${xmlEscape(s)}</t></si>`).join("");
  const sharedXml =
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${siTags}</sst>`;

  const entries: ZipEntryInput[] = [
    { name: "[Content_Types].xml", data: Buffer.from(contentTypes, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRels, "utf8") },
    { name: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRels, "utf8") },
    { name: "xl/sharedStrings.xml", data: Buffer.from(sharedXml, "utf8") },
    ...sheetXmls.map((xml, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(xml, "utf8") })),
  ];
  return makeZip(entries);
}
