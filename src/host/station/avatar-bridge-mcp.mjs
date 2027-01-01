#!/usr/bin/env node
/**
 * SuperFish Remote Avatar Phase1B — thin deferred-only stdio MCP bridge.
 *
 * Protocol: newline-delimited JSON-RPC 2.0 (MCP) on stdin/stdout. stdout carries protocol frames
 * ONLY; diagnostics go to stderr. The single tool `ask_local` validates kind/question/refs/
 * expiresAt/expectedCount, writes `<station>/avatars/<endpointId>/state/<jobId>/bridge/
 * <requestId>.req.json` atomically (temp + fsync + rename) and ONLY THEN returns
 * {status:"deferred", bridgeRequestId, requestHash, bridgeManifestHash}. It never waits for, reads
 * or writes an answer or an ACK, reads no environment variables, and never touches credentials.
 *
 * Standalone ESM asset: Node builtins only, copied to lib/avatar-bridge-mcp.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

export const AVATAR_BRIDGE_MCP_VERSION = "1.0.0";
export const AVATAR_BRIDGE_REQUEST_VERSION = "avatar-bridge-request-v1";
export const AVATAR_BRIDGE_MANIFEST_VERSION = "avatar-bridge-manifest-v1";
export const AVATAR_BRIDGE_ALLOWED_KINDS = Object.freeze([
  "project_context.read", "role_memory.search", "file.read", "status.read", "clarify", "local_action",
]);
export const DEFAULT_EXPIRES_MS = 10 * 60 * 1000;
export const MAX_EXPIRES_MS = 24 * 60 * 60 * 1000;
export const MAX_REQUESTS_PER_JOB = 1000;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_SESSION_RE = /^session-[A-Za-z0-9-]{8,120}$/;
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

export class BridgeInputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BridgeInputError";
    this.code = code;
  }
}

export function canonicalJson(value) {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
    return JSON.stringify(value);
  }
  if (kind === "string" || kind === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  if (kind === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  throw new Error(`canonicalJson: unsupported value type ${kind}`);
}

export function sha256Tag(value) {
  return "sha256:" + sha256Hex(value);
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function computeRequestHash(request) {
  return sha256Tag(canonicalJson({
    v: AVATAR_BRIDGE_REQUEST_VERSION,
    endpointId: request.endpointId,
    jobId: request.jobId,
    remoteSessionId: request.remoteSessionId,
    requestId: request.requestId,
    nonce: request.nonce,
    seq: request.seq,
    kind: request.kind,
    question: request.question,
    refs: request.refs,
    expiresAt: request.expiresAt,
    deferredJobId: request.deferredJobId,
  }));
}

export function computeManifestHash({ endpointId, jobId, remoteSessionId, items }) {
  const sorted = items.map((it) => ({
    requestId: it.requestId,
    requestHash: it.requestHash,
    expiresAt: new Date(Date.parse(it.expiresAt)).toISOString(),
  })).sort((a, b) => (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  return sha256Tag(canonicalJson({
    v: AVATAR_BRIDGE_MANIFEST_VERSION,
    endpointId, jobId, remoteSessionId,
    expectedCount: sorted.length,
    items: sorted,
  }));
}

function looksSecret(text) {
  return /sfcred:\/\/|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,}/i.test(text);
}

export const ASK_LOCAL_INPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["kind", "question"],
  properties: {
    kind: { type: "string", enum: [...AVATAR_BRIDGE_ALLOWED_KINDS] },
    question: { type: "string", minLength: 1, maxLength: 4000 },
    refs: {
      type: "array", maxItems: 8, uniqueItems: true,
      items: { type: "string", minLength: 1, maxLength: 256 },
    },
    expiresAt: { type: "string", minLength: 20, maxLength: 40 },
    expectedCount: { type: "integer", minimum: 1, maximum: 1000 },
  },
});

export const ASK_LOCAL_TOOL_DESCRIPTION = [
  "Ask the local SuperFish supervisor for information that is missing on this remote machine.",
  "DEFERRED-ONLY: this tool durably records a request and immediately returns {status:\"deferred\",bridgeRequestId,requestHash,bridgeManifestHash}.",
  "It never waits for or returns a local answer. The worker ends this turn as needs_local when valid request files exist; do not fabricate an answer. Ask only for missing facts needed for this task. Never request secrets, writes or extra permissions. Do not poll or resubmit a pending question.",
].join(" ");

export function normalizeToolArguments(args, { now = Date.now(), defaultExpiresMs = DEFAULT_EXPIRES_MS, maxExpiresMs = MAX_EXPIRES_MS } = {}) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new BridgeInputError("INVALID_ARGUMENTS", "arguments must be a JSON object");
  }
  const allowed = new Set(["kind", "question", "refs", "expiresAt", "expectedCount"]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new BridgeInputError("INVALID_ARGUMENTS", `unexpected argument field: ${key}`);
  }
  if (typeof args.kind !== "string" || !AVATAR_BRIDGE_ALLOWED_KINDS.includes(args.kind)) {
    throw new BridgeInputError("INVALID_KIND", `kind must be one of: ${AVATAR_BRIDGE_ALLOWED_KINDS.join(", ")}`);
  }
  if (typeof args.question !== "string") throw new BridgeInputError("INVALID_QUESTION", "question must be a string");
  const question = args.question.trim();
  if (question.length === 0 || question.length > 4000) throw new BridgeInputError("INVALID_QUESTION", "question must be 1..4000 characters");
  if (looksSecret(question)) throw new BridgeInputError("SECRET_DETECTED", "question appears to contain credential material");
  let refs = [];
  if (args.refs !== undefined) {
    if (!Array.isArray(args.refs) || args.refs.length > 8) {
      throw new BridgeInputError("INVALID_REFS", "refs must be an array of at most 8 strings");
    }
    for (const ref of args.refs) {
      if (typeof ref !== "string" || ref.length === 0 || ref.length > 256) throw new BridgeInputError("INVALID_REFS", "each ref must be a 1..256 character string");
      if (looksSecret(ref)) throw new BridgeInputError("SECRET_DETECTED", "ref appears to contain credential material");
    }
    if (new Set(args.refs).size !== args.refs.length) throw new BridgeInputError("INVALID_REFS", "refs must be unique");
    refs = [...args.refs];
  }
  let expiresAt;
  if (args.expiresAt === undefined) {
    expiresAt = new Date(now + defaultExpiresMs).toISOString();
  } else {
    if (typeof args.expiresAt !== "string" || args.expiresAt.length < 20 || args.expiresAt.length > 40) {
      throw new BridgeInputError("INVALID_EXPIRES_AT", "expiresAt must be an ISO-8601 timestamp with timezone");
    }
    const ms = Date.parse(args.expiresAt);
    if (!Number.isFinite(ms) || new Date(ms).toISOString() !== args.expiresAt) {
      throw new BridgeInputError("INVALID_EXPIRES_AT", "expiresAt must be canonical UTC ISO-8601");
    }
    if (ms <= now) throw new BridgeInputError("INVALID_EXPIRES_AT", "expiresAt must be in the future");
    if (ms > now + maxExpiresMs) throw new BridgeInputError("INVALID_EXPIRES_AT", "expiresAt is too far in the future");
    expiresAt = new Date(ms).toISOString();
  }
  let declaredExpectedCount;
  if (args.expectedCount !== undefined && args.expectedCount !== null) {
    if (!Number.isInteger(args.expectedCount) || args.expectedCount < 1 || args.expectedCount > MAX_REQUESTS_PER_JOB) {
      throw new BridgeInputError("INVALID_EXPECTED_COUNT", "expectedCount must be an integer 1..1000");
    }
    declaredExpectedCount = args.expectedCount;
  }
  return { kind: args.kind, question, refs, expiresAt, ...(declaredExpectedCount !== undefined ? { declaredExpectedCount } : {}) };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--station") out.station = argv[++i];
    else if (arg === "--context") out.context = argv[++i];
    else if (arg.startsWith("--station=")) out.station = arg.slice("--station=".length);
    else if (arg.startsWith("--context=")) out.context = arg.slice("--context=".length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

function safeSegment(value, label) {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value) || value.includes("..")) throw new Error(`${label} is not a safe path segment`);
  return value;
}

function safeJoin(root, ...segments) {
  const target = path.resolve(root, ...segments);
  const rel = path.relative(path.resolve(root), target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("path escapes station bridge root");
  return target;
}

function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let fd = null;
  try {
    const payload = JSON.stringify(value, null, 2) + "\n";
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
    try {
      const dirFd = fs.openSync(dir, "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* Windows cannot fsync a directory handle; file fsync + atomic rename is durable there. */ }
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function readJsonIf(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")); } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
}

