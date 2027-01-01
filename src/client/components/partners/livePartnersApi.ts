/**
 * Real HTTP bindings for the partners / functions workshop.
 *
 * Every call goes through the shared `fetchSuperfish` transport (base prefix
 * `/superfish/api` is added there; never re-add it here). Business rejections
 * (HTTP 400 with `error.code` / `error.message`) are surfaced as
 * `PartnersApiError` so the UI can show the backend's own wording.
 */
import { fetchSuperfish, superfishApi } from "../../api.ts";
import type { FunctionStepDraftDto } from "../../api.ts";

export class PartnersApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PartnersApiError";
    this.code = code;
  }
}

export function apiErrorCode(error: unknown): string {
  return error instanceof PartnersApiError ? error.code : "";
}

export function apiErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "本地服务暂时没有返回可读的原因，请稍后重试。";
}

async function callApi<T>(path: string, init?: RequestInit): Promise<T> {
  const result = await fetchSuperfish<T>(path, init);
  if (result.ok) return result.data;
  throw new PartnersApiError(result.code || "REQUEST_FAILED", result.message || "请求失败");
}

function jsonBody(body: unknown, method: "POST" | "PATCH" | "PUT" | "DELETE" = "POST"): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

const enc = (value: string): string => encodeURIComponent(value);

// ---------------------------------------------------------------------------
// DTOs (fields as returned by the real handlers; see api-partners-functions.json)
// ---------------------------------------------------------------------------

export interface ApiBotBriefFunction {
  readonly functionId?: string;
  readonly slug?: string;
  readonly name?: string;
  readonly summary?: string;
  readonly status?: string;
  readonly revision?: number;
  readonly stepCount?: number;
  readonly caseCount?: number;
}

export interface ApiBotVersion {
  readonly versionId?: string;
  readonly botId?: string;
  readonly version?: number;
  readonly promptDocId?: string | null;
  readonly promptText?: string;
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
  readonly avoidFrozen?: boolean;
  readonly createdBy?: string;
  readonly createdAt?: string;
  readonly profileBio?: string;
}

export interface ApiBot {
  readonly botId: string;
  readonly name: string;
  readonly kind?: string;
  readonly roleKey?: string | null;
  readonly scopeKind?: string;
  readonly scopeId?: string;
  readonly personaRef?: string | null;
  readonly memoryScope?: string | null;
  readonly status: string;
  readonly isFlagship: boolean;
  readonly activeVersion?: number;
  readonly avoidFrozen?: boolean;
  readonly avoidFrozenAt?: string | null;
  readonly avoidFrozenBy?: string | null;
  readonly owner?: string | null;
  readonly createdAt?: string;
  readonly lastSeenAt?: string | null;
  readonly currentVersion?: ApiBotVersion | null;
  readonly mountedFunctions?: readonly ApiBotBriefFunction[];
}

export interface ApiFunctionStep {
  readonly stepId?: string;
  readonly revisionId?: string;
  readonly ordinal?: number;
  readonly title?: string;
  readonly instruction?: string;
  readonly acceptance?: string;
  readonly evidenceRequired?: boolean;
}

export interface ApiFunctionRevision {
  readonly revisionId: string;
  readonly functionId?: string;
  readonly revision: number;
  readonly status: string;
  readonly body?: string;
  readonly whyChange?: string;
  readonly rootCause?: string;
  readonly gatesJson?: Record<string, unknown>;
  readonly predictionJson?: Record<string, unknown>;
  readonly observedJson?: Record<string, unknown>;
  readonly contextJson?: Record<string, unknown>;
  readonly utilityJson?: Record<string, unknown>;
  readonly memEntryId?: string | null;
  readonly approvalId?: string | null;
  readonly proposedBy?: string | null;
  readonly decidedBy?: string | null;
  readonly decidedAt?: string | null;
  readonly publishedAt?: string | null;
  readonly steps?: readonly ApiFunctionStep[];
}

