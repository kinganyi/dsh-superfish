/**
 * v3.1 Key Result lifecycle presentation helpers shared by the project overview
 * (`ProjectsPage`) and its inline Owner governance actions. The old standalone
 * KR panel is no longer mounted; live Owner actions live on `ProjectsPage`.
 *
 * Lifecycle is the ONLY authoritative progress vocabulary. Legacy
 * `status` / `progressPct` columns are read-only compatibility data and must
 * never be rendered as real progress.
 */
import type { KrDeliveryKindDto, KrLifecycleDto } from "../../api.ts";

export type KrBadgeTone = "neutral" | "accent" | "ok" | "warn" | "danger";

export interface KrLifecycleMeta {
  readonly label: string;
  readonly tone: KrBadgeTone;
  readonly hint: string;
}

export const KR_LIFECYCLE_META: Readonly<Record<KrLifecycleDto, KrLifecycleMeta>> = {
  legacy_unreviewed: {
    label: "AI 创建 · 待您补审",
    tone: "warn",
    hint: "旧版 KR 尚未经 Owner 补审认可，不计达成，也不计正式进度",
  },
  active: { label: "待交付", tone: "accent", hint: "Owner 已认可 KR 定义，等待提交交付证据" },
  pending_acceptance: { label: "待验收", tone: "warn", hint: "已有待验收交付证据，等待 Owner 验收" },
  achieved: { label: "已达成", tone: "ok", hint: "Owner 验收通过（仅 Owner 验收才可达成）" },
  rework: { label: "需返工", tone: "danger", hint: "交付证据被 Owner 退回，需返工后重新提交" },
  retired: { label: "已退役", tone: "neutral", hint: "已软退役，保留历史与证据，不计正式达成" },
};

export const KR_FORMAL_LIFECYCLES: readonly KrLifecycleDto[] = [
  "active",
  "pending_acceptance",
  "rework",
  "achieved",
  "retired",
];

/**
 * Display-only vocabulary for the project page's live key-result list and its
 * formal/achieved counts. Retired (Owner-deleted) KRs remain in storage, audit,
 * history and API responses, but never render as current results or inflate
 * `formal` / `achieved` (see `formalKrCounts`).
 */
export const KR_VISIBLE_FORMAL_LIFECYCLES: readonly KrLifecycleDto[] = [
  "active",
  "pending_acceptance",
  "rework",
  "achieved",
];

export function isVisibleKr(kr: { readonly lifecycle?: string | null }): boolean {
  return KR_VISIBLE_FORMAL_LIFECYCLES.includes((kr.lifecycle ?? "") as KrLifecycleDto);
}

/** Current (non-legacy, non-retired) formal KRs rendered on the project page. */
export function visibleFormalKrs<T extends { readonly lifecycle?: string | null }>(krs: readonly T[]): T[] {
  return krs.filter(isVisibleKr);
}

/** Mirrors the storage `reopenKrRow` allow-list (Owner-only reopen back to active). */
export const KR_REOPENABLE_LIFECYCLES: readonly KrLifecycleDto[] = [
  "pending_acceptance",
  "rework",
  "achieved",
  "retired",
];

export function krCanReopen(lifecycle: string | null | undefined): boolean {
  return KR_REOPENABLE_LIFECYCLES.includes((lifecycle ?? "") as KrLifecycleDto);
}

/**
 * Mirrors `updateKrDefinition`: achieved KRs are frozen until reopened
 * (KR_ACHIEVED_REOPEN_REQUIRED), retired KRs stay immutable history. The panel must not
 * offer "编辑定义" for either lifecycle.
 */
export const KR_EDIT_LOCKED_LIFECYCLES: readonly KrLifecycleDto[] = ["achieved", "retired"];

export function krCanEditDefinition(lifecycle: string | null | undefined): boolean {
  return !KR_EDIT_LOCKED_LIFECYCLES.includes((lifecycle ?? "") as KrLifecycleDto);
}

export function krLifecycleMeta(lifecycle: string | null | undefined): KrLifecycleMeta {
  const key = (lifecycle ?? "legacy_unreviewed") as KrLifecycleDto;
  return KR_LIFECYCLE_META[key] ?? { label: lifecycle ?? "未知状态", tone: "neutral", hint: "" };
}

export const KR_KIND_LABEL: Readonly<Record<KrDeliveryKindDto, string>> = {
  link: "链接",
  path: "成果区文件",
};

export const KR_KIND_HINT: Readonly<Record<KrDeliveryKindDto, string>> = {
  link: "仅接受 http/https URL（不抓取链接内容，由 Owner 人工审阅）",
  path: "可使用本项目各会话自身工作区内的真实文件，或 Owner 额外配置的成果区目录内文件（相对路径或成果区内绝对路径）；只校验引用并记录 SHA-256，不复制文件",
};

