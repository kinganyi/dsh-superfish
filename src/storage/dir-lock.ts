/**
 * Atomic cross-process directory lock (`O_CREAT | O_EXCL` via `'wx'`).
 * Prevents dual-process concurrent writes on the same SuperFish dataDir.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export interface LockRecord {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  readonly acquiredAt: string;
}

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

export class DirLock {
  readonly lockPath: string;
  readonly record: LockRecord;
  private released = false;

  private constructor(lockPath: string, record: LockRecord) {
    this.lockPath = lockPath;
    this.record = record;
  }

  static acquire(dataDir: string, lockFileName: string = ".superfish.lock"): DirLock {
    mkdirSync(dataDir, { recursive: true });
    const lockPath = join(dataDir, lockFileName);
    const record: LockRecord = {
      pid: process.pid,
      host: hostname(),
      token: randomBytes(16).toString("hex"),
      acquiredAt: new Date().toISOString(),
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
        if (existing && existing.host === hostname() && !isPidAlive(existing.pid)) {
          // Stale lock left by a crashed process on this machine: reclaim once.
          try {
            unlinkSync(lockPath);
            continue;
          } catch {
            // Someone else raced us; fall through to busy error.
          }
        }
        throw new DirLockError(
          "DATA_DIR_LOCKED",
          `SuperFish data directory is locked by pid=${String(existing?.pid ?? "unknown")} (${lockPath})`,
          existing,
        );
      }
    }

    throw new DirLockError("DATA_DIR_LOCKED", `Failed to acquire lock after stale reclaim: ${lockPath}`);
  }

  isHeld(): boolean {
    if (this.released || !existsSync(this.lockPath)) return false;
    const current = readLockRecord(this.lockPath);
    return current?.token === this.record.token;
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      const current = readLockRecord(this.lockPath);
      if (current && current.token === this.record.token) {
        unlinkSync(this.lockPath);
      }
    } catch {
      // Best-effort cleanup on shutdown.
    }
  }
}
