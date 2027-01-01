/**
 * Sidebar Rail (右侧栏「SuperFish 项目助手」) R1 DTO contract.
 *
 * Standalone by design: this file must NOT import stage-n1-contracts.ts. The R2 frontend
 * client codes against these types and the `/n1/rail/*` route table in sidebar-rail-routes.ts.
 * All fields are JSON-safe plain data.
 */
import type { ProjectRole } from "./project-role.ts";

export const RAIL_NOTE_COLORS = ["yellow", "orange", "red", "pink", "purple", "blue", "green", "gray"] as const;
export type RailNoteColor = (typeof RAIL_NOTE_COLORS)[number];

export const RAIL_MATERIAL_KINDS = [
  "credential",
  "machine",
  "workspace",
  "dependency",
  "document",
  "artifact",
  "service",
  "note",
] as const;
export type RailMaterialKind = (typeof RAIL_MATERIAL_KINDS)[number];
export type RailMaterialKindFilter = RailMaterialKind | "all";

export type RailNoteScope = "session" | "project";
export type RailLibrarySyncState = "synced" | "unbound" | "unavailable" | "failed" | "paused";
export type RailNoteSendState = "queued" | "failed";
export type RailRole = ProjectRole;
export type RailOutcomeFilter = "review" | "active" | "done";

export const RAIL_LIMITS = {
  noteBodyMax: 20000,
  noteTitleMax: 120,
  materialLimitDefault: 30,
  materialLimitMax: 100,
  materialPreviewMax: 8000,
  basketItemsMax: 20,
  basketTextMax: 4000,
  basketMaterialPreviewMax: 2000,
  outcomeLimit: 30,
} as const;

/* ── 项目便签 ─────────────────────────────────────────────────────────── */

export interface RailNoteDto {
  readonly tags?: readonly string[];
  /** Owner display only. Never grants a BOT access. */
  readonly crossProject?: boolean;
  readonly noteId: string;
  readonly sessionUid: string;
  readonly projectId: string | null;
  readonly title: string;
  readonly body: string;
  readonly color: RailNoteColor | null;
  readonly pinned: boolean;
  readonly done: boolean;
  readonly shareWithBot: boolean;
  /** 是否把便签同步为项目资料（默认 true，兼容旧数据）。false = 仅便签私有，项目资料检索不到。 */
  readonly syncToLibrary?: boolean;
  readonly libraryItemId: string | null;
  /** Live sync outcome from the write that produced this DTO; null means "not measured here".
   * synced = the complete body is in the library; failed = nothing (or no incomplete copy) was written,
   * see librarySyncError; a long body only counts as synced when its real .md file was written. */
  readonly librarySync: RailLibrarySyncState | null;
  /** Optional human-readable reason when librarySync === "failed". */
  readonly librarySyncError?: string | null;
  readonly baseRevision: number;
  readonly deletedAt: string | null;
  readonly lastSentAt: string | null;
  readonly lastSentStatus: RailNoteSendState | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Source session title, only filled by a project-scope list. */
  readonly sourceSessionTitle: string | null;
}

export interface RailNoteListQuery {
  readonly sessionUid: string;
  readonly scope?: RailNoteScope;
  readonly includeDeleted?: boolean;
  readonly onlyDeleted?: boolean;
}

export interface RailNoteListResult {
  readonly items: readonly RailNoteDto[];
  readonly total: number;
}

export interface RailNoteCreateInput {
  readonly tags?: readonly string[];
  /** Owner display only. Never grants a BOT access. */
  readonly crossProject?: boolean;
  readonly sessionUid: string;
  readonly title?: string;
  readonly body: string;
  readonly color?: RailNoteColor | null;
  readonly pinned?: boolean;
  readonly done?: boolean;
  readonly shareWithBot?: boolean;
  readonly syncToLibrary?: boolean;
}

export interface RailNotePatch {
  readonly tags?: readonly string[];
  /** Owner display only. Never grants a BOT access. */
  readonly crossProject?: boolean;
  readonly title?: string;
  readonly body?: string;
  readonly color?: RailNoteColor | null;
  readonly pinned?: boolean;
  readonly done?: boolean;
  readonly shareWithBot?: boolean;
  readonly syncToLibrary?: boolean;
}

