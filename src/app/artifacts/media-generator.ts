/**
 * SAMPLE-1 seed media generator (sandbox only — writes under the caller-provided mediaDir,
 * never into src/ or lib/).
 *
 * - PNG: generated with node:zlib deflate + a small CRC32 (no external dependency).
 * - PDF: minimal text-stream PDF, xref table computed from byte offsets.
 * - ZIP: stored (uncompressed) entries built by hand.
 * - MP4: `ffmpeg -f lavfi -i testsrc=duration=42:size=1280x720:rate=24` when ffmpeg is on PATH;
 *   otherwise a small placeholder container plus `mediaMode: "placeholder"` metadata.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

export interface SampleMediaResult {
  readonly ffmpegAvailable: boolean;
  readonly mediaMode: "ffmpeg" | "placeholder";
  readonly files: string[];
}

let crcTable: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

type PixelFn = (x: number, y: number, w: number, h: number) => readonly [number, number, number];

function buildPng(width: number, height: number, pixel: PixelFn): Buffer {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const c = pixel(x, y, width, height);
      const p = row + 1 + x * 3;
      raw[p] = Math.max(0, Math.min(255, Math.round(c[0])));
      raw[p + 1] = Math.max(0, Math.min(255, Math.round(c[1])));
      raw[p + 2] = Math.max(0, Math.min(255, Math.round(c[2])));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function artworkPixel(variant: number): PixelFn {
  const palettes: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [
    [[15, 32, 48], [29, 86, 102], [232, 168, 86]],
    [[44, 30, 52], [128, 72, 84], [250, 214, 148]],
    [[18, 40, 54], [52, 104, 118], [228, 180, 110]],
  ];
  const [c0, c1, accent] = palettes[variant % palettes.length]!;
  return (x, y, w, h) => {
    const t = 0.5 * (x / w) + 0.5 * (y / h);
    let r = mix(c0[0], c1[0], t);
    let g = mix(c0[1], c1[1], t);
    let b = mix(c0[2], c1[2], t);
    const cx = w * 0.56;
    const cy = h * 0.42;
    const radius = Math.min(w, h) * 0.24;
    const d = Math.hypot(x - cx, y - cy);
    if (d < radius) {
      const k = 1 - d / radius;
      r = mix(r, accent[0], 0.55 * k);
      g = mix(g, accent[1], 0.55 * k);
      b = mix(b, accent[2], 0.55 * k);
    }
    if ((x + y) % 97 < 2) {
      r = Math.min(255, r + 24);
      g = Math.min(255, g + 24);
      b = Math.min(255, b + 24);
    }
    return [r, g, b] as const;
  };
}

function writeArtwork(path: string, width: number, height: number, variant: number): void {
  writeFileSync(path, buildPng(width, height, artworkPixel(variant)));
}

/** Minimal single-page PDF with a valid xref table (pure ASCII text stream). */
export function buildMinimalPdf(): Buffer {
  const stream = "BT /F1 22 Tf 60 760 Td (Episode 2 Storyboard Pack - sample PDF) Tj ET\nBT /F1 14 Tf 60 720 Td (Scene 1  Rainy Old Street  -  4 shots) Tj ET";
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(out, "ascii"));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, "ascii");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "ascii");
}

export interface ZipBuildEntry {
  readonly name: string;
  readonly data: Buffer;
}

