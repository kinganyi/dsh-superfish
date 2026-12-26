/** Host-owned ACP connections. Launch authority stays with the caller; no profile/database access. */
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
type SelectValue = { value: string };
type ConfigOption = {
  id: string; type: string; category?: string | null; currentValue: string | boolean;
  options?: readonly (SelectValue | { options: readonly SelectValue[] })[];
};
export type AcpModelState = Readonly<{ configId: string; current: string; available: readonly string[] }>;
export interface AcpPromptOptions {
  signal?: AbortSignal;
  modelId?: string;
  onProgress?: (chunk: string) => void | Promise<void>;
}
type PromptResult = { text: string; stopReason: string };
type Turn = { chunks: string[]; cancelled: boolean; progress?: AcpPromptOptions['onProgress'] };

export class AcpReconciliationError extends Error {
  readonly code = 'ACP_RECONCILIATION_REQUIRED';
  constructor(message: string, readonly sessionIds: readonly string[]) {
    super(message);
    this.name = 'AcpReconciliationError';
  }
}

function modelState(options?: readonly ConfigOption[] | null): AcpModelState | null {
  const option = options?.find(o => o.type === 'select' && (o.category === 'model' || (!o.category && o.id === 'model')));
  if (!option || typeof option.currentValue !== 'string') return null;
  const values = (option.options ?? []).flatMap(o => 'options' in o ? o.options.map(v => v.value) : [o.value]);
  return Object.freeze({ configId: option.id, current: option.currentValue, available: Object.freeze(values) });
}

export interface PersistentAcpClient {
  readonly key: string;
  readonly initialized: Initialization;
  readonly permissions: Readonly<PermissionCounts>;
  newSession(cwd: string): Promise<string>;
  /** Legacy fail-fast API. enqueuePrompt shares its per-session lock. */
  prompt(sessionId: string, text: string, options?: AcpPromptOptions): Promise<PromptResult>;
  enqueuePrompt(sessionId: string, text: string, options?: AcpPromptOptions): Promise<PromptResult>;
  cancel(sessionId: string): Promise<boolean>;
  readModel(sessionId: string): AcpModelState | null;
  setModel(sessionId: string, modelId: string): Promise<AcpModelState>;
  /** Release local cached model state for an idle session without touching the shared connection. Returns false when unknown or busy. */
  releaseSession?(sessionId: string): boolean;
}

// Narrow runtime ports: the SDK and process service are already installed by DSH,
// not dependencies of the plugin. No host packages are loaded on module import.
type Handlers = {
  requestPermission(request: { sessionId: string; options: { kind: string; optionId: string }[] }): {
    outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
  };
  sessionUpdate(event: { sessionId: string; update: {
    sessionUpdate: string; content?: { type: string; text?: string }; configOptions?: ConfigOption[];
  } }): void;
};
export interface AcpSdk {
  PROTOCOL_VERSION: number;
  ndJsonStream(output: ReturnType<typeof Writable.toWeb>, input: ReturnType<typeof Readable.toWeb>): unknown;
  ClientSideConnection: new (handlers: () => Handlers, stream: unknown) => {
    closed: Promise<void>;
    initialize(input: { protocolVersion: number; clientCapabilities: object }): Promise<Initialization>;
    newSession(input: { cwd: string; mcpServers: [] }): Promise<{ sessionId: string; configOptions?: ConfigOption[] | null }>;
    setSessionConfigOption(input: { sessionId: string; configId: string; value: string }): Promise<{ configOptions: ConfigOption[] }>;
    cancel(input: { sessionId: string }): Promise<void>;
    prompt(input: { sessionId: string; prompt: [{ type: "text"; text: string }] }): Promise<{ stopReason: string }>;
  };
}
type Outcome = { exitCode: number | null; signal: string | null };
export type AcpChild = {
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
  }): AcpChild };
}

export interface AcpTransport {
  child: AcpChild;
  sdk: AcpSdk;
  fiber: { dispose(): Promise<void> };
}

