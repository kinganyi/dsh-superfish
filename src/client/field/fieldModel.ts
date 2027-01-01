/**
 * Pure mapping / display helpers for 「现场」 (`src/client/field/fieldModel.ts`).
 *
 * No React, no network, no sandbox fixtures: every label here is derived from real
 * backend values or is static UI copy. Kept pure so the unit tests can lock the
 * honest semantics (queued ≠ delivered, accepted = real accept version, etc.).
 */
import type {
  FieldProject,
  FieldSceneTabId,
  N1OutcomeItem,
  N1OutcomeStatus,
  N1OutcomeVersion,
  N1PushReceipt,
  N1SessionBinding,
  W3ArtifactAnchor,
  W3OutcomeVersions,
  ProjectKeyResultDto,
  LibraryItem,
} from "./types.ts";

/** The four original in-space lens names — frozen by contract 08 Q1 (owner decision). */
export const FIELD_SCENE_TABS: readonly { readonly id: FieldSceneTabId; readonly label: string }[] = [
  { id: "active", label: "正在推进" },
  { id: "works", label: "全部作品" },
  { id: "files", label: "项目资料" },
  { id: "settings", label: "项目设置" },
];

export const FIELD_SCENE_TAB_LABELS: Readonly<Record<FieldSceneTabId, string>> = Object.freeze({
  active: "正在推进",
  works: "全部作品",
  files: "项目资料",
  settings: "项目设置",
});

export function sceneTabLabel(id: FieldSceneTabId): string {
  return FIELD_SCENE_TAB_LABELS[id];
}

export function outcomeStatusLabel(status: N1OutcomeStatus): string {
  switch (status) {
    case "pending":
      return "待开工";
    case "running":
      return "伙伴在做";
    case "review":
      return "待你审片";
    case "blocked":
      return "遇到阻碍";
    case "done":
      return "已收下";
  }
}

export function outcomeStatusTone(status: N1OutcomeStatus): "blue" | "gold" | "coral" | "emerald" | "violet" {
  switch (status) {
    case "pending":
      return "blue";
    case "running":
      return "violet";
    case "review":
      return "gold";
    case "blocked":
      return "coral";
    case "done":
      return "emerald";
  }
}

/** Real accepted version id of an outcome: N1 accept events first, W3 catalog as corroboration. */
export function acceptedVersionIdOf(
  outcome: Pick<N1OutcomeItem, "events" | "status"> | null | undefined,
  w3?: Pick<W3OutcomeVersions, "acceptedVersionId"> | null,
): string | null {
  if (outcome) {
    const accepts = outcome.events.filter((e) => e.kind === "accept" && typeof e.deliveryId === "string" && e.deliveryId);
    const last = accepts[accepts.length - 1];
    if (last?.deliveryId) return last.deliveryId;
  }
  if (w3 && typeof w3.acceptedVersionId === "string" && w3.acceptedVersionId) return w3.acceptedVersionId;
  return null;
}

/** Default outcome focus: the first one waiting for your review, otherwise the first real row. */
export function defaultOutcomeId(outcomes: readonly N1OutcomeItem[]): string | null {
  const review = outcomes.find((o) => o.status === "review");
  if (review) return review.id;
  return outcomes[0]?.id ?? null;
}

/** Default version of an outcome: the accepted one, otherwise the newest delivered row. */
export function defaultVersionId(outcome: N1OutcomeItem, w3?: W3OutcomeVersions | null): string | null {
  const accepted = acceptedVersionIdOf(outcome, w3 ?? null);
  if (accepted && outcome.versions.some((v) => v.id === accepted)) return accepted;
  return outcome.versions[outcome.versions.length - 1]?.id ?? null;
}

/** Resolve the currently shown version id (explicit selection wins when it still exists). */
export function resolveSelectedVersionId(
  outcome: N1OutcomeItem,
  selected: string | undefined | null,
  w3?: W3OutcomeVersions | null,
): string | null {
  if (selected && outcome.versions.some((v) => v.id === selected)) return selected;
  return defaultVersionId(outcome, w3 ?? null);
}

