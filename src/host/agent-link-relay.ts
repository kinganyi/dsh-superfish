/**
 * Programmatic main-turn relay for direct-bound DSH sessions (DSH 0.4.0-rc.1).
 *
 * A direct-bound host session must hand its genuine plain-text user turn to the
 * target once and must not run local inference for that turn. The relay listens
 * on `agent/pre-step` to learn the exact admitted user message (id, source,
 * single text block, host session, turn, step, turn AbortSignal) and on
 * `llm/stream` to take over only the matching host-agent-loop main request.
 *
 * Runtime-marker policy: `@deepseek-ai/dsh-llm` is externalized by the host
 * bundle, and a linked worktree/release cannot resolve it reliably at load
 * time. A static bare import could therefore prevent the whole plugin from
 * loading. Instead the host's exported `isAgentLoopRequest` is probed at
 * runtime (bare specifier and the public `pluginPackages` installation entry)
 * without bundling a private copy; if it is unavailable or belongs to another
 * copy, the strict fallback below still proves request origin.
 *
 * Strict fallback proof (host 0.4.0-rc.1 loop request shape): deep-frozen
 * request object, frozen non-empty messages array, no `purpose`/`system`
 * auxiliary fields, a `toolHistory` table, a sessionId, and the exact
 * AbortSignal captured at pre-step plus the exact admitted user message by
 * stable id/source/text (the latest genuine `source.kind === "user"` message,
 * not necessarily the last request message). Hand-built auxiliary calls such
 * as title/compaction/summary generation are neither frozen nor marked and do
 * not carry the captured signal/message identity together.
 *
 * Once a direct step is armed, every failure (missing identity, invalid input,
 * binding change, retry/duplicate, cancellation, send rejection/uncertainty)
 * ends the stream without calling `next()`, so local inference is never used
 * as a fallback. Unbound sessions and `self`/`command` bindings are untouched.
 *
 * The trusted host assembly installs the relay with `resolutionPolicy:
 * "fail-closed"`: its resolve port reads persisted session mappings/bindings,
 * so any unreadable/uncertain resolution rejects the main turn even on a cold
 * relay (no cached lastDirect evidence). Only same-moment explicit `null`
 * (confirmed no mapping/no binding) or a confirmed `command`/`self` binding
 * keeps ordinary native handling. The default `"legacy-native"` policy keeps
 * the historical pure-port convention for compatible adapters.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LinkMode, LinkResult } from "../shared/agent-link.ts";

/** One current host-session binding as reported by the trusted port. */
export interface AgentLinkRelayBinding {
  sessionUid: string;
  generation: number;
  mode: LinkMode;
}
/** Explicit "resolution temporarily unavailable" marker (never confused with no binding). */
export interface AgentLinkRelayResolveUnavailable {
  readonly unavailable: true;
}

/** Input handed to the trusted relay port for one genuine user turn. */
export interface AgentLinkRelaySendInput {
  sessionUid: string;
  generation: number;
  requestId: string;
  text: string;
  signal: AbortSignal;
}

/** Notification sent immediately before a completed non-empty reply is yielded back to the host. */
export interface AgentLinkMirroredInput {
  hostSessionId: string;
  turn: number;
  step: number;
  requestId: string;
}

/** Host integration ports; supplied by the integrator, never by model input. */
export interface AgentLinkRelayPorts {
  resolve(hostSessionId: string): AgentLinkRelayBinding | AgentLinkRelayResolveUnavailable | null;
  send(input: AgentLinkRelaySendInput): Promise<LinkResult>;
  /**
   * Policy for a resolution that is neither a confirmed direct binding nor
   * same-moment explicit `null` / `command` / `self` evidence.
   * - `"legacy-native"` (default): preserve the historical pure-port contract —
   *   an unresolved, never-direct session is left to native handling; an earlier
   *   direct resolution in this instance still fails closed when resolution
   *   later becomes unavailable.
   * - `"fail-closed"`: any unresolved/unavailable/undefined/malformed/throwing/
   *   async resolution rejects the main request regardless of warm-up cache.
   * Omitting the option keeps existing compatible ports and pure-port tests
   * unchanged; the trusted host assembly always declares `"fail-closed"`.
   */
  resolutionPolicy?: "legacy-native" | "fail-closed";
  /**
   * Optional synchronous record of one completed relayed reply. Called at most
   * once, only while the turn signal is still live and before the reply chunks
   * are handed to the host. A throwing recorder is contained and never causes
   * a resend or a second reply.
   */
  onMirrored?(input: AgentLinkMirroredInput): void;
}

