/**
 * Incremental official deliverable-card actions: 收进书房 / 提交为项目成果.
 *
 * Registered via `ctx.slots.inject('deliverables.file.actions', ...)`; never replaces the official
 * card content. Every callback body is wrapped in try/catch so a failure can never escape into
 * the host (which would permanently retire the inject). Returns an idempotent disposer.
 */
import { createElement, useRef, useState } from "react";
import type { ReactElement } from "react";
import { SessionForwardDialog } from "./SessionForwardDialog.tsx";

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

/**
 * DSH native deliverable/changed file card action (IN-2026-12-28-019).
 *
 * Owner rule: on DSH file display cards keep ONLY「转发」(drop 收进书房 / 存到项目资料 / 提交为成果),
 * styled as an official compact share icon button (IN-014 native look, same glyph as MessageForwardAction),
 * opening the「转到会话」SessionForwardDialog (IN-013/014: real sessions, composer draft only, never auto-send).
 *
 * On click it also resolves the actionUrl coordinates once via the read-only backend route into the real
 * file name and absolute path so the target session receives an actionable file reference, never a bare
 * internal `api/present.open` URL. Mounting a card performs zero network requests.
 */
export const DELIVERABLE_RESOLVE_FORWARD_URL = "/superfish/api/v3/artifacts/resolve-presented-ref";

/** Extract owning host sessionId from `api/present.open?sessionId=...` coordinates (host does not pass sessionId prop). */
export function deliverableSessionIdFromActionUrl(actionUrl: string): string | null {
  try {
    const q = actionUrl.indexOf("?");
    if (q < 0) return null;
    const sid = new URLSearchParams(actionUrl.slice(q + 1)).get("sessionId")?.trim() ?? "";
    return sid.length > 0 ? sid : null;
  } catch {
    return null;
  }
}

function deliverableFileBasename(p: string): string {
  const seg = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return seg.length > 0 ? seg[seg.length - 1] : p;
}

export function buildDeliverableForwardText(input: {
  readonly fileName?: string | null;
  readonly absolutePath?: string | null;
  readonly relativePath?: string | null;
  readonly actionUrl: string;
  readonly description?: string | null;
}): string {
  const abs = (input.absolutePath ?? "").trim() || (input.relativePath ?? "").trim();
  if (abs) {
    const name = (input.fileName ?? "").trim() || deliverableFileBasename(abs);
    const lines = [`文件：${name}`, `路径：${abs}`];
    const desc = (input.description ?? "").trim();
    if (desc) lines.push(`说明：${desc.slice(0, 200)}`);
    return lines.join("\n");
  }
  const fallbackName = (input.fileName ?? "").trim();
  return fallbackName ? `文件：${fallbackName}\n原始文件引用：${input.actionUrl}` : `原始文件引用：${input.actionUrl}`;
}

