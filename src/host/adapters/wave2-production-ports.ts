/**
 * Wave 2 production port adapters (`src/host/adapters/wave2-production-ports.ts`).
 *
 * Composition only: every function here binds a real host capability and never invents a
 * result. A missing service, model route or launch config is an honest failure — never a
 * canned reply and never a fake confirmed success.
 */
import type {
  DshAgentDefaultModelLike,
  DshLlmGenerateOptions,
  DshLlmRuntimeLike,
  DshLlmStreamChunk,
} from "../../app/llm-runtime-helper.ts";
import { resolveLlmRoute } from "../../app/llm-runtime-helper.ts";
import type { ModelInput, ModelPort } from "../../app/one-self/turns.ts";
import { createEvolutionPort, type EvolutionPort, type GrowthSourcePorts } from "../../app/one-self/growth.ts";
import { createOnboardingProjectPort, type OnboardingProjectPort } from "../../app/onboarding/project-port.ts";
import { createFormalIngestPorts } from "../../app/ingest-batch/formal-ports.ts";
import type { IngestBatchPorts } from "../../app/ingest-batch/ingest-batch-service.ts";
import type { DirectoryHandles } from "../../app/onboarding/ingest-directory.ts";
import type {
  N1BridgePortInput,
  N1BridgePortResult,
  N1ExecutionBridgePorts,
  TrustedExecutionEvent,
} from "../../app/orchestration/n1-execution-bridge.ts";
import { PersistentAcpClientPool, type AcpLaunch, type AcpPoolOptions, type PersistentAcpClient } from "../acp-prototype/PersistentAcpClientPool.ts";
import { ArtifactLedgerService } from "../../app/artifacts/artifact-ledger-service.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { SuperfishEngine } from "../../domain/engine.ts";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 400);

function textFromChunk(chunk: DshLlmStreamChunk): string {
  if (chunk.type === "text-delta" || chunk.type === "text" || chunk.type === "delta") {
    return chunk.delta ?? chunk.text ?? "";
  }
  return "";
}

export interface Wave2OneSelfModelPortOptions {
  readonly llm: DshLlmRuntimeLike | null | undefined;
  readonly agentDefaultModel?: DshAgentDefaultModelLike | null;
  readonly engine?: Pick<SuperfishEngine, "listDeciders" | "recordDeciderCall"> | null;
  readonly preferredKinds?: readonly string[];
  readonly maxTokens?: number;
}

/**
 * One Self model port backed by the live DSH LLM runtime (`llm.stream`).
 * Returns null when there is no real model stream — callers MUST NOT inject a stand-in.
 */