/** Returned cleanup function; `ready` is true only while core listeners are installed. */
export interface AgentLinkRelayCleanup {
  (): void;
  readonly ready: boolean;
}

/**
 * Minimal structural host context surface used here. Keeping this structural
 * avoids importing host runtime modules into the plugin bundle.
 */
export interface AgentLinkRelayContext {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cordis listener shapes are structural.
  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean; global?: boolean }): unknown;
  get?(name: string): unknown;
}

type Resolution =
  | { kind: "none" }
  | { kind: "non-direct" }
  | { kind: "invalid-direct" }
  | { kind: "direct"; sessionUid: string; generation: number; delivery: DeliveryEligibility }
  | { kind: "error" };

type DeliveryEligibility = "ok" | "changed" | "unverified";

/** Internal-only runtime deliverability metadata; absent on hand-built legacy ports. */
const DELIVERY_BINDING_META = Symbol.for("superfish.agentLink.deliveryBindingMeta.v1");

type CaptureState = "armed" | "sending" | "settled";

interface Capture {
  sessionId: string;
  sessionUid: string;
  generation: number;
  turn: number;
  step: number;
  signal: AbortSignal;
  messageId: string;
  text: string;
  source: unknown;
  state: CaptureState;
  outcome?: string;
  mirrored?: boolean;
  invalidated?: "disposed";
}

type RelayFinishReason =
  | { kind: "stop" }
  | { kind: "error" | "aborted"; failure: { message: string; code: string } };

type RelayStreamChunk =
  | { type: "block-start"; index: number; blockType: "text" }
  | { type: "text-delta"; index: number; text: string }
  | { type: "block-end"; index: number; block: { type: "text"; text: string } }
  | { type: "finish"; reason: RelayFinishReason };

type AgentLoopRequestDetector = (request: unknown) => boolean;

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return isRecord(value)
    && typeof value.aborted === "boolean"
    && typeof value.addEventListener === "function"
    && typeof value.removeEventListener === "function";
}

function isThenableLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function")
    && value !== null
    && typeof (value as { then?: unknown }).then === "function";
}

/**
 * A value returned by a port that is intentionally not awaited here (for example a sync
 * `resolve` port mistakenly returning a Promise) must still have its rejection observed so
 * it can never surface as an unhandled rejection. Attaching the handler never waits.
 */
function consumeThenableRejection(value: unknown): void {
  if (!isThenableLike(value)) return;
  try {
    Promise.resolve(value).catch(() => {});
  } catch {
    /* a hostile thenable that throws while being adopted is already contained */
  }
}

function sessionIdOfAgent(agent: unknown): string | undefined {
  if (!isRecord(agent)) return undefined;
  const session = agent.session;
  const fromSession = isRecord(session) && typeof session.id === "string" && session.id.length > 0
    ? session.id
    : undefined;
  const fromAgent = typeof agent.id === "string" && agent.id.length > 0 ? agent.id : undefined;
  if (fromSession !== undefined && fromAgent !== undefined && fromSession !== fromAgent) return undefined;
  return fromSession ?? fromAgent;
}

function isGenuineUserMessage(message: unknown): message is Record<string, any> {
  return isRecord(message)
    && message.role === "user"
    && isRecord(message.source)
    && message.source.kind === "user"
    && !isSyntheticWakeMessage(message);
}

function hasSyntheticSourcePrefix(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized.startsWith("sf-agent-link-")
    || normalized.startsWith("sf-")
    || normalized.startsWith("msg_sf_");
}

/**
 * SuperFish-generated synthetic wakes are user-role prompts whose source
 * (kind/rpcId/plugin) or id carries the `sf-agent-link-` / `sf-` marker (the
 * legacy `msg_sf_` id prefix is included for the same self-wake family). They
 * must never be mistaken for the owner's genuine typed text and forwarded.
 */
function isSyntheticWakeMessage(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "user") return false;
  const source = isRecord(message.source) ? message.source : undefined;
  if (source !== undefined && Object.values(source).some(hasSyntheticSourcePrefix)) return true;
  return hasSyntheticSourcePrefix(message.id);
}

/** Exact plain-text payload of one user message: exactly one text block, no trimming. */
function pureTextOf(message: unknown): string | undefined {
  if (!isRecord(message) || message.role !== "user") return undefined;
  if (!isRecord(message.source) || message.source.kind !== "user") return undefined;
  const content = message.content;
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const block = content[0];
  if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return undefined;
  return block.text;
}

function clonePlain<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => clonePlain(item)) as unknown as T;
  if (isRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) copy[key] = clonePlain(value[key]);
    return copy as T;
  }
  return value;
}

