/**
 * `/sf-init` slash command and `conversation.chat.commandview` key `sf-init` command card.
 *
 * The card is an honest entry summary only: it never claims initialization finished.
 * 「打开初始化向导」 opens the existing <OnboardingWizard> inside the shared <SfDialog> portal
 * (the wizard itself talks to the real onboarding API routes).
 */
import { createElement, useSyncExternalStore, type ReactElement } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { OnboardingWizard } from "./OnboardingWizard.tsx";

export const SF_INIT_COMMAND_NAME = "sf-init";
export const SF_INIT_COMMANDVIEW_KEY = "sf-init";
export const SF_INIT_WIZARD_HOST_ID = "superfish-sf-init-wizard-host";

interface SfInitUiState {
  readonly open: boolean;
  readonly sequence: number;
}

let sfInitState: SfInitUiState = { open: false, sequence: 0 };
const sfInitListeners = new Set<() => void>();

function emitSfInitChange(): void {
  for (const listener of [...sfInitListeners]) {
    try {
      listener();
    } catch {
      /* store listeners must never break the caller */
    }
  }
}

export function subscribeSfInitUi(listener: () => void): () => void {
  sfInitListeners.add(listener);
  return () => {
    sfInitListeners.delete(listener);
  };
}

export function getSfInitUiState(): SfInitUiState {
  return sfInitState;
}

export function requestSfInitWizard(): void {
  sfInitState = { open: true, sequence: sfInitState.sequence + 1 };
  emitSfInitChange();
}

export function closeSfInitWizard(): void {
  if (!sfInitState.open) return;
  sfInitState = { open: false, sequence: sfInitState.sequence };
  emitSfInitChange();
}

export function SfInitWizardHost(props: { readonly apiBase?: string }): ReactElement | null {
  const state = useSyncExternalStore(subscribeSfInitUi, getSfInitUiState, getSfInitUiState);
  if (!state.open) return null;
  return createElement(
    SfDialog,
    {
      open: true,
      title: "新用户初始化向导",
      width: 980,
      onClose: () => closeSfInitWizard(),
    },
    createElement(OnboardingWizard, { apiBase: props.apiBase }),
  );
}

export function SfInitCommandView(props: { readonly node?: unknown; readonly apiBase?: string }): ReactElement {
  return createElement(
    "div",
    {
      "data-testid": "sf-init-commandview",
      onClick: (event: { stopPropagation(): void }) => event.stopPropagation(),
      style: { display: "flex", flexDirection: "column", gap: 8, fontSize: 15 },
    },
    createElement("strong", { style: { fontSize: 16 } }, "新用户初始化"),
    createElement(
      "p",
      { style: { margin: 0, fontSize: 15 } },
      "把散落的会话整理成项目、分组和伙伴：先看扫描草稿，你确认后才会写入。",
    ),
    createElement(
      "ol",
      { style: { margin: 0, paddingLeft: 20, fontSize: 15, lineHeight: 1.7 } },
      createElement("li", null, "扫描本机会话（只读，可随时停）"),
      createElement("li", null, "生成项目、分组和伙伴草稿"),
      createElement("li", null, "你确认后写入，可一键撤回"),
    ),
    createElement(
      "div",
      { style: { display: "flex", alignItems: "center", gap: 8 } },
      createElement(
        "button",
        {
          type: "button",
          "data-testid": "sf-init-open-wizard",
          onClick: (event: { stopPropagation(): void }) => {
            event.stopPropagation();
            requestSfInitWizard();
          },
          style: { fontSize: 15, padding: "4px 10px", cursor: "pointer" },
        },
        "打开初始化向导",
      ),
      createElement("span", { style: { fontSize: 15, color: "var(--dsw-alias-label-secondary)" } }, "还没有开始"),
    ),
  );
}

interface SlotsLike {
  inject?(name: string, factory: () => unknown): unknown;
  register?(options: Record<string, unknown>, component: unknown): unknown;
}

interface CommandUiLike {
  register?(contribution: Record<string, unknown>): unknown;
}

export interface SfInitRegistrationOptions {
  readonly apiBase?: string;
}

export interface SfInitRegistrationReport {
  readonly slots: readonly string[];
  readonly failedSlots: readonly string[];
  readonly command: "registered" | "failed" | "unavailable";
  readonly commandError?: string;
  readonly errors: readonly string[];
}
export type SfInitCommandDisposer = (() => void) & { readonly report: SfInitRegistrationReport };

