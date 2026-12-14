#!/usr/bin/env node
/**
 * SuperFish dsh-hive Retirement — Prerequisite E (Path 2)
 * Multi-frame Zstandard Session Log Header Rewriter & Three-Invariant Verifier.
 *
 * Implements SP-RETIRE-HIVE-20261213 §4 E.3.1–E.3.6:
 *  - Zero full-file recompression: uses DSH-compatible `scanZstdFrames(buf)` to
 *    slice frame boundaries without decompressing blocks; recompresses ONLY frame 0
 *    (and any rare subsequent frame containing a target `agent-preset/selected` event)
 *    with `ZSTD_c_checksumFlag: 1`, copying all other frames byte-for-byte.
 *  - Torn-tail safety: any file with `tornStart !== undefined` is skipped and recorded
 *    in the anomaly list; never repaired destructively.
 *  - Three hard post-write invariants verified before atomic rename:
 *      (1) `scanZstdFrames(newBuf)` has `tornStart === undefined` and identical frame count;
 *      (2) frame 0 decompresses to a single LF-terminated JSON line with `type === "session"`,
 *          unchanged `id`, and removed `agentPreset` (when targeted);
 *      (3) every subsequent frame decompresses cleanly (checksum verified), total event
 *          line count equals the original, unmodified frames match byte-for-byte, and
 *          zero target presets remain.
 *  - Reversible backup & live-process guard: refuses `--apply` / `--rollback` while
 *    `DeepSeek Harness.exe` is running; backs up every modified file with a UTF-8
 *    (no-BOM) `MANIFEST.sha256.json` ledger before atomic replacement.
 *
 * Usage:
 *   node scripts/migrate-session-presets.mjs --scan [--sessions-dir <dir>] [--targets a,b] [--header-only] [--json]
 *   node scripts/migrate-session-presets.mjs --verify-only [--sessions-dir <dir>] [--targets a,b] [--json]
 *   node scripts/migrate-session-presets.mjs --apply --backup-dir <dir> [--sessions-dir <dir>] [--targets a,b] [--batch-stage 5|50|all] [--limit N] [--backup-all] [--allow-while-running]
 *   node scripts/migrate-session-presets.mjs --rollback --backup-dir <dir> [--allow-while-running]
 *   node scripts/migrate-session-presets.mjs --scan-projcache [--projcache-dir <dir>] [--targets a,b]
 *   node scripts/migrate-session-presets.mjs --verify-projcache [--projcache-dir <dir>] [--targets a,b]
 *   node scripts/migrate-session-presets.mjs --apply-projcache --backup-dir <dir> [--projcache-dir <dir>] [--targets a,b] [--allow-while-running]
 *   node scripts/migrate-session-presets.mjs --rollback-projcache --backup-dir <dir> [--allow-while-running]
 *   node scripts/migrate-session-presets.mjs --self-test
 *
 * Projection-cache modes repair `storages/session_projcache/sessions/*.json`: DSH
 * accepts those rows on `record.identity` alone (no log hash / mtime check), so a
 * stale `record.rows.agentPreset` keeps a retired preset alive after the log
 * migration. The fix deletes only `agentPreset` + `agentPresetSelectable`, both pure
 * projections that DSH re-folds from the header and log on first read.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  constants as zlibConstants,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";
import { dshHomeDir } from "./toolchain.mjs";

export const DEFAULT_TARGETS = Object.freeze(["dafish-team", "software-team"]);
export const DEFAULT_SELECTED_REPLACEMENT = "super-agent-pm";
export const SESSION_LOG_BASENAME = "session.v4.jsonl.zstd";
export const MANIFEST_FILENAME = "MANIFEST.sha256.json";

const ZSTD_MAGIC = 0xFD2FB528;
const SELECTED_EVENT_TYPE = "agent-preset/selected";
const SELECTED_MARKER = Buffer.from(SELECTED_EVENT_TYPE, "utf8");
const ZSTD_CHECKSUM_OPTIONS = Object.freeze({
  params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
});

// ---------------------------------------------------------------------------
// Low-level Zstandard frame primitives (byte-compatible with DSH zstd.ts)
// ---------------------------------------------------------------------------

/**
 * Locate complete Zstandard frames without decompressing their blocks.
 * Mirrors DSH `packages/session/session-persistence-jsonl/src/zstd.ts:48-104`.
 *
 * @param {Buffer} buffer
 * @param {number} [maxFrames]
 * @returns {{ frames: Array<{ start: number, end: number }>, tornStart?: number }}
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;

    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length === maxFrames) return { frames };
  }

  return { frames };
}

/**
 * Compress one independently decodable, checksummed Zstandard frame.
 * @param {Buffer | string} input
 * @returns {Buffer}
 */
export function compressZstdFrameSync(input) {
  return zstdCompressSync(input, ZSTD_CHECKSUM_OPTIONS);
}

/**
 * Decompress one complete Zstandard frame and validate its checksum.
 * @param {Buffer} input
 * @returns {Buffer}
 */
export function decompressZstdFrameSync(input) {
  return zstdDecompressSync(input);
}

// ---------------------------------------------------------------------------
// File & Integrity Helpers
// ---------------------------------------------------------------------------

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

export function assertNoUtf8Bom(buf, label = "file") {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    throw new Error(`UTF-8 BOM forbidden in ${label}`);
  }
}

export function writeJsonNoBomAtomic(filePath, obj) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const text = `${JSON.stringify(obj, null, 2)}\n`;
  const buf = Buffer.from(text, "utf8");
  assertNoUtf8Bom(buf, filePath);
  const tmpPath = join(dir, `.${randomBytes(6).toString("hex")}.json.tmp`);
  let fd = -1;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, buf, 0, buf.length, 0);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    throw err;
  }
  const verifyBuf = readFileSync(filePath);
  assertNoUtf8Bom(verifyBuf, filePath);
}

function writeBufferSyncedTemp(targetDir, prefix, chunks) {
  const tmpPath = join(targetDir, `${prefix}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd = -1;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      let written = 0;
      while (written < chunk.length) {
        written += writeSync(fd, chunk, written, chunk.length - written);
      }
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    return tmpPath;
  } catch (err) {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    throw err;
  }
}

/**
 * Count JSONL lines in a plaintext frame buffer without allocating strings.
 * Mirrors standard JSONL counting where each record terminates with 0x0A.
 * @param {Buffer} plain
 * @returns {number}
 */
export function countJsonlLines(plain) {
  if (plain.length === 0) return 0;
  let count = 0;
  let pos = 0;
  while (pos < plain.length) {
    const nl = plain.indexOf(0x0A, pos);
    if (nl === -1) {
      // Trailing line without LF (unexpected in canonical JSONL, still count it)
      if (pos < plain.length) count += 1;
      break;
    }
    if (nl > pos) count += 1;
    pos = nl + 1;
  }
  return count;
}

/**
 * Validate DSH's independent header frame invariant:
 * exactly one non-empty JSON line terminated by a single trailing LF (`0x0A`).
 * Mirrors `generation.ts:627-631`.
 *
 * @param {Buffer} plaintext
 * @returns {Record<string, unknown>}
 */
export function parseAndValidateHeaderFrame(plaintext) {
  if (plaintext.length === 0 || plaintext.indexOf(0x0A) !== plaintext.length - 1) {
    throw new Error("corrupt Zstandard session log: first frame is not exactly one LF-terminated header line");
  }
  const line = plaintext.subarray(0, plaintext.length - 1).toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new Error(`invalid JSON in header frame: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("header frame JSON must be an object");
  }
  if (parsed.type !== "session") {
    throw new Error(`header frame type must be "session", got ${JSON.stringify(parsed.type)}`);
  }
  if (typeof parsed.id !== "string" || parsed.id.length === 0) {
    throw new Error("header frame missing non-empty string id");
  }
  return parsed;
}

/**
 * Discover all `session.v4.jsonl.zstd` files under `sessionsDir`, ignoring `_retired`.
 * @param {string} sessionsDir
 * @returns {string[]}
 */
export function discoverSessionLogs(sessionsDir) {
  const results = [];
  if (!existsSync(sessionsDir)) return results;

  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "_retired") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name === SESSION_LOG_BASENAME) {
        results.push(full);
      }
    }
  };
  walk(sessionsDir);
  results.sort();
  return results;
}

/**
 * Check if `DeepSeek Harness.exe` is currently running.
 * Returns `{ running: boolean, detail: string }`.
 */
