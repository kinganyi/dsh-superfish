/**
 * Shared public and internal types for the 「现场」 soul page (`src/client/field/types.ts`).
 *
 * The public prop contract follows contract 17 §五.1 verbatim (`FieldNavTarget` /
 * `FieldSpacePageProps`). All data shown by the page comes from real backend routes
 * through `fieldApi.ts` — no seed/sandbox fixtures are imported here.
 */
import type {
  N1BotOption,
  N1CandidateSession,
  N1OutcomeItem,
  N1OutcomeStatus,
  N1OutcomeVersion,
  N1ProjectDetail,
  N1ProjectSettings,
  N1ProjectSummary,
  N1PushReceipt,
  N1SessionBindInput,
  N1SessionBinding,
  N1SessionBindingPatch,
} from "../../shared/stage-n1-contracts.ts";
import type { CommissionDraft } from "../commission/index.ts";
import type { ProjectDetailDto, ProjectKeyResultDto, ProjectSummaryDto } from "../api.ts";
import type {
  W3AnnotationView,
  W3ArtifactAnchor,
  W3ArtifactView,
  W3OutcomeVersions,
  W3PreviewPayload,
} from "../stage-n1/project-follow/w3-client.ts";
import type {
  LibraryInput,
  LibraryItem,
  LibraryKind,
  LibraryMutation,
  LibraryReader,
  LibrarySnapshot,
} from "../../domain/library.ts";

export type {
  N1BotOption,
  N1CandidateSession,
  N1OutcomeItem,
  N1OutcomeStatus,
  N1OutcomeVersion,
  N1ProjectDetail,
  N1ProjectSettings,
  N1ProjectSummary,
  N1PushReceipt,
  N1SessionBindInput,
  N1SessionBinding,
  N1SessionBindingPatch,
  W3AnnotationView,
  W3ArtifactAnchor,
  W3ArtifactView,
  W3OutcomeVersions,
  W3PreviewPayload,
  LibraryInput,
  LibraryItem,
  LibraryKind,
  LibraryMutation,
  LibraryReader,
  LibrarySnapshot,
  ProjectDetailDto,
  ProjectKeyResultDto,
  ProjectSummaryDto,
};

/** Public navigation target understood by the field page (contract 17 §4.3 / §五.1). */
export interface FieldNavTarget {
  readonly key: string;
  readonly view?: "results" | "workstreams" | "materials" | "sessions" | "goal" | "settings";
  readonly krId?: string;
  readonly botId?: string;
  readonly workId?: string;
  readonly versionId?: string;
  /** 具体资料条目标识：进入「项目资料」并直接打开该资料详情。 */
  readonly libraryItemId?: string;
  /** 标题兜底：目标资料不在当前快照时按标题定位（用于无项目 key 的搜索结果）。 */
  readonly libraryItemTitle?: string;
  readonly seq: number;
}

/** Public props for `FieldSpacePage` (shell renders the global top bar; this is the page body). */
export interface FieldSpacePageProps {
  readonly isActive?: boolean;
  readonly initialProjectKey?: string;
  readonly navTarget?: FieldNavTarget | null;
  readonly onNavTargetHandled?: (seq: number) => void;
  /** Open a real session (the shell resolves either a session uid or a host session id). */
  readonly openSession?: (sessionIdOrUid: string) => void;
  /** Jump to the top-level 「作品」 gallery (optionally focusing one artifact). */
  readonly onGoWorks?: (artifactId?: string) => void;
  /**
   * 打开全局凭据库（顶部「记忆」→「密码与凭证」）。
   * 现场「项目资料」只做引用、按会话授权与读取审计，绝不新建/修改全局凭据，也不跳旧设置。
   */
  readonly onOpenCredentials?: () => void;
  /**
   * @deprecated 旧设置凭据跳转已撤销。保留可选签名仅为兼容既有调用方，
   * FieldSpacePage 不再读取或调用它；凭据入口统一走 onOpenCredentials。
   */
  readonly onOpenSettings?: (section?: string, anchor?: string) => void;
  /** Register a leave guard; returns an unregister function. */
  readonly registerLeaveGuard?: (guard: (proceed: () => void, reason?: string) => void) => () => void;
}

/** In-space lens tabs — the four original names frozen by contract 08 Q1 (array `.map` driven). */
export type FieldSceneTabId = "active" | "works" | "files" | "sessions" | "settings";

/** A real project space merged from `GET /n1/projects` + classic `GET /projects` enrichment. */
export interface FieldProject {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly archived: boolean;
  readonly outcomeCounts: Record<N1OutcomeStatus, number>;
  readonly sessionCount: number;
  readonly updatedAt: string | null;
  readonly progress: {
    readonly state: "not_started" | "in_progress" | "done";
    readonly label: string;
    readonly fraction: number | null;
    readonly totalLeaves: number;
    readonly doneLeaves: number;
    /** Additive (IN-2026-12-31-026): started active streams weight-normalized fraction; null when none started; undefined on old backends. */
    readonly startedFraction?: number | null;
    /** Additive (IN-2026-12-31-026): unstarted active stream count (excluded from startedFraction denominator). */
    readonly unstartedCount?: number;
  } | null;
  readonly classicStatus: "active" | "paused" | "archived" | null;
}

