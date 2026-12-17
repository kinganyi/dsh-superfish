/**
 * Pure payload / visibility helpers for the inline Owner KR actions on `ProjectsPage`.
 * No React and no I/O: safe to import from Node verification scripts (type-only API imports).
 */
import type {
  KrDefinitionInputDto,
  KrDeliveryDto,
  KrDeliveryKindDto,
  KrProposalDto,
  ProjectKeyResultDto,
} from "../../api.ts";

export const LEGACY_ADOPT_NOTE = "Owner 在项目页确认生效";
export const PROPOSAL_REJECT_NOTE = "Owner 在项目页驳回";
export const KR_RETIRE_NOTE = "Owner 在项目页删除（历史与证据保留）";
export const KR_DELIVERY_REJECT_NOTE = "Owner 在项目页退回交付";

export type LegacyKrDefinition = Pick<
  ProjectKeyResultDto,
  "krId" | "title" | "deliverable" | "visibleOutcome" | "acceptance" | "deliverableSpec" | "streamId" | "ownerBotId" | "dueAt"
>;

/**
 * One-click Owner adoption payload for a legacy_unreviewed KR. Old rows may have empty
 * deliverable / visibleOutcome / acceptance, while the backend validates all four definition
 * fields — derive readable fallbacks from the legacy title so the Owner's explicit click succeeds.
 */
export function buildLegacyAdoptPayload(kr: LegacyKrDefinition): KrDefinitionInputDto & { readonly note: string } {
  const title = kr.title?.trim() || "未命名关键成果";
  const legacyAcceptance = kr.acceptance?.trim() || "";
  const acceptance = legacyAcceptance || `完成「${title}」`;
  const requiredKinds: readonly KrDeliveryKindDto[] = kr.deliverableSpec?.requiredKinds?.length
    ? kr.deliverableSpec.requiredKinds
    : ["link", "path"];
  return {
    title,
    deliverable: kr.deliverable?.trim() || title,
    visibleOutcome: kr.visibleOutcome?.trim() || legacyAcceptance || title,
    acceptance,
    requiredKinds: [...requiredKinds],
    streamId: kr.streamId ?? null,
    ownerBotId: kr.ownerBotId ?? null,
    dueAt: kr.dueAt ?? null,
    note: LEGACY_ADOPT_NOTE,
  };
}

/** Proposals that still await the Owner's direct approval / rejection (newest first as served). */
export function pendingProposalList(proposals: readonly KrProposalDto[] | undefined | null): readonly KrProposalDto[] {
  return (proposals ?? []).filter((p) => p.status === "proposed");
}

/** Submitted (待验收) deliveries for one KR, newest first. */
export function submittedDeliveries(
  deliveries: readonly KrDeliveryDto[] | undefined | null,
  krId: string,
): readonly KrDeliveryDto[] {
  return (deliveries ?? [])
    .filter((d) => d.krId === krId && d.lifecycle === "submitted")
    .slice()
    .sort((a, b) => {
      const at = Date.parse(a.createdAt);
      const bt = Date.parse(b.createdAt);
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return bt - at;
      return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.deliveryId.localeCompare(b.deliveryId);
    });
}

/** Short human-readable evidence target (link URL or workspace-relative artifact path). */
export function krDeliveryTarget(
  delivery: Pick<KrDeliveryDto, "kind" | "targetText" | "targetUrl" | "relPath" | "absPath">,
): string {
  if (delivery.kind === "link") return delivery.targetUrl || delivery.targetText || "（未知链接）";
  return delivery.relPath || delivery.targetText || delivery.absPath || "（未知文件）";
}

/**
 * Why the Owner cannot accept this submitted delivery right now (null = acceptable).
 * Mirrors the engine gates: submitted lifecycle, valid evidence, KR in pending_acceptance.
 */
export function krDeliveryAcceptBlock(
  delivery: Pick<KrDeliveryDto, "lifecycle" | "validationStatus">,
  krLifecycle: string | null | undefined,
): string | null {
  if (delivery.lifecycle !== "submitted") return "该交付不在待验收状态";
  if (delivery.validationStatus !== "valid") return "该交付证据校验未通过（invalid），请提交者重新交付后再验收";
  if (krLifecycle !== "pending_acceptance") return "关键成果当前不在待验收状态，暂不可验收";
  return null;
}

/** Whether the Owner may retire (delete) this KR from the inline list. */
export function krCanRetire(lifecycle: string | null | undefined): boolean {
  return lifecycle !== "retired";
}