export interface ApiFunctionCase {
  readonly caseId: string;
  readonly functionId?: string;
  readonly kind?: string;
  readonly sourceKind?: string;
  readonly title?: string;
  readonly input?: unknown;
  readonly expectedBehavior?: string;
  readonly avoidBehavior?: string;
  readonly status?: string;
  readonly createdAt?: string;
}

export interface ApiFunctionDetail {
  readonly functionId: string;
  readonly slug?: string;
  readonly name: string;
  readonly summary?: string;
  readonly level?: string;
  readonly status: string;
  readonly revision?: number;
  readonly currentRevisionId?: string | null;
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly ownerBotId?: string | null;
  readonly originRoleKey?: string | null;
  readonly failureStreak?: number;
  readonly blockedReason?: string | null;
  readonly body?: string;
  readonly steps?: readonly ApiFunctionStep[];
  readonly cases?: readonly ApiFunctionCase[];
  readonly mountedBots?: readonly { readonly botId: string; readonly name?: string; readonly isFlagship?: boolean }[];
  readonly revisions?: readonly ApiFunctionRevision[];
  readonly updatedAt?: string;
}

export interface ApiFunctionBrief {
  readonly functionId: string;
  readonly slug?: string;
  readonly name: string;
  readonly summary?: string;
  readonly level?: string;
  readonly status: string;
  readonly revision?: number;
  readonly failureStreak?: number;
  readonly stepCount?: number;
  readonly caseCount?: number;
  readonly mountedBotCount?: number;
  readonly updatedAt?: string;
}

export interface ApiPolicy {
  readonly policyId: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly capability: string;
  readonly scopeKind?: string;
  readonly scopeId?: string;
  readonly effect: string;
  readonly constraints?: unknown;
  readonly grantedBy?: string;
  readonly grantedAt?: string;
  readonly expiresAt?: string | null;
  readonly revokedAt?: string | null;
  readonly reason?: string | null;
}

export interface ApiMemoryItem {
  readonly entryId: string;
  readonly title: string;
  readonly excerpt?: string;
  readonly kind?: string;
  readonly kindLabel?: string;
  readonly updatedAt?: string;
  readonly pinned?: boolean;
  readonly aiVisible?: boolean;
  readonly sourceCount?: number;
}

export interface ApiMemoryBuckets {
  readonly botId: string;
  readonly longTerm?: readonly ApiMemoryItem[];
  readonly longTermCount?: number;
  readonly projects?: readonly {
    readonly projectId?: string;
    readonly projectName?: string;
    readonly shared?: readonly ApiMemoryItem[];
    readonly personal?: readonly ApiMemoryItem[];
  }[];
  readonly totalCount?: number;
  readonly countNote?: string;
  readonly generatedAt?: string;
}

export interface ApiLongTermRead {
  readonly title: string;
  readonly body: string;
  readonly updatedAt: string;
}