export function createWave2OneSelfModelPort(options: Wave2OneSelfModelPortOptions): ModelPort | null {
  const llm = options.llm;
  if (!llm || typeof llm.stream !== "function") return null;
  const preferredKinds = options.preferredKinds ?? ["chat", "one_self", "default"];
  return async function* (input: ModelInput): AsyncIterable<{ type: "text"; text: string }> {
    const engine = (options.engine ?? {
      listDeciders: () => ({ ok: false }),
      recordDeciderCall: () => undefined,
    }) as unknown as Pick<SuperfishEngine, "listDeciders" | "recordDeciderCall">;
    const route = await resolveLlmRoute({
      engine,
      llm,
      agentDefaultModel: options.agentDefaultModel ?? null,
      preferredKinds,
    });
    if (!route) throw new Error("MODEL_NOT_CONFIGURED: no usable DSH LLM route");
    const messages: DshLlmGenerateOptions["messages"] = [
      ...input.history.map((h) => ({ role: h.role, content: [{ type: "text" as const, text: h.text }] })),
      { role: "user" as const, content: [{ type: "text" as const, text: input.message }] },
    ];
    const system = [
      "你是超级肥鱼，回答请简洁。",
      ...(input.preferences.length ? ["已生效的长期偏好：", ...input.preferences.map((p) => `- ${p}`)] : []),
    ].join("\n");
    const stream = llm.stream!({
      provider: route.provider,
      model: route.model,
      system,
      messages,
      signal: input.signal,
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    });
    let finishKind: string | null = null;
    let finishError: string | undefined;
    for await (const chunk of stream) {
      const text = textFromChunk(chunk);
      if (text.length > 0) yield { type: "text", text };
      if (chunk.type === "error") {
        finishKind = "error";
        finishError = chunk.error?.message ?? "llm_stream_error";
        break;
      }
      if (chunk.type === "finish") {
        finishKind = chunk.reason?.kind ?? "stop";
        if (finishKind === "error") {
          finishError = chunk.reason?.failure?.message ?? chunk.reason?.message ?? chunk.error?.message ?? "llm_finish_error";
        }
      }
    }
    // Same success rule as streamLlmText (llm-runtime-helper.ts:700-725): only an explicit
    // stop / tool-calls finish is complete. A silently truncated stream (no finish) throws.
    if (finishKind === null) throw new Error("llm_finish_missing: stream ended without a finish chunk");
    if (finishKind !== "stop" && finishKind !== "tool-calls") {
      throw new Error(finishError ?? `llm_finish_${finishKind}`);
    }
  };
}

export interface Wave2AcpExecutionOptions {
  readonly pool: PersistentAcpClientPool;
  readonly launch?: AcpLaunch | (() => AcpLaunch | null | undefined);
  readonly cwd?: string | ((input: N1BridgePortInput) => string | undefined);
  /** Receives host-trusted events only (the ACP client callback path), never an HTTP body. */
  readonly reportEvent?: (event: TrustedExecutionEvent) => unknown;
  /** Bound for the executionId → ACP session cache (LRU). Default 64. */
  readonly maxSessions?: number;
  /** Idle TTL for a cached ACP session. Default 30 minutes. */
  readonly sessionTtlMs?: number;
  /** Clock injection for deterministic TTL tests. */
  readonly now?: () => number;
}

export interface Wave2AcpExecutionPort {
  (input: N1BridgePortInput): Promise<N1BridgePortResult>;
  /** Observability for bound tests: current number of cached logical sessions. */
  sessionCacheSize: () => number;
  /** Host shutdown hook: drop every cached session mapping. */
  clearSessionCache: () => void;
}

export const WAVE2_ACP_SESSION_MAX = 64;
export const WAVE2_ACP_SESSION_TTL_MS = 30 * 60 * 1000;

interface AcpSessionCacheEntry {
  readonly sessionId: string;
  readonly client: PersistentAcpClient;
  readonly clientKey: string;
  lastUsedAt: number;
}

/** Only a clearly invalid/expired ACP session is retried once; ambiguous transport errors are not. */
function isMissingAcpSessionError(error: unknown): boolean {
  const text = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code?: unknown }).code ?? "")
    : "";
  return /ACP_SESSION_(?:NOT_FOUND|INVALID|EXPIRED)/i.test(code)
    || /unknown acp session|acp session (?:not found|missing|invalid|expired)|session (?:not found|does not exist)/.test(text);
}

/**
 * N1 `acp` execution port built on a real PersistentAcpClientPool.
 * Only a real prompt return that the trusted event sink accepts becomes a success;
 * missing config / spawn / connect failure stays a typed failed result.
 *
 * Session reuse: the cache key is `input.executionId`. In n1-execution-bridge.ts the id is
 * `n1-step-<sha(eventId, sessionUid)>` and is the same value for a commission and every
 * later reminder of that same step (remind() reuses the original executionId/attempt),
 * so a nudge continues the same ACP conversation instead of opening a fresh session.
 * Every cache removal path (LRU/TTL/connection mismatch/clear) also calls
 * `client.releaseSession?.(sessionId)` to drop the client's local model-state entry without
 * closing the shared connection or touching active turns (there is no per-session close RPC,
 * and whole-connection close would kill other live sessions on the same connection). Thus the
 * client `sessions` map stays bounded just like this adapter cache.
 */
