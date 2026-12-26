/**
 * K9 · 运行设备与模型自动探测 —— 设备/模型账本与探测聚合服务。
 *
 * 所有设备访问都走注入的只读 ProbePort（三个方法全部 Promise 异步），
 * 端口调用一律在事务外 await，短事务里只做同步 SQL。
 *
 * 表名说明：委派书中的 sf_runtime_nodes 已被 0015_v32_remote_station.sql 的
 * 远程驻点表占用（列结构完全不同），本服务使用 sf_runtime_node_catalog；
 * 详见 migration-handoff/wb-k9/README.md 的撞名说明。
 */
import { randomUUID } from "node:crypto";
import type { ExecutorProbeStatus } from "../../domain/executors-policy.ts";
import type { RuntimeNodeProbeStatus } from "../../domain/runtime-stations.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";

export const RUNTIME_NODE_KINDS = ["local", "lan_dsh", "remote_ssh", "cloud"] as const;
export type RuntimeNodeKind = (typeof RUNTIME_NODE_KINDS)[number];

export const RUNTIME_NODE_STATUSES = ["online", "offline", "degraded", "unknown"] as const;
export type RuntimeNodeStatus = (typeof RUNTIME_NODE_STATUSES)[number];

export const RUNTIME_COST_TIERS = ["cheap", "standard", "premium"] as const;
export type RuntimeCostTier = (typeof RUNTIME_COST_TIERS)[number];

export const RUNTIME_PROBE_SCOPES = ["all", "single_node", "single_model"] as const;
export type RuntimeProbeScope = (typeof RUNTIME_PROBE_SCOPES)[number];

export const RUNTIME_PROBE_STATUSES = ["completed", "partial", "failed"] as const;
export type RuntimeProbeStatus = (typeof RUNTIME_PROBE_STATUSES)[number];

/** 常见运行错误码 → 人话。所有界面可见文案只能从这里取，绝不回显原始英文异常或路径。 */
export const RUNTIME_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  NODE_UNREACHABLE: "这台设备暂时连不上，可以先在本机继续工作",
  NODE_OFFLINE: "这台设备现在没有上线，可以先在本机继续工作",
  NODE_DEGRADED: "这台设备连上了，但有些能力暂时用不了",
  NODE_NOT_FOUND: "没有找到这台设备",
  MODEL_QUOTA_EXHAUSTED: "这个模型的额度用完了，可以换一个模型继续",
  MODEL_TIMEOUT: "模型这次响应超时了，稍后重试或换个模型",
  AUTH_MISSING: "这个模型还没填好密钥，需要你先补上",
  MODEL_NOT_FOUND: "没有找到这个模型，可以换一个模型继续",
  MODEL_UNAVAILABLE: "这个模型暂时用不了，可以换一个模型继续",
  RATE_LIMITED: "这个模型现在太忙了，稍后再试或换个模型",
  PROBE_FAILED: "这次检查没有成功，稍后再试",
  PROBE_PORT_MISSING: "这台设备暂时没法检查，请稍后再试",
  INSTALLATION_ONLY: "已看到本机安装，尚未确认能否执行",
  APPLY_FAILED: "这次没有配好，可以稍后再试",
  INVALID_INPUT: "填写的内容不对，请检查后再试",
  NO_AVAILABLE_MODEL: "现在没有可用的模型，可以先检查设备或换个条件再试",
  PLAN_NOT_FOUND: "没有找到这个方案",
  PLAN_NOT_APPLICABLE: "这个方案现在不能执行，请刷新后再试",
  PLAN_IN_PROGRESS: "这个方案正在处理中，请稍等",
  PLAN_DISMISSED: "这个方案已经取消",
  UNKNOWN_ERROR: "暂时没弄清楚是什么原因，可以稍后再试",
});

/** 未知识别码的通用中文兜底（绝不回显调用方传来的码或异常文本）。 */
export const RUNTIME_ERROR_FALLBACK = "暂时没弄清楚是什么原因，可以稍后再试";

/** 至少覆盖 8 种常见运行错误码的名单（测试与界面字典用）。 */
export const COMMON_RUNTIME_ERROR_CODES = [
  "NODE_UNREACHABLE",
  "NODE_OFFLINE",
  "NODE_DEGRADED",
  "MODEL_QUOTA_EXHAUSTED",
  "MODEL_TIMEOUT",
  "AUTH_MISSING",
  "MODEL_NOT_FOUND",
  "MODEL_UNAVAILABLE",
  "RATE_LIMITED",
  "PROBE_FAILED",
] as const;

