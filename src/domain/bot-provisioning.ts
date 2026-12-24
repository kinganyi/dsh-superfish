/**
 * Sample 2 Backend — Quick-Create 3-field partner provisioning (pure domain model).
 *
 * Pure logic only: no node:* imports, no storage/host imports (boundary-check rule for src/domain).
 *
 * The "3-field" quick-create flow is a three-step saga owned by the backend:
 *   create_profile -> bind_session -> join_roster
 * The ledger lives in `sf_bot_provision_sagas` keyed by `client_request_id` (see
 * `src/storage/bot-provisioning-store.ts`). This file supplies the DTO shapes, the
 * closed step machine vocabulary and the pure request / runtime-option validators.
 */

export const SAMPLE2_PROJECT_KEY = "proj_yanwen_ep3" as const;
export const SAMPLE2_PROJECT_NAME = "言纹 · 第 3 集" as const;
export const SAMPLE2_MAIN_SESSION_UID = "sess_writer" as const;
export const SAMPLE2_MAIN_STREAM_ID = "line_script" as const;
export const SAMPLE2_MAIN_STREAM_NAME = "剧本工作线" as const;

/** Closed `BotRuntimeRow.status` set from the frozen SAMPLE-2 API contract. */
export const BOT_RUNTIME_STATUSES = ["idle", "running", "standby", "external_bridge"] as const;
export type BotRuntimeStatus = (typeof BOT_RUNTIME_STATUSES)[number];

/** Closed `BotRuntimeRow.runtimeSource` set from the frozen SAMPLE-2 API contract. */
export const BOT_RUNTIME_SOURCES = ["inherited", "explicit", "peer_default"] as const;
export type BotRuntimeSource = (typeof BOT_RUNTIME_SOURCES)[number];

/**
 * `BotRuntimeRow` — the context-card view of one partner's runtime placement.
 * Field names are authoritative from `SAMPLE-2-API-CONTRACT.md` §核心数据结构.
 */
export interface BotRuntimeRow {
  readonly botId: string;
  readonly name: string;
  readonly helmetColor?: string;
  readonly sessionUid: string;
  readonly deviceLabel: string;
  readonly agentLabel: string;
  readonly modelLabel: string;
  readonly status: BotRuntimeStatus;
  readonly currentTaskText: string;
  readonly runtimeSource: BotRuntimeSource;
  readonly runtimeSourceLabel: string;
  readonly locationHint: string;
  /** Optional stable ids used by `<RuntimePicker>` style controls (not part of the frozen required fields). */
  readonly deviceId?: string;
  readonly agentId?: string;
}

export interface RuntimeAgentOption {
  readonly agentId: string;
  readonly agentLabel: string;
  readonly models: string[];
  readonly defaultModel: string;
}

export interface RuntimeOption {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly agents: RuntimeAgentOption[];
}

export interface ContextStreamOption {
  readonly streamId: string;
  readonly streamName: string;
}

/** `ContextCardData` — exact shape from `SAMPLE-2-API-CONTRACT.md`. */
export interface ContextCardData {
  readonly projectKey: string;
  readonly projectName: string;
  readonly streamId: string;
  readonly streamName: string;
  readonly bot: BotRuntimeRow;
  readonly peers: BotRuntimeRow[];
  /** Optional flat list of the same non-PM partners (peers list alias, for list consumers). */
  readonly bots?: BotRuntimeRow[];
  readonly availableTargets?: RuntimeOption[];
  readonly availableStreams?: ContextStreamOption[];
  /** Display-only read-only session title (assign-stream never changes it). */
  readonly sessionTitle?: string;
  readonly sessionRole?: string;
}

export const QUICK_CREATE_STEP_KEYS = ["create_profile", "bind_session", "join_roster"] as const;
export type QuickCreateStepKey = (typeof QUICK_CREATE_STEP_KEYS)[number];

export const QUICK_CREATE_STEP_STATES = ["pending", "running", "done", "failed"] as const;
export type QuickCreateStepState = (typeof QUICK_CREATE_STEP_STATES)[number];