export function createWave2AcpExecutionPort(
  options: Wave2AcpExecutionOptions,
): Wave2AcpExecutionPort {
  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? WAVE2_ACP_SESSION_MAX));
  const ttlMs = Math.max(1, Math.floor(options.sessionTtlMs ?? WAVE2_ACP_SESSION_TTL_MS));
  const now = options.now ?? (() => Date.now());
  const sessions = new Map<string, AcpSessionCacheEntry>();
  const creating = new Map<string, { client: PersistentAcpClient; promise: Promise<string> }>();
  let cacheEpoch = 0;
  /** Best-effort local release: drop the client's per-session model state, never the shared connection. */
  const releaseLocal = (entry: AcpSessionCacheEntry): void => {
    try { entry.client.releaseSession?.(entry.sessionId); } catch { /* best effort */ }
  };
  const remember = (key: string, entry: AcpSessionCacheEntry): void => {
    sessions.delete(key);
    sessions.set(key, entry);
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      const evicted = sessions.get(oldest);
      sessions.delete(oldest);
      if (evicted) releaseLocal(evicted);
    }
  };
  const prune = (): void => {
    const at = now();
    for (const [key, entry] of sessions) {
      if (at - entry.lastUsedAt >= ttlMs) {
        sessions.delete(key);
        releaseLocal(entry);
      }
    }
  };

  const acpExecutionPort = (async (input: N1BridgePortInput): Promise<N1BridgePortResult> => {
    const raw = typeof options.launch === "function" ? options.launch() : options.launch;
    if (!raw || typeof raw.command !== "string" || !raw.command.trim()) {
      return { status: "failed", confirmed: false, message: "ACP 启动配置未配置，未投递" };
    }
    let client: Awaited<ReturnType<PersistentAcpClientPool["acquire"]>>;
    try {
      client = await options.pool.acquire(raw);
    } catch (error) {
      return { status: "failed", confirmed: false, message: `ACP 连接未建立：${messageOf(error)}` };
    }
    const cwd = typeof options.cwd === "function" ? options.cwd(input) : options.cwd;
    const workingDir = cwd || raw.cwd || process.cwd();
    prune();
    const cacheKey = typeof input.executionId === "string" ? input.executionId.trim() : "";
    const hit = cacheKey ? sessions.get(cacheKey) : undefined;
    let sessionId = "";
    let reused = false;
    if (hit && hit.client === client && hit.clientKey === client.key) {
      sessionId = hit.sessionId;
      reused = true;
      hit.lastUsedAt = now();
      sessions.delete(cacheKey);
      sessions.set(cacheKey, hit);
    } else if (hit) {
      sessions.delete(cacheKey);
      releaseLocal(hit);
    }

    const modelProblem = (sid: string): { message: string | null; missing: boolean } => {
      if (!input.plan.modelRef) return { message: null, missing: false };
      try {
        const state = client.readModel(sid);
        return !state || !state.available.includes(input.plan.modelRef)
          ? { message: "ACP 未提供该模型，未投递", missing: false }
          : { message: null, missing: false };
      } catch (error) {
        if (isMissingAcpSessionError(error)) return { message: null, missing: true };
        return { message: `ACP 模型不可读：${messageOf(error)}`, missing: false };
      }
    };

    const obtainNewSession = async (): Promise<
      { ok: true; sessionId: string } | { ok: false; result: N1BridgePortResult }
    > => {
      const epoch = cacheEpoch;
      const staleAfterClear = (sid: string) => {
        try { client.releaseSession?.(sid); } catch { /* best effort */ }
        return { ok: false as const, result: { status: "failed" as const, confirmed: false as const, message: "ACP 会话缓存已清理，本次未投递" } };
      };
      try {
        const inflight = cacheKey ? creating.get(cacheKey) : undefined;
        if (inflight && inflight.client === client) {
          const sid = await inflight.promise;
          return cacheEpoch !== epoch ? staleAfterClear(sid) : { ok: true, sessionId: sid };
        }
        const promise = client.newSession(workingDir);
        if (cacheKey) creating.set(cacheKey, { client, promise });
        try {
          const sid = await promise;
          if (cacheEpoch !== epoch) return staleAfterClear(sid);
          if (cacheKey) remember(cacheKey, { sessionId: sid, client, clientKey: client.key, lastUsedAt: now() });
          return { ok: true, sessionId: sid };
        } finally {
          if (cacheKey && creating.get(cacheKey)?.promise === promise) creating.delete(cacheKey);
        }
      } catch (error) {
        return { ok: false, result: { status: "failed", confirmed: false, message: `ACP 会话未创建：${messageOf(error)}` } };
      }
    };

    let rebuilt = false;
    const rebuildSession = async (previous: AcpSessionCacheEntry | undefined): Promise<{ ok: boolean; message?: string }> => {
      if (rebuilt) return { ok: false, message: "ACP 会话已重建，未重复尝试" };
      rebuilt = true;
      if (cacheKey) sessions.delete(cacheKey);
      if (previous) releaseLocal(previous);
      const got = await obtainNewSession();
      if (!got.ok) return { ok: false, message: got.result.message };
      sessionId = got.sessionId;
      return { ok: true };
    };

    if (!sessionId) {
      const got = await obtainNewSession();
      if (!got.ok) return got.result;
      sessionId = got.sessionId;
    }
    const initialModelProblem = modelProblem(sessionId);
    if (initialModelProblem.missing) {
      if (!reused) return { status: "failed", confirmed: false, message: "ACP 会话模型状态缺失，未投递" };
      const rb = await rebuildSession(hit);
      if (!rb.ok) return { status: "failed", confirmed: false, message: rb.message ?? "ACP 会话重建未成功" };
      const retryProblem = modelProblem(sessionId);
      if (retryProblem.missing) return { status: "failed", confirmed: false, message: "ACP 会话模型状态缺失，未投递" };
      if (retryProblem.message) return { status: "failed", confirmed: false, message: retryProblem.message };
    } else if (initialModelProblem.message) {
      return { status: "failed", confirmed: false, message: initialModelProblem.message };
    }
    const promptOptions = input.plan.modelRef ? { modelId: input.plan.modelRef } : {};
    let result: { text: string; stopReason: string };
    try {
      result = await client.prompt(sessionId, input.text, promptOptions);
    } catch (error) {
      // A reused ACP session can be invalidated server-side. Rebuild exactly once, then stop.
      if (!reused || rebuilt || !isMissingAcpSessionError(error)) {
        return { status: "queued_unconfirmed", confirmed: false, message: `ACP 提示词已发送，结果未确认：${messageOf(error)}` };
      }
      const rb = await rebuildSession(hit);
      if (!rb.ok) return { status: "failed", confirmed: false, message: rb.message ?? "ACP 会话重建未成功" };
      const retryProblem = modelProblem(sessionId);
      if (retryProblem.missing) return { status: "failed", confirmed: false, message: "ACP 会话模型状态缺失，未投递" };
      if (retryProblem.message) return { status: "failed", confirmed: false, message: retryProblem.message };
      try {
        result = await client.prompt(sessionId, input.text, promptOptions);
      } catch (retryError) {
        return { status: "queued_unconfirmed", confirmed: false, message: `ACP 提示词已发送，结果未确认：${messageOf(retryError)}` };
      }
    }
    const sourceEventId = `acp:${input.executionId}:${input.attempt}`;
    const accepted = (event: TrustedExecutionEvent): boolean => {
      try {
        return options.reportEvent?.(event) === true;
      } catch {
        return false;
      }
    };
    if (result.text.trim() && result.stopReason !== "cancelled") {
      const deliveryId = `${sourceEventId}:delivery`;
      if (accepted({
        executionId: input.executionId, attempt: input.attempt, sourceEventId: deliveryId,
        sessionUid: input.plan.sessionUid, route: "acp", kind: "delivery", text: result.text, title: "ACP 交付",
      })) {
        return { status: "running", confirmed: true, claimed: true, sourceEventId: deliveryId };
      }
      return { status: "queued_unconfirmed", confirmed: false, message: "ACP 已返回，回执未确认" };
    }
    const blockedText = `ACP 未返回交付内容（${result.stopReason || "empty"}）`;
    const blockedId = `${sourceEventId}:blocked`;
    if (accepted({
      executionId: input.executionId, attempt: input.attempt, sourceEventId: blockedId,
      sessionUid: input.plan.sessionUid, route: "acp", kind: "blocked", text: blockedText,
    })) {
      return { status: "running", confirmed: true, claimed: true, sourceEventId: blockedId };
    }
    return { status: "queued_unconfirmed", confirmed: false, message: blockedText };
  }) as Wave2AcpExecutionPort;
  acpExecutionPort.sessionCacheSize = () => sessions.size;
  acpExecutionPort.clearSessionCache = () => {
    cacheEpoch += 1;
    for (const entry of sessions.values()) releaseLocal(entry);
    sessions.clear();
    creating.clear();
  };
  return acpExecutionPort;
}