export function findW3Outcome(
  artifacts: readonly W3OutcomeVersions[],
  outcomeId: string | null | undefined,
): W3OutcomeVersions | null {
  if (!outcomeId) return null;
  return artifacts.find((a) => a.outcomeId === outcomeId) ?? null;
}

/** Whether the given version is the one already accepted for this outcome. */
export function isVersionAccepted(outcome: N1OutcomeItem, versionId: string | null, w3?: W3OutcomeVersions | null): boolean {
  if (!versionId) return false;
  const accepted = acceptedVersionIdOf(outcome, w3 ?? null);
  return accepted !== null && accepted === versionId && outcome.status === "done";
}

/** 目标进度视图（主口径与副口径分开标注，绝不拼成未标注等式）。 */
export interface SpaceProgress {
  /** 主口径百分比（0..100）；startedFraction 为 null（尚未启动）时为 null，绝不伪造 0%。 */
  readonly pct: number | null;
  /** 副口径真实计数（经典口径为完成叶子数/叶子总数，其余为达成数/总数）。 */
  readonly label: string;
  readonly source: "outcomes" | "keyResults" | "classic";
  /** 主口径的人话标签：已启动工作线加权 / 加权进度（旧后端回退）/ 当前关键成果达成 / 成果定稿。 */
  readonly mainLabel: string;
  /** 副口径说明（与主口径分开标注）。 */
  readonly detail: string;
  /** 正文横排一行摘要（主口径 + 副口径，各自带标签）。 */
  readonly summary: string;
  /**
   * 未启动线单列说明（「未启动 N 条」，仅 N > 0 时提供；0 条时不渲染，绝不出现「未启动 0 条」）。
   * 不计入主分母；无该数据、为 0、负数或非有限数时为 undefined。
   */
  readonly unstartedLabel?: string;
}

/**
 * 当前关键成果：只认后端已认可的有效生命周期（active / pending_acceptance / achieved / rework）。
 * retired、legacy_unreviewed 与尚未获 owner 认可的 proposed 提案都不算当前——分子与分母都不得计入。
 * （真实 SQL：当前行只来自 sf_project_key_results，proposed 提案在其独立的 sf_kr_proposals 表；
 *  后端批准后才写入 sf_project_key_results。此处再按生命周期正向白名单兜底，防异常投影混入。）
 */
export function isCurrentKeyResult(kr: Pick<ProjectKeyResultDto, "lifecycle">): boolean {
  switch (kr.lifecycle as string) {
    case "active":
    case "pending_acceptance":
    case "achieved":
    case "rework":
      return true;
    default:
      return false;
  }
}

export function isRetiredKeyResult(kr: Pick<ProjectKeyResultDto, "lifecycle">): boolean {
  return kr.lifecycle === "retired";
}

export function isLegacyKeyResult(kr: Pick<ProjectKeyResultDto, "lifecycle">): boolean {
  return kr.lifecycle === "legacy_unreviewed";
}

export interface KeyResultBuckets {
  readonly current: ProjectKeyResultDto[];
  readonly retired: ProjectKeyResultDto[];
  readonly legacy: ProjectKeyResultDto[];
}

/** 把后端返回的全量关键成果按展示语义分桶：当前 / 已退役 / 历史未评审。 */
export function splitKeyResults(keyResults: readonly ProjectKeyResultDto[]): KeyResultBuckets {
  const current: ProjectKeyResultDto[] = [];
  const retired: ProjectKeyResultDto[] = [];
  const legacy: ProjectKeyResultDto[] = [];
  for (const kr of keyResults) {
    if (isRetiredKeyResult(kr)) retired.push(kr);
    else if (isLegacyKeyResult(kr)) legacy.push(kr);
    else if (isCurrentKeyResult(kr)) current.push(kr);
  }
  return { current, retired, legacy };
}

/**
 * 目标标题只取目标文档首个非空行（去 Markdown 标记）；无目标文档时退回项目名或中性标题，
 * 永不取任何关键成果标题（退役 KR 标题曾错当目标标题展示）。
 */
