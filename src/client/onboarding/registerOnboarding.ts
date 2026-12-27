/**
 * Client registration entries for cold-start A and B (`registerOnboardingEntries`).
 * Mounts by PM (or future `src/client/index.tsx` wiring) — zero top-level side effects.
 *
 * Registers (each guarded with `try/catch` and idempotent disposers):
 *  1. `/sf-ingest` slash command via `ctx.commandUi.register` (falls back to `decorate` on collision).
 *  2. `conversation.chat.commandview` keyed slot `key: "sf-ingest"` -> `<IngestProgressCard>` view.
 *  3. `conversation.input.dock` non-intrusive active-run cards + the SfDialog picker host.
 *
 * The 3.0 safe default subset is exactly 1 + 2 + the dock cards. The old
 * `conversation.input.left` button (default OFF, opt in with `enableComposerLeftButton`) and
 * `conversation.input.overlay` host (default OFF, opt in with `enableInputOverlay`) are kept
 * for backwards compatibility only — the picker modal itself is a shared <SfDialog> portal.
 */
import { createElement, useEffect, useState, type ReactElement } from "react";
import { SfSurfaceScope } from "../platform/surface-scope.tsx";
import { IngestProgressCard, DirectoryIngestModal } from "./IngestProgressCard.tsx";
import { addIngestRun, removeIngestRun, requestIngestPicker, useIngestRunsSnapshot } from "./ingestRunStore.ts";

interface SlotsLike {
  inject?(name: string, factory: () => unknown): unknown;
  register?(options: Record<string, unknown>, component: unknown): unknown;
}

interface CommandUiLike {
  register?(contribution: Record<string, unknown>): unknown;
  decorate?(decoration: Record<string, unknown>): unknown;
}

export interface OnboardingRegistrationContextLike {
  readonly slots?: SlotsLike;
  get?(name: string): unknown;
  effect?(fn: () => (() => void) | void, label?: string): void;
}

export interface RegisterOnboardingOptions {
  readonly apiBase?: string;
  /** 显式开启输入框左侧「目录初建」按钮（默认关：3.0 不给输入框左右塞满）。 */
  readonly enableComposerLeftButton?: boolean;
  /** 显式开启 conversation.input.overlay 的旧宿主（默认关：大弹窗走共享 SfDialog portal）。 */
  readonly enableInputOverlay?: boolean;
  /** 非侵入的输入框上方进度停靠卡（默认开）。 */
  readonly enableDockCards?: boolean;
  /** conversation.chat.commandview 的 sf-ingest 进度卡（默认开）。 */
  readonly enableCommandView?: boolean;
  /** ctx.commandUi.register 的 sf-ingest 斜杠命令（默认开）。 */
  readonly enableCommand?: boolean;
}

export const INGEST_COMMAND_NAME = "sf-ingest";
export const INGEST_COMPOSER_BUTTON_ID = "superfish-ingest-button";
export const INGEST_PICKER_HOST_ID = "superfish-ingest-picker-host";

function safeCall(fn: () => unknown): unknown {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function makeIdempotentDisposer(raw: unknown): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (typeof raw === "function") {
      safeCall(() => (raw as () => unknown)());
    }
  };
}

function safeInject(
  slots: SlotsLike | undefined,
  slotName: string,
  registerOptions: Record<string, unknown>,
  component: unknown,
  track: (d: () => void) => void,
): void {
  if (!slots || typeof slots.inject !== "function") return;
  try {
    const outer = slots.inject(slotName, () => {
      try {
        if (typeof slots.register !== "function") return () => {};
        if (!registerOptions || typeof registerOptions !== "object") return () => {};
        const inner = slots.register(registerOptions, component);
        return makeIdempotentDisposer(inner);
      } catch {
        return () => {};
      }
    });
    track(makeIdempotentDisposer(outer));
  } catch {
    // Seat absent in this host environment.
  }
}