export interface RailNoteUpdateInput {
  readonly noteId: string;
  readonly baseRevision: number;
  readonly patch: RailNotePatch;
}

export interface RailNoteSendInput {
  readonly noteId: string;
  readonly extraText?: string;
  readonly requestId?: string;
  /** Explicit target for "发到当前查看会话": must be an active member session of the same project. */
  readonly targetSessionUid?: string;
}

export interface RailNoteSendReceipt {
  readonly state: RailNoteSendState;
  readonly message: string;
  readonly targetSessionUid: string;
  /** 宿主确认回执超时（结果未核实）时标注，避免被当作明确失败而盲目重发。 */
  readonly confirmation?: "unconfirmed_timeout";
}

export interface RailNoteSendResult {
  readonly note: RailNoteDto;
  readonly receipt: RailNoteSendReceipt;
}

export interface RailNoteSyncItemResult {
  readonly noteId: string;
  readonly libraryItemId: string | null;
  readonly librarySync: RailLibrarySyncState;
  readonly librarySyncError?: string | null;
}

export interface RailNoteSyncSummary {
  readonly sessionUid: string;
  readonly total: number;
  readonly synced: number;
  readonly results: readonly RailNoteSyncItemResult[];
}

export interface RailSharedNote {
  readonly noteId: string;
  readonly title: string;
  readonly body: string;
}

/* ── 项目资料检索 / 引用篮 ─────────────────────────────────────────────── */

export interface RailMaterialItem {
  readonly id: string;
  readonly kind: RailMaterialKind;
  readonly title: string;
  readonly location: string;
  readonly notePreview: string;
  readonly environment: string;
  readonly state: "active" | "pending" | "ignored" | "archived";
  readonly projectId: string;
  readonly isCredential: boolean;
  readonly canQuote: boolean;
}

export interface RailMaterialSearchQuery {
  readonly sessionUid: string;
  readonly query?: string;
  readonly kind?: RailMaterialKindFilter;
  readonly limit?: number;
}

export interface RailMaterialSearchResult {
  readonly items: readonly RailMaterialItem[];
  readonly total: number;
  readonly limit: number;
  readonly query: string | null;
  /** query 回显已按脱敏规则清洗（原词疑似凭据/敏感串）时置 true。 */
  readonly queryRedacted?: boolean;
  readonly kind: RailMaterialKindFilter;
}

export interface RailMaterialPreview {
  readonly text: string;
  readonly truncated: boolean;
}

export interface RailMaterialDetail extends RailMaterialItem {
  /** Raw note text (empty for credential items). */
  readonly note: string;
  /** Preview body (null for credential items). */
  readonly preview: RailMaterialPreview | null;
}

export interface RailMaterialAuthorizeInput {
  readonly sessionUid: string;
  readonly materialId: string;
  readonly scope?: "session" | "project";
}

export interface RailMaterialAuthorizeResult {
  readonly ok: boolean;
  readonly message: string;
  readonly credentialExposed: false;
}

export interface RailReferenceBasketItem {
  readonly kind: "material" | "note" | "outcome" | "text";
  readonly refId?: string;
  readonly label: string;
  readonly text?: string;
  readonly note?: string;
  /** Required for outcome items: the exact delivery version the user chose (never "latest"). */
  readonly deliveryId?: string;
}

export interface RailReferenceBasketInput {
  readonly fromSessionUid: string;
  readonly items: readonly RailReferenceBasketItem[];
  readonly target: "current" | "seat";
  readonly targetSessionUid?: string;
  readonly instruction?: string;
  readonly requestId: string;
}

export interface RailReferenceBasketResult {
  readonly state: "queued" | "failed";
  readonly message: string;
  readonly targetSessionUid: string;
  readonly itemCount: number;
  readonly requestId: string;
  readonly deduplicated: boolean;
  /** True only when a rendered item preview was actually cut at the basket preview limit. */
  readonly truncated?: boolean;
  /** Items deliberately not sent (hidden source / changed or missing source / unreadable). */
  readonly skipped?: readonly RailReferenceBasketSkip[];
  /** 宿主已提交但确认回执超时（结果待核实）：state 仍为 queued，但绝不是“已确认入队”。 */
  readonly confirmation?: "unconfirmed_timeout";
}

