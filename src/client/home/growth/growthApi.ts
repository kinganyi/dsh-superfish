/**
 * 「她的成长」真接口薄封装（`src/client/home/growth/growthApi.ts`）。
 *
 * - 全部走 `fetchSuperfish`（默认 `/superfish/api` 前缀，路径不重复拼前缀）；
 * - 只有 `ok === true` 才返回成功；非 2xx / 业务 `ok:false` / 网络异常一律如实带出
 *   `code` 与 `message`，调用方绝不假报成功；
 * - 裁决请求体严格按接口字典：`adopt` 为 `{}`（不传任何鉴权/签字字段），`reject` / `snooze`
 *   只带 `reason`，审批只带 `decision` / 可选 `note`。
 */
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";

export type GrowthApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

function readMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

async function requestJson<T>(
  path: string,
  init: RequestInit | undefined,
  fallbackMessage: string,
): Promise<GrowthApiResult<T>> {
  try {
    const res = await fetchSuperfish<T>(path, init);
    if (!res.ok) {
      return { ok: false, code: res.code || "REQUEST_FAILED", message: res.message || fallbackMessage };
    }
    return { ok: true, data: res.data };
  } catch (err) {
    return { ok: false, code: "NETWORK_UNREACHABLE", message: readMessage(err, fallbackMessage) };
  }
}

export interface CreatedProposalDto {
  readonly proposalId: string;
  readonly title: string;
  readonly readyState?: string;
  readonly status?: string;
  readonly preflight?: { readonly blockingReason?: string | null } | null;
}

export interface CreateProposalInput {
  readonly kind: "rule" | "lesson" | "procedure" | "preference";
  readonly title: string;
  readonly body: string;
  readonly scopeId?: string;
}

/** 「+ 新建经验」：`POST /evolution/proposals`（owner 手动经验提案，提交后自动预检）。 */
export function createProposal(input: CreateProposalInput): Promise<GrowthApiResult<CreatedProposalDto>> {
  const scopeId = input.scopeId?.trim();
  const body: Record<string, unknown> = {
    kind: input.kind,
    title: input.title.trim(),
    body: input.body.trim(),
    autoPreflight: true,
  };
  if (scopeId) body.scopeId = scopeId;
  return requestJson<CreatedProposalDto>("/evolution/proposals", jsonRequestInit(body), "提交经验失败，请稍后重试");
}

/** 「采用这个做法」：`POST /evolution/proposals/:id/adopt`，请求体严格 `{}`。 */
export function adoptProposal(proposalId: string): Promise<GrowthApiResult<Record<string, unknown>>> {
  return requestJson<Record<string, unknown>>(
    `/evolution/proposals/${encodeURIComponent(proposalId)}/adopt`,
    jsonRequestInit({}),
    "采用失败，请稍后重试",
  );
}

/** 「暂缓再议」：`POST /evolution/proposals/:id/snooze`（可逆，移入稍后处理）。 */
export function snoozeProposal(proposalId: string, reason: string): Promise<GrowthApiResult<Record<string, unknown>>> {
  return requestJson<Record<string, unknown>>(
    `/evolution/proposals/${encodeURIComponent(proposalId)}/snooze`,
    jsonRequestInit({ reason: reason.trim() || "先放一放，稍后再定" }),
    "暂缓失败，请稍后重试",
  );
}

/** 「不采用（保留现状）」：`POST /evolution/proposals/:id/reject`（终态拒绝）。 */
export function rejectProposal(proposalId: string, reason: string): Promise<GrowthApiResult<Record<string, unknown>>> {
  return requestJson<Record<string, unknown>>(
    `/evolution/proposals/${encodeURIComponent(proposalId)}/reject`,
    jsonRequestInit({ reason: reason.trim() || "不采用这份提案，保留现有做法" }),
    "不采用失败，请稍后重试",
  );
}

/** 重新预检（brewing / 已暂缓提案恢复走真实 `/preflight`，无票据字段）。 */
export function preflightProposal(proposalId: string): Promise<GrowthApiResult<Record<string, unknown>>> {
  return requestJson<Record<string, unknown>>(
    `/evolution/proposals/${encodeURIComponent(proposalId)}/preflight`,
    jsonRequestInit({}),
    "预检失败，请稍后重试",
  );
}