export function deriveGoalTitle(
  detail: { readonly goalContent?: string | null } | null | undefined,
  projectName?: string | null,
): string {
  const raw = typeof detail?.goalContent === "string" ? detail.goalContent : "";
  const first = raw.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  const cleaned = first
    .replace(/^#{1,6}\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\*\*|__/g, "")
    .trim();
  if (cleaned) return cleaned;
  const name = typeof projectName === "string" ? projectName.trim() : "";
  return name || "项目总进度";
}

/**
 * 旧展示层兼容辅助：mergeProjects 早期只保留旧 5 字段，曾用本函数从原始 classic progress 补回
 * startedFraction/unstartedCount。现在 mergeProjects 已原值透传，FieldReviewLens 不再调用本函数；
 * 仅保留纯函数供旧调用/回归使用：props 已显式携带 startedFraction 时不覆盖；
 * raw 带 startedFraction（含 null）时整组采用 raw 快照，避免主口径与叶子数跨快照混搭。
 */
export function enrichProgressWithClassicRaw(
  base: FieldProject["progress"],
  raw: FieldProject["progress"] | null | undefined,
): FieldProject["progress"] {
  if (!raw) return base;
  if (base && base.startedFraction !== undefined) return base;
  if (raw.startedFraction !== undefined) {
    return { ...raw };
  }
  return base ?? { ...raw };
}

/** Outcome-level progress derived strictly from real data; null when there is none. */
export function deriveSpaceProgress(
  project: FieldProject | null,
  outcomes: readonly N1OutcomeItem[],
  keyResults: readonly ProjectKeyResultDto[],
): SpaceProgress | null {
  const cp = project?.progress ?? null;
  const hasStartedField = Boolean(cp) && cp!.startedFraction !== undefined;
  const hasLegacyClassic = Boolean(cp) && typeof cp!.fraction === "number" && cp!.totalLeaves > 0;
  if (cp && (hasStartedField || hasLegacyClassic)) {
    const label = `${cp.doneLeaves}/${cp.totalLeaves} 项`;
    // 0 条未启动不是需要单列的信息：只有确有未启动线（向下取整后 > 0）才显示「未启动 N 条」。
    const unstartedCount =
      typeof cp.unstartedCount === "number" && Number.isFinite(cp.unstartedCount) && cp.unstartedCount > 0
        ? Math.floor(cp.unstartedCount)
        : 0;
    const unstartedLabel = unstartedCount > 0 ? `未启动 ${unstartedCount} 条` : undefined;
    const unstartedProp = unstartedLabel !== undefined ? { unstartedLabel } : {};
    if (cp.startedFraction === null) {
      return {
        pct: null,
        label,
        source: "classic",
        mainLabel: "已启动工作线加权：尚未启动",
        detail: `副口径附注：已标记完成叶子 ${label}（主口径尚无已启动线，如实显示尚未启动）`,
        summary: "已启动工作线加权 · 尚未启动",
        ...unstartedProp,
      };
    }
    if (typeof cp.startedFraction === "number" && Number.isFinite(cp.startedFraction)) {
      const f = Math.max(0, Math.min(1, cp.startedFraction));
      const pct = Math.round(f * 100);
      const mainLabel = `已启动工作线加权 ${pct}%`;
      return {
        pct,
        label,
        source: "classic",
        mainLabel,
        detail: `副口径附注：已标记完成叶子 ${label}（完成叶子仅作附注；未启动线单列展示，不计入主分母）`,
        summary: `${mainLabel} · 完成叶子 ${label}`,
        ...unstartedProp,
      };
    }
    // startedFraction 缺失（旧后端 undefined）：回退原 fraction 加权口径，detail 如实标注含未启动线。
    const f = Math.max(0, Math.min(1, cp.fraction as number));
    const pct = Math.round(f * 100);
    return {
      pct,
      label,
      source: "classic",
      mainLabel: `加权进度 ${pct}%`,
      detail: `已标记完成叶子 ${label}（progress=1，仅作副口径；主口径按分组权重加权，含未启动线计入分母）`,
      summary: `加权进度 ${pct}% · 完成叶子 ${label}`,
    };
  }
  // fallback 的分子与分母只来自同一个 currentKrs 集合：retired / legacy_unreviewed / proposed 绝不进入。
  const currentKrs = keyResults.filter(isCurrentKeyResult);
  if (currentKrs.length > 0) {
    const achieved = currentKrs.filter((kr) => kr.lifecycle === "achieved").length;
    const pct = Math.round((achieved / currentKrs.length) * 100);
    const label = `${achieved}/${currentKrs.length} 项`;
    return {
      pct,
      label,
      source: "keyResults",
      mainLabel: `当前关键成果达成 ${label}`,
      detail: "按当前关键成果达成数统计（不含已退役与历史未评审）",
      summary: `当前关键成果达成 ${label} · ${pct}%`,
    };
  }
  if (outcomes.length > 0) {
    const done = outcomes.filter((o) => o.status === "done").length;
    const pct = Math.round((done / outcomes.length) * 100);
    const label = `${done}/${outcomes.length} 件`;
    return {
      pct,
      label,
      source: "outcomes",
      mainLabel: `成果定稿 ${label}`,
      detail: "按本现场成果定稿数统计",
      summary: `成果定稿 ${label} · ${pct}%`,
    };
  }
  return null;
}

export function roleKeyLabel(role: N1SessionBinding["roleKey"]): string {
  if (role === "pm") return "项目经理";
  if (role === "leader") return "负责人";
  return "执行成员";
}

/**
 * A bound session that DSH has archived is still a real binding (后端 status='archived'，
 * 或新契约的可选 hostArchived=true)：显示为「已归档 · 历史绑定」，但不计入活跃成员、
 * 不进入项目经理兜底/投递候选，仍允许在项目会话里解除关联。
 */
export function isArchivedSession(
  session: Pick<N1SessionBinding, "status"> & { readonly hostArchived?: boolean | null },
): boolean {
  return session.status === "archived" || session.hostArchived === true;
}

export interface SessionBuckets {
  readonly active: N1SessionBinding[];
  readonly archived: N1SessionBinding[];
}

export function splitSessions(sessions: readonly N1SessionBinding[]): SessionBuckets {
  const active: N1SessionBinding[] = [];
  const archived: N1SessionBinding[] = [];
  for (const session of sessions) {
    const extended = session as N1SessionBinding & { readonly hostArchived?: boolean | null };
    if (isArchivedSession(extended)) archived.push(session);
    else active.push(session);
  }
  return { active, archived };
}

export const ROLE_OPTIONS: readonly { readonly key: "pm" | "leader" | "worker"; readonly label: string }[] = [
  { key: "pm", label: "项目经理" },
  { key: "leader", label: "负责人" },
  { key: "worker", label: "执行成员" },
];

export function eventLabel(event: N1OutcomeItem["events"][number]): string {
  switch (event.kind) {
    case "requirement":
      return "你提出的需求";
    case "ask":
      return event.isRevision === false ? "你的追问" : "你的修改想法";
    case "delivery":
      return "伙伴交了新版";
    case "progress":
      return "进展更新";
    case "nudge":
      return "催办提醒";
    case "blocked":
      return "遇到阻碍";
    case "accept":
      return "已收下定稿";
    case "pm_sort":
      return "版本整理";
    default:
      return "过程记录";
  }
}

/** Honest per-session receipt lines for `POST /n1/outcomes/:id/ask`. */
export function askReceiptLabel(status: "running" | "queued_unconfirmed" | "queued" | "failed"): string {
  switch (status) {
    case "running":
      return "已送达，伙伴正在处理";
    case "queued_unconfirmed":
    case "queued":
      return "已进入投递队列，等待会话确认接手";
    case "failed":
      return "未投递成功";
  }
}

export interface AskReceiptLine {
  readonly sessionLabel: string;
  readonly status: "running" | "queued_unconfirmed" | "failed" | "other";
  readonly statusLabel: string;
  readonly message: string;
}

/**
 * Build honest receipt lines from a real push receipt. `running` is the only state that
 * may say 「已送达」; queued stays queued; failed shows the backend message.
 */
export function buildAskReceiptLines(
  receipt: N1PushReceipt,
  sessions: readonly N1SessionBinding[],
): readonly AskReceiptLine[] {
  const sessionLabel = (uid: string): string => {
    const s = sessions.find((x) => x.sessionUid === uid);
    return s ? [s.botName, s.name].filter(Boolean).join(" · ") || uid : uid;
  };
  return (receipt.perSession ?? []).map((row) => {
    const raw = row.status as string;
    const status: AskReceiptLine["status"] =
      raw === "running" ? "running" : raw === "failed" ? "failed" : raw === "queued_unconfirmed" || raw === "queued" ? "queued_unconfirmed" : "other";
    const statusLabel =
      status === "other" ? "状态未确认" : askReceiptLabel(status);
    return {
      sessionLabel: sessionLabel(row.sessionUid),
      status,
      statusLabel,
      message: typeof row.message === "string" ? row.message : "",
    };
  });
}

// ── Artifact annotation anchors (validated ranges per backend contract) ────────

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/** Clamp a normalized rect into `0..1` with `x + w <= 1` and `y + h <= 1` (float-safe). */
export function clampRectAnchor(input: { x: number; y: number; w: number; h: number }): Extract<W3ArtifactAnchor, { kind: "rect" }> {
  // Keep at least 0.0001 room for w/h so x + w and y + h can never exceed 1 after rounding.
  const x = round4(Math.max(0, Math.min(1 - 0.0001, Number.isFinite(input.x) ? input.x : 0)));
  const y = round4(Math.max(0, Math.min(1 - 0.0001, Number.isFinite(input.y) ? input.y : 0)));
  const wRaw = Math.max(0.0001, Math.min(1 - x, Number.isFinite(input.w) ? input.w : 0.0001));
  const hRaw = Math.max(0.0001, Math.min(1 - y, Number.isFinite(input.h) ? input.h : 0.0001));
  const w = Math.max(0.0001, Math.min(round4(wRaw), round4(1 - x)));
  const h = Math.max(0.0001, Math.min(round4(hRaw), round4(1 - y)));
  return { kind: "rect", x, y, w, h };
}

/** Clamp an audio/video time anchor: 0 ≤ seconds ≤ duration, floored to 2 decimals so it can never exceed duration. */
export function clampTimeAnchor(seconds: number, durationSeconds?: number | null): Extract<W3ArtifactAnchor, { kind: "time" }> {
  const dur = typeof durationSeconds === "number" && Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : null;
  const raw = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const clamped = dur === null ? raw : Math.max(0, Math.min(dur, raw));
  // Floor (never round up) to 2 decimals; a decoder duration slightly below the snapshot metadata
  // duration must not push the anchor past the backend's strict `seconds <= durationSeconds` check.
  const floored = Math.floor(clamped * 100 + 1e-9) / 100;
  const safe = dur === null ? floored : Math.min(floored, dur);
  return { kind: "time", seconds: Math.max(0, safe) };
}

/** Clamp a text/range anchor against the snapshot byte length. */
export function clampTextAnchor(start: number, end: number, sizeBytes: number): { kind: "text"; start: number; end: number } {
  const size = Math.max(0, Math.floor(sizeBytes));
  const s = Math.max(0, Math.min(size, Math.floor(start)));
  const e = Math.max(s, Math.min(size, Math.floor(end)));
  return { kind: "text", start: s, end: e };
}

/** Human description of an annotation anchor for display. */
export function anchorText(anchor: W3ArtifactAnchor | null | undefined): string {
  if (!anchor) return "整条记录";
  switch (anchor.kind) {
    case "rect":
      return `画面框选（${Math.round(anchor.x * 100)}%, ${Math.round(anchor.y * 100)}%，${Math.round(anchor.w * 100)}%×${Math.round(anchor.h * 100)}%）`;
    case "time":
      return anchor.endSeconds !== undefined && anchor.endSeconds !== null
        ? `时间点 ${formatSeconds(anchor.seconds)}–${formatSeconds(anchor.endSeconds)}`
        : `时间点 ${formatSeconds(anchor.seconds)}`;
    case "text":
    case "range":
      return `文字区间 ${anchor.start}–${anchor.end}`;
    case "point":
      return `画面位置（${Math.round(anchor.x * 100)}%, ${Math.round(anchor.y * 100)}%）`;
    case "table_cell":
      return `表格 ${anchor.sheet} · ${anchor.cell}`;
    case "page":
      return `第 ${anchor.page} 页`;
    default:
      return "整条记录";
  }
}

export function formatSeconds(total: number): string {
  const safe = Number.isFinite(total) ? Math.max(0, total) : 0;
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "时间未记录";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "未定日期";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    return iso;
  }
}