export interface Wave2ExecutionOptions {
  readonly acpLaunch?: AcpLaunch | (() => AcpLaunch | null | undefined);
  readonly acpCwd?: string | ((input: N1BridgePortInput) => string | undefined);
  readonly reportEvent?: (event: TrustedExecutionEvent) => unknown;
  readonly pool?: PersistentAcpClientPool;
  readonly poolOptions?: AcpPoolOptions;
  readonly acpMaxSessions?: number;
  readonly acpSessionTtlMs?: number;
  readonly acpNow?: () => number;
  readonly logger?: { warn?(...args: unknown[]): void } | null;
}

export interface Wave2ExecutionPorts {
  readonly n1Execution: N1ExecutionBridgePorts;
  readonly acpPool: PersistentAcpClientPool;
  dispose(): Promise<void>;
}

/** Host composition: one shared ACP pool + the `acp` N1 bridge port (dsh stays with followService). */
export function createWave2ExecutionPorts(options: Wave2ExecutionOptions = {}): Wave2ExecutionPorts {
  const acpPool = options.pool ?? new PersistentAcpClientPool({
    ...options.poolOptions,
    onReconciliationRequired: options.poolOptions?.onReconciliationRequired
      ?? ((key, error) => {
        try { options.logger?.warn?.(`[dsh-superfish] ACP 连接需核对（${key}）：${messageOf(error)}`); } catch { /* ignore */ }
      }),
  });
  const acp = createWave2AcpExecutionPort({
    pool: acpPool, launch: options.acpLaunch, cwd: options.acpCwd, reportEvent: options.reportEvent,
    ...(options.acpMaxSessions !== undefined ? { maxSessions: options.acpMaxSessions } : {}),
    ...(options.acpSessionTtlMs !== undefined ? { sessionTtlMs: options.acpSessionTtlMs } : {}),
    ...(options.acpNow !== undefined ? { now: options.acpNow } : {}),
  });
  return {
    n1Execution: {
      acp,
    },
    acpPool,
    async dispose(): Promise<void> {
      acp.clearSessionCache();
      try { await acpPool.shutdown(); } catch { /* pool teardown is best effort */ }
    },
  };
}

