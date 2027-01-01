/**
 * 样板 1 前端契约鸭子类型（与 SAMPLE-1 API Contract v1 逐字段同名对齐）。
 * 纯前端类型声明，不 import 任何 host / storage / app 模块。
 */

export const DEFAULT_SAMPLE1_PROJECT_KEY = "proj_yanwen_ep3";
export const DEFAULT_SAMPLE1_API_BASE = "/superfish/api/v3";

export type KrKind = "video" | "xlsx" | "markdown" | "image" | "zip_pdf" | "archive";
export type KrStatus = "pending_acceptance" | "accepted" | "rejected" | "delivered" | "removed";
export type AnnotationKind = "time" | "range" | "point" | "text";
export type OwnerVerdict = "confirmed" | "rejected";
export type DeliveryDensity = "full" | "compact";
export type DeliveryThemeMode = "dark" | "light" | "auto";
export type VisualPresetKey = "cinema" | "paper" | "host";

export interface RegionBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface AcceptedMeta {
  readonly actor: string;
  readonly at: string;
  readonly comment: string;
}

export interface KrVersion {
  readonly versionId: string;
  readonly label: string;
  readonly snapshotUrl: string;
  readonly posterUrl?: string;
  readonly createdAt: string;
  readonly changeNote: string;
  readonly authorClaimResolved?: number;
  readonly authorClaimTotal?: number;
}

export interface KrCard {
  readonly krId: string;
  readonly title: string;
  readonly kind: KrKind;
  readonly status: KrStatus;
  readonly streamId: string;
  readonly streamName: string;
  readonly ownerAgentName: string;
  readonly versions: KrVersion[];
  readonly currentVersionId: string;
  readonly thumbnailUrl?: string;
  readonly summaryText: string;
  readonly rejectReason?: string;
  readonly acceptedMeta?: AcceptedMeta;
  readonly annotationCount: number;
  readonly verifiedCount?: number;
  readonly totalCommentCount?: number;
}

export interface SessionRef {
  readonly sessionUid: string;
  readonly title: string;
  readonly roleLabel: string;
  readonly deviceAgentLabel: string;
  readonly lastActiveText: string;
  readonly doingText: string;
  readonly streamId: string;
}

export interface WorkStream {
  readonly streamId: string;
  readonly name: string;
  readonly leadName: string;
  readonly progressText: string;
  readonly sessionCount: number;
  readonly sessions: SessionRef[];
  /** 可选兼容：后端若在流内直接挂 KR 货架，前端也会读取。 */
  readonly krs?: KrCard[];
  readonly items?: KrCard[];
}

export interface ProjectOverview {
  readonly projectKey: string;
  readonly title: string;
  readonly goalText: string;
  readonly progressText: string;
  readonly progressHint: string;
  readonly pendingCount: number;
  readonly streams: WorkStream[];
  readonly pendingItems: KrCard[];
  readonly removedCount: number;
  /** 可选扩展：后端返回全量货架 KR 时优先使用（前端做多字段回退合并）。 */
  readonly shelfItems?: KrCard[];
  readonly allItems?: KrCard[];
  readonly krs?: KrCard[];
}

export interface Annotation {
  readonly annotationId: string;
  readonly krId: string;
  readonly versionId: string;
  readonly kind: AnnotationKind;
  readonly startSec?: number;
  readonly endSec?: number;
  readonly region?: RegionBox;
  readonly sheet?: string;
  readonly cell?: string;
  readonly author: string;
  readonly body: string;
  readonly mentions: string[];
  readonly createdAt: string;
  readonly verifiedByOwner: boolean;
  readonly ownerVerdict?: OwnerVerdict;
  readonly verdictNote?: string;
}

export interface SheetData {
  readonly name: string;
  readonly columns: string[];
  readonly rows: string[][];
  readonly freezeFirstRow: boolean;
}

export interface ZipTreeNode {
  readonly path: string;
  readonly kind: "dir" | "file";
  readonly sizeText: string;
  readonly previewText?: string;
  readonly previewUrl?: string;
}

export interface CompareItem {
  readonly annotationId: string;
  readonly body: string;
  readonly authorClaim: "declared_done" | "open";
  readonly verifiedByOwner: boolean;
  readonly ownerVerdict?: OwnerVerdict;
}

export interface CompareSummary {
  readonly fromVersionLabel: string;
  readonly toVersionLabel: string;
  readonly items: CompareItem[];
  readonly declaredDoneCount: number;
  readonly declaredOpenCount: number;
}

export interface DeliveryDetail {
  readonly kr: KrCard;
  readonly activeVersion: KrVersion;
  readonly annotations: Annotation[];
  readonly sheets?: SheetData[];
  readonly markdownText?: string;
  readonly zipTree?: ZipTreeNode[];
  readonly compareSummary?: CompareSummary | null;
  readonly pdfUrl?: string;
  readonly imageUrls?: string[];
}

export interface AssetDirEntry {
  readonly entryId: string;
  readonly fileName: string;
  readonly relativeDir: string;
  readonly workspaceLabel: string;
  readonly sizeText: string;
  readonly editedByUser: boolean;
  readonly contentText?: string;
  readonly krId?: string;
}

export interface DeliveryReceipt {
  readonly queued: boolean;
  readonly deliveryState: "host_queued" | "queued" | string;
  readonly message: string;
}

export interface KrDecisionResponse {
  readonly kr: KrCard;
  readonly deliveryReceipt?: DeliveryReceipt;
  readonly newVersion?: KrVersion;
}

export interface AssetEditResponse {
  readonly entry: AssetDirEntry;
  readonly newContentHash: string;
  readonly editedByUser: boolean;
  readonly sourceLabel: string;
}

export interface SaveToLibraryResponse {
  readonly saved: boolean;
  readonly draftId: string;
  readonly message: string;
  readonly openLibraryUrl: string;
}

/** 宿主右侧栏/上下文的最小鸭子接口（零宿主包 import）。 */
export interface SidebarRightLike {
  openContent?(
    kind: string,
    content?: unknown,
    options?: { key?: string; destination?: "sidebar" | "float" },
  ): void;
  openTab?(kind: string, options?: Record<string, unknown>): void;
}

export interface HostContextLike {
  get?(name: string): unknown;
  slots?: {
    inject?(slot: string, factory: (spec?: unknown) => (() => void) | unknown): unknown;
    register?(options: Record<string, unknown>, component: unknown): unknown;
  };
  effect?(fn: () => (() => void) | void, label?: string): unknown;
  sidebarRight?: SidebarRightLike;
  sidebarRightTabs?: { register?(definition: Record<string, unknown>): unknown };
  uiWorkspace?: { openSession?(sessionId: string): void };
}

export interface DeliveryApiErrorShape {
  readonly code: string;
  readonly message: string;
}
