/**
 * LEGACY / NOT MOUNTED — retained only for history and `verify-m4.mjs` static
 * safety assertions. The live Owner actions are inline on `ProjectsPage`; the
 * only drawer tab in this area is「成果区目录」(`ArtifactRootsPanel`). This
 * file's old "must bind an artifacts root first" copy is outdated: path
 * evidence now defaults to each project session's own workspace, with Owner
 * artifacts roots as an optional extra. Do not wire this panel back in.
 *
 * KrGovernancePanel — Owner-only v3.1 Key Result (KR) governance panel.
 *
 * Self-contained client component for the ProjectManageDrawer「关键成果」tab.
 * Every network mutation goes through the existing `src/client/api.ts` KR
 * functions (no bespoke fetch here); every failure is forwarded to
 * `props.onError`, every success calls `props.onNotice` + `props.onChanged`.
 *
 * Lifecycle (`krView.ts`) is the ONLY progress vocabulary: legacy `status` /
 * `progressPct` are rendered read-only for `legacy_unreviewed` rows only and
 * never count toward formal achievement. `achieved` is produced exclusively
 * by Owner acceptance of delivered evidence (`acceptKrDelivery`).
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  acceptKrDelivery,
  addArtifactRoot,
  adoptLegacyKr,
  approveKrProposal,
  createKr,
  listKrDeliveries,
  nudgeKr,
  rejectKrDelivery,
  rejectKrProposal,
  removeProjectRoot,
  reopenKr,
  retireKr,
  reverifyKrDelivery,
  submitKrDelivery,
  updateKrDefinition,
  withdrawKrDelivery,
  type BotBriefDto,
  type KrDefinitionEditsDto,
  type KrDefinitionInputDto,
  type KrDeliveryDto,
  type KrDeliveryKindDto,
  type KrLifecycleDto,
  type KrNudgeResultDto,
  type KrProposalDto,
  type ProjectDetailDto,
  type ProjectKeyResultDto,
  type ProjectRootDto,
  type StreamDto,
} from "../../api.ts";
import { BusyLabel } from "../../components/BusyLabel.tsx";
import { Badge } from "../../components/Primitives.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";
import {
  KR_DELIVERY_LIFECYCLE_LABEL,
  KR_FORMAL_LIFECYCLES,
  KR_KIND_HINT,
  formalKrCounts,
  formatKrBytes,
  formatKrTime,
  krDeliveryLifecycleTone,
  krCanEditDefinition,
  krCanReopen,
  krIsoToLocalInput,
  krKindLabel,
  krLifecycleMeta,
  krLocalInputToIso,
  krProposalKindLabel,
  krProposalStatusLabel,
  krProposedByLabel,
  krRequiredKindsLabel,
  krValidationCode,
  krValidationReason,
} from "./krView.ts";

export interface KrGovernancePanelProps {
  readonly projectKey: string;
  readonly detail: ProjectDetailDto;
  readonly bots: readonly BotBriefDto[];
  /** Re-fetch detail / roster / overview after every successful mutation. */
  readonly onChanged: () => Promise<void> | void;
  /** Explicit manual refresh (falls back to onChanged when omitted for older callers). */
  readonly onRefresh?: () => Promise<void> | void;
  readonly onNotice: (message: string) => void;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
}

// ── Module constants / pure helpers ──────────────────────────────────────────

const EMPTY_PROPOSALS: readonly KrProposalDto[] = [];
const EMPTY_DELIVERIES: readonly KrDeliveryDto[] = [];
const EMPTY_ROOTS: readonly ProjectRootDto[] = [];
const EMPTY_STREAMS: readonly StreamDto[] = [];
const EMPTY_BOTS: readonly BotBriefDto[] = [];

/** Display order for formal KR groups: urgent / owner-actionable states first. */
const KR_GROUPS: readonly KrLifecycleDto[] = [
  "rework",
  "pending_acceptance",
  "active",
  "achieved",
  "retired",
];

const FORMAL_LIFECYCLE_SET: ReadonlySet<string> = new Set<string>(KR_FORMAL_LIFECYCLES);

type KrFilter = KrLifecycleDto | "all";
type NormalizedKr = Omit<ProjectKeyResultDto, "lifecycle"> & { readonly lifecycle: KrLifecycleDto };

interface Feedback {
  readonly scope: string;
  readonly tone: "ok" | "warn" | "danger" | "info";
  readonly text: string;
}

interface KrFormState {
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly link: boolean;
  readonly path: boolean;
  readonly streamId: string;
  readonly ownerBotId: string;
  /** Raw `<input type="datetime-local">` value (local time, minute precision). */
  readonly dueAt: string;
}

interface KrFormSource {
  readonly title?: string | null;
  readonly deliverable?: string | null;
  readonly visibleOutcome?: string | null;
  readonly acceptance?: string | null;
  readonly requiredKinds?: readonly string[] | null;
  readonly deliverableSpec?: { readonly requiredKinds?: readonly string[] | null } | null;
  readonly streamId?: string | null;
  readonly ownerBotId?: string | null;
  readonly dueAt?: string | null;
}

interface DeliveryDraft {
  readonly kind: KrDeliveryKindDto;
  readonly target: string;
  readonly note: string;
}

/**
 * Missing / unknown lifecycle values (old rows written before v3.1) fall back
 * to `legacy_unreviewed`: they must never be counted as formal or achieved.
 */
function normalizeKrLifecycle(raw: string | null | undefined): KrLifecycleDto {
  return typeof raw === "string" && FORMAL_LIFECYCLE_SET.has(raw)
    ? (raw as KrLifecycleDto)
    : "legacy_unreviewed";
}

function requiredKindsOf(source: KrFormSource): KrDeliveryKindDto[] {
  const declared = source.requiredKinds && source.requiredKinds.length > 0
    ? source.requiredKinds
    : source.deliverableSpec?.requiredKinds ?? [];
  const out: KrDeliveryKindDto[] = [];
  for (const kind of declared) {
    if ((kind === "link" || kind === "path") && !out.includes(kind)) out.push(kind);
  }
  return out;
}

function formFromSource(source: KrFormSource): KrFormState {
  const kinds = requiredKindsOf(source);
  // An old row without a deliverable spec gets both kinds pre-ticked; the
  // Owner still has to explicitly submit the adoption form (never auto-adopt).
  const link = kinds.length === 0 ? true : kinds.includes("link");
  const path = kinds.length === 0 ? true : kinds.includes("path");
  return {
    title: source.title ?? "",
    deliverable: source.deliverable ?? "",
    visibleOutcome: source.visibleOutcome ?? "",
    acceptance: source.acceptance ?? "",
    link,
    path,
    streamId: source.streamId ?? "",
    ownerBotId: source.ownerBotId ?? "",
    dueAt: krIsoToLocalInput(source.dueAt),
  };
}

function emptyKrForm(): KrFormState {
  return {
    title: "",
    deliverable: "",
    visibleOutcome: "",
    acceptance: "",
    link: true,
    path: true,
    streamId: "",
    ownerBotId: "",
    dueAt: "",
  };
}

function kindsFromForm(form: KrFormState): KrDeliveryKindDto[] {
  const out: KrDeliveryKindDto[] = [];
  if (form.link) out.push("link");
  if (form.path) out.push("path");
  return out;
}

function validateKrForm(form: KrFormState): string | null {
  if (!form.title.trim()) return "请填写 KR 标题。";
  if (!form.deliverable.trim()) return "请填写「要交付什么（deliverable）」。";
  if (!form.visibleOutcome.trim()) return "请填写「最终看到什么（visibleOutcome）」。";
  if (!form.acceptance.trim()) return "请填写「验收标准（acceptance）」。";
  if (kindsFromForm(form).length === 0) return "交付证据要求至少勾选一种：链接（link）或成果区文件（path）。";
  if (form.dueAt.trim() && krLocalInputToIso(form.dueAt) === null) return "截止时间格式无效，请重新选择。";
  return null;
}

function buildKrInput(form: KrFormState): KrDefinitionInputDto | null {
  if (validateKrForm(form)) return null;
  return {
    title: form.title.trim(),
    deliverable: form.deliverable.trim(),
    visibleOutcome: form.visibleOutcome.trim(),
    acceptance: form.acceptance.trim(),
    requiredKinds: kindsFromForm(form),
    streamId: form.streamId.trim() ? form.streamId.trim() : null,
    ownerBotId: form.ownerBotId.trim() ? form.ownerBotId.trim() : null,
    dueAt: krLocalInputToIso(form.dueAt),
  };
}

function buildKrEdits(form: KrFormState, minValidDeliveries?: number): KrDefinitionEditsDto | null {
  const input = buildKrInput(form);
  if (!input) return null;
  const keepSpec = minValidDeliveries !== undefined
    && Number.isFinite(minValidDeliveries)
    && minValidDeliveries > 1;
  return {
    title: input.title,
    deliverable: input.deliverable,
    visibleOutcome: input.visibleOutcome,
    acceptance: input.acceptance,
    requiredKinds: input.requiredKinds,
    ...(keepSpec
      ? {
          deliverableSpec: {
            requiredKinds: input.requiredKinds,
            minValidDeliveries: Math.min(
              Math.max(1, Math.floor(minValidDeliveries as number)),
              input.requiredKinds.length,
            ),
          },
        }
      : {}),
    streamId: input.streamId,
    ownerBotId: input.ownerBotId,
    dueAt: input.dueAt,
  };
}

function defaultDeliveryKind(kr: NormalizedKr): KrDeliveryKindDto {
  const kinds = requiredKindsOf(kr);
  if (kinds.includes("link")) return "link";
  if (kinds.includes("path")) return "path";
  return "link";
}

function legacyStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case "pending":
      return "待开始（旧状态）";
    case "in_progress":
      return "进行中（旧状态）";
    case "at_risk":
      return "有风险（旧状态）";
    case "achieved":
      return "旧版标记已达成（不计正式达成）";
    default:
      return status ? `${status}（旧状态）` : "未记录（旧状态）";
  }
}

