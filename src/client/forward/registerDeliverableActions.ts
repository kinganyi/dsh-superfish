/**
 * Incremental official deliverable-card actions: 收进书房 / 提交为项目成果.
 *
 * Registered via `ctx.slots.inject('deliverables.file.actions', ...)`; never replaces the official
 * card content. Every callback body is wrapped in try/catch so a failure can never escape into
 * the host (which would permanently retire the inject). Returns an idempotent disposer.
 */
import { createElement, useState } from "react";
import type { ReactElement } from "react";
import { sample2FetchJson } from "./sample2-client.ts";
import { forwardTargetsNotice, useForwardTargets } from "../native-slots/useForwardTargets.ts";
import { ForwardDialog } from "./ForwardDialog.tsx";
import { invalidateByPrefix, invalidateTags } from "../cache.ts";

export const DELIVERABLES_FILE_ACTIONS_SLOT = "deliverables.file.actions";

export interface Sample2DeliverableFile {
  readonly fileName?: string;
  readonly filePath?: string;
  readonly actionUrl?: string;
}

export interface Sample2DeliverableActionHandlers {
  readonly apiBase?: string;
  readonly onCollectToStudy?: (file: Sample2DeliverableFile) => void | Promise<void>;
  readonly onSubmitAsArtifact?: (file: Sample2DeliverableFile) => void | Promise<void>;
}

export interface DeliverableActionsProps extends Sample2DeliverableActionHandlers, Sample2DeliverableFile {
  readonly className?: string;
}

export type DeliverableActionContribution = ((props?: DeliverableActionsProps) => ReactElement) & {
  readonly id: string;
  readonly component: (props?: DeliverableActionsProps) => ReactElement;
};

