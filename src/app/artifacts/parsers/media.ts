import { budget, verify } from "./zip.ts";

function wav(b: Buffer) {
  verify(b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WAVE" && b.readUInt32LE(4) + 8 === b.length);
  let channels = 0, sampleRate = 0, bytesPerSecond = 0, size = -1;
  for (let p = 12; p + 8 <= b.length;) {
    const length = b.readUInt32LE(p + 4);
    verify(p + 8 + length <= b.length);
    const id = b.toString("latin1", p, p + 4);
    if (id === "fmt ") {
      verify(length >= 16);
      channels = b.readUInt16LE(p + 10);
      sampleRate = b.readUInt32LE(p + 12);
      bytesPerSecond = b.readUInt32LE(p + 16);
    } else if (id === "data") size = length;
    p += 8 + length + (length & 1);
  }
  verify(channels && sampleRate && bytesPerSecond && size >= 0);
  return { format: "wav", channels, sampleRate, durationSeconds: size / bytesPerSecond };
}

function mp3(b: Buffer) {
  let p = 0;
  if (b.toString("latin1", 0, 3) === "ID3") {
    for (let i = 6; i < 10; i++) { verify(b[i] < 128); p = p * 128 + b[i]; }
    p += 10 + (b[5] & 16 ? 10 : 0);
  }
  const header = b.readUInt32BE(p), version = (header >>> 19) & 3;
  verify(header >>> 21 === 2047 && version !== 1 && ((header >>> 17) & 3) === 1);
  const sampleRate = [44100, 48000, 32000][(header >>> 10) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const kbps = (version === 3 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]
    : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[(header >>> 12) & 15];
  verify(sampleRate && kbps && p + Math.floor((version === 3 ? 144000 : 72000) * kbps / sampleRate) <= b.length);
  return { format: "mp3", sampleRate, channels: ((header >>> 6) & 3) === 3 ? 1 : 2, firstFrameKbps: kbps };
}

/** Walk ISO BMFF boxes by length, never by searching media payloads for header strings. */
function movie(b: Buffer, format: string) {
  let brand = "", durationSeconds: number | undefined, boxes = 0;
  function scan(start: number, end: number, moov: boolean) {
    for (let p = start; p < end;) {
      budget(++boxes <= 100000);
      const type = b.toString("latin1", p + 4, p + 8);
      const size = b.readUInt32BE(p) || end - p;
      const length = size === 1 ? Number(b.readBigUInt64BE(p + 8)) : size;
      const content = p + (size === 1 ? 16 : 8);
      verify(content <= p + length && p + length <= end);
      if (!moov && type === "ftyp") {
        verify(content + 8 <= p + length);
        brand = b.toString("latin1", content, content + 4);
      } else if (!moov && type === "moov") scan(content, p + length, true);
      else if (moov && type === "mvhd") {
        const v = b[content];
        verify((v === 0 || v === 1) && content + (v ? 32 : 20) <= p + length);
        const scale = b.readUInt32BE(content + (v ? 20 : 12));
        const duration = v ? Number(b.readBigUInt64BE(content + 24)) : b.readUInt32BE(content + 16);
        verify(scale && Number.isSafeInteger(duration));
        durationSeconds = duration / scale;
      }
      p += length;
    }
  }
  scan(0, b.length, false);
  verify((brand || format === "mov") && durationSeconds !== undefined);
  return { format, brand, durationSeconds };
}

export function parseMedia(b: Buffer, ext: string) {
  if (ext === "wav") return wav(b);
  if (ext === "mp3") return mp3(b);
  if (ext === "ogg") {
    verify(b.toString("latin1", 0, 4) === "OggS" && b[4] === 0 && b.length >= 27 + b[26]);
    const size = b.subarray(27, 27 + b[26]).reduce((a, n) => a + n, 0);
    verify(size && b.length >= 27 + b[26] + size);
    const codec = b.toString("latin1", 27 + b[26], 27 + b[26] + Math.min(8, size));
    return { format: ext, serial: b.readUInt32LE(14), codec: codec.startsWith("OpusHead") ? "opus" : codec.startsWith("\x01vorbis") ? "vorbis" : "unknown" };
  }
  if (ext === "webm") {
    verify(b.readUInt32BE(0) === 0x1a45dfa3 && b[4] > 128 && b.length >= 5 + (b[4] & 127));
    verify(b.subarray(5, 5 + (b[4] & 127)).includes(Buffer.from("4282847765626d", "hex")));
    return { format: ext, container: "EBML", headerSize: b[4] & 127 };
  }
  return movie(b, ext);
}