/** Everything loaded for the space currently on screen (real backend reads only). */
export interface FieldSpaceData {
  readonly projectId: string;
  readonly detail: N1ProjectDetail;
  readonly outcomes: readonly N1OutcomeItem[];
  readonly sessions: readonly N1SessionBinding[];
  readonly settings: N1ProjectSettings;
  readonly classic: ProjectDetailDto | null;
  readonly classicError?: string | null;
  readonly artifacts: readonly W3OutcomeVersions[];
  readonly bots: readonly N1BotOption[];
}

export type FieldNoteMode = "revise" | "idea";

export interface FieldSettingsDraft {
  readonly managerSessionUid: string | null;
  readonly maxNudgeRounds: string;
}

/** Controlled draft for the project-material editor dialog (lifted to page level, never lost on lens switch). */
export interface FieldLibraryEditorDraft {
  readonly mode: "new" | "edit";
  readonly itemId: string | null;
  readonly kind: string;
  readonly title: string;
  readonly location: string;
  readonly note: string;
  readonly environment: string;
}

/** A pending workId/versionId deep-link selection resolved once the target space's data has loaded. */
export interface FieldNavSelection {
  readonly workId?: string;
  readonly versionId?: string;
  /** Carried so a missing work/version can fall back to focusing the key result named in the same link. */
  readonly krId?: string;
}

/** Per-space local state kept at page level so switching spaces never loses drafts (Q4). */
export interface SpaceLocalState {
  readonly sceneTab: FieldSceneTabId;
  readonly selectedOutcomeId: string | null;
  readonly selectedVersionByOutcome: Readonly<Record<string, string>>;
  readonly noteDrafts: Readonly<Record<string, string>>;
  readonly noteModes: Readonly<Record<string, FieldNoteMode>>;
  readonly noteTargetsByOutcome: Readonly<Record<string, readonly string[]>>;
  readonly annotationDrafts: Readonly<Record<string, string>>;
  readonly goalDraft: string | null;
  readonly settingsDraft: FieldSettingsDraft | null;
  readonly settingsAnchor: string | null;
  readonly commissionDraft: CommissionDraft | null;
  readonly prefillBotId: string | null;
  readonly grantSelectionByItem: Readonly<Record<string, readonly string[]>>;
  readonly libraryEditor: FieldLibraryEditorDraft | null;
  readonly pendingSelection: FieldNavSelection | null;
  readonly missingTarget: string | null;
  readonly libraryFocusItemId?: string | null;
  readonly libraryFocusItemTitle?: string | null;
  readonly scrollTop: number;
}

/** Actions bag provided by `FieldSpacePage` to its lenses (real API wrappers live in the page). */
export interface FieldSpaceActions {
  readonly patchLocal: (
    patch: Partial<SpaceLocalState> | ((prev: SpaceLocalState) => Partial<SpaceLocalState>),
  ) => void;
  readonly setNotice: (tone: "ok" | "error", message: string) => void;
  readonly replaceOutcome: (outcome: N1OutcomeItem) => void;
  readonly refreshSpace: (opts?: { readonly silent?: boolean }) => Promise<void>;
  readonly ensureView: (projectId: string, deliveryId: string, force?: boolean) => Promise<W3ArtifactView | null>;
  readonly setAskReceipt: (outcomeId: string, receipt: N1PushReceipt | null) => void;
  /** In-page navigation (may change sceneTab) that goes through the unified unsaved-draft guard. */
  readonly guardedPatchLocal: (
    patch: Partial<SpaceLocalState> | ((prev: SpaceLocalState) => Partial<SpaceLocalState>),
  ) => void;
}

export interface AskReceiptEntry {
  readonly receipt: N1PushReceipt;
  readonly at: string;
}

/** Non-blocking notice shown in the page status strip. */
export interface FieldNotice {
  readonly tone: "ok" | "error";
  readonly message: string;
  readonly key: number;
}

/** Side inspection panel state (A3, non-blocking, in-place). */
export type FieldInspectState =
  | { readonly kind: "origin"; readonly outcomeId: string }
  | { readonly kind: "library"; readonly itemId: string }
  | { readonly kind: "kr" }
  | null;

export interface FieldArtifactRegistry {
  readonly views: Readonly<Record<string, W3ArtifactView>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly loading: Readonly<Record<string, boolean>>;
}

export const FIELD_LAST_SPACE_KEY = "sf.field.lastSpaceKey";
