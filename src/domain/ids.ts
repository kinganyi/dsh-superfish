/**
 * Monotonic ULID-style ID generator with canonical SuperFish prefixes.
 * Also provides strict UTC millisecond ISO timestamps (`YYYY-MM-DDTHH:MM:SS.sssZ`)
 * required by SQLite GLOB CHECK constraints (`sf_ai_tasks`, `sf_deciders`, `sf_ai_budget`).
 */
import { randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_RAND_80 = (1n << 80n) - 1n;

let lastMs = -1;
let lastRand = 0n;

function encodeBase32(value: bigint, length: number): string {
  let v = value;
  const chars = new Array<string>(length);
  for (let i = length - 1; i >= 0; i -= 1) {
    chars[i] = CROCKFORD[Number(v & 31n)]!;
    v >>= 5n;
  }
  return chars.join("");
}

function random80Bit(): bigint {
  const rand = randomBytes(10);
  let acc = 0n;
  for (const byte of rand) {
    acc = (acc << 8n) | BigInt(byte);
  }
  return acc;
}

export function generateUlid(nowMs: number = Date.now()): string {
  const safeNow = Number.isFinite(nowMs) ? Math.max(0, Math.floor(nowMs)) : Date.now();
  if (safeNow <= lastMs) {
    // Same millisecond or clock rollback: clamp timestamp and monotonically increment 80-bit random payload
    if (lastRand >= MAX_RAND_80) {
      lastMs += 1;
      lastRand = 0n;
    } else {
      lastRand += 1n;
    }
  } else {
    lastMs = safeNow;
    lastRand = random80Bit();
  }
  const timePart = encodeBase32(BigInt(lastMs), 10);
  const randPart = encodeBase32(lastRand, 16);
  return `${timePart}${randPart}`;
}

export const ID_PREFIX = Object.freeze({
  project: "prj",
  projectRoot: "prt",
  projectMembership: "pmb",
  goalProposal: "gpr",
  keyResult: "kr",
  krProposal: "krp",
  krDelivery: "krd",
  questionTicket: "qtk",
  stream: "strm",
  doc: "doc",
  contentVersion: "dvr",
  bot: "bot",
  botVersion: "bvr",
  botWriter: "bwr",
  func: "fn",
  funcRevision: "fvr",
  funcStep: "fst",
  funcOp: "fop",
  funcCase: "fca",
  funcOutcome: "fso",
  session: "ses",
  room: "rm",
  roomMessage: "msg",
  roomThread: "thr",
  patrolFollowup: "pfu",
  patrolUrge: "pgu",
  timelineLink: "tml",
  executor: "exe",
  /** v3.2 Remote Station — locally registered remote runtime node (`stn_<ULID>`). */
  runtimeNode: "stn",
  /** v3.2 Remote Station — durable task (`stask_<ULID>`). */
  stationTask: "stask",
  event: "evt",
  audit: "aud",
  policy: "pol",
  approval: "apr",
  aiDelegation: "aid",
  /** ADR-2 thin delegation ledger (`sf_delegations` / `sf_delegation_wakeups` / `sf_delegation_transitions`). */
  delegation: "dlg",
  delegationWakeup: "dlgw",
  delegationTransition: "dlgt",
  aiTask: "ait",
  aiPending: "aip",
  decider: "dec",
  deciderCall: "dcl",
  attention: "att",
  intent: "int",
  lease: "lse",
  memory: "mem",
  admission: "adm",
  admissionEdit: "edt",
  signal: "sig",
  push: "psh",
  access: "acc",
  link: "lnk",
  conflict: "cnf",
  vaultDoc: "vld",
  vaultVersion: "vlv",
  vaultTrash: "vtr",
  vaultScan: "vsc",
  vaultBatch: "vbt",
  analysisBatch: "anb",
  corpusVolume: "cvol",
  corpusAccess: "cac",
  ingestToken: "ctk",
  relocation: "rel",
  reconcileIssue: "ris",
  tombstone: "tmb",
  trace: "trc",
} as const);

export type IdKind = keyof typeof ID_PREFIX;

export function nextId(kind: IdKind, nowMs?: number): string {
  return `${ID_PREFIX[kind]}_${generateUlid(nowMs)}`;
}

/** Exact fixed-width UTC timestamp matching `YYYY-MM-DDTHH:MM:SS.sssZ`. */
export function nowIso(date: Date = new Date()): string {
  return date.toISOString();
}

export const STRICT_ISO_UTC_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isStrictUtcIso(value: string): boolean {
  return STRICT_ISO_UTC_RE.test(value);
}
