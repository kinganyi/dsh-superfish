/** N1 prototype only. No production routes, database or desktop profile bindings. */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";

export interface AcpLaunch {
  key?: string;
  command: string;
  args?: readonly string[];
  cwd: string;
  /** Explicit overrides on the DSH runtime's scrubbed parent environment. */
  env?: NodeJS.ProcessEnv;
  permissionPolicy: "allow_once" | "reject";
}

type PermissionCounts = { allow_once: number; reject_once: number; cancelled: number };
type Initialization = { protocolVersion: number; agentInfo?: { name: string; version: string } };
export interface PersistentAcpClient {
  readonly key: string;
  readonly initialized: Initialization;
  readonly permissions: Readonly<PermissionCounts>;
  newSession(cwd: string): Promise<string>;
  prompt(sessionId: string, text: string): Promise<{ text: string; stopReason: string }>;
}

// Narrow runtime ports: the SDK and process service are already installed by DSH,
// not dependencies of the plugin. No host packages are loaded on module import.
type Handlers = {
  requestPermission(request: { sessionId: string; options: { kind: string; optionId: string }[] }): {
    outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
  };
  sessionUpdate(event: { sessionId: string; update: {
    sessionUpdate: string; content?: { type: string; text?: string };
  } }): void;
};
interface Sdk {
  PROTOCOL_VERSION: number;
  ndJsonStream(output: ReturnType<typeof Writable.toWeb>, input: ReturnType<typeof Readable.toWeb>): unknown;
  ClientSideConnection: new (handlers: () => Handlers, stream: unknown) => {
    closed: Promise<void>;
    initialize(input: { protocolVersion: number; clientCapabilities: object }): Promise<Initialization>;
    newSession(input: { cwd: string; mcpServers: [] }): Promise<{ sessionId: string }>;
    prompt(input: { sessionId: string; prompt: [{ type: "text"; text: string }] }): Promise<{ stopReason: string }>;
  };
}
type Outcome = { exitCode: number | null; signal: string | null };
type Child = {
  stdin: Writable; stdout: Readable; stderr: Readable;
  done: Promise<Outcome>;
  terminate(): void;
  waitForExit(signal?: AbortSignal): Promise<boolean>;
};
interface Host {
  plugin(runtime: unknown): Promise<{ dispose(): Promise<void> }>;
  subprocess: { spawn(spec: {
    argv: string[]; cwd: string; env?: NodeJS.ProcessEnv; graceMs: number;
    stdio: { stdin: "pipe"; stdout: "pipe"; stderr: "pipe" };
  }): Child };
}

async function launch(spec: AcpLaunch, graceMs: number) {
  const source = process.env.DSH_SOURCE;
  if (!source || !isAbsolute(source)) throw new Error("Set DSH_SOURCE to the absolute DSH checkout path");
  const acp = createRequire(join(source, "packages/acp/acp/package.json"));
  const sdk: Sdk = acp("@agentclientprotocol/sdk");
  const local = createRequire(join(source, "packages/subprocess/subprocess-local/package.json"));
  const ctx: Host = new (local("@deepseek-ai/cordis").Context)();
  const fiber = await ctx.plugin(local("@deepseek-ai/dsh-subprocess-local").LocalSubprocessRuntime);
  try {
    const child = ctx.subprocess.spawn({
      argv: [spec.command, ...(spec.args ?? [])], cwd: spec.cwd, env: spec.env, graceMs,
      stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    });
    // Never log untrusted server diagnostics or let an unread stderr block ACP.
    child.stderr.resume();
    return { child, fiber, sdk };
  } catch (error) {
    await fiber.dispose();
    throw error;
  }
}

type Transport = Awaited<ReturnType<typeof launch>>;
export type AcpExit = Outcome & { forced: boolean; treeExited: true };

async function shutdown({ child, fiber }: Transport, graceMs: number): Promise<boolean> {
  try {
    child.stdin.end();
    // A direct 'exit' is not an exit proof for descendants. DSH owns the Windows
    // Job / POSIX range and escalates independently of the protocol stream.
    const forced = !await child.waitForExit(AbortSignal.timeout(graceMs));
    if (forced) {
      child.terminate();
      if (!await child.waitForExit()) throw new Error("ACP process range still active");
    }
    return forced;
  } finally {
    await fiber.dispose();
  }
}