export interface QuickCreateStep {
  readonly key: QuickCreateStepKey;
  readonly label: string;
  readonly state: QuickCreateStepState;
}

export const QUICK_CREATE_STEP_DEFINITIONS: readonly QuickCreateStep[] = [
  { key: "create_profile", label: "建伙伴档案", state: "pending" },
  { key: "bind_session", label: "绑定/拉起会话", state: "pending" },
  { key: "join_roster", label: "加入项目花名册", state: "pending" },
] as const;

export function initialQuickCreateSteps(): QuickCreateStep[] {
  return QUICK_CREATE_STEP_DEFINITIONS.map((step) => ({ ...step }));
}

export function isQuickCreateStepKey(value: unknown): value is QuickCreateStepKey {
  return typeof value === "string" && (QUICK_CREATE_STEP_KEYS as readonly string[]).includes(value);
}

export function isQuickCreateStepState(value: unknown): value is QuickCreateStepState {
  return typeof value === "string" && (QUICK_CREATE_STEP_STATES as readonly string[]).includes(value);
}

/** Replace exactly one step's state; returns a new list (never mutates the input). */
export function withQuickCreateStepState(
  steps: readonly QuickCreateStep[],
  key: QuickCreateStepKey,
  state: QuickCreateStepState,
): QuickCreateStep[] {
  return steps.map((step) => (step.key === key ? { ...step, state } : { ...step }));
}

/** Tolerant normalizer for the `steps_json` ledger column. Always returns the canonical 3-step list. */
export function normalizeQuickCreateSteps(value: unknown): QuickCreateStep[] {
  const rawList = Array.isArray(value) ? value : [];
  return QUICK_CREATE_STEP_DEFINITIONS.map((definition) => {
    const found = rawList.find(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null && (item as Record<string, unknown>).key === definition.key,
    );
    const state = found && isQuickCreateStepState(found.state) ? found.state : "pending";
    return { key: definition.key, label: definition.label, state };
  });
}

export type QuickCreateSagaStatus = "running" | "succeeded" | "failed";

/** `QuickCreateSagaResult` — exact shape from `SAMPLE-2-API-CONTRACT.md`. */
export interface QuickCreateSagaResult {
  readonly clientRequestId: string;
  readonly status: QuickCreateSagaStatus;
  readonly steps: QuickCreateStep[];
  readonly bot?: BotRuntimeRow;
  readonly error?: string;
}

export interface QuickCreateValidatedInput {
  readonly clientRequestId: string;
  readonly projectKey: string;
  readonly name: string;
  readonly responsibility: string;
  readonly deviceId: string;
  readonly agentId: string;
  readonly model: string | null;
}