function sleepSync(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function withJobLock(bridgeDir, fn) {
  const lockDir = path.join(bridgeDir, ".seq.lock");
  const deadline = Date.now() + 10_000;
  let acquired = false;
  try { fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 }); } catch (error) {
    throw new BridgeInputError("BRIDGE_WRITE_FAILED", `cannot create bridge dir: ${error.code ?? error.message}`);
  }
  while (Date.now() < deadline) {
    try { fs.mkdirSync(lockDir); acquired = true; break; } catch (error) {
      if (error.code !== "EEXIST") throw new BridgeInputError("BRIDGE_WRITE_FAILED", `cannot acquire seq lock: ${error.code ?? error.message}`);
      try {
        const st = fs.statSync(lockDir);
        if (!st.isDirectory()) throw new BridgeInputError("BRIDGE_WRITE_FAILED", "seq lock path is not a directory");
        if (Date.now() - st.mtimeMs > 30_000) { try { fs.rmdirSync(lockDir); } catch { /* raced */ } continue; }
      } catch (inner) {
        if (inner instanceof BridgeInputError) throw inner;
        continue;
      }
      sleepSync(8);
    }
  }
  if (!acquired) throw new BridgeInputError("BRIDGE_SEQ_LOCK_TIMEOUT", "timed out waiting for job bridge sequence lock");
  try { return fn(); } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function scanRequests(bridgeDir) {
  let names = [];
  try { names = fs.readdirSync(bridgeDir).filter((n) => n.endsWith(".req.json")); } catch { names = []; }
  const requests = [];
  let maxSeq = 0;
  for (const name of names) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.req\.json$/.test(name)) continue;
    let raw;
    try { raw = JSON.parse(fs.readFileSync(path.join(bridgeDir, name), "utf8")); } catch {
      throw new BridgeInputError("BRIDGE_STATE_CORRUPT", `corrupt request file in job bridge dir: ${name}`);
    }
    if (!raw || raw.v !== AVATAR_BRIDGE_REQUEST_VERSION || typeof raw.requestId !== "string" || typeof raw.requestHash !== "string"
      || typeof raw.expiresAt !== "string" || !Number.isInteger(raw.seq)) {
      throw new BridgeInputError("BRIDGE_STATE_CORRUPT", `invalid request file in job bridge dir: ${name}`);
    }
    if (`${raw.requestId}.req.json` !== name) throw new BridgeInputError("BRIDGE_STATE_CORRUPT", `request filename/id mismatch: ${name}`);
    maxSeq = Math.max(maxSeq, raw.seq);
    requests.push({ requestId: raw.requestId, requestHash: raw.requestHash, expiresAt: raw.expiresAt });
  }
  return { requests, maxSeq };
}

