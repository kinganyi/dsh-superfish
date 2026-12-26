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
import { PersistentAcpClientPool, type AcpLaunch, type AcpPoolOptions } from "../acp-prototype/PersistentAcpClientPool.ts";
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
    for await (const chunk of stream) {
      const text = textFromChunk(chunk);
      if (text.length > 0) yield { type: "text", text };
      if (chunk.type === "error") throw new Error(chunk.error?.message ?? "llm_stream_error");
      if (chunk.type === "finish") {
        const kind = chunk.reason?.kind;
        if (kind === "error" || kind === "aborted") {
          throw new Error(chunk.reason?.failure?.message ?? chunk.reason?.message ?? `llm_finish_${kind}`);
        }
      }
    }
  };
}

export interface Wave2AcpExecutionOptions {
  readonly pool: PersistentAcpClientPool;
  readonly launch?: AcpLaunch | (() => AcpLaunch | null | undefined);
  readonly cwd?: string | ((input: N1BridgePortInput) => string | undefined);
  /** Receives host-trusted events only (the ACP client callback path), never an HTTP body. */
  readonly reportEvent?: (event: TrustedExecutionEvent) => unknown;
}

/**
 * N1 `acp` execution port built on a real PersistentAcpClientPool.
 * Only a real prompt return that the trusted event sink accepts becomes a success;
 * missing config / spawn / connect failure stays a typed failed result.
 */
export function createWave2AcpExecutionPort(
  options: Wave2AcpExecutionOptions,
): (input: N1BridgePortInput) => Promise<N1BridgePortResult> {
  return async function acpExecutionPort(input: N1BridgePortInput): Promise<N1BridgePortResult> {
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
    let sessionId: string;
    const cwd = typeof options.cwd === "function" ? options.cwd(input) : options.cwd;
    try {
      sessionId = await client.newSession(cwd || raw.cwd || process.cwd());
    } catch (error) {
      return { status: "failed", confirmed: false, message: `ACP 会话未创建：${messageOf(error)}` };
    }
    if (input.plan.modelRef) {
      try {
        const state = client.readModel(sessionId);
        if (!state || !state.available.includes(input.plan.modelRef)) {
          return { status: "failed", confirmed: false, message: "ACP 未提供该模型，未投递" };
        }
      } catch (error) {
        return { status: "failed", confirmed: false, message: `ACP 模型不可读：${messageOf(error)}` };
      }
    }
    let result: { text: string; stopReason: string };
    try {
      result = await client.prompt(sessionId, input.text,
        input.plan.modelRef ? { modelId: input.plan.modelRef } : {});
    } catch (error) {
      return { status: "queued_unconfirmed", confirmed: false, message: `ACP 提示词已发送，结果未确认：${messageOf(error)}` };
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
  };
}

export interface Wave2ExecutionOptions {
  readonly acpLaunch?: AcpLaunch | (() => AcpLaunch | null | undefined);
  readonly acpCwd?: string | ((input: N1BridgePortInput) => string | undefined);
  readonly reportEvent?: (event: TrustedExecutionEvent) => unknown;
  readonly pool?: PersistentAcpClientPool;
  readonly poolOptions?: AcpPoolOptions;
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
  return {
    n1Execution: {
      acp: createWave2AcpExecutionPort({
        pool: acpPool, launch: options.acpLaunch, cwd: options.acpCwd, reportEvent: options.reportEvent,
      }),
    },
    acpPool,
    async dispose(): Promise<void> {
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
