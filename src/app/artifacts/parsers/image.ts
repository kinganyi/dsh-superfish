import { verify } from "./zip.ts";

function dimensions(format: string, width: number, height: number) {
  verify(width > 0 && height > 0 && width <= 0x7fffffff && height <= 0x7fffffff);
  return { format, width, height };
}

/** Header metadata, not a pixel decoder. Reject incomplete headers and mismatched formats. */
export function parseImage(b: Buffer, ext: string) {
  if (ext === "png") {
    verify(b.length >= 33 && b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
      && b.readUInt32BE(8) === 13 && b.toString("latin1", 12, 16) === "IHDR");
    return dimensions("png", b.readUInt32BE(16), b.readUInt32BE(20));
  }
  if (ext === "gif") {
    verify(b.length >= 13 && /^GIF8[79]a$/.test(b.toString("latin1", 0, 6)));
    return dimensions("gif", b.readUInt16LE(6), b.readUInt16LE(8));
  }
  if (ext === "webp") {
    verify(b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP"
      && b.readUInt32LE(4) + 8 === b.length && 20 + b.readUInt32LE(16) <= b.length);
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X") {
      verify(b.readUInt32LE(16) === 10);
      return dimensions(ext, 1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
    }
    if (kind === "VP8L") {
      verify(b.readUInt32LE(16) >= 5 && b[20] === 0x2f);
      const n = b.readUInt32LE(21);
      return dimensions(ext, 1 + (n & 16383), 1 + ((n >>> 14) & 16383));
    }
    verify(kind === "VP8 " && b.readUInt32LE(16) >= 10 && b.readUIntBE(23, 3) === 0x9d012a);
    return dimensions(ext, b.readUInt16LE(26) & 16383, b.readUInt16LE(28) & 16383);
  }
  verify(b.readUInt16BE(0) === 0xffd8);
  for (let p = 2; p < b.length;) {
    verify(b[p] === 0xff);
    while (b[p] === 0xff) p++;
    const marker = b[p++];
    verify(marker !== 0xda && marker !== 0xd9);
    const size = b.readUInt16BE(p);
    verify(size >= 2 && p + size <= b.length);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      verify(size >= 11 && size === 8 + 3 * b[p + 7]);
      return dimensions("jpeg", b.readUInt16BE(p + 5), b.readUInt16BE(p + 3));
    }
    p += size;
  }
  throw Error("Missing JPEG frame");
}