export function detectDshDesktopRunning() {
  if (process.platform === "win32") {
    try {
      const out = execFileSync(
        "tasklist",
        ["/FI", "IMAGENAME eq DeepSeek Harness.exe", "/FO", "CSV", "/NH"],
        { encoding: "utf8", windowsHide: true },
      );
      const lines = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l.toLowerCase().includes("deepseek harness.exe"));
      return {
        running: lines.length > 0,
        detail: lines.length > 0 ? `found ${lines.length} DeepSeek Harness.exe process(es)` : "not running",
      };
    } catch (err) {
      return {
        running: true,
        detail: `failed to query tasklist (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  try {
    const out = execFileSync("pgrep", ["-f", "DeepSeek Harness"], { encoding: "utf8" });
    const count = out.split(/\r?\n/).filter(Boolean).length;
    return { running: count > 0, detail: count > 0 ? `found ${count} process(es)` : "not running" };
  } catch {
    return { running: false, detail: "not running" };
  }
}

function isLiveSessionsDir(sessionsDir) {
  try {
    const live = join(dshHomeDir(), "sessions");
    if (!existsSync(live) || !existsSync(sessionsDir)) {
      return resolve(sessionsDir).toLowerCase() === resolve(live).toLowerCase();
    }
    return realpathSync(sessionsDir).toLowerCase() === realpathSync(live).toLowerCase();
  } catch {
    return false;
  }
}

export function enforceDesktopNotRunning(sessionsDir, { allowWhileRunning = false } = {}) {
  const proc = detectDshDesktopRunning();
  if (!proc.running) return proc;

  if (isLiveSessionsDir(sessionsDir)) {
    throw new Error(
      `SAFETY LOCK: Refusing to mutate live DSH sessions directory (${sessionsDir}) while DeepSeek Harness.exe is running (${proc.detail}). Fully exit DeepSeek Harness Desktop before applying migration or rollback.`,
    );
  }
  if (!allowWhileRunning) {
    throw new Error(
      `SAFETY LOCK: DeepSeek Harness.exe is currently running (${proc.detail}). Fully exit DeepSeek Harness Desktop, or pass --allow-while-running ONLY when operating on an isolated sandbox copy.`,
    );
  }
  return proc;
}

// ---------------------------------------------------------------------------
// Inspection & Transformation Engine
// ---------------------------------------------------------------------------

/**
 * Inspect a single frame's plaintext for `agent-preset/selected` events.
 *
 * Per DSH `session-format-v0-to-v1/src/payload-validation.ts:21-23` and
 * `agent-preset-registry/src/session.ts:40-49`, `agent-preset/selected` MUST carry
 * a string `data.agentPreset` (deleting the field would fail strict V4 payload
 * validation on recovery). Therefore, while frame 0 deletes optional `header.agentPreset`,
 * any targeted `agent-preset/selected` event replaces `data.agentPreset` with
 * `selectedReplacement` (default `"super-agent-pm"`).
 *
 * @param {Buffer} plain
 * @param {Set<string>} targetSet
 * @param {boolean} rewrite
 * @param {string} [selectedReplacement]
 * @returns {{ totalSelected: number, targetSelected: number, invalidSelected: number, rewrittenPlain?: Buffer }}
 */
function processSubsequentFramePlaintext(
  plain,
  targetSet,
  rewrite,
  selectedReplacement = DEFAULT_SELECTED_REPLACEMENT,
) {
  if (!plain.includes(SELECTED_MARKER)) {
    return { totalSelected: 0, targetSelected: 0, invalidSelected: 0 };
  }
  const text = plain.toString("utf8");
  const endsWithLf = text.endsWith("\n");
  const rawLines = endsWithLf ? text.slice(0, -1).split("\n") : text.split("\n");

  let totalSelected = 0;
  let targetSelected = 0;
  let invalidSelected = 0;
  let changed = false;
  const outLines = rewrite ? new Array(rawLines.length) : null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (!line.includes(SELECTED_EVENT_TYPE)) {
      if (outLines) outLines[i] = line;
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      if (outLines) outLines[i] = line;
      continue;
    }
    if (obj && typeof obj === "object" && obj.type === SELECTED_EVENT_TYPE) {
      totalSelected += 1;
      const presetVal = obj.data && typeof obj.data === "object" ? obj.data.agentPreset : undefined;
      if (typeof presetVal !== "string" || presetVal.length === 0) {
        invalidSelected += 1;
      } else if (targetSet.has(presetVal)) {
        targetSelected += 1;
        if (rewrite) {
          if (typeof selectedReplacement !== "string" || selectedReplacement.length === 0 || targetSet.has(selectedReplacement)) {
            throw new Error(`Invalid selectedReplacement preset: ${JSON.stringify(selectedReplacement)}`);
          }
          const clonedData = { ...obj.data, agentPreset: selectedReplacement };
          const clonedObj = { ...obj, data: clonedData };
          outLines[i] = JSON.stringify(clonedObj);
          changed = true;
          continue;
        }
      }
    }
    if (outLines) outLines[i] = line;
  }

  if (rewrite && changed) {
    const joined = outLines.join("\n") + (endsWithLf ? "\n" : "");
    return { totalSelected, targetSelected, invalidSelected, rewrittenPlain: Buffer.from(joined, "utf8") };
  }
  return { totalSelected, targetSelected, invalidSelected };
}

/**
 * Analyze one session log file (strictly read-only).
 *
 * @param {string} filePath
 * @param {Set<string>} targetSet
 * @param {{ headerOnly?: boolean }} [options]
 */
export function inspectSessionLog(filePath, targetSet, options = {}) {
  const { headerOnly = false } = options;
  const buf = readFileSync(filePath);
  const sizeBytes = buf.length;

  let scan;
  try {
    scan = scanZstdFrames(buf, headerOnly ? 1 : Number.POSITIVE_INFINITY);
  } catch (err) {
    return {
      filePath,
      sizeBytes,
      status: "corrupt",
      error: err instanceof Error ? err.message : String(err),
      frameCount: 0,
      tornStart: undefined,
      header: null,
      agentPreset: null,
      headerHit: false,
      eventLines: 0,
      selectedEventsTotal: 0,
      selectedEventsTarget: 0,
      targetSelectedFrameIndices: [],
      needsMigration: false,
    };
  }

  if (scan.tornStart !== undefined) {
    return {
      filePath,
      sizeBytes,
      status: "torn",
      error: `torn final Zstandard frame at byte ${scan.tornStart}`,
      frameCount: scan.frames.length,
      tornStart: scan.tornStart,
      header: null,
      agentPreset: null,
      headerHit: false,
      eventLines: 0,
      selectedEventsTotal: 0,
      selectedEventsTarget: 0,
      targetSelectedFrameIndices: [],
      needsMigration: false,
    };
  }

  if (scan.frames.length === 0) {
    return {
      filePath,
      sizeBytes,
      status: "corrupt",
      error: "empty Zstandard session log (0 frames)",
      frameCount: 0,
      tornStart: undefined,
      header: null,
      agentPreset: null,
      headerHit: false,
      eventLines: 0,
      selectedEventsTotal: 0,
      selectedEventsTarget: 0,
      targetSelectedFrameIndices: [],
      needsMigration: false,
    };
  }

  let header;
  try {
    const headerPlain = decompressZstdFrameSync(buf.subarray(scan.frames[0].start, scan.frames[0].end));
    header = parseAndValidateHeaderFrame(headerPlain);
  } catch (err) {
    return {
      filePath,
      sizeBytes,
      status: "corrupt",
      error: err instanceof Error ? err.message : String(err),
      frameCount: scan.frames.length,
      tornStart: undefined,
      header: null,
      agentPreset: null,
      headerHit: false,
      eventLines: 0,
      selectedEventsTotal: 0,
      selectedEventsTarget: 0,
      targetSelectedFrameIndices: [],
      needsMigration: false,
    };
  }

  const agentPreset = typeof header.agentPreset === "string" ? header.agentPreset : null;
  const headerHit = agentPreset !== null && targetSet.has(agentPreset);

  let eventLines = 0;
  let selectedEventsTotal = 0;
  let selectedEventsTarget = 0;
  const targetSelectedFrameIndices = [];

  if (!headerOnly) {
    for (let i = 1; i < scan.frames.length; i += 1) {
      const f = scan.frames[i];
      let plain;
      try {
        plain = decompressZstdFrameSync(buf.subarray(f.start, f.end));
      } catch (err) {
        return {
          filePath,
          sizeBytes,
          status: "corrupt",
          error: `frame ${i} decompression/checksum failed: ${err instanceof Error ? err.message : String(err)}`,
          frameCount: scan.frames.length,
          tornStart: undefined,
          header,
          agentPreset,
          headerHit,
          eventLines,
          selectedEventsTotal,
          selectedEventsTarget,
          targetSelectedFrameIndices,
          needsMigration: false,
        };
      }
      eventLines += countJsonlLines(plain);
      const sel = processSubsequentFramePlaintext(plain, targetSet, false);
      selectedEventsTotal += sel.totalSelected;
      if (sel.targetSelected > 0) {
        selectedEventsTarget += sel.targetSelected;
        targetSelectedFrameIndices.push(i);
      }
    }
  }

  return {
    filePath,
    sizeBytes,
    status: "ok",
    error: null,
    frameCount: scan.frames.length,
    tornStart: undefined,
    header,
    agentPreset,
    headerHit,
    eventLines,
    selectedEventsTotal,
    selectedEventsTarget,
    targetSelectedFrameIndices,
    needsMigration: headerHit || selectedEventsTarget > 0,
  };
}

/**
 * Verify all three hard invariants (SP-RETIRE-HIVE-20261213 §4 E.3.3) on a candidate
 * rewritten buffer against the original buffer & metadata.
 *
 * Throws an explicit Error on ANY invariant violation.
 *
 * @param {Buffer} newBuf
 * @param {{
 *   oldBuf: Buffer,
 *   oldFrames: Array<{ start: number, end: number }>,
 *   oldHeader: Record<string, unknown>,
 *   oldEventLines: number,
 *   headerWasModified: boolean,
 *   modifiedSubsequentFrameIndices: Set<number>,
 *   targetSet: Set<string>,
 * }} expected
 */
export function verifyThreeInvariants(newBuf, expected) {
  const {
    oldBuf,
    oldFrames,
    oldHeader,
    oldEventLines,
    headerWasModified,
    modifiedSubsequentFrameIndices,
    targetSet,
  } = expected;

  // Invariant 1: Complete Zstd frame structure, no torn tail, exact frame count preserved
  const newScan = scanZstdFrames(newBuf);
  if (newScan.tornStart !== undefined) {
    throw new Error(`INVARIANT_1_FAILED: rewritten log has tornStart at byte ${newScan.tornStart}`);
  }
  if (newScan.frames.length !== oldFrames.length) {
    throw new Error(
      `INVARIANT_1_FAILED: frame count mismatch (expected ${oldFrames.length}, got ${newScan.frames.length})`,
    );
  }

  // Invariant 2: Independent single-line LF-terminated header frame, matching id, no target agentPreset
  const newFrame0Bytes = newBuf.subarray(newScan.frames[0].start, newScan.frames[0].end);
  const newHeaderPlain = decompressZstdFrameSync(newFrame0Bytes);
  const newHeader = parseAndValidateHeaderFrame(newHeaderPlain);
  if (newHeader.id !== oldHeader.id) {
    throw new Error(`INVARIANT_2_FAILED: header id mismatch (${oldHeader.id} !== ${newHeader.id})`);
  }
  if (headerWasModified) {
    if (Object.prototype.hasOwnProperty.call(newHeader, "agentPreset") || newHeader.agentPreset !== undefined) {
      throw new Error(`INVARIANT_2_FAILED: header still contains agentPreset=${JSON.stringify(newHeader.agentPreset)}`);
    }
  } else {
    const oldFrame0Bytes = oldBuf.subarray(oldFrames[0].start, oldFrames[0].end);
    if (Buffer.compare(newFrame0Bytes, oldFrame0Bytes) !== 0) {
      throw new Error("INVARIANT_2_FAILED: unmodified header frame bytes diverged from original");
    }
  }

  // Invariant 3: All subsequent frames decompress cleanly (checksum valid),
  // total event line count identical, zero target agent-preset/selected remaining,
  // and every unmodified frame is byte-for-byte identical.
  let newEventLines = 0;
  for (let i = 1; i < newScan.frames.length; i += 1) {
    const nf = newScan.frames[i];
    const of = oldFrames[i];
    const newFrameBytes = newBuf.subarray(nf.start, nf.end);
    if (!modifiedSubsequentFrameIndices.has(i)) {
      const oldFrameBytes = oldBuf.subarray(of.start, of.end);
      if (Buffer.compare(newFrameBytes, oldFrameBytes) !== 0) {
        throw new Error(`INVARIANT_3_FAILED: unmodified frame #${i} bytes diverged from original`);
      }
    }
    let plain;
    try {
      plain = decompressZstdFrameSync(newFrameBytes);
    } catch (err) {
      throw new Error(
        `INVARIANT_3_FAILED: frame #${i} decompression/checksum error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    newEventLines += countJsonlLines(plain);
    const sel = processSubsequentFramePlaintext(plain, targetSet, false);
    if (sel.invalidSelected > 0) {
      throw new Error(`INVARIANT_3_FAILED: frame #${i} contains ${sel.invalidSelected} agent-preset/selected event(s) with non-string data.agentPreset`);
    }
    if (sel.targetSelected > 0) {
      throw new Error(`INVARIANT_3_FAILED: frame #${i} still contains ${sel.targetSelected} target agent-preset/selected event(s)`);
    }
  }
  if (newEventLines !== oldEventLines) {
    throw new Error(
      `INVARIANT_3_FAILED: event line count mismatch (expected ${oldEventLines}, got ${newEventLines})`,
    );
  }

  return {
    frameCount: newScan.frames.length,
    eventLines: newEventLines,
    headerId: newHeader.id,
  };
}

/**
 * Rewrite one session log file in-place (with backup & three-invariant verification).
 * Returns structured action result.
 */