function extractRunIdFromNode(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const n = node as Record<string, unknown>;
  const args = typeof n["args"] === "string" ? n["args"] : "";
  const outcome = n["outcome"] !== null && typeof n["outcome"] === "object"
    ? (n["outcome"] as Record<string, unknown>)["text"]
    : undefined;
  const outcomeText = typeof outcome === "string" ? outcome : "";
  for (const src of [args, outcomeText]) {
    const m = src.match(/runId=([A-Za-z0-9_-]+)/);
    if (m && m[1]) return m[1];
  }
  return undefined;
}

function IngestCommandView(props: { readonly node?: unknown; readonly apiBase?: string }): ReactElement {
  const snap = useIngestRunsSnapshot();
  const fromNode = extractRunIdFromNode(props.node);
  const runIds: readonly string[] = fromNode
    ? (snap.activeRunIds.includes(fromNode) ? snap.activeRunIds : [fromNode, ...snap.activeRunIds])
    : snap.activeRunIds;

  return createElement(
    SfSurfaceScope,
    {
      density: "compact",
      zone: "library",
      surface: "card",
      children: createElement(
        "div",
        {
          onClick: (e: { stopPropagation(): void }) => e.stopPropagation(),
          style: { display: "flex", flexDirection: "column", gap: 8 },
          "data-testid": "sf-ingest-commandview",
        },
        createElement(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 8 } },
          createElement(
            "button",
            {
              type: "button",
              onClick: (e: { stopPropagation(): void }) => {
                e.stopPropagation();
                requestIngestPicker();
              },
            },
            "目录初建 · 选择目录",
          ),
        ),
        ...runIds.map((id) =>
          createElement(IngestProgressCard, {
            key: id,
            runId: id,
            apiBase: props.apiBase,
          }),
        ),
      ),
    },
  );
}

function ComposerIngestButton(props: { readonly apiBase?: string }): ReactElement {
  return createElement(
    "button",
    {
      type: "button",
      "data-testid": "composer-ingest-btn",
      "aria-label": "目录初建",
      title: "初建目录知识（/sf-ingest）",
      onClick: (e: { stopPropagation(): void }) => {
        e.stopPropagation();
        requestIngestPicker();
      },
      style: { fontSize: 15, cursor: "pointer", padding: "4px 8px", borderRadius: 6, border: "1px solid var(--sf-border, #d5e0e5)", background: "transparent", color: "inherit" },
    },
    "目录初建",
  );
}

function IngestPickerOverlayHost(props: { readonly apiBase?: string }): ReactElement | null {
  const snap = useIngestRunsSnapshot();
  const [open, setOpen] = useState(false);
  const [lastCount, setLastCount] = useState(0);

  useEffect(() => {
    if (snap.pickerRequestCount > lastCount) {
      setLastCount(snap.pickerRequestCount);
      setOpen(true);
    }
  }, [snap.pickerRequestCount, lastCount]);

  if (!open) return null;
  return createElement(DirectoryIngestModal, {
    open,
    apiBase: props.apiBase,
    onClose: () => setOpen(false),
    onRunStarted: (runId: string) => {
      addIngestRun(runId);
    },
  });
}

function IngestDockCards(props: { readonly apiBase?: string }): ReactElement | null {
  const snap = useIngestRunsSnapshot();
  if (snap.activeRunIds.length === 0) return null;
  return createElement(
    "div",
    {
      style: { display: "flex", flexDirection: "column", gap: 8, padding: "4px 0" },
      onClick: (e: { stopPropagation(): void }) => e.stopPropagation(),
      "data-testid": "ingest-dock-cards",
    },
    ...snap.activeRunIds.map((id) =>
      createElement(
        "div",
        { key: id, style: { position: "relative" } },
        createElement(
          "button",
          {
            type: "button",
            "aria-label": "收起这张进度卡",
            onClick: (e: { stopPropagation(): void }) => {
              e.stopPropagation();
              removeIngestRun(id);
            },
            style: { position: "absolute", top: 8, right: 12, zIndex: 2, fontSize: 15, cursor: "pointer", border: 0, background: "transparent" },
          },
          "收起",
        ),
        createElement(IngestProgressCard, { runId: id, apiBase: props.apiBase }),
      ),
    ),
  );
}