async function defaultActionRequest(
  apiBase: string | undefined,
  action: "collect_to_study" | "submit_artifact",
  file: Sample2DeliverableFile,
): Promise<void> {
  const base = apiBase ?? "/superfish/api/v3";
  const res = await fetch(`${base}/deliverables/actions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      action,
      fileName: file.fileName,
      filePath: file.filePath,
      actionUrl: file.actionUrl,
    }),
  });
  if (res && typeof res === "object" && "ok" in res && (res as Response).ok === false) {
    throw new Error("action request failed");
  }
}

export function DeliverableActions(props: DeliverableActionsProps): ReactElement {
  const [busy, setBusy] = useState<"collect" | "artifact" | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const file: Sample2DeliverableFile = {
    fileName: props.fileName,
    filePath: props.filePath,
    actionUrl: props.actionUrl,
  };

  const run = async (kind: "collect" | "artifact"): Promise<void> => {
    if (busy) return;
    setBusy(kind);
    setFeedback(null);
    try {
      if (kind === "collect") {
        if (props.onCollectToStudy) await props.onCollectToStudy(file);
        else await defaultActionRequest(props.apiBase, "collect_to_study", file);
        setFeedback("已收进书房");
      } else {
        if (props.onSubmitAsArtifact) await props.onSubmitAsArtifact(file);
        else await defaultActionRequest(props.apiBase, "submit_artifact", file);
        setFeedback("已提交为项目成果");
      }
    } catch {
      setFeedback("操作未完成，请稍后再试");
    } finally {
      setBusy(null);
    }
  };

  return createElement(
    "span",
    {
      "data-testid": "sample2-deliverable-actions",
      className: props.className,
      style: { display: "inline-flex", alignItems: "center", gap: 6 },
    },
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "sample2-deliverable-collect",
        disabled: busy !== null,
        onClick: () => void run("collect"),
      },
      "收进书房",
    ),
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "sample2-deliverable-submit",
        disabled: busy !== null,
        onClick: () => void run("artifact"),
      },
      "提交为项目成果",
    ),
    feedback
      ? createElement("span", { "data-testid": "sample2-deliverable-feedback", role: "status" }, feedback)
      : null,
  );
}

function buildContribution(handlers: Sample2DeliverableActionHandlers): DeliverableActionContribution {
  const component = (props?: DeliverableActionsProps): ReactElement =>
    createElement(DeliverableActions, { ...handlers, ...(props ?? {}) });
  const contribution = component as DeliverableActionContribution;
  (contribution as { id: string }).id = "superfish-sample2-deliverable-actions";
  (contribution as { component: typeof component }).component = component;
  return contribution;
}

interface SlotsLike {
  inject?: (slotName: string, factory: () => unknown) => unknown;
  register?: (options: Record<string, unknown>, component: unknown) => unknown;
}

/**
 * Register the incremental actions on the official deliverable-card footer slot.
 * Never throws; always returns an idempotent disposer.
 */
export function registerSample2DeliverableActions(
  ctx: unknown,
  handlers: Sample2DeliverableActionHandlers = {},
): () => void {
  let disposed = false;
  const noop = (): void => {};
  try {
    const slots = (ctx as { slots?: SlotsLike } | null | undefined)?.slots;
    if (!slots || typeof slots.inject !== "function") return noop;
    let innerDispose: unknown;
    try {
      innerDispose = slots.inject(DELIVERABLES_FILE_ACTIONS_SLOT, () => {
        try {
          const contribution = buildContribution(handlers);
          if (typeof slots.register === "function") {
            return slots.register(
              {
                name: DELIVERABLES_FILE_ACTIONS_SLOT,
                id: "superfish-sample2-deliverable-actions",
                order: 20,
                label: () => "SuperFish 交付卡动作",
              },
              contribution,
            );
          }
          return contribution;
        } catch {
          return null;
        }
      });
    } catch {
      return noop;
    }
    return (): void => {
      if (disposed) return;
      disposed = true;
      try {
        if (typeof innerDispose === "function") (innerDispose as () => void)();
      } catch {
        /* disposer must never throw */
      }
    };
  } catch {
    return noop;
  }
}

export const DELIVERABLES_REVIEW_FILE_ACTIONS_SLOT = "deliverables.review.file.actions";
export const NATIVE_DELIVERABLE_FILE_ACTIONS_ID = "superfish-artifact-actions";
export const NATIVE_DELIVERABLE_REVIEW_FILE_ACTIONS_ID = "superfish-changed-file-actions";
/** The planned-from-presented-ref route is owned by the host routes package (not yet mounted). */
export const DELIVERABLE_FROM_PRESENTED_REF_URL = "/superfish/api/v3/artifacts/from-presented-ref";
export const DELIVERABLE_LIBRARY_URL = "/superfish/api/library";
export const DELIVERABLE_KNOWLEDGE_DOCS_URL = "/superfish/api/n1/knowledge/docs";

/** Owner props the host passes to every `deliverables.*.file.actions` entry. */
export interface DeliverableFileActionSlotProps {
  readonly actionUrl?: string;
  readonly available?: boolean;
  readonly pending?: boolean;
  readonly onAction?: (action: "open" | "reveal", application?: string) => unknown;
  readonly sessionId?: string;
  readonly apiBase?: string;
  readonly className?: string;
  /** Optional real file name when the host provides one; otherwise derived from the coordinates. */
  readonly fileName?: string;
}

interface DeliverableActionBody {
  readonly action: string;
  readonly projectId?: string;
  readonly input?: Record<string, unknown>;
}

async function postDeliverableAction<T>(url: string, body: DeliverableActionBody): Promise<T> {
  return sample2FetchJson<T>(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) return error.message;
  return fallback;
}

/** Keep a backend error message but drop control chars / absolute paths and cap the length. */
function sanitizeDeliverableError(raw: unknown, fallback: string): string {
  let text = "";
  if (typeof raw === "string") text = raw.trim();
  else if (raw && typeof raw === "object" && typeof (raw as { message?: unknown }).message === "string") {
    text = (raw as { message: string }).message.trim();
  }
  if (!text) return fallback;
  return text.replace(/\s+/g, " ").replace(/[A-Za-z]:\\[^\s]+/g, "[本地路径]").slice(0, 200);
}

function deliverableCoordinates(actionUrl: string): { sessionId: string; seq: string; index: string; kind: string } {
  const q = actionUrl.indexOf("?");
  const pathPart = q >= 0 ? actionUrl.slice(0, q) : actionUrl;
  const sp = new URLSearchParams(q >= 0 ? actionUrl.slice(q + 1) : "");
  return {
    sessionId: sp.get("sessionId") ?? "",
    seq: sp.get("seq") ?? "",
    index: sp.get("index") ?? "",
    kind: pathPart.includes("changes.open") ? "变更文件" : "交付文件",
  };
}

/**
 * W4 M2 FE O3: the host only passes `actionUrl` (coordinates), never a file name. Build a
 * stable, real name from the coordinates instead of a hard-coded generic label; a host
 * supplied fileName always wins when present.
 */
export function deliverableTitleFromActionUrl(actionUrl: string): string {
  const c = deliverableCoordinates(actionUrl);
  const parts = [c.kind];
  if (c.sessionId) parts.push(c.sessionId);
  if (c.seq) parts.push(`第 ${c.seq} 条`);
  if (c.index) parts.push(`第 ${c.index} 项`);
  return parts.join(" · ");
}

function knowledgeRelPath(title: string): string {
  const safe = title.replace(/[<>:"|?*\\]/g, "_").replace(/\s+/g, "-").slice(0, 72) || "交付文件";
  return `交付收藏/${safe}-${Date.now()}.md`;
}

export type DeliverableArtifactSubmitOutcome =
  | { readonly ok: true; readonly deliveryId: string }
  | { readonly ok: false; readonly message: string };

function pickDeliveryId(data: Record<string, unknown>): string | null {
  for (const key of ["deliveryId", "artifactId", "deliverableId", "recordId", "id"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

async function readPayload(response: Response): Promise<unknown> {
  try {
    const raw = response as unknown as { json?: () => Promise<unknown>; text?: () => Promise<string> };
    if (typeof raw.json === "function") return await raw.json();
    if (typeof raw.text === "function") {
      const text = await raw.text();
      return text.length > 0 ? JSON.parse(text) : null;
    }
  } catch {
    /* fall through to null */
  }
  return null;
}

/**
 * W4 M2 FE R1: strictly validate the from-presented-ref response.
 * Contract with the backend: success => HTTP 2xx + `{ ok: true, data: { saved: true, deliveryId } }`;
 * failure => non-2xx + `{ ok: false, error: { code, message } }`. A bare `{saved:true}` is NOT success.
 */
export async function submitPresentedRefArtifact(
  actionUrl: string,
  projectId: string,
): Promise<DeliverableArtifactSubmitOutcome> {
  let response: Response;
  try {
    response = await fetch(DELIVERABLE_FROM_PRESENTED_REF_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "submit_artifact", projectId, input: { actionUrl } }),
    });
  } catch {
    return { ok: false, message: "无法连接服务，请稍后重试" };
  }
  const payload = await readPayload(response);
  const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (response.ok !== true) {
    const message = rec && rec.error ? sanitizeDeliverableError(rec.error, "") : "";
    return { ok: false, message: message || sanitizeDeliverableError(rec?.message, `提交为成果未成功（HTTP ${response.status}）`) };
  }
  if (rec && rec.ok === false) {
    return { ok: false, message: sanitizeDeliverableError(rec.error ?? rec.message, "提交为成果未成功，请稍后再试") };
  }
  const data = rec && rec.ok === true && rec.data && typeof rec.data === "object"
    ? (rec.data as Record<string, unknown>)
    : rec;
  if (!data) return { ok: false, message: "提交为成果未成功：返回内容为空" };
  if (data.saved === false) return { ok: false, message: "提交为成果未成功，请稍后再试" };
  const deliveryId = pickDeliveryId(data);
  if (!deliveryId) return { ok: false, message: "提交返回缺少真实成果编号，未确认成功" };
  return { ok: true, deliveryId };
}

/** W4 M2 FE R1: after a confirmed submit, invalidate the real outcome list caches (N3). */
function invalidateAfterArtifactSubmit(projectId: string): void {
  try {
    invalidateTags([`project:${projectId}:outcomes`, "outcomes"]);
  } catch {
    /* cache invalidation must never flip a success result */
  }
  try {
    invalidateByPrefix(["/outcomes", "/deliveries", "/key-results", "/projects"]);
  } catch {
    /* best effort */
  }
}

/**
 * The production contribution for `deliverables.file.actions` / `deliverables.review.file.actions`.
 * It honors the host's `available` / `pending` flags and never calls a fake handler:
 *  - 收进书房 / 存到项目资料 -> the real `/superfish/api/library` save mutation (document record
 *    referencing the official actionUrl; the browser never sends a raw disk path);
 *  - 提交为成果 -> the planned `/superfish/api/v3/artifacts/from-presented-ref` route;
 *  - 转发 -> the existing ForwardDialog (its real POST /superfish/api/v3/forward).
 */
export function DeliverableFileActionButtons(props: DeliverableFileActionSlotProps & { readonly variant: "file" | "review" }): ReactElement | null {
  const [busy, setBusy] = useState<"collect" | "artifact" | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [forwardOpen, setForwardOpen] = useState(false);
  // O4: `available` only means "the local desktop can open this file". These actions are
  // pure backend / HTTP calls and must render on remote execution hosts too.
  const targets = useForwardTargets(props.sessionId, Boolean(props.actionUrl));

  if (!props.actionUrl) return null;
  const actionUrl = props.actionUrl;
  const blocked = props.pending === true || busy !== null;
  const projectId = targets.projectId ?? targets.projectKey ?? null;
  const title = props.fileName?.trim() || deliverableTitleFromActionUrl(actionUrl);

  const invalidateKnowledge = (): void => {
    try {
      invalidateTags(["knowledge:vault", "knowledge:tree", "knowledge:tags", "knowledge:graph", "knowledge:broken-links"]);
      invalidateByPrefix(["/knowledge", "/vault"]);
    } catch {
      /* best effort */
    }
  };

  const collect = async (): Promise<void> => {
    if (blocked) return;
    setBusy("collect");
    setFeedback(null);
    try {
      if (!projectId) {
        setFeedback("没有找到所属项目，请先确认会话已绑定项目");
        return;
      }
      if (props.variant === "file") {
        // O3: 「收进书房」 must create a real vault (knowledge) document — not a library metadata row.
        const coordinates = deliverableCoordinates(actionUrl);
        const bodyMarkdown = [
          `# ${title}`,
          "",
          "- 来源：官方交付卡",
          `- 来源地址：${actionUrl}`,
          `- 会话：${coordinates.sessionId || "当前会话"}`,
          `- 定位：第 ${coordinates.seq || "?"} 条 · 第 ${coordinates.index || "?"} 项`,
          "",
          "本文档由官方交付卡「收进书房」建立，记录这份交付文件的来源快照。",
        ].join("\n");
        const created = await sample2FetchJson<Record<string, unknown>>(DELIVERABLE_KNOWLEDGE_DOCS_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title, relPath: knowledgeRelPath(title), bodyMarkdown }),
        });
        if (!created || typeof created !== "object" || typeof (created as { id?: unknown }).id !== "string") {
          throw new Error("书房没有返回文档编号，未确认收进书房");
        }
        invalidateKnowledge();
        setFeedback(`已收进书房：${title}`);
      } else {
        await postDeliverableAction(DELIVERABLE_LIBRARY_URL, {
          action: "save",
          projectId,
          input: {
            kind: "document",
            title,
            location: actionUrl,
            note: `来自官方交付卡的文件链接 · ${actionUrl}`,
          },
        });
        try {
          invalidateByPrefix(["/library", "/projects"]);
        } catch {
          /* best effort */
        }
        setFeedback("已存到项目资料");
      }
    } catch (error) {
      setFeedback(errorText(error, "操作未完成，请稍后再试"));
    } finally {
      setBusy(null);
    }
  };

  const submitArtifact = async (): Promise<void> => {
    if (blocked) return;
    setBusy("artifact");
    setFeedback(null);
    try {
      if (!projectId) {
        setFeedback("未识别所属项目，请先选择项目");
        return;
      }
      const outcome = await submitPresentedRefArtifact(actionUrl, projectId);
      if (!outcome.ok) {
        setFeedback(outcome.message);
        return;
      }
      invalidateAfterArtifactSubmit(projectId);
      setFeedback(`已提交为项目成果（成果编号：${outcome.deliveryId}）`);
    } catch (error) {
      setFeedback(errorText(error, "提交为成果未成功，请稍后再试"));
    } finally {
      setBusy(null);
    }
  };

  const buttonStyle = { fontSize: 15, padding: "2px 8px", cursor: blocked ? "not-allowed" : "pointer" } as const;

  return createElement(
    "span",
    {
      "data-testid": "native-deliverable-actions",
      className: props.className,
      style: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 15 },
    },
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "native-deliverable-collect",
        disabled: blocked,
        onClick: () => void collect(),
        style: buttonStyle,
      },
      props.variant === "review" ? "存到项目资料" : "收进书房",
    ),
    props.variant === "file"
      ? createElement(
          "button",
          {
            type: "button",
            "data-testid": "native-deliverable-submit",
            disabled: blocked,
            onClick: () => void submitArtifact(),
            style: buttonStyle,
          },
          "提交为成果",
        )
      : null,
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "native-deliverable-forward",
        disabled: blocked,
        onClick: () => setForwardOpen(true),
        style: buttonStyle,
      },
      "转发",
    ),
    props.pending === true
      ? createElement("span", { "data-testid": "native-deliverable-pending", role: "status", style: { fontSize: 15 } }, "处理中…")
      : null,
    feedback
      ? createElement("span", { "data-testid": "native-deliverable-feedback", role: "status", style: { fontSize: 15 } }, feedback)
      : null,
    createElement(ForwardDialog, {
      open: forwardOpen,
      selectedText: `${props.variant === "review" ? "变更文件" : "官方交付文件"}：${actionUrl}`,
      sourceLabel: props.variant === "review" ? "官方变更文件" : "官方交付文件",
      sourceSessionUid: targets.sessionUid ?? undefined,
      apiBase: props.apiBase,
      peers: targets.peers,
      targetsNotice: forwardTargetsNotice(targets),
      onClose: () => setForwardOpen(false),
      onDone: () => setForwardOpen(false),
    }),
  );
}