export function migrateSingleSessionLog({
  filePath,
  sessionsDir,
  backupDir,
  targetSet,
  selectedReplacement = DEFAULT_SELECTED_REPLACEMENT,
  manifest,
}) {
  const relPath = relative(sessionsDir, filePath).split("\\").join("/");
  const oldBuf = readFileSync(filePath);
  const originalSha256 = sha256Buffer(oldBuf);

  let scan;
  try {
    scan = scanZstdFrames(oldBuf);
  } catch (err) {
    return {
      action: "skipped_corrupt",
      relPath,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  if (scan.tornStart !== undefined) {
    return {
      action: "skipped_torn",
      relPath,
      tornStart: scan.tornStart,
      reason: `torn final frame at byte ${scan.tornStart}`,
    };
  }
  if (scan.frames.length === 0) {
    return {
      action: "skipped_corrupt",
      relPath,
      reason: "0 frames",
    };
  }

  const headerPlain = decompressZstdFrameSync(oldBuf.subarray(scan.frames[0].start, scan.frames[0].end));
  const oldHeader = parseAndValidateHeaderFrame(headerPlain);
  const originalPreset = typeof oldHeader.agentPreset === "string" ? oldHeader.agentPreset : null;
  const headerHit = originalPreset !== null && targetSet.has(originalPreset);

  let oldEventLines = 0;
  let selectedEventsCleaned = 0;
  const rewrittenFrameMap = new Map(); // frameIndex -> Buffer (compressed)

  for (let i = 1; i < scan.frames.length; i += 1) {
    const f = scan.frames[i];
    const plain = decompressZstdFrameSync(oldBuf.subarray(f.start, f.end));
    oldEventLines += countJsonlLines(plain);
    const sel = processSubsequentFramePlaintext(plain, targetSet, true, selectedReplacement);
    if (sel.targetSelected > 0 && sel.rewrittenPlain) {
      selectedEventsCleaned += sel.targetSelected;
      rewrittenFrameMap.set(i, compressZstdFrameSync(sel.rewrittenPlain));
    }
  }

  if (!headerHit && rewrittenFrameMap.size === 0) {
    return {
      action: "skipped_clean",
      relPath,
      originalPreset,
      frameCount: scan.frames.length,
      eventLines: oldEventLines,
    };
  }

  // Build output chunks (zero recompression for untouched frames)
  const outChunks = [];
  if (headerHit) {
    const newHeader = { ...oldHeader };
    delete newHeader.agentPreset;
    const newHeaderBytes = Buffer.from(`${JSON.stringify(newHeader)}\n`, "utf8");
    outChunks.push(compressZstdFrameSync(newHeaderBytes));
  } else {
    outChunks.push(oldBuf.subarray(scan.frames[0].start, scan.frames[0].end));
  }

  if (rewrittenFrameMap.size === 0) {
    // Fast path: copy all subsequent frames as a single raw slice
    if (scan.frames.length > 1) {
      outChunks.push(oldBuf.subarray(scan.frames[1].start));
    }
  } else {
    for (let i = 1; i < scan.frames.length; i += 1) {
      const replacement = rewrittenFrameMap.get(i);
      if (replacement) {
        outChunks.push(replacement);
      } else {
        outChunks.push(oldBuf.subarray(scan.frames[i].start, scan.frames[i].end));
      }
    }
  }

  // Write temp file with fsync
  const tmpPath = writeBufferSyncedTemp(dirname(filePath), ".session-migrate", outChunks);
  let migratedSha256;
  let migratedBytes;
  try {
    const newBuf = readFileSync(tmpPath);
    migratedSha256 = sha256Buffer(newBuf);
    migratedBytes = newBuf.length;

    // Immediately verify all three invariants on the synced temp file
    verifyThreeInvariants(newBuf, {
      oldBuf,
      oldFrames: scan.frames,
      oldHeader,
      oldEventLines,
      headerWasModified: headerHit,
      modifiedSubsequentFrameIndices: new Set(rewrittenFrameMap.keys()),
      targetSet,
    });
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw new Error(`Post-write invariant verification failed for ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Back up original file BEFORE atomic swap, verify backup SHA256
  const backupRelPath = `files/${relPath}`;
  const backupFilePath = join(backupDir, backupRelPath);
  mkdirSync(dirname(backupFilePath), { recursive: true });
  if (!existsSync(backupFilePath)) {
    const bakTmp = writeBufferSyncedTemp(dirname(backupFilePath), ".backup", [oldBuf]);
    renameSync(bakTmp, backupFilePath);
  }
  const actualBackupSha = sha256File(backupFilePath);
  if (actualBackupSha !== originalSha256) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw new Error(`Backup SHA256 mismatch for ${relPath}: expected ${originalSha256}, got ${actualBackupSha}`);
  }

  // Persist manifest entry BEFORE replacing live target (crash-safe)
  const entry = {
    relPath,
    backupRelPath,
    originalSha256,
    originalBytes: oldBuf.length,
    migratedSha256,
    migratedBytes,
    originalPreset,
    frameCount: scan.frames.length,
    eventLines: oldEventLines,
    selectedEventsCleaned,
    migratedAt: new Date().toISOString(),
  };
  manifest.entries[relPath] = entry;
  manifest.updatedAt = entry.migratedAt;
  writeJsonNoBomAtomic(join(backupDir, MANIFEST_FILENAME), manifest);

  // Atomic swap temp -> target
  try {
    renameSync(tmpPath, filePath);
    const liveSha = sha256File(filePath);
    if (liveSha !== migratedSha256) {
      throw new Error(`Live file SHA256 mismatch after rename (${liveSha} !== ${migratedSha256})`);
    }
  } catch (err) {
    // Attempt immediate restoration from verified backup
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    try {
      const restoreBuf = readFileSync(backupFilePath);
      const restoreTmp = writeBufferSyncedTemp(dirname(filePath), ".restore", [restoreBuf]);
      renameSync(restoreTmp, filePath);
    } catch { /* surface primary error */ }
    throw err;
  }

  return {
    action: "migrated",
    relPath,
    originalPreset,
    originalBytes: oldBuf.length,
    migratedBytes,
    originalSha256,
    migratedSha256,
    frameCount: scan.frames.length,
    eventLines: oldEventLines,
    selectedEventsCleaned,
  };
}

// ---------------------------------------------------------------------------
// High-level Operations: scan / verify-only / apply / rollback
// ---------------------------------------------------------------------------

export function scanSessions({ sessionsDir, targets = DEFAULT_TARGETS, headerOnly = false }) {
  const targetSet = new Set(targets);
  const files = discoverSessionLogs(sessionsDir);
  const presetCounts = {};
  const anomalies = [];
  const selectedEventHits = [];

  let totalBytes = 0;
  let maxFileBytes = 0;
  let totalFrames = 0;
  let totalEventLines = 0;
  let okCount = 0;
  let tornCount = 0;
  let corruptCount = 0;
  let targetHeaderCount = 0;
  let selectedEventsTotal = 0;
  let selectedEventsTarget = 0;
  let needsMigrationCount = 0;

  for (const filePath of files) {
    const info = inspectSessionLog(filePath, targetSet, { headerOnly });
    totalBytes += info.sizeBytes;
    if (info.sizeBytes > maxFileBytes) maxFileBytes = info.sizeBytes;
    totalFrames += info.frameCount;
    totalEventLines += info.eventLines;
    selectedEventsTotal += info.selectedEventsTotal;
    selectedEventsTarget += info.selectedEventsTarget;

    const relPath = relative(sessionsDir, filePath).split("\\").join("/");
    if (info.status === "torn") {
      tornCount += 1;
      anomalies.push({ relPath, status: "torn", tornStart: info.tornStart, error: info.error });
      continue;
    }
    if (info.status === "corrupt") {
      corruptCount += 1;
      anomalies.push({ relPath, status: "corrupt", error: info.error });
      continue;
    }

    okCount += 1;
    const presetKey = info.agentPreset ?? "<none>";
    presetCounts[presetKey] = (presetCounts[presetKey] ?? 0) + 1;
    if (info.headerHit) targetHeaderCount += 1;
    if (info.needsMigration) needsMigrationCount += 1;
    if (info.selectedEventsTotal > 0) {
      selectedEventHits.push({
        relPath,
        headerPreset: info.agentPreset,
        selectedEventsTotal: info.selectedEventsTotal,
        selectedEventsTarget: info.selectedEventsTarget,
      });
    }
  }

  return {
    asOf: new Date().toISOString(),
    sessionsDir,
    targets: [...targetSet],
    headerOnly,
    totalFiles: files.length,
    okFiles: okCount,
    tornFiles: tornCount,
    corruptFiles: corruptCount,
    totalBytes,
    totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    maxFileKB: Math.round(maxFileBytes / 1024),
    totalFrames,
    totalEventLines,
    presetDistribution: presetCounts,
    targetHeaderHits: targetHeaderCount,
    selectedEventsTotal,
    selectedEventsTarget,
    needsMigrationCount,
    anomalies,
    selectedEventHits,
  };
}

/**
 * Select a diverse sample when `--batch-stage 5` is used (per §4 E.3.5 #3):
 * covers each target preset, largest file, smallest file, then fills up to limit.
 */
function selectBatchFiles(candidates, targets, limit) {
  if (!Number.isFinite(limit) || candidates.length <= limit) return candidates;
  if (limit === 5) {
    const picked = [];
    const pickedSet = new Set();
    const add = (c) => {
      if (c && !pickedSet.has(c.filePath) && picked.length < limit) {
        pickedSet.add(c.filePath);
        picked.push(c);
      }
    };
    for (const t of targets) {
      add(candidates.find((c) => c.agentPreset === t));
    }
    const bySizeDesc = [...candidates].sort((a, b) => b.sizeBytes - a.sizeBytes);
    const bySizeAsc = [...candidates].sort((a, b) => a.sizeBytes - b.sizeBytes);
    add(bySizeDesc[0]);
    add(bySizeAsc[0]);
    for (const c of candidates) {
      if (picked.length >= limit) break;
      add(c);
    }
    return picked;
  }
  return candidates.slice(0, limit);
}

export function applyMigration({
  sessionsDir,
  backupDir,
  targets = DEFAULT_TARGETS,
  selectedReplacement = DEFAULT_SELECTED_REPLACEMENT,
  batchStage = "all",
  limit = null,
  backupAll = false,
  allowWhileRunning = false,
}) {
  if (!backupDir) {
    throw new Error("--apply requires --backup-dir <dir>");
  }
  const absSessionsDir = resolve(sessionsDir);
  const absBackupDir = resolve(backupDir);
  enforceDesktopNotRunning(absSessionsDir, { allowWhileRunning });

  const targetSet = new Set(targets);
  mkdirSync(absBackupDir, { recursive: true });

  const manifestPath = join(absBackupDir, MANIFEST_FILENAME);
  let manifest;
  if (existsSync(manifestPath)) {
    const raw = readFileSync(manifestPath);
    assertNoUtf8Bom(raw, manifestPath);
    manifest = JSON.parse(raw.toString("utf8"));
    if (resolve(manifest.sessionsDir) !== absSessionsDir) {
      throw new Error(
        `Existing backup manifest in ${absBackupDir} belongs to ${manifest.sessionsDir}, not ${absSessionsDir}`,
      );
    }
  } else {
    manifest = {
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sessionsDir: absSessionsDir,
      targets: [...targetSet],
      backupAll: Boolean(backupAll),
      entries: {},
    };
  }
  if (backupAll) {
    manifest.backupAll = true;
  }

  let effectiveLimit = Number.POSITIVE_INFINITY;
  if (batchStage === "5") effectiveLimit = 5;
  else if (batchStage === "50") effectiveLimit = 50;
  else if (batchStage === "all") effectiveLimit = Number.POSITIVE_INFINITY;
  else throw new Error(`Invalid --batch-stage: ${batchStage} (expected 5, 50, or all)`);

  if (limit !== null) {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`Invalid --limit: ${limit} (must be positive integer)`);
    }
    effectiveLimit = limit;
  }

  const allFiles = discoverSessionLogs(absSessionsDir);
  const anomalies = [];
  const candidates = [];
  const infoByFilePath = new Map();

  for (const filePath of allFiles) {
    const info = inspectSessionLog(filePath, targetSet, { headerOnly: false });
    infoByFilePath.set(filePath, info);
    const relPath = relative(absSessionsDir, filePath).split("\\").join("/");
    if (info.status === "torn" || info.status === "corrupt") {
      anomalies.push({ relPath, status: info.status, tornStart: info.tornStart, error: info.error });
      continue;
    }
    if (info.needsMigration) {
      candidates.push(info);
    }
  }

  if (backupAll) {
    const backedUpAt = new Date().toISOString();
    for (const filePath of allFiles) {
      const relPath = relative(absSessionsDir, filePath).split("\\").join("/");
      const oldBuf = readFileSync(filePath);
      const originalSha256 = sha256Buffer(oldBuf);
      const backupRelPath = `files/${relPath}`;
      const backupFilePath = join(absBackupDir, backupRelPath);
      mkdirSync(dirname(backupFilePath), { recursive: true });
      if (!existsSync(backupFilePath)) {
        const bakTmp = writeBufferSyncedTemp(dirname(backupFilePath), ".backup", [oldBuf]);
        renameSync(bakTmp, backupFilePath);
      }
      const actualBackupSha = sha256File(backupFilePath);
      const existingEntry = manifest.entries[relPath];
      const expectedSha = existingEntry ? existingEntry.originalSha256 : originalSha256;
      if (actualBackupSha !== expectedSha) {
        throw new Error(
          `Full backup SHA256 mismatch for ${relPath}: expected ${expectedSha}, got ${actualBackupSha}`,
        );
      }
      if (!existingEntry) {
        const info = infoByFilePath.get(filePath);
        manifest.entries[relPath] = {
          relPath,
          backupRelPath,
          originalSha256,
          originalBytes: oldBuf.length,
          migratedSha256: originalSha256,
          migratedBytes: oldBuf.length,
          originalPreset: info?.agentPreset ?? null,
          frameCount: info?.frameCount ?? 0,
          eventLines: info?.eventLines ?? 0,
          selectedEventsCleaned: 0,
          migrated: false,
          backedUpAt,
        };
      }
    }
    manifest.updatedAt = backedUpAt;
    writeJsonNoBomAtomic(manifestPath, manifest);
  }

  const selected = selectBatchFiles(candidates, [...targetSet], effectiveLimit);
  const migrated = [];

  for (const cand of selected) {
    const res = migrateSingleSessionLog({
      filePath: cand.filePath,
      sessionsDir: absSessionsDir,
      backupDir: absBackupDir,
      targetSet,
      selectedReplacement,
      manifest,
    });
    if (res.action === "migrated") {
      migrated.push(res);
    }
  }

  if (migrated.length === 0 && !existsSync(manifestPath)) {
    writeJsonNoBomAtomic(manifestPath, manifest);
  }

  return {
    asOf: new Date().toISOString(),
    sessionsDir: absSessionsDir,
    backupDir: absBackupDir,
    manifestPath,
    batchStage,
    effectiveLimit: Number.isFinite(effectiveLimit) ? effectiveLimit : "all",
    backupAll: Boolean(backupAll),
    backedUpCount: Object.keys(manifest.entries).length,
    totalScanned: allFiles.length,
    totalCandidates: candidates.length,
    selectedCount: selected.length,
    migratedCount: migrated.length,
    remainingCandidates: candidates.length - migrated.length,
    anomalies,
    migrated,
  };
}

export function rollbackMigration({ backupDir, allowWhileRunning = false }) {
  if (!backupDir) {
    throw new Error("--rollback requires --backup-dir <dir>");
  }
  const absBackupDir = resolve(backupDir);
  const manifestPath = join(absBackupDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new Error(`Backup manifest not found: ${manifestPath}`);
  }

  const manifestBuf = readFileSync(manifestPath);
  assertNoUtf8Bom(manifestBuf, manifestPath);
  const manifest = JSON.parse(manifestBuf.toString("utf8"));
  const absSessionsDir = resolve(manifest.sessionsDir);

  enforceDesktopNotRunning(absSessionsDir, { allowWhileRunning });

  const entries = Object.values(manifest.entries ?? {});
  // Pre-verify ALL backup files before touching any target file
  for (const entry of entries) {
    const backupFilePath = join(absBackupDir, entry.backupRelPath);
    if (!existsSync(backupFilePath)) {
      throw new Error(`Rollback aborted: missing backup file ${backupFilePath}`);
    }
    const actualSha = sha256File(backupFilePath);
    if (actualSha !== entry.originalSha256) {
      throw new Error(
        `Rollback aborted: backup file tampered for ${entry.relPath} (expected ${entry.originalSha256}, got ${actualSha})`,
      );
    }
  }

  const restored = [];
  for (const entry of entries) {
    const backupFilePath = join(absBackupDir, entry.backupRelPath);
    const targetPath = join(absSessionsDir, entry.relPath);
    mkdirSync(dirname(targetPath), { recursive: true });
    const buf = readFileSync(backupFilePath);
    const tmpPath = writeBufferSyncedTemp(dirname(targetPath), ".session-rollback", [buf]);
    renameSync(tmpPath, targetPath);
    const postSha = sha256File(targetPath);
    if (postSha !== entry.originalSha256) {
      throw new Error(`Rollback post-check SHA256 mismatch for ${entry.relPath}`);
    }
    restored.push({
      relPath: entry.relPath,
      restoredSha256: postSha,
      bytes: buf.length,
    });
  }

  return {
    asOf: new Date().toISOString(),
    sessionsDir: absSessionsDir,
    backupDir: absBackupDir,
    restoredCount: restored.length,
    restored,
  };
}

// ---------------------------------------------------------------------------
// Session Projection Cache repair (storages/session_projcache/sessions/*.json)
//
// WHY THIS EXISTS: DSH reads `<sessionId>.json` as a fold SHORTCUT and accepts the
// stored rows whenever `record.identity` matches the log header (formatVersion /
// createdAt / cwd / isSeeded / inheritedEventCount). It never re-hashes
// `session.v4.jsonl.zstd` and never compares mtimes, so a cache row naming a retired
// preset survives the log migration: the row is served as the starting cell, then
// folded forward through events that no longer mention that preset.
//
// Both `agentPreset` and `agentPresetSelectable` are PURE projections with an
// `init(header)` and an `apply(event)` (agent-preset-registry/src/session.ts:43-76),
// and `restoreFromCheckpoint` simply does not seed a key without a row — that key
// folds from `init` on its first read (core/session-data/src/state.ts:329-343). So
// deleting exactly those two row keys makes DSH recompute the preset from the already
// migrated log on the next start. `version`, `record.identity` and every other row
// (title / titleInput / tokenUsage / sessionStats / ...) are kept value-identical.
// ---------------------------------------------------------------------------

export const PROJCACHE_FIX_KIND = "session-projcache-fix";
/** The only row keys this repair may delete; everything else stays untouched. */
export const PROJCACHE_FIXED_ROW_KEYS = Object.freeze(["agentPreset", "agentPresetSelectable"]);

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * A projection-cache file is a top-level `*.json` entry; dotfiles, `*.json.tmp` and
 * every other extension are skipped without being read (writes land through a
 * `.tmp` sibling, so a temp file must never be treated as a record).
 * @param {string} name
 */
function isProjectionCacheJsonName(name) {
  return typeof name === "string"
    && name.endsWith(".json")
    && name.length > ".json".length
    && !name.startsWith(".");
}

/**
 * Parse one projection-cache document. A UTF-8 BOM or a JSON parse failure is a
 * corrupt file: it is reported, never repaired and never rewritten.
 * @param {string} filePath
 * @returns {{ ok: true, buf: Buffer, doc: Record<string, any> } | { ok: false, reason: string, buf: Buffer }}
 */
function readProjectionCacheDocument(filePath) {
  const buf = readFileSync(filePath);
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { ok: false, reason: "UTF-8 BOM (EF BB BF) at byte 0", buf };
  }
  let doc;
  try {
    doc = JSON.parse(buf.toString("utf8"));
  } catch (err) {
    return { ok: false, reason: `JSON.parse failed: ${errorMessage(err)}`, buf };
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, reason: "top-level JSON is not an object", buf };
  }
  return { ok: true, buf, doc };
}

/**
 * Read one `record.rows.<key>` row, tolerating any non-object shape.
 * @param {Record<string, any>} doc
 * @param {string} key
 */
function projectionCacheRow(doc, key) {
  const record = doc?.record;
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const rows = record.rows;
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) return undefined;
  return rows[key];
}

/**
 * Strictly read-only scan of the projection-cache directory: exactly one level deep,
 * `*.json` only.
 *
 * @param {{ projcacheDir: string, targets?: readonly string[] }} options
 * @returns {{
 *   asOf: string,
 *   exists: boolean,
 *   projcacheDir: string,
 *   targets: string[],
 *   totalJsonFiles: number,
 *   ignoredNonJsonFiles: number,
 *   staleCount: number,
 *   withSelectableCount: number,
 *   corruptFiles: number,
 *   byPreset: Record<string, number>,
 *   staleFiles: Array<{ relPath: string, bytes: number, sha256: string, oldAgentPreset: string, hadSelectable: boolean }>,
 *   anomalies: Array<{ relPath: string, status: string, error: string, bytes: number }>,
 * }}
 */
export function scanProjectionCache({ projcacheDir, targets = DEFAULT_TARGETS } = {}) {
  if (typeof projcacheDir !== "string" || projcacheDir.length === 0) {
    throw new Error("scanProjectionCache requires a projcacheDir");
  }
  const targetSet = new Set(targets);
  const absProjcacheDir = resolve(projcacheDir);
  const result = {
    asOf: new Date().toISOString(),
    exists: false,
    projcacheDir: absProjcacheDir,
    targets: [...targetSet],
    totalJsonFiles: 0,
    ignoredNonJsonFiles: 0,
    staleCount: 0,
    withSelectableCount: 0,
    corruptFiles: 0,
    byPreset: {},
    staleFiles: [],
    anomalies: [],
  };
  if (!existsSync(absProjcacheDir)) return result;

  result.exists = true;
  const entries = readdirSync(absProjcacheDir, { withFileTypes: true }).filter((entry) => entry.isFile());
  const names = entries
    .map((entry) => entry.name)
    .filter((name) => isProjectionCacheJsonName(name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  result.ignoredNonJsonFiles = entries.length - names.length;

  for (const name of names) {
    result.totalJsonFiles += 1;
    const filePath = join(absProjcacheDir, name);
    const read = readProjectionCacheDocument(filePath);
    if (!read.ok) {
      result.corruptFiles += 1;
      result.anomalies.push({
        relPath: name,
        status: "corrupt",
        error: read.reason,
        bytes: read.buf.length,
      });
      continue;
    }
    const presetVal = projectionCacheRow(read.doc, "agentPreset")?.val;
    if (typeof presetVal !== "string" || !targetSet.has(presetVal)) continue;
    const rows = read.doc.record.rows;
    const hadSelectable = hasOwn(rows, "agentPresetSelectable");
    result.staleCount += 1;
    result.byPreset[presetVal] = (result.byPreset[presetVal] ?? 0) + 1;
    if (hadSelectable) result.withSelectableCount += 1;
    result.staleFiles.push({
      relPath: name,
      bytes: read.buf.length,
      sha256: sha256Buffer(read.buf),
      oldAgentPreset: presetVal,
      hadSelectable,
    });
  }
  return result;
}

/**
 * Hard at-rest verification of one repaired cache document: no BOM, parseable, both
 * foldable rows gone, and `version`, `record.identity` plus every remaining row key
 * and value identical to the expectation captured before the write.
 *
 * @param {{ filePath: string, expected: {
 *   relPath: string,
 *   version: unknown,
 *   identityJson: string,
 *   rowsJson: string,
 *   rowKeysSorted: string[],
 *   topKeysSorted: string[],
 * } }} options
 */
function verifyProjectionCacheDocumentAtRest({ filePath, expected }) {
  const buf = readFileSync(filePath);
  assertNoUtf8Bom(buf, filePath);
  let doc;
  try {
    doc = JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw new Error(`post-write re-read is not valid JSON (${expected.relPath}): ${errorMessage(err)}`);
  }
  const record = doc?.record;
  const rows = record && typeof record === "object" ? record.rows : undefined;
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) {
    throw new Error(`post-write record.rows is missing or not an object (${expected.relPath})`);
  }
  if (hasOwn(rows, "agentPreset")) {
    throw new Error(`post-write record.rows.agentPreset still present (${expected.relPath})`);
  }
  if (hasOwn(rows, "agentPresetSelectable")) {
    throw new Error(`post-write record.rows.agentPresetSelectable still present (${expected.relPath})`);
  }
  if (doc.version !== expected.version) {
    throw new Error(`post-write version changed (${expected.relPath}): ${JSON.stringify(doc.version)} !== ${JSON.stringify(expected.version)}`);
  }
  const identityJson = JSON.stringify(record.identity ?? null);
  if (identityJson !== expected.identityJson) {
    throw new Error(`post-write record.identity changed (${expected.relPath})`);
  }
  const rowKeysSorted = Object.keys(rows).sort();
  if (JSON.stringify(rowKeysSorted) !== JSON.stringify(expected.rowKeysSorted)) {
    throw new Error(
      `post-write row key set changed (${expected.relPath}): ${JSON.stringify(rowKeysSorted)} !== ${JSON.stringify(expected.rowKeysSorted)}`,
    );
  }
  if (JSON.stringify(rows) !== expected.rowsJson) {
    throw new Error(`post-write retained row values changed (${expected.relPath})`);
  }
  const topKeysSorted = Object.keys(doc).sort();
  if (JSON.stringify(topKeysSorted) !== JSON.stringify(expected.topKeysSorted)) {
    throw new Error(
      `post-write top-level key set changed (${expected.relPath}): ${JSON.stringify(topKeysSorted)} !== ${JSON.stringify(expected.topKeysSorted)}`,
    );
  }
  return { bytes: buf.length, sha256: sha256Buffer(buf) };
}

/**
 * Delete only `record.rows.agentPreset` and `record.rows.agentPresetSelectable` from
 * every stale projection-cache record, with a byte-exact backup ledger.
 *
 * Ordering per file is crash-safe: verified backup → manifest entry on disk → atomic
 * swap → hard at-rest re-verification (restoring from the backup if that check fails).
 *
 * @param {{ projcacheDir: string, backupDir: string, targets?: readonly string[], allowWhileRunning?: boolean }} options
 */
export function applyProjectionCacheFix({
  projcacheDir,
  backupDir,
  targets = DEFAULT_TARGETS,
  allowWhileRunning = false,
} = {}) {
  if (typeof backupDir !== "string" || backupDir.length === 0) {
    throw new Error("--apply-projcache requires --backup-dir <dir>");
  }
  if (typeof projcacheDir !== "string" || projcacheDir.length === 0) {
    throw new Error("--apply-projcache requires --projcache-dir <dir>");
  }
  const absProjcacheDir = resolve(projcacheDir);
  const absBackupDir = resolve(backupDir);
  enforceDesktopNotRunning(absProjcacheDir, { allowWhileRunning });

  const targetSet = new Set(targets);
  mkdirSync(absBackupDir, { recursive: true });
  const filesDir = join(absBackupDir, "files");
  mkdirSync(filesDir, { recursive: true });
  const manifestPath = join(absBackupDir, MANIFEST_FILENAME);

  let manifest;
  if (existsSync(manifestPath)) {
    const raw = readFileSync(manifestPath);
    assertNoUtf8Bom(raw, manifestPath);
    manifest = JSON.parse(raw.toString("utf8"));
    if (manifest.kind !== PROJCACHE_FIX_KIND) {
      throw new Error(
        `Existing ledger ${manifestPath} is not a ${PROJCACHE_FIX_KIND} manifest (kind=${JSON.stringify(manifest.kind)})`,
      );
    }
    if (resolve(manifest.projcacheDir) !== absProjcacheDir) {
      throw new Error(
        `Existing backup manifest in ${absBackupDir} belongs to ${manifest.projcacheDir}, not ${absProjcacheDir}`,
      );
    }
  } else {
    manifest = {
      schemaVersion: 1,
      kind: PROJCACHE_FIX_KIND,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      projcacheDir: absProjcacheDir,
      targets: [...targetSet],
      entries: {},
    };
  }
  if (!manifest.entries || typeof manifest.entries !== "object" || Array.isArray(manifest.entries)) {
    manifest.entries = {};
  }

  const before = scanProjectionCache({ projcacheDir: absProjcacheDir, targets: [...targetSet] });
  const repaired = [];

  for (const stale of before.staleFiles) {
    const filePath = join(absProjcacheDir, stale.relPath);
    const oldBuf = readFileSync(filePath);
    const originalSha256 = sha256Buffer(oldBuf);
    if (originalSha256 !== stale.sha256) {
      throw new Error(
        `cache file changed inside the apply window, aborting (${stale.relPath}): scanned ${stale.sha256}, read ${originalSha256}`,
      );
    }
    const original = readProjectionCacheDocument(filePath);
    if (!original.ok) {
      throw new Error(`cache file became unreadable inside the apply window (${stale.relPath}): ${original.reason}`);
    }

    const backupRelPath = `files/${stale.relPath}`;
    const backupFilePath = join(absBackupDir, backupRelPath);
    const existingEntry = manifest.entries[stale.relPath];
    if (existingEntry) {
      if (existingEntry.originalSha256 !== originalSha256) {
        throw new Error(
          `ledger already holds DIFFERENT original bytes for ${stale.relPath} `
            + `(${existingEntry.originalSha256} vs ${originalSha256}); refusing to overwrite the first backup — `
            + "use a fresh --backup-dir for this new round",
        );
      }
      if (!existsSync(backupFilePath) || sha256File(backupFilePath) !== originalSha256) {
        throw new Error(
          `first-round backup is missing or tampered (${backupFilePath}); refusing to continue — `
            + "restore it or use a fresh --backup-dir",
        );
      }
    } else {
      mkdirSync(dirname(backupFilePath), { recursive: true });
      if (!existsSync(backupFilePath)) {
        const backupTmp = writeBufferSyncedTemp(dirname(backupFilePath), ".projcache-backup", [oldBuf]);
        renameSync(backupTmp, backupFilePath);
      }
      const actualBackupSha = sha256File(backupFilePath);
      if (actualBackupSha !== originalSha256) {
        throw new Error(
          `backup SHA256 mismatch for ${stale.relPath}: expected ${originalSha256}, got ${actualBackupSha}`,
        );
      }
    }

    // Expected post-fix document: exact clone minus the two foldable rows.
    const expectedDoc = cloneJson(original.doc);
    const expectedRows = expectedDoc.record.rows;
    delete expectedRows.agentPreset;
    if (hasOwn(expectedRows, "agentPresetSelectable")) delete expectedRows.agentPresetSelectable;
    const expected = {
      relPath: stale.relPath,
      version: expectedDoc.version,
      identityJson: JSON.stringify(expectedDoc.record.identity ?? null),
      rowsJson: JSON.stringify(expectedRows),
      rowKeysSorted: Object.keys(expectedRows).sort(),
      topKeysSorted: Object.keys(expectedDoc).sort(),
    };

    // Mutate the freshly parsed document (never the expectation snapshot).
    const rows = original.doc.record.rows;
    delete rows.agentPreset;
    if (hasOwn(rows, "agentPresetSelectable")) delete rows.agentPresetSelectable;
    const newBuf = Buffer.from(`${JSON.stringify(original.doc, null, 2)}\n`, "utf8");
    assertNoUtf8Bom(newBuf, stale.relPath);

    const repairedAt = new Date().toISOString();
    manifest.entries[stale.relPath] = {
      relPath: stale.relPath,
      backupRelPath,
      originalSha256,
      bytes: oldBuf.length,
      oldAgentPreset: stale.oldAgentPreset,
      hadSelectable: stale.hadSelectable,
      repairedSha256: sha256Buffer(newBuf),
      repairedBytes: newBuf.length,
      repairedAt,
    };
    manifest.updatedAt = repairedAt;
    // Crash-safe: the ledger names the backup BEFORE the live file changes.
    writeJsonNoBomAtomic(manifestPath, manifest);

    const tmpPath = writeBufferSyncedTemp(absProjcacheDir, ".projcache-fix", [newBuf]);
    try {
      renameSync(tmpPath, filePath);
      verifyProjectionCacheDocumentAtRest({ filePath, expected });
    } catch (err) {
      if (existsSync(tmpPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      // Never leave a half-repaired cache behind: put the verified backup back.
      try {
        const restoreBuf = readFileSync(backupFilePath);
        const restoreTmp = writeBufferSyncedTemp(absProjcacheDir, ".projcache-restore", [restoreBuf]);
        renameSync(restoreTmp, filePath);
      } catch { /* surface the primary error */ }
      throw new Error(
        `post-write invariant failed, file restored from backup (${stale.relPath}): ${errorMessage(err)}`,
      );
    }

    repaired.push({
      relPath: stale.relPath,
      oldAgentPreset: stale.oldAgentPreset,
      hadSelectable: stale.hadSelectable,
      originalSha256,
      repairedSha256: manifest.entries[stale.relPath].repairedSha256,
      bytes: newBuf.length,
    });
  }

  // Always land a final, valid ledger — an empty one when there was nothing to fix.
  manifest.updatedAt = new Date().toISOString();
  writeJsonNoBomAtomic(manifestPath, manifest);
  const after = scanProjectionCache({ projcacheDir: absProjcacheDir, targets: [...targetSet] });

  return {
    asOf: manifest.updatedAt,
    kind: PROJCACHE_FIX_KIND,
    projcacheDir: absProjcacheDir,
    backupDir: absBackupDir,
    manifestPath,
    exists: before.exists,
    totalJsonFiles: before.totalJsonFiles,
    ignoredNonJsonFiles: before.ignoredNonJsonFiles,
    before: {
      staleCount: before.staleCount,
      withSelectableCount: before.withSelectableCount,
      corruptFiles: before.corruptFiles,
      byPreset: before.byPreset,
    },
    repairedCount: repaired.length,
    repaired,
    manifestEntries: Object.keys(manifest.entries).length,
    after: {
      staleCount: after.staleCount,
      withSelectableCount: after.withSelectableCount,
      corruptFiles: after.corruptFiles,
      byPreset: after.byPreset,
    },
  };
}

/**
 * Restore every projection-cache record named by a `session-projcache-fix` ledger.
 * All backups are pre-verified byte-for-byte BEFORE any live file is touched, so a
 * tampered or missing backup aborts the whole rollback with zero writes.
 *
 * @param {{ backupDir: string, allowWhileRunning?: boolean }} options
 */
export function rollbackProjectionCacheFix({ backupDir, allowWhileRunning = false } = {}) {
  if (typeof backupDir !== "string" || backupDir.length === 0) {
    throw new Error("--rollback-projcache requires --backup-dir <dir>");
  }
  const absBackupDir = resolve(backupDir);
  const manifestPath = join(absBackupDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new Error(`Backup manifest not found: ${manifestPath}`);
  }
  const manifestBuf = readFileSync(manifestPath);
  assertNoUtf8Bom(manifestBuf, manifestPath);
  const manifest = JSON.parse(manifestBuf.toString("utf8"));
  if (manifest.kind !== PROJCACHE_FIX_KIND) {
    throw new Error(
      `Manifest ${manifestPath} is not a ${PROJCACHE_FIX_KIND} ledger (kind=${JSON.stringify(manifest.kind)})`,
    );
  }
  if (typeof manifest.projcacheDir !== "string" || manifest.projcacheDir.length === 0) {
    throw new Error(`Manifest ${manifestPath} has no projcacheDir`);
  }
  const absProjcacheDir = resolve(manifest.projcacheDir);
  enforceDesktopNotRunning(absProjcacheDir, { allowWhileRunning });

  const entries = Object.values(manifest.entries ?? {})
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  // FULL pre-flight: verify every backup before the first write.
  const preflight = [];
  for (const entry of entries) {
    const backupFilePath = join(absBackupDir, entry.backupRelPath);
    if (!existsSync(backupFilePath)) {
      throw new Error(`Rollback aborted: missing backup file ${backupFilePath}`);
    }
    const actualSha = sha256File(backupFilePath);
    if (actualSha !== entry.originalSha256) {
      throw new Error(
        `Rollback aborted: backup file tampered for ${entry.relPath} (expected ${entry.originalSha256}, got ${actualSha})`,
      );
    }
    preflight.push({ entry, backupFilePath });
  }

  mkdirSync(absProjcacheDir, { recursive: true });
  const restored = [];
  for (const { entry, backupFilePath } of preflight) {
    const targetPath = join(absProjcacheDir, entry.relPath);
    const buf = readFileSync(backupFilePath);
    const tmpPath = writeBufferSyncedTemp(absProjcacheDir, ".projcache-rollback", [buf]);
    renameSync(tmpPath, targetPath);
    const postSha = sha256File(targetPath);
    if (postSha !== entry.originalSha256) {
      throw new Error(
        `Rollback post-check SHA256 mismatch for ${entry.relPath}: expected ${entry.originalSha256}, got ${postSha}`,
      );
    }
    restored.push({
      relPath: entry.relPath,
      restoredSha256: postSha,
      bytes: buf.length,
      oldAgentPreset: entry.oldAgentPreset ?? null,
      hadSelectable: entry.hadSelectable === true,
    });
  }

  return {
    asOf: new Date().toISOString(),
    kind: PROJCACHE_FIX_KIND,
    projcacheDir: absProjcacheDir,
    backupDir: absBackupDir,
    manifestPath,
    restoredCount: restored.length,
    restored,
  };
}

// ---------------------------------------------------------------------------
// Built-in Self-Test & Mutation Proofs (in os.tmpdir())
// ---------------------------------------------------------------------------

function makeSyntheticSessionLog(headerObj, eventFrameGroups, options = {}) {
  const frames = [];
  const headerBuf = Buffer.from(`${JSON.stringify(headerObj)}\n`, "utf8");
  frames.push(compressZstdFrameSync(headerBuf));
  for (const events of eventFrameGroups) {
    const text = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    frames.push(compressZstdFrameSync(Buffer.from(text, "utf8")));
  }
  let full = Buffer.concat(frames);
  if (options.appendTornTail) {
    // Append a valid Zstd magic + partial header (truncated frame -> tornStart)
    const torn = Buffer.alloc(6);
    torn.writeUInt32LE(ZSTD_MAGIC, 0);
    torn.writeUInt8(0x24, 4); // singleSegment + checksum, missing content size & blocks
    torn.writeUInt8(0x10, 5);
    full = Buffer.concat([full, torn]);
  }
  return full;
}

export function runSelfTest() {
  const sandbox = mkdtempSync(join(tmpdir(), "sf-migrate-selftest-"));
  const sessionsDir = join(sandbox, "sessions");
  const backupDir = join(sandbox, "backup");
  const results = [];

  const assert = (cond, name, detail = "") => {
    if (!cond) {
      throw new Error(`SELF-TEST FAILED [${name}]: ${detail}`);
    }
    results.push({ test: name, pass: true });
  };

  try {
    // 1. Construct 5 synthetic multi-frame session logs
    const mkPath = (ws, id) => {
      const p = join(sessionsDir, ws, id, SESSION_LOG_BASENAME);
      mkdirSync(dirname(p), { recursive: true });
      return p;
    };

    const pDafish = mkPath("ws-a", "session-dafish-1");
    const pSoftware = mkPath("ws-a", "session-software-1");
    const pSuperPm = mkPath("ws-b", "session-superpm-1");
    const pSelected = mkPath("ws-b", "session-selected-1");
    const pTorn = mkPath("ws-c", "session-torn-1");

    const baseEvents = [
      [
        { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } },
        { type: "system/message", seq: 1, time: 2, data: { text: "sys" } },
      ],
      [
        { type: "user/message", seq: 2, time: 3, data: { text: "hello" } },
        { type: "assistant/message", seq: 3, time: 4, data: { text: "world" } },
      ],
    ];

    const bufDafish = makeSyntheticSessionLog(
      { type: "session", version: 4, id: "session-dafish-1", createdAt: 1000, isSeeded: false, delegationDepth: 0, agentPreset: "dafish-team" },
      baseEvents,
    );
    const bufSoftware = makeSyntheticSessionLog(
      { type: "session", version: 4, id: "session-software-1", createdAt: 1001, isSeeded: false, delegationDepth: 0, agentPreset: "software-team" },
      baseEvents,
    );
    const bufSuperPm = makeSyntheticSessionLog(
      { type: "session", version: 4, id: "session-superpm-1", createdAt: 1002, isSeeded: false, delegationDepth: 0, agentPreset: "super-agent-pm" },
      baseEvents,
    );
    const bufSelected = makeSyntheticSessionLog(
      { type: "session", version: 4, id: "session-selected-1", createdAt: 1003, isSeeded: false, delegationDepth: 0, agentPreset: "dafish-team" },
      [
        baseEvents[0],
        [
          { type: "agent-preset/selected", seq: 2, time: 3, data: { agentPreset: "software-team" } },
          { type: "user/message", seq: 3, time: 4, data: { text: "after switch" } },
        ],
        [
          { type: "assistant/message", seq: 4, time: 5, data: { text: "untouched frame 3" } },
        ],
      ],
    );
    const bufTorn = makeSyntheticSessionLog(
      { type: "session", version: 4, id: "session-torn-1", createdAt: 1004, isSeeded: false, delegationDepth: 0, agentPreset: "dafish-team" },
      baseEvents,
      { appendTornTail: true },
    );

    writeFileSync(pDafish, bufDafish);
    writeFileSync(pSoftware, bufSoftware);
    writeFileSync(pSuperPm, bufSuperPm);
    writeFileSync(pSelected, bufSelected);
    writeFileSync(pTorn, bufTorn);

    const origHashes = {
      dafish: sha256Buffer(bufDafish),
      software: sha256Buffer(bufSoftware),
      superPm: sha256Buffer(bufSuperPm),
      selected: sha256Buffer(bufSelected),
      torn: sha256Buffer(bufTorn),
    };

    // 2. Test --scan
    const scanBefore = scanSessions({ sessionsDir });
    assert(scanBefore.totalFiles === 5, "scan_total_files", `got ${scanBefore.totalFiles}`);
    assert(scanBefore.tornFiles === 1, "scan_detects_torn", `got ${scanBefore.tornFiles}`);
    assert(scanBefore.needsMigrationCount === 3, "scan_needs_migration", `got ${scanBefore.needsMigrationCount}`);
    assert(scanBefore.selectedEventsTarget === 1, "scan_detects_selected_event", `got ${scanBefore.selectedEventsTarget}`);

    // 3. Test --apply (sandbox allows running while DSH desktop is active)
    const applyRes = applyMigration({
      sessionsDir,
      backupDir,
      batchStage: "all",
      allowWhileRunning: true,
    });
    assert(applyRes.migratedCount === 3, "apply_migrated_3", `got ${applyRes.migratedCount}`);
    assert(applyRes.anomalies.length === 1 && applyRes.anomalies[0].status === "torn", "apply_skips_torn");

    // 4. Verify super-agent-pm and torn file were completely untouched byte-for-byte
    assert(sha256File(pSuperPm) === origHashes.superPm, "super_pm_untouched");
    assert(sha256File(pTorn) === origHashes.torn, "torn_file_untouched");

    // 5. Verify zero recompression on untouched frames of dafish-1 and selected-1
    const oldDafishScan = scanZstdFrames(bufDafish);
    const newDafishBuf = readFileSync(pDafish);
    const newDafishScan = scanZstdFrames(newDafishBuf);
    assert(
      Buffer.compare(
        bufDafish.subarray(oldDafishScan.frames[1].start),
        newDafishBuf.subarray(newDafishScan.frames[1].start),
      ) === 0,
      "dafish_subsequent_frames_raw_copied",
    );

    const oldSelScan = scanZstdFrames(bufSelected);
    const newSelBuf = readFileSync(pSelected);
    const newSelScan = scanZstdFrames(newSelBuf);
    assert(
      Buffer.compare(
        bufSelected.subarray(oldSelScan.frames[1].start, oldSelScan.frames[1].end),
        newSelBuf.subarray(newSelScan.frames[1].start, newSelScan.frames[1].end),
      ) === 0,
      "selected_untouched_frame1_raw_copied",
    );
    assert(
      Buffer.compare(
        bufSelected.subarray(oldSelScan.frames[3].start, oldSelScan.frames[3].end),
        newSelBuf.subarray(newSelScan.frames[3].start, newSelScan.frames[3].end),
      ) === 0,
      "selected_untouched_frame3_raw_copied",
    );

    // 6. Verify manifest has no UTF-8 BOM
    const manifestBuf = readFileSync(join(backupDir, MANIFEST_FILENAME));
    assertNoUtf8Bom(manifestBuf, "manifest");
    assert(true, "manifest_no_bom");

    // 7. Verify post-migration --scan shows 0 remaining targets
    const scanAfter = scanSessions({ sessionsDir });
    assert(scanAfter.needsMigrationCount === 0, "post_apply_zero_targets", `got ${scanAfter.needsMigrationCount}`);
    assert(scanAfter.selectedEventsTarget === 0, "post_apply_zero_selected_targets");
    assert(scanAfter.presetDistribution["<none>"] === 3, "post_apply_3_unrecorded_headers");
    assert(scanAfter.presetDistribution["super-agent-pm"] === 1, "post_apply_super_pm_preserved");

    // Verify rewritten agent-preset/selected frame retains strict V4 string data.agentPreset
    const rewrittenSelFrame2 = decompressZstdFrameSync(
      newSelBuf.subarray(newSelScan.frames[2].start, newSelScan.frames[2].end),
    ).toString("utf8");
    const selEventObj = JSON.parse(rewrittenSelFrame2.split("\n")[0]);
    assert(
      selEventObj.type === SELECTED_EVENT_TYPE && selEventObj.data?.agentPreset === DEFAULT_SELECTED_REPLACEMENT,
      "selected_event_rewritten_to_valid_string_preset",
    );

    // MUTATION PROOF E: agent-preset/selected with missing string data.agentPreset -> MUST FAIL Invariant 3
    const badSelLog = makeSyntheticSessionLog(
      { type: "session", version: 4, id: "session-selected-1", createdAt: 1003, isSeeded: false, delegationDepth: 0 },
      [
        baseEvents[0],
        [
          { type: "agent-preset/selected", seq: 2, time: 3, data: {} },
          { type: "user/message", seq: 3, time: 4, data: { text: "after switch" } },
        ],
        [
          { type: "assistant/message", seq: 4, time: 5, data: { text: "untouched frame 3" } },
        ],
      ],
    );
    let invalidSelFailed = false;
    try {
      verifyThreeInvariants(badSelLog, {
        oldBuf: bufSelected,
        oldFrames: oldSelScan.frames,
        oldHeader: { id: "session-selected-1" },
        oldEventLines: 5,
        headerWasModified: true,
        modifiedSubsequentFrameIndices: new Set([1, 2, 3]),
        targetSet: new Set(DEFAULT_TARGETS),
      });
    } catch (err) {
      invalidSelFailed = String(err).includes("INVARIANT_3_FAILED");
    }
    assert(invalidSelFailed, "mutation_invalid_selected_payload_fails_invariant_3");

    // 8. MUTATION PROOF A: corrupt 1 byte inside checksum of frame 0 -> verifyThreeInvariants MUST FAIL
    const corruptedChecksum = Buffer.from(newDafishBuf);
    corruptedChecksum[newDafishScan.frames[0].end - 1] ^= 0xFF;
    let checksumFailed = false;
    try {
      verifyThreeInvariants(corruptedChecksum, {
        oldBuf: bufDafish,
        oldFrames: oldDafishScan.frames,
        oldHeader: { id: "session-dafish-1" },
        oldEventLines: 4,
        headerWasModified: true,
        modifiedSubsequentFrameIndices: new Set(),
        targetSet: new Set(DEFAULT_TARGETS),
      });
    } catch {
      checksumFailed = true;
    }
    assert(checksumFailed, "mutation_corrupted_checksum_fails_loudly");

    // 9. MUTATION PROOF B: corrupt 1 byte inside subsequent frame checksum -> verifyThreeInvariants MUST FAIL
    const corruptedSub = Buffer.from(newDafishBuf);
    corruptedSub[newDafishScan.frames[2].end - 1] ^= 0xAA;
    let subChecksumFailed = false;
    try {
      verifyThreeInvariants(corruptedSub, {
        oldBuf: bufDafish,
        oldFrames: oldDafishScan.frames,
        oldHeader: { id: "session-dafish-1" },
        oldEventLines: 4,
        headerWasModified: true,
        modifiedSubsequentFrameIndices: new Set([2]), // force decompress check even without raw-byte check
        targetSet: new Set(DEFAULT_TARGETS),
      });
    } catch (err) {
      subChecksumFailed = String(err).includes("INVARIANT_3_FAILED");
    }
    assert(subChecksumFailed, "mutation_subsequent_checksum_fails_loudly");

    // 10. MUTATION PROOF C: truncate last 2 bytes -> tornStart -> MUST FAIL Invariant 1
    const truncated = newDafishBuf.subarray(0, newDafishBuf.length - 2);
    let tornFailed = false;
    try {
      verifyThreeInvariants(truncated, {
        oldBuf: bufDafish,
        oldFrames: oldDafishScan.frames,
        oldHeader: { id: "session-dafish-1" },
        oldEventLines: 4,
        headerWasModified: true,
        modifiedSubsequentFrameIndices: new Set(),
        targetSet: new Set(DEFAULT_TARGETS),
      });
    } catch (err) {
      tornFailed = String(err).includes("INVARIANT_1_FAILED");
    }
    assert(tornFailed, "mutation_torn_tail_fails_invariant_1");

    // 11. MUTATION PROOF D: tampered backup file -> rollback MUST REFUSE
    const bakTarget = join(backupDir, "files", "ws-a", "session-dafish-1", SESSION_LOG_BASENAME);
    const savedBak = readFileSync(bakTarget);
    const tamperedBak = Buffer.from(savedBak);
    tamperedBak[0] ^= 0x01;
    writeFileSync(bakTarget, tamperedBak);
    let tamperedRollbackFailed = false;
    try {
      rollbackMigration({ backupDir, allowWhileRunning: true });
    } catch (err) {
      tamperedRollbackFailed = String(err).includes("tampered");
    }
    writeFileSync(bakTarget, savedBak);
    assert(tamperedRollbackFailed, "mutation_tampered_backup_blocks_rollback");

    // 12. Test clean --rollback -> byte-for-byte SHA256 identical to original
    const rbRes = rollbackMigration({ backupDir, allowWhileRunning: true });
    assert(rbRes.restoredCount === 3, "rollback_restored_3", `got ${rbRes.restoredCount}`);
    assert(sha256File(pDafish) === origHashes.dafish, "rollback_dafish_sha256_exact");
    assert(sha256File(pSoftware) === origHashes.software, "rollback_software_sha256_exact");
    assert(sha256File(pSelected) === origHashes.selected, "rollback_selected_sha256_exact");
    assert(sha256File(pSuperPm) === origHashes.superPm, "rollback_superpm_unchanged");
    assert(sha256File(pTorn) === origHashes.torn, "rollback_torn_unchanged");

    // 13. Test --backup-all: backs up ALL session.v4.jsonl.zstd files (including untouched & torn)
    //     into backupDir and records complete MANIFEST.sha256.json
    const backupAllDir = join(sandbox, "backup-all");
    const applyAllRes = applyMigration({
      sessionsDir,
      backupDir: backupAllDir,
      batchStage: "all",
      backupAll: true,
      allowWhileRunning: true,
    });
    assert(applyAllRes.backupAll === true, "backup_all_flag_reported");
    assert(applyAllRes.migratedCount === 3, "backup_all_migrated_3", `got ${applyAllRes.migratedCount}`);
    assert(applyAllRes.backedUpCount === 5, "backup_all_backed_up_all_5", `got ${applyAllRes.backedUpCount}`);
    const manifestAllBuf = readFileSync(join(backupAllDir, MANIFEST_FILENAME));
    assertNoUtf8Bom(manifestAllBuf, "manifest-all");
    const manifestAll = JSON.parse(manifestAllBuf.toString("utf8"));
    assert(manifestAll.backupAll === true, "backup_all_manifest_flag");
    assert(
      Object.keys(manifestAll.entries).length === 5,
      "backup_all_manifest_has_5_entries",
      `got ${Object.keys(manifestAll.entries).length}`,
    );
    const expectedFullBackups = [
      ["ws-a/session-dafish-1/" + SESSION_LOG_BASENAME, origHashes.dafish],
      ["ws-a/session-software-1/" + SESSION_LOG_BASENAME, origHashes.software],
      ["ws-b/session-superpm-1/" + SESSION_LOG_BASENAME, origHashes.superPm],
      ["ws-b/session-selected-1/" + SESSION_LOG_BASENAME, origHashes.selected],
      ["ws-c/session-torn-1/" + SESSION_LOG_BASENAME, origHashes.torn],
    ];
    for (const [rel, expectedSha] of expectedFullBackups) {
      const entry = manifestAll.entries[rel];
      assert(Boolean(entry), `backup_all_entry_${rel}`);
      assert(entry.originalSha256 === expectedSha, `backup_all_manifest_sha_${rel}`);
      const bakFile = join(backupAllDir, entry.backupRelPath);
      assert(existsSync(bakFile), `backup_all_file_exists_${rel}`);
      assert(sha256File(bakFile) === expectedSha, `backup_all_file_sha_${rel}`);
    }
    const rbAllRes = rollbackMigration({ backupDir: backupAllDir, allowWhileRunning: true });
    assert(rbAllRes.restoredCount === 5, "backup_all_rollback_restored_5", `got ${rbAllRes.restoredCount}`);
    assert(sha256File(pDafish) === origHashes.dafish, "backup_all_rollback_dafish_exact");
    assert(sha256File(pSuperPm) === origHashes.superPm, "backup_all_rollback_superpm_exact");
    assert(sha256File(pTorn) === origHashes.torn, "backup_all_rollback_torn_exact");

    // 14. session_projcache: scan → apply → verify → rollback, all byte-checked.
    const fileNameOf = (p) => p.replace(/^.*[\\/]/, "");
    const projcacheDir = join(sandbox, "projcache", "sessions");
    const projcacheBackupDir = join(sandbox, "projcache-backup");
    mkdirSync(projcacheDir, { recursive: true });

    const makeProjectionDoc = (overrides = {}) => ({
      version: 7,
      record: {
        identity: {
          formatVersion: 4,
          createdAt: overrides.createdAt ?? 1793076050699,
          cwd: "I:\\app\\DSH-Home\\workspace\\selftest",
          isSeeded: false,
          inheritedEventCount: 0,
        },
        rows: {
          title: { ver: 1, seq: 494, val: `会话 ${overrides.title ?? "标题"}` },
          titleInput: { ver: 3, seq: 494, val: { first: { seq: 14, text: "最初输入" }, count: 1, lastSeq: 14 } },
          tokenUsage: {
            ver: 2,
            seq: 494,
            val: {
              totals: { uncachedInputTokens: 11, outputTokens: 22, cacheReadTokens: 33, cacheWriteTokens: 0 },
              last: null,
            },
          },
          sessionStats: { ver: 1, seq: 494, val: { turns: 1, steps: 2, llmMs: 3, toolMs: 4, lastTurn: 1 } },
          ...(overrides.preset === undefined ? {} : { agentPreset: { ver: 1, seq: 494, val: overrides.preset } }),
          ...(overrides.selectable === undefined
            ? {}
            : { agentPresetSelectable: { ver: 1, seq: 494, val: overrides.selectable } }),
        },
      },
    });
    const writeProjectionDoc = (name, doc) => {
      const p = join(projcacheDir, name);
      writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`);
      return p;
    };

    const projDafishSelectable = writeProjectionDoc(
      "aaaa-dafish-selectable.json",
      makeProjectionDoc({ preset: "dafish-team", selectable: "started", title: "带 selectable" }),
    );
    const projDafishPlain = writeProjectionDoc(
      "bbbb-dafish-plain.json",
      makeProjectionDoc({ preset: "dafish-team", title: "纯 dafish" }),
    );
    const projSoftware = writeProjectionDoc(
      "cccc-software-selectable.json",
      makeProjectionDoc({ preset: "software-team", selectable: "recorded", title: "software" }),
    );
    const projStandard = writeProjectionDoc(
      "dddd-standard.json",
      makeProjectionDoc({ preset: "standard", title: "standard 不受影响" }),
    );
    const projSuperPmDoc = writeProjectionDoc(
      "eeee-superpm.json",
      makeProjectionDoc({ preset: "super-agent-pm", selectable: "started", title: "pm 不受影响" }),
    );
    // 非 .json 的同目录临时文件：必须被显式忽略且一字节不动。
    const projTmp = join(projcacheDir, "ffff-dafish.json.tmp");
    writeFileSync(projTmp, `${JSON.stringify(makeProjectionDoc({ preset: "dafish-team" }), null, 2)}\n`);

    const projPaths = [projDafishSelectable, projDafishPlain, projSoftware, projStandard, projSuperPmDoc, projTmp];
    const projOriginalSha = Object.fromEntries(projPaths.map((p) => [p, sha256File(p)]));
    const projOriginalDocs = Object.fromEntries(
      [projDafishSelectable, projDafishPlain, projSoftware, projStandard, projSuperPmDoc]
        .map((p) => [p, JSON.parse(readFileSync(p, "utf8"))]),
    );

    const projScanBefore = scanProjectionCache({ projcacheDir });
    assert(projScanBefore.exists === true, "projcache_scan_exists");
    assert(projScanBefore.totalJsonFiles === 5, "projcache_scan_total_json_5", `got ${projScanBefore.totalJsonFiles}`);
    assert(projScanBefore.ignoredNonJsonFiles === 1, "projcache_scan_ignores_non_json", `got ${projScanBefore.ignoredNonJsonFiles}`);
    assert(projScanBefore.staleCount === 3, "projcache_scan_stale_3", `got ${projScanBefore.staleCount}`);
    assert(projScanBefore.withSelectableCount === 2, "projcache_scan_with_selectable_2", `got ${projScanBefore.withSelectableCount}`);
    assert(
      projScanBefore.byPreset["dafish-team"] === 2 && projScanBefore.byPreset["software-team"] === 1,
      "projcache_scan_by_preset",
      JSON.stringify(projScanBefore.byPreset),
    );
    assert(projScanBefore.corruptFiles === 0, "projcache_scan_zero_corrupt", `got ${projScanBefore.corruptFiles}`);

    const projApplyRes = applyProjectionCacheFix({
      projcacheDir,
      backupDir: projcacheBackupDir,
      allowWhileRunning: true,
    });
    assert(projApplyRes.repairedCount === 3, "projcache_apply_repaired_3", `got ${projApplyRes.repairedCount}`);
    assert(
      projApplyRes.after.staleCount === 0 && projApplyRes.after.withSelectableCount === 0,
      "projcache_apply_post_scan_clean",
      JSON.stringify(projApplyRes.after),
    );

    // Non-target records and the non-.json temp file stay byte-identical.
    assert(sha256File(projStandard) === projOriginalSha[projStandard], "projcache_apply_leaves_standard_untouched");
    assert(sha256File(projSuperPmDoc) === projOriginalSha[projSuperPmDoc], "projcache_apply_leaves_superpm_untouched");
    assert(sha256File(projTmp) === projOriginalSha[projTmp], "projcache_apply_ignores_tmp_file");

    // Repaired records: two rows gone, everything else value-identical, no BOM.
    for (const targetPath of [projDafishSelectable, projDafishPlain, projSoftware]) {
      const label = fileNameOf(targetPath);
      const buf = readFileSync(targetPath);
      assertNoUtf8Bom(buf, `projcache-${label}`);
      const doc = JSON.parse(buf.toString("utf8"));
      const rows = doc.record.rows;
      const originalRows = projOriginalDocs[targetPath].record.rows;
      assert(!hasOwn(rows, "agentPreset"), `projcache_removed_agentPreset_${label}`);
      assert(!hasOwn(rows, "agentPresetSelectable"), `projcache_removed_selectable_${label}`);
      assert(doc.version === projOriginalDocs[targetPath].version, `projcache_version_kept_${label}`);
      assert(
        JSON.stringify(doc.record.identity) === JSON.stringify(projOriginalDocs[targetPath].record.identity),
        `projcache_identity_kept_${label}`,
      );
      for (const rowKey of ["title", "titleInput", "tokenUsage", "sessionStats"]) {
        assert(
          JSON.stringify(rows[rowKey]) === JSON.stringify(originalRows[rowKey]),
          `projcache_row_kept_${rowKey}_${label}`,
        );
      }
      const expectedKeys = Object.keys(originalRows)
        .filter((key) => !PROJCACHE_FIXED_ROW_KEYS.includes(key))
        .sort();
      assert(
        JSON.stringify(Object.keys(rows).sort()) === JSON.stringify(expectedKeys),
        `projcache_row_key_set_exact_${label}`,
      );
    }

    // Ledger: valid, no BOM, 3 entries, every backup byte-exact.
    const projManifestPath = join(projcacheBackupDir, MANIFEST_FILENAME);
    assert(existsSync(projManifestPath), "projcache_manifest_written");
    const projManifestBuf = readFileSync(projManifestPath);
    assertNoUtf8Bom(projManifestBuf, "projcache-manifest");
    const projManifest = JSON.parse(projManifestBuf.toString("utf8"));
    assert(projManifest.schemaVersion === 1, "projcache_manifest_schema_1");
    assert(projManifest.kind === PROJCACHE_FIX_KIND, "projcache_manifest_kind", String(projManifest.kind));
    assert(Object.keys(projManifest.entries).length === 3, "projcache_manifest_3_entries", `got ${Object.keys(projManifest.entries).length}`);
    for (const [relPath, entry] of Object.entries(projManifest.entries)) {
      assert(entry.relPath === relPath, `projcache_entry_relPath_${relPath}`);
      assert(entry.backupRelPath === `files/${relPath}`, `projcache_entry_backupRelPath_${relPath}`);
      assert(entry.oldAgentPreset === "dafish-team" || entry.oldAgentPreset === "software-team", `projcache_entry_old_preset_${relPath}`);
      assert(typeof entry.bytes === "number" && entry.bytes > 0, `projcache_entry_bytes_${relPath}`);
      assert(
        sha256File(join(projcacheBackupDir, entry.backupRelPath)) === entry.originalSha256,
        `projcache_entry_backup_sha_${relPath}`,
      );
      assert(entry.originalSha256 === projOriginalSha[join(projcacheDir, relPath)], `projcache_entry_original_sha_${relPath}`);
    }
    assert(
      projManifest.entries["bbbb-dafish-plain.json"].hadSelectable === false
        && projManifest.entries["aaaa-dafish-selectable.json"].hadSelectable === true,
      "projcache_manifest_records_hadSelectable",
    );

    // Re-running is idempotent: nothing to repair and the first-round backups are not overwritten.
    const projBackupShas = Object.fromEntries(
      Object.values(projManifest.entries).map((entry) => [entry.relPath, sha256File(join(projcacheBackupDir, entry.backupRelPath))]),
    );
    const projApplyAgain = applyProjectionCacheFix({
      projcacheDir,
      backupDir: projcacheBackupDir,
      allowWhileRunning: true,
    });
    assert(projApplyAgain.repairedCount === 0, "projcache_second_apply_noop", `got ${projApplyAgain.repairedCount}`);
    assert(projApplyAgain.manifestEntries === 3, "projcache_second_apply_keeps_ledger", `got ${projApplyAgain.manifestEntries}`);
    for (const [relPath, expectedSha] of Object.entries(projBackupShas)) {
      assert(
        sha256File(join(projcacheBackupDir, "files", relPath)) === expectedSha,
        `projcache_second_apply_keeps_backup_${relPath}`,
      );
    }

    // MUTATION PROOF F: a tampered backup must abort the whole rollback before any write.
    const projTamperTarget = join(projcacheBackupDir, "files", "aaaa-dafish-selectable.json");
    const savedProjBackup = readFileSync(projTamperTarget);
    const tamperedProjBackup = Buffer.from(savedProjBackup);
    tamperedProjBackup[0] ^= 0x01;
    writeFileSync(projTamperTarget, tamperedProjBackup);
    let projTamperBlocked = false;
    try {
      rollbackProjectionCacheFix({ backupDir: projcacheBackupDir, allowWhileRunning: true });
    } catch (err) {
      projTamperBlocked = String(err).includes("tampered");
    }
    writeFileSync(projTamperTarget, savedProjBackup);
    assert(projTamperBlocked, "projcache_mutation_tampered_backup_blocks_rollback");

    // Clean rollback: every record (and the ignored temp file) byte-identical again.
    const projRollbackRes = rollbackProjectionCacheFix({ backupDir: projcacheBackupDir, allowWhileRunning: true });
    assert(projRollbackRes.restoredCount === 3, "projcache_rollback_restored_3", `got ${projRollbackRes.restoredCount}`);
    for (const p of projPaths) {
      assert(sha256File(p) === projOriginalSha[p], `projcache_rollback_byte_identical_${fileNameOf(p)}`);
    }

    // Missing directory + corrupt classification contracts.
    const projMissing = scanProjectionCache({ projcacheDir: join(sandbox, "projcache-missing", "sessions") });
    assert(
      projMissing.exists === false
        && projMissing.totalJsonFiles === 0
        && projMissing.staleCount === 0
        && projMissing.withSelectableCount === 0
        && projMissing.corruptFiles === 0
        && Object.keys(projMissing.byPreset).length === 0
        && projMissing.staleFiles.length === 0
        && projMissing.anomalies.length === 0,
      "projcache_scan_missing_dir_contract",
    );
    const projCorruptDir = join(sandbox, "projcache-corrupt");
    mkdirSync(projCorruptDir, { recursive: true });
    writeFileSync(join(projCorruptDir, "broken.json"), "{ \"version\": 7, \"record\": {\n");
    writeFileSync(
      join(projCorruptDir, "bom.json"),
      Buffer.concat([
        Buffer.from([0xEF, 0xBB, 0xBF]),
        Buffer.from(`${JSON.stringify(makeProjectionDoc({ preset: "standard" }))}\n`, "utf8"),
      ]),
    );
    const projCorruptScan = scanProjectionCache({ projcacheDir: projCorruptDir });
    assert(
      projCorruptScan.corruptFiles === 2 && projCorruptScan.staleCount === 0 && projCorruptScan.anomalies.length === 2,
      "projcache_scan_classifies_corrupt_and_bom",
      JSON.stringify({ corrupt: projCorruptScan.corruptFiles, stale: projCorruptScan.staleCount }),
    );

    return {
      status: "PASS",
      runtime: process.version,
      checksPassed: results.length,
      checks: results,
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    mode: null,
    sessionsDir: null,
    projcacheDir: null,
    backupDir: null,
    targets: [...DEFAULT_TARGETS],
    selectedReplacement: DEFAULT_SELECTED_REPLACEMENT,
    batchStage: "all",
    limit: null,
    headerOnly: false,
    backupAll: false,
    allowWhileRunning: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--scan") opts.mode = "scan";
    else if (arg === "--verify-only") opts.mode = "verify-only";
    else if (arg === "--apply") opts.mode = "apply";
    else if (arg === "--rollback") opts.mode = "rollback";
    else if (arg === "--scan-projcache") opts.mode = "scan-projcache";
    else if (arg === "--verify-projcache") opts.mode = "verify-projcache";
    else if (arg === "--apply-projcache") opts.mode = "apply-projcache";
    else if (arg === "--rollback-projcache") opts.mode = "rollback-projcache";
    else if (arg === "--self-test") opts.mode = "self-test";
    else if (arg === "--header-only") opts.headerOnly = true;
    else if (arg === "--backup-all") opts.backupAll = true;
    else if (arg === "--allow-while-running") opts.allowWhileRunning = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--sessions-dir") opts.sessionsDir = argv[++i];
    else if (arg === "--projcache-dir") opts.projcacheDir = argv[++i];
    else if (arg === "--backup-dir") opts.backupDir = argv[++i];
    else if (arg === "--targets") {
      opts.targets = String(argv[++i] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--selected-replacement") opts.selectedReplacement = argv[++i];
    else if (arg === "--batch-stage") opts.batchStage = argv[++i];
    else if (arg === "--limit") opts.limit = Number.parseInt(argv[++i], 10);
    else if (arg === "--help" || arg === "-h") opts.mode = "help";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
}

if (isMainModule()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const sessionsDir = opts.sessionsDir ? resolve(opts.sessionsDir) : join(dshHomeDir(), "sessions");
    const projcacheDir = opts.projcacheDir
      ? resolve(opts.projcacheDir)
      : join(dshHomeDir(), "storages", "session_projcache", "sessions");

    if (!opts.mode || opts.mode === "help") {
      console.log(
        "Usage:\n"
        + "  node scripts/migrate-session-presets.mjs --scan [--sessions-dir <dir>] [--targets a,b] [--header-only]\n"
        + "  node scripts/migrate-session-presets.mjs --verify-only [--sessions-dir <dir>] [--targets a,b]\n"
        + "  node scripts/migrate-session-presets.mjs --apply --backup-dir <dir> [--sessions-dir <dir>] [--batch-stage 5|50|all] [--limit N] [--backup-all] [--allow-while-running]\n"
        + "  node scripts/migrate-session-presets.mjs --rollback --backup-dir <dir> [--allow-while-running]\n"
        + "  node scripts/migrate-session-presets.mjs --scan-projcache [--projcache-dir <dir>] [--targets a,b]\n"
        + "  node scripts/migrate-session-presets.mjs --verify-projcache [--projcache-dir <dir>] [--targets a,b]\n"
        + "  node scripts/migrate-session-presets.mjs --apply-projcache --backup-dir <dir> [--projcache-dir <dir>] [--targets a,b] [--allow-while-running]\n"
        + "  node scripts/migrate-session-presets.mjs --rollback-projcache --backup-dir <dir> [--allow-while-running]\n"
        + "  node scripts/migrate-session-presets.mjs --self-test",
      );
      process.exit(opts.mode === "help" ? 0 : 2);
    }

    if (opts.mode === "self-test") {
      const res = runSelfTest();
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }

    if (opts.mode === "scan") {
      const res = scanSessions({ sessionsDir, targets: opts.targets, headerOnly: opts.headerOnly });
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }

    if (opts.mode === "verify-only") {
      const res = scanSessions({ sessionsDir, targets: opts.targets, headerOnly: false });
      const pass = res.corruptFiles === 0 && res.needsMigrationCount === 0;
      const summary = {
        status: pass ? "PASS" : "FAIL",
        ...res,
      };
      console.log(JSON.stringify(summary, null, 2));
      process.exit(pass ? 0 : 1);
    }

    if (opts.mode === "apply") {
      const res = applyMigration({
        sessionsDir,
        backupDir: opts.backupDir,
        targets: opts.targets,
        selectedReplacement: opts.selectedReplacement,
        batchStage: opts.batchStage,
        limit: opts.limit,
        backupAll: opts.backupAll,
        allowWhileRunning: opts.allowWhileRunning,
      });
      console.log(JSON.stringify({ status: "PASS", ...res }, null, 2));
      process.exit(0);
    }

    if (opts.mode === "rollback") {
      const res = rollbackMigration({
        backupDir: opts.backupDir,
        allowWhileRunning: opts.allowWhileRunning,
      });
      console.log(JSON.stringify({ status: "PASS", ...res }, null, 2));
      process.exit(0);
    }

    if (opts.mode === "scan-projcache") {
      const res = scanProjectionCache({ projcacheDir, targets: opts.targets });
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }

    if (opts.mode === "verify-projcache") {
      const res = scanProjectionCache({ projcacheDir, targets: opts.targets });
      const pass = res.staleCount === 0 && res.withSelectableCount === 0 && res.corruptFiles === 0;
      console.log(JSON.stringify({ status: pass ? "PASS" : "FAIL", ...res }, null, 2));
      process.exit(pass ? 0 : 1);
    }

    if (opts.mode === "apply-projcache") {
      const res = applyProjectionCacheFix({
        projcacheDir,
        backupDir: opts.backupDir,
        targets: opts.targets,
        allowWhileRunning: opts.allowWhileRunning,
      });
      const pass = res.after.staleCount === 0 && res.after.withSelectableCount === 0 && res.after.corruptFiles === 0;
      console.log(JSON.stringify({ status: pass ? "PASS" : "FAIL", ...res }, null, 2));
      process.exit(pass ? 0 : 1);
    }

    if (opts.mode === "rollback-projcache") {
      const res = rollbackProjectionCacheFix({
        backupDir: opts.backupDir,
        allowWhileRunning: opts.allowWhileRunning,
      });
      console.log(JSON.stringify({ status: "PASS", ...res }, null, 2));
      process.exit(0);
    }
  } catch (err) {
    console.error(JSON.stringify({
      status: "FAIL",
      error: err instanceof Error ? err.message : String(err),
    }, null, 2));
    process.exit(1);
  }
}
