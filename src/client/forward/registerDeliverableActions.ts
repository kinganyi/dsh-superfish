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
import { useForwardTargets } from "../native-slots/useForwardTargets.ts";
import { ForwardDialog } from "./ForwardDialog.tsx";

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

/** Owner props the host passes to every `deliverables.*.file.actions` entry. */
export interface DeliverableFileActionSlotProps {
  readonly actionUrl?: string;
  readonly available?: boolean;
  readonly pending?: boolean;
  readonly onAction?: (action: "open" | "reveal", application?: string) => unknown;
  readonly sessionId?: string;
  readonly apiBase?: string;
  readonly className?: string;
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
  const targets = useForwardTargets(props.sessionId, props.available !== false && Boolean(props.actionUrl));

  if (props.available === false) return null;
  if (!props.actionUrl) return null;
  const blocked = props.pending === true || busy !== null;

  const collect = async (): Promise<void> => {
    if (blocked) return;
    setBusy("collect");
    setFeedback(null);
    try {
      if (!targets.projectKey) {
        setFeedback("没有找到所属项目，请先确认会话已绑定项目");
        return;
      }
      await postDeliverableAction(DELIVERABLE_LIBRARY_URL, {
        action: "save",
        projectId: targets.projectKey,
        input: {
          kind: "document",
          title: props.variant === "review" ? "变更文件" : "官方交付文件",
          location: props.actionUrl,
          note: "来自官方交付卡的文件链接",
        },
      });
      setFeedback(props.variant === "review" ? "已存到项目资料" : "已收进书房");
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
      await postDeliverableAction(DELIVERABLE_FROM_PRESENTED_REF_URL, {
        action: "submit_artifact",
        ...(targets.projectKey ? { projectId: targets.projectKey } : {}),
        input: { actionUrl: props.actionUrl },
      });
      setFeedback("已提交为项目成果");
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
      selectedText: `${props.variant === "review" ? "变更文件" : "官方交付文件"}：${props.actionUrl}`,
      sourceLabel: props.variant === "review" ? "官方变更文件" : "官方交付文件",
      sourceSessionUid: targets.sessionUid ?? undefined,
      apiBase: props.apiBase,
      peers: targets.peers,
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