function makeIdempotentDisposer(raw: unknown): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (typeof raw === "function") {
      try {
        (raw as () => unknown)();
      } catch {
        /* disposal must never throw */
      }
    }
  };
}

/**
 * Register the `/sf-init` slash command + its `conversation.chat.commandview` key.
 * Every sub-registration is guarded; a missing seat in an older host mock is skipped only.
 */
export function registerSfInitCommand(ctx: unknown, options: SfInitRegistrationOptions = {}): SfInitCommandDisposer {
  const disposers: Array<() => void> = [];
  let disposed = false;
  const reportSlots: string[] = [];
  const reportFailedSlots: string[] = [];
  const reportErrors: string[] = [];
  const disposeAll = makeIdempotentDisposer(() => {
    if (disposed) return;
    disposed = true;
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose();
      } catch {
        /* never throw during disposal */
      }
    }
    disposers.length = 0;
  });
  if (!ctx || typeof ctx !== "object") {
    return Object.assign(disposeAll, { report: { slots: [], failedSlots: [], command: "unavailable", errors: [] } }) as SfInitCommandDisposer;
  }
  const slots = (ctx as { slots?: SlotsLike }).slots;

  const safeInject = (slotName: string, registerOptions: Record<string, unknown>, component: unknown): boolean => {
    if (!slots || typeof slots.inject !== "function") return false;
    try {
      const outer = slots.inject(slotName, () => {
        try {
          if (typeof slots.register !== "function") return undefined;
          return slots.register(registerOptions, component);
        } catch {
          return undefined;
        }
      });
      if (typeof outer === "function") disposers.push(makeIdempotentDisposer(outer));
      return true;
    } catch {
      /* seat absent in this host environment */
      return false;
    }
  };

  if (safeInject(
    "conversation.chat.commandview",
    { name: "conversation.chat.commandview", key: SF_INIT_COMMANDVIEW_KEY },
    (props: { node?: unknown } | undefined) => createElement(SfInitCommandView, { node: props?.node, apiBase: options.apiBase }),
  )) reportSlots.push("conversation.chat.commandview");
  else reportFailedSlots.push("conversation.chat.commandview");
  if (safeInject(
    "conversation.input.dock",
    { name: "conversation.input.dock", id: SF_INIT_WIZARD_HOST_ID, order: 26 },
    () => createElement(SfInitWizardHost, { apiBase: options.apiBase }),
  )) reportSlots.push("conversation.input.dock");
  else reportFailedSlots.push("conversation.input.dock");

  let reportCommand: SfInitRegistrationReport["command"] = "unavailable";
  let reportCommandError: string | undefined;
  const getCommandUi = (): CommandUiLike | undefined => {
    if (typeof (ctx as { get?: unknown }).get === "function") {
      try {
        const got = (ctx as { get: (name: string) => unknown }).get("commandUi");
        if (got && typeof got === "object") return got as CommandUiLike;
      } catch { /* fall through to unavailable */ }
    }
    try {
      const direct = (ctx as Record<string, unknown>)["commandUi"];
      if (direct && typeof direct === "object") return direct as CommandUiLike;
    } catch { /* real Cordis proxy throws for un-injected services */ }
    return undefined;
  };
  try {
    const commandUi = getCommandUi();
    if (commandUi && typeof commandUi.register === "function") {
      const raw = commandUi.register({
        name: SF_INIT_COMMAND_NAME,
        label: () => "新用户初始化",
        description: () => "打开初始化向导，扫描并整理你的项目与伙伴",
        available: () => true,
        ui: {
          kind: "action",
          run: () => {
            requestSfInitWizard();
          },
        },
      });
      disposers.push(makeIdempotentDisposer(raw));
      reportCommand = "registered";
    } else if (commandUi) {
      reportCommand = "failed";
      reportCommandError = "宿主 commandUi 没有 register 能力";
      reportErrors.push(reportCommandError);
    }
  } catch (error) {
    reportCommand = "failed";
    reportCommandError = error instanceof Error ? error.message : String(error);
    reportErrors.push("commandUi.register: " + reportCommandError);
  }

  return Object.assign(disposeAll, { report: {
    slots: reportSlots, failedSlots: reportFailedSlots, command: reportCommand,
    ...(reportCommandError ? { commandError: reportCommandError } : {}), errors: reportErrors,
  } }) as SfInitCommandDisposer;
}
