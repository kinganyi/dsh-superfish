/**
 * Shared view types for the live partners page and its controlled studio.
 * Kept free of React / transport imports so both layers can reference them.
 */
import type { PermissionRowWithMeta } from "./livePartnersMapper.ts";

export type { PermissionRowWithMeta };

export interface PartnerCreateInput {
  readonly name: string;
  readonly bio?: string;
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
}

export interface PartnerUpdateInput {
  readonly name?: string;
  readonly bio?: string;
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
}

export interface OutcomeInput {
  readonly success: boolean;
  readonly revisionId: string | null;
  readonly note: string;
}

export interface CaseInput {
  readonly kind: "golden" | "negative";
  readonly title: string;
  readonly input?: string;
  readonly expectedBehavior: string;
  readonly avoidBehavior: string;
}

export interface PartnerPositionView {
  readonly projectKey: string;
  readonly projectName: string;
  readonly roleLabel: string;
}

/** Unsaved-state handle reported by PartnerDetail (long-term settings etc.). */
export interface DetailDraftGuard {
  readonly label: string;
  readonly dirty: boolean;
  readonly save: () => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly discard: () => void;
}

export interface AiTaskState {
  readonly taskId: string;
  readonly kind?: string;
  readonly scope?: string;
  readonly status: string;
  readonly parkReason?: string | null;
  readonly result?: unknown;
  readonly updatedAt?: string;
}

export interface AiRequestInput {
  readonly proposalKind: "improve" | "merge" | "deprecate" | "create";
  readonly whyChange: string;
  readonly mergeSourceIds?: readonly string[];
}

export interface MemoryItemView {
  readonly entryId: string;
  readonly title: string;
  readonly excerpt: string;
  readonly kind: string;
  readonly kindLabel: string;
  readonly updatedAt: string;
  readonly pinned: boolean;
  readonly aiVisible: boolean;
  readonly sourceCount: number;
  readonly categoryId: string;
  readonly categoryLabel: string;
}

export interface MemoryGroupView {
  readonly projectId: string;
  readonly projectName: string;
  readonly shared: readonly MemoryItemView[];
  readonly personal: readonly MemoryItemView[];
}

export interface PartnerMemoryView {
  readonly botId: string;
  readonly longTerm: readonly MemoryItemView[];
  readonly groups: readonly MemoryGroupView[];
  readonly totalCount: number;
}

export interface MemoryReadResult {
  readonly title: string;
  readonly body: string;
  readonly updatedAt: string;
}

export interface LongTermSaveInput {
  readonly memoryId?: string | null;
  readonly title: string;
  readonly body: string;
  readonly updatedAt?: string;
}

export interface ReceiptRow {
  readonly id: string;
  readonly time: string;
  readonly session: string;
  readonly status: "loaded" | "skipped" | "failed";
  readonly detail: string;
}

export interface CreateFunctionInput {
  readonly name: string;
  readonly summary: string;
  readonly firstStep: string;
}

export interface PartnersNavTarget {
  readonly botId: string;
  readonly tab?: "overview" | "sessions" | "functions" | "permissions";
  /** 具体职能标识：携带时直接进入该职能的修订工作台（对象级深链）。 */
  readonly functionId?: string;
  readonly seq: number;
}