async function connect(
  { child, sdk }: Transport, key: string, policy: AcpLaunch["permissionPolicy"],
  signal: AbortSignal, disconnect: () => void, timeoutMs: number,
): Promise<PersistentAcpClient> {
  child.done.then(disconnect, disconnect);
  signal.throwIfAborted();
  const sessions = new Set<string>();
  const turns = new Map<string, string[]>();
  const counts = { allow_once: 0, reject_once: 0, cancelled: 0 };
  const stream = sdk.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  const rpc = new sdk.ClientSideConnection(() => ({
    requestPermission({ sessionId, options }) {
      // Never select a durable permission or approve an unsolicited request.
      const kind = policy === "allow_once" && turns.has(sessionId) && !signal.aborted ? "allow_once" : "reject_once";
      const choice = options.find(option => option.kind === kind);
      if (!choice) {
        counts.cancelled++;
        return { outcome: { outcome: "cancelled" } };
      }
      counts[kind]++;
      return { outcome: { outcome: "selected", optionId: choice.optionId } };
    },
    sessionUpdate({ sessionId, update }) {
      const block = update.content;
      if (update.sessionUpdate === "agent_message_chunk" && block?.type === "text" && typeof block.text === "string") {
        turns.get(sessionId)?.push(block.text);
      }
    },
  }), stream);
  rpc.closed.then(disconnect, disconnect);

  async function call<T>(method: string, run: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const stop = Promise.withResolvers<never>();
    const onClose = () => stop.reject(signal.reason);
    signal.addEventListener("abort", onClose, { once: true });
    const timer = setTimeout(() => {
      stop.reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
      // A late update has no turn id. Never reuse the stream after a timeout.
      disconnect();
    }, timeoutMs);
    try {
      return await Promise.race([run(), stop.promise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onClose);
    }
  }

  const initialized = await call("initialize", () => rpc.initialize({
    protocolVersion: sdk.PROTOCOL_VERSION, clientCapabilities: {},
  }));
  if (initialized.protocolVersion !== sdk.PROTOCOL_VERSION) throw new Error("ACP protocol version mismatch");
  return {
    key, initialized,
    get permissions() { return { ...counts }; },
    async newSession(cwd) {
      const { sessionId } = await call("session/new", () => rpc.newSession({ cwd: resolve(cwd), mcpServers: [] }));
      if (!sessionId || sessions.has(sessionId)) throw new Error("Invalid or duplicate ACP session id");
      sessions.add(sessionId);
      return sessionId;
    },
    async prompt(sessionId, text) {
      if (!sessions.has(sessionId)) throw new Error("Unknown ACP session");
      if (turns.has(sessionId)) throw new Error("ACP session already has an active prompt");
      const chunks: string[] = [];
      turns.set(sessionId, chunks);
      try {
        const result = await call("session/prompt", () => rpc.prompt({ sessionId, prompt: [{ type: "text", text }] }));
        return { text: chunks.join(""), stopReason: result.stopReason };
      } finally {
        turns.delete(sessionId);
      }
    },
  };
}

interface Entry {
  signature: string;
  opening: Promise<Transport>;
  ready: Promise<PersistentAcpClient>;
  controller: AbortController;
  closing?: Promise<AcpExit | undefined>;
}

/** One handshake per key, including concurrent acquire calls. Always close in finally. */
export class PersistentAcpClientPool {
  readonly #entries = new Map<string, Entry>();
  readonly #graceMs: number;
  readonly #timeoutMs: number;

  constructor({ graceMs = 1500, timeoutMs = 120_000 } = {}) {
    if (![graceMs, timeoutMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647)) {
      throw new RangeError("Invalid ACP timeout");
    }
    this.#graceMs = graceMs;
    this.#timeoutMs = timeoutMs;
  }

  async acquire(input: AcpLaunch): Promise<PersistentAcpClient> {
    const spec = { ...input, args: [...(input.args ?? [])], env: { ...input.env }, cwd: resolve(input.cwd) };
    const signature = createHash("sha256").update(JSON.stringify([
      spec.command, spec.args, spec.cwd, Object.entries(spec.env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      spec.permissionPolicy,
    ])).digest("hex");
    const key = spec.key ?? signature;
    const cached = this.#entries.get(key);
    if (cached) {
      if (cached.closing) throw new Error("ACP connection closing");
      if (cached.signature !== signature) throw new Error("ACP key already bound to a different launch or policy");
      return cached.ready;
    }
    const controller = new AbortController();
    const opening = launch(spec, this.#graceMs);
    const disconnect = () => {
      if (this.#entries.get(key) !== entry || entry.closing) return;
      // Failed teardown remains attached to this key and is surfaced by close().
      void this.close(key).catch(() => {});
    };
    const ready = opening.then(transport => connect(
      transport, key, spec.permissionPolicy, controller.signal, disconnect, this.#timeoutMs,
    )).catch(async error => {
      if (this.#entries.get(key) === entry) await this.close(key);
      throw error;
    });
    const entry: Entry = { signature, opening, ready, controller };
    this.#entries.set(key, entry);
    return ready;
  }

  async close(key: string): Promise<AcpExit | undefined> {
    const entry = this.#entries.get(key);
    if (!entry) return;
    if (!entry.closing) {
      entry.controller.abort(new Error("ACP connection closed"));
      entry.closing = entry.opening.then(async transport => {
        const forced = await shutdown(transport, this.#graceMs);
        // A failed spawn can reject done even after the managed range is empty.
        // Propagate that failure without permanently poisoning this key.
        this.#entries.delete(key);
        return { ...await transport.child.done, forced, treeExited: true as const };
      }, () => {
        this.#entries.delete(key); // launch already disposed its fiber
        return undefined;
      });
    }
    return entry.closing;
  }
}