export function describeRuntimeError(code: unknown): string {
  if (typeof code === "string" && Object.hasOwn(RUNTIME_ERROR_MESSAGES, code)) {
    return RUNTIME_ERROR_MESSAGES[code] ?? RUNTIME_ERROR_FALLBACK;
  }
  return RUNTIME_ERROR_FALLBACK;
}

/** 从一个异常对象上取出已登记的错误码；取不到就归为 UNKNOWN_ERROR（不保留异常文案）。 */
export function runtimeErrorCodeOf(error: unknown): string {
  if (error && typeof error === "object") {
    const candidate = (error as { errorCode?: unknown }).errorCode ?? (error as { code?: unknown }).code;
    if (typeof candidate === "string" && Object.hasOwn(RUNTIME_ERROR_MESSAGES, candidate)) return candidate;
  }
  return "UNKNOWN_ERROR";
}

export const RUNTIME_NODE_STATUS_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  online: "这台设备在线，可以正常使用",
  offline: "这台设备暂时连不上，可以先在本机继续工作",
  degraded: "这台设备连上了，但有些能力暂时用不了",
  unknown: "还没检查过这台设备",
});

export function describeNodeStatus(status: string): string {
  return RUNTIME_NODE_STATUS_MESSAGES[status] ?? RUNTIME_NODE_STATUS_MESSAGES.unknown ?? "";
}

export class RuntimeCatalogError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "RuntimeCatalogError";
  }
}

/** 只读探测端口（全部 Promise 异步）。实现不得写库，也不得发起任何外部消息。 */
export interface ProbePort {
  /** Unlike legacy catalog enumeration, this reports installation separately from readiness. */
  probeLocalNode?(nodeId: string): Promise<NodeProbeResult>;
  /** 列出本机当前可见的模型快照。 */
  listLocalModels(): Promise<readonly ProbeModelDescriptor[]>;
  /** 探测一台已连接节点。失败可以抛错（带 code/errorCode），也可以用结果的 errorCode 说明。 */
  probeNode(nodeId: string): Promise<NodeProbeResult>;
  /** 探测一个模型是否可用。 */
  probeModel(nodeId: string, modelKey: string): Promise<ModelProbeResult>;
}

export interface ProbeModelDescriptor {
  modelKey: string;
  label?: string;
  agentKind?: string;
  qualityScore?: number;
  costTier?: string;
  enabled?: boolean;
}

export interface NodeProbeResult {
  status: RuntimeNodeStatus;
  evidence?: 'unprobed' | 'installed' | 'available' | 'offline';
  capabilities?: readonly string[];
  latencyMs?: number;
  models?: readonly ProbeModelDescriptor[];
  errorCode?: string;
}

export interface ModelProbeResult {
  available: boolean;
  errorCode?: string;
  latencyMs?: number;
}

export interface RuntimeProbeSources {
  db: SqlDatabase;
  /** Bind to runner.probeReadOnly, not probe() which persists to the executor ledger. */
  probeExecutor?: (executorId: string) => Promise<{ executorId: string; status: ExecutorProbeStatus }>;
  /** Catalog visibility is not an authenticated model check. */
  localModels?: () => Promise<readonly ProbeModelDescriptor[]>;
  localReady?: () => Promise<boolean>;
  remoteNode?: (nodeId: string) => Promise<{
    nodeId: string; enabled: boolean; lastProbeStatus: RuntimeNodeProbeStatus; lastProbeAt: string | null;
    models?: readonly ProbeModelDescriptor[];
  } | null>;
  checkModel?: (nodeId: string, modelKey: string) => Promise<ModelProbeResult>;
  nowMs?: () => number;
  maxAgeMs?: number;
}

/** Read-only K9 adapter. Only consumes registered local CLIs and the station status projection;
 * never opens an SSH connection, invokes a model or infers model access from a binary. */
