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
 *   node scripts/migrate-session-presets.mjs --self-test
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

function enforceDesktopNotRunning(sessionsDir, { allowWhileRunning = false } = {}) {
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
    else if (arg === "--self-test") opts.mode = "self-test";
    else if (arg === "--header-only") opts.headerOnly = true;
    else if (arg === "--backup-all") opts.backupAll = true;
    else if (arg === "--allow-while-running") opts.allowWhileRunning = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--sessions-dir") opts.sessionsDir = argv[++i];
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

    if (!opts.mode || opts.mode === "help") {
      console.log(
        "Usage:\n"
        + "  node scripts/migrate-session-presets.mjs --scan [--sessions-dir <dir>] [--targets a,b] [--header-only]\n"
        + "  node scripts/migrate-session-presets.mjs --verify-only [--sessions-dir <dir>] [--targets a,b]\n"
        + "  node scripts/migrate-session-presets.mjs --apply --backup-dir <dir> [--sessions-dir <dir>] [--batch-stage 5|50|all] [--limit N] [--backup-all] [--allow-while-running]\n"
        + "  node scripts/migrate-session-presets.mjs --rollback --backup-dir <dir> [--allow-while-running]\n"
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
  } catch (err) {
    console.error(JSON.stringify({
      status: "FAIL",
      error: err instanceof Error ? err.message : String(err),
    }, null, 2));
    process.exit(1);
  }
}