export interface RailReferenceBasketSkip {
  /** 1-based position in the submitted basket. */
  readonly index: number;
  readonly label: string;
  readonly reason: string;
}

/* ── 等我处理：提问与审批收件箱 ────────────────────────────────────────── */

export interface RailQuestionOption {
  readonly label: string;
  readonly description?: string;
}

export interface RailQuestionView {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly options?: readonly RailQuestionOption[];
  readonly multiSelect?: boolean;
}

export interface RailInboxQuestionItem {
  readonly kind: "question";
  readonly id: string;
  readonly ticketId: string;
  readonly title: string;
  readonly status: string;
  readonly questions: readonly RailQuestionView[];
  readonly sourceSessionUid: string | null;
  readonly sourceHostSessionId: string;
  readonly sourceBotId: string | null;
  readonly sourceBotName: string | null;
  readonly leaderContext: string;
  readonly recommendation: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface RailInboxApprovalItem {
  readonly kind: "approval";
  readonly id: string;
  readonly approvalId: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly title: string;
  readonly note: string;
  readonly requestedBy: string;
  readonly requestedAt: string;
}

export type RailInboxItem = RailInboxQuestionItem | RailInboxApprovalItem;

export interface RailInboxQuery {
  readonly sessionUid: string;
  readonly scope?: RailNoteScope;
}

export interface RailInboxResult {
  readonly items: readonly RailInboxItem[];
  readonly pendingCount: number;
  readonly notes: readonly string[];
}

export interface RailQuestionAnswer {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

export interface RailAnswerQuestionInput {
  readonly ticketId: string;
  readonly answers: readonly RailQuestionAnswer[];
  readonly requestId?: string;
}

export interface RailAnswerQuestionResult {
  readonly ticketId: string;
  readonly status: "answered";
  readonly unblockedLive: boolean;
}

export interface RailDecideApprovalInput {
  readonly approvalId: string;
  readonly decision: "approved" | "rejected";
  readonly note?: string;
  readonly scope?: "once" | "session";
}

export interface RailDecideApprovalResult {
  readonly approvalId: string;
  readonly decision: "approved" | "rejected";
  readonly scope: "once" | "session";
}

/* ── 上下文卡、职能与「家底」回执 ───────────────────────────────────────── */

export interface RailMountedFunction {
  readonly functionId: string;
  readonly title: string;
  readonly version?: number;
  readonly enabled?: boolean;
}

export interface RailContextDto {
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly sessionTitle: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly botId: string | null;
  readonly botName: string | null;
  readonly role: RailRole | null;
  readonly roleLabel: string;
  readonly streamId: string | null;
  readonly executorLabel: string;
  readonly mountedFunctions: readonly RailMountedFunction[];
  readonly pendingCount: number;
}

export interface RailFunctionOption {
  readonly functionId: string;
  readonly title: string;
  readonly summary: string;
  readonly level: string;
  readonly revision: number;
}

export interface RailFunctionListResult {
  readonly items: readonly RailFunctionOption[];
}

export interface RailMountedFunctionsResult {
  readonly mountedFunctions: readonly RailMountedFunction[];
}

export interface RailOutcomeVersionItem {
  readonly deliveryId: string;
  readonly versionLabel: string;
  readonly title: string;
  readonly kind: string;
  readonly uri: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly previewKind: string;
}

export interface RailOutcomeItem {
  readonly outcomeId: string;
  readonly name: string;
  readonly status: string;
  readonly updatedAt: string;
  readonly versions: readonly RailOutcomeVersionItem[];
}

export interface RailOutcomeListResult {
  readonly items: readonly RailOutcomeItem[];
  readonly total: number;
  readonly filter: RailOutcomeFilter;
}

export interface RailContextReceiptItem {
  readonly kind: "function" | "shared_note" | "memory";
  readonly id: string;
  readonly title: string;
  readonly detail: string;
}

export interface RailContextReceipt {
  readonly basis: "current_configured_sources";
  readonly note: string;
  readonly generatedAt: string;
  readonly items: readonly RailContextReceiptItem[];
  readonly memorySummary: { readonly count: number; readonly titles: readonly string[] };
}