export function createRuntimeProbeAdapter(sources: RuntimeProbeSources): ProbePort {
  const { db, probeExecutor, maxAgeMs = 5 * 60_000 } = sources;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) throw new RuntimeCatalogError('INVALID_INPUT');
  const recent = (at: unknown) => {
    const age = (sources.nowMs?.() ?? Date.now()) - Date.parse(String(at));
    return age >= 0 && age <= maxAgeMs;
  };
  const local = (id: string) => (db.prepare('SELECT kind FROM sf_runtime_node_catalog WHERE node_id=?').get(id)?.kind
    ?? (id === 'local' ? 'local' : null)) === 'local';
  const listLocalModels = async () => sources.localModels?.() ?? [];
  const probeLocalNode = async (): Promise<NodeProbeResult> => {
    const capabilities = new Set<string>();
    const rows = db.prepare(`SELECT executor_id,kind,last_probe_status,last_probe_at FROM sf_executors
      WHERE enabled=1 AND capability_tier='local' AND kind IN ('cli_codex','cli_claude','cli_kimi','cli_custom')
      ORDER BY executor_id`).all();
    for (const row of rows) {
      const id = String(row.executor_id);
      try {
        const result = probeExecutor ? await probeExecutor(id) : null;
        const installed = result ? result.executorId === id && result.status === 'ready'
          : recent(row.last_probe_at) && row.last_probe_status === 'ready';
        if (installed) capabilities.add(`${row.kind}:installed`);
      } catch { /* a failed executable probe gives no positive evidence */ }
    }
    const models = await listLocalModels();
    if (await sources.localReady?.() === true) {
      return { status: 'online', evidence: 'available', capabilities: [...capabilities], models };
    }
    if (capabilities.size) return { status: 'degraded', evidence: 'installed', capabilities: [...capabilities],
      errorCode: 'INSTALLATION_ONLY', models };
    return { status: 'unknown', evidence: 'unprobed', capabilities: [], models };
  };
  async function remote(nodeId: string): Promise<NodeProbeResult> {
    const snapshot = sources.remoteNode ? await sources.remoteNode(nodeId) : undefined;
    const row = sources.remoteNode ? null : db.prepare(`SELECT enabled,last_probe_status,last_probe_at
      FROM sf_runtime_nodes WHERE node_id=?`).get(nodeId);
    const unknown = { status: 'unknown', evidence: 'unprobed', capabilities: [] } as const;
    if (!row && (!snapshot || snapshot.nodeId !== nodeId)) return unknown;
    const enabled = snapshot ? snapshot.enabled : row?.enabled === 1;
    const status = snapshot?.lastProbeStatus ?? row?.last_probe_status;
    if (!enabled || status === 'offline') return { status: 'offline', evidence: 'offline', errorCode: 'NODE_OFFLINE', capabilities: [] };
    if (!recent(snapshot?.lastProbeAt ?? row?.last_probe_at) || status === 'unknown') return unknown;
    if (status === 'ready') return { status: 'online', evidence: 'available', capabilities: ['station'], models: snapshot?.models };
    return { status: 'degraded', errorCode: 'NODE_DEGRADED', capabilities: [] };
  }
  return {
    probeLocalNode, listLocalModels,
    probeNode: id => local(id) ? probeLocalNode() : remote(id),
    async probeModel(nodeId, modelKey) {
      if (!local(nodeId)) {
        const state = await remote(nodeId);
        if (state.status !== 'online') return { available: false, errorCode: state.errorCode ?? 'PROBE_PORT_MISSING' };
      }
      if (!sources.checkModel) return { available: false, errorCode: 'PROBE_PORT_MISSING' };
      const result = await sources.checkModel(nodeId, modelKey);
      return { available: result.available === true, errorCode: result.errorCode, latencyMs: result.latencyMs };
    },
  };
}

