/**
 * Atomic cross-process directory lock (`O_CREAT | O_EXCL` via `'wx'`).
 * Prevents dual-process concurrent writes on the same SuperFish dataDir.
 *
 * Hardening invariants (v2.11 / audit O-09):
 *  - Lock identity is the random `token`; liveness is NOT inferred from a bare PID. Protocol-2
 *    records also carry the holder's `processStartTime`; a live PID whose start time differs is a
 *    reused PID (stale lock), and a fresh `leaseTtlMs` heartbeat (the lock file's mtime, touched by
 *    the holder with a token-checked `utimesSync`) protects a genuinely live holder when the
 *    process-start-time probe is unavailable.
 *  - Stale/corrupt lock reclamation requires an exclusive `.reap-claim.lock` ticket. Taking over a
 *    stale ticket is a rename-to-quarantine + byte-identical verification, never `unlink`-by-path;
 *    releasing a claim checks the owner token, so one reaper can never delete another's ticket.
 *  - The lock itself is removed with an atomic rename to a unique quarantine name followed by a
 *    raw-bytes compare-and-swap check (and restored via a no-overwrite hard link on mismatch).
 *    A lock that changed after observation is therefore never unlinked.
 *  - Corrupt/0-byte lock files (e.g., SIGKILL mid-write) older than `corruptGraceMs` (default 5000ms)
 *    are reclaimed under the ticket; a failed creation write cleans up the empty lock file.
 *  - `DirLockError` messages always expose holder `pid`, `host`, and `acquiredAt` for diagnosis.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { nowIso } from "../domain/ids.ts";

export interface LockRecord {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  readonly acquiredAt: string;
  /** Protocol 2+: `processStartTime` identity + heartbeat lease fields are present. */
  readonly protocol?: number;
  /** Epoch ms (own-clock estimate) when the holding process started. */
  readonly processStartTime?: number;
  readonly heartbeatIntervalMs?: number;
  readonly leaseTtlMs?: number;
}

/** Reclaim decision points exposed for deterministic race tests (synchronous, diagnostic only). */
export type DirLockReclaimPhase = "claim-stale-observed" | "claim-acquired";

export interface DirLockAcquireOptions {
  /** Grace period (ms) before a corrupt/unparseable lock file is considered dead (default 5000ms). */
  readonly corruptGraceMs?: number;
  /** Expiry (ms) for an abandoned `.reap-claim.lock` ticket (default 30000ms). */
  readonly claimStaleMs?: number;
  /** How often the holder refreshes the lock-file mtime heartbeat (default 5000ms). */
  readonly heartbeatIntervalMs?: number;
  /** Lease TTL after which a holder with unverifiable process identity is presumed dead (default 60000ms). */
  readonly leaseTtlMs?: number;
  /** Override for the cross-platform process-start-time probe (tests / embedding). */
  readonly getProcessStartTime?: (pid: number) => number | null;
  /** Diagnostic/test seam invoked synchronously while reclaiming a stale lock. */
  readonly onReclaimPhase?: (phase: DirLockReclaimPhase) => void;
}

const DEFAULT_CORRUPT_GRACE_MS = 5_000;
const DEFAULT_CLAIM_STALE_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_LEASE_TTL_MS = 60_000;
const LOCK_PROTOCOL = 2;
const PROCESS_START_TOLERANCE_MS = 5_000;
const PROCESS_START_CACHE_TTL_MS = 2_000;

/**
 * Own-process start time. Computed once at module load so repeated acquisitions by the same
 * process compare equal (`Date.now() - process.uptime()*1000` is only ms-stable).
 */
const SELF_PROCESS_START_MS = Date.now() - Math.round(process.uptime() * 1000);

export class DirLockError extends Error {
  readonly code: string;
  readonly holder: LockRecord | null;

  constructor(code: string, message: string, holder: LockRecord | null = null) {
    super(`[${code}] ${message}`);
    this.name = "DirLockError";
    this.code = code;
    this.holder = holder;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists owned by another user; ESRCH means dead.
    return code === "EPERM";
  }
}

