import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, mkdirSync, realpathSync, type Stats } from "node:fs";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { MAX_PARSE_BYTES } from "./parsers/index.ts";

function requireSafe(value: unknown): asserts value {
  if (!value) throw Error("Unsafe or inconsistent artifact file");
}

export function safeAbsolute(raw: string) {
  return isAbsolute(raw) && !/^[\\/]{2}|[\x00-\x1f]|(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(raw)
    && !raw.slice(parse(raw).root.length).includes(":")
    && (process.platform !== "win32" || (/^[a-z]:[\\/]/i.test(raw) && !/[. ](?:[\\/]|$)/.test(raw)));
}

export function within(root: string, file: string): boolean {
  if (!safeAbsolute(root) || !safeAbsolute(file)) return false;
  const suffix = relative(root, file);
  return !!suffix && !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

/** Refuse both symbolic-link and junction components (including the configured root). */
export function checkedPath(raw: string): string {
  requireSafe(safeAbsolute(raw));
  const full = resolve(raw);
  let path = parse(full).root;
  for (const part of full.slice(path.length).split(sep).filter(Boolean)) {
    path = join(path, part);
    requireSafe(!lstatSync(path).isSymbolicLink());
  }
  const real = realpathSync.native(full);
  requireSafe(relative(full, real) === "");
  return real;
}

function dir(parent: string, segment: string) {
  const path = join(checkedPath(parent), segment);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const real = checkedPath(path);
  requireSafe(lstatSync(real).isDirectory());
  return real;
}

export function blobPath(sha: string) {
  requireSafe(/^[a-f0-9]{64}$/.test(sha));
  return `artifacts/blobs/${sha.slice(0, 2)}/${sha}`;
}

function same(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Pin a regular file descriptor. Both hashing and any later stream use this handle. */
export async function openChecked(raw: string) {
  const real = checkedPath(raw);
  const before = lstatSync(real);
  requireSafe(before.isFile() && Number.isSafeInteger(before.size));
  const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    requireSafe(stat.isFile() && same(before, stat) && same(stat, lstatSync(checkedPath(raw))));
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Fixed-size chunks and positional reads: even when a producer keeps appending, stop
 * at the initial length. Only small files receive an in-memory preview buffer. */
async function digest(file: FileHandle, initial: Stats, copy?: FileHandle) {
  const hash = createHash("sha256");
  const preview = copy && initial.size <= MAX_PARSE_BYTES ? Buffer.alloc(initial.size) : Buffer.alloc(0);
  const block = Buffer.allocUnsafe(256 * 1024);
  for (let p = 0; p < initial.size;) {
    const { bytesRead } = await file.read(block, 0, Math.min(block.length, initial.size - p), p);
    requireSafe(bytesRead > 0);
    hash.update(block.subarray(0, bytesRead));
    if (preview.length) block.copy(preview, p, 0, bytesRead);
    if (copy) {
      for (let sent = 0; sent < bytesRead;) {
        const { bytesWritten } = await copy.write(block, sent, bytesRead - sent, p + sent);
        requireSafe(bytesWritten > 0);
        sent += bytesWritten;
      }
    }
    p += bytesRead;
  }
  requireSafe(same(initial, await file.stat()));
  return { sha: hash.digest("hex"), preview };
}

export async function fileHash(raw: string) {
  const { handle, stat } = await openChecked(raw);
  try { return (await digest(handle, stat)).sha; }
  finally { await handle.close(); }
}

// A seek on a large video must not re-read the entire movie. Cache only the
// identity of a verified blob (never its bytes or an open handle). Re-open and
// re-check the path and descriptor every time, including on cache hits.
const verifiedLargeFiles = new Map<string, string>();
async function stamp(handle: FileHandle) {
  const s = await handle.stat({ bigint: true });
  if (!s.ino || !s.ctimeNs || !s.mtimeNs) return null;
  return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs, s.birthtimeNs].join(":");
}

export async function openBlobFile(root: string, sha: string, size: number, forceVerify = false) {
  const file = join(checkedPath(root), blobPath(sha));
  const { handle, stat } = await openChecked(file);
  try {
    requireSafe(stat.size === size);
    const key = size > MAX_PARSE_BYTES ? await stamp(handle) : null;
    if (forceVerify || !key || verifiedLargeFiles.get(file) !== key) {
      requireSafe((await digest(handle, stat)).sha === sha);
      if (key) {
        requireSafe(await stamp(handle) === key);
        if (verifiedLargeFiles.size >= 128) verifiedLargeFiles.delete(verifiedLargeFiles.keys().next().value!);
        verifiedLargeFiles.set(file, key);
      }
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Never link the source itself. Publish a fully flushed private copy atomically and
 * without overwrite. An existing digest must verify; corruption is never repaired in place. */
export async function captureBlob(root: string, source: string) {
  const blobs = dir(dir(root, "artifacts"), "blobs");
  const { handle, stat } = await openChecked(source);
  const temp = join(blobs, `.pending-${randomUUID()}`);
  let pending: FileHandle | undefined;
  try {
    pending = await open(temp, "wx", 0o600);
    const { sha, preview } = await digest(handle, stat, pending);
    requireSafe(same(stat, lstatSync(checkedPath(source))));
    await pending.sync();
    await pending.close();
    const target = join(dir(blobs, sha.slice(0, 2)), sha);
    try { await link(checkedPath(temp), target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    await unlink(checkedPath(temp));
    pending = undefined;
    const blob = await openBlobFile(root, sha, stat.size, true);
    await blob.close();
    return { sha, preview, size: stat.size, mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
    if (pending) {
      await pending.close();
      await unlink(checkedPath(temp));
    }
  }
}
