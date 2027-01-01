/**
 * SAMPLE-1「成果到手：审片与验收台」V3 artifact review contract DTOs.
 *
 * Pure types only (no node:* / storage / host imports). The field names below are the exact
 * names frozen in SAMPLE-1-API-CONTRACT.md and shared with the S1 frontend slice.
 */

export const SAMPLE1_PROJECT_KEY = "proj_yanwen_ep3" as const;
export const SAMPLE1_API_PREFIX = "/superfish/api/v3" as const;

export type KrKind = "video" | "xlsx" | "markdown" | "image" | "zip_pdf" | "archive";
export type KrStatus = "pending_acceptance" | "accepted" | "rejected" | "delivered" | "removed";
export type AnnotationKind = "time" | "range" | "point" | "text";
export type OwnerVerdict = "confirmed" | "rejected";
export type AuthorClaim = "declared_done" | "open";
export type KrDecisionChoice = "accept" | "reject" | "iterate";

export interface RegionRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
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

export interface AcceptedMeta {
  readonly actor: string;
  readonly at: string;
  readonly comment: string;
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
  /** S1 frontend agreed extension: every non-removed KR in shelf order. */
  readonly shelfItems: KrCard[];
  /** Seed media mode: "ffmpeg" | "placeholder" (extra, optional). */
  readonly mediaMode?: string;
  /** Placeholder note when ffmpeg is unavailable: 合成样本占位媒体（环境无 ffmpeg） */
  readonly mediaNote?: string;
}

export interface Annotation {
  readonly annotationId: string;
  readonly krId: string;
  readonly versionId: string;
  readonly kind: AnnotationKind;
  readonly startSec?: number;
  readonly endSec?: number;
  readonly region?: RegionRect;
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

export interface CompareSummaryItem {
  readonly annotationId: string;
  readonly body: string;
  readonly authorClaim: AuthorClaim;
  readonly verifiedByOwner: boolean;
  readonly ownerVerdict?: OwnerVerdict;
}

export interface CompareSummary {
  readonly fromVersionLabel: string;
  readonly toVersionLabel: string;
  readonly items: CompareSummaryItem[];
  readonly declaredDoneCount: number;
  readonly declaredOpenCount: number;
}

export interface SheetView {
  readonly name: string;
  readonly columns: string[];
  readonly rows: string[][];
  readonly freezeFirstRow: boolean;
}

export interface ZipTreeEntry {
  readonly path: string;
  readonly kind: "dir" | "file";
  readonly sizeText: string;
  readonly previewText?: string;
  readonly previewUrl?: string;
}

export interface DeliveryDetail {
  readonly kr: KrCard;
  readonly activeVersion: KrVersion;
  readonly annotations: Annotation[];
  readonly sheets?: SheetView[];
  readonly markdownText?: string;
  readonly zipTree?: ZipTreeEntry[];
  readonly compareSummary?: CompareSummary | null;
  readonly imageUrls?: string[];
  readonly pdfUrl?: string;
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
  readonly contentSha256?: string;
  readonly sourceLabel?: string;
}

export interface DeliveryReceipt {
  readonly queued: true;
  readonly deliveryState: "host_queued" | "queued";
  readonly message: string;
}

export interface KrDecisionResult {
  readonly kr: KrCard;
  readonly deliveryReceipt?: DeliveryReceipt;
  readonly newVersion?: KrVersion;
}

export interface AddAnnotationInput {
  readonly krId: string;
  readonly versionId: string;
  readonly kind: AnnotationKind;
  readonly startSec?: number;
  readonly endSec?: number;
  readonly region?: RegionRect;
  readonly sheet?: string;
  readonly cell?: string;
  readonly body: string;
  readonly mentions?: string[];
}

export interface SaveToLibraryResult {
  readonly saved: true;
  readonly draftId: string;
  readonly message: string;
  readonly openLibraryUrl: string;
  readonly draftStatus?: string;
}

export interface AssignStreamResult {
  readonly sessionUid: string;
  readonly streamId: string;
  readonly titleUnchanged: true;
  readonly roleUnchanged: true;
}

export interface EditAssetResult {
  readonly entry: AssetDirEntry;
  readonly newContentHash: string;
  readonly editedByUser: true;
  readonly sourceLabel: string;
}