export interface RuntimeNodeRecord {
  nodeId: string;
  label: string;
  kind: RuntimeNodeKind;
  endpointHint: string | null;
  status: RuntimeNodeStatus;
  lastCheckedAt: string | null;
  capabilities: string[];
  latencyMs: number;
  priority: number;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeModelRecord {
  modelKey: string;
  nodeId: string;
  label: string;
  agentKind: string;
  enabled: boolean;
  qualityScore: number;
  costTier: string;
  lastCheckedAt: string | null;
}

export interface RegisterRuntimeNodeInput {
  nodeId: string;
  label: string;
  kind: RuntimeNodeKind;
  endpointHint?: string | null;
  capabilities?: readonly string[];
  latencyMs?: number;
  priority?: number;
}

export interface RegisterRuntimeModelInput {
  nodeId: string;
  modelKey: string;
  label?: string;
  agentKind?: string;
  enabled?: boolean;
  qualityScore?: number;
  costTier?: string;
}

export interface RuntimeProbeNodeSummary {
  nodeId: string;
  label: string;
  status: RuntimeNodeStatus;
  messageZh: string;
}

export interface RuntimeProbeSummary {
  version: 1;
  scope: RuntimeProbeScope;
  targetId: string | null;
  status: RuntimeProbeStatus;
  totalNodes: number;
  onlineNodes: number;
  offlineNodes: number;
  degradedNodes: number;
  unknownNodes: number;
  totalModels: number;
  checkedModels: number;
  availableModels: number;
  unavailableModels: number;
  nodes: RuntimeProbeNodeSummary[];
  messageZh: string;
}

export interface RuntimeProbeRunRecord {
  probeId: string;
  scope: RuntimeProbeScope;
  targetId: string | null;
  status: RuntimeProbeStatus;
  summary: RuntimeProbeSummary;
  actor: string;
  createdAt: string;
}

export interface RuntimeCatalogServiceOptions {
  /** 只读探测端口；不提供时账本读写仍可用，探测方法会以 PROBE_PORT_MISSING 拒绝。 */
  probe?: ProbePort;
  /** 可注入时钟（测试用），返回 ISO 文本。 */
  now?: () => string;
}

function toText(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function toNullableText(value: unknown): string | null {
  return value == null ? null : String(value);
}

function toNumber(value: unknown, fallback: number): number {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function parseCapabilities(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function mapNodeRow(row: Record<string, unknown>): RuntimeNodeRecord {
  return {
    nodeId: String(row.node_id),
    label: String(row.label),
    kind: String(row.kind) as RuntimeNodeKind,
    endpointHint: toNullableText(row.endpoint_hint),
    status: String(row.status) as RuntimeNodeStatus,
    lastCheckedAt: toNullableText(row.last_checked_at),
    capabilities: parseCapabilities(row.capabilities_json),
    latencyMs: toNumber(row.latency_ms, 0),
    priority: toNumber(row.priority, 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapModelRow(row: Record<string, unknown>): RuntimeModelRecord {
  return {
    modelKey: String(row.model_key),
    nodeId: String(row.node_id),
    label: String(row.label),
    agentKind: String(row.agent_kind),
    enabled: Number(row.enabled) === 1,
    qualityScore: toNumber(row.quality_score, 70),
    costTier: String(row.cost_tier),
    lastCheckedAt: toNullableText(row.last_checked_at),
  };
}

function normalizeNodeStatus(value: unknown): RuntimeNodeStatus {
  return typeof value === "string" && (RUNTIME_NODE_STATUSES as readonly string[]).includes(value)
    ? (value as RuntimeNodeStatus)
    : "unknown";
}

interface NodeOutcome {
  summary: RuntimeProbeNodeSummary;
  checkedModels: number;
  availableModels: number;
}

export class RuntimeCatalogService {
  private readonly db: SqlDatabase;
  private readonly probe?: ProbePort;
  private readonly now: () => string;

  constructor(db: SqlDatabase, options: RuntimeCatalogServiceOptions = {}) {
    this.db = db;
    this.probe = options.probe;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  // ── 账本读写 ────────────────────────────────────────────────────────────────

  registerNode(input: RegisterRuntimeNodeInput): RuntimeNodeRecord {
    const nodeId = (input.nodeId ?? "").trim();
    const label = (input.label ?? "").trim();
    if (!nodeId || !label || !(RUNTIME_NODE_KINDS as readonly string[]).includes(input.kind)) {
      throw new RuntimeCatalogError("INVALID_INPUT");
    }
    const existing = this.getNode(nodeId);
    const now = this.now();
    const capabilities = input.capabilities ?? existing?.capabilities ?? [];
    const latencyMs = input.latencyMs ?? existing?.latencyMs ?? 0;
    const priority = input.priority ?? existing?.priority ?? 0;
    if (!Number.isFinite(latencyMs) || latencyMs < 0) throw new RuntimeCatalogError("INVALID_INPUT");
    if (!Number.isFinite(priority)) throw new RuntimeCatalogError("INVALID_INPUT");
    const endpointHint = input.endpointHint === undefined ? existing?.endpointHint ?? null : input.endpointHint;
    if (existing) {
      const result = this.db.prepare(
        `UPDATE sf_runtime_node_catalog
         SET label = ?, kind = ?, endpoint_hint = ?, capabilities_json = ?, latency_ms = ?, priority = ?, updated_at = ?
         WHERE node_id = ?`,
      ).run(label, input.kind, endpointHint, JSON.stringify(capabilities), latencyMs, Math.trunc(priority), now, nodeId);
      if (Number(result.changes) !== 1) throw new RuntimeCatalogError("NODE_NOT_FOUND");
    } else {
      this.db.prepare(
        `INSERT INTO sf_runtime_node_catalog
         (node_id, label, kind, endpoint_hint, status, last_checked_at, capabilities_json, latency_ms, priority, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'unknown', NULL, ?, ?, ?, ?, ?)`,
      ).run(nodeId, label, input.kind, endpointHint, JSON.stringify(capabilities), latencyMs, Math.trunc(priority), now, now);
    }
    return this.getNode(nodeId) as RuntimeNodeRecord;
  }

  ensureLocalNode(label = "本机"): RuntimeNodeRecord {
    const row = this.db.prepare(
      "SELECT * FROM sf_runtime_node_catalog WHERE kind = 'local' ORDER BY created_at ASC, node_id ASC LIMIT 1",
    ).get();
    return row ? mapNodeRow(row) : this.registerNode({ nodeId: "local", label, kind: "local" });
  }

  getNode(nodeId: string): RuntimeNodeRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sf_runtime_node_catalog WHERE node_id = ?").get(nodeId);
    return row ? mapNodeRow(row) : undefined;
  }

  listNodes(): RuntimeNodeRecord[] {
    return this.db.prepare(
      `SELECT * FROM sf_runtime_node_catalog
       ORDER BY CASE kind WHEN 'local' THEN 0 ELSE 1 END, created_at ASC, node_id ASC`,
    ).all().map(mapNodeRow);
  }

  getModel(nodeId: string, modelKey: string): RuntimeModelRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sf_runtime_models WHERE node_id = ? AND model_key = ?").get(nodeId, modelKey);
    return row ? mapModelRow(row) : undefined;
  }

  listModels(filter: { nodeId?: string; enabledOnly?: boolean } = {}): RuntimeModelRecord[] {
    const rows = filter.nodeId === undefined
      ? this.db.prepare("SELECT * FROM sf_runtime_models ORDER BY node_id ASC, model_key ASC").all()
      : this.db.prepare("SELECT * FROM sf_runtime_models WHERE node_id = ? ORDER BY model_key ASC").all(filter.nodeId);
    const models = rows.map(mapModelRow);
    return filter.enabledOnly ? models.filter((model) => model.enabled) : models;
  }

  registerModel(input: RegisterRuntimeModelInput): RuntimeModelRecord {
    const modelKey = (input.modelKey ?? "").trim();
    if (!input.nodeId || !modelKey) throw new RuntimeCatalogError("INVALID_INPUT");
    if (!this.getNode(input.nodeId)) throw new RuntimeCatalogError("NODE_NOT_FOUND");
    const existing = this.getModel(input.nodeId, modelKey);
    const qualityScore = input.qualityScore ?? existing?.qualityScore ?? 70;
    if (!Number.isFinite(qualityScore) || qualityScore < 0 || qualityScore > 100) throw new RuntimeCatalogError("INVALID_INPUT");
    const costTier = input.costTier ?? existing?.costTier ?? "standard";
    const label = input.label ?? existing?.label ?? modelKey;
    const agentKind = input.agentKind ?? existing?.agentKind ?? "unknown";
    const enabled = input.enabled ?? existing?.enabled ?? true;
    if (existing) {
      this.db.prepare(
        `UPDATE sf_runtime_models
         SET label = ?, agent_kind = ?, enabled = ?, quality_score = ?, cost_tier = ?
         WHERE node_id = ? AND model_key = ?`,
      ).run(label, agentKind, enabled ? 1 : 0, qualityScore, costTier, input.nodeId, modelKey);
    } else {
      this.db.prepare(
        `INSERT INTO sf_runtime_models
         (model_key, node_id, label, agent_kind, enabled, quality_score, cost_tier, last_checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(modelKey, input.nodeId, label, agentKind, enabled ? 1 : 0, qualityScore, costTier);
    }
    return this.getModel(input.nodeId, modelKey) as RuntimeModelRecord;
  }

  setModelEnabled(nodeId: string, modelKey: string, enabled: boolean): RuntimeModelRecord {
    const result = this.db.prepare("UPDATE sf_runtime_models SET enabled = ? WHERE node_id = ? AND model_key = ?")
      .run(enabled ? 1 : 0, nodeId, modelKey);
    if (Number(result.changes) !== 1) throw new RuntimeCatalogError("MODEL_NOT_FOUND");
    return this.getModel(nodeId, modelKey) as RuntimeModelRecord;
  }

  // ── 探测聚合 ────────────────────────────────────────────────────────────────

  async probeAll(actor = "runtime-detect"): Promise<RuntimeProbeRunRecord> {
    const checkedAt = this.now();
    const nodes = this.listNodes();
    const outcomes: NodeOutcome[] = [];
    for (const node of nodes) outcomes.push(await this.probeOneNode(node, checkedAt));
    const status = this.classifyAll(outcomes);
    const summary = this.buildSummary("all", null, status, outcomes.map((outcome) => outcome.summary));
    summary.checkedModels = outcomes.reduce((sum, outcome) => sum + outcome.checkedModels, 0);
    summary.availableModels = outcomes.reduce((sum, outcome) => sum + outcome.availableModels, 0);
    summary.unavailableModels = Math.max(0, summary.checkedModels - summary.availableModels);
    summary.totalModels = this.listModels().length;
    summary.messageZh = this.summaryMessage(status);
    return this.saveProbeRun("all", null, status, summary, actor, checkedAt);
  }

  async probeSingleNode(nodeId: string, actor = "runtime-detect"): Promise<RuntimeProbeRunRecord> {
    const node = this.getNode(nodeId);
    if (!node) throw new RuntimeCatalogError("NODE_NOT_FOUND");
    const checkedAt = this.now();
    const outcome = await this.probeOneNode(node, checkedAt);
    const status: RuntimeProbeStatus = outcome.summary.status === "online" ? (outcome.checkedModels > outcome.availableModels ? 'partial' : 'completed')
      : outcome.summary.status === "degraded" ? "partial" : "failed";
    const summary = this.buildSummary("single_node", nodeId, status, [outcome.summary]);
    summary.checkedModels = outcome.checkedModels;
    summary.availableModels = outcome.availableModels;
    summary.unavailableModels = Math.max(0, outcome.checkedModels - outcome.availableModels);
    summary.totalModels = this.listModels().length;
    summary.messageZh = this.summaryMessage(status);
    return this.saveProbeRun("single_node", nodeId, status, summary, actor, checkedAt);
  }

  async probeSingleModel(nodeId: string, modelKey: string, actor = "runtime-detect"): Promise<RuntimeProbeRunRecord> {
    const model = this.getModel(nodeId, modelKey);
    if (!model) throw new RuntimeCatalogError("MODEL_NOT_FOUND");
    const node = this.getNode(nodeId);
    const checkedAt = this.now();
    let available = false;
    let messageZh = describeRuntimeError("MODEL_UNAVAILABLE");
    if (this.probe) {
      try {
        const result = await this.probe.probeModel(nodeId, modelKey);
        available = result?.available === true;
        if (!available) messageZh = describeRuntimeError(result?.errorCode ?? "MODEL_UNAVAILABLE");
      } catch (error) {
        messageZh = describeRuntimeError(runtimeErrorCodeOf(error));
      }
    } else {
      messageZh = describeRuntimeError("PROBE_PORT_MISSING");
    }
    this.db.prepare("UPDATE sf_runtime_models SET last_checked_at = ? WHERE node_id = ? AND model_key = ?")
      .run(checkedAt, nodeId, modelKey);
    const status: RuntimeProbeStatus = available ? "completed" : "failed";
    const summary = this.buildSummary("single_model", `${nodeId}:${modelKey}`, status, [{
      nodeId,
      label: node?.label ?? nodeId,
      status: node?.status ?? "unknown",
      messageZh,
    }]);
    summary.checkedModels = 1;
    summary.availableModels = available ? 1 : 0;
    summary.unavailableModels = available ? 0 : 1;
    summary.totalModels = this.listModels().length;
    summary.messageZh = this.summaryMessage(status);
    return this.saveProbeRun("single_model", `${nodeId}:${modelKey}`, status, summary, actor, checkedAt);
  }

  private async probeOneNode(node: RuntimeNodeRecord, checkedAt: string): Promise<NodeOutcome> {
    if (!this.probe) {
      this.markNode(node, "unknown", checkedAt);
      return {
        summary: { nodeId: node.nodeId, label: node.label, status: "unknown", messageZh: describeRuntimeError("PROBE_PORT_MISSING") },
        checkedModels: 0,
        availableModels: 0,
      };
    }
    try {
      if (node.kind === "local" && !this.probe.probeLocalNode) {
        const models = await this.probe.listLocalModels();
        if (!Array.isArray(models)) throw new RuntimeCatalogError("PROBE_FAILED");
        for (const descriptor of models) this.mergeDiscoveredModel(node.nodeId, descriptor);
        this.markNode(node, "online", checkedAt);
        const counts = await this.probeKnownModels(node.nodeId, checkedAt);
        return {
          summary: { nodeId: node.nodeId, label: node.label, status: "online", messageZh: describeNodeStatus("online") },
          checkedModels: counts.checked,
          availableModels: counts.available,
        };
      }
      const result = node.kind === 'local' && this.probe.probeLocalNode
        ? await this.probe.probeLocalNode(node.nodeId) : await this.probe.probeNode(node.nodeId);
      const nextStatus = normalizeNodeStatus(result?.status);
      if (nextStatus === "online") {
        this.markNode(node, "online", checkedAt, result?.capabilities, result?.latencyMs);
        if (Array.isArray(result?.models)) for (const descriptor of result.models) this.mergeDiscoveredModel(node.nodeId, descriptor);
        const counts = await this.probeKnownModels(node.nodeId, checkedAt);
        return {
          summary: { nodeId: node.nodeId, label: node.label, status: "online", messageZh: describeNodeStatus("online") },
          checkedModels: counts.checked,
          availableModels: counts.available,
        };
      }
      this.markNode(node, nextStatus, checkedAt, result?.capabilities, result?.latencyMs);
      const messageZh = result?.errorCode ? describeRuntimeError(result.errorCode) : describeNodeStatus(nextStatus);
      return { summary: { nodeId: node.nodeId, label: node.label, status: nextStatus, messageZh }, checkedModels: 0, availableModels: 0 };
    } catch (error) {
      const code = runtimeErrorCodeOf(error);
      const failedStatus: RuntimeNodeStatus = code === "NODE_UNREACHABLE" || code === "NODE_OFFLINE" ? "offline" : "degraded";
      this.markNode(node, failedStatus, checkedAt);
      // 探测失败绝不清空既有模型：这里只改节点状态与 last_checked_at，不触碰 sf_runtime_models。
      return {
        summary: { nodeId: node.nodeId, label: node.label, status: failedStatus, messageZh: describeRuntimeError(code) },
        checkedModels: 0,
        availableModels: 0,
      };
    }
  }

  private mergeDiscoveredModel(nodeId: string, descriptor: ProbeModelDescriptor): void {
    if (!descriptor || typeof descriptor.modelKey !== "string" || descriptor.modelKey.trim() === "") return;
    this.registerModel({
      nodeId,
      modelKey: descriptor.modelKey,
      label: descriptor.label,
      agentKind: descriptor.agentKind,
      qualityScore: descriptor.qualityScore,
      costTier: descriptor.costTier,
      enabled: descriptor.enabled,
    });
  }

  private async probeKnownModels(nodeId: string, checkedAt: string): Promise<{ checked: number; available: number }> {
    const models = this.listModels({ nodeId });
    let checked = 0;
    let available = 0;
    for (const model of models) {
      checked += 1;
      try {
        const result = await this.probe?.probeModel(nodeId, model.modelKey);
        if (result?.available === true) available += 1;
      } catch {
        // 单模型探测失败只记不可用，不删模型，也不把节点改判成离线。
      }
      this.db.prepare("UPDATE sf_runtime_models SET last_checked_at = ? WHERE node_id = ? AND model_key = ?")
        .run(checkedAt, nodeId, model.modelKey);
    }
    return { checked, available };
  }

  private markNode(
    node: RuntimeNodeRecord,
    status: RuntimeNodeStatus,
    checkedAt: string,
    capabilities?: readonly string[],
    latencyMs?: number,
  ): void {
    const nextCapabilities = capabilities === undefined ? node.capabilities : [...capabilities];
    const nextLatency = latencyMs !== undefined && Number.isFinite(latencyMs) ? latencyMs : node.latencyMs;
    const changed = this.db.prepare(
      `UPDATE sf_runtime_node_catalog
       SET status = ?, last_checked_at = ?, capabilities_json = ?, latency_ms = ?, updated_at = ?
       WHERE node_id = ? AND updated_at = ?`,
    ).run(status, checkedAt, JSON.stringify(nextCapabilities), nextLatency, checkedAt, node.nodeId, node.updatedAt);
    if (Number(changed.changes) !== 1) {
      // CAS 未命中说明节点在探测期间被别处改过；重读后不覆盖新值。
      const fresh = this.getNode(node.nodeId);
      if (!fresh) throw new RuntimeCatalogError("NODE_NOT_FOUND");
    }
  }

  private classifyAll(outcomes: readonly NodeOutcome[]): RuntimeProbeStatus {
    if (outcomes.length === 0) return "completed";
    const online = outcomes.filter((outcome) => outcome.summary.status === "online").length;
    if (online === outcomes.length) return outcomes.some(o => o.availableModels < o.checkedModels) ? 'partial' : 'completed';
    if (online === 0) return "failed";
    return "partial";
  }

  private summaryMessage(status: RuntimeProbeStatus): string {
    if (status === "completed") return "检查完成，设备和模型都可以正常使用";
    if (status === "partial") return "检查完成，有一部分设备或模型暂时不可用";
    return "这次检查没有成功，可以稍后再试";
  }

  private buildSummary(scope: RuntimeProbeScope, targetId: string | null, status: RuntimeProbeStatus, nodes: RuntimeProbeNodeSummary[]): RuntimeProbeSummary {
    const count = (wanted: RuntimeNodeStatus): number => nodes.filter((node) => node.status === wanted).length;
    return {
      version: 1,
      scope,
      targetId,
      status,
      totalNodes: nodes.length,
      onlineNodes: count("online"),
      offlineNodes: count("offline"),
      degradedNodes: count("degraded"),
      unknownNodes: count("unknown"),
      totalModels: 0,
      checkedModels: 0,
      availableModels: 0,
      unavailableModels: 0,
      nodes,
      messageZh: this.summaryMessage(status),
    };
  }

  private saveProbeRun(
    scope: RuntimeProbeScope,
    targetId: string | null,
    status: RuntimeProbeStatus,
    summary: RuntimeProbeSummary,
    actor: string,
    createdAt: string,
  ): RuntimeProbeRunRecord {
    const probeId = randomUUID();
    inImmediateTx(this.db, () => {
      this.db.prepare(
        `INSERT INTO sf_runtime_probe_runs (probe_id, scope, target_id, status, summary_json, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(probeId, scope, targetId, status, JSON.stringify(summary), actor, createdAt);
    });
    return { probeId, scope, targetId, status, summary, actor, createdAt };
  }

  getProbeRun(probeId: string): RuntimeProbeRunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sf_runtime_probe_runs WHERE probe_id = ?").get(probeId);
    if (!row) return undefined;
    let summary: RuntimeProbeSummary;
    try {
      summary = JSON.parse(String(row.summary_json)) as RuntimeProbeSummary;
    } catch {
      summary = this.buildSummary("all", null, "failed", []);
    }
    return {
      probeId: String(row.probe_id),
      scope: String(row.scope) as RuntimeProbeScope,
      targetId: toNullableText(row.target_id),
      status: String(row.status) as RuntimeProbeStatus,
      summary,
      actor: String(row.actor),
      createdAt: String(row.created_at),
    };
  }

  listProbeRuns(limit = 20): RuntimeProbeRunRecord[] {
    const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : 20;
    return this.db.prepare("SELECT * FROM sf_runtime_probe_runs ORDER BY created_at DESC, probe_id DESC LIMIT ?")
      .all(bounded)
      .map((row) => this.getProbeRun(String(row.probe_id)))
      .filter((run): run is RuntimeProbeRunRecord => run !== undefined);
  }
}
