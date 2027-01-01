/**
 * Real backend API layer for 「现场」 (`src/client/field/fieldApi.ts`).
 *
 * Every call goes through the shared `fetchSuperfish` transport (base `/superfish/api`).
 * A request only counts as successful when HTTP is 2xx AND the envelope `ok === true`
 * with data present — `fetchSuperfish` already enforces that; any failure becomes a
 * `FieldApiError` carrying the backend `code` + `message` verbatim so the UI can show
 * `role="alert"` without inventing success or fake states.
 */
import {
  fetchSuperfish,
  jsonRequestInit,
  type FetchResult,
  type ProjectDetailDto,
  type ProjectKeyResultDto,
  type ProjectSummaryDto,
} from "../api.ts";
import type {
  N1AskPushInput,
  N1BotOption,
  N1CandidateSession,
  N1OutcomeCreateInput,
  N1OutcomeItem,
  N1ProjectDetail,
  N1ProjectSettings,
  N1ProjectSummary,
  N1PushReceipt,
  N1SessionBindInput,
  N1SessionBinding,
  N1SessionBindingPatch,
} from "../../shared/stage-n1-contracts.ts";
import type { W3ArtifactView, W3OutcomeVersions } from "../stage-n1/project-follow/w3-client.ts";
import type { LibraryItem, LibraryMutation, LibrarySnapshot } from "../../domain/library.ts";
import type { FieldProject } from "./types.ts";

/** Error with the backend business `code` and human-readable `message`. */
export class FieldApiError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "FieldApiError";
    this.code = code;
  }
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  return "请求没有发出或没有返回，请稍后重试";
}

async function callApi<T>(path: string, init?: RequestInit): Promise<T> {
  let result: FetchResult<T>;
  try {
    result = await fetchSuperfish<T>(path, init);
  } catch (cause) {
    throw new FieldApiError(messageOf(cause), "REQUEST_FAILED");
  }
  if (!result.ok) {
    throw new FieldApiError(result.message || `请求失败（${result.code}）`, result.code);
  }
  return result.data;
}