export interface Wave2Sample3Ports {
  readonly modelPort?: ModelPort;
  readonly evolutionPort?: EvolutionPort;
  readonly growthSources?: GrowthSourcePorts;
  readonly projectPort?: OnboardingProjectPort;
  readonly ingestPorts?: IngestBatchPorts;
  readonly directoryHandles?: DirectoryHandles;
}

export interface Wave2Sample3PortsOptions {
  readonly directoryHandles?: DirectoryHandles;
  readonly engine: SuperfishEngine;
  readonly controlDb: SqlDatabase;
  readonly llm?: DshLlmRuntimeLike | null;
  readonly agentDefaultModel?: DshAgentDefaultModelLike | null;
}

/**
 * Sample-3 (One Self / cold-start) production ports. Deliberately leaves toolExecutePort
 * out: no formal safe host executor exists, so `InlineTools.run` stays 503 TOOL_NOT_CONFIGURED.
 */
export function createWave2Sample3Ports(options: Wave2Sample3PortsOptions): Wave2Sample3Ports {
  const modelPort = createWave2OneSelfModelPort({
    llm: options.llm, agentDefaultModel: options.agentDefaultModel ?? null, engine: options.engine,
  });
  return {
    ...(modelPort ? { modelPort } : {}),
    evolutionPort: createEvolutionPort(options.engine),
    projectPort: createOnboardingProjectPort(options.engine),
    directoryHandles: options.directoryHandles ?? new Map(),
    ingestPorts: createFormalIngestPorts(options.controlDb, options.engine),
  };
}

