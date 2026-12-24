/**
 * Incremental official deliverable-card actions: 收进书房 / 提交为项目成果.
 *
 * Registered via `ctx.slots.inject('deliverables.file.actions', ...)`; never replaces the official
 * card content. Every callback body is wrapped in try/catch so a failure can never escape into
 * the host (which would permanently retire the inject). Returns an idempotent disposer.
 */
import { createElement, useState } from "react";
import type { ReactElement } from "react";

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