function parseWmiCimDate(raw: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,6}))?([+-])(\d{3})$/.exec(raw.trim());
  if (!m) return null;
  const millis = m[7] ? Number(`${m[7]}000`.slice(0, 3)) : 0;
  const base = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), millis);
  const offsetMinutes = Number(m[9]) * (m[8] === "-" ? -1 : 1);
  return base - offsetMinutes * 60_000;
}

const WMI_PROCESS_START_JS = String.raw`var pid = parseInt(WScript.Arguments.Item(0), 10);
if (!(pid > 0)) { WScript.Quit(2); }
var svc = GetObject("winmgmts:{impersonationLevel=impersonate}!\\\\.\\root\\cimv2");
var col = svc.ExecQuery("SELECT ProcessId, CreationDate FROM Win32_Process WHERE ProcessId=" + pid);
var e = new Enumerator(col);
if (e.atEnd()) { WScript.Quit(3); }
var p = e.item();
WScript.StdOut.Write("SF_PID_START:" + String(p.CreationDate || ""));
WScript.Quit(0);
`;

/** Windows: query the real creation time of `pid` via WSH/WMI (cscript; no PowerShell cold start). */
function queryWindowsProcessStartMs(pid: number): number | null {
  let dir: string | null = null;
  try {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const preferred = join(systemRoot, "System32", "cscript.exe");
    const cscript = existsSync(preferred) ? preferred : "cscript.exe";
    dir = mkdtempSync(join(tmpdir(), "sf-dirlock-pid-"));
    const scriptPath = join(dir, "proc-start.js");
    writeFileSync(scriptPath, WMI_PROCESS_START_JS, "utf8");
    const res = spawnSync(cscript, ["//nologo", "//E:JScript", "//T:8", scriptPath, String(pid)], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 9_000,
      maxBuffer: 64 * 1024,
    });
    if (!res || res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
    const m = /SF_PID_START:([^\r\n]+)/.exec(res.stdout);
    return m ? parseWmiCimDate(m[1]) : null;
  } catch {
    return null;
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

/** Linux: `/proc/<pid>/stat` starttime ticks + `/proc/stat` btime (fast, no child process). */
function queryLinuxProcessStartMs(pid: number): number | null {
  try {
    const statRaw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = statRaw.slice(statRaw.lastIndexOf(")") + 2).split(" ");
    const startTicks = Number(fields[19]); // field 22 (starttime), USER_HZ = 100
    const btimeMatch = /^btime\s+(\d+)/m.exec(readFileSync("/proc/stat", "utf8"));
    if (Number.isFinite(startTicks) && btimeMatch) {
      return Number(btimeMatch[1]) * 1000 + Math.round(startTicks * 10);
    }
  } catch {
    // fall through to ps
  }
  return null;
}

/** POSIX fallback (macOS / BSD): `ps -p <pid> -o lstart=`. */
function queryPsProcessStartMs(pid: number): number | null {
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 1_500,
      maxBuffer: 64 * 1024,
    });
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim().length > 0) {
      const parsed = Date.parse(res.stdout.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch {
    // probe unavailable
  }
  return null;
}

const processStartCache = new Map<number, { readonly at: number; readonly value: number | null }>();

/** Cross-platform, best-effort process create-time probe. Returns null when it cannot prove identity. */
function resolveProcessStartTimeMs(pid: number, override?: (pid: number) => number | null): number | null {
  if (override) return override(pid);
  if (pid === process.pid) return SELF_PROCESS_START_MS;
  const cached = processStartCache.get(pid);
  if (cached && Date.now() - cached.at < PROCESS_START_CACHE_TTL_MS) return cached.value;
  let value: number | null = null;
  if (process.platform === "linux") {
    value = queryLinuxProcessStartMs(pid) ?? queryPsProcessStartMs(pid);
  } else if (process.platform === "win32") {
    value = queryWindowsProcessStartMs(pid);
  } else {
    value = queryPsProcessStartMs(pid);
  }
  processStartCache.set(pid, { at: Date.now(), value });
  return value;
}

function readRawText(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function parseLockRecord(raw: string | null): LockRecord | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LockRecord> | null;
    if (
      parsed !== null
      && typeof parsed === "object"
      && typeof parsed.pid === "number"
      && Number.isInteger(parsed.pid)
      && parsed.pid > 0
      && typeof parsed.host === "string"
      && typeof parsed.token === "string"
      && parsed.token.length > 0
      && typeof parsed.acquiredAt === "string"
      && (parsed.protocol === undefined || (typeof parsed.protocol === "number" && Number.isFinite(parsed.protocol)))
      && (parsed.processStartTime === undefined
        || (typeof parsed.processStartTime === "number" && Number.isFinite(parsed.processStartTime)))
      && (parsed.heartbeatIntervalMs === undefined || typeof parsed.heartbeatIntervalMs === "number")
      && (parsed.leaseTtlMs === undefined || typeof parsed.leaseTtlMs === "number")
    ) {
      return parsed as LockRecord;
    }
    return null;
  } catch {
    return null;
  }
}