function loadContext(contextPath, stationRoot) {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(contextPath, "utf8").replace(/^\uFEFF/, "")); } catch (error) {
    throw new BridgeInputError("BRIDGE_CONTEXT_UNAVAILABLE", `cannot read active bridge context: ${error.code ?? error.message}`);
  }
  if (!parsed || parsed.v !== "avatar-bridge-context-v1") throw new BridgeInputError("INVALID_BRIDGE_CONTEXT", "bridge context version mismatch");
  const endpointId = safeSegment(parsed.endpointId, "endpointId");
  const jobId = safeSegment(parsed.jobId, "jobId");
  if (typeof parsed.remoteSessionId !== "string" || !SAFE_SESSION_RE.test(parsed.remoteSessionId)) {
    throw new BridgeInputError("BRIDGE_SESSION_UNAVAILABLE", "no bound persistent remote session for ask_local");
  }
  if (parsed.deferredOnly !== true || parsed.inlineBrokerEnabled === true) {
    throw new BridgeInputError("INVALID_BRIDGE_CONTEXT", "bridge context must declare deferred-only mode");
  }
  const bridgeDir = safeJoin(stationRoot, "avatars", endpointId, "state", jobId, "bridge");
  return { endpointId, jobId, remoteSessionId: parsed.remoteSessionId, bridgeDir };
}