export interface Wave2DeliverySnapshotInput {
  readonly projectId: string;
  readonly outcomeId: string;
  readonly deliveryId: string;
  readonly versionId?: string;
}

/**
 * Post-commit delivery snapshot handler: calls the real ArtifactLedgerService.captureDelivery.
 * Errors are logged (never thrown) so the already-committed acceptance is never affected.
 */
export function createWave2DeliverySnapshotHandler(options: {
  readonly controlDb: SqlDatabase;
  readonly dataDir: string;
  readonly logger?: { warn?(...args: unknown[]): void } | null;
}): (input: Wave2DeliverySnapshotInput) => Promise<void> {
  return async (input) => {
    try {
      const table = options.controlDb.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sf_artifact_snapshots'",
      ).get();
      if (!table) {
        options.logger?.warn?.("[dsh-superfish] 快照账本未迁移，交付快照未采集");
        return;
      }
      const ledger = new ArtifactLedgerService({ controlDb: options.controlDb, dataRoot: options.dataDir });
      await ledger.captureDelivery(input.deliveryId);
    } catch (error) {
      try { options.logger?.warn?.(`[dsh-superfish] 交付快照自动采集失败：${messageOf(error)}`); } catch { /* ignore */ }
    }
  };
}

export const DEFAULT_N1_EXECUTION_TICK_MS = 5_000;

export interface N1ExecutionDueTicker {
  runOnce(): Promise<number>;
  start(): void;
  stop(): void;
}

/** Single-flight, exception-safe due collector tick. `runOnce` can be driven by tests directly. */
export function createN1ExecutionDueTicker(options: {
  readonly collectDue: (limit?: number) => Promise<number>;
  readonly intervalMs?: number;
  readonly logger?: { warn?(...args: unknown[]): void } | null;
}): N1ExecutionDueTicker {
  const intervalMs = options.intervalMs ?? DEFAULT_N1_EXECUTION_TICK_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;
  const runOnce = async (): Promise<number> => {
    if (busy) return 0;
    busy = true;
    try {
      return await options.collectDue();
    } catch (error) {
      try { options.logger?.warn?.(`[dsh-superfish] N1 执行到期检查失败：${messageOf(error)}`); } catch { /* ignore */ }
      return 0;
    } finally {
      busy = false;
    }
  };
  return {
    runOnce,
    start(): void {
      if (timer || !(intervalMs > 0)) return;
      timer = setInterval(() => { void runOnce(); }, intervalMs);
      (timer as { unref?: () => void }).unref?.();
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