export function formatClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function krLifecycleLabel(lifecycle: ProjectKeyResultDto["lifecycle"] | string): string {
  switch (lifecycle) {
    case "legacy_unreviewed":
      return "历史目标未评审";
    case "active":
      return "进行中";
    case "pending_acceptance":
      return "待验收";
    case "achieved":
      return "已达成";
    case "rework":
      return "退回再改";
    case "retired":
      return "已退役";
    default:
      return String(lifecycle);
  }
}

export function libraryKindLabel(kind: string): string {
  switch (kind) {
    case "credential":
      return "凭据";
    case "machine":
      return "主机";
    case "workspace":
      return "工作区";
    case "dependency":
      return "依赖";
    case "document":
      return "文档";
    case "artifact":
      return "成果文件";
    case "service":
      return "服务";
    case "note":
      return "便签";
    default:
      return String(kind);
  }
}

export function libraryStateLabel(state: LibraryItem["state"]): string {
  switch (state) {
    case "active":
      return "使用中";
    case "pending":
      return "待确认收录";
    case "ignored":
      return "已忽略";
    case "archived":
      return "已归档";
  }
}

export function refStateLabel(refState: LibraryItem["refState"]): string {
  switch (refState) {
    case "current":
      return "来源内容一致";
    case "changed":
      return "来源已有更新";
    case "missing":
      return "来源已缺失";
    default:
      return "未核对";
  }
}