export function runBridgeServer(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const log = options.log ?? ((m) => { try { process.stderr.write(`[avatar-bridge-mcp] ${m}\n`); } catch { /* ignore */ } });
  const cli = options.cli ?? parseArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const stationRoot = path.resolve(cli.station ?? path.resolve(scriptDir, ".."));
  const contextPath = path.resolve(cli.context ?? path.join(stationRoot, "avatars", "bridge-context.json"));
  const bridgeInstanceId = randomUUID();
  let activeContext = null;
  function refreshContext() {
    activeContext = loadContext(contextPath, stationRoot);
    return activeContext;
  }
  function readCallMap(ctx) {
    const p = path.join(ctx.bridgeDir, ".callmap.json");
    try { return readJsonIf(p) ?? {}; } catch { log("callmap unreadable; using empty in-memory map"); return {}; }
  }
  function writeCallMap(ctx, map) {
    try { atomicWriteJson(path.join(ctx.bridgeDir, ".callmap.json"), map); } catch (error) {
      log(`callmap write failed after durable request: ${error.message}`);
    }
  }
  function executeAskLocal(jsonRpcId, args) {
    const ctx = refreshContext();
    const callKey = `${bridgeInstanceId}:${String(jsonRpcId)}`;
    const now = Date.now();
    let rawArgsHash;
    try { rawArgsHash = sha256Tag(canonicalJson(args ?? {})); } catch { rawArgsHash = null; }
    let normalized;
    try {
      normalized = normalizeToolArguments(args, { now });
    } catch (error) { throw error; }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = withJobLock(ctx.bridgeDir, () => {
        const callMap = readCallMap(ctx);
        const prior = callMap[callKey];
        if (prior && prior.result) {
          if (prior.argsHash && rawArgsHash && prior.argsHash !== rawArgsHash) {
            throw new BridgeInputError("REPLAY_MISMATCH", "same bridge instance/JSON-RPC id reused with different arguments");
          }
          return prior.result;
        }
        const counterPath = path.join(ctx.bridgeDir, ".seq.json");
        let counterSeq = 0;
        try {
          const counter = readJsonIf(counterPath);
          if (counter !== null) {
            if (!Number.isInteger(counter.lastSeq) || counter.lastSeq < 0) throw new Error("corrupt .seq.json");
            counterSeq = counter.lastSeq;
          }
        } catch (error) {
          throw new BridgeInputError("BRIDGE_STATE_CORRUPT", `cannot read seq counter: ${error.message}`);
        }
        const scanned = scanRequests(ctx.bridgeDir);
        const lastSeq = Math.max(counterSeq, scanned.maxSeq);
        const seq = lastSeq + 1;
        if (seq > MAX_REQUESTS_PER_JOB) throw new BridgeInputError("BRIDGE_REQUEST_LIMIT", `job bridge request limit ${MAX_REQUESTS_PER_JOB} exceeded`);
        const requestId = randomUUID();
        const nonce = randomBytes(32).toString("hex");
        const reqFields = {
          v: AVATAR_BRIDGE_REQUEST_VERSION,
          endpointId: ctx.endpointId, jobId: ctx.jobId, remoteSessionId: ctx.remoteSessionId,
          requestId, nonce, seq,
          kind: normalized.kind, question: normalized.question, refs: normalized.refs,
          expiresAt: normalized.expiresAt, deferredJobId: ctx.jobId,
        };
        const requestHash = computeRequestHash(reqFields);
        const provisionalItems = [...scanned.requests, { requestId, requestHash, expiresAt: normalized.expiresAt }];
        const provisionalManifestHash = computeManifestHash({
          endpointId: ctx.endpointId, jobId: ctx.jobId, remoteSessionId: ctx.remoteSessionId, items: provisionalItems,
        });
        const request = {
          ...reqFields,
          request_remote_seq: seq,
          bridgeInstanceId, mcpJsonRpcId: typeof jsonRpcId === "string" || typeof jsonRpcId === "number" ? jsonRpcId : null,
          ...(normalized.declaredExpectedCount !== undefined ? { declaredExpectedCount: normalized.declaredExpectedCount } : {}),
          manifestHash: provisionalManifestHash,
          requestHash,
        };
        try {
          atomicWriteJson(path.join(ctx.bridgeDir, `${requestId}.req.json`), request);
        } catch (error) {
          throw new BridgeInputError("BRIDGE_WRITE_FAILED", `cannot persist request file: ${error.code ?? error.message}`);
        }
        // Best effort counter update; scanRequests recovers the max durable seq if this fails.
        try { atomicWriteJson(counterPath, { lastSeq: seq }); } catch (error) { log(`seq counter update failed after durable request: ${error.message}`); }
        const deferred = {
          status: "deferred",
          bridgeRequestId: requestId,
          requestHash,
          bridgeManifestHash: provisionalManifestHash,
        };
        const mcpResult = {
          content: [{ type: "text", text: JSON.stringify(deferred) }],
          structuredContent: deferred,
          isError: false,
        };
        callMap[callKey] = { argsHash: rawArgsHash, result: mcpResult };
        writeCallMap(ctx, callMap);
        return mcpResult;
      });
      return result;
    }
    throw new BridgeInputError("BRIDGE_WRITE_FAILED", "unreachable");
  }

  function toolError(error, id) {
    const code = error instanceof BridgeInputError ? error.code : "BRIDGE_ERROR";
    if (!(error instanceof BridgeInputError)) log(`tools/call error id=${String(id)}: ${error?.stack ?? error}`);
    const payload = { error: code, message: error instanceof Error ? error.message : String(error) };
    return { content: [{ type: "text", text: JSON.stringify(payload) }], isError: true };
  }

  function handleMessage(message) {
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const { id, method } = message;
    const notification = id === undefined;
    if (typeof method !== "string") {
      return notification ? null : { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
    }
    try {
      if (method === "initialize") {
        const requested = message.params && typeof message.params.protocolVersion === "string" ? message.params.protocolVersion : "2025-06-18";
        return {
          jsonrpc: "2.0", id,
          result: {
            protocolVersion: requested,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "avatar-ask-local-bridge", version: AVATAR_BRIDGE_MCP_VERSION },
            instructions: "ask_local is deferred-only: it records a durable request and immediately returns status=deferred. It never returns or waits for a local answer. When you receive deferred, stop this turn with a short needs_local summary; do not fabricate an answer. Ask only for missing facts needed for this task. Never request secrets, writes or extra permissions. Do not poll or resubmit a pending question.",
          },
        };
      }
      if (method === "notifications/initialized" || method === "notifications/cancelled" || method === "notifications/roots/list_changed") return null;
      if (method === "ping") return notification ? null : { jsonrpc: "2.0", id, result: {} };
      if (method === "tools/list") {
        if (notification) return null;
        return {
          jsonrpc: "2.0", id,
          result: { tools: [{ name: "ask_local", description: ASK_LOCAL_TOOL_DESCRIPTION, inputSchema: ASK_LOCAL_INPUT_SCHEMA }] },
        };
      }
      if (method === "tools/call") {
        if (notification) return null;
        const params = message.params ?? {};
        if (params.name !== "ask_local") {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } };
        }
        try {
          return { jsonrpc: "2.0", id, result: executeAskLocal(id, params.arguments ?? {}) };
        } catch (error) {
          return { jsonrpc: "2.0", id, result: toolError(error, id) };
        }
      }
      if (notification) return null;
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (error) {
      log(`handler error: ${error?.stack ?? error}`);
      if (notification) return null;
      return { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } };
    }
  }

  function writeFrame(frame) {
    if (frame === null || frame === undefined) return;
    output.write(`${JSON.stringify(frame)}\n`);
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    let message;
    try { message = JSON.parse(line); } catch {
      writeFrame({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    writeFrame(handleMessage(message));
  });
  rl.on("close", () => { if (options.exitOnClose !== false && input === process.stdin) process.exitCode = 0; });
  input.on?.("error", (error) => log(`stdin error: ${error.message}`));
  return { handleMessage, bridgeInstanceId, executeAskLocal };
}

if (isMain) {
  process.on("uncaughtException", (error) => {
    try { process.stderr.write(`[avatar-bridge-mcp] uncaught: ${error?.stack ?? error}\n`); } catch { /* ignore */ }
    process.exit(1);
  });
  try { runBridgeServer(); } catch (error) {
    try { process.stderr.write(`[avatar-bridge-mcp] fatal: ${error?.stack ?? error}\n`); } catch { /* ignore */ }
    process.exit(2);
  }
}