function samePlainData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => samePlainData(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(key => Object.prototype.hasOwnProperty.call(b, key) && samePlainData(a[key], b[key]));
  }
  return false;
}

function sameUserMessage(a: unknown, b: unknown): boolean {
  if (!isGenuineUserMessage(a) || !isGenuineUserMessage(b)) return false;
  if (a.id !== b.id) return false;
  const aText = pureTextOf(a);
  const bText = pureTextOf(b);
  if (aText === undefined || bText === undefined || aText !== bText) return false;
  return samePlainData(a.content, b.content) && samePlainData(a.source, b.source);
}

/**
 * Read the runtime's non-enumerable deliverability verdict. A summary without the
 * metadata keeps the historical pure-port route contract; a present but malformed
 * verdict fails closed. The optional verifier re-reads the live lifecycle so a
 * cached summary cannot keep old proof across output boundaries.
 */
function deliveryEligibilityOf(raw: Record<string, any>): DeliveryEligibility {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(raw, DELIVERY_BINDING_META);
  } catch {
    return "unverified";
  }
  if (descriptor === undefined) return "ok";
  if (descriptor.enumerable !== false) return "unverified";
  const value = descriptor.value;
  if (!isRecord(value)) return "unverified";
  const verify = value.verify;
  if (verify !== undefined) {
    if (typeof verify !== "function") return "unverified";
    let verdict: unknown;
    try {
      verdict = (verify as () => unknown).call(value);
    } catch {
      return "unverified";
    }
    if (isThenableLike(verdict)) {
      consumeThenableRejection(verdict);
      return "unverified";
    }
    return verdict === "ok" || verdict === "changed" || verdict === "unverified" ? verdict : "unverified";
  }
  return value.state === "ok" || value.state === "changed" || value.state === "unverified"
    ? value.state
    : "unverified";
}

function classifyResolution(raw: unknown): Resolution {
  if (raw === null) return { kind: "none" };
  // A synchronous port cannot resolve an async value; treat it as temporarily unavailable
  // (never as a confirmed unbound session) and observe a rejection so it cannot escape.
  if (isThenableLike(raw)) {
    consumeThenableRejection(raw);
    return { kind: "error" };
  }
  if (!isRecord(raw)) return { kind: "error" };
  if (raw.unavailable === true) return { kind: "error" };
  if (raw.mode === "self" || raw.mode === "command") return { kind: "non-direct" };
  if (raw.mode !== "direct") return { kind: "error" };
  const sessionUid = raw.sessionUid;
  const generation = raw.generation;
  if (
    typeof sessionUid !== "string"
    || sessionUid.length === 0
    || typeof generation !== "number"
    || !Number.isSafeInteger(generation)
    || generation < 1
  ) {
    return { kind: "invalid-direct" };
  }
  return { kind: "direct", sessionUid, generation, delivery: deliveryEligibilityOf(raw) };
}

/**
 * The host loop request proof. The marker, when the runtime exposes the same
 * `@deepseek-ai/dsh-llm` instance, is authoritative for its marked requests.
 * The strict structural proof is always tried when the marker is absent or
 * returns false (including a foreign module copy whose WeakSet cannot know
 * host loop requests). A hand-built auxiliary request cannot satisfy it.
 */
function strictLoopRequestProof(options: Record<string, any>): boolean {
  try {
    if (!Object.isFrozen(options)) return false;
    if (options.purpose !== undefined) return false;
    if (options.system !== undefined) return false;
    if (typeof options.provider !== "string" || typeof options.model !== "string") return false;
    if (typeof options.sessionId !== "string" || options.sessionId.length === 0) return false;
    const messages = options.messages;
    if (!Array.isArray(messages) || messages.length === 0 || !Object.isFrozen(messages)) return false;
    if (!("toolHistory" in options)) return false;
    const history = options.toolHistory;
    if (!isRecord(history) || !Array.isArray(history.tools) || !Array.isArray(history.updates)) return false;
    if (!isAbortSignalLike(options.signal)) return false;
    return true;
  } catch {
    return false;
  }
}

function matchesCapture(options: Record<string, any>, capture: Capture): boolean {
  if (options.sessionId !== capture.sessionId) return false;
  if (options.signal !== capture.signal) return false;
  const messages = options.messages;
  if (!Array.isArray(messages)) return false;
  let latestGenuine: unknown;
  const byId: unknown[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.id === capture.messageId) byId.push(message);
    if (isGenuineUserMessage(message)) latestGenuine = message;
  }
  if (byId.length !== 1) return false;
  const matched = byId[0];
  if (!isGenuineUserMessage(matched)) return false;
  if (matched !== latestGenuine) return false;
  if (pureTextOf(matched) !== capture.text) return false;
  if (!samePlainData(matched.source, capture.source)) return false;
  return true;
}