export function DeliverableFileActionsSlot(props: DeliverableFileActionSlotProps): ReactElement | null {
  return createElement(DeliverableFileActionButtons, { ...props, variant: "file" });
}

export function DeliverableReviewFileActionsSlot(props: DeliverableFileActionSlotProps): ReactElement | null {
  return createElement(DeliverableFileActionButtons, { ...props, variant: "review" });
}

interface NativeDeliverableSlotsLike {
  inject?: (name: string, factory: () => unknown) => unknown;
  register?: (options: Record<string, unknown>, component: unknown) => unknown;
}

/**
 * Register both official deliverable file action slots. Same isolation discipline as the
 * sample helper above: every callback is guarded and the returned disposer is idempotent.
 */
export function registerNativeDeliverableActions(ctx: unknown): () => void {
  let disposed = false;
  const disposers: Array<() => void> = [];
  const slots = (ctx as { slots?: NativeDeliverableSlotsLike } | null | undefined)?.slots;
  if (!slots || typeof slots.inject !== "function") return () => {};
  const add = (slot: string, id: string, component: unknown): void => {
    try {
      const outer = slots.inject!(slot, () => {
        try {
          return typeof slots.register === "function"
            ? slots.register({ name: slot, id, order: 60 }, component)
            : undefined;
        } catch {
          return undefined;
        }
      });
      if (typeof outer === "function") disposers.push(outer as () => void);
    } catch {
      /* one missing seat must never block the other */
    }
  };
  add(DELIVERABLES_FILE_ACTIONS_SLOT, NATIVE_DELIVERABLE_FILE_ACTIONS_ID, DeliverableFileActionsSlot);
  add(DELIVERABLES_REVIEW_FILE_ACTIONS_SLOT, NATIVE_DELIVERABLE_REVIEW_FILE_ACTIONS_ID, DeliverableReviewFileActionsSlot);
  return (): void => {
    if (disposed) return;
    disposed = true;
    for (const d of [...disposers].reverse()) {
      try {
        d();
      } catch {
        /* disposer must never throw */
      }
    }
    disposers.length = 0;
  };
}