function krActorLabel(kind: string | null | undefined, id: string | null | undefined): string {
  const who = id && id.trim() ? id : "未知";
  if (kind === "bot") return `BOT · ${who}`;
  if (kind === "human") return `Owner · ${who}`;
  if (kind === "panel") return `面板 · ${who}`;
  return who;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function omitKey<T>(rec: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next: Record<string, T> = { ...rec };
  delete next[key];
  return next;
}

function nudgeReceiptText(res: KrNudgeResultDto): string {
  if (res.mode === "owner_attention") {
    return res.deliveryStatus === "attention_already_open"
      ? "验收提醒已存在：待你验收队列中已有本条提醒（未重复入队）。"
      : "已将「待你验收」提醒加入你的注意力队列，请尽快验收交付证据。";
  }
  const who = res.recipient ? (res.recipient.botName || res.recipient.botId) : "未找到收件人";
  const role = res.recipient
    ? res.recipient.source === "owner_bot"
      ? "KR 负责人"
      : res.recipient.source === "stream_leader"
        ? "工作线负责人"
        : "项目经理"
    : "";
  const delivery = res.deliveryStatus === "pending"
    ? "已写入推进组并等待投递"
    : `投递状态：${res.deliveryStatus}`;
  return `已催办 ${who}${role ? `（${role}）` : ""}：${delivery}${res.lastError ? `；投递提示：${res.lastError}` : ""}。仅发送提醒，不代表已读或已达成。`;
}

function FeedbackNote(props: { readonly feedback: Feedback | null; readonly scope: string }): ReactNode {
  const fb = props.feedback;
  if (!fb || fb.scope !== props.scope) return null;
  return (
    <div
      className="sf-kr-alert"
      data-tone={fb.tone}
      role={fb.tone === "danger" ? "alert" : "status"}
    >
      {fb.text}
    </div>
  );
}

/**
 * Shared definition form for: proposal「编辑后采纳」, KR「编辑定义」,
 * legacy「补审并认可」and Owner「新建 KR」.
 * Parent remounts it (conditional render) to load a fresh `initial` snapshot.
 */
function KrDefinitionForm(props: {
  readonly initial: KrFormState;
  readonly streams: readonly StreamDto[];
  readonly bots: readonly BotBriefDto[];
  readonly submitLabel: string;
  readonly busyLabel: string;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onSubmit: (form: KrFormState) => void;
  readonly onCancel: () => void;
}): ReactNode {
  const [form, setForm] = useState<KrFormState>(props.initial);
  const [localError, setLocalError] = useState<string | null>(null);

  const patch = <K extends keyof KrFormState>(key: K, value: KrFormState[K]): void => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const submit = (): void => {
    if (props.pending || props.disabled) return;
    const problem = validateKrForm(form);
    if (problem) {
      setLocalError(problem);
      return;
    }
    setLocalError(null);
    props.onSubmit(form);
  };

  const currentStreamKnown = !form.streamId || props.streams.some((s) => s.streamId === form.streamId);
  const currentBotKnown = !form.ownerBotId || props.bots.some((b) => b.botId === form.ownerBotId);

  return (
    <form
      className="sf-kr-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label className="sf-kr-field">
        <span className="sf-kr-label">
          标题<span className="sf-kr-req" aria-hidden="true"> *</span>
        </span>
        <input
          className="sf-input"
          value={form.title}
          placeholder="成果标题（可验证的交付结果）"
          disabled={props.disabled}
          onChange={(e) => patch("title", e.target.value)}
        />
      </label>
      <label className="sf-kr-field">
        <span className="sf-kr-label">
          要交付什么（deliverable）<span className="sf-kr-req" aria-hidden="true"> *</span>
        </span>
        <textarea
          className="sf-textarea"
          rows={2}
          value={form.deliverable}
          placeholder="明确的可交付物：文件、链接、产物…"
          disabled={props.disabled}
          onChange={(e) => patch("deliverable", e.target.value)}
        />
      </label>
      <label className="sf-kr-field">
        <span className="sf-kr-label">
          最终看到什么（visibleOutcome）<span className="sf-kr-req" aria-hidden="true"> *</span>
        </span>
        <textarea
          className="sf-textarea"
          rows={2}
          value={form.visibleOutcome}
          placeholder="最终呈现在人眼前的可见结果…"
          disabled={props.disabled}
          onChange={(e) => patch("visibleOutcome", e.target.value)}
        />
      </label>
      <label className="sf-kr-field">
        <span className="sf-kr-label">
          验收标准（acceptance）<span className="sf-kr-req" aria-hidden="true"> *</span>
        </span>
        <textarea
          className="sf-textarea"
          rows={2}
          value={form.acceptance}
          placeholder="Owner 验收时逐条核对的判据…"
          disabled={props.disabled}
          onChange={(e) => patch("acceptance", e.target.value)}
        />
      </label>
      <fieldset className="sf-kr-fieldset">
        <legend className="sf-kr-label">
          交付证据要求（requiredKinds）<span className="sf-kr-req" aria-hidden="true"> *</span>
        </legend>
        <div className="sf-kr-checks">
          <label className="sf-kr-check">
            <input
              type="checkbox"
              checked={form.link}
              disabled={props.disabled}
              onChange={(e) => patch("link", e.target.checked)}
            />
            <span>链接（link）</span>
          </label>
          <label className="sf-kr-check">
            <input
              type="checkbox"
              checked={form.path}
              disabled={props.disabled}
              onChange={(e) => patch("path", e.target.checked)}
            />
            <span>成果区文件（path）</span>
          </label>
        </div>
        <div className="sf-kr-hint">
          至少勾选一种。每种被要求的证据都需有 Owner 已验收的有效交付，KR 才可进入「已达成」。链接：{KR_KIND_HINT.link}；成果区文件：{KR_KIND_HINT.path}。
        </div>
      </fieldset>
      <div className="sf-kr-form-grid">
        <label className="sf-kr-field">
          <span className="sf-kr-label">工作线（可选）</span>
          <SfSelect
            ariaLabel="工作线（可选）"
            value={form.streamId}
            disabled={props.disabled}
            onChange={(value) => patch("streamId", value)}
            options={[
              { value: "", label: "未分配工作线" },
              ...props.streams.map((s) => ({
                value: s.streamId,
                label: s.name || s.key || s.streamId,
              })),
              ...(!currentStreamKnown ? [{
                value: form.streamId,
                label: `${form.streamId}（当前值）`,
              }] : []),
            ]}
          />
        </label>
        <label className="sf-kr-field">
          <span className="sf-kr-label">负责人 BOT（可选）</span>
          <SfSelect
            ariaLabel="负责人 BOT（可选）"
            value={form.ownerBotId}
            disabled={props.disabled}
            onChange={(value) => patch("ownerBotId", value)}
            options={[
              { value: "", label: "未指定负责人" },
              ...props.bots.map((b) => ({
                value: b.botId,
                label: b.name || b.botId,
              })),
              ...(!currentBotKnown ? [{
                value: form.ownerBotId,
                label: `${form.ownerBotId}（当前值）`,
              }] : []),
            ]}
          />
        </label>
        <label className="sf-kr-field">
          <span className="sf-kr-label">截止时间（可选）</span>
          <input
            type="datetime-local"
            className="sf-input"
            value={form.dueAt}
            disabled={props.disabled}
            onChange={(e) => patch("dueAt", e.target.value)}
          />
        </label>
      </div>
      {localError ? (
        <div className="sf-kr-alert" data-tone="danger" role="alert">
          {localError}
        </div>
      ) : null}
      <div className="sf-kr-row">
        <button
          type="submit"
          className="sf-btn sf-btn-primary sf-btn-sm"
          disabled={props.disabled || props.pending}
        >
          <BusyLabel busy={props.pending} pending={props.busyLabel}>{props.submitLabel}</BusyLabel>
        </button>
        <button
          type="button"
          className="sf-btn sf-btn-ghost sf-btn-sm"
          disabled={props.pending}
          onClick={props.onCancel}
        >
          取消
        </button>
      </div>
    </form>
  );
}

// ── Component ────────────────────────────────────────────────────────────────

export function KrGovernancePanel(props: KrGovernancePanelProps): ReactNode {
  const { projectKey, detail } = props;

  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const busyRef = useRef<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [filter, setFilter] = useState<KrFilter>("all");

  // Proposal card state
  const [proposalNotes, setProposalNotes] = useState<Readonly<Record<string, string>>>({});
  const [editingProposalId, setEditingProposalId] = useState<string | null>(null);
  const [rejectingProposalId, setRejectingProposalId] = useState<string | null>(null);

  // Formal KR card state
  const [editingKrId, setEditingKrId] = useState<string | null>(null);
  const [adoptingLegacyId, setAdoptingLegacyId] = useState<string | null>(null);
  const [confirmRetireId, setConfirmRetireId] = useState<string | null>(null);
  const [confirmReopenId, setConfirmReopenId] = useState<string | null>(null);
  const [nudgeOpenId, setNudgeOpenId] = useState<string | null>(null);
  const [nudgeDrafts, setNudgeDrafts] = useState<Readonly<Record<string, string>>>({});
  const [nudgeReceipts, setNudgeReceipts] = useState<Readonly<Record<string, string>>>({});

  // Evidence state
  const [expandedKr, setExpandedKr] = useState<Readonly<Record<string, boolean>>>({});
  const [deliveryLists, setDeliveryLists] = useState<Readonly<Record<string, readonly KrDeliveryDto[]>>>({});
  const [deliveryLoading, setDeliveryLoading] = useState<Readonly<Record<string, boolean>>>({});
  const [deliveryDrafts, setDeliveryDrafts] = useState<Readonly<Record<string, DeliveryDraft>>>({});
  const [deliveryDecisionNotes, setDeliveryDecisionNotes] = useState<Readonly<Record<string, string>>>({});
  const [confirmWithdrawId, setConfirmWithdrawId] = useState<string | null>(null);

  // Artifact root state
  const [rootPath, setRootPath] = useState("");
  const [rootLabel, setRootLabel] = useState("");
  const [confirmRootId, setConfirmRootId] = useState<string | null>(null);

  // Create KR state
  const [showCreate, setShowCreate] = useState(false);

  // Reset local UI state whenever the drawer switches projects.
  useEffect(() => {
    busyRef.current = null;
    setBusy(null);
    setFeedback(null);
    setFilter("all");
    setProposalNotes({});
    setEditingProposalId(null);
    setRejectingProposalId(null);
    setEditingKrId(null);
    setAdoptingLegacyId(null);
    setConfirmRetireId(null);
    setConfirmReopenId(null);
    setNudgeOpenId(null);
    setNudgeDrafts({});
    setNudgeReceipts({});
    setExpandedKr({});
    setDeliveryLists({});
    setDeliveryLoading({});
    setDeliveryDrafts({});
    setDeliveryDecisionNotes({});
    setConfirmWithdrawId(null);
    setRootPath("");
    setRootLabel("");
    setConfirmRootId(null);
    setShowCreate(false);
  }, [projectKey]);

  const rawProposals = detail?.krProposals ?? EMPTY_PROPOSALS;
  const rawDeliveries = detail?.krDeliveries ?? EMPTY_DELIVERIES;

  const normalizedKrs = useMemo<NormalizedKr[]>(
    () => (detail?.keyResults ?? []).map((kr) => ({
      ...kr,
      lifecycle: normalizeKrLifecycle(kr.lifecycle),
    })),
    [detail?.keyResults],
  );
  const counts = useMemo(() => formalKrCounts(normalizedKrs), [normalizedKrs]);
  const formalKrs = useMemo(
    () => normalizedKrs.filter((kr) => kr.lifecycle !== "legacy_unreviewed"),
    [normalizedKrs],
  );
  const legacyKrs = useMemo(
    () => normalizedKrs.filter((kr) => kr.lifecycle === "legacy_unreviewed"),
    [normalizedKrs],
  );
  const pendingProposals = useMemo(() => {
    const list = rawProposals.filter((p) => p.status === "proposed").slice();
    list.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    return list;
  }, [rawProposals]);
  const historyProposals = useMemo(() => {
    const list = rawProposals.filter((p) => p.status !== "proposed").slice();
    list.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    return list;
  }, [rawProposals]);
  const artifactRoots = useMemo(() => {
    const source = detail?.artifactRoots ?? detail?.roots ?? EMPTY_ROOTS;
    return source.filter((r) => r.purpose === "artifacts");
  }, [detail?.artifactRoots, detail?.roots]);
  const streams = detail?.streams ?? EMPTY_STREAMS;
  const bots = props.bots ?? EMPTY_BOTS;

  // ── Shared async plumbing ─────────────────────────────────────────────────

  const refreshAll = async (): Promise<void> => {
    try {
      await props.onChanged();
    } catch (err) {
      props.onError({ code: "REFRESH_FAILED", message: `刷新项目数据失败：${errText(err)}` });
    }
  };

  const reportError = (scope: string, code: string, message: string): void => {
    setFeedback({ scope, tone: "danger", text: message });
    props.onError({ code, message });
  };

  const reportOk = (scope: string, text: string): void => {
    setFeedback({ scope, tone: "ok", text });
    props.onNotice(text);
  };

  /** Single-writer busy guard: blocks overlapping mutations (double-click safe). */
  const runAction = async (key: string, scope: string, fn: () => Promise<void>): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = key;
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      reportError(scope, "UNEXPECTED_ERROR", `操作未完成：${errText(err)}`);
    } finally {
      if (busyRef.current === key) {
        busyRef.current = null;
        setBusy(null);
      }
    }
  };

  const refreshKrAfterMutation = async (krId: string): Promise<void> => {
    await refreshAll();
    try {
      const res = await listKrDeliveries(projectKey, krId);
      if (res.ok) {
        setDeliveryLists((prev) => ({ ...prev, [krId]: res.data }));
      } else {
        // Fall back to detail.krDeliveries (freshly re-fetched by onChanged).
        setDeliveryLists((prev) => omitKey(prev, krId));
      }
    } catch {
      setDeliveryLists((prev) => omitKey(prev, krId));
    }
  };

  // ── Artifact roots ────────────────────────────────────────────────────────

  const handleAddRoot = (): void => {
    const path = rootPath.trim();
    if (!path) {
      setFeedback({
        scope: "root",
        tone: "danger",
        text: "请填写真实存在的成果区目录路径（绝对路径）。",
      });
      return;
    }
    const label = rootLabel.trim();
    void runAction("root-add", "root", async () => {
      const res = await addArtifactRoot(projectKey, {
        path,
        ...(label ? { label } : {}),
      });
      if (!res.ok) {
        reportError("root", res.code, `绑定成果区失败：${res.message}`);
        return;
      }
      setRootPath("");
      setRootLabel("");
      reportOk("root", `已绑定成果区目录：${path}`);
      await refreshAll();
    });
  };

  const handleRemoveRoot = (root: ProjectRootDto): void => {
    if (root.purpose !== "artifacts") return;
    void runAction(`root-remove:${root.rootId}`, "root", async () => {
      const res = await removeProjectRoot(projectKey, root.rootId);
      if (!res.ok) {
        reportError("root", res.code, `解除成果区绑定失败：${res.message}`);
        return;
      }
      setConfirmRootId((cur) => (cur === root.rootId ? null : cur));
      reportOk("root", `已解除成果区绑定：${root.path}（仅解除关联，不删除磁盘文件）`);
      await refreshAll();
    });
  };

  // ── Proposal actions ──────────────────────────────────────────────────────

  const handleApproveProposal = (p: KrProposalDto, edits: KrDefinitionEditsDto | null): void => {
    const scope = `proposal:${p.proposalId}`;
    const note = (proposalNotes[p.proposalId] ?? "").trim();
    void runAction(`proposal-approve:${p.proposalId}`, scope, async () => {
      const body: { readonly edits?: KrDefinitionEditsDto; readonly note?: string } = {
        ...(edits ? { edits } : {}),
        ...(note ? { note } : {}),
      };
      const res = await approveKrProposal(projectKey, p.proposalId, body);
      if (!res.ok) {
        reportError(scope, res.code, `${edits ? "编辑后采纳" : "直接采纳"}提案失败：${res.message}`);
        return;
      }
      setProposalNotes((prev) => omitKey(prev, p.proposalId));
      setEditingProposalId((cur) => (cur === p.proposalId ? null : cur));
      setRejectingProposalId((cur) => (cur === p.proposalId ? null : cur));
      reportOk(
        scope,
        `已认可提案「${res.data.keyResult.title}」，生成正式 KR（v${res.data.keyResult.version} · ${krLifecycleMeta(res.data.keyResult.lifecycle).label}）`,
      );
      await refreshAll();
    });
  };

  const handleRejectProposal = (p: KrProposalDto): void => {
    const scope = `proposal:${p.proposalId}`;
    const note = (proposalNotes[p.proposalId] ?? "").trim();
    if (!note) {
      setFeedback({
        scope,
        tone: "danger",
        text: "请先填写拒绝理由（决策备注不为空），再确认拒绝该提案。",
      });
      return;
    }
    void runAction(`proposal-reject:${p.proposalId}`, scope, async () => {
      const res = await rejectKrProposal(projectKey, p.proposalId, { note });
      if (!res.ok) {
        reportError(scope, res.code, `拒绝提案失败：${res.message}`);
        return;
      }
      setProposalNotes((prev) => omitKey(prev, p.proposalId));
      setRejectingProposalId((cur) => (cur === p.proposalId ? null : cur));
      reportOk(scope, `已拒绝提案「${p.title}」`);
      await refreshAll();
    });
  };

  // ── KR definition actions ─────────────────────────────────────────────────

  const handleCreateKr = (form: KrFormState): void => {
    const input = buildKrInput(form);
    if (!input) return;
    void runAction("kr-create", "create", async () => {
      const res = await createKr(projectKey, input);
      if (!res.ok) {
        reportError("create", res.code, `创建 KR 失败：${res.message}`);
        return;
      }
      setShowCreate(false);
      setFeedback((prev) => (prev && prev.scope === "create" ? null : prev));
      props.onNotice(`已创建正式 KR「${res.data.title}」（active v1）`);
      await refreshAll();
    });
  };

  const handleUpdateKr = (kr: NormalizedKr, form: KrFormState): void => {
    const scope = `kr:${kr.krId}`;
    const edits = buildKrEdits(form, kr.deliverableSpec?.minValidDeliveries);
    if (!edits) return;
    void runAction(`kr-update:${kr.krId}`, scope, async () => {
      const res = await updateKrDefinition(projectKey, kr.krId, {
        baseVersion: kr.version,
        edits,
      });
      if (!res.ok) {
        if (res.code === "KR_VERSION_CONFLICT") {
          const text = `版本冲突：该 KR 已被更新（你基于 v${kr.version} 编辑）。已刷新最新数据，请核对后重新打开编辑。后端消息：${res.message}`;
          reportError(scope, res.code, text);
          setEditingKrId((cur) => (cur === kr.krId ? null : cur));
          await refreshAll();
          return;
        }
        reportError(scope, res.code, `更新 KR 定义失败：${res.message}`);
        return;
      }
      setEditingKrId((cur) => (cur === kr.krId ? null : cur));
      reportOk(scope, `已更新 KR 定义「${res.data.title}」，当前版本 v${res.data.version}`);
      await refreshAll();
    });
  };

  const handleAdoptLegacy = (kr: NormalizedKr, form: KrFormState): void => {
    const scope = `legacy:${kr.krId}`;
    const input = buildKrInput(form);
    if (!input) return;
    void runAction(`legacy-adopt:${kr.krId}`, scope, async () => {
      const res = await adoptLegacyKr(projectKey, kr.krId, input);
      if (!res.ok) {
        reportError(scope, res.code, `补审并认可失败：${res.message}`);
        return;
      }
      setAdoptingLegacyId((cur) => (cur === kr.krId ? null : cur));
      props.onNotice(`已补审并认可 KR「${res.data.keyResult.title}」为正式 KR`);
      await refreshAll();
    });
  };

  const handleRetireKr = (kr: NormalizedKr): void => {
    const scope = `kr:${kr.krId}`;
    void runAction(`kr-retire:${kr.krId}`, scope, async () => {
      const res = await retireKr(projectKey, kr.krId);
      if (!res.ok) {
        reportError(scope, res.code, `退役 KR 失败：${res.message}`);
        return;
      }
      setConfirmRetireId((cur) => (cur === kr.krId ? null : cur));
      setEditingKrId((cur) => (cur === kr.krId ? null : cur));
      reportOk(scope, `已退役 KR「${res.data.title}」：历史与交付证据保留，不计正式达成`);
      await refreshAll();
    });
  };

  const handleReopenKr = (kr: NormalizedKr): void => {
    const scope = `kr:${kr.krId}`;
    void runAction(`kr-reopen:${kr.krId}`, scope, async () => {
      const res = await reopenKr(projectKey, kr.krId, { note: `owner_reopened_from_${kr.lifecycle}` });
      if (!res.ok) {
        reportError(scope, res.code, `重新开启 KR 失败：${res.message}`);
        return;
      }
      setConfirmReopenId((cur) => (cur === kr.krId ? null : cur));
      setEditingKrId((cur) => (cur === kr.krId ? null : cur));
      setDeliveryLists({});
      setDeliveryLoading({});
      reportOk(
        scope,
        `已重新开启 KR「${res.data.title}」：回到待交付（active）；原待验收交付已撤回、已验收交付标记为已替代，定义恢复可编辑。`,
      );
      await refreshAll();
    });
  };

  /** Manual refresh button: re-fetch detail/roster/overview and drop cached per-KR evidence rows. */
  const handleRefresh = (): void => {
    void runAction("refresh", "panel", async () => {
      const refreshSource = props.onRefresh ?? props.onChanged;
      await refreshSource();
      setDeliveryLists({});
      setDeliveryLoading({});
      setFeedback((prev) => (prev && prev.scope === "panel" ? null : prev));
      props.onNotice("已刷新关键成果与提案");
    });
  };

  const handleNudge = (kr: NormalizedKr): void => {
    const scope = `kr:${kr.krId}`;
    const note = (nudgeDrafts[kr.krId] ?? "").trim();
    void runAction(`kr-nudge:${kr.krId}`, scope, async () => {
      const res = await nudgeKr(projectKey, kr.krId, note ? { note } : undefined);
      if (!res.ok) {
        reportError(scope, res.code, `催办失败：${res.message}`);
        return;
      }
      const text = nudgeReceiptText(res.data);
      setNudgeReceipts((prev) => ({ ...prev, [kr.krId]: text }));
      setNudgeDrafts((prev) => omitKey(prev, kr.krId));
      setNudgeOpenId((cur) => (cur === kr.krId ? null : cur));
      setFeedback((prev) => (prev && prev.scope === scope ? null : prev));
      props.onNotice(text);
      await refreshAll();
    });
  };

  // ── Delivery evidence actions ─────────────────────────────────────────────

  const loadDeliveries = async (krId: string): Promise<void> => {
    setDeliveryLoading((prev) => ({ ...prev, [krId]: true }));
    try {
      const res = await listKrDeliveries(projectKey, krId);
      if (!res.ok) {
        props.onError({ code: res.code, message: `加载交付证据失败：${res.message}` });
        return;
      }
      setDeliveryLists((prev) => ({ ...prev, [krId]: res.data }));
    } catch (err) {
      props.onError({ code: "UNEXPECTED_ERROR", message: `加载交付证据失败：${errText(err)}` });
    } finally {
      setDeliveryLoading((prev) => ({ ...prev, [krId]: false }));
    }
  };

  const toggleEvidence = (kr: NormalizedKr): void => {
    const next = !expandedKr[kr.krId];
    setExpandedKr((prev) => ({ ...prev, [kr.krId]: next }));
    if (!next) return;
    setDeliveryDrafts((prev) => (
      prev[kr.krId]
        ? prev
        : { ...prev, [kr.krId]: { kind: defaultDeliveryKind(kr), target: "", note: "" } }
    ));
    void loadDeliveries(kr.krId);
  };

  const updateDeliveryDraft = (kr: NormalizedKr, patch: Partial<DeliveryDraft>): void => {
    setDeliveryDrafts((prev) => {
      const base: DeliveryDraft = prev[kr.krId] ?? {
        kind: defaultDeliveryKind(kr),
        target: "",
        note: "",
      };
      return { ...prev, [kr.krId]: { ...base, ...patch } };
    });
  };

  const handleSubmitDelivery = (kr: NormalizedKr): void => {
    const scope = `kr:${kr.krId}`;
    const draft: DeliveryDraft = deliveryDrafts[kr.krId] ?? {
      kind: defaultDeliveryKind(kr),
      target: "",
      note: "",
    };
    const target = draft.target.trim();
    if (!target) {
      setFeedback({
        scope,
        tone: "danger",
        text: "请填写交付证据目标：链接 URL 或成果区文件路径。",
      });
      return;
    }
    if (draft.kind === "link" && !/^https?:\/\//i.test(target)) {
      setFeedback({
        scope,
        tone: "danger",
        text: "链接证据必须是 http:// 或 https:// 开头的 URL。",
      });
      return;
    }
    if (draft.kind === "path" && artifactRoots.length === 0) {
      setFeedback({
        scope,
        tone: "danger",
        text: "尚未绑定成果区（artifacts）：请先在顶部「成果区设置」绑定真实存在的目录，再提交文件交付。",
      });
      return;
    }
    void runAction(`delivery-submit:${kr.krId}`, scope, async () => {
      const note = draft.note.trim();
      const res = await submitKrDelivery(projectKey, kr.krId, {
        kind: draft.kind,
        target,
        ...(note ? { note } : {}),
      });
      if (!res.ok) {
        reportError(scope, res.code, `提交交付证据失败：${res.message}`);
        return;
      }
      setDeliveryDrafts((prev) => ({
        ...prev,
        [kr.krId]: { kind: draft.kind, target: "", note: "" },
      }));
      reportOk(scope, `已提交交付证据（${krKindLabel(draft.kind)}），等待 Owner 验收。`);
      await refreshKrAfterMutation(kr.krId);
    });
  };

  const handleAcceptDelivery = (kr: NormalizedKr, d: KrDeliveryDto): void => {
    const scope = `kr:${kr.krId}`;
    const note = (deliveryDecisionNotes[d.deliveryId] ?? "").trim();
    void runAction(`delivery-accept:${d.deliveryId}`, scope, async () => {
      const res = await acceptKrDelivery(projectKey, kr.krId, d.deliveryId, note ? { note } : undefined);
      if (!res.ok) {
        reportError(scope, res.code, `验收失败：${res.message}`);
        // Tampered evidence / 422 / state conflicts may have changed stored validation.
        await refreshKrAfterMutation(kr.krId);
        return;
      }
      setDeliveryDecisionNotes((prev) => omitKey(prev, d.deliveryId));
      if (res.data.achieved) {
        reportOk(scope, `已验收通过，KR「${kr.title}」进入「已达成」。`);
      } else {
        const missing = res.data.missingKinds.map((k) => krKindLabel(k)).join("、") || "其他验收要求";
        reportOk(
          scope,
          `已验收通过该交付；尚未满足全部验收要求（缺少：${missing}），KR 保持「待验收」，请继续处理其它证据。`,
        );
      }
      await refreshKrAfterMutation(kr.krId);
    });
  };

  const handleRejectDelivery = (kr: NormalizedKr, d: KrDeliveryDto): void => {
    const scope = `kr:${kr.krId}`;
    const note = (deliveryDecisionNotes[d.deliveryId] ?? "").trim();
    if (!note) {
      setFeedback({
        scope,
        tone: "danger",
        text: "拒绝交付证据时请填写退回理由（验收 / 退回意见）。",
      });
      return;
    }
    void runAction(`delivery-reject:${d.deliveryId}`, scope, async () => {
      const res = await rejectKrDelivery(projectKey, kr.krId, d.deliveryId, { note });
      if (!res.ok) {
        reportError(scope, res.code, `拒绝交付证据失败：${res.message}`);
        return;
      }
      setDeliveryDecisionNotes((prev) => omitKey(prev, d.deliveryId));
      reportOk(
        scope,
        `已拒绝该交付证据，KR「${kr.title}」进入「需返工」；请通知交付方按退回意见重新提交。`,
      );
      await refreshKrAfterMutation(kr.krId);
    });
  };

  const handleWithdrawDelivery = (kr: NormalizedKr, d: KrDeliveryDto): void => {
    const scope = `kr:${kr.krId}`;
    void runAction(`delivery-withdraw:${d.deliveryId}`, scope, async () => {
      const res = await withdrawKrDelivery(projectKey, kr.krId, d.deliveryId);
      if (!res.ok) {
        reportError(scope, res.code, `撤回交付证据失败：${res.message}`);
        return;
      }
      setConfirmWithdrawId((cur) => (cur === d.deliveryId ? null : cur));
      reportOk(scope, "已撤回该待验收交付证据；如需继续请重新提交新的交付证据。");
      await refreshKrAfterMutation(kr.krId);
    });
  };

  const handleReverifyDelivery = (kr: NormalizedKr, d: KrDeliveryDto): void => {
    const scope = `kr:${kr.krId}`;
    void runAction(`delivery-reverify:${d.deliveryId}`, scope, async () => {
      const res = await reverifyKrDelivery(projectKey, kr.krId, d.deliveryId);
      if (!res.ok) {
        reportError(scope, res.code, `重验交付证据失败：${res.message}`);
        await refreshKrAfterMutation(kr.krId);
        return;
      }
      if (res.data.changed) {
        const reason = krValidationReason(res.data.delivery.validation);
        const code = res.data.code ?? "KR_EVIDENCE_CHANGED";
        const text = `重验发现证据已变化或不可用（${code}${reason ? `：${reason}` : ""}）；已刷新最新校验状态，请重新交付后再验收。`;
        setFeedback({ scope, tone: "danger", text });
        props.onNotice(text);
        props.onError({ code, message: text });
      } else {
        reportOk(scope, "重验通过：证据内容未变化（校验有效）。");
      }
      await refreshKrAfterMutation(kr.krId);
    });
  };

  // ── Empty / missing-data guard (all hooks above) ──────────────────────────

  if (!projectKey || !detail || !detail.project) {
    return (
      <>
        <style>{krStyles}</style>
        <div className="sf-kr">
          <div className="sf-kr-card sf-kr-empty">
            <div className="sf-kr-title">关键成果治理暂不可用</div>
            <div className="sf-kr-hint">未选择项目或项目数据尚未加载，请先打开一个项目。</div>
          </div>
        </div>
      </>
    );
  }

  // ── Derived display data (no hooks below) ─────────────────────────────────

  const visibleFormal = filter === "all"
    ? formalKrs
    : formalKrs.filter((kr) => kr.lifecycle === filter);
  const groupedFormal: Array<{ readonly lifecycle: KrLifecycleDto; readonly items: readonly NormalizedKr[] }> = [];
  for (const group of KR_GROUPS) {
    const items = visibleFormal.filter((kr) => kr.lifecycle === group);
    if (items.length > 0) groupedFormal.push({ lifecycle: group, items });
  }
  const filters: ReadonlyArray<{ readonly value: KrFilter; readonly label: string; readonly count: number }> = [
    { value: "all", label: "全部正式", count: counts.formal },
    { value: "active", label: krLifecycleMeta("active").label, count: counts.active },
    { value: "pending_acceptance", label: krLifecycleMeta("pending_acceptance").label, count: counts.pendingAcceptance },
    { value: "rework", label: krLifecycleMeta("rework").label, count: counts.rework },
    { value: "achieved", label: krLifecycleMeta("achieved").label, count: counts.achieved },
    { value: "retired", label: krLifecycleMeta("retired").label, count: counts.retired },
  ];
  const noDataAtAll = normalizedKrs.length === 0 && rawProposals.length === 0;
  const busyAny = Boolean(busy);

  return (
    <>
      <style>{krStyles}</style>
      <div className="sf-kr">
        {/* ── Heading + 统计头 ─────────────────────────────────────────── */}
        <header className="sf-kr-col" style={{ gap: 4 }}>
          <div className="sf-kr-row">
            <h3 className="sf-kr-h3">关键成果治理</h3>
            <Badge tone="accent">Owner 人工门</Badge>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              style={{ marginLeft: "auto" }}
              disabled={busyAny}
              title="重新读取最新提案、关键成果与交付证据"
              onClick={handleRefresh}
            >
              <BusyLabel busy={busy === "refresh"} pending="刷新中…">刷新</BusyLabel>
            </button>
          </div>
          <p className="sf-kr-hint">
            AI 可以提议 KR 与提交交付证据；只有 Owner 认可定义并验收通过交付证据，关键成果才计「已达成」。旧 KR 不计达成，也不计正式进度。
          </p>
        </header>

        <div className="sf-kr-stats" role="group" aria-label="关键成果统计">
          <div className="sf-kr-stat">
            <span className="sf-kr-stat-label">正式 KR</span>
            <span className="sf-kr-stat-num">{counts.formal}</span>
            <span className="sf-kr-stat-hint">Owner 已认可定义（含已达成 / 已退役）</span>
          </div>
          <div className="sf-kr-stat" data-tone={counts.achieved > 0 ? "ok" : undefined}>
            <span className="sf-kr-stat-label">已达成</span>
            <span className="sf-kr-stat-num">{counts.achieved}</span>
            <span className="sf-kr-stat-hint">仅 lifecycle=achieved（Owner 验收交付产生）</span>
          </div>
          <div className="sf-kr-stat" data-tone={pendingProposals.length > 0 ? "warn" : undefined}>
            <span className="sf-kr-stat-label">待你认可提案</span>
            <span className="sf-kr-stat-num">{pendingProposals.length}</span>
            <span className="sf-kr-stat-hint">proposed 状态，等待 Owner 拍板</span>
          </div>
          <div className="sf-kr-stat" data-tone={counts.legacy > 0 ? "warn" : undefined}>
            <span className="sf-kr-stat-label">历史待补审</span>
            <span className="sf-kr-stat-num">{counts.legacy}</span>
            <span className="sf-kr-stat-hint">旧 KR（legacy_unreviewed）· 不计正式达成</span>
          </div>
        </div>
        <div className="sf-kr-alert" data-tone="info">
          口径：只有正式 KR 的 lifecycle=achieved 计入达成（由 Owner 验收交付产生）；旧 KR 即使旧 status 为 achieved、progressPct 为 100%，也不计正式达成，也不计正式进度。
        </div>

        {/* ── 成果区设置 ───────────────────────────────────────────────── */}
        <section className="sf-kr-section" aria-labelledby={`${uid}-roots`}>
          <div className="sf-kr-section-head">
            <h3 id={`${uid}-roots`} className="sf-kr-section-title">
              成果区设置（artifacts）
              <span className="sf-kr-muted">当前 {artifactRoots.length} 个</span>
            </h3>
          </div>
          <div className="sf-kr-card">
            {artifactRoots.length === 0 ? (
              <div className="sf-kr-alert" data-tone="warn">
                尚未绑定成果区目录：文件交付（path）暂不可用；链接交付（link）仍可提交。请在下方绑定一个真实存在的目录。
              </div>
            ) : (
              <div className="sf-kr-col">
                {artifactRoots.map((root) => {
                  const confirming = confirmRootId === root.rootId;
                  return (
                    <div key={root.rootId} className="sf-kr-root">
                      <div style={{ minWidth: 0, flex: "1 1 200px", display: "flex", flexDirection: "column", gap: 2 }}>
                        <div className="sf-kr-row">
                          <Badge tone="accent">artifacts</Badge>
                          {root.label ? <span style={{ fontWeight: 600 }}>{root.label}</span> : null}
                          {root.streamName ? <span className="sf-kr-muted">工作线：{root.streamName}</span> : null}
                        </div>
                        <div className="sf-kr-code" title={root.path}>{root.path}</div>
                        <div className="sf-kr-muted">
                          绑定人：{root.addedBy || "—"} · {formatKrTime(root.createdAt) || "—"}
                        </div>
                      </div>
                      {root.purpose === "artifacts" ? (
                        confirming ? (
                          <div className="sf-kr-row">
                            <span className="sf-kr-hint">解除绑定？仅解除关联，不删除磁盘文件。</span>
                            <button
                              type="button"
                              className="sf-btn sf-btn-danger sf-btn-sm"
                              disabled={busyAny}
                              onClick={() => handleRemoveRoot(root)}
                            >
                              <BusyLabel busy={busy === `root-remove:${root.rootId}`} pending="解除中…">确认解除</BusyLabel>
                            </button>
                            <button
                              type="button"
                              className="sf-btn sf-btn-ghost sf-btn-sm"
                              disabled={busyAny}
                              onClick={() => setConfirmRootId(null)}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="sf-btn sf-btn-ghost sf-btn-sm"
                            disabled={busyAny}
                            onClick={() => setConfirmRootId(root.rootId)}
                          >
                            解除绑定
                          </button>
                        )
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
            <form
              className="sf-kr-row"
              onSubmit={(e) => {
                e.preventDefault();
                handleAddRoot();
              }}
            >
              <input
                className="sf-input sf-kr-grow"
                aria-label="成果区目录路径（必须是真实存在的目录）"
                placeholder="成果区目录绝对路径，如 D:\\work\\artifacts"
                value={rootPath}
                disabled={busyAny}
                onChange={(e) => setRootPath(e.target.value)}
              />
              <input
                className="sf-input"
                style={{ flex: "0 1 128px", minWidth: 96 }}
                aria-label="成果区标签（可选）"
                placeholder="标签（可选）"
                value={rootLabel}
                disabled={busyAny}
                onChange={(e) => setRootLabel(e.target.value)}
              />
              <button type="submit" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busyAny}>
                <BusyLabel busy={busy === "root-add"} pending="绑定中…">绑定成果区</BusyLabel>
              </button>
            </form>
            <div className="sf-kr-hint">
              仅 Owner 可绑定；路径必须是宿主上真实存在且可访问的目录（不是文件）。文件交付（path）必须位于已绑定的成果区内；解除绑定仅解除关联，不会删除磁盘文件，历史证据记录保留。
            </div>
            <FeedbackNote feedback={feedback} scope="root" />
          </div>
        </section>

        {/* ── 待你认可提案（proposed） ─────────────────────────────────── */}
        {pendingProposals.length > 0 ? (
          <section className="sf-kr-section" aria-labelledby={`${uid}-proposed`}>
            <div className="sf-kr-section-head">
              <h3 id={`${uid}-proposed`} className="sf-kr-section-title">
                待你认可提案 <Badge tone="warn">{pendingProposals.length} 条</Badge>
              </h3>
              <span className="sf-kr-hint">AI 只是提议人：请核对交付物与验收标准后再采纳。</span>
            </div>
            {pendingProposals.map((p) => {
              const scope = `proposal:${p.proposalId}`;
              const editing = editingProposalId === p.proposalId;
              const rejecting = rejectingProposalId === p.proposalId;
              const note = proposalNotes[p.proposalId] ?? "";
              const questions = p.openQuestions ?? [];
              const pKinds = requiredKindsOf(p);
              const editFormId = `${uid}-proposal-form-${p.proposalId}`;
              const approveKey = `proposal-approve:${p.proposalId}`;
              return (
                <article
                  key={p.proposalId}
                  className="sf-kr-card"
                  data-tone="warn"
                  aria-labelledby={`${uid}-proposal-title-${p.proposalId}`}
                >
                  <div className="sf-kr-row">
                    <Badge tone="warn">待你认可</Badge>
                    <Badge tone="accent">{krProposalKindLabel(p.kind)}</Badge>
                    {p.baseVersion > 0 ? (
                      <span className="sf-coord">基于 v{p.baseVersion}{p.krId ? ` · ${p.krId}` : ""}</span>
                    ) : null}
                    <span className="sf-kr-muted">
                      {krProposedByLabel(p.proposedByKind, p.proposedById)} · {formatKrTime(p.createdAt)}
                    </span>
                  </div>
                  <h4 id={`${uid}-proposal-title-${p.proposalId}`} className="sf-kr-title">
                    {p.title || "（未填写标题）"}
                  </h4>
                  <dl className="sf-kr-kv">
                    <dt className="sf-kr-k">要交付什么</dt>
                    <dd className="sf-kr-v">{p.deliverable || "（未填写）"}</dd>
                    <dt className="sf-kr-k">最终看到什么</dt>
                    <dd className="sf-kr-v">{p.visibleOutcome || "（未填写）"}</dd>
                    <dt className="sf-kr-k">验收标准</dt>
                    <dd className="sf-kr-v">{p.acceptance || "（未填写）"}</dd>
                    <dt className="sf-kr-k">交付证据要求</dt>
                    <dd className="sf-kr-v">{krRequiredKindsLabel(pKinds)}</dd>
                    <dt className="sf-kr-k">工作线 / 负责人</dt>
                    <dd className="sf-kr-v">
                      {p.streamName || p.streamId || "未分配"} · {p.ownerBotName || p.ownerBotId || "未指定负责人"}
                    </dd>
                    <dt className="sf-kr-k">截止时间</dt>
                    <dd className="sf-kr-v">{p.dueAt ? formatKrTime(p.dueAt) : "未设置"}</dd>
                    {p.krId ? (
                      <>
                        <dt className="sf-kr-k">修订对象</dt>
                        <dd className="sf-kr-v">
                          {p.krId}{p.baseVersion > 0 ? `（基于 v${p.baseVersion}）` : ""}
                        </dd>
                      </>
                    ) : null}
                  </dl>
                  {questions.length > 0 ? (
                    <div className="sf-kr-alert" data-tone="warn" role="alert">
                      <strong>⚠ 提案方尚有未决问题：请先与人类澄清后再采纳，不要直接拍板。</strong>
                      <ul>
                        {questions.map((q, i) => (
                          <li key={i}>{q}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {p.rationale ? (
                    <div className="sf-kr-hint">提出理由：{p.rationale}</div>
                  ) : null}
                  <FeedbackNote feedback={feedback} scope={scope} />
                  <label className="sf-kr-field">
                    <span className="sf-kr-label">决策备注（直接采纳可选；拒绝时请填写理由）</span>
                    <input
                      className="sf-input"
                      style={{ width: "100%" }}
                      value={note}
                      disabled={busyAny}
                      placeholder={rejecting ? "请填写拒绝理由（必填）…" : "采纳 / 拒绝备注（可选）…"}
                      onChange={(e) => setProposalNotes((prev) => ({ ...prev, [p.proposalId]: e.target.value }))}
                    />
                  </label>
                  <div className="sf-kr-row">
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary sf-btn-sm"
                      aria-expanded={editing}
                      aria-controls={editFormId}
                      disabled={busyAny}
                      onClick={() => {
                        setEditingProposalId(editing ? null : p.proposalId);
                        if (!editing) setRejectingProposalId(null);
                      }}
                    >
                      {editing ? "收起编辑表单" : "编辑后采纳"}
                    </button>
                    <button
                      type="button"
                      className="sf-btn sf-btn-sm"
                      disabled={busyAny}
                      onClick={() => handleApproveProposal(p, null)}
                    >
                      <BusyLabel busy={busy === approveKey} pending="采纳中…">直接采纳</BusyLabel>
                    </button>
                    <button
                      type="button"
                      className="sf-btn sf-btn-danger sf-btn-sm"
                      aria-expanded={rejecting}
                      disabled={busyAny && !rejecting}
                      onClick={() => {
                        setRejectingProposalId(rejecting ? null : p.proposalId);
                        if (!rejecting) setEditingProposalId(null);
                      }}
                    >
                      拒绝
                    </button>
                  </div>
                  {rejecting ? (
                    <div className="sf-kr-inline-confirm">
                      <span style={{ flex: "1 1 200px" }}>
                        确认拒绝提案「{p.title}」？请先在上方「决策备注」填写拒绝理由。
                      </span>
                      <button
                        type="button"
                        className="sf-btn sf-btn-danger sf-btn-sm"
                        disabled={busyAny}
                        onClick={() => handleRejectProposal(p)}
                      >
                        <BusyLabel busy={busy === `proposal-reject:${p.proposalId}`} pending="拒绝中…">确认拒绝</BusyLabel>
                      </button>
                      <button
                        type="button"
                        className="sf-btn sf-btn-ghost sf-btn-sm"
                        disabled={busyAny}
                        onClick={() => setRejectingProposalId(null)}
                      >
                        取消
                      </button>
                    </div>
                  ) : null}
                  <div id={editFormId}>
                    {editing ? (
                      <KrDefinitionForm
                        initial={formFromSource(p)}
                        streams={streams}
                        bots={bots}
                        submitLabel="保存修改并采纳"
                        busyLabel="采纳中…"
                        pending={busy === approveKey}
                        disabled={busyAny}
                        onSubmit={(form) => {
                          const edits = buildKrEdits(form, p.deliverableSpec?.minValidDeliveries);
                          if (!edits) return;
                          handleApproveProposal(p, edits);
                        }}
                        onCancel={() => setEditingProposalId(null)}
                      />
                    ) : null}
                  </div>
                </article>
              );
            })}
          </section>
        ) : null}

        {/* ── 历史 KR 待补审（legacy_unreviewed） ──────────────────────── */}
        {legacyKrs.length > 0 ? (
          <section className="sf-kr-section" aria-labelledby={`${uid}-legacy`}>
            <div className="sf-kr-section-head">
              <h3 id={`${uid}-legacy`} className="sf-kr-section-title">
                <Badge tone="warn">AI 创建 · 待您补审</Badge>
                历史 KR 待补审
                <span className="sf-kr-muted">{legacyKrs.length} 条</span>
              </h3>
              <span className="sf-kr-hint">逐条补审并认可为正式 KR；不提供批量认可，也不会删除旧数据。</span>
            </div>
            <div className="sf-kr-alert" data-tone="warn">
              旧 KR 未经 Owner 补审认可：旧 status / progressPct 仅为只读兼容字段，不驱动进度，<strong>不计正式达成</strong>。
            </div>
            {legacyKrs.map((kr) => {
              const scope = `legacy:${kr.krId}`;
              const adopting = adoptingLegacyId === kr.krId;
              const formId = `${uid}-legacy-form-${kr.krId}`;
              const hasOldDescription = Boolean(kr.deliverable || kr.visibleOutcome || kr.acceptance);
              return (
                <article
                  key={kr.krId}
                  className="sf-kr-card"
                  data-tone="warn"
                  aria-labelledby={`${uid}-legacy-title-${kr.krId}`}
                >
                  <div className="sf-kr-row">
                    <Badge tone="warn">AI 创建 · 待您补审</Badge>
                    <span className="sf-coord">
                      旧记录{typeof kr.version === "number" ? ` · v${kr.version}` : ""}
                    </span>
                  </div>
                  <h4 id={`${uid}-legacy-title-${kr.krId}`} className="sf-kr-title">
                    {kr.title || "（无标题旧 KR）"}
                  </h4>
                  <div className="sf-kr-alert" data-tone="warn">
                    <div>
                      旧 status（只读兼容）：<strong>{legacyStatusLabel(kr.status)}</strong>
                    </div>
                    <div>
                      旧 progressPct（只读兼容）：<strong>{Number.isFinite(kr.progressPct) ? `${kr.progressPct}%` : "—"}</strong>
                    </div>
                    <div className="sf-kr-hint">
                      以上仅为旧版兼容数据，不计正式达成，也不计正式进度；补审通过后才会成为正式 KR（active v1）。
                    </div>
                  </div>
                  <div className="sf-kr-meta">
                    <span>原工作线：{kr.streamName || "未分配"}</span>
                    <span>原负责人：{kr.ownerBotName || kr.ownerBotId || "未指定"}</span>
                    {kr.updatedAt ? <span>最后更新：{formatKrTime(kr.updatedAt)}</span> : null}
                  </div>
                  {hasOldDescription ? (
                    <dl className="sf-kr-kv">
                      {kr.deliverable ? (
                        <>
                          <dt className="sf-kr-k">旧交付描述</dt>
                          <dd className="sf-kr-v">{kr.deliverable}</dd>
                        </>
                      ) : null}
                      {kr.visibleOutcome ? (
                        <>
                          <dt className="sf-kr-k">旧可见结果</dt>
                          <dd className="sf-kr-v">{kr.visibleOutcome}</dd>
                        </>
                      ) : null}
                      {kr.acceptance ? (
                        <>
                          <dt className="sf-kr-k">旧验收描述</dt>
                          <dd className="sf-kr-v">{kr.acceptance}</dd>
                        </>
                      ) : null}
                    </dl>
                  ) : null}
                  <FeedbackNote feedback={feedback} scope={scope} />
                  <div className="sf-kr-row">
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary sf-btn-sm"
                      aria-expanded={adopting}
                      aria-controls={formId}
                      disabled={busyAny}
                      onClick={() => setAdoptingLegacyId(adopting ? null : kr.krId)}
                    >
                      {adopting ? "收起补审表单" : "补审并认可"}
                    </button>
                    <span className="sf-kr-hint">需逐条补审；不会自动采纳，也不会删除旧数据。</span>
                  </div>
                  <div id={formId}>
                    {adopting ? (
                      <KrDefinitionForm
                        initial={formFromSource(kr)}
                        streams={streams}
                        bots={bots}
                        submitLabel="补审并认可为正式 KR（active v1）"
                        busyLabel="采纳中…"
                        pending={busy === `legacy-adopt:${kr.krId}`}
                        disabled={busyAny}
                        onSubmit={(form) => handleAdoptLegacy(kr, form)}
                        onCancel={() => setAdoptingLegacyId(null)}
                      />
                    ) : null}
                  </div>
                </article>
              );
            })}
          </section>
        ) : null}

        {/* ── 正式 KR：筛选 + 按 lifecycle 分组 ─────────────────────────── */}
        {noDataAtAll ? (
          <div className="sf-kr-card sf-kr-empty">
            <div className="sf-kr-title">还没有关键成果</div>
            <div className="sf-kr-hint">
              AI 的 KR 提案会出现在这里待你认可；你也可以在下方直接创建正式 KR（active v1）。
            </div>
          </div>
        ) : formalKrs.length === 0 ? (
          <div className="sf-kr-alert" data-tone="info">
            当前没有正式 KR（Owner 已认可的关键成果）。{legacyKrs.length > 0 ? "请先补审上方旧 KR，或在下方新建正式 KR。" : "可在下方新建正式 KR。"}
          </div>
        ) : (
          <section className="sf-kr-section" aria-labelledby={`${uid}-formal`}>
            <div className="sf-kr-section-head">
              <h3 id={`${uid}-formal`} className="sf-kr-section-title">
                正式 KR <span className="sf-kr-muted">{counts.formal} 项</span>
              </h3>
              <div className="sf-kr-filter" role="group" aria-label="按生命周期筛选关键成果">
                {filters.map((f) => (
                  <button
                    key={f.value}
                    type="button"
                    className="sf-btn sf-btn-sm"
                    aria-pressed={filter === f.value}
                    onClick={() => setFilter(f.value)}
                  >
                    {f.label} <span className="sf-num">{f.count}</span>
                  </button>
                ))}
              </div>
            </div>

            {groupedFormal.length === 0 ? (
              <div className="sf-kr-card">
                <div className="sf-kr-hint">没有「{krLifecycleMeta(filter === "all" ? "active" : filter).label}」状态的关键成果。</div>
              </div>
            ) : (
              groupedFormal.map((group) => {
                const groupMeta = krLifecycleMeta(group.lifecycle);
                return (
                  <div key={group.lifecycle} className="sf-kr-col">
                    <div className="sf-kr-group-head">
                      <h4 className="sf-kr-group-title">
                        {groupMeta.label} <span className="sf-kr-muted">{group.items.length} 项</span>
                      </h4>
                      <span className="sf-kr-hint">{groupMeta.hint}</span>
                    </div>

                    {group.items.map((kr) => {
                      const lc = kr.lifecycle;
                      const meta = krLifecycleMeta(lc);
                      const scope = `kr:${kr.krId}`;
                      const panelId = `${uid}-ev-${kr.krId}`;
                      const formId = `${uid}-krform-${kr.krId}`;
                      const expanded = Boolean(expandedKr[kr.krId]);
                      const editing = editingKrId === kr.krId;
                      const nudging = nudgeOpenId === kr.krId;
                      const retiring = confirmRetireId === kr.krId;
                      const reopening = confirmReopenId === kr.krId;
                      const reopenable = krCanReopen(lc);
                      // achieved definitions are frozen until reopen (backend rejects with
                      // KR_ACHIEVED_REOPEN_REQUIRED); retired rows stay immutable history.
                      const editable = krCanEditDefinition(lc);
                      const retirable = lc !== "retired";
                      const nudgeable = lc === "active" || lc === "rework" || lc === "pending_acceptance";
                      const canSubmitDelivery = lc === "active" || lc === "rework" || lc === "pending_acceptance";
                      const krKinds = requiredKindsOf(kr);
                      const deliveries = deliveryLists[kr.krId] ?? rawDeliveries.filter((d) => d.krId === kr.krId);
                      const deliveryDraft: DeliveryDraft = deliveryDrafts[kr.krId] ?? {
                        kind: defaultDeliveryKind(kr),
                        target: "",
                        note: "",
                      };
                      const pendingDeliveryCount = deliveries.filter((d) => d.lifecycle === "submitted").length;
                      const dueMs = kr.dueAt ? Date.parse(kr.dueAt) : NaN;
                      const overdue = Number.isFinite(dueMs) && lc !== "achieved" && lc !== "retired" && dueMs < Date.now();
                      return (
                        <article
                          key={kr.krId}
                          className="sf-kr-card"
                          data-tone={meta.tone}
                          aria-labelledby={`${uid}-krtitle-${kr.krId}`}
                        >
                          <div className="sf-kr-head">
                            <div className="sf-kr-col" style={{ gap: 4, flex: "1 1 220px" }}>
                              <div className="sf-kr-row">
                                <Badge tone={meta.tone}>{meta.label}</Badge>
                                <span className="sf-coord">v{kr.version}</span>
                                {overdue ? <Badge tone="danger">已逾期</Badge> : null}
                                {kr.openProposalCount > 0 ? (
                                  <Badge tone="warn">待审提案 {kr.openProposalCount}</Badge>
                                ) : null}
                              </div>
                              <h4 id={`${uid}-krtitle-${kr.krId}`} className="sf-kr-title">
                                {kr.title || "（未填写标题）"}
                              </h4>
                              <div className="sf-kr-meta">
                                <span>工作线：{kr.streamName || "未分配"}</span>
                                <span>负责人：{kr.ownerBotName || kr.ownerBotId || "未指定"}</span>
                                <span>截止：{kr.dueAt ? formatKrTime(kr.dueAt) : "未设置"}</span>
                              </div>
                            </div>
                          </div>
                          <div className="sf-kr-hint">{meta.hint}</div>

                          <dl className="sf-kr-kv">
                            <dt className="sf-kr-k">要交付什么</dt>
                            <dd className="sf-kr-v">{kr.deliverable || "（未填写）"}</dd>
                            <dt className="sf-kr-k">最终看到什么</dt>
                            <dd className="sf-kr-v">{kr.visibleOutcome || "（未填写）"}</dd>
                            <dt className="sf-kr-k">验收标准</dt>
                            <dd className="sf-kr-v">{kr.acceptance || "（未填写）"}</dd>
                            <dt className="sf-kr-k">交付证据要求</dt>
                            <dd className="sf-kr-v">
                              {krRequiredKindsLabel(krKinds)}
                              {kr.deliverableSpec && kr.deliverableSpec.minValidDeliveries > 1
                                ? ` · 至少 ${kr.deliverableSpec.minValidDeliveries} 条有效证据`
                                : ""}
                            </dd>
                            <dt className="sf-kr-k">截止时间</dt>
                            <dd className="sf-kr-v">{kr.dueAt ? formatKrTime(kr.dueAt) : "未设置"}</dd>
                            {kr.approvedAt || kr.approvedBy ? (
                              <>
                                <dt className="sf-kr-k">认可记录</dt>
                                <dd className="sf-kr-v">
                                  v{kr.version}
                                  {kr.approvedBy ? ` · ${kr.approvedBy}` : ""}
                                  {kr.approvedAt ? ` · ${formatKrTime(kr.approvedAt)}` : ""}
                                </dd>
                              </>
                            ) : null}
                          </dl>

                          {lc === "rework" ? (
                            <div className="sf-kr-alert" data-tone="danger">
                              交付证据被 Owner 退回：请按退回意见返工后重新提交交付证据（当前不计达成）。
                            </div>
                          ) : null}
                          {lc === "pending_acceptance" ? (
                            <div className="sf-kr-alert" data-tone="warn">
                              有交付证据待你验收：请展开下方「交付证据」，逐条「验收」或「拒绝」；只有验收通过才可能进入已达成。
                            </div>
                          ) : null}
                          {lc === "achieved" ? (
                            <div className="sf-kr-alert" data-tone="ok">
                              已达成：Owner 验收通过
                              {kr.achievedAt
                                ? `（${formatKrTime(kr.achievedAt)}${kr.achievedBy ? ` · ${kr.achievedBy}` : ""}）`
                                : ""}
                              ；此状态才计入正式达成。定义已冻结，先重新开启再编辑。
                            </div>
                          ) : null}
                          {lc === "retired" ? (
                            <div className="sf-kr-alert" data-tone="info">
                              已退役
                              {kr.retiredAt
                                ? `（${formatKrTime(kr.retiredAt)}${kr.retiredBy ? ` · ${kr.retiredBy}` : ""}）`
                                : ""}
                              ：保留历史与交付证据，不计正式达成，定义不可再编辑；如需继续推进，请由你「重新开启」回到待交付。
                            </div>
                          ) : null}

                          <FeedbackNote feedback={feedback} scope={scope} />
                          {nudgeReceipts[kr.krId] ? (
                            <div className="sf-kr-alert" data-tone="ok" role="status">
                              {nudgeReceipts[kr.krId]}
                            </div>
                          ) : null}

                          <div className="sf-kr-row">
                            <button
                              type="button"
                              className="sf-btn sf-btn-sm"
                              aria-expanded={expanded}
                              aria-controls={panelId}
                              onClick={() => toggleEvidence(kr)}
                            >
                              {expanded ? "收起交付证据" : "展开交付证据"}（待验收 {pendingDeliveryCount}
                              {kr.validDeliveryCount > 0 ? ` · 有效 ${kr.validDeliveryCount}` : ""}）
                            </button>
                            {editable ? (
                              <button
                                type="button"
                                className="sf-btn sf-btn-sm"
                                aria-expanded={editing}
                                aria-controls={formId}
                                disabled={busyAny}
                                onClick={() => setEditingKrId(editing ? null : kr.krId)}
                              >
                                {editing ? "收起编辑" : "编辑定义"}
                              </button>
                            ) : null}
                            {nudgeable ? (
                              <button
                                type="button"
                                className={`sf-btn sf-btn-sm${lc === "pending_acceptance" ? " sf-btn-soft" : ""}`}
                                aria-expanded={nudging}
                                disabled={busyAny}
                                onClick={() => setNudgeOpenId(nudging ? null : kr.krId)}
                              >
                                {lc === "pending_acceptance" ? "提醒我验收" : "催办"}
                              </button>
                            ) : null}
                            {retirable ? (
                              <button
                                type="button"
                                className="sf-btn sf-btn-danger sf-btn-sm"
                                aria-expanded={retiring}
                                disabled={busyAny}
                                onClick={() => setConfirmRetireId(retiring ? null : kr.krId)}
                              >
                                退役
                              </button>
                            ) : null}
                            {reopenable ? (
                              <button
                                type="button"
                                className="sf-btn sf-btn-sm"
                                aria-expanded={reopening}
                                aria-controls={`${uid}-reopen-${kr.krId}`}
                                disabled={busyAny}
                                onClick={() => {
                                  setConfirmReopenId(reopening ? null : kr.krId);
                                  if (!reopening) setConfirmRetireId(null);
                                }}
                              >
                                {reopening ? "收起" : "重新开启"}
                              </button>
                            ) : null}
                          </div>

                          {reopening ? (
                            <div
                              id={`${uid}-reopen-${kr.krId}`}
                              className="sf-kr-inline-confirm"
                              role="group"
                              aria-label={`重新开启「${kr.title}」确认`}
                            >
                              <span style={{ flex: "1 1 200px" }}>
                                确认重新开启「{kr.title}」为待交付？会清除已达成 / 已退役标记；待验收交付将被撤回、已验收交付标记为已替代，KR 定义恢复可编辑。
                              </span>
                              <button
                                type="button"
                                className="sf-btn sf-btn-primary sf-btn-sm"
                                disabled={busyAny}
                                onClick={() => handleReopenKr(kr)}
                              >
                                <BusyLabel busy={busy === `kr-reopen:${kr.krId}`} pending="重新开启中…">确认重新开启</BusyLabel>
                              </button>
                              <button
                                type="button"
                                className="sf-btn sf-btn-ghost sf-btn-sm"
                                disabled={busyAny}
                                onClick={() => setConfirmReopenId(null)}
                              >
                                取消
                              </button>
                            </div>
                          ) : null}

                          {retiring ? (
                            <div className="sf-kr-inline-confirm">
                              <span style={{ flex: "1 1 200px" }}>
                                确认退役「{kr.title}」？退役后保留历史与交付证据，不计正式达成，且定义不可再编辑。
                              </span>
                              <button
                                type="button"
                                className="sf-btn sf-btn-danger sf-btn-sm"
                                disabled={busyAny}
                                onClick={() => handleRetireKr(kr)}
                              >
                                <BusyLabel busy={busy === `kr-retire:${kr.krId}`} pending="退役中…">确认退役</BusyLabel>
                              </button>
                              <button
                                type="button"
                                className="sf-btn sf-btn-ghost sf-btn-sm"
                                disabled={busyAny}
                                onClick={() => setConfirmRetireId(null)}
                              >
                                取消
                              </button>
                            </div>
                          ) : null}

                          {nudging ? (
                            <div className="sf-kr-form">
                              <div className="sf-kr-hint">
                                {lc === "pending_acceptance"
                                  ? "待验收的 KR 不会催办 BOT：确认后会把提醒加入「待你验收」队列（已存在时不会重复入队）。"
                                  : "催办会按 KR 负责人 → 工作线负责人 → 项目经理的顺序发送到推进组；仅发送提醒，不代表已读或已达成。"}
                              </div>
                              {lc !== "pending_acceptance" ? (
                                <input
                                  className="sf-input"
                                  style={{ width: "100%" }}
                                  aria-label={`催办「${kr.title}」的备注`}
                                  placeholder="催办备注（可选）"
                                  value={nudgeDrafts[kr.krId] ?? ""}
                                  disabled={busyAny}
                                  onChange={(e) => setNudgeDrafts((prev) => ({ ...prev, [kr.krId]: e.target.value }))}
                                />
                              ) : null}
                              <div className="sf-kr-row">
                                <button
                                  type="button"
                                  className="sf-btn sf-btn-primary sf-btn-sm"
                                  disabled={busyAny}
                                  onClick={() => handleNudge(kr)}
                                >
                                  <BusyLabel
                                    busy={busy === `kr-nudge:${kr.krId}`}
                                    pending="发送中…"
                                  >
                                    {lc === "pending_acceptance" ? "确认提醒我验收" : "发送催办"}
                                  </BusyLabel>
                                </button>
                                <button
                                  type="button"
                                  className="sf-btn sf-btn-ghost sf-btn-sm"
                                  disabled={busyAny}
                                  onClick={() => setNudgeOpenId(null)}
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          ) : null}

                          <div id={formId}>
                            {editing ? (
                              <KrDefinitionForm
                                initial={formFromSource(kr)}
                                streams={streams}
                                bots={bots}
                                submitLabel="保存 KR 定义"
                                busyLabel="保存中…"
                                pending={busy === `kr-update:${kr.krId}`}
                                disabled={busyAny}
                                onSubmit={(form) => handleUpdateKr(kr, form)}
                                onCancel={() => setEditingKrId(null)}
                              />
                            ) : null}
                          </div>

                          {expanded ? (
                            <div id={panelId} className="sf-kr-col sf-kr-evidence-panel">
                              <div className="sf-kr-hint">
                                {artifactRoots.length > 0
                                  ? `当前成果区：${artifactRoots.map((r) => r.path).join("；")}`
                                  : "尚未绑定成果区：文件交付（path）不可提交，请先在顶部「成果区设置」绑定真实存在的目录。"}
                              </div>
                              {deliveryLoading[kr.krId] ? (
                                <div className="sf-kr-muted" role="status">正在加载交付证据…</div>
                              ) : null}
                              {deliveries.length === 0 ? (
                                <div className="sf-kr-muted">
                                  尚无交付证据。{canSubmitDelivery ? "可在下方提交链接或成果区文件。" : ""}
                                </div>
                              ) : (
                                deliveries.map((d) => {
                                  const lifecycleLabel = KR_DELIVERY_LIFECYCLE_LABEL[d.lifecycle] ?? d.lifecycle;
                                  const reason = krValidationReason(d.validation);
                                  const code = krValidationCode(d.validation);
                                  const isSubmitted = d.lifecycle === "submitted";
                                  const reviewable = isSubmitted && lc === "pending_acceptance";
                                  const statusOk = d.validationStatus === "valid" && !d.evidenceChanged;
                                  const linkTarget = d.kind === "link" ? (d.targetUrl ?? d.targetText ?? "") : "";
                                  const isHttpLink = d.kind === "link" && /^https?:\/\//i.test(linkTarget);
                                  const pathTarget = d.kind === "path" ? (d.targetText || d.relPath || d.absPath || "") : "";
                                  const noteVal = deliveryDecisionNotes[d.deliveryId] ?? "";
                                  const withdrawing = confirmWithdrawId === d.deliveryId;
                                  return (
                                    <div
                                      key={d.deliveryId}
                                      className="sf-kr-evidence"
                                      data-lifecycle={d.lifecycle}
                                      data-changed={d.evidenceChanged ? "true" : undefined}
                                    >
                                      <div className="sf-kr-row">
                                        <Badge tone={krDeliveryLifecycleTone(d.lifecycle)}>{lifecycleLabel}</Badge>
                                        <Badge tone={statusOk ? "ok" : "danger"}>
                                          {statusOk ? "校验通过" : d.evidenceChanged ? "证据已变化" : "校验未通过"}
                                        </Badge>
                                        <Badge tone="neutral">{krKindLabel(d.kind)}</Badge>
                                        <span className="sf-kr-muted">{formatKrTime(d.createdAt)}</span>
                                      </div>
                                      <div className="sf-kr-pre" style={{ fontSize: 12.5, fontWeight: 600 }}>
                                        {d.kind === "link" ? (
                                          isHttpLink ? (
                                            <a
                                              href={linkTarget}
                                              target="_blank"
                                              rel="noreferrer noopener"
                                              style={{ color: "var(--sf-zone-accent)", overflowWrap: "anywhere" }}
                                            >
                                              {linkTarget}
                                            </a>
                                          ) : (
                                            <span>{linkTarget || d.targetText || "（空链接）"}</span>
                                          )
                                        ) : (
                                          <span>{pathTarget || "（空路径）"}</span>
                                        )}
                                      </div>
                                      {d.kind === "path" && (d.relPath || d.absPath) ? (
                                        <div className="sf-kr-code">
                                          {d.relPath ? `成果区相对路径：${d.relPath}` : ""}
                                          {d.relPath && d.absPath ? " · " : ""}
                                          {d.absPath ? `绝对路径：${d.absPath}` : ""}
                                        </div>
                                      ) : null}
                                      <div className="sf-kr-meta">
                                        <span>大小：{formatKrBytes(d.sizeBytes)}</span>
                                        <span>
                                          SHA-256：
                                          <span className="sf-kr-code">
                                            {d.shortSha ?? (d.sha256 ? `${d.sha256.slice(0, 12)}…` : "—")}
                                          </span>
                                        </span>
                                        <span>提交人：{krActorLabel(d.submittedByKind, d.submittedById)}</span>
                                        {d.lastCheckedAt ? <span>最近校验：{formatKrTime(d.lastCheckedAt)}</span> : null}
                                        {d.decidedBy ? <span>裁决人：{d.decidedBy}</span> : null}
                                        {d.decidedAt ? <span>裁决时间：{formatKrTime(d.decidedAt)}</span> : null}
                                      </div>
                                      {!statusOk && (reason || code) ? (
                                        <div className="sf-kr-alert" data-tone="danger" role="alert">
                                          校验原因：{reason || code}
                                          {code && reason ? `（${code}）` : ""}
                                        </div>
                                      ) : null}
                                      {d.note ? <div className="sf-kr-hint">提交说明：{d.note}</div> : null}
                                      {d.decisionNote ? <div className="sf-kr-hint">验收 / 退回意见：{d.decisionNote}</div> : null}

                                      {isSubmitted ? (
                                        <>
                                          {!reviewable ? (
                                            <div className="sf-kr-hint">
                                              该证据为待验收状态，但 KR 当前不在「待验收」；请刷新或先处理 KR 生命周期后再验收。
                                            </div>
                                          ) : null}
                                          {reviewable ? (
                                            <>
                                              <input
                                                className="sf-input sf-kr-grow"
                                                style={{ width: "100%" }}
                                                aria-label={`对证据 ${d.deliveryId} 的验收或退回意见`}
                                                placeholder="验收备注 / 退回理由（拒绝时请填写理由）"
                                                value={noteVal}
                                                disabled={busyAny}
                                                onChange={(e) => setDeliveryDecisionNotes((prev) => ({
                                                  ...prev,
                                                  [d.deliveryId]: e.target.value,
                                                }))}
                                              />
                                              <div className="sf-kr-row">
                                                <button
                                                  type="button"
                                                  className="sf-btn sf-btn-primary sf-btn-sm"
                                                  disabled={busyAny}
                                                  onClick={() => handleAcceptDelivery(kr, d)}
                                                >
                                                  <BusyLabel
                                                    busy={busy === `delivery-accept:${d.deliveryId}`}
                                                    pending="验收中…"
                                                  >
                                                    验收
                                                  </BusyLabel>
                                                </button>
                                                <button
                                                  type="button"
                                                  className="sf-btn sf-btn-danger sf-btn-sm"
                                                  disabled={busyAny}
                                                  onClick={() => handleRejectDelivery(kr, d)}
                                                >
                                                  <BusyLabel
                                                    busy={busy === `delivery-reject:${d.deliveryId}`}
                                                    pending="退回中…"
                                                  >
                                                    拒绝
                                                  </BusyLabel>
                                                </button>
                                                <button
                                                  type="button"
                                                  className="sf-btn sf-btn-sm"
                                                  disabled={busyAny}
                                                  onClick={() => handleReverifyDelivery(kr, d)}
                                                >
                                                  <BusyLabel
                                                    busy={busy === `delivery-reverify:${d.deliveryId}`}
                                                    pending="重验中…"
                                                  >
                                                    重验
                                                  </BusyLabel>
                                                </button>
                                                {withdrawing ? (
                                                  <>
                                                    <button
                                                      type="button"
                                                      className="sf-btn sf-btn-danger sf-btn-sm"
                                                      disabled={busyAny}
                                                      onClick={() => handleWithdrawDelivery(kr, d)}
                                                    >
                                                      <BusyLabel
                                                        busy={busy === `delivery-withdraw:${d.deliveryId}`}
                                                        pending="撤回中…"
                                                      >
                                                        确认撤回
                                                      </BusyLabel>
                                                    </button>
                                                    <button
                                                      type="button"
                                                      className="sf-btn sf-btn-ghost sf-btn-sm"
                                                      disabled={busyAny}
                                                      onClick={() => setConfirmWithdrawId(null)}
                                                    >
                                                      取消
                                                    </button>
                                                  </>
                                                ) : (
                                                  <button
                                                    type="button"
                                                    className="sf-btn sf-btn-ghost sf-btn-sm"
                                                    disabled={busyAny}
                                                    onClick={() => setConfirmWithdrawId(d.deliveryId)}
                                                  >
                                                    撤回
                                                  </button>
                                                )}
                                              </div>
                                            </>
                                          ) : (
                                            <div className="sf-kr-row">
                                              <button
                                                type="button"
                                                className="sf-btn sf-btn-sm"
                                                disabled={busyAny}
                                                onClick={() => handleReverifyDelivery(kr, d)}
                                              >
                                                <BusyLabel
                                                  busy={busy === `delivery-reverify:${d.deliveryId}`}
                                                  pending="重验中…"
                                                >
                                                  重验
                                                </BusyLabel>
                                              </button>
                                              {withdrawing ? (
                                                <>
                                                  <button
                                                    type="button"
                                                    className="sf-btn sf-btn-danger sf-btn-sm"
                                                    disabled={busyAny}
                                                    onClick={() => handleWithdrawDelivery(kr, d)}
                                                  >
                                                    <BusyLabel
                                                      busy={busy === `delivery-withdraw:${d.deliveryId}`}
                                                      pending="撤回中…"
                                                    >
                                                      确认撤回
                                                    </BusyLabel>
                                                  </button>
                                                  <button
                                                    type="button"
                                                    className="sf-btn sf-btn-ghost sf-btn-sm"
                                                    disabled={busyAny}
                                                    onClick={() => setConfirmWithdrawId(null)}
                                                  >
                                                    取消
                                                  </button>
                                                </>
                                              ) : (
                                                <button
                                                  type="button"
                                                  className="sf-btn sf-btn-ghost sf-btn-sm"
                                                  disabled={busyAny}
                                                  onClick={() => setConfirmWithdrawId(d.deliveryId)}
                                                >
                                                  撤回
                                                </button>
                                              )}
                                            </div>
                                          )}
                                        </>
                                      ) : null}

                                      {d.lifecycle === "accepted" ? (
                                        <div className="sf-kr-row">
                                          <button
                                            type="button"
                                            className="sf-btn sf-btn-sm"
                                            disabled={busyAny}
                                            onClick={() => handleReverifyDelivery(kr, d)}
                                          >
                                            <BusyLabel
                                              busy={busy === `delivery-reverify:${d.deliveryId}`}
                                              pending="重验中…"
                                            >
                                              重验
                                            </BusyLabel>
                                          </button>
                                          {d.evidenceChanged ? (
                                            <span className="sf-kr-hint" style={{ color: "var(--sf-danger)" }}>
                                              已验收证据的原文件在验收后发生变化，建议重验；如需继续验收请重新交付。
                                            </span>
                                          ) : null}
                                        </div>
                                      ) : null}
                                      {d.lifecycle === "rejected" ? (
                                        <div className="sf-kr-hint">
                                          该证据已被退回；请提交新的交付证据，新证据通过验收后才可达成。
                                        </div>
                                      ) : null}
                                    </div>
                                  );
                                })
                              )}

                              {canSubmitDelivery ? (
                                <form
                                  className="sf-kr-form"
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    handleSubmitDelivery(kr);
                                  }}
                                >
                                  <div className="sf-kr-label">提交交付证据（Owner）</div>
                                  <div className="sf-kr-row" style={{ alignItems: "flex-end" }}>
                                    <label className="sf-kr-field" style={{ flex: "0 1 150px" }}>
                                      <span className="sf-kr-label">证据类型</span>
                                      <SfSelect<KrDeliveryKindDto>
                                        ariaLabel="证据类型"
                                        value={deliveryDraft.kind}
                                        disabled={busyAny}
                                        onChange={(kind) => updateDeliveryDraft(kr, { kind })}
                                        options={[
                                          { value: "link", label: "链接（link）" },
                                          { value: "path", label: "成果区文件（path）" },
                                        ]}
                                      />
                                    </label>
                                    <label className="sf-kr-field" style={{ flex: "2 1 220px" }}>
                                      <span className="sf-kr-label">
                                        {deliveryDraft.kind === "link" ? "链接 URL" : "成果区文件路径"}
                                      </span>
                                      <input
                                        className="sf-input"
                                        value={deliveryDraft.target}
                                        disabled={busyAny}
                                        placeholder={deliveryDraft.kind === "link"
                                          ? "https://…（仅 http/https）"
                                          : "成果区内相对路径，或成果区内绝对路径"}
                                        onChange={(e) => updateDeliveryDraft(kr, { target: e.target.value })}
                                      />
                                    </label>
                                  </div>
                                  <label className="sf-kr-field">
                                    <span className="sf-kr-label">提交说明（可选）</span>
                                    <input
                                      className="sf-input"
                                      value={deliveryDraft.note}
                                      disabled={busyAny}
                                      placeholder="给验收人的说明…"
                                      onChange={(e) => updateDeliveryDraft(kr, { note: e.target.value })}
                                    />
                                  </label>
                                  <div className="sf-kr-hint">
                                    {deliveryDraft.kind === "link" ? KR_KIND_HINT.link : KR_KIND_HINT.path}
                                  </div>
                                  {deliveryDraft.kind === "path" && artifactRoots.length === 0 ? (
                                    <div className="sf-kr-alert" data-tone="warn">
                                      尚未绑定成果区（artifacts）：请先到顶部「成果区设置」绑定真实存在的目录，否则无法提交文件交付。
                                    </div>
                                  ) : null}
                                  <div className="sf-kr-row">
                                    <button
                                      type="submit"
                                      className="sf-btn sf-btn-primary sf-btn-sm"
                                      disabled={busyAny || (deliveryDraft.kind === "path" && artifactRoots.length === 0)}
                                    >
                                      <BusyLabel
                                        busy={busy === `delivery-submit:${kr.krId}`}
                                        pending="提交中…"
                                      >
                                        提交交付
                                      </BusyLabel>
                                    </button>
                                    <span className="sf-kr-hint">
                                      本次要求证据：{krRequiredKindsLabel(krKinds)}
                                    </span>
                                  </div>
                                </form>
                              ) : (
                                <div className="sf-kr-hint">
                                  当前状态「{meta.label}」不接收新的交付证据。
                                </div>
                              )}
                            </div>
                          ) : null}
                        </article>
                      );
                    })}
                  </div>
                );
              })
            )}
          </section>
        )}

        {/* ── 新建 KR（Owner 直接创建 active v1） ──────────────────────── */}
        <section className="sf-kr-section" aria-labelledby={`${uid}-create`}>
          <div className="sf-kr-section-head">
            <h3 id={`${uid}-create`} className="sf-kr-section-title">新建正式 KR</h3>
            <button
              type="button"
              className="sf-btn sf-btn-primary sf-btn-sm"
              aria-expanded={showCreate}
              aria-controls={`${uid}-create-form`}
              disabled={busyAny}
              onClick={() => setShowCreate((v) => !v)}
            >
              {showCreate ? "收起新建表单" : "+ 新建 KR（active v1）"}
            </button>
          </div>
          <div id={`${uid}-create-form`}>
            {showCreate ? (
              <div className="sf-kr-card">
                <div className="sf-kr-hint">
                  Owner 直接创建的是正式 KR（active v1）；创建后通过 AI / Owner 提交交付证据并经 Owner 验收，才可进入「已达成」。
                </div>
                <KrDefinitionForm
                  key={`create-${projectKey}`}
                  initial={emptyKrForm()}
                  streams={streams}
                  bots={bots}
                  submitLabel="创建 KR（active v1）"
                  busyLabel="创建中…"
                  pending={busy === "kr-create"}
                  disabled={busyAny}
                  onSubmit={handleCreateKr}
                  onCancel={() => setShowCreate(false)}
                />
                <FeedbackNote feedback={feedback} scope="create" />
              </div>
            ) : null}
          </div>
        </section>

        {/* ── 已处理提案历史（只读，无操作） ─────────────────────────── */}
        {historyProposals.length > 0 ? (
          <details className="sf-kr-card sf-kr-history">
            <summary className="sf-kr-section-title" style={{ cursor: "pointer" }}>
              已处理提案记录 <span className="sf-kr-muted">{historyProposals.length} 条（只读）</span>
            </summary>
            <div className="sf-kr-col" style={{ marginTop: 8 }}>
              {historyProposals.map((p) => (
                <div key={p.proposalId} className="sf-kr-evidence">
                  <div className="sf-kr-row">
                    <Badge tone={p.status === "approved" ? "ok" : p.status === "rejected" ? "danger" : "neutral"}>
                      {krProposalStatusLabel(p.status)}
                    </Badge>
                    <Badge tone="neutral">{krProposalKindLabel(p.kind)}</Badge>
                    <span style={{ fontWeight: 600 }}>{p.title || "（未填写标题）"}</span>
                    {p.editedByOwner ? <Badge tone="accent">Owner 改后采纳</Badge> : null}
                  </div>
                  <div className="sf-kr-meta">
                    <span>
                      提出：{krProposedByLabel(p.proposedByKind, p.proposedById)} · {formatKrTime(p.createdAt)}
                    </span>
                    {p.decidedBy ? (
                      <span>
                        裁决：{p.decidedBy}{p.decidedAt ? ` · ${formatKrTime(p.decidedAt)}` : ""}
                      </span>
                    ) : null}
                    {p.appliedKrId ? (
                      <span>
                        生效 KR：{p.appliedKrId}{p.appliedVersion ? ` · v${p.appliedVersion}` : ""}
                      </span>
                    ) : null}
                  </div>
                  {p.decisionNote ? <div className="sf-kr-hint">决策备注：{p.decisionNote}</div> : null}
                </div>
              ))}
            </div>
          </details>
        ) : null}
      </div>
    </>
  );
}

// ── Scoped styles (sf-* tokens follow light/dark theme automatically) ────────

const krStyles = `
.sf-kr { display:flex; flex-direction:column; gap:12px; min-width:0; color:var(--sf-ink); font-size:13px; line-height:1.55; }
.sf-kr h3, .sf-kr h4, .sf-kr p { margin:0; }
.sf-kr dl, .sf-kr dd, .sf-kr dt { margin:0; }
.sf-kr ul { margin:0; padding-left:18px; }
.sf-kr li { margin:2px 0; overflow-wrap:anywhere; }
.sf-kr-col { display:flex; flex-direction:column; gap:8px; min-width:0; }
.sf-kr-row { display:flex; align-items:center; flex-wrap:wrap; gap:6px; min-width:0; }
.sf-kr-head { display:flex; align-items:flex-start; justify-content:space-between; flex-wrap:wrap; gap:8px; min-width:0; }
.sf-kr-h3 { margin:0; font-size:16px; font-weight:700; letter-spacing:-0.01em; color:var(--sf-ink); }
.sf-kr-title { margin:0; font-size:14px; font-weight:700; color:var(--sf-ink); overflow-wrap:anywhere; word-break:break-word; }
.sf-kr-muted { font-size:12px; color:var(--sf-ink-3); }
.sf-kr-hint { font-size:12px; color:var(--sf-ink-3); overflow-wrap:anywhere; line-height:1.55; }
.sf-kr-meta { display:flex; flex-wrap:wrap; gap:2px 12px; font-size:12px; color:var(--sf-ink-2); min-width:0; }
.sf-kr-meta > span { overflow-wrap:anywhere; }
.sf-kr-section { display:flex; flex-direction:column; gap:8px; min-width:0; }
.sf-kr-section-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px 10px; min-width:0; }
.sf-kr-section-title { margin:0; font-size:14px; font-weight:700; color:var(--sf-ink); display:flex; align-items:center; flex-wrap:wrap; gap:6px; min-width:0; }
.sf-kr-card { min-width:0; display:flex; flex-direction:column; gap:8px; padding:11px 12px; border-radius:var(--sf-r-panel); border:1px solid var(--sf-border); background:var(--sf-surface); box-shadow:var(--sf-shadow-sm); }
.sf-kr-card[data-tone="warn"] { border-color:var(--sf-warn-border); box-shadow:inset 3px 0 0 var(--sf-warn), var(--sf-shadow-sm); padding-left:14px; }
.sf-kr-card[data-tone="danger"] { border-color:var(--sf-danger-border); box-shadow:inset 3px 0 0 var(--sf-danger), var(--sf-shadow-sm); padding-left:14px; }
.sf-kr-card[data-tone="ok"] { border-color:var(--sf-ok-border); box-shadow:inset 3px 0 0 var(--sf-ok), var(--sf-shadow-sm); padding-left:14px; }
.sf-kr-card[data-tone="accent"] { box-shadow:inset 3px 0 0 var(--sf-zone-accent), var(--sf-shadow-sm); padding-left:14px; }
.sf-kr-empty { align-items:center; text-align:center; padding:18px 12px; }
.sf-kr-stats { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 118px), 1fr)); gap:8px; min-width:0; }
.sf-kr-stat { display:flex; flex-direction:column; gap:2px; min-width:0; padding:9px 10px; border-radius:8px; border:1px solid var(--sf-border); background:var(--sf-surface); }
.sf-kr-stat[data-tone="warn"] { border-color:var(--sf-warn-border); background:var(--sf-warn-soft); }
.sf-kr-stat[data-tone="ok"] { border-color:var(--sf-ok-border); background:var(--sf-ok-soft); }
.sf-kr-stat-label { font-size:12px; font-weight:600; color:var(--sf-ink-2); }
.sf-kr-stat-num { font-family:var(--sf-font-mono); font-size:22px; font-weight:700; line-height:1.15; color:var(--sf-ink); font-variant-numeric:tabular-nums; }
.sf-kr-stat-hint { font-size:11px; line-height:1.4; color:var(--sf-ink-3); overflow-wrap:anywhere; }
.sf-kr-alert { padding:7px 9px; border-radius:7px; border:1px solid transparent; font-size:12.5px; line-height:1.55; overflow-wrap:anywhere; min-width:0; }
.sf-kr-alert[data-tone="warn"] { color:var(--sf-ink); background:var(--sf-warn-soft); border-color:var(--sf-warn-border); }
.sf-kr-alert[data-tone="danger"] { color:var(--sf-danger); background:var(--sf-danger-soft); border-color:var(--sf-danger-border); }
.sf-kr-alert[data-tone="ok"] { color:var(--sf-ok); background:var(--sf-ok-soft); border-color:var(--sf-ok-border); }
.sf-kr-alert[data-tone="info"] { color:var(--sf-ink-2); background:var(--sf-surface-well); border-color:var(--sf-hairline); }
.sf-kr-filter { display:flex; flex-wrap:wrap; gap:5px; }
.sf-kr-filter .sf-btn { border-color:transparent; background:transparent; color:var(--sf-ink-2); }
.sf-kr-filter .sf-btn:hover:not(:disabled) { background:var(--sf-hairline); color:var(--sf-ink); border-color:transparent; }
.sf-kr-filter .sf-btn[aria-pressed="true"] { color:var(--sf-zone-accent); background:var(--sf-zone-soft); border-color:var(--sf-zone-line); }
.sf-kr-group-head { display:flex; flex-direction:column; gap:2px; min-width:0; padding-top:2px; }
.sf-kr-group-title { margin:0; font-size:13px; font-weight:700; color:var(--sf-ink); display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
.sf-kr-kv { display:grid; grid-template-columns:max-content minmax(0, 1fr); gap:3px 8px; font-size:12.5px; align-items:start; min-width:0; }
.sf-kr-k { color:var(--sf-ink-3); white-space:nowrap; }
.sf-kr-v { min-width:0; color:var(--sf-ink); white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word; }
.sf-kr-form { display:flex; flex-direction:column; gap:8px; min-width:0; padding:10px; border-radius:8px; border:1px solid var(--sf-hairline); background:var(--sf-surface-subtle); }
.sf-kr-form .sf-input, .sf-kr-form .sf-select-wrap, .sf-kr-form .sf-textarea { width:100%; }
.sf-kr-field { display:flex; flex-direction:column; gap:3px; min-width:0; }
.sf-kr-label { font-size:12px; font-weight:600; color:var(--sf-ink-2); }
.sf-kr-req { color:var(--sf-danger); }
.sf-kr-fieldset { border:0; margin:0; padding:0; min-width:0; display:flex; flex-direction:column; gap:4px; }
.sf-kr-check { display:inline-flex; align-items:center; gap:5px; font-size:12.5px; color:var(--sf-ink); cursor:pointer; }
.sf-kr-checks { display:flex; flex-wrap:wrap; gap:5px 14px; align-items:center; }
.sf-kr-form-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 140px), 1fr)); gap:8px; min-width:0; }
.sf-kr-grow { flex:1 1 180px; min-width:0; }
.sf-kr-inline-confirm { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:7px 9px; border-radius:7px; background:var(--sf-danger-soft); border:1px solid var(--sf-danger-border); font-size:12.5px; }
.sf-kr-root { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:6px; padding:8px 9px; border-radius:7px; border:1px solid var(--sf-hairline); background:var(--sf-surface-subtle); min-width:0; }
.sf-kr-code { font-family:var(--sf-font-mono); font-size:11.5px; line-height:1.5; color:var(--sf-ink-3); overflow-wrap:anywhere; word-break:break-all; }
.sf-kr-evidence-panel { padding-top:2px; border-top:1px dashed var(--sf-hairline); }
.sf-kr-evidence { display:flex; flex-direction:column; gap:6px; min-width:0; padding:8px 9px; border-radius:7px; border:1px solid var(--sf-hairline); background:var(--sf-surface-subtle); }
.sf-kr-evidence[data-lifecycle="submitted"] { border-color:var(--sf-warn-border); }
.sf-kr-evidence[data-changed="true"] { border-color:var(--sf-danger-border); background:var(--sf-danger-soft); }
.sf-kr-pre { white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-word; min-width:0; }
.sf-kr-history > summary { cursor:pointer; }
@media (max-width: 420px) {
  .sf-kr-card { padding:9px; }
  .sf-kr-card[data-tone] { padding-left:11px; }
  .sf-kr-kv { grid-template-columns:minmax(0, 1fr); gap:0 0; }
  .sf-kr-k { margin-top:4px; font-weight:600; }
  .sf-kr-k:first-child { margin-top:0; }
}
`;

export default KrGovernancePanel;