export function DeliverableFileActionButtons(props: DeliverableFileActionSlotProps & { readonly variant: "file" | "review" }): ReactElement | null {
  const [forwardOpen, setForwardOpen] = useState(false);
  const [forwardText, setForwardText] = useState("");
  const [resolveHint, setResolveHint] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const resolveSeqRef = useRef(0);

  if (!props.actionUrl) return null;
  const actionUrl = props.actionUrl;
  const blocked = props.pending === true;
  const hostSessionId = deliverableSessionIdFromActionUrl(actionUrl) ?? props.sessionId ?? null;
  const fallbackLabel = props.fileName?.trim() || "";

  const handleOpenForward = (event: { stopPropagation?: () => void }): void => {
    event?.stopPropagation?.();
    if (blocked) return;
    const seq = ++resolveSeqRef.current;
    setForwardText(buildDeliverableForwardText({ fileName: fallbackLabel || null, actionUrl }));
    setResolveHint(null);
    setResolving(true);
    setForwardOpen(true);

    // Resolve real file name/absolute path lazily once per click; block draft/copy until resolution settles
    // so the target composer never receives a bare internal URL by racing ahead of the resolve request.
    void (async () => {
      try {
        const url = `${DELIVERABLE_RESOLVE_FORWARD_URL}?actionUrl=${encodeURIComponent(actionUrl)}`;
        const res = await fetch(url, { method: "GET", headers: { accept: "application/json" } });
        if (!res || res.ok !== true) throw new Error("resolve failed");
        const body = (await res.json()) as { ok?: unknown; data?: Record<string, unknown> | null } | null;
        if (resolveSeqRef.current !== seq) return;
        const data = body && body.ok === true && body.data && typeof body.data === "object" ? body.data : null;
        const absPath = data && typeof data.absolutePath === "string" ? data.absolutePath.trim() : "";
        if (data && data.resolved === true && absPath) {
          setForwardText(buildDeliverableForwardText({
            fileName: typeof data.fileName === "string" ? data.fileName : null,
            absolutePath: absPath,
            relativePath: typeof data.relativePath === "string" ? data.relativePath : null,
            actionUrl,
            description: typeof data.description === "string" ? data.description : null,
          }));
          setResolveHint(null);
        } else {
          setResolveHint("未能自动读取该文件的本地路径，已附上内部来源引用；放入草稿后可在目标会话输入框中改为文件路径。");
        }
      } catch {
        if (resolveSeqRef.current !== seq) return;
        setResolveHint("未能自动读取该文件的本地路径，已附上内部来源引用；放入草稿后可在目标会话输入框中改为文件路径。");
      } finally {
        if (resolveSeqRef.current === seq) setResolving(false);
      }
    })();
  };

  return createElement(
    "span",
    {
      "data-testid": "native-deliverable-actions",
      className: props.className,
      style: { display: "inline-flex", alignItems: "center", flex: "none" },
    },
    createElement("style", null,
      ".sf-deliv-fwd-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:6px;border:0;border-radius:var(--dsw-radius-sm, 6px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;box-sizing:border-box;}" +
      ".sf-deliv-fwd-btn svg{flex:none;width:16px;height:16px;}" +
      ".sf-deliv-fwd-btn:disabled{opacity:0.45;cursor:not-allowed;}" +
      "@media (hover: hover){.sf-deliv-fwd-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}}" +
      ".sf-deliv-fwd-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));outline-offset:1px;}"),
    createElement(
      "button",
      {
        type: "button",
        className: "sf-deliv-fwd-btn",
        "data-testid": "native-deliverable-forward",
        "aria-label": "转发",
        title: "转发",
        disabled: blocked,
        onClick: handleOpenForward,
      },
      createElement(
        "svg",
        { viewBox: "0 0 16 16", fill: "none", strokeWidth: 1.2, "aria-hidden": "true" },
        createElement("path", {
          vectorEffect: "non-scaling-stroke",
          strokeLinejoin: "round",
          d: "M14.1256 7.58723C14.3483 7.81942 14.3482 8.18589 14.1254 8.41799L8.6646 14.1077C8.53985 14.2377 8.32031 14.1494 8.32031 13.9692L8.32035 10.2039C8.32035 10.1943 8.31534 10.1864 8.30592 10.1849C8.08306 10.148 5.30067 9.7729 1.50993 13.2904C1.49711 13.3023 1.47561 13.2943 1.4757 13.2768C1.49273 9.87168 3.42001 5.07166 8.29999 5.05835C8.31103 5.05832 8.32035 5.04937 8.32035 5.03832L8.32031 2.03109C8.32031 1.85088 8.53993 1.76259 8.66466 1.89266L14.1256 7.58723Z",
          stroke: "currentColor",
        }),
      ),
    ),
    createElement(SessionForwardDialog, {
      open: forwardOpen,
      selectedText: forwardText || buildDeliverableForwardText({ fileName: fallbackLabel || null, actionUrl }),
      sourceLabel: props.variant === "review" ? "变更文件" : "官方交付文件",
      currentHostSessionId: hostSessionId,
      apiBase: props.apiBase,
      noticeHint: resolveHint,
      resolving,
      onClose: () => setForwardOpen(false),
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
