/**
 * Monotonic ULID-style ID generator with canonical SuperFish prefixes.
 * Also provides strict UTC millisecond ISO timestamps (`YYYY-MM-DDTHH:MM:SS.sssZ`)
 * required by SQLite GLOB CHECK constraints (`sf_ai_tasks`, `sf_deciders`, `sf_ai_budget`).
 */
import { randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

let lastMs = -1;
let lastSeq = 0;

function encodeBase32(value: bigint, length: number): string {
  let v = value;
  const chars = new Array<string>(length);
  for (let i = length - 1; i >= 0; i -= 1) {
    chars[i] = CROCKFORD[Number(v & 31n)]!;
    v >>= 5n;
  }
  return chars.join("");
}

export function generateUlid(nowMs: number = Date.now()): string {
  if (nowMs === lastMs) {
    lastSeq += 1;
  } else {
    lastMs = nowMs;
    lastSeq = 0;
  }
  const timePart = encodeBase32(BigInt(nowMs), 10);
  const rand = randomBytes(10);
  // Mix monotonic counter into low 16 bits to guarantee ordering within same ms.
  let randBig = 0n;
  for (const byte of rand) {
    randBig = (randBig << 8n) | BigInt(byte);
  }
  randBig = (randBig & ~0xffffn) | BigInt(lastSeq & 0xffff);
  const randPart = encodeBase32(randBig, 16);
  return `${timePart}${randPart}`;
}

export const ID_PREFIX = Object.freeze({
  project: "prj",
  projectRoot: "prt",
  keyResult: "kr",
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
  session: "ses",
  room: "rm",
  roomMessage: "msg",
  timelineLink: "tml",
  executor: "exe",
  event: "evt",
  audit: "aud",
  policy: "pol",
  approval: "apr",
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
  vaultScan: "vsc",
  vaultBatch: "vbt",
  analysisBatch: "anb",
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