export const KR_DELIVERY_LIFECYCLE_LABEL: Readonly<Record<string, string>> = {
  submitted: "待验收",
  accepted: "已验收",
  rejected: "已拒绝",
  superseded: "已替代",
  withdrawn: "已撤回",
};

export function krDeliveryLifecycleTone(lifecycle: string): KrBadgeTone {
  if (lifecycle === "accepted") return "ok";
  if (lifecycle === "submitted") return "warn";
  if (lifecycle === "rejected") return "danger";
  return "neutral";
}

export function krKindLabel(kind: string | null | undefined): string {
  if (kind === "link") return KR_KIND_LABEL.link;
  if (kind === "path") return KR_KIND_LABEL.path;
  return kind ?? "未知证据";
}

export function krProposalKindLabel(kind: string): string {
  if (kind === "create") return "新建 KR";
  if (kind === "revise") return "修订 KR";
  if (kind === "adopt_legacy") return "旧 KR 补审";
  return kind;
}

export function krProposalStatusLabel(status: string): string {
  if (status === "proposed") return "待你认可";
  if (status === "approved") return "已认可";
  if (status === "rejected") return "已拒绝";
  if (status === "superseded") return "已被新提案替代";
  if (status === "withdrawn") return "已撤回";
  return status;
}

export function krProposedByLabel(kind: string | null | undefined, id: string | null | undefined): string {
  const who = id && id.trim() ? id : "未知";
  if (kind === "bot") return `BOT 提议 · ${who}`;
  if (kind === "panel") return `面板记录 · ${who}`;
  if (kind === "human") return `人工作为 · ${who}`;
  return who;
}

export function krRequiredKindsLabel(kinds: readonly string[] | undefined | null): string {
  const list = (kinds ?? []).map((k) => `${krKindLabel(k)}（${k}）`);
  return list.length > 0 ? list.join(" + ") : "未声明";
}

export function formatKrBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatKrTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

/** ISO instant → value for `<input type="datetime-local">` (local time, minute precision). */
export function krIsoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `<input type="datetime-local">` value → ISO instant (null when empty / unparseable). */
export function krLocalInputToIso(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Extract a human-readable failure reason from the stored `validation` JSON record. */
export function krValidationReason(validation: Record<string, unknown> | null | undefined): string {
  if (!validation || typeof validation !== "object") return "";
  for (const key of ["message", "reason", "error", "detail", "cause"]) {
    const v = validation[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  const code = validation.code;
  return typeof code === "string" ? code : "";
}

export function krValidationCode(validation: Record<string, unknown> | null | undefined): string {
  if (!validation || typeof validation !== "object") return "";
  const code = validation.code;
  return typeof code === "string" ? code : "";
}

/** Latest delivery for a KR (rows may arrive unsorted; newest createdAt wins, tie → last id). */
export function latestKrDelivery<T extends { readonly krId: string; readonly createdAt: string; readonly deliveryId: string }>(
  deliveries: readonly T[] | undefined,
  krId: string,
): T | null {
  let best: T | null = null;
  for (const d of deliveries ?? []) {
    if (d.krId !== krId) continue;
    if (!best) {
      best = d;
      continue;
    }
    const a = Date.parse(d.createdAt);
    const b = Date.parse(best.createdAt);
    if (Number.isFinite(a) && Number.isFinite(b) ? a > b || (a === b && d.deliveryId > best.deliveryId) : d.createdAt > best.createdAt) {
      best = d;
    }
  }
  return best;
}

/**
 * Counts shown on the project page. `formal` / `achieved` include only visible
 * formal KRs (`KR_VISIBLE_FORMAL_LIFECYCLES`): Owner-deleted `retired` rows are
 * excluded from live totals and only kept in the separate `retired` bucket.
 * `legacy_unreviewed` rows still count in `legacy` only.
 */
export function formalKrCounts(krs: ReadonlyArray<{ readonly lifecycle?: string | null }>): {
  readonly formal: number;
  readonly legacy: number;
  readonly achieved: number;
  readonly pendingAcceptance: number;
  readonly rework: number;
  readonly active: number;
  readonly retired: number;
} {
  let formal = 0;
  let legacy = 0;
  let achieved = 0;
  let pendingAcceptance = 0;
  let rework = 0;
  let active = 0;
  let retired = 0;
  for (const kr of krs) {
    const lc = kr.lifecycle;
    if (lc === "legacy_unreviewed") {
      legacy += 1;
      continue;
    }
    if (lc === "retired") {
      retired += 1;
      continue;
    }
    if (!isVisibleKr(kr)) continue;
    formal += 1;
    if (lc === "achieved") achieved += 1;
    else if (lc === "pending_acceptance") pendingAcceptance += 1;
    else if (lc === "rework") rework += 1;
    else if (lc === "active") active += 1;
  }
  return { formal, legacy, achieved, pendingAcceptance, rework, active, retired };
}
