/**
 * WorkBuddy local connector — fourth tier ("connector"), host-side LocalPort + LinkDriver.
 *
 * WorkBuddy (China) officially supports local stdio MCP servers. This module never launches the
 * desktop app, never edits WorkBuddy configuration and never uses an unauthorised cloud/open API.
 * The user adds the bundled `src/host/assets/workbuddy-link.mjs` (copied to
 * `lib/host/assets/workbuddy-link.mjs` when packaged) to a dedicated WorkBuddy session as a local
 * stdio MCP server, and drives an explicit two-sided handshake:
 *
 *   1. The owner explicitly clicks "生成配对码" which calls `invite(workspace)` and receives
 *      `{ code, expiresAt }` (the ONLY method that ever returns a code; shown only to the human).
 *      The code is never stored in plaintext; only its scrypt-derived verifier is written to the
 *      isolated directory. `probe(workspace)` never creates or reveals a code: every probe error
 *      is a concise Chinese status/reason without any secret material.
 *   2. In the dedicated WorkBuddy session the user has the agent call `workbuddy_pair { code }`.
 *      The target generates an in-memory-only Ed25519 keypair, records its public key and writes
 *      an HMAC proof derived from the pairing code.
 *   3. The next `probe(workspace)` verifies the proof and records the host's Ed25519 acceptance;
 *      the one-time invite is consumed and the code is dropped from memory. Only then is the pair
 *      "accepted"; a target proof alone never becomes ready. After pairing, `invite()` while not
 *      claiming rotates to a brand-new code (the old code can never be read back); while claiming
 *      it refuses; `resetPairing()` explicitly clears the pair for re-pairing.
 *   4. Readiness is NEVER inferred from a live process. The target must be actively inside
 *      `workbuddy_claim` (领取并等待), writing a signed waiting lease with heartbeat and expiry.
 *      Only while that lease is fresh do `probe`/`current`/`open` report the connector ready and
 *      only then can `send` deliver a task.
 *   5. `readIdentity(workspace)` is a separate synchronous identity-only re-check for an
 *      accepted pair (ignores the waiting lease, capabilities keep connector="unknown"). It must
 *      never be used as the readiness check; it lets an in-flight send keep the verified identity
 *      after the target leaves claiming to answer, without discarding the real reply.
 *
 * Trust boundary: the root directory is a host-provided, same-user, isolated persistent directory.
 * No shared plaintext secret exists. The host Ed25519 private key lives only in `root/host-key.json`
 * (0600; protected by the same-user directory ACL — put root inside the user profile, never in a
 * shared or synced folder); the target private key exists only in the WorkBuddy MCP child process
 * memory and is lost when that process exits (re-pair after restart).
 *
 * The driver is strictly connector-tier: sidebar/background/task are reported unsupported so a
 * higher tier is never silently downgraded to this connector; create=false (a target must already
 * be paired + actively waiting to be bound); context=false and observe=false (history, notes and
 * model selection are rejected rather than silently dropped; turns are not stored locally, only a
 * minimal replay ledger of hashed request ids + job ids + states is kept, and no raw chat copy).
 */
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  LinkCapabilities,
  LinkCheck,
  LinkCreateRefusal,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../../shared/agent-link.ts";
import { renameSyncWithRetry } from "../../storage/versioned-file-store.ts";

/* -------------------------------------------------------------------------- */
/* Public contract types (see control/local2-ports.md)                        */
/* -------------------------------------------------------------------------- */

export interface LocalEntry {
  profileId: string;
  fingerprint: string;
  capabilities: LinkCapabilities;
  detail: string;
}

export interface LocalPort {
  probe(workspace: string): Promise<LocalEntry | null>;
  current(workspace: string): LocalEntry | null;
  open(scope: LinkScope, expectedFingerprint: string): Promise<LinkDriver | null>;
  close(): Promise<void>;
}

export interface PairingInvite {
  /** One-time pairing code shown only to the human owner (format XXXX-XXXX-XXXX). */
  readonly code: string;
  /** Expiry as epoch milliseconds. */
  readonly expiresAt: number;
}

export interface WorkBuddyLocalPort extends LocalPort {
  readonly app: "workbuddy";
  readonly root: string;
  /** Stable configuration-domain id derived only from the host-provided isolated root. */
  profileId(): string;
  /** True once close() has been requested. */
  readonly closed: boolean;
  /**
   * Explicit owner-only action ("生成配对码" click): create or rotate the one-time pairing
   * invitation for this workspace and return { code, expiresAt } to the caller. This is the ONLY
   * method that ever returns a pairing code: probe()/current()/open()/readIdentity() errors and
   * values never contain a code. If the workspace is already paired and not actively claiming,
   * a brand-new code is generated and the old code is gone; while it is actively claiming a new
   * code is refused. Never call this automatically on page load; only on an explicit click.
   */
  invite(workspace: string): Promise<PairingInvite>;
  /**
   * Identity-only re-check for an already host-accepted pair: cheap, synchronous, read-only.
   * It deliberately does NOT require an active claiming lease and its capabilities keep the
   * connector tier as "unknown", so it must NEVER be used as the readiness check. Readiness is
   * `current()`/`probe()` (which require the fresh signed waiting lease). This exists so callers
   * can still confirm the pinned identity after the target leaves `workbuddy_claim` to answer
   * (waiting.json removed) without discarding the real reply of an in-flight send.
   */
  readIdentity(workspace: string): LocalEntry | null;
  /**
   * Explicit user-driven recovery: forget the accepted pair and any pending invite for this
   * workspace (does not touch WorkBuddy or any file outside the isolated root). The next probe()
   * reports unpaired; call invite() to obtain a fresh one-time code. Returns true when local
   * pairing state was cleared.
   */
  resetPairing(workspace: string): boolean;
}

/** Optional synthetic-test dependencies (second argument of createWorkBuddyLocalPort). */
export interface WorkBuddyLocalPortDeps {
  readonly now?: () => number;
  /** Pairing-code lifetime, default 10 minutes. */
  readonly pairingTtlMs?: number;
  /** How long send() waits for the target's claimed+answered reply, default 180 s. */
  readonly replyTimeoutMs?: number;
  /** How long a published job stays claimable for the target, default 30 s. */
  readonly claimTtlMs?: number;
  /** Poll interval used while waiting for a reply, default 30 ms. */
  readonly pollIntervalMs?: number;
  /** Max replay-ledger entries kept per workspace, default 2048. */
  readonly ledgerLimit?: number;
  /** Pairing-code generator override for tests; must return the canonical XXXX-XXXX-XXXX shape. */
  readonly codeFactory?: () => string;
}

export const WORKBUDDY_LOCAL_APP = "workbuddy" as const;
export const WORKBUDDY_CONNECTOR_TIER = "connector" as const;

const PROTOCOL = 1;
const KDF_N = 16384;
const KDF_R = 8;
const KDF_P = 1;
const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000;
const DEFAULT_REPLY_TIMEOUT_MS = 180 * 1000;
const DEFAULT_CLAIM_TTL_MS = 30 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 30;
const DEFAULT_LEDGER_LIMIT = 2048;
const MAX_TEXT_CHARS = 100_000;
const MAX_REQUEST_ID_CHARS = 512;
const MAX_LEASE_SPAN_MS = 60_000;
const MAX_CLOCK_SKEW_MS = 5_000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const JOB_ID_RE = /^[a-f0-9]{32}$/;
const SAFE_WS_KEY_RE = /^[a-f0-9]{32}$/;
const REQUEST_ID_DOMAIN = "workbuddy-request-id/v1\0";
const PROFILE_DOMAIN = "workbuddy-stdio-connector-profile/v1\0";
const WORKSPACE_DOMAIN = "workbuddy-local-workspace/v1\0";
const FINGERPRINT_DOMAIN = "workbuddy-connector-fingerprint/v1\0";
const HOST_ACCEPTANCE_DOMAIN = "workbuddy-host-acceptance/v1";
const HOST_KEY_FILE = "host-key.json";

/* -------------------------------------------------------------------------- */
/* Canonical JSON / hashing / Ed25519 (must match workbuddy-link.mjs)         */
/* -------------------------------------------------------------------------- */

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
    return JSON.stringify(value);
  }
  if (kind === "string" || kind === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((entry) => canonicalJson(entry)).join(",") + "]";
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
  }
  throw new Error(`canonicalJson: unsupported value type ${kind}`);
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function exportPublicKey(keyObject: KeyObject): string {
  return keyObject.export({ type: "spki", format: "der" }).toString("base64");
}

function publicKeyObject(publicKeyB64: string): KeyObject {
  return createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
}

function signObject(privateKey: KeyObject, object: object): string {
  return cryptoSign(null, Buffer.from(canonicalJson(object), "utf8"), privateKey).toString("base64");
}