function formatHolderInfo(holder: LockRecord | null): string {
  if (!holder) return "pid=unknown host=unknown acquiredAt=unknown";
  return `pid=${String(holder.pid)} host=${holder.host} acquiredAt=${holder.acquiredAt}`;
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // environments without SharedArrayBuffer just skip the short backoff
  }
}

/** Windows: rename may briefly fail (EPERM/EBUSY/EACCES) while an indexer/AV holds the file. */
function renameWithRetrySync(from: string, to: string, attempts = 6): void {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === undefined || !["EPERM", "EBUSY", "EACCES"].includes(code)) throw error;
      if (i < attempts - 1) sleepSync(10 * (i + 1));
    }
  }
  throw lastError;
}

/** Write the full payload to `fd` (writeSync may legally return a short count). */
function writeAllSync(fd: number, payload: string): void {
  const buf = Buffer.from(payload, "utf8");
  let offset = 0;
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset);
  }
}

/** `open('wx')` + full write + fsync. Cleans up its own empty file if the write fails. */
function createExclusiveFile(filePath: string, payload: string): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw err;
  }
  let open = true;
  try {
    writeAllSync(fd, payload);
    fsyncSync(fd);
    closeSync(fd);
    open = false;
    return true;
  } catch (err) {
    if (open) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(filePath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function safeUnlink(targetPath: string): void {
  try {
    unlinkSync(targetPath);
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Put a quarantined file back without ever overwriting the path (CAS restore). Uses a hard link
 * (`link` is atomic and fails with EEXIST if a new file took the name), falling back to an
 * exclusive copy only when hard links are unavailable.
 */
function restoreQuarantinedFile(quarantinePath: string, targetPath: string): void {
  let restored = false;
  try {
    linkSync(quarantinePath, targetPath);
    restored = true;
  } catch {
    // target exists or hard links unsupported — try exclusive copy only if the name is still free
  }
  if (!restored && !existsSync(targetPath)) {
    try {
      const copyPayload = readFileSync(quarantinePath);
      const fd = openSync(targetPath, "wx", 0o600);
      try {
        let offset = 0;
        while (offset < copyPayload.length) {
          offset += writeSync(fd, copyPayload, offset, copyPayload.length - offset);
        }
        fsyncSync(fd);
        restored = true;
      } finally {
        closeSync(fd);
      }
    } catch {
      // never overwrite an existing path; the original holder will fail its isHeld check
    }
  }
  // Only drop the quarantined copy once the name is occupied again by identical bytes.
  if (restored || existsSync(targetPath)) safeUnlink(quarantinePath);
}

/** Rename `targetPath` to a unique quarantine name and unlink only if its bytes still equal `expectedRaw`. */
function removeFileCas(targetPath: string, expectedRaw: string): boolean {
  const quarantinePath = `${targetPath}.del-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameWithRetrySync(targetPath, quarantinePath);
  } catch {
    return false;
  }
  if (readRawText(quarantinePath) !== expectedRaw) {
    restoreQuarantinedFile(quarantinePath, targetPath);
    return false;
  }
  safeUnlink(quarantinePath);
  return true;
}

interface LockObservation {
  readonly exists: boolean;
  readonly raw: string | null;
  readonly record: LockRecord | null;
  readonly mtimeMs: number | null;
}

function observeLock(lockPath: string): LockObservation {
  let mtimeMs: number | null = null;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { exists: false, raw: null, record: null, mtimeMs: null };
    }
    // stat failed for another reason — continue and fail closed below
  }
  let raw: string | null = null;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { exists: false, raw: null, record: null, mtimeMs: null };
    }
    raw = null;
  }
  return { exists: true, raw, record: parseLockRecord(raw), mtimeMs };
}

interface ReclaimContext {
  readonly localHost: string;
  readonly corruptGraceMs: number;
  readonly claimStaleMs: number;
  readonly leaseTtlMs?: number;
  readonly getProcessStartTime?: (pid: number) => number | null;
  readonly onReclaimPhase?: (phase: DirLockReclaimPhase) => void;
}

/**
 * Decide whether the observed lock belongs to a dead/reused holder.
 *   - dead PID -> stale;
 *   - live PID + matching recorded process start time -> alive (never stolen on stale heartbeat);
 *   - live PID + mismatching start time -> stale (PID reuse);
 *   - live PID + unavailable/absent start time (protocol 2) -> mtime heartbeat lease;
 *   - a bare PID is never trusted indefinitely: legacy records (no protocol) with a live local
 *     PID also fall through to the mtime lease (fresh = alive, expired = stale). Remote-host
 *     legacy records stay fail-closed because their heartbeat cannot be observed reliably.
 */
function isLockStale(observed: LockObservation, ctx: ReclaimContext): boolean {
  if (!observed.exists || observed.raw === null) return false;
  const rec = observed.record;
  if (rec === null) {
    return observed.mtimeMs !== null && Date.now() - observed.mtimeMs >= ctx.corruptGraceMs;
  }
  const isLocalHost = rec.host === ctx.localHost;
  if (isLocalHost) {
    if (!isPidAlive(rec.pid)) return true;
    const recordedStart = typeof rec.processStartTime === "number" && Number.isFinite(rec.processStartTime)
      ? rec.processStartTime
      : null;
    if (recordedStart !== null) {
      const actualStart = resolveProcessStartTimeMs(rec.pid, ctx.getProcessStartTime);
      if (actualStart !== null) {
        return Math.abs(actualStart - recordedStart) > PROCESS_START_TOLERANCE_MS;
      }
    }
  } else if ((rec.protocol ?? 0) < LOCK_PROTOCOL) {
    // legacy remote-host lock: cannot probe, preserve old fail-closed behaviour
    return false;
  }
  if (observed.mtimeMs === null) return false;
  // The lease recorded by the holder governs; a reaper option is only a fallback for records
  // that predate the protocol-2 lease fields.
  const recordedTtl = typeof rec.leaseTtlMs === "number" && Number.isFinite(rec.leaseTtlMs) && rec.leaseTtlMs >= 0
    ? rec.leaseTtlMs
    : null;
  const leaseTtlMs = Math.max(0, recordedTtl ?? ctx.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
  const ageMs = Date.now() - observed.mtimeMs;
  return ageMs > leaseTtlMs || ageMs < -leaseTtlMs;
}

function isOwnedClaim(raw: string | null, token: string): boolean {
  if (raw === null) return false;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    return parsed.token === token && parsed.pid === process.pid;
  } catch {
    return false;
  }
}

/**
 * Acquire the advisory reclaim ticket. Stale takeover is atomic: rename to a unique quarantine
 * name, compare the quarantined bytes with the observed stale ticket, restore on mismatch.
 */
function tryAcquireReapClaim(claimPath: string, token: string, ctx: ReclaimContext): boolean {
  const payload = `${JSON.stringify({
    pid: process.pid,
    host: ctx.localHost,
    token,
    at: nowIso(),
    protocol: LOCK_PROTOCOL,
    processStartTime: SELF_PROCESS_START_MS,
  })}\n`;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (createExclusiveFile(claimPath, payload)) return true;

    let raw: string | null;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(claimPath).mtimeMs;
      raw = readFileSync(claimPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      return false;
    }
    if (Date.now() - mtimeMs < ctx.claimStaleMs) return false;

    ctx.onReclaimPhase?.("claim-stale-observed");
    const quarantinePath = `${claimPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      renameWithRetrySync(claimPath, quarantinePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      return false;
    }
    if (readRawText(quarantinePath) !== raw) {
      // Captured a ticket written by a concurrent reaper after we observed the stale one:
      // put the fresh ticket back untouched and back off (never unlink it by path).
      restoreQuarantinedFile(quarantinePath, claimPath);
      return false;
    }
    safeUnlink(quarantinePath);
  }
  return false;
}

function releaseReapClaim(claimPath: string, token: string): void {
  const dir = dirname(claimPath);
  const base = basename(claimPath);
  for (let pass = 0; pass < 6; pass += 1) {
    const raw = readRawText(claimPath);
    if (raw !== null) {
      if (!isOwnedClaim(raw, token)) return;
      // CAS lost a concurrent race (another reaper renamed the ticket in between): fall through
      // to the quarantine sweep and retry, instead of leaving our ticket to be restored later.
      if (removeFileCas(claimPath, raw)) return;
    }
    // A concurrent stale-ticket takeover may have temporarily renamed our still-owned ticket to
    // `<claim>.stale-*` / `<claim>.del-*`. Reclaim that copy so it cannot be restored after we
    // return and linger as an orphan that blocks the next acquisition for claimStaleMs.
    let removedOwnQuarantine = false;
    try {
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(`${base}.stale-`) && !name.startsWith(`${base}.del-`)) continue;
        const candidate = join(dir, name);
        if (!isOwnedClaim(readRawText(candidate), token)) continue;
        safeUnlink(candidate);
        removedOwnQuarantine = true;
      }
    } catch {
      // directory unreadable — nothing more we can do
    }
    if (!removedOwnQuarantine) {
      if (raw === null) return;
      sleepSync(2);
    }
  }
}

function tryReclaimStaleOrCorruptLock(
  lockPath: string,
  observed: LockObservation,
  ctx: ReclaimContext,
): boolean {
  if (!observed.exists || observed.raw === null) return true;
  const claimPath = `${lockPath}.reap-claim.lock`;
  const claimToken = randomBytes(12).toString("hex");
  if (!tryAcquireReapClaim(claimPath, claimToken, ctx)) return false;
  try {
    ctx.onReclaimPhase?.("claim-acquired");
    // CAS 1: the file must still hold the exact bytes we classified as stale/dead.
    const current = observeLock(lockPath);
    if (!current.exists) return true;
    if (current.raw !== observed.raw) return false;
    if (!isLockStale(current, ctx)) return false;

    // CAS 2: atomically move the observed inode away, then verify what we actually moved.
    const quarantinePath = `${lockPath}.reap-${process.pid}-${randomBytes(5).toString("hex")}`;
    try {
      renameWithRetrySync(lockPath, quarantinePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return true;
      return false;
    }
    if (readRawText(quarantinePath) !== observed.raw) {
      restoreQuarantinedFile(quarantinePath, lockPath);
      return false;
    }
    safeUnlink(quarantinePath);
    return true;
  } finally {
    releaseReapClaim(claimPath, claimToken);
  }
}

export class DirLock {
  readonly lockPath: string;
  readonly record: LockRecord;
  private released = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly heartbeatIntervalMs: number;

  private constructor(lockPath: string, record: LockRecord, heartbeatIntervalMs: number) {
    this.lockPath = lockPath;
    this.record = record;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
  }

  static acquire(
    dataDir: string,
    lockFileName: string = ".superfish.lock",
    options: DirLockAcquireOptions = {},
  ): DirLock {
    mkdirSync(dataDir, { recursive: true });
    const lockPath = join(dataDir, lockFileName);
    const localHost = hostname();
    const corruptGraceMs = Math.max(0, options.corruptGraceMs ?? DEFAULT_CORRUPT_GRACE_MS);
    const claimStaleMs = Math.max(0, options.claimStaleMs ?? DEFAULT_CLAIM_STALE_MS);
    const heartbeatIntervalMs = Math.max(20, Math.floor(options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS));
    const leaseTtlMs = Math.max(
      heartbeatIntervalMs * 3,
      Math.floor(options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS),
    );

    const record: LockRecord = {
      pid: process.pid,
      host: localHost,
      token: randomBytes(16).toString("hex"),
      acquiredAt: nowIso(),
      protocol: LOCK_PROTOCOL,
      processStartTime: SELF_PROCESS_START_MS,
      heartbeatIntervalMs,
      leaseTtlMs,
    };
    const payload = `${JSON.stringify(record)}\n`;
    const ctx: ReclaimContext = {
      localHost,
      corruptGraceMs,
      claimStaleMs,
      leaseTtlMs: options.leaseTtlMs,
      getProcessStartTime: options.getProcessStartTime,
      onReclaimPhase: options.onReclaimPhase,
    };

    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        if (createExclusiveFile(lockPath, payload)) {
          const lock = new DirLock(lockPath, record, heartbeatIntervalMs);
          lock.startHeartbeat();
          return lock;
        }
      } catch (err) {
        throw err;
      }

      const observed = observeLock(lockPath);
      if (!observed.exists) continue; // vanished between EEXIST and read — retry acquisition
      if (isLockStale(observed, ctx)) {
        if (tryReclaimStaleOrCorruptLock(lockPath, observed, ctx)) continue;
      }
      const latest = parseLockRecord(readRawText(lockPath)) ?? observed.record;
      throw new DirLockError(
        "DATA_DIR_LOCKED",
        `SuperFish data directory is locked by ${formatHolderInfo(latest)} (${lockPath})`,
        latest,
      );
    }

    const latest = parseLockRecord(readRawText(lockPath));
    throw new DirLockError(
      "DATA_DIR_LOCKED",
      `Failed to acquire lock after stale reclaim (${formatHolderInfo(latest)}, ${lockPath})`,
      latest,
    );
  }

  private startHeartbeat(): void {
    if (this.heartbeatIntervalMs <= 0) return;
    const timer = setInterval(() => this.touchHeartbeat(), this.heartbeatIntervalMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.heartbeatTimer = timer;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Heartbeat = token-checked `utimesSync` on the lock file. The record JSON is never rewritten,
   * so concurrent readers can only ever see the complete record; if another owner replaced the
   * lock we stop beating and never touch their file timestamps again.
   */
  private touchHeartbeat(): void {
    if (this.released) return;
    const raw = readRawText(this.lockPath);
    const current = parseLockRecord(raw);
    if (current === null || !this.matchesRecord(current)) {
      this.stopHeartbeat();
      return;
    }
    try {
      const now = new Date();
      utimesSync(this.lockPath, now, now);
    } catch {
      // best-effort: a transient utimes failure must never crash the holder
    }
  }

  private matchesRecord(current: LockRecord): boolean {
    return current.pid === this.record.pid
      && current.host === this.record.host
      && current.token === this.record.token;
  }

  isHeld(): boolean {
    if (this.released) return false;
    const current = parseLockRecord(readRawText(this.lockPath));
    return current !== null && this.matchesRecord(current);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.stopHeartbeat();
    try {
      const raw = readRawText(this.lockPath);
      const current = parseLockRecord(raw);
      if (raw !== null && current !== null && this.matchesRecord(current)) {
        removeFileCas(this.lockPath, raw);
      }
    } catch {
      // Best-effort cleanup on shutdown.
    }
  }
}