export interface ApiAiTask {
  readonly taskId: string;
  readonly kind?: string;
  readonly scope?: string;
  readonly status: string;
  readonly payload?: unknown;
  readonly result?: unknown;
  readonly parkReason?: string | null;
  readonly attempts?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface ApiInjectionReceipt {
  readonly botId: string;
  readonly generatedAt?: string;
  readonly ledger?: {
    readonly batches?: readonly {
      readonly traceId?: string;
      readonly ts?: string;
      readonly sessionUid?: string | null;
      readonly projectId?: string | null;
      readonly entries?: readonly {
        readonly entryId?: string;
        readonly title?: string;
        readonly kind?: string;
        readonly kindLabel?: string;
        readonly excerpt?: string;
      }[];
    }[];
  };
  readonly configured?: unknown;
  readonly sessions?: readonly {
    readonly sessionUid?: string;
    readonly title?: string;
    readonly projectId?: string | null;
    readonly projectName?: string | null;
    readonly status?: string;
  }[];
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listBots(): Promise<readonly ApiBot[]> {
  const data = await callApi<readonly ApiBot[]>("/bots");
  return Array.isArray(data) ? data : [];
}

export async function listFunctions(): Promise<readonly ApiFunctionBrief[]> {
  const data = await callApi<readonly ApiFunctionBrief[]>("/functions");
  return Array.isArray(data) ? data : [];
}

export async function getFunctionDetail(functionId: string): Promise<ApiFunctionDetail> {
  return callApi<ApiFunctionDetail>(`/functions/${enc(functionId)}`);
}

export async function listPolicies(): Promise<readonly ApiPolicy[]> {
  const data = await callApi<readonly ApiPolicy[]>("/policies");
  return Array.isArray(data) ? data : [];
}

export interface ApiProjectSummary {
  readonly projectId: string;
  readonly key?: string;
  readonly name?: string;
}

export interface ApiProjectMembership {
  readonly membershipId?: string;
  readonly botId?: string;
  readonly botName?: string;
  readonly role?: string;
  readonly status?: string;
  readonly archived?: boolean;
}

export interface ApiProjectRoster {
  readonly projectId?: string;
  readonly projectKey?: string;
  readonly projectName?: string;
  readonly memberships?: readonly ApiProjectMembership[];
}

export async function listProjectsClassic(): Promise<readonly ApiProjectSummary[]> {
  const data = await callApi<readonly ApiProjectSummary[]>("/projects");
  return Array.isArray(data) ? data : [];
}

export async function getProjectRoster(projectKey: string): Promise<ApiProjectRoster> {
  return callApi<ApiProjectRoster>(`/projects/${enc(projectKey)}/roster`);
}

export async function getMemoryBuckets(botId: string): Promise<ApiMemoryBuckets> {
  return callApi<ApiMemoryBuckets>(`/w3/partner/bots/${enc(botId)}/memory-buckets`);
}

export async function readLongTerm(botId: string, memoryId: string): Promise<ApiLongTermRead> {
  return callApi<ApiLongTermRead>(`/w3/partner/bots/${enc(botId)}/long-term/${enc(memoryId)}`);
}

export async function listAiTasks(): Promise<readonly ApiAiTask[]> {
  const data = await callApi<readonly ApiAiTask[]>("/evolution/tasks");
  return Array.isArray(data) ? data : [];
}

export async function getInjectionReceipt(botId: string, limit = 20): Promise<ApiInjectionReceipt> {
  return callApi<ApiInjectionReceipt>(`/w3/partner/bots/${enc(botId)}/injection-receipt?limit=${enc(String(limit))}`);
}

// ---------------------------------------------------------------------------
// Partner writes
// ---------------------------------------------------------------------------

export interface CreateBotBody {
  readonly name: string;
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
  readonly promptContent?: string;
}

export async function createBot(body: CreateBotBody): Promise<ApiBot> {
  return callApi<ApiBot>("/bots", jsonBody({ actor: "owner", ...body }));
}

export async function renameBot(botId: string, name: string): Promise<ApiBot> {
  return callApi<ApiBot>(`/bots/${enc(botId)}`, jsonBody({ actor: "owner", name }, "PATCH"));
}

export async function updateBotVersion(
  botId: string,
  patch: {
    readonly whenText?: string;
    readonly expectedText?: string;
    readonly avoidText?: string;
    readonly promptContent?: string;
    readonly personaRef?: string | null;
  },
): Promise<ApiBot> {
  return callApi<ApiBot>(`/bots/${enc(botId)}/version`, jsonBody({ actor: "owner", ...patch }, "PATCH"));
}

export async function patchN1Bot(botId: string, patch: { readonly name?: string; readonly bio?: string }): Promise<unknown> {
  return callApi(`/n1/bots/${enc(botId)}`, jsonBody({ ...patch }, "PATCH"));
}

// ---------------------------------------------------------------------------
// Function + revision writes
// ---------------------------------------------------------------------------

export interface CreateFunctionBody {
  readonly name: string;
  readonly slug: string;
  readonly summary: string;
  readonly body?: string;
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
}

export async function createFunction(body: CreateFunctionBody): Promise<ApiFunctionDetail> {
  return callApi<ApiFunctionDetail>("/functions", jsonBody({ actor: "owner", ...body }));
}

export async function importFunction(raw: string, publish = false): Promise<ApiFunctionDetail> {
  return callApi<ApiFunctionDetail>("/functions/import", jsonBody({ actor: "owner", raw, publish }));
}

export interface RevisionPayload {
  readonly body: string;
  readonly steps?: readonly FunctionStepDraftDto[];
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly whyChange?: string;
  readonly predictionJson?: Readonly<Record<string, unknown>>;
  readonly contextJson?: Readonly<Record<string, unknown>>;
  readonly proposalKind?: "create" | "improve" | "deprecate" | "merge";
  readonly mergeSourceIds?: readonly string[];
  readonly mergeStrategy?: "deep_copy";
}

/** POST /functions/:functionId/revisions — creates a new draft revision. */
export async function createRevision(functionId: string, payload: RevisionPayload): Promise<ApiFunctionRevision> {
  const result = await superfishApi.createFunctionRevision(functionId, {
    body: payload.body,
    steps: payload.steps,
    covers: payload.covers,
    doesNotCover: payload.doesNotCover,
    whyChange: payload.whyChange,
    predictionJson: payload.predictionJson,
    contextJson: payload.contextJson,
    ...(payload.proposalKind ? { proposalKind: payload.proposalKind } : {}),
    ...(payload.mergeSourceIds ? { mergeSourceIds: payload.mergeSourceIds } : {}),
    ...(payload.mergeStrategy ? { mergeStrategy: payload.mergeStrategy } : {}),
  } as never);
  if (result.ok) return result.data as unknown as ApiFunctionRevision;
  throw new PartnersApiError(result.code, result.message);
}

/** PATCH /functions/revisions/:revisionId — only ever called for a `draft` revision. */
export async function updateRevision(revisionId: string, payload: RevisionPayload): Promise<ApiFunctionRevision> {
  const result = await superfishApi.updateFunctionRevision(revisionId, {
    body: payload.body,
    steps: payload.steps,
    covers: payload.covers,
    doesNotCover: payload.doesNotCover,
    whyChange: payload.whyChange,
    predictionJson: payload.predictionJson,
    contextJson: payload.contextJson,
  });
  if (result.ok) return result.data as unknown as ApiFunctionRevision;
  throw new PartnersApiError(result.code, result.message);
}

export async function submitRevision(revisionId: string): Promise<ApiFunctionRevision> {
  const result = await superfishApi.submitFunctionRevision(revisionId);
  if (result.ok) return result.data as unknown as ApiFunctionRevision;
  throw new PartnersApiError(result.code, result.message);
}

export async function publishRevision(
  revisionId: string,
  body?: { readonly publishIntent?: "normal" | "deprecate"; readonly approvalId?: string | null },
): Promise<void> {
  const result = await superfishApi.publishFunctionRevision(revisionId, body);
  if (!result.ok) throw new PartnersApiError(result.code, result.message);
}

export async function rollbackFunction(
  functionId: string,
  body: { readonly targetRevisionId: string; readonly expectedCurrentRevisionId: string; readonly reason: string },
): Promise<unknown> {
  return callApi(`/functions/${enc(functionId)}/rollback`, jsonBody({ actor: "owner", ...body }));
}

export async function recordOutcome(
  functionId: string,
  body: { readonly success: boolean; readonly revisionId?: string; readonly note?: string },
): Promise<unknown> {
  return callApi(`/functions/${enc(functionId)}/outcome`, jsonBody({ actor: "owner", ...body }));
}

export async function addCase(
  functionId: string,
  body: {
    readonly kind: "golden" | "negative";
    readonly title: string;
    readonly input?: Readonly<Record<string, unknown>>;
    readonly expectedBehavior?: string;
    readonly avoidBehavior?: string;
  },
): Promise<ApiFunctionCase> {
  return callApi<ApiFunctionCase>(`/functions/${enc(functionId)}/cases`, jsonBody({ actor: "owner", ...body }));
}

export async function draftFunctionWithAi(
  functionId: string,
  body: {
    readonly whyChange?: string;
    readonly proposalKind?: "improve" | "merge" | "deprecate" | "create";
    readonly mergeSourceIds?: readonly string[];
  },
): Promise<ApiAiTask> {
  const result = await superfishApi.draftFunctionWithAi(functionId, {
    whyChange: body.whyChange,
    proposalKind: body.proposalKind,
    ...(body.mergeSourceIds ? { mergeSourceIds: body.mergeSourceIds } : {}),
  } as never);
  if (result.ok) return result.data as unknown as ApiAiTask;
  throw new PartnersApiError(result.code, result.message);
}

export async function mergeFunctions(body: {
  readonly targetFunctionId: string;
  readonly sourceFunctionIds: readonly string[];
  readonly whyChange?: string;
  readonly targetStatus: "proposed" | "published";
  readonly predictionJson?: Readonly<Record<string, unknown>>;
  readonly body?: string;
  readonly steps?: readonly FunctionStepDraftDto[];
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
}): Promise<unknown> {
  const result = await superfishApi.mergeFunctions({
    targetFunctionId: body.targetFunctionId,
    sourceFunctionIds: [...body.sourceFunctionIds],
    whyChange: body.whyChange,
    targetStatus: body.targetStatus,
    predictionJson: body.predictionJson,
    ...(typeof body.body === "string" ? { body: body.body } : {}),
    ...(body.steps ? { steps: body.steps } : {}),
    ...(body.covers ? { covers: body.covers } : {}),
    ...(body.doesNotCover ? { doesNotCover: body.doesNotCover } : {}),
  });
  if (result.ok) return result.data;
  throw new PartnersApiError(result.code, result.message);
}

// ---------------------------------------------------------------------------
// Real mount / unmount (owner-only canonical routes; the UI confirms first and
// only reports success after the server accepts). Mounting belongs to the
// partner detail dialog, never to the standalone functions directory.
// ---------------------------------------------------------------------------

export async function mountBotFunction(
  botId: string,
  functionId: string,
  note?: string,
): Promise<{ readonly botId: string; readonly functionId: string }> {
  const payload = note && note.trim() ? { note: note.trim() } : {};
  return callApi(
    `/bots/${enc(botId)}/functions/${enc(functionId)}/mount`,
    jsonBody(payload, "POST"),
  );
}

export async function unmountBotFunction(
  botId: string,
  functionId: string,
): Promise<{ readonly botId: string; readonly functionId: string; readonly signalId?: null }> {
  return callApi(
    `/bots/${enc(botId)}/functions/${enc(functionId)}/mount`,
    jsonBody({}, "DELETE"),
  );
}

// ---------------------------------------------------------------------------
// Memory writes
// ---------------------------------------------------------------------------

export async function createLongTerm(botId: string, body: { readonly title: string; readonly body: string }): Promise<ApiMemoryItem> {
  return callApi<ApiMemoryItem>(`/w3/partner/bots/${enc(botId)}/long-term`, jsonBody(body));
}

export async function updateLongTerm(
  botId: string,
  memoryId: string,
  body: { readonly title: string; readonly body: string; readonly updatedAt: string },
): Promise<ApiMemoryItem> {
  return callApi<ApiMemoryItem>(`/w3/partner/bots/${enc(botId)}/long-term/${enc(memoryId)}`, jsonBody(body));
}

export async function patchMemoryVisibility(entryId: string, aiVisible: boolean): Promise<unknown> {
  return callApi(`/memories/${enc(entryId)}/visibility`, jsonBody({ actor: "owner", aiVisible }, "PATCH"));
}
