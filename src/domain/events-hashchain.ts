/**
 * Pure TypeScript implementation of SuperFish v1 `sf_events` hash-chain & secret redaction.
 *
 * Byte-for-byte compatible with Python `superfish.core.eventlog`:
 * - `GENESIS_HASH = "sha256:" + "0".repeat(64)`
 * - `canonicalJson`: recursively sorted object keys, compact `,` and `:`, raw UTF-8
 *   (no ASCII escaping — matches Python `json.dumps(..., sort_keys=True, separators=(",", ":"), ensure_ascii=False)`).
 * - `computeEventHash`: `"sha256:" + sha256(canonicalJson(material))`
 */
import { createHash } from "node:crypto";

export const GENESIS_HASH = `sha256:${"0".repeat(64)}`;
export const EVENT_SCHEMA = "sfevt@1";

export const SECRET_KEY_NAMES: ReadonlySet<string> = new Set([
  "token",
  "secret",
  "password",
  "passwd",
  "api_key",
  "apikey",
  "access_token",
  "refresh_token",
  "private_key",
  "authorization",
  "bearer",
  "cookie",
  "credential",
  "credentials",
]);

const SECRET_KEY_PATTERN =
  /secret|token|password|passwd|api[_-]?key|private[_-]?key|credential|authorization|bearer|cookie/i;

function canonicalJsonInner(value: unknown, seen: WeakSet<object>): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`canonicalJson: non-finite number ${String(value)}`);
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "object") {
    if (seen.has(value)) {
      throw new Error("canonicalJson: circular reference detected");
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJsonInner(item, seen)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      const parts: string[] = [];
      for (const k of keys) {
        if (record[k] === undefined) continue;
        parts.push(`${JSON.stringify(k)}:${canonicalJsonInner(record[k], seen)}`);
      }
      return `{${parts.join(",")}}`;
    } finally {
      seen.delete(value);
    }
  }
  throw new Error(`canonicalJson: unsupported type ${typeof value}`);
}

/**
 * Canonical JSON serialization matching Python `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
 * Note: JSON numbers match standard finite JS/Python serialization; strings preserve UTF-8 verbatim.
 * Object keys with `undefined` values are omitted (matching `JSON.stringify`); circular references throw.
 */
export function canonicalJson(value: unknown): string {
  return canonicalJsonInner(value, new WeakSet<object>());
}

export interface EventHashInput {
  readonly event_id: string;
  readonly ts: string;
  readonly type: string;
  readonly actor: unknown;
  readonly subject: unknown;
  readonly payload: unknown;
  readonly cause_event_id: string | null;
  readonly refs: unknown;
  readonly schema: string;
  readonly trace: unknown;
  readonly prev_hash: string;
}

export interface StoredEventRow {
  readonly seq: number;
  readonly event_id: string;
  readonly ts: string;
  readonly type: string;
  readonly payload: string;
  readonly cause_event_id: string | null;
  readonly refs: string;
  readonly schema: string;
  readonly trace: string;
  readonly prev_hash: string;
  readonly hash: string;
  readonly actor: string;
  readonly subject: string;
}

export function computeEventHash(input: EventHashInput): string {
  const material = {
    event_id: input.event_id,
    ts: input.ts,
    type: input.type,
    actor: input.actor,
    subject: input.subject,
    payload: input.payload,
    cause_event_id: input.cause_event_id ?? null,
    refs: input.refs,
    schema: input.schema,
    trace: input.trace,
    prev_hash: input.prev_hash,
  };
  const serialized = canonicalJson(material);
  const digest = createHash("sha256").update(Buffer.from(serialized, "utf8")).digest("hex");
  return `sha256:${digest}`;
}

export interface HashChainVerification {
  readonly ok: boolean;
  readonly total: number;
  readonly verified: number;
  readonly headSeq: number;
  readonly headHash: string;
  readonly firstBrokenSeq: number | null;
  readonly reason: string | null;
}

export function verifyEventChain(rows: Iterable<StoredEventRow>): HashChainVerification {
  let expectedPrev = GENESIS_HASH;
  let total = 0;
  let verified = 0;
  let headSeq = 0;
  let headHash = GENESIS_HASH;

  for (const row of rows) {
    total += 1;
    if (row.prev_hash !== expectedPrev) {
      return {
        ok: false,
        total,
        verified,
        headSeq,
        headHash,
        firstBrokenSeq: row.seq,
        reason: `prev_hash mismatch at seq=${row.seq}: expected ${expectedPrev.slice(0, 18)}, got ${row.prev_hash.slice(0, 18)}`,
      };
    }
    let computed: string;
    try {
      computed = computeEventHash({
        event_id: row.event_id,
        ts: row.ts,
        type: row.type,
        actor: JSON.parse(row.actor),
        subject: JSON.parse(row.subject),
        payload: JSON.parse(row.payload),
        cause_event_id: row.cause_event_id,
        refs: JSON.parse(row.refs),
        schema: row.schema,
        trace: JSON.parse(row.trace),
        prev_hash: row.prev_hash,
      });
    } catch (err) {
      return {
        ok: false,
        total,
        verified,
        headSeq,
        headHash,
        firstBrokenSeq: row.seq,
        reason: `invalid JSON at seq=${row.seq}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (computed !== row.hash) {
      return {
        ok: false,
        total,
        verified,
        headSeq,
        headHash,
        firstBrokenSeq: row.seq,
        reason: `hash mismatch at seq=${row.seq}: computed ${computed.slice(0, 18)}, stored ${row.hash.slice(0, 18)}`,
      };
    }
    verified += 1;
    expectedPrev = row.hash;
    headSeq = row.seq;
    headHash = row.hash;
  }

  return {
    ok: true,
    total,
    verified,
    headSeq,
    headHash,
    firstBrokenSeq: null,
    reason: null,
  };
}

function redactSecretsInner(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSecretsInner(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_NAMES.has(key.toLowerCase()) || SECRET_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactSecretsInner(val, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redactSecrets<T>(value: T): T {
  return redactSecretsInner(value, new WeakSet<object>()) as T;
}