/** Build a valid uncompressed (stored) ZIP archive from UTF-8 file name entries. */
export function buildStoredZip(entries: readonly ZipBuildEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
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
    centrals.push(central, nameBytes);

    offset += 30 + nameBytes.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function probeFfmpeg(): boolean {
  try {
    const r = spawnSync("ffmpeg", ["-version"], { timeout: 5000, windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

function generateMp4(path: string): boolean {
  try {
    const r = spawnSync(
      "ffmpeg",
      [
        "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=duration=42:size=1280x720:rate=24",
        "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "32",
        path,
      ],
      { timeout: 180000, windowsHide: true },
    );
    if (r.status !== 0) return false;
    return existsSync(path) && statSync(path).size > 1000;
  } catch {
    return false;
  }
}

function writePlaceholderMp4(path: string): void {
  // ftyp + free boxes: a tiny structurally valid container, clearly marked by mediaMode.
  const ftypBody = Buffer.from("isomiso2avc1mp41", "ascii");
  const ftyp = Buffer.alloc(8 + ftypBody.length);
  ftyp.writeUInt32BE(ftyp.length, 0);
  ftyp.write("ftyp", 4, "ascii");
  ftypBody.copy(ftyp, 8);
  writeFileSync(path, ftyp);
}

function tryPosterText(pngPath: string, text: string): void {
  const windir = process.env.WINDIR ?? process.env.SystemRoot ?? "";
  if (!windir) return;
  const candidates = ["msyh.ttc", "simhei.ttf", "simsun.ttc"];
  let font = "";
  for (const name of candidates) {
    const p = join(windir, "Fonts", name);
    if (existsSync(p)) {
      font = p.replace(/\\/g, "/").replace(/:/g, "\\:");
      break;
    }
  }
  if (!font) return;
  const tmp = `${pngPath}.text.png`;
  try {
    const vf = `drawtext=fontfile=${font}:text='${text}':fontcolor=white:fontsize=64:x=(w-text_w)/2:y=(h-text_h)/2`;
    const r = spawnSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-i", pngPath, "-vf", vf, "-frames:v", "1", tmp],
      { timeout: 30000, windowsHide: true },
    );
    if (r.status === 0 && existsSync(tmp)) {
      copyFileSync(tmp, pngPath);
    }
  } catch {
    // optional decoration only
  }
}

export function ensureSampleMedia(mediaDir: string): SampleMediaResult {
  mkdirSync(mediaDir, { recursive: true });
  const files: string[] = [];
  const produced = (name: string): void => {
    files.push(name);
  };

  const ffmpegAvailable = probeFfmpeg();
  const mainVideo = join(mediaDir, "kr_video_v3.mp4");
  let mediaMode: "ffmpeg" | "placeholder" = ffmpegAvailable ? "ffmpeg" : "placeholder";
  if (!existsSync(mainVideo) || statSync(mainVideo).size < 1000) {
    if (ffmpegAvailable) {
      const ok = generateMp4(mainVideo);
      if (!ok) mediaMode = "placeholder";
    }
    if (!existsSync(mainVideo) || statSync(mainVideo).size < 1000) {
      writePlaceholderMp4(mainVideo);
      mediaMode = "placeholder";
    }
  } else if (!ffmpegAvailable) {
    mediaMode = "placeholder";
  }
  produced("kr_video_v3.mp4");

  for (const v of ["kr_video_v1.mp4", "kr_video_v2.mp4", "kr_video_v4.mp4", "episode1_final.mp4"]) {
    const dst = join(mediaDir, v);
    if (!existsSync(dst)) copyFileSync(mainVideo, dst);
    produced(v);
  }

  const posters: Array<[string, number, string]> = [
    ["kr_video_v3_poster.png", 0, "V3 合成测试片"],
    ["episode1_poster.png", 1, "第 1 集已验收成片"],
  ];
  for (const [name, variant, text] of posters) {
    const p = join(mediaDir, name);
    if (!existsSync(p)) {
      writeArtwork(p, 1280, 720, variant);
      tryPosterText(p, text);
    }
    produced(name);
  }

  const artworks: Array<[string, number, number, number]> = [
    ["kr_image_character_v1.png", 720, 960, 1],
    ["kr_image_character_v2.png", 720, 960, 0],
    ["scene_setting_01.png", 800, 450, 0],
    ["scene_setting_02.png", 800, 450, 2],
  ];
  for (const [name, w, h, variant] of artworks) {
    const p = join(mediaDir, name);
    if (!existsSync(p)) writeArtwork(p, w, h, variant);
    produced(name);
  }

  const textFiles: Array<[string, string]> = [
    ["kr_xlsx_story.csv", "镜号,景别,画面描述,台词,时长(s),备注\n1,特写,黑场渐亮，少年睁眼,（无）,2.0,开场\n"],
    ["test_draft.md", "# 测试草稿\n\n这是一条用于演示移除与恢复的测试草稿。\n"],
  ];
  for (const [name, body] of textFiles) {
    const p = join(mediaDir, name);
    if (!existsSync(p)) writeFileSync(p, body, "utf8");
    produced(name);
  }

  const pdfPath = join(mediaDir, "episode2_package.pdf");
  if (!existsSync(pdfPath)) writeFileSync(pdfPath, buildMinimalPdf());
  produced("episode2_package.pdf");

  const zipPath = join(mediaDir, "episode2_package.zip");
  if (!existsSync(zipPath)) {
    const zip = buildStoredZip([
      { name: "第 2 集资料包/成片说明.md", data: Buffer.from("# 第 2 集成片说明\n\n- 时长：45 秒\n- 分辨率：1280×720\n- 版本：V1\n", "utf8") },
      { name: "第 2 集资料包/台词本.txt", data: Buffer.from("第 1 场\n少年：这城里，从不过节。\n少女：拿着，别回头。\n", "utf8") },
      { name: "第 2 集资料包/第 2 集分镜稿.pdf", data: buildMinimalPdf() },
    ]);
    writeFileSync(zipPath, zip);
  }
  produced("episode2_package.zip");

  return { ffmpegAvailable, mediaMode, files };
}