/** 高风险审批：`POST /approvals/:approvalId/decide`。 */
export function decideApproval(
  approvalId: string,
  decision: "approved" | "rejected",
  note?: string,
): Promise<GrowthApiResult<Record<string, unknown>>> {
  const body: Record<string, unknown> = { decision };
  const trimmed = typeof note === "string" ? note.trim() : "";
  if (trimmed) body.note = trimmed;
  return requestJson<Record<string, unknown>>(
    `/approvals/${encodeURIComponent(approvalId)}/decide`,
    jsonRequestInit(body),
    "审批提交失败，请稍后重试",
  );
}

export interface AddTestCaseInput {
  readonly kind: "golden" | "negative";
  readonly title: string;
  readonly expectedBehavior: string;
  readonly avoidBehavior?: string;
}

export interface AddedTestCaseDto {
  readonly caseId?: string;
}

/**
 * 「保存到测试题集」：`POST /functions/:functionId/cases`。
 * 注意：后端路由只持久化 kind / sourceKind / sourceRef / title / expectedBehavior / avoidBehavior，
 * 不读取 `input` 字段，因此表单字段与这组真实落库字段一一对应，不伪造输入持久化。
 */
export function addFunctionCase(
  functionId: string,
  input: AddTestCaseInput,
): Promise<GrowthApiResult<AddedTestCaseDto>> {
  const body: Record<string, unknown> = {
    kind: input.kind,
    sourceKind: "manual",
    title: input.title.trim(),
    expectedBehavior: input.expectedBehavior.trim(),
    avoidBehavior: (input.avoidBehavior ?? "").trim(),
  };
  return requestJson<AddedTestCaseDto>(
    `/functions/${encodeURIComponent(functionId)}/cases`,
    jsonRequestInit(body),
    "保存测试题失败，请稍后重试",
  );
}

export interface RecordOutcomeInput {
  readonly revisionId: string;
  readonly success: boolean;
  readonly note?: string;
}

/** 「登记一次试用结果」：`POST /functions/:functionId/outcome`（仅登记，不触发模型执行）。 */
export function recordFunctionOutcome(
  functionId: string,
  input: RecordOutcomeInput,
): Promise<GrowthApiResult<Record<string, unknown>>> {
  const body: Record<string, unknown> = { success: input.success, revisionId: input.revisionId };
  const trimmed = typeof input.note === "string" ? input.note.trim() : "";
  if (trimmed) body.note = trimmed;
  return requestJson<Record<string, unknown>>(
    `/functions/${encodeURIComponent(functionId)}/outcome`,
    jsonRequestInit(body),
    "登记试用结果失败，请稍后重试",
  );
}

export interface ProvenanceNode {
  readonly kind?: string;
  readonly id?: string;
  readonly title?: string;
  readonly excerpt?: string;
  readonly text?: string;
  readonly timestamp?: string;
  /** Backend provenance meta (corpus segments carry `fullText` / `contextBefore` / `contextAfter` here). */
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface ProvenanceEdge {
  readonly rel?: string;
  readonly node?: ProvenanceNode;
}

export interface ProvenanceGraph {
  readonly root?: ProvenanceNode;
  readonly hop1?: readonly ProvenanceEdge[];
  readonly hop2?: readonly ProvenanceEdge[];
}

/** 读取某对象的两跳来路（`GET /provenance/:kind/:id`）。 */
export function fetchProvenance(kind: string, id: string): Promise<GrowthApiResult<ProvenanceGraph>> {
  return requestJson<ProvenanceGraph>(
    `/provenance/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`,
    undefined,
    "读取来源失败，请稍后重试",
  );
}

/** 读取旧记忆（被取代的现行做法）正文摘要（`GET /provenance/memory/:id`）。 */
export function fetchMemoryProvenance(entryId: string): Promise<GrowthApiResult<ProvenanceGraph>> {
  return fetchProvenance("memory", entryId);
}
