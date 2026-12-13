/**
 * Atomic cross-process directory lock (`O_CREAT | O_EXCL` via `'wx'`).
 * Prevents dual-process concurrent writes on the same SuperFish dataDir.
 *
 * Hardening invariants:
 *  - Stale/corrupt lock reclamation requires an exclusive `.reap-claim.lock` ticket
 *    (`O_CREAT | O_EXCL`), re-reading the lock record inside the claim to eliminate TOCTOU races.
 *  - Stale `.reap-claim.lock` tickets older than `claimStaleMs` (default 30s) are safely reaped.
 *  - Corrupt/0-byte lock files (e.g., SIGKILL mid-write) older than `corruptGraceMs` (default 5000ms)
 *    are safely reclaimed under the `.reap-claim.lock` ticket.
 *  - `DirLockError` messages always expose holder `pid`, `host`, and `acquiredAt` for diagnosis.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { nowIso } from "../domain/ids.ts";

export interface LockRecord {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  readonly acquiredAt: string;
}

export interface DirLockAcquireOptions {
  /** Grace period (ms) before a corrupt/unparseable lock file is considered dead (default 5000ms). */
  readonly corruptGraceMs?: number;
  /** Expiry (ms) for an abandoned `.reap-claim.lock` ticket (default 30000ms). */
  readonly claimStaleMs?: number;
}

const DEFAULT_CORRUPT_GRACE_MS = 5_000;
const DEFAULT_CLAIM_STALE_MS = 30_000;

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

function readLockRecord(lockPath: string): LockRecord | null {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockRecord>;
    if (
      typeof parsed.pid === "number"
      && typeof parsed.host === "string"
      && typeof parsed.token === "string"
      && typeof parsed.acquiredAt === "string"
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

function tryAcquireReapClaim(claimPath: string, claimStaleMs: number): boolean {
  const claimPayload = `${JSON.stringify({ pid: process.pid, host: hostname(), at: nowIso() })}\n`;
  for (let i = 0; i < 2; i += 1) {
    try {
      const fd = openSync(claimPath, "wx", 0o600);
      try {
        writeSync(fd, claimPayload, 0, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") return false;
      try {
        const st = statSync(claimPath);
        if (Date.now() - st.mtimeMs >= claimStaleMs) {
          unlinkSync(claimPath);
          continue;
        }
      } catch {
        // Claim vanished between EEXIST and stat; retry once.
        continue;
      }
      return false;
    }
  }
  return false;
}

function safeUnlink(targetPath: string): void {
  try {
    unlinkSync(targetPath);
  } catch {
    // Best-effort cleanup
  }
}

function tryReapStaleOrCorruptLock(
  lockPath: string,
  observed: LockRecord | null,
  corruptGraceMs: number,
  claimStaleMs: number,
): boolean {
  const localHost = hostname();
  const observedIsStaleDeadPid =
    observed !== null && observed.host === localHost && !isPidAlive(observed.pid);

  let observedIsExpiredCorrupt = false;
  if (observed === null) {
    try {
      const st = statSync(lockPath);
      observedIsExpiredCorrupt = Date.now() - st.mtimeMs >= corruptGraceMs;
    } catch {
      // Lock file already disappeared — caller can retry acquire immediately
      return true;
    }
  }

  if (!observedIsStaleDeadPid && !observedIsExpiredCorrupt) {
    return false;
  }

  const claimPath = `${lockPath}.reap-claim.lock`;
  if (!tryAcquireReapClaim(claimPath, claimStaleMs)) {
    return false;
  }

  try {
    // Re-read inside exclusive reap claim to eliminate TOCTOU races
    const current = readLockRecord(lockPath);
    if (observedIsStaleDeadPid && observed !== null) {
      if (
        current !== null
        && current.pid === observed.pid
        && current.token === observed.token
        && current.host === localHost
        && !isPidAlive(current.pid)
      ) {
        safeUnlink(lockPath);
        return true;
      }
      return !existsSync(lockPath);
    }

    if (observedIsExpiredCorrupt) {
      if (current === null) {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs >= corruptGraceMs) {
            safeUnlink(lockPath);
            return true;
          }
        } catch {
          return true;
        }
      }
      return false;
    }
    return false;
  } finally {
    safeUnlink(claimPath);
  }
}

export class DirLock {
  readonly lockPath: string;
  readonly record: LockRecord;
  private released = false;

  private constructor(lockPath: string, record: LockRecord) {
    this.lockPath = lockPath;
    this.record = record;
  }

  static acquire(
    dataDir: string,
    lockFileName: string = ".superfish.lock",
    options: DirLockAcquireOptions = {},
  ): DirLock {
    mkdirSync(dataDir, { recursive: true });
    const lockPath = join(dataDir, lockFileName);
    const corruptGraceMs = Math.max(0, options.corruptGraceMs ?? DEFAULT_CORRUPT_GRACE_MS);
    const claimStaleMs = Math.max(0, options.claimStaleMs ?? DEFAULT_CLAIM_STALE_MS);

    const record: LockRecord = {
      pid: process.pid,
      host: hostname(),
      token: randomBytes(16).toString("hex"),
      acquiredAt: nowIso(),
    };
    const payload = `${JSON.stringify(record)}\n`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeSync(fd, payload, 0, "utf8");
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        return new DirLock(lockPath, record);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw err;

        const existing = readLockRecord(lockPath);
        if (attempt === 0 && tryReapStaleOrCorruptLock(lockPath, existing, corruptGraceMs, claimStaleMs)) {
          continue;
        }
        const latest = readLockRecord(lockPath) ?? existing;
        throw new DirLockError(
          "DATA_DIR_LOCKED",
          `SuperFish data directory is locked by ${formatHolderInfo(latest)} (${lockPath})`,
          latest,
        );
      }
    }

    const latest = readLockRecord(lockPath);
    throw new DirLockError(
      "DATA_DIR_LOCKED",
      `Failed to acquire lock after stale reclaim (${formatHolderInfo(latest)}, ${lockPath})`,
      latest,
    );
  }

  isHeld(): boolean {
    if (this.released || !existsSync(this.lockPath)) return false;
    const current = readLockRecord(this.lockPath);
    return current?.pid === this.record.pid && current?.token === this.record.token;
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      const current = readLockRecord(this.lockPath);
      if (current && current.pid === this.record.pid && current.token === this.record.token) {
        unlinkSync(this.lockPath);
      }
    } catch {
      // Best-effort cleanup on shutdown.
    }
  }
}