/** Convert an arbitrary rejection into a displayable message (never a stack trace). */
export function fieldErrorText(cause: unknown): string {
  if (cause instanceof FieldApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return "操作没有成功，请稍后重试";
}

/** Backend business code of a rejection when available. */
export function fieldErrorCode(cause: unknown): string | null {
  return cause instanceof FieldApiError ? cause.code : null;
}

const enc = encodeURIComponent;

// ── Spaces (projects): N1 primary + classic enrichment ────────────────────────

export function listN1Projects(): Promise<N1ProjectSummary[]> {
  return callApi<N1ProjectSummary[]>("/n1/projects");
}

export function listClassicProjects(): Promise<ProjectSummaryDto[]> {
  return callApi<ProjectSummaryDto[]>("/projects");
}

export function createN1Project(input: { readonly name: string; readonly goal?: string }): Promise<N1ProjectDetail> {
  return callApi<N1ProjectDetail>("/n1/projects", jsonRequestInit(input));
}

export function getN1Project(id: string): Promise<N1ProjectDetail> {
  return callApi<N1ProjectDetail>(`/n1/projects/${enc(id)}`);
}

/** 重命名现场（真实 PATCH /n1/projects/:id，返回最新详情；失败抛 FieldApiError 由调用处如实展示）。 */
export function renameN1Project(id: string, name: string): Promise<N1ProjectDetail> {
  return callApi<N1ProjectDetail>(`/n1/projects/${enc(id)}`, jsonRequestInit({ name }, "PATCH"));
}

export function saveProjectGoal(id: string, content: string): Promise<{ version: number | null }> {
  return callApi<{ version: number | null }>(`/n1/projects/${enc(id)}/goal`, jsonRequestInit({ content }, "PUT"));
}

export function setProjectArchived(id: string, archived: boolean): Promise<{ archived: boolean }> {
  return callApi<{ archived: boolean }>(`/n1/projects/${enc(id)}/archive`, jsonRequestInit({ archived }));
}

/** Classic project detail (KR list, goal doc, libraryPending) — read-only enrichment. */
export function getClassicProjectDetail(idOrKey: string): Promise<ProjectDetailDto> {
  return callApi<ProjectDetailDto>(`/projects/${enc(idOrKey)}`);
}

/** Merge N1 project rows with classic rows (matched by `projectId === id`). Pure helper. */
export function mergeProjects(
  n1: readonly N1ProjectSummary[],
  classic: readonly ProjectSummaryDto[],
): FieldProject[] {
  const byId = new Map<string, ProjectSummaryDto>();
  for (const row of classic) byId.set(row.projectId, row);
  return n1.map((p) => {
    const c = byId.get(p.id) ?? null;
    return {
      id: p.id,
      key: c?.key ?? p.key ?? p.id,
      name: p.name,
      archived: p.archived,
      outcomeCounts: p.outcomeCounts,
      sessionCount: p.sessionCount,
      updatedAt: p.updatedAt,
      progress: c?.progress
        ? {
            state: c.progress.state,
            label: c.progress.label,
            fraction: typeof c.progress.fraction === "number" && Number.isFinite(c.progress.fraction)
              ? c.progress.fraction
              : null,
            totalLeaves: c.progress.totalLeaves,
            doneLeaves: c.progress.doneLeaves,
            startedFraction: c.progress.startedFraction,
            unstartedCount: c.progress.unstartedCount,
          }
        : null,
      classicStatus: c?.status ?? null,
    };
  });
}

// ── Outcomes (「正在推进」) ────────────────────────────────────────────────────

export function listOutcomes(projectId: string): Promise<N1OutcomeItem[]> {
  return callApi<N1OutcomeItem[]>(`/n1/projects/${enc(projectId)}/outcomes`);
}

export function createOutcome(projectId: string, input: N1OutcomeCreateInput): Promise<N1OutcomeItem> {
  return callApi<N1OutcomeItem>(`/n1/projects/${enc(projectId)}/outcomes`, jsonRequestInit(input));
}

export interface AskOutcomeResult {
  readonly outcome: N1OutcomeItem;
  readonly receipt: N1PushReceipt;
}

export function askOutcome(outcomeId: string, input: N1AskPushInput): Promise<AskOutcomeResult> {
  return callApi<AskOutcomeResult>(`/n1/outcomes/${enc(outcomeId)}/ask`, jsonRequestInit(input));
}

export function acceptOutcome(outcomeId: string, versionId: string): Promise<N1OutcomeItem> {
  return callApi<N1OutcomeItem>(`/n1/outcomes/${enc(outcomeId)}/accept`, jsonRequestInit({ versionId }));
}

// ── Artifact review (W3 artifact endpoints) ───────────────────────────────────

export function listArtifactVersions(projectId: string): Promise<{ outcomes: W3OutcomeVersions[] }> {
  return callApi<{ outcomes: W3OutcomeVersions[] }>(`/n1/projects/${enc(projectId)}/artifact-versions`);
}

export function getArtifactView(projectId: string, deliveryId: string): Promise<W3ArtifactView> {
  return callApi<W3ArtifactView>(`/n1/projects/${enc(projectId)}/artifact-view/${enc(deliveryId)}`);
}

export function captureArtifactSnapshot(projectId: string, deliveryId: string): Promise<unknown> {
  return callApi<unknown>(`/n1/projects/${enc(projectId)}/artifact-snapshots`, jsonRequestInit({ deliveryId }));
}

export function addArtifactAnnotation(
  projectId: string,
  deliveryId: string,
  anchor: import("../stage-n1/project-follow/w3-client.ts").W3ArtifactAnchor,
  body: string,
): Promise<unknown> {
  return callApi<unknown>(
    `/n1/projects/${enc(projectId)}/artifact-annotations`,
    jsonRequestInit({ deliveryId, anchor, body }),
  );
}

// ── Sessions & settings (「项目设置」) ─────────────────────────────────────────

export function listProjectSessions(projectId: string): Promise<N1SessionBinding[]> {
  return callApi<N1SessionBinding[]>(`/n1/projects/${enc(projectId)}/sessions`);
}

export function listSessionCandidates(projectId: string): Promise<N1CandidateSession[]> {
  return callApi<N1CandidateSession[]>(`/n1/projects/${enc(projectId)}/session-candidates`);
}

export function bindProjectSessions(projectId: string, input: N1SessionBindInput): Promise<N1SessionBinding[]> {
  return callApi<N1SessionBinding[]>(`/n1/projects/${enc(projectId)}/sessions`, jsonRequestInit(input));
}

export function updateProjectSession(
  projectId: string,
  uid: string,
  patch: N1SessionBindingPatch,
): Promise<N1SessionBinding> {
  return callApi<N1SessionBinding>(`/n1/projects/${enc(projectId)}/sessions/${enc(uid)}`, jsonRequestInit(patch, "PATCH"));
}

export function unbindProjectSession(projectId: string, uid: string): Promise<{ unbound: boolean }> {
  return callApi<{ unbound: boolean }>(`/n1/projects/${enc(projectId)}/sessions/${enc(uid)}`, {
    method: "DELETE",
  });
}

export function getProjectSettings(projectId: string): Promise<N1ProjectSettings> {
  return callApi<N1ProjectSettings>(`/n1/projects/${enc(projectId)}/settings`);
}

export function saveProjectSettings(projectId: string, input: N1ProjectSettings): Promise<N1ProjectSettings> {
  return callApi<N1ProjectSettings>(`/n1/projects/${enc(projectId)}/settings`, jsonRequestInit(input, "PUT"));
}

export function listBotOptions(): Promise<N1BotOption[]> {
  return callApi<N1BotOption[]>("/n1/bots/options");
}

// ── KR governance (real lifecycle routes) ─────────────────────────────────────

export function retireKeyResult(projectKey: string, krId: string, note?: string): Promise<ProjectKeyResultDto> {
  const key = projectKey.trim() || "__none__";
  return callApi<ProjectKeyResultDto>(
    `/projects/${enc(key)}/key-results/${enc(krId)}/retire`,
    jsonRequestInit(note ? { note } : {}),
  );
}

export function reopenKeyResult(projectKey: string, krId: string, note?: string): Promise<ProjectKeyResultDto> {
  const key = projectKey.trim() || "__none__";
  return callApi<ProjectKeyResultDto>(
    `/projects/${enc(key)}/key-results/${enc(krId)}/reopen`,
    jsonRequestInit(note ? { note } : {}),
  );
}

export interface KrDeliveryRow {
  readonly deliveryId: string;
  readonly krId: string;
  readonly kind: "link" | "path";
  readonly targetText: string;
  readonly targetUrl?: string | null;
  readonly validationStatus: "valid" | "invalid";
  readonly lifecycle: "submitted" | "accepted" | "rejected" | "superseded" | "withdrawn";
  readonly note?: string | null;
  readonly createdAt: string;
  readonly decidedAt?: string | null;
  readonly decisionNote?: string | null;
}

export function listKrDeliveries(projectKey: string, krId: string): Promise<KrDeliveryRow[]> {
  const key = projectKey.trim() || "__none__";
  return callApi<KrDeliveryRow[]>(`/projects/${enc(key)}/key-results/${enc(krId)}/deliveries`);
}

export interface KrDeliveryDecisionResult {
  readonly delivery: KrDeliveryRow;
  readonly keyResult: ProjectKeyResultDto;
  readonly achieved?: boolean;
  readonly missingKinds?: string[];
}

export function acceptKrDelivery(
  projectKey: string,
  krId: string,
  deliveryId: string,
  note?: string,
): Promise<KrDeliveryDecisionResult> {
  const key = projectKey.trim() || "__none__";
  return callApi<KrDeliveryDecisionResult>(
    `/projects/${enc(key)}/key-results/${enc(krId)}/deliveries/${enc(deliveryId)}/accept`,
    jsonRequestInit(note ? { note } : {}),
  );
}

export function rejectKrDelivery(
  projectKey: string,
  krId: string,
  deliveryId: string,
  note?: string,
): Promise<KrDeliveryDecisionResult> {
  const key = projectKey.trim() || "__none__";
  return callApi<KrDeliveryDecisionResult>(
    `/projects/${enc(key)}/key-results/${enc(krId)}/deliveries/${enc(deliveryId)}/reject`,
    jsonRequestInit(note ? { note } : {}),
  );
}

// ── Project library (「项目资料」) — real /library routes, never reveal secret ──

export function getLibrarySnapshot(projectId?: string): Promise<LibrarySnapshot> {
  const path = projectId ? `/library?projectId=${enc(projectId)}` : "/library";
  return callApi<LibrarySnapshot>(path);
}

export function mutateLibrary(body: LibraryMutation): Promise<{ saved: boolean; id: string }> {
  return callApi<{ saved: boolean; id: string }>("/library", jsonRequestInit(body));
}

export function getLibraryHistory(itemId: string): Promise<LibraryItem[]> {
  return callApi<LibraryItem[]>(`/library/history?id=${enc(itemId)}`);
}

export function getLibrarySource(itemId: string): Promise<{ title: string; text: string; truncated: boolean }> {
  return callApi<{ title: string; text: string; truncated: boolean }>(`/library/source?id=${enc(itemId)}`);
}

export function getLibraryReads(itemId: string): Promise<Array<{ actor: string; at: string }>> {
  return callApi<Array<{ actor: string; at: string }>>(`/library/reads?id=${enc(itemId)}`);
}

// ── KR definition proposals + legacy adoption (H-03) ──────────────────────────

export interface KrProposalRow {
  readonly proposalId: string;
  readonly projectId?: string;
  readonly krId?: string | null;
  readonly baseVersion?: number | null;
  readonly kind?: string;
  readonly status: string;
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly requiredKinds?: readonly string[];
  readonly deliverableSpec?: unknown;
  readonly rationale?: string;
  readonly dueAt?: string | null;
  readonly proposedByKind?: string;
  readonly proposedById?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export function listKrProposals(projectKey: string, status?: string): Promise<KrProposalRow[]> {
  const key = projectKey.trim() || "__none__";
  const q = status ? `?status=${encodeURIComponent(status)}` : "";
  return callApi<KrProposalRow[]>(`/projects/${enc(key)}/key-result-proposals${q}`);
}

export function approveKrProposal(
  projectKey: string,
  proposalId: string,
  note?: string,
): Promise<{ readonly proposal?: KrProposalRow; readonly keyResult?: ProjectKeyResultDto }> {
  const key = projectKey.trim() || "__none__";
  return callApi<{ readonly proposal?: KrProposalRow; readonly keyResult?: ProjectKeyResultDto }>(
    `/projects/${enc(key)}/key-result-proposals/${enc(proposalId)}/approve`,
    jsonRequestInit(note ? { note } : {}),
  );
}

export function rejectKrProposal(projectKey: string, proposalId: string, note?: string): Promise<KrProposalRow> {
  const key = projectKey.trim() || "__none__";
  return callApi<KrProposalRow>(
    `/projects/${enc(key)}/key-result-proposals/${enc(proposalId)}/reject`,
    jsonRequestInit(note ? { note } : {}),
  );
}

export interface AdoptLegacyKrInput {
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly requiredKinds: readonly string[];
  readonly deliverableSpec?: unknown;
  readonly note?: string;
}

export function adoptLegacyKeyResult(projectKey: string, krId: string, input: AdoptLegacyKrInput): Promise<unknown> {
  const key = projectKey.trim() || "__none__";
  return callApi<unknown>(`/projects/${enc(key)}/key-results/${enc(krId)}/adopt-legacy`, jsonRequestInit(input));
}
// ── Goal proposals & discussion (M-08) ────────────────────────────────────────

/** Mirrors the real backend GoalProposalView (src/domain/project-governance.ts:40-58). */
export interface GoalProposalRow {
  readonly proposalId: string;
  readonly projectId?: string;
  readonly baseDocId?: string | null;
  readonly baseVersion?: number | null;
  readonly title?: string | null;
  readonly proposedContent?: string | null;
  readonly rationale?: string | null;
  readonly sourceMessageId?: string | null;
  readonly proposedByKind?: string | null;
  readonly proposedById?: string | null;
  readonly status: string;
  readonly appliedDocId?: string | null;
  readonly decidedBy?: string | null;
  readonly decidedAt?: string | null;
  readonly decisionNote?: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

/** Mirrors the real backend RoomMessageView (src/domain/projects.ts:380-400). */
export interface RosterGoalMessage {
  readonly messageId?: string;
  readonly threadId?: string | null;
  readonly body: string;
  readonly refs?: readonly string[];
  readonly createdAt?: string;
  readonly botName?: string | null;
  readonly actor?: string | null;
  readonly sessionUid?: string | null;
}

export interface ProjectGoalRoster {
  readonly projectId?: string;
  readonly projectKey?: string;
  readonly projectName?: string;
  readonly goalProposals?: readonly GoalProposalRow[];
  readonly steeringRoom?: unknown | null;
  readonly steeringMessages?: readonly RosterGoalMessage[];
}

export function getProjectGoalRoster(projectKey: string, limit = 60): Promise<ProjectGoalRoster> {
  const key = projectKey.trim() || "__none__";
  return callApi<ProjectGoalRoster>(`/projects/${enc(key)}/roster?limit=${encodeURIComponent(String(limit))}`);
}

export function decideGoalProposal(
  projectKey: string,
  proposalId: string,
  decision: "approve" | "reject",
  note?: string,
): Promise<unknown> {
  const key = projectKey.trim() || "__none__";
  return callApi<unknown>(
    `/projects/${enc(key)}/goal-proposals/${enc(proposalId)}/${decision}`,
    jsonRequestInit(note ? { note } : {}),
  );
}

export interface SteeringPostResult {
  readonly deliveryStatus?: string;
  readonly message?: unknown;
}

export function postGoalDiscussion(projectKey: string, body: string, threadId?: string): Promise<SteeringPostResult> {
  const key = projectKey.trim() || "__none__";
  return callApi<SteeringPostResult>(
    `/projects/${enc(key)}/steering/post`,
    jsonRequestInit({ body, refs: ["project-goal"], ...(threadId ? { threadId } : {}) }),
  );
}