/**
 * The trusted host port may report the request's own settlement generation on the send
 * result (the runtime attaches the receipt generation for this exact request). Only that
 * proof may advance the generation the relay expects after the send: the captured
 * generation itself, or the single G→G+1 step this same request can cause through first
 * creation / confirmed-deletion replacement. Any other value (or no value at all) keeps
 * the captured generation, so an arbitrary newer generation is never accepted as proof.
 */
function settlementGenerationOf(result: Record<string, any>, capture: Capture): number {
  let value: unknown;
  try {
    value = result.generation;
  } catch {
    return capture.generation;
  }
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || (value !== capture.generation && value !== capture.generation + 1)
  ) {
    return capture.generation;
  }
  return value;
}

async function* failureStream(kind: "error" | "aborted", code: string, message: string): AsyncIterable<RelayStreamChunk> {
  yield { type: "finish", reason: { kind, failure: { message, code } } };
}

function abortedStream(): AsyncIterable<RelayStreamChunk> {
  return failureStream("aborted", "ABORTED", "Agent Link 直传已取消");
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<
  | { kind: "value"; value: T }
  | { kind: "rejected"; error: unknown }
  | { kind: "aborted" }
> {
  if (signal.aborted) return Promise.resolve({ kind: "aborted" });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { kind: "value"; value: T } | { kind: "rejected"; error: unknown } | { kind: "aborted" }): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = (): void => { finish({ kind: "aborted" }); };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { finish({ kind: "value", value }); },
      (error: unknown) => { finish({ kind: "rejected", error }); },
    );
  });
}

function markerCandidates(ctx: AgentLinkRelayContext): string[] {
  // Prefer the installation's own package file (the same module instance the
  // host loop imported), then fall back to a bare runtime specifier.
  const candidates: string[] = [];
  try {
    const get = ctx.get;
    if (typeof get === "function") {
      const service = get.call(ctx, "pluginPackages");
      const resolution = isRecord(service) ? service.resolution : undefined;
      const entries = isRecord(resolution) && Array.isArray(resolution.entries) ? resolution.entries : undefined;
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (
            isRecord(entry)
            && entry.name === "@deepseek-ai/dsh-llm"
            && entry.scope === "installation"
            && typeof entry.packageDir === "string"
            && entry.packageDir.length > 0
          ) {
            candidates.push(pathToFileURL(join(entry.packageDir, "lib", "index.js")).href);
          }
        }
      }
    }
  } catch {
    /* pluginPackages is a public optional host service; absence keeps fallback proof */
  }
  candidates.push("@deepseek-ai/dsh-llm");
  return candidates;
}

/**
 * Install the host programmatic relay. The caller (host integrator) provides
 * `ports`; the returned disposer unregisters every listener, clears captures
 * and is idempotent. No host module is imported statically and no global
 * model selection or unrelated session is modified.
 */
