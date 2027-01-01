import { crc32, inflateRawSync } from "node:zlib";

export function verify(value: unknown): asserts value {
  if (!value) throw Error("Invalid artifact structure");
}

export class PreviewLimit extends Error {}
export function budget(value: unknown): asserts value {
  if (!value) throw new PreviewLimit();
}

interface Entry {
  path: string;
  method: number;
  size: number;
  compressedSize: number;
  crc: number;
  start: number;
}

/** Classic single-disk ZIP. Inspect only the directory; never extract paths on disk. */
export function zipDirectory(data: Buffer) {
  let end = data.length - 22;
  const min = Math.max(0, end - 65535);
  while (end >= min && (data.readUInt32LE(end) !== 0x06054b50
      || end + 22 + data.readUInt16LE(end + 20) !== data.length)) end--;
  verify(end >= min && data.readUInt32LE(end + 4) === 0);
  const count = data.readUInt16LE(end + 10);
  budget(count <= 4096);
  let pos = data.readUInt32LE(end + 16);
  verify(count === data.readUInt16LE(end + 8) && pos + data.readUInt32LE(end + 12) === end);
  const central = pos;
  const entries = new Map<string, Entry>();
  let nameBytes = 0;
  for (let i = 0; i < count; i++) {
    verify(pos + 46 <= end && data.readUInt32LE(pos) === 0x02014b50);
    const flags = data.readUInt16LE(pos + 8), method = data.readUInt16LE(pos + 10);
    const crc = data.readUInt32LE(pos + 16), compressedSize = data.readUInt32LE(pos + 20);
    const size = data.readUInt32LE(pos + 24), len = data.readUInt16LE(pos + 28);
    const local = data.readUInt32LE(pos + 42);
    const next = pos + 46 + len + data.readUInt16LE(pos + 30) + data.readUInt16LE(pos + 32);
    budget(len <= 1024 && (nameBytes += len) <= 256 * 1024);
    verify(next <= end && len && !(flags & 1) && data.readUInt16LE(pos + 34) === 0);
    const name = data.subarray(pos + 46, pos + 46 + len);
    const path = new TextDecoder("utf-8", { fatal: true }).decode(name);
    verify(path && !entries.has(path) && !/[\x00-\x1f\\:]/.test(path));
    const parts = path.replace(/\/$/, "").split("/");
    verify(parts.length <= 64 && parts.every(p => p && p !== "." && p !== ".."));
    verify(local + 30 <= central && data.readUInt32LE(local) === 0x04034b50
      && data.readUInt16LE(local + 6) === flags && data.readUInt16LE(local + 8) === method
      && data.readUInt16LE(local + 26) === len && name.equals(data.subarray(local + 30, local + 30 + len)));
    const start = local + 30 + len + data.readUInt16LE(local + 28);
    verify(start + compressedSize <= central && (method !== 0 || size === compressedSize));
    if (!(flags & 8)) verify(data.readUInt32LE(local + 14) === crc
      && data.readUInt32LE(local + 18) === compressedSize && data.readUInt32LE(local + 22) === size);
    entries.set(path, { path, method, size, compressedSize, crc, start });
    pos = next;
  }
  verify(pos === end && (count || central === 0));
  // All XML members combined have a bounded inflation budget, independent of declared file size.
  let remaining = 12 * 1024 * 1024;
  function xml(path: string) {
    const e = entries.get(path);
    verify(e && (e.method === 0 || e.method === 8));
    budget(e.size <= Math.min(remaining, 4 * 1024 * 1024));
    remaining -= e.size;
    const packed = data.subarray(e.start, e.start + e.compressedSize);
    const bytes = e.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: Math.max(1, e.size) });
    verify(bytes.length === e.size && crc32(bytes) === e.crc);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  return { entries, xml };
}

export function parseZip(bytes: Buffer) {
  const { entries } = zipDirectory(bytes);
  type Node = { name: string; size?: number; children?: Node[] };
  const tree: Node[] = [];
  const dirs = new Map<string, Node[]>([["", tree]]);
  for (const e of entries.values()) {
    const parts = e.path.split("/");
    const file = parts.pop();
    let parent = tree, dir = "";
    for (const part of parts) {
      dir += part + "/";
      let children = dirs.get(dir);
      if (!children) {
        budget(dirs.size <= 8192);
        children = [];
        parent.push({ name: part, children });
        dirs.set(dir, children);
      }
      parent = children;
    }
    if (file) parent.push({ name: file, size: e.size });
  }
  return { entryCount: entries.size, tree };
}