/** Read/write the last visited space key (Q4) safely across embedded webviews. */
export function readLastSpaceKey(): string | null {
  try {
    const value = window.sessionStorage.getItem("sf.field.lastSpaceKey");
    return value && value.trim() ? value : null;
  } catch {
    return null;
  }
}

export function writeLastSpaceKey(key: string): void {
  try {
    window.sessionStorage.setItem("sf.field.lastSpaceKey", key);
  } catch {
    // Storage may be unavailable in private/embedded contexts; the in-memory state still works.
  }
}

/** Version label shown on filmstrip chips: the backend `versionLabel` (e.g. 「第 2 版」) verbatim; only empty falls back to V1/V2. */
export function versionChipLabel(version: N1OutcomeVersion, index: number): string {
  const label = typeof version.versionLabel === "string" ? version.versionLabel.trim() : "";
  if (label) return label;
  return `V${index + 1}`;
}

export function versionKindLabel(kind: N1OutcomeVersion["kind"]): string {
  switch (kind) {
    case "image":
      return "图片";
    case "video":
      return "视频";
    case "audio":
      return "音频";
    case "text":
      return "文稿";
    case "link":
      return "链接";
    case "file":
      return "文件";
    default:
      return String(kind);
  }
}

/** Cache key for one artifact view (projectId + deliveryId). */
export function artifactKey(projectId: string, deliveryId: string): string {
  return `${projectId}:${deliveryId}`;
}

/** Session display label used across the field page. */
export function sessionDisplayName(s: { botName?: string | null; name?: string | null }): string {
  const value = [s.botName, s.name].filter((x): x is string => typeof x === "string" && x.trim() !== "").join(" · ");
  return value || "未命名会话";
}

/** Whether an outcome has any real delivered version. */
export function hasVersions(outcome: N1OutcomeItem | null | undefined): boolean {
  return Boolean(outcome && outcome.versions.length > 0);
}

/**
 * Real backend outcome requirement event text is `${name}：${spec}` optionally followed by
 * `\n` + honestSummary (n1-outcome-store.ts recordReceipt). Extract only that receipt summary
 * so the UI never echoes the full requirement/spec again as a 「投递回执」.
 */
export function extractReceiptSummary(eventText: string | null | undefined): string {
  if (typeof eventText !== "string") return "";
  const idx = eventText.lastIndexOf("\n");
  if (idx < 0) return "";
  return eventText.slice(idx + 1).trim();
}