export type QuickCreateValidation =
  | { readonly ok: true; readonly value: QuickCreateValidatedInput }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** UTF-8 byte length (global TextEncoder is a standard ECMAScript builtin, zero node import). */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Validate the 3-field quick-create payload.
 * - name: trimmed non-empty and <= 80 UTF-8 bytes (the contract's exact ceiling);
 * - responsibility: trimmed non-empty (one sentence);
 * - deviceId / agentId: non-empty (pair membership is validated against live runtime options);
 * - clientRequestId: non-empty idempotency anchor.
 */
export function validateQuickCreateRequest(raw: unknown): QuickCreateValidation {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, code: "QUICK_CREATE_INVALID_INPUT", message: "请求内容格式不对，请重新填写" };
  }
  const body = raw as Record<string, unknown>;
  const clientRequestId = typeof body.clientRequestId === "string" ? body.clientRequestId.trim() : "";
  if (clientRequestId.length === 0 || clientRequestId.length > 128) {
    return { ok: false, code: "QUICK_CREATE_INVALID_INPUT", message: "缺少有效的请求编号，请重新打开弹窗再试" };
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length === 0) {
    return { ok: false, code: "QUICK_CREATE_NAME_REQUIRED", message: "请填写伙伴名字" };
  }
  if (utf8ByteLength(name) > 80) {
    return { ok: false, code: "QUICK_CREATE_NAME_TOO_LONG", message: "伙伴名字最多 80 个字节，请缩短一点" };
  }
  const responsibility = typeof body.responsibility === "string" ? body.responsibility.trim() : "";
  if (responsibility.length === 0) {
    return { ok: false, code: "QUICK_CREATE_RESPONSIBILITY_REQUIRED", message: "请写一句话说清这位伙伴负责什么" };
  }
  if (utf8ByteLength(responsibility) > 2000) {
    return { ok: false, code: "QUICK_CREATE_RESPONSIBILITY_TOO_LONG", message: "一句话职责太长了，请精简到 2000 个字节以内" };
  }
  const projectKey = typeof body.projectKey === "string" ? body.projectKey.trim() : "";
  if (projectKey.length === 0) {
    return { ok: false, code: "QUICK_CREATE_INVALID_INPUT", message: "缺少所属项目，请重新打开弹窗再试" };
  }
  const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
  const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
  if (deviceId.length === 0 || agentId.length === 0) {
    return { ok: false, code: "QUICK_CREATE_RUNTIME_REQUIRED", message: "请选择这位伙伴在哪个设备和 Agent 上工作" };
  }
  const modelRaw = typeof body.model === "string" ? body.model.trim() : "";
  const model = modelRaw.length > 0 ? modelRaw : null;
  return {
    ok: true,
    value: { clientRequestId, projectKey, name, responsibility, deviceId, agentId, model },
  };
}

export interface RuntimeSelectionValue {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly agentId: string;
  readonly agentLabel: string;
  readonly modelLabel: string;
}

export type RuntimeSelectionResult =
  | { readonly ok: true; readonly value: RuntimeSelectionValue }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Resolve and validate a device/agent/model triple against the live `/runtime-options` data.
 * The agent MUST be installed on the selected device — no cross-device cross-match is allowed.
 */
export function resolveRuntimeSelection(
  options: readonly RuntimeOption[],
  deviceId: string,
  agentId: string,
  model?: string | null,
): RuntimeSelectionResult {
  const device = options.find((option) => option.deviceId === deviceId);
  if (!device) {
    return { ok: false, code: "RUNTIME_DEVICE_NOT_FOUND", message: "所选设备不在可选列表中，请重新选择" };
  }
  const agent = device.agents.find((entry) => entry.agentId === agentId);
  if (!agent) {
    return { ok: false, code: "RUNTIME_AGENT_NOT_INSTALLED", message: "该设备没有安装所选的 Agent，请重新选择" };
  }
  let modelLabel = agent.defaultModel;
  if (typeof model === "string" && model.trim().length > 0) {
    const wanted = model.trim();
    if (!agent.models.includes(wanted)) {
      return { ok: false, code: "RUNTIME_MODEL_NOT_AVAILABLE", message: "所选模型不在该 Agent 的可用模型列表中" };
    }
    modelLabel = wanted;
  }
  return {
    ok: true,
    value: {
      deviceId: device.deviceId,
      deviceLabel: device.deviceLabel,
      agentId: agent.agentId,
      agentLabel: agent.agentLabel,
      modelLabel,
    },
  };
}

/**
 * Small deterministic 16-hex token used to mint readable, repeatable synthetic ids for a
 * `clientRequestId` (never a security primitive). Written without node:crypto so this module
 * stays pure-domain.
 */
export function stableSampleKey(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Deterministic synthetic ids derived from a clientRequestId (idempotent across retries). */
export function quickCreateIds(clientRequestId: string): {
  readonly botId: string;
  readonly sessionUid: string;
  readonly membershipId: string;
  readonly seatId: string;
} {
  const key = stableSampleKey(`sample2:quick-create:${clientRequestId}`);
  return {
    botId: `bot_quick_${key}`,
    sessionUid: `sess_quick_${key}`,
    membershipId: `pmb_quick_${key}`,
    seatId: `seat_quick_${key}`,
  };
}