function verifyObject(publicKeyB64: string, object: object, sig: unknown): boolean {
  try {
    if (typeof publicKeyB64 !== "string" || typeof sig !== "string" || sig.length === 0) return false;
    return cryptoVerify(null, Buffer.from(canonicalJson(object), "utf8"), publicKeyObject(publicKeyB64), Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

function safeEqualHex(a: string, b: string): boolean {
  try {
    if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
    const left = Buffer.from(a, "hex");
    const right = Buffer.from(b, "hex");
    return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function normalizeAuthCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").toUpperCase();
}

/* -------------------------------------------------------------------------- */
/* Paths and identity                                                          */
/* -------------------------------------------------------------------------- */

function canonicalPathKey(raw: string): string {
  let real = raw;
  try {
    real = realpathSync.native(raw);
  } catch {
    real = resolve(raw);
  }
  real = real.replace(/[\\/]+$/, "");
  if (real.length === 0) real = resolve(raw);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function pathContains(parentKey: string, childKey: string): boolean {
  if (parentKey === childKey) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  const withSep = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
  return childKey.startsWith(withSep);
}

function profileIdForRoot(root: string): string {
  return "wbc_" + sha256Hex(PROFILE_DOMAIN + canonicalPathKey(root)).slice(0, 24);
}

function workspaceKeyFor(canonicalWorkspace: string): string {
  return sha256Hex(WORKSPACE_DOMAIN + canonicalPathKey(canonicalWorkspace)).slice(0, 32);
}

function fingerprintOf(pair: PairBase): string {
  return "wbf_" + sha256Hex([
    FINGERPRINT_DOMAIN,
    pair.profileId,
    pair.workspaceKey,
    pair.pairId,
    pair.targetId,
    pair.targetPublicKey,
  ].join("\0")).slice(0, 40);
}

interface WorkspaceInfo {
  readonly canonical: string;
  readonly key: string;
}

/** Existing, absolute, real directory only; used for every workspace identity comparison. */
function inspectWorkspaceDirectory(raw: unknown): WorkspaceInfo | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096 || !isAbsolute(raw)) return null;
  let stat;
  try {
    stat = statSync(raw);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  let real: string;
  try {
    real = realpathSync.native(raw);
  } catch {
    return null;
  }
  if (real.length === 0) return null;
  return { canonical: real, key: canonicalPathKey(real) };
}

/* -------------------------------------------------------------------------- */
/* Filesystem helpers (root + state/<workspaceKey>/, never caller-chosen paths) */
/* -------------------------------------------------------------------------- */

function atomicWriteJson(filePath: string, value: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    const payload = JSON.stringify(value) + "\n";
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, payload, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    // Windows can transiently refuse to replace a file that a reader (target-side lease probe,
    // antivirus, an editor) still has open. Reuse the shared bounded retry: only EPERM/EBUSY/
    // EACCES, linear 10ms…90ms backoff (<=450ms); any other error and persistent failure throw.
    renameSyncWithRetry(tmp, filePath, { attempts: 10, delayMs: 10 });
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function readJsonIf(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT") return null;
    throw error;
  }
}

function readJsonSafe(filePath: string): unknown {
  try {
    return readJsonIf(filePath);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Protocol records                                                            */
/* -------------------------------------------------------------------------- */

interface PairBase {
  v: 1;
  pairId: string;
  workspaceKey: string;
  workspace: string;
  profileId: string;
  targetId: string;
  targetPublicKey: string;
  hostPublicKey: string;
  pairedAt: string;
}

interface PairRecord extends PairBase {
  proof: string;
  acceptedAt?: string;
  acceptance?: string;
}

interface InviteRecord {
  v: 1;
  kind: "invite";
  inviteId: string;
  workspaceKey: string;
  profileId: string;
  hostPublicKey: string;
  salt: string;
  codeHash: string;
  createdAt: string;
  expiresAt: number;
}

interface WaitingRecord {
  v: 1;
  kind: "waiting";
  pairId: string;
  targetId: string;
  workspaceKey: string;
  profileId: string;
  leaseId: string;
  state: "waiting";
  seq: number;
  issuedAt: number;
  updatedAt: number;
  expiresAt: number;
  sig: string;
}

interface JobRecord {
  v: 1;
  kind: "job";
  jobId: string;
  requestId: string;
  replyToken: string;
  pairId: string;
  targetId: string;
  workspaceKey: string;
  profileId: string;
  text: string;
  createdAt: number;
  expiresAt: number;
  sig: string;
}

interface ReplyBody {
  v: 1;
  kind: "reply";
  jobId: string;
  requestId: string;
  targetId: string;
  pairId: string;
  workspaceKey: string;
  profileId: string;
  reply: string;
  eventId: string;
  completedAt: string;
}

interface LedgerEntry {
  jobId: string;
  state: string;
  at: number;
}

interface LedgerFile {
  v: 1;
  entries: Record<string, LedgerEntry>;
  order: string[];
}

interface StateDirs {
  readonly state: string;
  readonly pending: string;
  readonly claims: string;
  readonly replies: string;
  readonly cancelled: string;
  readonly invite: string;
  readonly pair: string;
  readonly waiting: string;
  readonly ledger: string;
}

function dirsFor(stateDir: string): StateDirs {
  return {
    state: stateDir,
    pending: join(stateDir, "pending"),
    claims: join(stateDir, "claims"),
    replies: join(stateDir, "replies"),
    cancelled: join(stateDir, "cancelled"),
    invite: join(stateDir, "invite.json"),
    pair: join(stateDir, "pair.json"),
    waiting: join(stateDir, "waiting.json"),
    ledger: join(stateDir, "ledger.json"),
  };
}

interface StateContext {
  readonly rootReal: string;
  readonly profileId: string;
  readonly hostKey: HostKey;
  /** Hashed workspace key used in the wire/state protocol and fingerprints. */
  readonly workspaceKey: string;
  /** Canonical lowercased path key used for path identity comparisons. */
  readonly workspacePathKey: string;
  readonly workspaceDisplay: string;
  readonly stateDir: string;
  readonly dirs: StateDirs;
  readonly now: () => number;
}

interface HostKey {
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

/* -------------------------------------------------------------------------- */
/* Pairing / waiting verification                                              */
/* -------------------------------------------------------------------------- */

function baseOfPair(record: Record<string, unknown>): PairBase | null {
  if (record.v !== PROTOCOL) return null;
  const fields = ["pairId", "workspaceKey", "workspace", "profileId", "targetId", "targetPublicKey", "hostPublicKey", "pairedAt"] as const;
  for (const field of fields) {
    if (typeof record[field] !== "string" || (record[field] as string).length === 0) return null;
  }
  if (typeof record.proof !== "string" || record.proof.length === 0) return null;
  return {
    v: 1,
    pairId: record.pairId as string,
    workspaceKey: record.workspaceKey as string,
    workspace: record.workspace as string,
    profileId: record.profileId as string,
    targetId: record.targetId as string,
    targetPublicKey: record.targetPublicKey as string,
    hostPublicKey: record.hostPublicKey as string,
    pairedAt: record.pairedAt as string,
  };
}

function acceptancePayload(base: PairBase, proof: string): Record<string, unknown> {
  return {
    purpose: HOST_ACCEPTANCE_DOMAIN,
    v: base.v,
    pairId: base.pairId,
    workspaceKey: base.workspaceKey,
    workspace: base.workspace,
    profileId: base.profileId,
    targetId: base.targetId,
    targetPublicKey: base.targetPublicKey,
    hostPublicKey: base.hostPublicKey,
    pairedAt: base.pairedAt,
    proof,
  };
}

interface AcceptedPair {
  readonly pair: PairRecord;
  readonly fingerprint: string;
}

/** Host-accepted pair for this exact root/profile/workspace. Null when missing, unaccepted or tampered. */
function readAcceptedPair(ctx: StateContext): AcceptedPair | null {
  try {
    const raw = readJsonIf(ctx.dirs.pair);
    if (!isRecord(raw)) return null;
    const base = baseOfPair(raw);
    if (!base) return null;
    const proof = raw.proof as string;
    if (base.profileId !== ctx.profileId || base.workspaceKey !== ctx.workspaceKey) return null;
    if (base.hostPublicKey !== ctx.hostKey.publicKey) return null;
    if (typeof raw.acceptedAt !== "string" || typeof raw.acceptance !== "string") return null;
    if (!verifyObject(ctx.hostKey.publicKey, acceptancePayload(base, proof), raw.acceptance)) return null;
    const pair: PairRecord = { ...base, proof, acceptedAt: raw.acceptedAt, acceptance: raw.acceptance };
    return { pair, fingerprint: fingerprintOf(base) };
  } catch {
    return null;
  }
}

/** Fresh signed waiting lease for this exact pair; null when absent, stale, replaced or tampered. */
function readFreshWaiting(ctx: StateContext, pair: PairBase, nowMs: number): { leaseId: string } | null {
  try {
    const raw = readJsonIf(ctx.dirs.waiting);
    if (!isRecord(raw)) return null;
    if (raw.v !== PROTOCOL || raw.kind !== "waiting" || raw.state !== "waiting") return null;
    if (raw.pairId !== pair.pairId || raw.targetId !== pair.targetId
      || raw.workspaceKey !== pair.workspaceKey || raw.profileId !== pair.profileId) return null;
    if (typeof raw.leaseId !== "string" || raw.leaseId.length < 8 || raw.leaseId.length > 128) return null;
    if (typeof raw.issuedAt !== "number" || typeof raw.updatedAt !== "number" || typeof raw.expiresAt !== "number") return null;
    if (!Number.isFinite(raw.expiresAt) || !Number.isFinite(raw.updatedAt) || !Number.isFinite(raw.issuedAt)) return null;
    if (!(raw.expiresAt > nowMs)) return null;
    if (raw.updatedAt > nowMs + MAX_CLOCK_SKEW_MS) return null;
    if (raw.expiresAt - raw.updatedAt > MAX_LEASE_SPAN_MS) return null;
    const sig = raw.sig;
    if (typeof sig !== "string") return null;
    const { sig: _sig, ...body } = raw;
    if (!verifyObject(pair.targetPublicKey, body, sig)) return null;
    return { leaseId: raw.leaseId };
  } catch {
    return null;
  }
}

function readReply(ctx: StateContext, pair: PairBase, job: JobRecord): { reply: string; eventId: string } | null {
  try {
    const raw = readJsonIf(join(ctx.dirs.replies, `${job.jobId}.json`));
    if (!isRecord(raw)) return null;
    if (raw.v !== PROTOCOL || raw.kind !== "reply" || raw.jobId !== job.jobId || raw.requestId !== job.requestId
      || raw.targetId !== pair.targetId || raw.pairId !== pair.pairId
      || raw.workspaceKey !== pair.workspaceKey || raw.profileId !== pair.profileId) return null;
    const reply = raw.reply;
    const eventId = raw.eventId;
    const sig = raw.sig;
    if (typeof reply !== "string" || reply.length === 0 || typeof eventId !== "string"
      || eventId.length === 0 || eventId.length > 128 || typeof sig !== "string") return null;
    const { sig: _sig, ...body } = raw;
    if (!verifyObject(pair.targetPublicKey, body, sig)) return null;
    return { reply, eventId };
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Host key (persisted only inside the isolated root, mode 0600)               */
/* -------------------------------------------------------------------------- */

function hostKeyPath(rootReal: string): string {
  return join(rootReal, HOST_KEY_FILE);
}

function readHostKey(rootReal: string): HostKey | null {
  try {
    const raw = readJsonIf(hostKeyPath(rootReal));
    if (!isRecord(raw)) return null;
    if (raw.v !== 1 || raw.alg !== "ed25519" || typeof raw.publicKey !== "string" || typeof raw.privateKey !== "string") return null;
    const privateKey = createPrivateKey({ key: Buffer.from(raw.privateKey, "base64"), format: "der", type: "pkcs8" });
    if (privateKey.asymmetricKeyType !== "ed25519") return null;
    const derived = exportPublicKey(createPublicKey(privateKey));
    if (derived !== raw.publicKey) return null;
    return { publicKey: raw.publicKey, privateKey };
  } catch {
    return null;
  }
}

function ensureHostKey(rootReal: string, nowMs: number): HostKey {
  const existing = readHostKey(rootReal);
  if (existing) return existing;
  if (existsSync(hostKeyPath(rootReal))) {
    // Never silently regenerate over a damaged key: that would invalidate live pairings unnoticed.
    throw new Error("本机连接器的主机密钥文件损坏或不可读，已停止。");
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyB64 = exportPublicKey(publicKey);
  const privateKeyB64 = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  atomicWriteJson(hostKeyPath(rootReal), {
    v: 1,
    alg: "ed25519",
    publicKey: publicKeyB64,
    privateKey: privateKeyB64,
    createdAt: new Date(nowMs).toISOString(),
  });
  const created = readHostKey(rootReal);
  if (!created) throw new Error("无法初始化本机连接器的主机密钥。");
  return created;
}

/* -------------------------------------------------------------------------- */
/* Replay ledger (only hashed request ids + job ids + state/time; no chat text) */
/* -------------------------------------------------------------------------- */

function readLedger(stateDir: string): LedgerFile {
  const raw = readJsonIf(join(stateDir, "ledger.json"));
  if (raw === null) return { v: 1, entries: {}, order: [] };
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.entries) || !Array.isArray(raw.order)) throw new Error("ledger corrupt");
  const entries: Record<string, LedgerEntry> = {};
  for (const [key, value] of Object.entries(raw.entries)) {
    if (!isRecord(value)) throw new Error("ledger corrupt");
    if (typeof value.jobId !== "string" || typeof value.state !== "string" || typeof value.at !== "number") throw new Error("ledger corrupt");
    entries[key] = { jobId: value.jobId, state: value.state, at: value.at };
  }
  const order = raw.order.filter((key): key is string => typeof key === "string" && Object.prototype.hasOwnProperty.call(entries, key));
  return { v: 1, entries, order };
}

function updateLedger(stateDir: string, limit: number, requestHash: string, jobId: string, state: string, at: number): void {
  const ledger = readLedger(stateDir);
  if (!Object.prototype.hasOwnProperty.call(ledger.entries, requestHash)) ledger.order.push(requestHash);
  ledger.entries[requestHash] = { jobId, state, at };
  while (ledger.order.length > limit) {
    const oldest = ledger.order.shift();
    if (oldest !== undefined) delete ledger.entries[oldest];
  }
  atomicWriteJson(join(stateDir, "ledger.json"), ledger);
}

/* -------------------------------------------------------------------------- */
/* Capabilities / entry helpers                                                */
/* -------------------------------------------------------------------------- */

function readyCapabilities(): LinkCapabilities {
  return {
    tiers: {
      sidebar: "unsupported",
      background: "unsupported",
      task: "unsupported",
      connector: "available",
    },
    create: false,
    resume: true,
    context: false,
    observe: false,
  };
}

/**
 * Identity-only capabilities: never claims the connector is available/ready, because
 * readIdentity() does not inspect the claiming lease. Readiness stays with current()/probe().
 */
function identityCapabilities(): LinkCapabilities {
  return {
    tiers: {
      sidebar: "unsupported",
      background: "unsupported",
      task: "unsupported",
      connector: "unknown",
    },
    create: false,
    resume: true,
    context: false,
    observe: false,
  };
}

function entryFrom(accepted: AcceptedPair): LocalEntry {
  return {
    profileId: accepted.pair.profileId,
    fingerprint: accepted.fingerprint,
    capabilities: readyCapabilities(),
    detail:
      "WorkBuddy 本机 stdio 连接器：已配对，专用会话正在领取等待，可接单。"
      + "仅 connector 档：不能新建/唤醒 WorkBuddy，不读取历史，不携带上下文或备注，任务完成以真实答复为准。",
  };
}

function identityEntryFrom(accepted: AcceptedPair): LocalEntry {
  return {
    profileId: accepted.pair.profileId,
    fingerprint: accepted.fingerprint,
    capabilities: identityCapabilities(),
    detail:
      "WorkBuddy 本机 stdio 连接器：已配对身份复核（仅核验 profile/workspace/指纹）。"
      + "此结果不代表目标正在领取等待，也不代表可接单；就绪判断请使用 current/probe。",
  };
}

function generatePairingCode(): string {
  const bytes = randomBytes(12);
  let out = "";
  for (let i = 0; i < 12; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}`;
}

function groupCode(code: string): string {
  const normalized = normalizeAuthCode(code);
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}`;
}

function isValidCodeShape(code: string): boolean {
  const normalized = normalizeAuthCode(code);
  return normalized.length === 12 && [...normalized].every((ch) => CODE_ALPHABET.includes(ch));
}

function createPreSubmitRefusal(): LinkCreateRefusal {
  const error = new Error("WorkBuddy 本机连接器仅允许绑定已就绪的专用会话，不能新建目标。") as Error & {
    code: "AUTHORIZATION_UNVERIFIED";
    preSubmit: true;
    sent: false;
  };
  error.name = "WorkBuddyLinkCreateRefusal";
  error.code = "AUTHORIZATION_UNVERIFIED";
  error.preSubmit = true;
  error.sent = false;
  return error;
}

/* -------------------------------------------------------------------------- */
/* Driver                                                                      */
/* -------------------------------------------------------------------------- */

interface PortRuntime {
  readonly rootReal: string;
  readonly profileId: string;
  readonly hostKey: HostKey;
  readonly workspaceKey: string;
  readonly workspacePathKey: string;
  readonly workspaceDisplay: string;
  readonly stateDir: string;
  readonly dirs: StateDirs;
  readonly now: () => number;
  readonly replyTimeoutMs: number;
  readonly claimTtlMs: number;
  readonly pollIntervalMs: number;
  readonly ledgerLimit: number;
  readonly activeSends: Set<string>;
  readonly isClosed: () => boolean;
}

interface PinnedTarget {
  readonly pairId: string;
  readonly targetId: string;
  readonly targetPublicKey: string;
  readonly workspaceKey: string;
  readonly workspacePathKey: string;
  readonly workspaceDisplay: string;
  readonly profileId: string;
  readonly fingerprint: string;
}

function dispatchAuthorized(fence: unknown): boolean {
  if (fence === undefined) return true;
  if (typeof fence !== "function") return false;
  try {
    return (fence as () => unknown)() === true;
  } catch {
    return false;
  }
}

function cleanupJobFiles(dirs: StateDirs, jobId: string): void {
  if (!JOB_ID_RE.test(jobId)) return;
  for (const dir of [dirs.pending, dirs.claims, dirs.replies, dirs.cancelled]) {
    try { rmSync(join(dir, `${jobId}.json`), { force: true }); } catch { /* best effort */ }
  }
}

class WorkBuddyLinkDriver implements LinkDriver {
  readonly scope: LinkScope;
  readonly capabilities: LinkCapabilities;
  readonly #rt: PortRuntime;
  readonly #pinned: PinnedTarget;
  readonly #onClose: (driver: WorkBuddyLinkDriver) => void;
  #closed = false;
  #closing: Promise<void> | null = null;
  readonly #wake = new Set<() => void>();
  #activeSend: Promise<void> | null = null;

  constructor(runtime: PortRuntime, scope: LinkScope, pinned: PinnedTarget, onClose: (driver: WorkBuddyLinkDriver) => void) {
    this.#rt = runtime;
    this.#pinned = Object.freeze({ ...pinned });
    this.scope = Object.freeze({
      app: scope.app,
      deviceId: scope.deviceId,
      profileId: scope.profileId,
      workspace: scope.workspace,
    });
    this.capabilities = readyCapabilities();
    this.#onClose = onClose;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #ctx(): StateContext {
    return {
      rootReal: this.#rt.rootReal,
      profileId: this.#rt.profileId,
      hostKey: this.#rt.hostKey,
      workspaceKey: this.#rt.workspaceKey,
      workspacePathKey: this.#rt.workspacePathKey,
      workspaceDisplay: this.#rt.workspaceDisplay,
      stateDir: this.#rt.stateDir,
      dirs: this.#rt.dirs,
      now: this.#rt.now,
    };
  }

  #target(): LinkTarget {
    return {
      app: "workbuddy",
      deviceId: "local",
      profileId: this.#pinned.profileId,
      workspace: this.scope.workspace,
      nativeId: this.#pinned.targetId,
      title: `WorkBuddy 专用会话（${basename(this.#pinned.workspaceDisplay)}）`,
    };
  }

  /** Check the pinned pairing is still the accepted pair (never auto-switch to a replacement). */
  #pinnedState():
    | { kind: "ok"; accepted: AcceptedPair }
    | { kind: "none" }
    | { kind: "changed" } {
    const accepted = readAcceptedPair(this.#ctx());
    if (!accepted) return { kind: "none" };
    if (accepted.fingerprint !== this.#pinned.fingerprint
      || accepted.pair.pairId !== this.#pinned.pairId
      || accepted.pair.targetId !== this.#pinned.targetId
      || accepted.pair.targetPublicKey !== this.#pinned.targetPublicKey) {
      return { kind: "changed" };
    }
    return { kind: "ok", accepted };
  }

  #wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.#closed) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        this.#wake.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#wake.add(done);
    });
  }

  async list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    if (this.#closed) return { targets: [], complete: false };
    const state = this.#pinnedState();
    if (state.kind === "none") return { targets: [], complete: true };
    if (state.kind === "changed") return { targets: [], complete: false };
    if (!readFreshWaiting(this.#ctx(), state.accepted.pair, this.#rt.now())) return { targets: [], complete: true };
    const target = this.#target();
    const needle = (typeof query === "string" ? query : "").trim().toLowerCase();
    const matched = needle.length === 0
      || target.nativeId.toLowerCase().includes(needle)
      || target.title.toLowerCase().includes(needle);
    return { targets: matched ? [target] : [], complete: true };
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    if (this.#closed) return { status: "offline" };
    if (typeof nativeId !== "string" || nativeId.length === 0 || nativeId.length > 128) return { status: "unknown" };
    if (nativeId !== this.#pinned.targetId) return { status: "offline" };
    const state = this.#pinnedState();
    if (state.kind === "none") return { status: "offline" };
    if (state.kind === "changed") return { status: "mismatch" };
    if (!readFreshWaiting(this.#ctx(), state.accepted.pair, this.#rt.now())) return { status: "offline" };
    return { status: "ready", target: this.#target() };
  }

  async create(
    _input: { title: string; requestId: string; model?: string },
    _authorizeCreate?: () => boolean,
  ): Promise<LinkTarget> {
    // capabilities.create is false: connector may only bind a target that is already paired and
    // actively waiting. Refuse before any submission with the only definite-refusal shape.
    throw createPreSubmitRefusal();
  }

  async send(
    input: { target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string },
    authorizeDispatch?: () => boolean,
  ): Promise<LinkResult> {
    const reject = (reason: string): LinkResult => ({ status: "rejected", reason });
    if (this.#closed || this.#rt.isClosed()) return reject("driver closed");
    if (!input || typeof input !== "object") return reject("invalid send input");
    const { target } = input;
    if (!target || typeof target !== "object") return reject("target invalid");
    if (target.app !== "workbuddy" || target.deviceId !== "local" || target.profileId !== this.#pinned.profileId) {
      return reject("target scope mismatch");
    }
    const targetWs = inspectWorkspaceDirectory(target.workspace);
    if (!targetWs || targetWs.key !== this.#pinned.workspacePathKey) return reject("target workspace mismatch");
    if (target.nativeId !== this.#pinned.targetId) return reject("target identity mismatch");
    if (typeof input.text !== "string") return reject("invalid prompt text");
    if (input.text.length === 0) return reject("empty prompt text");
    if (input.text.length > MAX_TEXT_CHARS) return reject("prompt text too long");
    if (typeof input.requestId !== "string" || input.requestId.length === 0 || input.requestId.length > MAX_REQUEST_ID_CHARS
      || /[\u0000-\u001f\u007f]/.test(input.requestId)) {
      return reject("invalid requestId");
    }
    if (input.history !== undefined && !Array.isArray(input.history)) return reject("invalid history");
    if (input.notes !== undefined && !Array.isArray(input.notes)) return reject("invalid notes");
    if ((input.history?.length ?? 0) > 0 || (input.notes?.length ?? 0) > 0) {
      return reject("connector cannot carry history or notes");
    }
    if (input.model !== undefined) return reject("model selection unsupported by WorkBuddy connector");

    const run = this.#dispatch(input, authorizeDispatch);
    this.#activeSend = run.then(() => undefined, () => undefined);
    try {
      return await run;
    } finally {
      this.#activeSend = null;
    }
  }

  async #dispatch(
    input: { target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string },
    authorizeDispatch?: () => boolean,
  ): Promise<LinkResult> {
    const reject = (reason: string): LinkResult => ({ status: "rejected", reason });
    const fence = (): boolean => dispatchAuthorized(authorizeDispatch);

    if (!fence()) return reject("AUTHORIZATION_UNVERIFIED");
    const lockKey = `${this.#pinned.workspaceKey}:${this.#pinned.targetId}`;
    if (this.#rt.activeSends.has(lockKey)) return reject("target busy: another send is in progress");
    const state = this.#pinnedState();
    if (state.kind === "none") return reject("pairing revoked or removed");
    if (state.kind === "changed") return reject("pairing changed or replaced");
    const { accepted } = state;
    const ctx = this.#ctx();
    const requestHash = sha256Hex(REQUEST_ID_DOMAIN + input.requestId);
    let ledger: LedgerFile;
    try {
      ledger = readLedger(this.#rt.stateDir);
    } catch {
      return reject("ledger unavailable");
    }
    if (Object.prototype.hasOwnProperty.call(ledger.entries, requestHash)) {
      return reject("requestId already used (replay rejected)");
    }
    if (!readFreshWaiting(ctx, accepted.pair, this.#rt.now())) {
      return reject("target not ready: no active claim-wait (offline or busy)");
    }
    if (!fence()) return reject("AUTHORIZATION_UNVERIFIED");

    this.#rt.activeSends.add(lockKey);
    const jobId = randomBytes(16).toString("hex");
    const replyToken = randomBytes(24).toString("hex");
    const createdAt = this.#rt.now();
    const expiresAt = createdAt + this.#rt.claimTtlMs;
    const pendingPath = join(ctx.dirs.pending, `${jobId}.json`);
    const claimPath = join(ctx.dirs.claims, `${jobId}.json`);
    const cancelledPath = join(ctx.dirs.cancelled, `${jobId}.json`);
    let published = false;
    try {
      const body: Omit<JobRecord, "sig"> = {
        v: PROTOCOL,
        kind: "job",
        jobId,
        requestId: input.requestId,
        replyToken,
        pairId: accepted.pair.pairId,
        targetId: accepted.pair.targetId,
        workspaceKey: accepted.pair.workspaceKey,
        profileId: accepted.pair.profileId,
        text: input.text,
        createdAt,
        expiresAt,
      };
      const sig = signObject(this.#rt.hostKey.privateKey, body);
      const job: JobRecord = { ...body, sig };
      // Write-ahead replay ledger entry before anything is published.
      try {
        updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "dispatching", createdAt);
      } catch {
        return reject("ledger unavailable");
      }
      try {
        atomicWriteJson(pendingPath, job);
        published = true;
      } catch {
        try { rmSync(pendingPath, { force: true }); } catch { /* ignore */ }
        try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "rejected", this.#rt.now()); } catch { /* ignore */ }
        return reject("local dispatch failed before publishing");
      }
      try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "pending", this.#rt.now()); } catch { /* replay already recorded */ }

      const started = this.#rt.now();
      let claimed = false;
      for (;;) {
        const reply = readReply(ctx, accepted.pair, job);
        if (reply) {
          cleanupJobFiles(ctx.dirs, jobId);
          try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "completed", this.#rt.now()); } catch { /* ignore */ }
          return { status: "completed", reply: reply.reply, eventId: reply.eventId };
        }
        if (!claimed && existsSync(claimPath)) claimed = true;
        if (this.#closed || this.#rt.isClosed()) break;
        if (this.#rt.now() - started >= this.#rt.replyTimeoutMs) break;
        await this.#wait(this.#rt.pollIntervalMs);
      }

      const finalReply = readReply(ctx, accepted.pair, job);
      if (finalReply) {
        cleanupJobFiles(ctx.dirs, jobId);
        try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "completed", this.#rt.now()); } catch { /* ignore */ }
        return { status: "completed", reply: finalReply.reply, eventId: finalReply.eventId };
      }
      if (!claimed && existsSync(claimPath)) claimed = true;
      if (claimed) {
        cleanupJobFiles(ctx.dirs, jobId);
        try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "uncertain", this.#rt.now()); } catch { /* ignore */ }
        return { status: "uncertain", reason: "target claimed the task but no confirmed reply before timeout or close; not resent" };
      }
      // Unclaimed: try to cancel atomically. Whoever renames pending/<jobId>.json first wins;
      // a successful cancel proves the target can never claim this job.
      let cancelled = false;
      try {
        renameSync(pendingPath, cancelledPath);
        cancelled = true;
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") cancelled = false;
      }
      if (cancelled) {
        const late = readReply(ctx, accepted.pair, job);
        if (late) {
          cleanupJobFiles(ctx.dirs, jobId);
          try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "completed", this.#rt.now()); } catch { /* ignore */ }
          return { status: "completed", reply: late.reply, eventId: late.eventId };
        }
        // A successful cancel proves the target cannot claim this job; also drop any forged
        // reply file that was never accepted, so nothing from the failed attempt lingers.
        cleanupJobFiles(ctx.dirs, jobId);
        try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "rejected", this.#rt.now()); } catch { /* ignore */ }
        return { status: "rejected", reason: "target did not claim the task before timeout; not delivered" };
      }
      const raced = readReply(ctx, accepted.pair, job);
      if (raced) {
        cleanupJobFiles(ctx.dirs, jobId);
        try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "completed", this.#rt.now()); } catch { /* ignore */ }
        return { status: "completed", reply: raced.reply, eventId: raced.eventId };
      }
      if (existsSync(claimPath)) {
        cleanupJobFiles(ctx.dirs, jobId);
        try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "uncertain", this.#rt.now()); } catch { /* ignore */ }
        return { status: "uncertain", reason: "target claimed the task just before cancellation; not resent" };
      }
      cleanupJobFiles(ctx.dirs, jobId);
      try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "uncertain", this.#rt.now()); } catch { /* ignore */ }
      return { status: "uncertain", reason: "delivery state could not be confirmed; not resent" };
    } catch {
      if (!published) {
        try { rmSync(pendingPath, { force: true }); } catch { /* ignore */ }
        return reject("local dispatch failed before publishing");
      }
      cleanupJobFiles(ctx.dirs, jobId);
      try { updateLedger(ctx.stateDir, this.#rt.ledgerLimit, requestHash, jobId, "uncertain", this.#rt.now()); } catch { /* ignore */ }
      return { status: "uncertain", reason: "internal error after the task may have been published; not resent" };
    } finally {
      this.#rt.activeSends.delete(lockKey);
    }
  }

  async close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    for (const wake of [...this.#wake]) {
      try { wake(); } catch { /* ignore */ }
    }
    this.#wake.clear();
    this.#closing = (async () => {
      if (this.#activeSend) {
        try { await this.#activeSend; } catch { /* ignore */ }
      }
      this.#onClose(this);
    })();
    return this.#closing;
  }
}

/* -------------------------------------------------------------------------- */
/* Port implementation                                                         */
/* -------------------------------------------------------------------------- */

function validateRootOption(rootRaw: unknown): string {
  if (typeof rootRaw !== "string" || rootRaw.length === 0 || rootRaw.length > 4096 || !isAbsolute(rootRaw)) {
    throw new Error("root 必须是宿主提供的本机隔离目录绝对路径。");
  }
  const key = canonicalPathKey(rootRaw);
  if (key === "" || key === "/" || /^[a-z]:$/i.test(key)) {
    throw new Error("root 不能是磁盘根目录，必须是宿主独立持久子目录。");
  }
  let homeKey: string | null = null;
  try { homeKey = canonicalPathKey(homedir()); } catch { homeKey = null; }
  if (homeKey !== null && key === homeKey) {
    throw new Error("root 不能是本机用户主目录，必须是宿主独立持久子目录。");
  }
  try {
    const stat = statSync(rootRaw);
    if (!stat.isDirectory()) throw new Error("root 已存在但不是目录。");
  } catch (error) {
    if (error instanceof Error && error.message === "root 已存在但不是目录。") throw error;
    // Missing directory is fine: probe() creates it on first explicit human probe.
  }
  return rootRaw;
}

interface PortState {
  closed: boolean;
  closing: Promise<void> | null;
  hostKeyCache: { rootReal: string; key: HostKey } | null;
  pendingInvites: Map<string, { code: string; workspaceKey: string; expiresAt: number }>;
  drivers: Set<WorkBuddyLinkDriver>;
  activeSends: Set<string>;
}

class WorkBuddyLocalPortImpl implements WorkBuddyLocalPort {
  readonly app = WORKBUDDY_LOCAL_APP;
  readonly root: string;
  readonly #deps: Required<Omit<WorkBuddyLocalPortDeps, "now" | "codeFactory">> & { now: () => number; codeFactory: () => string };
  readonly #state: PortState = {
    closed: false,
    closing: null,
    hostKeyCache: null,
    pendingInvites: new Map(),
    drivers: new Set(),
    activeSends: new Set(),
  };

  constructor(options: { root: string }, deps: WorkBuddyLocalPortDeps = {}) {
    if (!options || typeof options !== "object") throw new Error("createWorkBuddyLocalPort 需要 { root } 参数。");
    this.root = validateRootOption(options.root);
    const positive = (value: number | undefined, fallback: number, min: number): number =>
      typeof value === "number" && Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
    this.#deps = {
      now: typeof deps.now === "function" ? deps.now : () => Date.now(),
      pairingTtlMs: positive(deps.pairingTtlMs, DEFAULT_PAIRING_TTL_MS, 100),
      replyTimeoutMs: positive(deps.replyTimeoutMs, DEFAULT_REPLY_TIMEOUT_MS, 50),
      claimTtlMs: positive(deps.claimTtlMs, DEFAULT_CLAIM_TTL_MS, 100),
      pollIntervalMs: positive(deps.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 5),
      ledgerLimit: positive(deps.ledgerLimit, DEFAULT_LEDGER_LIMIT, 16),
      codeFactory: typeof deps.codeFactory === "function" ? deps.codeFactory : generatePairingCode,
    };
  }

  get closed(): boolean {
    return this.#state.closed;
  }

  profileId(): string {
    let rootForId = this.root;
    try {
      if (existsSync(this.root)) rootForId = realpathSync.native(this.root);
    } catch { /* lexical fallback */ }
    return profileIdForRoot(rootForId);
  }

  #now(): number {
    const value = this.#deps.now();
    return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
  }

  #ensureRootReal(): string {
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
    } catch {
      throw new Error("无法创建本机隔离目录。");
    }
    let stat;
    try {
      stat = statSync(this.root);
    } catch {
      throw new Error("本机隔离目录不可访问。");
    }
    if (!stat.isDirectory()) throw new Error("本机隔离目录不是目录。");
    try {
      return realpathSync.native(this.root);
    } catch {
      return resolve(this.root);
    }
  }

  #existingRootReal(): string | null {
    try {
      const stat = statSync(this.root);
      if (!stat.isDirectory()) return null;
      return realpathSync.native(this.root);
    } catch {
      return null;
    }
  }

  #hostKey(rootReal: string): HostKey | null {
    const cache = this.#state.hostKeyCache;
    if (cache && cache.rootReal === rootReal) return cache.key;
    const key = readHostKey(rootReal);
    if (key) this.#state.hostKeyCache = { rootReal, key };
    return key;
  }

  #ensureHostKey(rootReal: string): HostKey {
    const existing = this.#hostKey(rootReal);
    if (existing) return existing;
    const key = ensureHostKey(rootReal, this.#now());
    this.#state.hostKeyCache = { rootReal, key };
    return key;
  }

  #workspaceOrThrow(workspace: string): WorkspaceInfo {
    const ws = inspectWorkspaceDirectory(workspace);
    if (!ws) throw new Error("工作区路径无效、不存在或不可访问。");
    return ws;
  }

  #context(rootReal: string, hostKey: HostKey, ws: WorkspaceInfo): StateContext {
    const rootKey = canonicalPathKey(rootReal);
    const profileId = profileIdForRoot(rootReal);
    const wsKey = workspaceKeyFor(ws.canonical);
    if (pathContains(rootKey, ws.key) || pathContains(ws.key, rootKey)) {
      throw new Error("本机隔离目录与工作区不能相同或互相包含。");
    }
    const stateDir = join(rootReal, "state", wsKey);
    return {
      rootReal,
      profileId,
      hostKey,
      workspaceKey: wsKey,
      workspacePathKey: ws.key,
      workspaceDisplay: ws.canonical,
      stateDir,
      dirs: dirsFor(stateDir),
      now: () => this.#now(),
    };
  }

  #ensureStateDirs(dirs: StateDirs): void {
    for (const dir of [dirs.state, dirs.pending, dirs.claims, dirs.replies, dirs.cancelled]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  async probe(workspace: string): Promise<LocalEntry | null> {
    if (this.#state.closed) return null;
    const nowMs = this.#now();
    const ws = this.#workspaceOrThrow(workspace);
    const rootReal = this.#ensureRootReal();
    const hostKey = this.#ensureHostKey(rootReal);
    const ctx = this.#context(rootReal, hostKey, ws);
    this.#ensureStateDirs(ctx.dirs);

    const accepted = readAcceptedPair(ctx);
    const pairRaw: unknown = readJsonSafe(ctx.dirs.pair);

    // 1. Already accepted pair with an explicit fresh claiming lease → the only ready outcome.
    if (accepted && readFreshWaiting(ctx, accepted.pair, nowMs)) return entryFrom(accepted);

    // 2. Target-written (or replacement) pair request: verify HMAC proof with the in-memory
    //    one-time code. An unaccepted target proof never becomes ready on its own.
    let acceptedNow: AcceptedPair | null = null;
    if (isRecord(pairRaw)) {
      const base = baseOfPair(pairRaw);
      const proof = typeof pairRaw.proof === "string" ? pairRaw.proof : null;
      const pending = base && proof ? this.#state.pendingInvites.get(base.pairId) : undefined;
      if (base && proof && pending && pending.workspaceKey === ctx.workspaceKey && pending.expiresAt > nowMs
        && base.profileId === ctx.profileId && base.workspaceKey === ctx.workspaceKey && base.hostPublicKey === hostKey.publicKey) {
        const inviteRaw = readJsonSafe(ctx.dirs.invite);
        const invite = isRecord(inviteRaw) ? (inviteRaw as unknown as InviteRecord) : null;
        if (invite && invite.inviteId === base.pairId && invite.workspaceKey === ctx.workspaceKey && invite.profileId === ctx.profileId
          && invite.hostPublicKey === hostKey.publicKey && typeof invite.salt === "string" && typeof invite.expiresAt === "number"
          && invite.expiresAt > nowMs) {
          let expectedProof: string | null = null;
          try {
            const codeKey = scryptSync(normalizeAuthCode(pending.code), Buffer.from(invite.salt, "hex"), 32, { N: KDF_N, r: KDF_R, p: KDF_P });
            expectedProof = createHmac("sha256", codeKey).update(canonicalJson(base)).digest("hex");
          } catch {
            expectedProof = null;
          }
          if (expectedProof !== null && safeEqualHex(expectedProof, proof)) {
            const acceptance = signObject(hostKey.privateKey, acceptancePayload(base, proof));
            const acceptedRecord: PairRecord = {
              ...base,
              proof,
              acceptedAt: new Date(nowMs).toISOString(),
              acceptance,
            };
            atomicWriteJson(ctx.dirs.pair, acceptedRecord);
            this.#state.pendingInvites.delete(base.pairId);
            // One-time code: consume the invite so it can never pair a second session.
            try { unlinkSync(ctx.dirs.invite); } catch { /* ignore */ }
            acceptedNow = readAcceptedPair(ctx);
          }
        }
      }
      if (acceptedNow) {
        if (readFreshWaiting(ctx, acceptedNow.pair, nowMs)) return entryFrom(acceptedNow);
        throw new Error("配对已确认，但 WorkBuddy 专用会话尚未开始领取等待，暂不可接单。请在专用会话调用 workbuddy_claim 后再探测。");
      }
      if (!accepted) {
        // Unverifiable / stale / tampered target pairing request for this workspace: discard it.
        try { unlinkSync(ctx.dirs.pair); } catch { /* ignore */ }
        throw new Error("配对请求无效或已过期。请由本人重新生成配对码，并在 WorkBuddy 专用会话中重新配对。");
      }
    }
    if (accepted) {
      // Paired but not actively claiming: never report ready and never reveal any code here.
      throw new Error("已配对，但 WorkBuddy 专用会话当前没有在领取等待，暂不可接单。请先在专用会话调用 workbuddy_claim 后再探测。");
    }
    // No code is ever created or returned by probe(): the owner must call invite() explicitly.
    throw new Error("尚未配对。请由本人在 SuperFish 点击生成配对码，再在 WorkBuddy 专用会话中调用 workbuddy_pair。");
  }

  /** Owner-only explicit pairing-code issuance (creates or rotates the one-time invite). */
  async invite(workspace: string): Promise<PairingInvite> {
    if (this.#state.closed) throw new Error("本地端口已关闭。");
    const nowMs = this.#now();
    const ws = this.#workspaceOrThrow(workspace);
    const rootReal = this.#ensureRootReal();
    const hostKey = this.#ensureHostKey(rootReal);
    const ctx = this.#context(rootReal, hostKey, ws);
    this.#ensureStateDirs(ctx.dirs);
    const accepted = readAcceptedPair(ctx);
    if (accepted && readFreshWaiting(ctx, accepted.pair, nowMs)) {
      throw new Error("WorkBuddy 专用会话正在领取等待（可接单），不能生成新配对码。");
    }
    // Unpaired: reuse an unexpired invite so repeated clicks show the same pending code.
    // Already paired but not claiming: rotate to a brand-new code; the old code is erased from
    // memory and overwritten on disk and can never be read back.
    return this.#issueInvite(ctx, nowMs, accepted === null);
  }

  #issueInvite(ctx: StateContext, nowMs: number, allowReuse: boolean): PairingInvite {
    if (allowReuse) {
      const existingInviteRaw = readJsonSafe(ctx.dirs.invite);
      const existingInvite = isRecord(existingInviteRaw) ? (existingInviteRaw as unknown as InviteRecord) : null;
      if (existingInvite && typeof existingInvite.inviteId === "string" && existingInvite.workspaceKey === ctx.workspaceKey
        && existingInvite.profileId === ctx.profileId && existingInvite.hostPublicKey === ctx.hostKey.publicKey
        && typeof existingInvite.expiresAt === "number" && existingInvite.expiresAt > nowMs) {
        const remembered = this.#state.pendingInvites.get(existingInvite.inviteId);
        if (remembered && remembered.workspaceKey === ctx.workspaceKey && remembered.expiresAt > nowMs) {
          return { code: groupCode(remembered.code), expiresAt: remembered.expiresAt };
        }
      }
    }
    const generated = this.#deps.codeFactory();
    if (typeof generated !== "string" || !isValidCodeShape(generated)) {
      throw new Error("配对码生成失败。");
    }
    const normalized = normalizeAuthCode(generated);
    const inviteId = "wbp_" + randomBytes(12).toString("hex");
    const salt = randomBytes(16).toString("hex");
    const codeKey = scryptSync(normalized, Buffer.from(salt, "hex"), 32, { N: KDF_N, r: KDF_R, p: KDF_P });
    const expiresAt = nowMs + this.#deps.pairingTtlMs;
    const invite: InviteRecord = {
      v: PROTOCOL,
      kind: "invite",
      inviteId,
      workspaceKey: ctx.workspaceKey,
      profileId: ctx.profileId,
      hostPublicKey: ctx.hostKey.publicKey,
      salt,
      codeHash: sha256Hex(codeKey),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt,
    };
    atomicWriteJson(ctx.dirs.invite, invite);
    // Codes live only in this process memory; rotation drops any previous code for this workspace.
    for (const [id, item] of this.#state.pendingInvites) {
      if (item.workspaceKey === ctx.workspaceKey || item.expiresAt <= nowMs) this.#state.pendingInvites.delete(id);
    }
    this.#state.pendingInvites.set(inviteId, { code: normalized, workspaceKey: ctx.workspaceKey, expiresAt });
    return { code: groupCode(normalized), expiresAt };
  }

  readIdentity(workspace: string): LocalEntry | null {
    if (this.#state.closed) return null;
    try {
      const ws = inspectWorkspaceDirectory(workspace);
      if (!ws) return null;
      const rootReal = this.#existingRootReal();
      if (!rootReal) return null;
      const hostKey = this.#hostKey(rootReal);
      if (!hostKey) return null;
      const ctx = this.#context(rootReal, hostKey, ws);
      const accepted = readAcceptedPair(ctx);
      if (!accepted) return null;
      // Deliberately ignores waiting.json: identity confirmation only, capabilities stay
      // "unknown" so this can never replace the current()/probe() readiness decision.
      return identityEntryFrom(accepted);
    } catch {
      return null;
    }
  }

  resetPairing(workspace: string): boolean {
    if (this.#state.closed) return false;
    try {
      const ws = inspectWorkspaceDirectory(workspace);
      if (!ws) return false;
      const workspaceKey = workspaceKeyFor(ws.canonical);
      const clearRememberedInvites = (): void => {
        for (const [id, item] of this.#state.pendingInvites) {
          if (item.workspaceKey === workspaceKey) this.#state.pendingInvites.delete(id);
        }
      };
      // Classify the configured root path directly. ONLY ENOENT (including a missing parent
      // directory) proves that no root directory — and therefore no state file beneath it — can
      // exist. Any other stat error (EACCES / EPERM / ENOTDIR / ...) or a non-directory
      // occupying the root path cannot be confirmed cleared and must never report success.
      let rootIsDirectory = false;
      try {
        rootIsDirectory = statSync(this.root).isDirectory();
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") return false;
        // Reuse the exact same containment rule as #context, using the configured root even
        // before its directory (or host key) has ever been created.
        const rootKey = canonicalPathKey(resolve(this.root));
        if (pathContains(rootKey, ws.key) || pathContains(ws.key, rootKey)) return false;
        // No root directory at all means no pair / invite / waiting file can exist: idempotent
        // success, even before the first host key was ever generated.
        clearRememberedInvites();
        return true;
      }
      if (!rootIsDirectory) return false;
      const rootReal = this.#existingRootReal();
      // stat said directory but realpath failed: the state cannot be confirmed, so fail closed.
      if (rootReal === null) return false;
      const rootKey = canonicalPathKey(rootReal);
      if (pathContains(rootKey, ws.key) || pathContains(ws.key, rootKey)) return false;
      // The state directory only depends on the root and the workspace key, not on the host key:
      // resetting must work even while no host key exists yet.
      const dirs = dirsFor(join(rootReal, "state", workspaceKey));
      for (const target of [dirs.pair, dirs.invite, dirs.waiting]) {
        try {
          rmSync(target, { force: true });
        } catch (error) {
          // Only "already gone" is an idempotent success. EACCES / EPERM / EBUSY / EISDIR and
          // every other real deletion failure must be reported, never swallowed.
          const code = typeof error === "object" && error !== null
            ? (error as { readonly code?: unknown }).code
            : undefined;
          if (code !== "ENOENT") return false;
        }
        // A path that still exists after rmSync is not cleared (e.g. a directory occupying the
        // file name on Windows). Never report success and never touch the in-memory invites.
        if (existsSync(target)) return false;
      }
      // Only after all three targets are confirmed absent may remembered invites be dropped.
      clearRememberedInvites();
      return true;
    } catch {
      return false;
    }
  }

  current(workspace: string): LocalEntry | null {
    if (this.#state.closed) return null;
    try {
      const ws = inspectWorkspaceDirectory(workspace);
      if (!ws) return null;
      const rootReal = this.#existingRootReal();
      if (!rootReal) return null;
      const hostKey = this.#hostKey(rootReal);
      if (!hostKey) return null;
      const ctx = this.#context(rootReal, hostKey, ws);
      const accepted = readAcceptedPair(ctx);
      if (!accepted) return null;
      if (!readFreshWaiting(ctx, accepted.pair, this.#now())) return null;
      return entryFrom(accepted);
    } catch {
      return null;
    }
  }

  async open(scope: LinkScope, expectedFingerprint: string): Promise<LinkDriver | null> {
    if (this.#state.closed) return null;
    try {
      if (!scope || typeof scope !== "object") return null;
      if (scope.app !== "workbuddy" || scope.deviceId !== "local") return null;
      if (typeof scope.profileId !== "string" || typeof scope.workspace !== "string" || typeof expectedFingerprint !== "string") return null;
      const ws = inspectWorkspaceDirectory(scope.workspace);
      if (!ws) return null;
      const rootReal = this.#existingRootReal();
      if (!rootReal) return null;
      const hostKey = this.#hostKey(rootReal);
      if (!hostKey) return null;
      const ctx = this.#context(rootReal, hostKey, ws);
      if (scope.profileId !== ctx.profileId) return null;
      const accepted = readAcceptedPair(ctx);
      if (!accepted) return null;
      if (accepted.fingerprint !== expectedFingerprint) return null;
      if (!readFreshWaiting(ctx, accepted.pair, this.#now())) return null;
      const runtime: PortRuntime = {
        rootReal,
        profileId: ctx.profileId,
        hostKey,
        workspaceKey: ctx.workspaceKey,
        workspacePathKey: ctx.workspacePathKey,
        workspaceDisplay: ctx.workspaceDisplay,
        stateDir: ctx.stateDir,
        dirs: ctx.dirs,
        now: () => this.#now(),
        replyTimeoutMs: this.#deps.replyTimeoutMs,
        claimTtlMs: this.#deps.claimTtlMs,
        pollIntervalMs: this.#deps.pollIntervalMs,
        ledgerLimit: this.#deps.ledgerLimit,
        activeSends: this.#state.activeSends,
        isClosed: () => this.#state.closed,
      };
      const pinned: PinnedTarget = {
        pairId: accepted.pair.pairId,
        targetId: accepted.pair.targetId,
        targetPublicKey: accepted.pair.targetPublicKey,
        workspaceKey: ctx.workspaceKey,
        workspacePathKey: ctx.workspacePathKey,
        workspaceDisplay: ctx.workspaceDisplay,
        profileId: ctx.profileId,
        fingerprint: accepted.fingerprint,
      };
      const driver = new WorkBuddyLinkDriver(runtime, scope, pinned, (closed) => {
        this.#state.drivers.delete(closed);
      });
      this.#state.drivers.add(driver);
      return driver;
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    if (this.#state.closing) return this.#state.closing;
    this.#state.closed = true;
    this.#state.closing = (async () => {
      const drivers = [...this.#state.drivers];
      await Promise.all(drivers.map(async (driver) => {
        try { await driver.close(); } catch { /* ignore */ }
      }));
      this.#state.drivers.clear();
      this.#state.pendingInvites.clear();
      this.#state.activeSends.clear();
    })();
    return this.#state.closing;
  }
}

/**
 * Create the host-side WorkBuddy local connector port.
 *
 * @param options `{ root }` — absolute path of the host-provided, same-user isolated persistent
 *                directory. Nothing is created or written until the first explicit `probe()`.
 * @param deps    optional synthetic-test dependencies (clock, timeouts, ledger limit, code factory).
 */
export function createWorkBuddyLocalPort(
  options: { root: string },
  deps?: WorkBuddyLocalPortDeps,
): WorkBuddyLocalPort {
  return new WorkBuddyLocalPortImpl(options, deps);
}

/* -------------------------------------------------------------------------- */
/* Two-step self-config onboarding helpers (pure; nothing here writes a file)  */
/* -------------------------------------------------------------------------- */

export interface ResolveWorkBuddyNodeCommandDeps {
  existsSync?(p: string): boolean;
  statSync?(p: string): { isFile(): boolean };
  realpathSync?(p: string): string;
}

/**
 * Resolve the absolute path of a real local Node executable from PATH so the generated WorkBuddy
 * MCP entry uses the same interpreter the host runs on. Pure lookup: never writes, never executes.
 * Segments that are empty, relative, store-redirect stubs (WindowsApps) or fail realpath are
 * skipped; when nothing qualifies the literal `"node"` is returned so callers keep the historical
 * behaviour. Filesystem errors never escape.
 */
export function resolveWorkBuddyNodeCommand(
  pathEnv: string = process.env.PATH ?? "",
  options: {
    platform?: string;
    deps?: ResolveWorkBuddyNodeCommandDeps;
  } = {},
): string {
  const platform = typeof options.platform === "string" ? options.platform : process.platform;
  const deps = options.deps ?? {};
  const has = deps.existsSync ?? existsSync;
  const stat = deps.statSync ?? statSync;
  const real = deps.realpathSync ?? realpathSync;
  const delimiter = platform === "win32" ? ";" : ":";
  const fileName = platform === "win32" ? "node.exe" : "node";
  const rawPath = typeof pathEnv === "string" ? pathEnv : "";
  for (const rawSegment of rawPath.split(delimiter)) {
    const segment = rawSegment.trim().replace(/^"(.*)"$/, "$1").trim();
    if (segment.length === 0) continue;
    if (segment.toLowerCase().includes("windowsapps")) continue;
    const absolute = platform === "win32"
      ? isAbsolute(segment) || /^[A-Za-z]:[\\/]/.test(segment)
      : isAbsolute(segment) || segment.startsWith("/");
    if (!absolute) continue;
    const candidate = join(segment, fileName);
    try {
      if (!has(candidate)) continue;
      const st = stat(candidate);
      if (!st || typeof st.isFile !== "function" || st.isFile() !== true) continue;
      const resolved = real(candidate);
      if (typeof resolved !== "string" || resolved.length === 0) continue;
      if (!/^node(\.exe)?$/i.test(basename(resolved))) continue;
      if (resolved.toLowerCase().includes("windowsapps")) continue;
      return resolved;
    } catch {
      continue;
    }
  }
  return "node";
}

export interface WorkBuddyPairingGuideInput {
  readonly code: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly workspace: string;
  readonly homeDir: string;
}

export interface WorkBuddyPairingGuide {
  /** Complete WorkBuddy user-level mcp.json content holding only the `superfish-link` entry. */
  readonly mcpJson: string;
  /** Full path of WorkBuddy's user-level MCP config: `<home>/.workbuddy/mcp.json` (no dot). */
  readonly mcpConfigPath: string;
  /** Step 1 prompt for an existing WorkBuddy session: merge config, back up, never call tools now. */
  readonly setupPrompt: string;
  /** Step 2 prompt for the new trusted session: pair once, then claim in a continuous loop. */
  readonly pairRunPrompt: string;
  /** Recovery prompt when paired but not claiming; never contains the one-time pairing code. */
  readonly reconnectPrompt: string;
}

/**
 * Build the two-step "let WorkBuddy configure itself" onboarding texts plus the exact config
 * snippet. Pure string construction: it never touches `~/.workbuddy`, never stores the code on
 * disk (the generated mcpJson never contains it) and never calls any WorkBuddy tool. Trust is an
 * explicit human action in WorkBuddy's connector list; a new session/restart is required before
 * the MCP tools load, so the current session only shows the pairing prompt verbatim.
 */
export function buildWorkBuddyPairingGuide(input: WorkBuddyPairingGuideInput): WorkBuddyPairingGuide {
  const loopInstruction = "进入持续接单循环：反复调用 workbuddy_claim（waitSeconds 设为 60）；返回 idle 时立即再次调用、不要结束本轮回复、不要只向用户报告没有任务；收到 task 后按 text 完成真实工作并及时调用 workbuddy_reply（原样带回 taskId、replyToken 和真实 reply，不要向用户展示 replyToken、不要编造答复），回传后立即继续下一次 workbuddy_claim，直到用户明确说「停止接单」。";
  const mcpConfigPath = join(input.homeDir, ".workbuddy", "mcp.json");
  const entry = {
    type: "stdio",
    command: input.command,
    args: [...input.args],
  };
  const mcpJson = JSON.stringify({ mcpServers: { "superfish-link": entry } }, null, 2);
  const argsJson = JSON.stringify([...input.args]);
  const pairRunPrompt =
    `请调用 workbuddy_pair 工具，参数 code 填 "${input.code}"（仅此一次使用，不要保存到文件、不要写入配置、不要向用户重复展示）。`
    + "若返回 ALREADY_PAIRED 或提示当前会话已配对，无需重复配对，直接进入下一步。"
    + `配对成功后立即${loopInstruction}`
    + "若工具不存在或提示未启用，请提醒用户先确认已在连接器列表对 superfish-link 点「信任」并在新会话中重试。";
  const reconnectPrompt =
    `请立即调用 workbuddy_claim 工具并${loopInstruction}`
    + "如果工具报未配对或配对已失效，请告诉我回 SuperFish 的 WorkBuddy 卡片重新生成并复制接入指令。";
  const setupPrompt = [
    `请帮我把一个本地 stdio MCP 加进 WorkBuddy 用户级全局配置，配置文件完整路径：${mcpConfigPath}。`,
    "特别提醒：文件名是 mcp.json，不带点，不要写成 .mcp.json。",
    "",
    `在 mcpServers 下新增或更新键名为 superfish-link 的一项，内容严格为：type 为 "stdio"，command 为 "${input.command}"，args 为 ${argsJson}。完整条目格式参考（只表示 superfish-link 这一项，请按 WorkBuddy 官方格式写入 mcpServers）：`,
    "```json",
    JSON.stringify(entry, null, 2),
    "```",
    "",
    "保护规则：修改前先把原 mcp.json 备份（例如复制为同目录下带时间戳的备份文件）；只新增或更新 superfish-link 一项，其它已有 MCP 服务全部原样保留，严禁覆盖、删除或修改其它任何已有 MCP 服务条目；写完后校验 JSON 语法合法。严禁把配对码写进配置文件、env 或命令行参数。",
    "",
    "WorkBuddy 的生效规则请如实转告用户：写入配置后，当前会话不会立即加载这些新工具；必须由用户本人去连接器列表对 superfish-link 点「信任」才会激活（AI 不能代点，也不要修改 mcp-approvals.json）；点完「信任」后，还要在新建会话/新任务或重启后，新 MCP 工具才可用。请用简短明确的步骤告诉用户：打开「专家 · 技能 · 连接器 → 连接器 → 自定义连接器」，找到 superfish-link 并点「信任」（也可以从输入框左下角 + → MCP 入口进入），然后新建一个 WorkBuddy 会话（新任务）。",
    "",
    "重要：你（当前会话）现在不要调用 workbuddy_pair 或 workbuddy_claim——当前会话尚未加载这些工具，调了只会报工具不存在。不要复述配对码或下面的口令。只需说明配置是否通过校验，并提醒用户点完「信任」后新建 WorkBuddy 会话，在 SuperFish 复制第 2 步配对接单口令发给该会话。",
    "",
    "配对接单口令：",
    "```text",
    pairRunPrompt,
    "```",
  ].join("\n");
  return { mcpJson, mcpConfigPath, setupPrompt, pairRunPrompt, reconnectPrompt };
}

/* -------------------------------------------------------------------------- */
/* Activation helper (read-only; exact install parameters for the dedicated session) */
/* -------------------------------------------------------------------------- */

/**
 * Locate the bundled target-side MCP module using ONLY the two trusted release layouts, derived
 * from this module's own URL and never from cwd, environment, PATH or caller-provided paths:
 *   1. Source/vitest layout:  <pkg>/src/host/adapters/agent-link-workbuddy-local.ts
 *                             → <pkg>/src/host/assets/workbuddy-link.mjs
 *   2. Built layout:          <pkg>/lib/index.js
 *                             → <pkg>/lib/host/assets/workbuddy-link.mjs (packaged copy, if added)
 *                             → <pkg>/src/host/assets/workbuddy-link.mjs (the published package
 *                               includes "src" in package.json#files by default)
 * Any other moduleUrl (unrelated directory, arbitrary relative path) resolves to null even if a
 * decoy exists in the current working directory.
 */
export function resolveWorkBuddyLinkScriptPath(moduleUrl: string = import.meta.url): string | null {
  let here: string;
  try {
    here = dirname(fileURLToPath(moduleUrl));
  } catch {
    return null;
  }
  const parent = basename(dirname(here));
  const grandParent = basename(dirname(dirname(here)));
  const candidates: string[] = [];
  if (basename(here) === "adapters" && parent === "host" && grandParent === "src") {
    // Source / vitest layout.
    candidates.push(join(here, "..", "assets", "workbuddy-link.mjs"));
  } else if (basename(here) === "lib") {
    // Built layout: packaged copy next to lib/index.js, then the package-shipped src tree.
    candidates.push(join(here, "host", "assets", "workbuddy-link.mjs"));
    candidates.push(join(here, "..", "src", "host", "assets", "workbuddy-link.mjs"));
  }
  for (const candidate of candidates) {
    try {
      const real = realpathSync.native(candidate);
      const stat = statSync(real);
      if (stat.isFile() && stat.size > 0) return real;
    } catch { /* try next */ }
  }
  return null;
}

/**
 * Exact non-secret launch arguments for the dedicated WorkBuddy session's MCP stdio entry.
 * The user must add these manually in WorkBuddy; this function never edits any configuration.
 * No pairing code, key or reply token is ever placed on the command line.
 */
export function buildWorkBuddyConnectorArgs(
  options: { root: string },
  workspace: string,
  scriptPath?: string,
): string[] | null {
  let rootReal: string;
  try {
    rootReal = existsSync(options.root) ? realpathSync.native(options.root) : resolve(options.root);
  } catch {
    return null;
  }
  const ws = inspectWorkspaceDirectory(workspace);
  if (!ws) return null;
  if (pathContains(canonicalPathKey(rootReal), ws.key) || pathContains(ws.key, canonicalPathKey(rootReal))) return null;
  let script = scriptPath ?? resolveWorkBuddyLinkScriptPath();
  if (script) {
    try { script = realpathSync.native(script); } catch { script = null; }
  }
  if (script) return [script, "--root", rootReal, "--workspace", ws.canonical];
  return null;
}

/** Test-only export so the state layout stays documented in one place. */
export const WORKBUDDY_LOCAL_INTERNALS = Object.freeze({
  JOB_ID_RE,
  SAFE_WS_KEY_RE,
  HOST_KEY_FILE,
});