export function registerOnboardingEntries(
  ctx: OnboardingRegistrationContextLike | null | undefined,
  options?: RegisterOnboardingOptions,
): () => void {
  const disposers: Array<() => void> = [];
  let disposed = false;

  const disposeAll = makeIdempotentDisposer(() => {
    if (disposed) return;
    disposed = true;
    for (const d of [...disposers].reverse()) {
      try {
        d();
      } catch {
        // Never throw during disposal.
      }
    }
    disposers.length = 0;
  });
  const track = (d: () => void): void => {
    if (disposed) d();
    else disposers.push(d);
  };

  if (!ctx || typeof ctx !== "object") return disposeAll;

  const apiBase = options?.apiBase;

  // 1. Keyed commandview for `sf-ingest` command rows (`CommandNodeView` dispatches `entryKey: command.name`).
  if (options?.enableCommandView !== false) {
    safeInject(
      ctx.slots,
      "conversation.chat.commandview",
      { name: "conversation.chat.commandview", key: INGEST_COMMAND_NAME },
      (props: { node?: unknown }) => createElement(IngestCommandView, { node: props?.node, apiBase }),
      track,
    );
  }

  // 2. Composer left toolbar button 「目录初建」 — legacy opt-in only (3.0 default off).
  if (options?.enableComposerLeftButton === true) {
    safeInject(
      ctx.slots,
      "conversation.input.left",
      { name: "conversation.input.left", id: INGEST_COMPOSER_BUTTON_ID, order: 30 },
      () => createElement(ComposerIngestButton, { apiBase }),
      track,
    );
  }

  // 3. Input overlay picker modal host — legacy opt-in only (default off; the shared
  //    SfDialog portal below carries the same DirectoryIngestModal without an overlay seat).
  if (options?.enableInputOverlay === true) {
    safeInject(
      ctx.slots,
      "conversation.input.overlay",
      { name: "conversation.input.overlay", id: "superfish-ingest-picker", order: 25 },
      () => createElement(IngestPickerOverlayHost, { apiBase }),
      track,
    );
  }

  // 4. Non-intrusive input dock cards + the SfDialog picker portal host (default on).
  if (options?.enableDockCards !== false) {
    safeInject(
      ctx.slots,
      "conversation.input.dock",
      { name: "conversation.input.dock", id: "superfish-ingest-runs", order: 20 },
      () => createElement(IngestDockCards, { apiBase }),
      track,
    );
    safeInject(
      ctx.slots,
      "conversation.input.dock",
      { name: "conversation.input.dock", id: INGEST_PICKER_HOST_ID, order: 25 },
      () => createElement(IngestPickerOverlayHost, { apiBase }),
      track,
    );
  }

  // 4. `/sf-ingest` slash command entry via `commandUi`.
  const commandUi = (() => {
    const direct = (ctx as Record<string, unknown>)["commandUi"];
    if (direct && typeof direct === "object") return direct as CommandUiLike;
    if (typeof ctx.get === "function") {
      const got = safeCall(() => ctx.get!("commandUi"));
      if (got && typeof got === "object") return got as CommandUiLike;
    }
    return undefined;
  })();

  if (commandUi && options?.enableCommand !== false) {
    let registered = false;
    if (typeof commandUi.register === "function") {
      const reg = commandUi.register;
      try {
        const raw = reg.call(commandUi, {
          name: INGEST_COMMAND_NAME,
          label: () => "目录初建",
          description: () => "选一个目录，整理成海底书房草稿与记忆候选",
          available: () => true,
          ui: {
            kind: "action",
            run: () => {
              requestIngestPicker();
            },
          },
        });
        track(makeIdempotentDisposer(raw));
        registered = true;
      } catch {
        registered = false;
      }
    }
    if (!registered && typeof commandUi.decorate === "function") {
      const dec = commandUi.decorate;
      try {
        const raw = dec.call(commandUi, {
          name: INGEST_COMMAND_NAME,
          available: () => true,
          ui: {
            kind: "action",
            run: () => {
              requestIngestPicker();
            },
          },
        });
        track(makeIdempotentDisposer(raw));
      } catch {
        // Already decorated or unavailable — slot entries above still work.
      }
    }
  }

  return disposeAll;
}

/** Convenience alias matching the file name. */
export const registerOnboarding = registerOnboardingEntries;