export type AcpLaunchFactory = (spec: AcpLaunch, graceMs: number) => Promise<AcpTransport>;

async function launch(spec: AcpLaunch, graceMs: number): Promise<AcpTransport> {
  const source = process.env.DSH_SOURCE;
  if (!source || !isAbsolute(source)) throw new Error("Set DSH_SOURCE to the absolute DSH checkout path");
  const acp = createRequire(join(source, "packages/acp/acp/package.json"));
  const sdk: AcpSdk = acp("@agentclientprotocol/sdk");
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

export type AcpExit = Outcome & { forced: boolean; treeExited: true };

async function shutdown({ child, fiber }: AcpTransport, graceMs: number): Promise<boolean> {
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

type Activity = <T>(fn: () => Promise<T>) => Promise<T>;
async function connect(
  { child, sdk }: AcpTransport, key: string, policy: AcpLaunch["permissionPolicy"],
  signal: AbortSignal, disconnect: (error?: AcpReconciliationError) => void, timeoutMs: number, track: Activity,
): Promise<PersistentAcpClient> {
  signal.throwIfAborted();
  const sessions = new Map<string, AcpModelState | null>();
  const turns = new Map<string, Turn>();
  const tails = new Map<string, Promise<void>>();
  const lost = () => disconnect(turns.size ? new AcpReconciliationError('ACP connection closed unexpectedly', [...turns.keys()]) : undefined);
  child.done.then(lost, lost);
  const counts = { allow_once: 0, reject_once: 0, cancelled: 0 };
  const stream = sdk.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  const rpc = new sdk.ClientSideConnection(() => ({
    requestPermission({ sessionId, options }) {
      // Never select a durable permission or approve an unsolicited request.
      const kind = policy === "allow_once" && turns.get(sessionId)?.cancelled === false && !signal.aborted ? "allow_once" : "reject_once";
      const choice = options.find(option => option.kind === kind);
      if (!choice) {
        counts.cancelled++;
        return { outcome: { outcome: "cancelled" } };
      }
      counts[kind]++;
      return { outcome: { outcome: "selected", optionId: choice.optionId } };
    },
    sessionUpdate({ sessionId, update }) {
      if (signal.aborted || !sessions.has(sessionId)) return;
      if (update.sessionUpdate === 'config_option_update') sessions.set(sessionId, modelState(update.configOptions));
      const turn = turns.get(sessionId);
      if (!turn || turn.cancelled) return;
      const block = update.content;
      if (update.sessionUpdate === "agent_message_chunk" && block?.type === "text" && typeof block.text === "string") {
        turn.chunks.push(block.text);
        try { void Promise.resolve(turn.progress?.(block.text)).catch(() => {}); } catch { /* isolated UI observer */ }
      }
    },
  }), stream);
  rpc.closed.then(lost, lost);

  async function call<T>(method: string, run: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const stop = Promise.withResolvers<never>();
    const onClose = () => stop.reject(signal.reason);
    signal.addEventListener("abort", onClose, { once: true });
    const timer = setTimeout(() => {
      const error = new AcpReconciliationError(`ACP ${method} timed out after ${timeoutMs}ms`, [...turns.keys()]);
      stop.reject(error);
      // A late update has no turn id. Never reuse the stream after a timeout.
      disconnect(error);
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

  function readModel(id: string) {
    signal.throwIfAborted();
    if (!sessions.has(id)) throw new Error('Unknown ACP session');
    return sessions.get(id) ?? null;
  }

  async function negotiate(sessionId: string, value: string) {
    const current = readModel(sessionId);
    if (!current) throw new Error('ACP model negotiation unsupported');
    if (current.current === value) return current;
    if (!current.available.includes(value)) throw new Error('ACP model not offered');
    const response = await call('session/set_config_option', () => rpc.setSessionConfigOption({ sessionId, configId: current.configId, value }));
    const actual = modelState(response.configOptions);
    sessions.set(sessionId, actual);
    if (!actual || actual.current !== value) throw new Error('ACP model readback mismatch');
    return actual;
  }

  async function cancel(sessionId: string) {
    const turn = turns.get(sessionId);
    if (!turn || turn.cancelled || signal.aborted) return false;
    turn.cancelled = true;
    // Keep the lock until session/prompt settles. An ack alone cannot fence late chunks.
    await call('session/cancel', () => rpc.cancel({ sessionId }));
    return true;
  }

  function schedule<T>(sessionId: string, queue: boolean, work: () => Promise<T>) {
    return track(async () => {
      readModel(sessionId); // validates session and connection generation
      const prior = tails.get(sessionId);
      if (prior && !queue) throw new Error('ACP session already has an active prompt');
      const slot = Promise.withResolvers<void>();
      tails.set(sessionId, slot.promise);
      try {
        if (prior) await prior;
        if (signal.aborted) throw new Error('ACP connection closed before dispatch');
        return await work();
      } finally {
        if (tails.get(sessionId) === slot.promise) tails.delete(sessionId);
        slot.resolve();
      }
    });
  }

  function prompt(sessionId: string, text: string, options: AcpPromptOptions = {}, queue = false) {
    const { signal: abort, modelId, onProgress } = options;
    return schedule(sessionId, queue, async () => {
      abort?.throwIfAborted();
      if (modelId !== undefined) await negotiate(sessionId, modelId);
      abort?.throwIfAborted();
      const turn: Turn = { chunks: [], progress: onProgress, cancelled: false };
      turns.set(sessionId, turn);
      const stop = () => { void cancel(sessionId).catch(lost); };
      abort?.addEventListener('abort', stop, { once: true });
      try {
        const result = await call('session/prompt', () => rpc.prompt({ sessionId, prompt: [{ type: 'text', text }] }));
        return { text: turn.chunks.join(''), stopReason: result.stopReason };
      } finally {
        abort?.removeEventListener('abort', stop);
        turns.delete(sessionId);
      }
    });
  }
  return {
    key, initialized,
    get permissions() { return { ...counts }; },
    newSession: cwd => track(async () => {
      const { sessionId, configOptions } = await call("session/new", () => rpc.newSession({ cwd: resolve(cwd), mcpServers: [] }));
      if (!sessionId || sessions.has(sessionId)) throw new Error("Invalid or duplicate ACP session id");
      sessions.set(sessionId, modelState(configOptions));
      return sessionId;
    }),
    prompt, cancel, readModel,
    releaseSession: (sessionId: string): boolean => {
      if (signal.aborted || !sessions.has(sessionId) || turns.has(sessionId) || tails.has(sessionId)) return false;
      sessions.delete(sessionId);
      return true;
    },
    enqueuePrompt: (id, text, options) => prompt(id, text, options, true),
    setModel: (id, value) => schedule(id, true, () => negotiate(id, value)),
  };
}

interface Entry {
  signature: string;
  opening: Promise<AcpTransport>;
  ready: Promise<PersistentAcpClient>;
  controller: AbortController;
  activity: Set<Promise<void>>;
  idleTimer?: ReturnType<typeof setTimeout>;
  closing?: Promise<AcpExit | undefined>;
}

export interface AcpPoolOptions {
  graceMs?: number;
  timeoutMs?: number;
  idleMs?: number;
  onReconciliationRequired?: (key: string, error: AcpReconciliationError) => void | Promise<void>;
  /** Test/host adapter hook; production defaults to the DSH-owned launcher above. */
  launch?: AcpLaunchFactory;
}

/** One handshake per key, including concurrent acquire calls. Always close in finally. */
export class PersistentAcpClientPool {
  readonly #entries = new Map<string, Entry>();
  readonly #graceMs: number;
  readonly #timeoutMs: number;
  readonly #idleMs: number;
  readonly #reconcile?: AcpPoolOptions['onReconciliationRequired'];
  readonly #launch?: AcpLaunchFactory;
  #draining = false;

  constructor({ graceMs = 1500, timeoutMs = 120_000, idleMs = 300_000, onReconciliationRequired, launch }: AcpPoolOptions = {}) {
    if (![graceMs, timeoutMs, idleMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647)) {
      throw new RangeError("Invalid ACP timeout");
    }
    this.#graceMs = graceMs;
    this.#timeoutMs = timeoutMs;
    this.#idleMs = idleMs;
    this.#reconcile = onReconciliationRequired;
    this.#launch = launch;
  }

  get size() { return this.#entries.size; }

  #armIdle(key: string, entry: Entry) {
    clearTimeout(entry.idleTimer);
    if (entry.closing || this.#draining || entry.activity.size) return;
    entry.idleTimer = setTimeout(() => {
      if (this.#entries.get(key) === entry && !entry.activity.size) void this.close(key).catch(() => {});
    }, this.#idleMs);
    entry.idleTimer.unref();
  }

  async acquire(input: AcpLaunch): Promise<PersistentAcpClient> {
    if (this.#draining) throw new Error('ACP pool shut down');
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
      const client = await cached.ready;
      if (cached.closing || this.#draining) throw new Error('ACP connection closed');
      this.#armIdle(key, cached);
      return client;
    }
    const controller = new AbortController();
    const opening = (this.#launch ?? launch)(spec, this.#graceMs);
    const disconnect = (reason?: AcpReconciliationError) => {
      if (this.#entries.get(key) !== entry || entry.closing) return;
      // Failed teardown remains attached to this key and is surfaced by close().
      void this.#close(key, reason).catch(() => {});
      if (reason?.sessionIds.length) {
        try { void Promise.resolve(this.#reconcile?.(key, reason)).catch(() => {}); } catch { /* observers cannot prevent teardown */ }
      }
    };
    const track: Activity = async work => {
      if (entry.closing || this.#draining || controller.signal.aborted) throw new Error('ACP connection closed');
      clearTimeout(entry.idleTimer);
      const active = Promise.withResolvers<void>();
      entry.activity.add(active.promise);
      try { return await work(); }
      finally {
        entry.activity.delete(active.promise);
        active.resolve();
        this.#armIdle(key, entry);
      }
    };
    const ready = opening.then(transport => connect(
      transport, key, spec.permissionPolicy, controller.signal, disconnect, this.#timeoutMs, track,
    )).catch(async error => {
      if (this.#entries.get(key) === entry) await this.close(key);
      throw error;
    });
    const entry: Entry = { signature, opening, ready, controller, activity: new Set() };
    this.#entries.set(key, entry);
    const client = await ready;
    if (entry.closing || this.#draining) throw new Error('ACP connection closed');
    this.#armIdle(key, entry);
    return client;
  }

  close(key: string) { return this.#close(key); }

  /** Refuse new work, let admitted turns (including queued ones) settle, then join every process tree. */
  async shutdown(drainMs = this.#graceMs): Promise<void> {
    if (!Number.isInteger(drainMs) || drainMs < 0 || drainMs > 2_147_483_647) throw new RangeError('Invalid ACP drain timeout');
    this.#draining = true;
    const active = [...this.#entries.values()].flatMap(entry => {
      clearTimeout(entry.idleTimer);
      return [...entry.activity];
    });
    if (drainMs && active.length) {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.all(active), new Promise<void>(resolve => { deadline = setTimeout(resolve, drainMs); })]);
      } finally { clearTimeout(deadline); }
    }
    const results = await Promise.allSettled([...this.#entries.keys()].map(key => this.close(key)));
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'ACP shutdown failed');
  }

  async #close(key: string, reason?: AcpReconciliationError): Promise<AcpExit | undefined> {
    const entry = this.#entries.get(key);
    if (!entry) return;
    if (!entry.closing) {
      clearTimeout(entry.idleTimer);
      entry.controller.abort(reason ?? new Error("ACP connection closed"));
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