export function installAgentLinkRelay(ctx: AgentLinkRelayContext, ports: AgentLinkRelayPorts): AgentLinkRelayCleanup {
  const rawOn = ctx && typeof ctx === "object" ? (ctx as { on?: unknown }).on : undefined;
  if (typeof rawOn !== "function") {
    const inactive = (() => {}) as AgentLinkRelayCleanup;
    Object.defineProperty(inactive, "ready", { value: false, enumerable: true });
    return inactive;
  }
  const on = rawOn as (event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean; global?: boolean }) => unknown;

  // The option is trusted integrator configuration, not user/model input. Reading it once at
  // install time keeps every routing decision below on the same declared policy. Only an
  // omitted policy or the explicit "legacy-native" value selects the compatible pure-port
  // default; any unknown/malformed value, or a throwing policy getter, fails closed instead
  // of silently permitting fallback.
  let failClosedOnUnresolved = false;
  try {
    const policy = isRecord(ports) ? (ports as { resolutionPolicy?: unknown }).resolutionPolicy : undefined;
    if (policy !== undefined && policy !== "legacy-native") {
      failClosedOnUnresolved = true;
    }
  } catch {
    failClosedOnUnresolved = true;
  }

  let disposed = false;
  let installed = false;
  let marker: AgentLoopRequestDetector | undefined;
  const captures = new Map<string, Capture>();
  const activeCaptures = new Set<Capture>();
  const lastDirect = new Map<string, { sessionUid: string; generation: number }>();
  const disposers: Array<() => void> = [];
  let sessionDisposedHookRegistered = false;
  // Installed lazily on first direct-relay state, then kept until cleanup unregisters it.
  let ensureSessionDisposedHook = (): void => {};

  const cleanup = (() => {
    if (disposed) return;
    disposed = true;
    installed = false;
    for (const dispose of disposers.splice(0)) {
      try { dispose(); } catch { /* ignore */ }
    }
    captures.clear();
    activeCaptures.clear();
    lastDirect.clear();
  }) as AgentLinkRelayCleanup;
  Object.defineProperty(cleanup, "ready", { get: () => installed && !disposed, enumerable: true });

  const register = (
    event: string,
    listener: (...args: any[]) => any,
    options?: { prepend?: boolean; global?: boolean },
    optional = false,
  ): void => {
    try {
      const disposer = on.call(ctx, event, listener, options);
      if (typeof disposer === "function") disposers.push(disposer as () => void);
    } catch (error: unknown) {
      if (!optional) throw error;
    }
  };

  const resolveSession = (sessionId: string): Resolution => {
    try {
      const resolve = (ports as { resolve?: unknown } | null)?.resolve;
      if (typeof resolve !== "function") {
        // A missing resolve port is absence of evidence, not confirmed "no binding".
        return failClosedOnUnresolved ? { kind: "error" } : { kind: "none" };
      }
      const resolution = classifyResolution((resolve as (hostSessionId: string) => unknown).call(ports, sessionId));
      if (resolution.kind === "direct") {
        ensureSessionDisposedHook();
        lastDirect.set(sessionId, { sessionUid: resolution.sessionUid, generation: resolution.generation });
      } else if (resolution.kind === "non-direct" || resolution.kind === "none") {
        lastDirect.delete(sessionId);
      }
      return resolution;
    } catch {
      return { kind: "error" };
    }
  };

  const isHostLoopRequest = (options: Record<string, any>): boolean => {
    if (marker !== undefined) {
      try {
        if (marker(options) === true) return true;
      } catch {
        /* foreign/broken marker falls through to strict proof */
      }
    }
    return strictLoopRequestProof(options);
  };

  const clearSession = (sessionId: string): void => {
    captures.delete(sessionId);
  };

  const onPreStep = async (payload: unknown, next: unknown): Promise<unknown> => {
    const proceed = typeof next === "function" ? next as () => Promise<unknown> : undefined;
    if (proceed === undefined) return undefined;
    if (disposed) return proceed();
    if (!isRecord(payload)) return proceed();
    const sessionId = sessionIdOfAgent(payload.agent);
    if (sessionId === undefined) return proceed();
    clearSession(sessionId);
    const decision = await proceed();
    if (disposed) return decision;
    const resolution = resolveSession(sessionId);

    if (resolution.kind === "error") {
      return failClosedOnUnresolved || lastDirect.has(sessionId) ? { kind: "reject" } : decision;
    }
    if (resolution.kind === "none" || resolution.kind === "non-direct") return decision;
    if (resolution.kind === "invalid-direct") return { kind: "reject" };
    // Direct binding: only exactly one genuine pure-text user message may enter.
    if (isRecord(decision) && decision.kind === "reject") return decision;
    if (!isRecord(decision) || decision.kind !== "enter" || !Array.isArray(decision.messages)) {
      return { kind: "reject" };
    }
    if (!Array.isArray(payload.messages)) return { kind: "reject" };
    if (payload.messages.length > 0 && payload.messages.every(isSyntheticWakeMessage)) {
      return { kind: "reject" };
    }
    const claimedGenuine = payload.messages.filter(isGenuineUserMessage);
    if (claimedGenuine.length !== 1) return { kind: "reject" };
    const original = claimedGenuine[0];
    const messageId = typeof original.id === "string" && original.id.length > 0 ? original.id : undefined;
    const text = pureTextOf(original);
    if (messageId === undefined || text === undefined || text.length === 0) return { kind: "reject" };
    const effectiveGenuine = decision.messages.filter(isGenuineUserMessage);
    if (effectiveGenuine.length !== 1 || !sameUserMessage(effectiveGenuine[0], original)) {
      return { kind: "reject" };
    }
    const signal = payload.signal;
    if (
      !isAbortSignalLike(signal)
      || !isPositiveInteger(payload.turn)
      || !isPositiveInteger(payload.step)
    ) {
      return { kind: "reject" };
    }
    ensureSessionDisposedHook();
    const capture: Capture = {
      sessionId,
      sessionUid: resolution.sessionUid,
      generation: resolution.generation,
      turn: payload.turn,
      step: payload.step,
      signal,
      messageId,
      text,
      source: clonePlain(original.source),
      state: "armed",
    };
    activeCaptures.add(capture);
    captures.set(sessionId, capture);
    return decision;
  };

  const takeover = (capture: Capture): AsyncIterable<RelayStreamChunk> => {
    return (async function* (): AsyncIterable<RelayStreamChunk> {
      try {
      if (disposed) {
        capture.state = "settled";
        capture.outcome = "disposed";
        yield* failureStream("error", "AGENT_LINK_DISPOSED", "Agent Link 直传已卸载，未回退本机推理");
        return;
      }
      const signal = capture.signal;
      if (signal.aborted) {
        capture.state = "settled";
        capture.outcome = "aborted";
        yield* abortedStream();
        return;
      }
      if (capture.invalidated !== undefined) {
        capture.state = "settled";
        capture.outcome = "disposed";
        yield* failureStream("error", "AGENT_LINK_DISPOSED", "Agent Link 会话已销毁，未发送旧原文");
        return;
      }
      if (capture.state !== "armed") {
        yield* failureStream("error", "AGENT_LINK_DUPLICATE", "Agent Link 本轮已处理，拒绝重复发送或本机回退");
        return;
      }
      // Re-resolve at the request boundary: a rebind/unbind between pre-step
      // and llm/stream must never route to the old or another target.
      const current = resolveSession(capture.sessionId);
      if (
        current.kind !== "direct"
        || current.sessionUid !== capture.sessionUid
        || current.generation !== capture.generation
      ) {
        capture.state = "settled";
        capture.outcome = "binding_changed";
        yield* failureStream("error", "AGENT_LINK_BINDING_CHANGED", "Agent Link 绑定已变更，已停止本轮且未改道");
        return;
      }
      if (current.delivery === "changed") {
        capture.state = "settled";
        capture.outcome = "binding_changed";
        yield* failureStream("error", "AGENT_LINK_BINDING_CHANGED", "Agent Link 直传身份已隔离或失效，已停止本轮且未改道");
        return;
      }
      if (current.delivery === "unverified") {
        capture.state = "settled";
        capture.outcome = "binding_changed";
        yield* failureStream("error", "AGENT_LINK_RESOLVE_FAILED", "Agent Link 暂时无法核实直传可交付资格，已停止本轮");
        return;
      }
      const send = (ports as { send?: unknown } | null)?.send;
      if (typeof send !== "function") {
        capture.state = "settled";
        capture.outcome = "send_unavailable";
        yield* failureStream("error", "AGENT_LINK_SEND_FAILED", "Agent Link 直传端口不可用，未回退本机推理");
        return;
      }
      capture.state = "sending";
      const requestId = `agent-link:${capture.messageId}`;
      const pending = Promise.resolve().then(() => (send as (input: AgentLinkRelaySendInput) => unknown).call(ports, {
        sessionUid: capture.sessionUid,
        generation: capture.generation,
        requestId,
        text: capture.text,
        signal,
      }));
      const outcome = await raceAbort(pending, signal);
      capture.state = "settled";
      if (outcome.kind === "aborted" || signal.aborted) {
        capture.outcome = "aborted";
        yield* abortedStream();
        return;
      }
      if (capture.invalidated !== undefined) {
        capture.outcome = "disposed";
        yield* failureStream("error", "AGENT_LINK_DISPOSED", "Agent Link 会话已销毁，旧回复不再输出");
        return;
      }
      if (outcome.kind === "rejected") {
        capture.outcome = "send_failed";
        yield* failureStream("error", "AGENT_LINK_SEND_FAILED", "Agent Link 直传失败，未回退本机推理");
        return;
      }
      const result = outcome.value;
      if (!isRecord(result) || typeof result.status !== "string") {
        capture.outcome = "invalid_result";
        yield* failureStream("error", "AGENT_LINK_INVALID_RESULT", "Agent Link 直传返回无效结果");
        return;
      }
      if (result.status === "completed") {
        const reply = result.reply;
        if (typeof reply !== "string" || reply.length === 0) {
          capture.outcome = "reply_missing";
          yield* failureStream("error", "AGENT_LINK_REPLY_MISSING", "Agent Link 直传已完成但未返回可用回复");
          return;
        }
        // The send is settled, but nothing may be shown or mirrored until the original
        // host mapping is re-verified: the same source session must still be bound in
        // direct mode, active, at this request's own settlement generation. First
        // creation (or confirmed-deletion replacement) advances G→G+1 as this request's
        // own settlement; without that trusted proof only the captured generation owns it.
        const settlementGeneration = settlementGenerationOf(result, capture);
        type SettlementFailure = "aborted" | "disposed" | "invalidated" | "changed" | "unavailable";
        const settlementFailure = (): SettlementFailure | null => {
          if (disposed) return "disposed";
          if (capture.invalidated !== undefined) return "invalidated";
          if (signal.aborted) return "aborted";
          const current = resolveSession(capture.sessionId);
          if (current.kind === "error") return "unavailable";
          if (
            current.kind !== "direct"
            || current.sessionUid !== capture.sessionUid
            || current.generation !== settlementGeneration
          ) {
            return "changed";
          }
          if (current.delivery === "changed") return "changed";
          if (current.delivery === "unverified") return "unavailable";
          return null;
        };
        const settlementFailureChunk = (kind: SettlementFailure): RelayStreamChunk => {
          if (kind === "aborted") {
            capture.outcome = "aborted";
            return {
              type: "finish",
              reason: { kind: "aborted", failure: { code: "ABORTED", message: "Agent Link 直传已取消" } },
            };
          }
          if (kind === "disposed") {
            capture.outcome = "disposed";
            return {
              type: "finish",
              reason: {
                kind: "error",
                failure: { code: "AGENT_LINK_DISPOSED", message: "Agent Link 已卸载，旧回复不再输出" },
              },
            };
          }
          if (kind === "invalidated") {
            capture.outcome = "disposed";
            return {
              type: "finish",
              reason: {
                kind: "error",
                failure: { code: "AGENT_LINK_DISPOSED", message: "Agent Link 会话已销毁，旧回复不再输出" },
              },
            };
          }
          if (kind === "unavailable") {
            capture.outcome = "binding_changed";
            return {
              type: "finish",
              reason: {
                kind: "error",
                failure: { code: "AGENT_LINK_RESOLVE_FAILED", message: "Agent Link 暂时无法核实直传绑定，已停止本轮" },
              },
            };
          }
          capture.outcome = "binding_changed";
          return {
            type: "finish",
            reason: {
              kind: "error",
              failure: {
                code: "AGENT_LINK_BINDING_CHANGED",
                message: "Agent Link 绑定在回复输出前已变更，已丢弃旧回复且未改道",
              },
            },
          };
        };

        // Check before opening the text block, again between block-start and the first
        // content block (the turn may be cleared, cancelled or unloaded meanwhile), and
        // before mirroring / closing the block with old plaintext.
        let failure = settlementFailure();
        if (failure !== null) {
          yield settlementFailureChunk(failure);
          return;
        }
        yield { type: "block-start", index: 0, blockType: "text" };
        failure = settlementFailure();
        if (failure !== null) {
          yield settlementFailureChunk(failure);
          return;
        }
        const onMirrored = (ports as { onMirrored?: unknown } | null)?.onMirrored;
        if (typeof onMirrored === "function" && capture.mirrored !== true && !signal.aborted) {
          failure = settlementFailure();
          if (failure !== null) {
            yield settlementFailureChunk(failure);
            return;
          }
          capture.mirrored = true;
          try {
            const recorded = (onMirrored as (input: AgentLinkMirroredInput) => unknown).call(ports, {
              hostSessionId: capture.sessionId,
              turn: capture.turn,
              step: capture.step,
              requestId,
            });
            consumeThenableRejection(recorded);
          } catch {
            /* recording failure must never trigger a second send or reply */
          }
        }
        failure = settlementFailure();
        if (failure !== null) {
          yield settlementFailureChunk(failure);
          return;
        }
        capture.outcome = "completed";
        yield { type: "text-delta", index: 0, text: reply };
        failure = settlementFailure();
        if (failure !== null) {
          yield settlementFailureChunk(failure);
          return;
        }
        yield { type: "block-end", index: 0, block: { type: "text", text: reply } };
        failure = settlementFailure();
        if (failure !== null) {
          yield settlementFailureChunk(failure);
          return;
        }
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      if (result.status === "accepted") {
        capture.outcome = "accepted";
        yield* failureStream("error", "AGENT_LINK_ACCEPTED", "Agent Link 已交给目标，回复尚未完成，不会自动重投");
        return;
      }
      if (result.status === "uncertain") {
        capture.outcome = "uncertain";
        yield* failureStream("error", "AGENT_LINK_UNCERTAIN", "Agent Link 投递结果待核实，不会自动重投");
        return;
      }
      if (result.status === "rejected") {
        capture.outcome = "rejected";
        const reason = typeof result.reason === "string" && result.reason.length > 0
          ? `：${result.reason.slice(0, 200)}`
          : "";
        yield* failureStream("error", "AGENT_LINK_REJECTED", `Agent Link 拒绝本次直传${reason}`);
        return;
      }
      capture.outcome = "invalid_result";
      yield* failureStream("error", "AGENT_LINK_INVALID_RESULT", "Agent Link 直传返回未知状态");
      } finally {
        activeCaptures.delete(capture);
      }
    })();
  };

  const onLlmStream = (options: unknown, next: unknown): AsyncIterable<unknown> => {
    const proceed = typeof next === "function" ? next as () => AsyncIterable<unknown> : undefined;
    if (proceed === undefined) return (async function* (): AsyncIterable<unknown> {})();
    if (disposed) return proceed();
    if (!isRecord(options)) return proceed();
    const sessionId = typeof options.sessionId === "string" && options.sessionId.length > 0
      ? options.sessionId
      : undefined;
    if (sessionId === undefined) return proceed();
    if (!isHostLoopRequest(options)) return proceed();
    const capture = captures.get(sessionId);
    if (capture === undefined) {
      const current = resolveSession(sessionId);
      if (current.kind === "direct" || current.kind === "invalid-direct") {
        return failureStream("error", "AGENT_LINK_UNMATCHED", "Agent Link 直传会话缺少本轮原文，已停止本轮且未回退本机推理");
      }
      if (current.kind === "error" && (failClosedOnUnresolved || lastDirect.has(sessionId))) {
        return failureStream("error", "AGENT_LINK_RESOLVE_FAILED", "Agent Link 暂时无法核实直传绑定，已停止本轮");
      }
      return proceed();
    }
    if (!matchesCapture(options, capture)) {
      const current = resolveSession(sessionId);
      if (
        current.kind === "direct"
        || current.kind === "invalid-direct"
        || (current.kind === "error" && (failClosedOnUnresolved || lastDirect.has(sessionId)))
      ) {
        return failureStream("error", "AGENT_LINK_UNMATCHED", "Agent Link 主请求与本轮原文不一致，已停止本轮且未改道");
      }
      return proceed();
    }
    return takeover(capture) as AsyncIterable<unknown>;
  };

  const sessionIdOfEvent = (payload: Record<string, any>): string | undefined => {
    const agent = payload.agent;
    if (isRecord(agent)) {
      const fromAgent = sessionIdOfAgent(agent);
      if (fromAgent !== undefined) return fromAgent;
    }
    const session = payload.session;
    if (isRecord(session) && typeof session.id === "string" && session.id.length > 0) return session.id;
    if (typeof payload.id === "string" && payload.id.length > 0) return payload.id;
    if (typeof payload.sessionId === "string" && payload.sessionId.length > 0) return payload.sessionId;
    return undefined;
  };

  const onAgentStatus = (payload: unknown): void => {
    if (!isRecord(payload) || payload.status !== "idle") return;
    const sessionId = sessionIdOfEvent(payload);
    if (sessionId !== undefined) clearSession(sessionId);
  };

  const onDisposed = (payload: unknown): void => {
    if (!isRecord(payload)) return;
    const sessionId = sessionIdOfEvent(payload);
    if (sessionId === undefined) return;
    // The capture object is held by any already-started iterator; removing it from the
    // lookup table is not enough. Mark every live capture for this session invalid so an
    // old iterator fails on its own and can never emit/mirror old content after disposal.
    for (const capture of activeCaptures) {
      if (capture.sessionId === sessionId) capture.invalidated = "disposed";
    }
    clearSession(sessionId);
    lastDirect.delete(sessionId);
  };

  ensureSessionDisposedHook = (): void => {
    if (sessionDisposedHookRegistered || disposed || !installed) return;
    sessionDisposedHookRegistered = true;
    register("session/disposed", onDisposed, { global: true }, true);
  };

  try {
    register("agent/pre-step", onPreStep, { prepend: true, global: true });
    register("llm/stream", onLlmStream, { prepend: true, global: true });
  } catch {
    // Installation failure stays observable through cleanup.ready === false.
    cleanup();
    return cleanup;
  }
  installed = true;
  register("agent/status", onAgentStatus, { global: true }, true);
  register("agent/disposed", onDisposed, { global: true }, true);

  // Optional runtime probe only; never a static import and never a private
  // bundled copy. Failures leave the strict proof active.
  const candidates = markerCandidates(ctx);
  void Promise.resolve().then(async () => {
    for (const specifier of candidates) {
      if (disposed || marker !== undefined) return;
      try {
        const loaded: unknown = await import(/* @vite-ignore */ specifier);
        if (disposed) return;
        const detector = isRecord(loaded) ? loaded.isAgentLoopRequest : undefined;
        if (typeof detector === "function") {
          marker = detector as AgentLoopRequestDetector;
          return;
        }
      } catch {
        /* try the next runtime candidate, otherwise keep strict proof */
      }
    }
  }).catch(() => {
    /* optional marker probe never affects relay readiness or the strict proof */
  });

  return cleanup;
}
