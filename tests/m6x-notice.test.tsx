// @vitest-environment jsdom
/**
 * m6x-notice — operation feedback migrated out of document flow into the shared Feedback
 * floating layer (IN-2026-12-31-018/019).
 *
 * Invariants kept by these tests:
 *  - Success/error results of user operations render as `.sf-feedback` cards inside the
 *    `.sf-feedback-stack` layer (never inline banners that push the form/list around).
 *  - Field validation stays inline near the form and never becomes a floating toast.
 *  - Failures show the real backend message verbatim, keep the draft, never pretend success
 *    and never auto-retry; the retry path is a real second user request.
 *  - Persistent receipts/status content stays where it was (records vs transient feedback).
 *  - A negative control proves the helper does not treat legacy inline markup as feedback.
 */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { LibraryManagerModal } from "../src/client/library-core/LibraryManagerModal.tsx";
import { resetLibraryStores } from "../src/client/library-core/store.ts";
import { CredentialLibrary } from "../src/client/pages/projects/ProjectLibrary.tsx";
import {
  KrDeliveryReverifyButton,
  KrDeliveryWithdrawButton,
  KrProposeButton,
  KrReviseButton,
  KrSubmitDeliveryButton,
} from "../src/client/pages/projects/KrLifecycleActions.tsx";
import { CorpusResourceModal } from "../src/client/modals/CorpusResourceModal.tsx";
import { DecisionControls } from "../src/client/delivery/DecisionControls.tsx";
import { HabitProposalCard } from "../src/client/agent/home/HabitProposalCard.tsx";
import { HomeView } from "../src/client/agent/home/HomeView.tsx";
import { CompanionToolLoopConfigSection } from "../src/client/companion/CompanionToolLoopConfigSection.tsx";
import { CompanionRuntimeConfigSection } from "../src/client/companion/CompanionRuntimeConfigSection.tsx";
import { CapabilityCenter } from "../src/client/companion/CapabilityCenter.tsx";
import { LibraryDetails } from "../src/client/pages/projects/LibraryDetails.tsx";
import { PolicySettingsPanel } from "../src/client/components/governance/PolicySettingsPanel.tsx";
import { GlobalSearchDialog } from "../src/client/components/global-search/GlobalSearchDialog.tsx";
import { CapabilityGrantRequestsView } from "../src/client/companion/CapabilityGrantRequests.tsx";
import { AssetDirectoryView } from "../src/client/delivery/AssetDirectoryView.tsx";
import type { CompanionRuntimeConfigSnapshotDto } from "../src/client/companion/tool-capabilities-client.ts";
import type { KrCard } from "../src/client/delivery/types.ts";
import type { ProjectKeyResultDto } from "../src/client/api.ts";

configure({ asyncUtilTimeout: 6000 });

afterEach(() => {
  cleanup();
  resetLibraryStores();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

// ── fetch / envelope helpers ───────────────────────────────────────────────────

const TS = "2026-12-31T00:00:00.000Z";

function envelope(data: unknown): string {
  return JSON.stringify({ ok: true, data, error: null, meta: { ts: TS, durationMs: 0 } });
}
function errorEnvelope(code: string, message: string): string {
  return JSON.stringify({ ok: false, data: null, error: { code, message }, meta: { ts: TS, durationMs: 0 } });
}
function textRes(status: number, body: string): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => body } as unknown as Response;
}
const okRes = (data: unknown, status = 200): Response => textRes(status, envelope(data));
const failRes = (code: string, message: string, status = 500): Response =>
  textRes(status, errorEnvelope(code, message));

interface Call { readonly url: string; readonly method: string; readonly body: unknown }
type Handler = (url: string, init: RequestInit | undefined, method: string) => Response | Promise<Response> | undefined;

function installFetch(handler: Handler): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url, method, body });
    // SfLoading 挂载时会静默 GET /loading-tips，与业务接口分开路由。
    if (url.includes("/loading-tips")) return failRes("NOT_FOUND", "not found", 404);
    const handled = handler(url, init, method);
    if (handled !== undefined) return handled;
    return failRes("TEST_UNHANDLED", `unhandled ${method} ${url}`, 404);
  }));
  return { calls };
}

// ── Feedback layer helpers ─────────────────────────────────────────────────────

function feedbackCards(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".sf-feedback-stack .sf-feedback"));
}
function feedbackWith(text: string): HTMLElement | undefined {
  return feedbackCards().find((card) => (card.textContent ?? "").includes(text));
}
async function findFeedback(text: string): Promise<HTMLElement> {
  let found: HTMLElement | undefined;
  await waitFor(() => {
    found = feedbackWith(text);
    expect(found, `floating feedback containing「${text}」`).toBeTruthy();
  });
  return found!;
}
function toneOf(card: HTMLElement): string | null {
  return card.getAttribute("data-tone");
}

/** First ancestor that would make a feedback card unreachable to pointer/keyboard/AT. */
function blockedAncestor(card: HTMLElement): string | null {
  for (let node: Element | null = card; node && node !== document.documentElement; node = node.parentElement) {
    if (node.hasAttribute("inert")) return `[inert] on <${node.tagName.toLowerCase()}>`;
    if (node.getAttribute("aria-hidden") === "true") return `[aria-hidden=true] on <${node.tagName.toLowerCase()}>`;
    if (node.hasAttribute("hidden")) return `[hidden] on <${node.tagName.toLowerCase()}>`;
    if (node instanceof HTMLElement && (node.style.display === "none" || node.style.visibility === "hidden")) {
      return `inline hidden style on <${node.tagName.toLowerCase()}>`;
    }
  }
  return null;
}

/**
 * Why a dialog feedback card is unreachable; null means it is reachable through the dialog's
 * own FeedbackLayer (real SfDialog supplies it inside the dialog panel, so it is never in the
 * background-inert page layer). No test may remove inert/aria-hidden to force this to pass.
 */
function dialogFeedbackIssue(dialog: HTMLElement, card: HTMLElement): string | null {
  if (!dialog.contains(card)) return "feedback card is not inside the dialog (page-layer / missing inner layer)";
  const stack = card.closest(".sf-feedback-stack");
  if (!stack || stack.closest('[role="dialog"]') !== dialog) {
    return "feedback card is not in the dialog's own .sf-feedback-stack";
  }
  const blocked = blockedAncestor(card);
  if (blocked) return blocked;
  return null;
}

/**
 * Asserts the error/result and its action are reachable inside the visible dialog: no
 * inert/aria-hidden/hidden ancestor, native enabled button, focusable by keyboard, clickable.
 * Returns the action button (if requested) so the caller can perform a real user click.
 */
function assertDialogFeedbackReachable(
  dialog: HTMLElement,
  card: HTMLElement,
  controlName?: string,
): HTMLButtonElement | null {
  expect(dialogFeedbackIssue(dialog, card), "feedback must be reachable inside the visible dialog")
    .toBeNull();
  expect(dialog.isConnected, "dialog must be mounted in the document").toBe(true);
  if (!controlName) return null;
  const control = within(card).getByRole("button", { name: controlName }) as HTMLButtonElement;
  expect(control.tagName).toBe("BUTTON");
  expect(control.getAttribute("type")).toBe("button");
  expect(control.disabled).toBe(false);
  expect(control.tabIndex).toBeGreaterThanOrEqual(0);
  control.focus();
  expect(document.activeElement, "the feedback action must be focusable by keyboard").toBe(control);
  return control;
}

// ── static fixture helpers ────────────────────────────────────────────────────

function baseItem(id: string, title: string, location: string, over: Record<string, unknown> = {}) {
  return {
    id, kind: "document", title, location, state: "active",
    account: "", note: "", environment: "", version: 1, source: "owner", sessionId: null, botId: null,
    updatedAt: TS, links: [], ...over,
  };
}
function librarySnapshot(items = [baseItem("m1", "测试资料", "docs/a.md")]) {
  return {
    projects: [{ projectId: "p1", name: "项目一" }],
    members: [],
    supported: true,
    sources: [{ kind: "vault" as const, id: "v1", title: "来源甲目录", location: "D:/素材/来源甲", visible: true }],
    items,
  };
}

function makeKr(over: Partial<ProjectKeyResultDto> = {}): ProjectKeyResultDto {
  return {
    krId: "kr-1",
    title: "原关键成果",
    deliverable: "原交付物",
    visibleOutcome: "原最终结果",
    acceptance: "原验收标准",
    dueAt: null,
    version: 7,
    lifecycle: "active",
    requiredKinds: ["link", "path"],
    ...over,
  } as unknown as ProjectKeyResultDto;
}

function fillProposeForm(dialog: HTMLElement): void {
  fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "发布 3.0 报告" } });
  fireEvent.change(within(dialog).getByLabelText("交付什么"), { target: { value: "一份可读的报告" } });
  fireEvent.change(within(dialog).getByLabelText("最终看到什么"), { target: { value: "报告页面" } });
  fireEvent.change(within(dialog).getByLabelText("验收标准"), { target: { value: "报告可打开且数据齐全" } });
}

const deliveryVersion = { versionId: "v3", label: "V3", snapshotUrl: "", createdAt: "", changeNote: "" };
const deliveryKr: KrCard = {
  krId: "review", title: "分镜", kind: "markdown", status: "pending_acceptance", streamId: "story",
  streamName: "剧本", ownerAgentName: "编剧", versions: [deliveryVersion], currentVersionId: "v3",
  summaryText: "正文", annotationCount: 1,
};

const RUNTIME_CONFIG_PATH = "/superfish/api/companion/tool-capabilities/runtime-config";
const TOOL_LOOP_PATH = "/superfish/api/companion/tool-capabilities/tool-loop-config";

const TOOL_LOOP_SNAPSHOT = { enabled: false, editable: true, companionV2: "enabled", code: null, reloadRequired: false };

const DEFAULT_RUNTIME_SNAPSHOT: CompanionRuntimeConfigSnapshotDto = {
  state: "enabled",
  code: null,
  editable: true,
  reloadRequired: false,
  enabled: true,
  attempt: true,
  context: {
    inputWindowTokens: 4096,
    outputReserveTokens: 512,
    safetyMarginTokens: 128,
    toolSchemaReserveTokens: 256,
    counterId: "estimate:utf-16-code-units-v1",
    stream: false,
    windowSource: "owner-config:companion-v2.json",
  },
  toolLoopEnabled: true,
  limits: {
    inputWindowTokensMin: 512,
    outputReserveTokensMin: 1,
    safetyMarginTokensMin: 0,
    toolSchemaReserveTokensMin: 0,
    maxWindowSourceChars: 256,
    maxConfigBytes: 65536,
    defaultWindowSource: "owner-config:companion-v2.json",
    counterId: "estimate:utf-16-code-units-v1",
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. ProjectLibrary — dialog-hosted success/error float, no inline notice
// ─────────────────────────────────────────────────────────────────────────────

describe("ProjectLibrary · 弹窗内操作反馈走 Feedback 浮层", () => {
  it("保存成功后「已保存」出现在 Feedback 浮层（tone=ok），不再有内联 sf-library-inline-notice", async () => {
    let posts = 0;
    const saved = baseItem("m-new", "新资料", "D:/作品/新资料.md");
    installFetch((url, init, method) => {
      if (method === "POST") {
        posts++;
        expect(JSON.parse(String(init?.body))).toMatchObject({ action: "save", projectId: "p1", input: { title: "新资料" } });
        return okRes({ saved: true, id: "m-new" });
      }
      if (url.includes("/library")) return okRes(librarySnapshot([baseItem("m1", "测试资料", "docs/a.md"), saved]));
      return undefined;
    });
    const onClose = vi.fn();
    render(
      <FeedbackLayer>
        <LibraryManagerModal open projectId="p1" projectName="项目一" initialNew onClose={onClose} />
      </FeedbackLayer>,
    );
    await screen.findAllByText("测试资料");
    fireEvent.change(screen.getByPlaceholderText("写一个容易找到的名字"), { target: { value: "新资料" } });
    fireEvent.change(screen.getByPlaceholderText("本地目录或远程文件路径"), { target: { value: "D:/作品/新资料.md" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(posts).toBe(1));

    const dialog = await screen.findByRole("dialog");
    const card = await findFeedback("已保存");
    expect(toneOf(card)).toBe("ok");
    expect(card.querySelector('[role="status"]')?.textContent).toContain("已保存");
    assertDialogFeedbackReachable(dialog, card);
    // 旧的内联提示位、旧的内联成功条均不存在；提示没有挤进窗体文档流。
    expect(document.querySelector(".sf-library-inline-notice")).toBeNull();
    expect(document.querySelector(".sf-dialog-body .sf-library-inline-notice")).toBeNull();
    // 编辑器真正关闭、列表可用（真实保存成功，不是假成功）。
    await waitFor(() => expect(screen.queryByRole("button", { name: "保存" })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("HTTP 409 时后端原始文案进入浮层 danger 卡片，保留草稿、不自动重试、不出现成功文案", async () => {
    let posts = 0;
    installFetch((url, init, method) => {
      if (method === "POST") {
        posts++;
        return failRes("VERSION_CONFLICT", "资料版本冲突请刷新", 409);
      }
      if (url.includes("/library")) return okRes(librarySnapshot());
      return undefined;
    });
    render(
      <FeedbackLayer>
        <LibraryManagerModal open projectId="p1" projectName="项目一" initialNew onClose={vi.fn()} />
      </FeedbackLayer>,
    );
    await screen.findAllByText("测试资料");
    fireEvent.change(screen.getByPlaceholderText("写一个容易找到的名字"), { target: { value: "未保存草稿名" } });
    fireEvent.change(screen.getByPlaceholderText("本地目录或远程文件路径"), { target: { value: "D:/作品/未保存草稿.md" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    const dialog = await screen.findByRole("dialog");
    const card = await findFeedback("资料版本冲突请刷新");
    expect(toneOf(card)).toBe("danger");
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("资料版本冲突请刷新");
    assertDialogFeedbackReachable(dialog, card);
    expect(feedbackWith("已保存")).toBeUndefined();
    expect(document.querySelector(".sf-library-inline-notice")).toBeNull();
    // 草稿仍在，弹窗仍开着。
    expect((screen.getByPlaceholderText("写一个容易找到的名字") as HTMLInputElement).value).toBe("未保存草稿名");
    expect((screen.getByPlaceholderText("本地目录或远程文件路径") as HTMLInputElement).value).toBe("D:/作品/未保存草稿.md");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await waitFor(() => expect(posts).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(posts).toBe(1);
  });

  it("非弹窗的 CredentialLibrary 仍通过页面 FeedbackLayer 显示读取失败（旧入口兼容）", async () => {
    let calls = 0;
    installFetch((url) => {
      if (!url.includes("/library")) return undefined;
      calls++;
      if (calls === 1) return okRes(librarySnapshot());
      return failRes("DB_READ_FAILED", "读取资料失败", 500);
    });
    render(<FeedbackLayer><CredentialLibrary /></FeedbackLayer>);
    await screen.findAllByText("测试资料");
    fireEvent.click(screen.getByRole("button", { name: "刷新资料" }));
    const card = await findFeedback("读取资料失败");
    expect(toneOf(card)).toBe("danger");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".sf-library-inline-notice")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. KrLifecycleActions — error/done paragraphs → floating Feedback, validation inline
// ─────────────────────────────────────────────────────────────────────────────

describe("KrLifecycleActions · 操作结果浮层化，字段校验留在表单内", () => {
  it("提议成功：浮层 ok 提示 + 底栏切换为完成；重新打开会清掉上一次提示", async () => {
    const { calls } = installFetch((url, _init, method) => {
      if (method === "POST" && url === "/superfish/api/projects/p1/key-result-proposals") {
        return okRes({ proposalId: "pr-1", status: "proposed" }, 201);
      }
      return undefined;
    });
    const onChanged = vi.fn();
    render(<FeedbackLayer><KrProposeButton projectKey="p1" onChanged={onChanged} /></FeedbackLayer>);
    fireEvent.click(screen.getByRole("button", { name: "提议关键成果" }));
    const dialog = await screen.findByRole("dialog");
    fillProposeForm(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));

    const card = await findFeedback("已提交提议，待你确认后生效");
    expect(toneOf(card)).toBe("ok");
    assertDialogFeedbackReachable(dialog, card);
    expect(onChanged).toHaveBeenCalledTimes(1);
    // 表单里不再有内联的 role=status/alert 结果段落。
    expect(document.querySelector(".sf-dialog-body .sf-self-notice")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "完成" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "提交提议" })).toBeNull();

    // 关闭并重新打开：旧结果被清掉，不能把上次的「已提交」带到新表单。
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "提议关键成果" }));
    await screen.findByRole("dialog");
    expect(feedbackWith("已提交提议，待你确认后生效")).toBeUndefined();
  });

  it("字段校验（必填/至少一种交付类型）留在表单内联 alert，不发请求也不进浮层", async () => {
    const { calls } = installFetch(() => undefined);
    render(<FeedbackLayer><KrProposeButton projectKey="p1" /></FeedbackLayer>);
    fireEvent.click(screen.getByRole("button", { name: "提议关键成果" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));

    const invalid = await within(dialog).findByRole("alert");
    expect(invalid.textContent).toContain("请填写四项必填：关键成果标题、交付什么、最终看到什么、验收标准");
    expect(feedbackCards()).toHaveLength(0);
    expect(calls).toHaveLength(0);

    fillProposeForm(dialog);
    fireEvent.click(within(dialog).getByLabelText("链接 link"));
    fireEvent.click(within(dialog).getByLabelText("文件路径 path"));
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));
    const kindInvalid = await waitFor(() => {
      const alert = within(dialog).getByRole("alert");
      expect(alert.textContent).toContain("请至少选择一种交付类型：链接 link 或文件路径 path");
      return alert;
    });
    expect(kindInvalid).toBeTruthy();
    expect(calls).toHaveLength(0);
    expect(feedbackCards()).toHaveLength(0);
  });

  it("后端失败：浮层 danger 显示后端原文，不报成功；用户再点一次才发出第二次请求并成功", async () => {
    let posts = 0;
    installFetch((url, _init, method) => {
      if (method === "POST" && url === "/superfish/api/projects/p1/key-result-proposals") {
        posts++;
        if (posts === 1) return failRes("W4_TEST_FAIL", "后端拒收：额度不足", 500);
        return okRes({ proposalId: "pr-2", status: "proposed" }, 201);
      }
      return undefined;
    });
    render(<FeedbackLayer><KrProposeButton projectKey="p1" /></FeedbackLayer>);
    fireEvent.click(screen.getByRole("button", { name: "提议关键成果" }));
    const dialog = await screen.findByRole("dialog");
    fillProposeForm(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));

    const failure = await findFeedback("后端拒收：额度不足");
    expect(toneOf(failure)).toBe("danger");
    expect(failure.querySelector('[role="alert"]')?.textContent).toContain("后端拒收：额度不足");
    expect(feedbackWith("已提交提议，待你确认后生效")).toBeUndefined();
    expect(within(dialog).queryByRole("button", { name: "完成" })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(posts).toBe(1);

    // 失败后草稿保留，可对照原文修正并再次提交。
    expect((within(dialog).getByLabelText("关键成果标题") as HTMLInputElement).value).toBe("发布 3.0 报告");
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));
    const success = await findFeedback("已提交提议，待你确认后生效");
    expect(toneOf(success)).toBe("ok");
    expect(feedbackWith("后端拒收：额度不足")).toBeUndefined();
    expect(posts).toBe(2);
  });

  it("修订冲突：409 文案进浮层、草稿保留、触发 onChanged 刷新，且不出现「修订已保存」", async () => {
    let patches = 0;
    installFetch((url, init, method) => {
      if (method === "PATCH" && url === "/superfish/api/projects/p1/key-results/kr-1") {
        patches++;
        expect(JSON.parse(String(init?.body))).toMatchObject({ baseVersion: 7 });
        return failRes("KR_VERSION_CONFLICT", "版本已过期，请刷新后重试", 409);
      }
      return undefined;
    });
    const onChanged = vi.fn(async () => {});
    render(<FeedbackLayer><KrReviseButton projectKey="p1" kr={makeKr()} onChanged={onChanged} /></FeedbackLayer>);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "改过的标题" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修订" }));

    const card = await findFeedback("版本已过期，请刷新后重试");
    expect(toneOf(card)).toBe("danger");
    assertDialogFeedbackReachable(dialog, card);
    expect(feedbackWith("修订已保存")).toBeUndefined();
    expect(patches).toBe(1);
    // 冲突后触发刷新（一次为冲突响应本身，不是自动重试 PATCH）。
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect((within(dialog).getByLabelText("关键成果标题") as HTMLInputElement).value).toBe("改过的标题");
  });

  it("提交交付成功提示进浮层；撤回/重验的失败与成功同样走浮层并可重试", async () => {
    let withdraws = 0;
    let reverifies = 0;
    installFetch((url, _init, method) => {
      if (method === "POST" && url.endsWith("/key-results/kr-1/deliveries")) {
        return okRes({ deliveryId: "d-1" }, 201);
      }
      if (method === "POST" && url.endsWith("/deliveries/d-1/withdraw")) {
        withdraws++;
        return withdraws === 1 ? failRes("WITHDRAW_FAILED", "该次交付暂时不能撤回", 409) : okRes({ withdrawn: true });
      }
      if (method === "POST" && url.endsWith("/deliveries/d-1/reverify")) {
        reverifies++;
        return reverifies === 1
          ? failRes("REVERIFY_FAILED", "重验服务暂不可用", 503)
          : okRes({ changed: true });
      }
      return undefined;
    });

    // 提交交付（弹窗）
    render(<FeedbackLayer><KrSubmitDeliveryButton projectKey="p1" kr={makeKr({ requiredKinds: ["path"] })} /></FeedbackLayer>);
    fireEvent.click(screen.getByRole("button", { name: "提交交付" }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("交付目标"), { target: { value: "D:/成果/报告.md" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "提交交付" }));
    expect(toneOf(await findFeedback("交付已提交"))).toBe("ok");
    cleanup();

    // 撤回：先失败（保持确认态），用户再点才成功
    render(<FeedbackLayer><KrDeliveryWithdrawButton projectKey="p1" krId="kr-1" deliveryId="d-1" /></FeedbackLayer>);
    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    fireEvent.click(screen.getByRole("button", { name: "确认撤回" }));
    expect(toneOf(await findFeedback("该次交付暂时不能撤回"))).toBe("danger");
    expect(screen.getByRole("button", { name: "确认撤回" })).toBeTruthy();
    expect(feedbackWith("已撤回该次交付")).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "确认撤回" }));
    expect(toneOf(await findFeedback("已撤回该次交付"))).toBe("ok");
    expect(feedbackWith("该次交付暂时不能撤回")).toBeUndefined();
    expect(withdraws).toBe(2);
    cleanup();

    // 重验：先失败，再成功；结果来自真实响应（changed=true → 证据已变化）
    render(<FeedbackLayer><KrDeliveryReverifyButton projectKey="p1" krId="kr-1" deliveryId="d-1" /></FeedbackLayer>);
    fireEvent.click(screen.getByRole("button", { name: "重验" }));
    expect(toneOf(await findFeedback("重验服务暂不可用"))).toBe("danger");
    fireEvent.click(screen.getByRole("button", { name: "重验" }));
    expect(toneOf(await findFeedback("已重验：证据已变化"))).toBe("ok");
    expect(feedbackWith("已重验：证据有效")).toBeUndefined();
    expect(reverifies).toBe(2);
    expect(dialog).toBeTruthy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. CorpusResourceModal — dialog validation inline, result floating, only after ok
// ─────────────────────────────────────────────────────────────────────────────

const CORPUS_SEGMENT = { id: 1, loc: "L1", role: "user", recordKind: "dialogue", occurredAt: TS, text: "参考 https://example.com/doc", truncated: false } as never;
const CORPUS_SESSION = { host: "dsh", sessionId: "s-1", title: "资料标题", projectId: "p1" } as never;

describe("CorpusResourceModal · 确认弹窗的校验/回执/失败", () => {
  it("字段校验留在弹窗内联 alert，不发 POST、不出现浮层卡片", async () => {
    const { calls } = installFetch(() => undefined);
    render(
      <FeedbackLayer>
        <CorpusResourceModal open segment={CORPUS_SEGMENT} session={CORPUS_SESSION} text="这段没有固定链接" onClose={vi.fn()} />
      </FeedbackLayer>,
    );
    const dialog = await screen.findByRole("dialog");
    // 标题默认来自会话标题；把标题清空以触发字段校验。
    fireEvent.change(within(dialog).getByLabelText("资料标题"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "确认收入" }));
    expect((await screen.findByRole("alert")).textContent).toContain("原话里没有找到可收入的固定路径或链接");
    expect(feedbackCards()).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("真实 POST 成功后才显示浮层 ok 回执，提交按钮隐藏；失败时显示 danger 且可重试", async () => {
    let posts = 0;
    let release: ((r: Response) => void) | null = null;
    installFetch((url, _init, method) => {
      if (method === "POST" && url === "/superfish/api/library") {
        posts++;
        if (posts === 1) return failRes("LIBRARY_SAVE_FAILED", "资料收入失败，请重试", 500);
        return new Promise<Response>((resolve) => { release = resolve; });
      }
      return undefined;
    });
    const onSubmitted = vi.fn();
    render(
      <FeedbackLayer>
        <CorpusResourceModal open segment={CORPUS_SEGMENT} session={CORPUS_SESSION} text="参考 https://example.com/doc" onClose={vi.fn()} onSubmitted={onSubmitted} />
      </FeedbackLayer>,
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认收入" }));
    const failedCard = await findFeedback("资料收入失败，请重试");
    expect(toneOf(failedCard)).toBe("danger");
    assertDialogFeedbackReachable(dialog, failedCard);
    expect(onSubmitted).not.toHaveBeenCalled();
    // 失败后提交入口仍在（重试真操作），且没有假的成功文案。
    expect(within(dialog).getByRole("button", { name: "确认收入" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("已收入项目资料");

    fireEvent.click(within(dialog).getByRole("button", { name: "确认收入" }));
    await waitFor(() => expect(posts).toBe(2));
    // 请求尚未返回时绝不提前报成功。
    expect(document.body.textContent).not.toContain("已收入项目资料");
    expect(within(dialog).getByRole("button", { name: "收入中…" })).toBeTruthy();
    release!(okRes({ saved: true, id: "lib-1" }));

    const card = await findFeedback("已收入项目资料，可在资料管理中查看。");
    expect(toneOf(card)).toBe("ok");
    assertDialogFeedbackReachable(dialog, card);
    expect(onSubmitted).toHaveBeenCalledTimes(1);
    expect(feedbackWith("资料收入失败，请重试")).toBeUndefined();
    // 成功后禁用字段、移除提交按钮（真实的完成态），而不是内联绿色提示条。
    await waitFor(() => expect(within(dialog).queryByRole("button", { name: "确认收入" })).toBeNull());
    expect((within(dialog).getByLabelText("资料标题") as HTMLInputElement).disabled).toBe(true);
    expect(document.querySelector(".sf-dialog-body .sf-dl-notice-ok")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. DecisionControls — operation result floats, receipt stays persistent
// ─────────────────────────────────────────────────────────────────────────────

describe("DecisionControls · 操作结果浮层化，投递回执仍是持久内容", () => {
  it("验收失败：浮层 danger 显示原始错误、不出现「已通过验收」，不再写内联 sf-dl-notice-err", async () => {
    installFetch((url, _init, method) => {
      if (method === "POST" && url === "/superfish/api/v3/kr-decision") {
        return failRes("KR_DECISION_FAILED", "验收服务暂时拒绝", 500);
      }
      return undefined;
    });
    const onKrChanged = vi.fn();
    render(<FeedbackLayer><DecisionControls kr={deliveryKr} onKrChanged={onKrChanged} /></FeedbackLayer>);
    fireEvent.click(screen.getByTestId("accept-kr-review"));
    const card = await findFeedback("验收服务暂时拒绝");
    expect(toneOf(card)).toBe("danger");
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("验收服务暂时拒绝");
    expect(feedbackWith("已通过验收")).toBeUndefined();
    expect(onKrChanged).not.toHaveBeenCalled();
    expect(document.querySelector(".sf-dl-notice-err")).toBeNull();
  });

  it("验收成功才显示浮层 ok「已通过验收」并回传合并后的 KR", async () => {
    const accepted = { ...deliveryKr, status: "accepted" as const };
    installFetch((url, _init, method) => {
      if (method === "POST" && url === "/superfish/api/v3/kr-decision") return okRes({ kr: accepted });
      return undefined;
    });
    const onKrChanged = vi.fn();
    render(<FeedbackLayer><DecisionControls kr={deliveryKr} onKrChanged={onKrChanged} /></FeedbackLayer>);
    fireEvent.click(screen.getByTestId("accept-kr-review"));
    const card = await findFeedback("已通过验收");
    expect(toneOf(card)).toBe("ok");
    expect(onKrChanged).toHaveBeenCalledTimes(1);
    expect(onKrChanged.mock.calls[0]![0]).toMatchObject({ krId: "review", status: "accepted" });
    expect(document.querySelector(".sf-dl-notice-err")).toBeNull();
  });

  it("退回并拿到真实回执：回执（含投递状态）保留为持久状态块，不塞进临时提示", async () => {
    const rejected = { ...deliveryKr, status: "rejected" as const };
    installFetch((url, _init, method) => {
      if (method === "POST" && url === "/superfish/api/v3/kr-decision") {
        return okRes({
          kr: rejected,
          deliveryReceipt: { queued: true, deliveryState: "host_queued", message: "退回已进入投递队列" },
        });
      }
      return undefined;
    });
    const onKrChanged = vi.fn();
    render(<FeedbackLayer><DecisionControls kr={deliveryKr} onKrChanged={onKrChanged} /></FeedbackLayer>);
    fireEvent.click(screen.getByTestId("open-reject-review"));
    fireEvent.change(screen.getByTestId("reject-reason-review"), { target: { value: "补齐镜头" } });
    fireEvent.click(screen.getByTestId("confirm-reject-review"));

    const receipt = await screen.findByTestId("delivery-receipt-review");
    expect(receipt.textContent).toContain("退回已进入投递队列");
    expect(screen.getByTestId("delivery-state-review").textContent).toContain("host_queued");
    expect(screen.getByTestId("delivery-state-review").textContent).toContain("已进入统一投递队列");
    // 回执不是临时 toast：不占用 Feedback 卡片。
    expect(feedbackCards().filter((c) => (c.textContent ?? "").includes("退回已进入投递队列"))).toHaveLength(0);
    // 空白理由仍不能提交（字段校验保持）。
    expect(onKrChanged).toHaveBeenCalledTimes(1);
  });

  it("缺回执的退回：中间结论「投递状态待核实」作为浮层 ok 提示，不冒充已通知", async () => {
    const rejected = { ...deliveryKr, status: "rejected" as const };
    let gets = 0;
    installFetch((url, _init, method) => {
      if (method === "POST" && url === "/superfish/api/v3/kr-decision") return okRes({ kr: rejected });
      if (method === "GET" && url.includes("/kr-detail")) {
        gets++;
        return okRes({ kr: { ...rejected, title: "回读结果" } });
      }
      return undefined;
    });
    const onKrChanged = vi.fn();
    render(<FeedbackLayer><DecisionControls kr={deliveryKr} onKrChanged={onKrChanged} /></FeedbackLayer>);
    const confirmDisabled = screen.queryByTestId("confirm-reject-review");
    expect(confirmDisabled).toBeNull();
    fireEvent.click(screen.getByTestId("open-reject-review"));
    fireEvent.change(screen.getByTestId("reject-reason-review"), { target: { value: "   " } });
    expect((screen.getByTestId("confirm-reject-review") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("reject-reason-review"), { target: { value: "  补齐镜头  " } });
    fireEvent.click(screen.getByTestId("confirm-reject-review"));
    const card = await findFeedback("结果已提交，投递状态待核实");
    expect(toneOf(card)).toBe("ok");
    expect(card.textContent).not.toMatch(/已通知|通知负责伙伴|已进入统一投递队列/);
    await waitFor(() => expect(onKrChanged).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("delivery-receipt-review")).toBeNull();
    expect(gets).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. HabitProposalCard / HomeView
// ─────────────────────────────────────────────────────────────────────────────

describe("HabitProposalCard & HomeView · 临时结果不再占文档流", () => {
  it("习惯提案提交失败：danger 浮层提示且提案保持 proposed；成功才更新状态", async () => {
    let posts = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      posts++;
      const body = JSON.stringify(
        posts === 1
          ? { ok: false, data: null, error: { code: "HABIT_FAILED", message: "写入失败" } }
          : { ok: true, data: { proposalId: "habit-1", status: "active", habitText: "每天先列三件要事" } },
      );
      return { ok: posts > 1, status: posts > 1 ? 200 : 500, json: async () => JSON.parse(body), text: async () => body } as unknown as Response;
    }));
    const proposal = { proposalId: "habit-1", status: "proposed", habitText: "每天先列三件要事", evidenceQuote: "先列三件要事" };
    const view = render(<FeedbackLayer><HabitProposalCard proposal={proposal} /></FeedbackLayer>);
    fireEvent.click(screen.getByTestId("habit-adopt"));
    const card = await findFeedback("提交没有成功，提案仍保留待你拍板。");
    expect(toneOf(card)).toBe("danger");
    expect(screen.getByTestId("habit-proposal-card").getAttribute("data-proposal-status")).toBe("proposed");
    expect(view.container.querySelector('[data-testid="habit-proposal-card"] [role="alert"]')).toBeNull();

    fireEvent.click(screen.getByTestId("habit-adopt"));
    await waitFor(() => expect(screen.getByTestId("habit-proposal-card").getAttribute("data-proposal-status")).toBe("active"));
    expect(posts).toBe(2);
    expect(feedbackWith("提交没有成功，提案仍保留待你拍板。")).toBeUndefined();
  });

  it("HomeView 自带局部 FeedbackLayer：待办决定失败显示在 home-view 内的浮层 danger 卡，旧 home-feedback 内联条已移除", async () => {
    const calls: string[] = [];
    const item = { id: "inq-1", kind: "grant", title: "允许一次工具调用", summaryText: "她请求执行只读检查", sourceLabel: "会话" };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${(init?.method ?? "GET").toUpperCase()} ${url}`);
      let data: unknown = {};
      if (url.includes("/home/inbox/decide")) {
        const body = JSON.stringify({ ok: false, data: null, error: { code: "INBOX_DECIDE_FAILED", message: "raw" } });
        return { ok: false, status: 500, json: async () => JSON.parse(body), text: async () => body } as unknown as Response;
      }
      if (url.includes("/home/inbox")) {
        data = { items: [item], counts: { artifact: 0, grant: 1, memory: 0, question: 0 } };
      }
      const body = JSON.stringify({ ok: true, data });
      return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body } as unknown as Response;
    }));
    const view = render(<HomeView initialInboxItems={[item as never]} />);
    const home = await screen.findByTestId("home-view");
    // 未触发结果前：旧内联条不存在，懒挂载的浮层栈也不残留 DOM。
    expect(view.container.querySelector(".sf-feedback-banner")).toBeNull();
    expect(view.container.querySelector('[data-testid="home-feedback"]')).toBeNull();
    expect(view.container.querySelector(".sf-feedback-stack")).toBeNull();

    fireEvent.click(screen.getByTestId("inbox-row-inq-1"));
    fireEvent.click(await screen.findByTestId("grant-allow-once-inq-1"));
    const card = await findFeedback("这条授权暂时没有处理成功，请再试一次。");
    expect(toneOf(card)).toBe("danger");
    // 卡片挂在 HomeView 自己的 FeedbackLayer 栈内（栈是 .sf-home-view 的兄弟，位于同一作用域）、
    // 祖先没有被禁用/隐藏；未触发前该栈懒挂载，不残留。
    expect(screen.getByTestId("home-view")).toBe(home);
    expect(view.container.contains(card)).toBe(true);
    expect(card.closest(".sf-feedback-stack")).toBeTruthy();
    expect(blockedAncestor(card)).toBeNull();
    expect(calls.some((c) => c.startsWith("POST") && c.includes("/home/inbox/decide"))).toBe(true);
    // 失败不冒报成功，待办项仍保留。
    expect(feedbackWith("已允许，她正在继续")).toBeUndefined();
    expect(screen.getByTestId("inbox-item-inq-1")).toBeTruthy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Companion tool-loop / runtime config inside the 管理她 dialog
// ─────────────────────────────────────────────────────────────────────────────

describe("Companion · 工具循环与运行配置的结果/校验分离", () => {
  it("工具循环开启：POST 成功才出现浮层 ok 提示，无旧 tool-loop-config-notice 内联节点", async () => {
    const { calls } = installFetch((url, _init, method) => {
      if (url === TOOL_LOOP_PATH && method === "GET") return okRes(TOOL_LOOP_SNAPSHOT);
      if (url === TOOL_LOOP_PATH && method === "POST") {
        return okRes({ ...TOOL_LOOP_SNAPSHOT, enabled: true, reloadRequired: true });
      }
      return undefined;
    });
    render(<FeedbackLayer><CompanionToolLoopConfigSection /></FeedbackLayer>);
    const toggle = await screen.findByTestId("tool-loop-config-toggle");
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByRole("button", { name: "确认开启（可能产生模型调用）" }));

    const card = await findFeedback("对话工具循环（实验）已开启。需重启或重新加载 SuperFish 宿主后生效。");
    expect(toneOf(card)).toBe("ok");
    expect(document.querySelector('[data-testid="tool-loop-config-notice"]')).toBeNull();
    const post = calls.find((c) => c.method === "POST" && c.url === TOOL_LOOP_PATH);
    expect(post?.body).toMatchObject({ enabled: true, confirm: true });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("工具循环失败：danger 浮层显示安全文案，不假报已开启；挂到宿主面板时由 onNotice 汇总、不出现重复卡片", async () => {
    installFetch((url, _init, method) => {
      if (url === TOOL_LOOP_PATH && method === "GET") return okRes(TOOL_LOOP_SNAPSHOT);
      if (url === TOOL_LOOP_PATH && method === "POST") {
        return failRes("TOOL_LOOP_CONFIG_UNAVAILABLE", "raw provider secret never shown", 409);
      }
      return undefined;
    });
    render(<FeedbackLayer><CompanionToolLoopConfigSection /></FeedbackLayer>);
    const toggle = await screen.findByTestId("tool-loop-config-toggle");
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByRole("button", { name: "确认开启（可能产生模型调用）" }));
    const card = await findFeedback("当前 Companion V2 配置未启用，无法切换对话工具循环。");
    expect(toneOf(card)).toBe("danger");
    expect(card.textContent).not.toContain("raw provider secret");
    expect(feedbackWith("对话工具循环（实验）已开启")).toBeUndefined();
    expect(screen.getByTestId("tool-loop-config-toggle").getAttribute("data-testid")).toBeTruthy();
    cleanup();

    // 宿主面板传入 onNotice：由面板汇总显示一张卡，子区块不重复渲染。
    let posts = 0;
    installFetch((url, _init, method) => {
      if (url === TOOL_LOOP_PATH && method === "GET") return okRes(TOOL_LOOP_SNAPSHOT);
      if (url === TOOL_LOOP_PATH && method === "POST") {
        posts++;
        return okRes({ ...TOOL_LOOP_SNAPSHOT, enabled: true });
      }
      return undefined;
    });
    const onNotice = vi.fn();
    render(<FeedbackLayer><CompanionToolLoopConfigSection onNotice={onNotice} /></FeedbackLayer>);
    const toggle2 = await screen.findByTestId("tool-loop-config-toggle");
    await waitFor(() => expect((toggle2 as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle2);
    fireEvent.click(await screen.findByRole("button", { name: "确认开启（可能产生模型调用）" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("对话工具循环（实验）已开启。"));
    expect(posts).toBe(1);
    expect(feedbackCards()).toHaveLength(0);
  });

  it("运行配置：表单校验保留内联 runtime-config-error 且不发 POST；服务端拒绝走 danger 浮层，成功后为 ok 浮层", async () => {
    let posts = 0;
    let serverMode: "reject" | "ok" = "reject";
    const { calls } = installFetch((url, _init, method) => {
      if (url === RUNTIME_CONFIG_PATH && method === "GET") return okRes(DEFAULT_RUNTIME_SNAPSHOT);
      if (url === RUNTIME_CONFIG_PATH && method === "POST") {
        posts++;
        if (serverMode === "reject") return failRes("RUNTIME_CONFIG_INVALID", "raw", 400);
        return okRes({ ...DEFAULT_RUNTIME_SNAPSHOT, reloadRequired: true });
      }
      return undefined;
    });
    render(<FeedbackLayer><CompanionRuntimeConfigSection /></FeedbackLayer>);
    await waitFor(() => expect(screen.getByTestId("runtime-config-state").textContent).not.toBe("正在读取…"));

    // 字段校验（数值低于下限）——内联、无 POST、无浮层。
    fireEvent.change(screen.getByTestId("runtime-config-input-window"), { target: { value: "1" } });
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    const invalid = await screen.findByTestId("runtime-config-error");
    expect(invalid.getAttribute("role")).toBe("alert");
    expect(invalid.textContent).toContain("inputWindowTokens");
    expect(posts).toBe(0);
    expect(feedbackCards()).toHaveLength(0);

    // 修正后进入二次确认 → 服务端拒绝：danger 浮层，且没有成功文案。
    fireEvent.change(screen.getByTestId("runtime-config-input-window"), { target: { value: "4096" } });
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    fireEvent.click(await screen.findByRole("button", { name: "确认保存运行配置" }));
    const danger = await findFeedback("运行配置未通过校验（字段类型、范围、预留 token 之和、counterId 或窗口来源无效），未保存。");
    expect(toneOf(danger)).toBe("danger");
    expect(document.querySelector('[data-testid="runtime-config-notice"]')).toBeNull();
    expect(screen.queryByTestId("runtime-config-error")).toBeNull();
    expect(posts).toBe(1);

    // 用户再次确认 → 成功：ok 浮层含重启提示，旧错误卡被替换。
    serverMode = "ok";
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    fireEvent.click(await screen.findByRole("button", { name: "确认保存运行配置" }));
    const success = await findFeedback("SuperFish 运行配置已保存；需重启或重新加载 SuperFish 宿主后生效。");
    expect(toneOf(success)).toBe("ok");
    expect(feedbackWith("运行配置未通过校验")).toBeUndefined();
    expect(posts).toBe(2);
    expect(calls.filter((c) => c.method === "POST" && c.url === RUNTIME_CONFIG_PATH)).toHaveLength(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. GlobalSearchDialog — errors float in the dialog layer, hint stays persistent
// ─────────────────────────────────────────────────────────────────────────────

describe("GlobalSearchDialog · 搜索错误浮层可达，旧 sf-gsearch-alert 内联块已移除", () => {
  it("搜索 500：danger 浮层带后端文案与重试；重试成功恢复结果，旧内联错误块不存在", async () => {
    let failSearch = true;
    const { calls } = installFetch((url, _init, method) => {
      if (method !== "GET") return undefined;
      const path = new URL(url, "http://localhost").pathname;
      if (path === "/superfish/api/projects") return okRes([]);
      if (path === "/superfish/api/bots") return okRes([]);
      if (path === "/superfish/api/functions") return okRes([]);
      if (path === "/superfish/api/search") {
        if (failSearch) return failRes("SEARCH_FAILED", "检索索引暂时不可用", 500);
        return okRes({
          query: "字幕", total: 1, countsBySource: { memory: 1, vault: 0, corpus: 0, liveSession: 0 },
          hits: [{
            source: "memory", authoritative: true, id: "mem-42", title: "字幕节奏偏好",
            snippet: "字幕每行不超过 14 个字", scopeLabel: "全局记忆", aiVisible: true, score: 1, provenanceKind: "memory",
          }],
        });
      }
      if (path === "/superfish/api/library/search") return okRes([]);
      return undefined;
    });
    render(<FeedbackLayer><GlobalSearchDialog open onClose={vi.fn()} /></FeedbackLayer>);
    const dialog = await screen.findByRole("dialog");
    await screen.findByText(/已就绪/);
    fireEvent.change(screen.getByRole("combobox", { name: "全局搜索" }), { target: { value: "字幕" } });

    const card = await findFeedback("检索索引暂时不可用");
    expect(toneOf(card)).toBe("danger");
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("检索索引暂时不可用");
    // 错误卡必须挂在真实 SfDialog 内（own FeedbackLayer），祖先无 inert/aria-hidden/hidden。
    assertDialogFeedbackReachable(dialog, card);
    expect(document.querySelector(".sf-gsearch-alert")).toBeNull();
    expect(screen.queryByText(/没有找到与/)).toBeNull();

    const searchBefore = calls.filter((c) => c.url.startsWith("/superfish/api/search?")).length;
    failSearch = false;
    // The error card may have been re-keyed while the two search legs settled; query the live card.
    const retryCard = await findFeedback("检索索引暂时不可用");
    // 重试按钮在对话框内、可聚焦、原生 button；真实用户点击才发出第二次检索。
    const retryButton = assertDialogFeedbackReachable(dialog, retryCard, "重试")!;
    expect(calls.filter((c) => c.url.startsWith("/superfish/api/search?")).length).toBe(searchBefore);
    fireEvent.click(retryButton);
    await screen.findByRole("option", { name: /字幕节奏偏好/ });
    await waitFor(() => expect(feedbackWith("检索索引暂时不可用")).toBeUndefined());
    expect(calls.filter((c) => c.url.startsWith("/superfish/api/search?")).length).toBeGreaterThan(searchBefore);
    // 成功态是真实结果（列表出现、错误卡消失），对话框仍在。
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. PolicySettingsPanel (governance) — load error floats with retry, loading stays
// ─────────────────────────────────────────────────────────────────────────────

describe("PolicySettingsPanel · 读取失败浮层可重试，加载状态保留", () => {
  it("GET /policies 失败显示 danger 浮层（含原文与重试），重试成功清除错误", async () => {
    let gets = 0;
    const { calls } = installFetch((url, _init, method) => {
      if (url === "/superfish/api/policies" && method === "GET") {
        gets++;
        if (gets === 1) return failRes("POLICY_READ_FAILED", "策略库暂不可读", 500);
        return okRes([]);
      }
      return undefined;
    });
    render(<FeedbackLayer><PolicySettingsPanel /></FeedbackLayer>);
    const card = await findFeedback("策略库暂不可读");
    expect(toneOf(card)).toBe("danger");
    expect(card.querySelector('[role="alert"]')).toBeTruthy();
    expect(document.querySelector(".sf-gov-alert")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(feedbackWith("策略库暂不可读")).toBeUndefined());
    await waitFor(() => expect(screen.getByText("权限策略与授权规则")).toBeTruthy());
    expect(calls.filter((c) => c.url === "/superfish/api/policies")).toHaveLength(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8b. CapabilityGrantRequestsView — self-rendered result survives list emptying
// ─────────────────────────────────────────────────────────────────────────────

describe("CapabilityGrantRequestsView · 一次性授权的结果浮层与真实失败", () => {
  const READ_CAP = {
    id: "cp_readnotes", stableKey: "fixture.read:list_notes", displayName: "只读笔记",
    description: "读取示例笔记。", source: "plugin", sourceRef: "fixture://read",
    riskClass: "read", effectKind: "none_read", idempotent: true, productionReady: true,
    manifestEnabled: true, riskFloor: "owner_confirm",
    registeredAt: TS, updatedAt: TS,
  };
  const GRANT_PATH = "/superfish/api/companion/tool-capabilities/owner/requests";
  function grantRequest() {
    const now = Date.now();
    return {
      requestId: "crq-1", capabilityId: "cp_readnotes", scope: "notes:read", callId: "call-1",
      agentId: "agent-1", sessionId: "sess-1",
      requestedAt: new Date(now - 1_000).toISOString(), expiresAt: new Date(now + 60_000).toISOString(),
      state: "pending", decidedAt: null, grantExpiresAt: null, consumedAt: null,
    };
  }

  it("决定失败：danger 浮层显示安全文案、申请仍在并可再次确认；成功后即使列表清空，浮层 ok 结果仍保留", async () => {
    let decisions = 0;
    const { calls } = installFetch((url, _init, method) => {
      const path = new URL(url, "http://localhost").pathname;
      if (method === "GET" && path === GRANT_PATH) return okRes({ pendingCount: 1, items: [grantRequest()] });
      if (method === "POST" && path.startsWith(`${GRANT_PATH}/crq-1/`)) {
        decisions++;
        if (decisions === 1) return failRes("GRANT_REQUEST_EXPIRED", "raw server detail", 409);
        return okRes({ state: "consumed" });
      }
      return undefined;
    });
    render(
      <FeedbackLayer>
        <CapabilityGrantRequestsView density="full" capabilities={[READ_CAP] as never} />
      </FeedbackLayer>,
    );
    await screen.findByText("只读笔记");
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认允许一次" }));

    const failure = await findFeedback("这个能力授权申请已过期。");
    expect(toneOf(failure)).toBe("danger");
    expect(failure.textContent).not.toContain("raw server detail");
    // 申请没有被假成功移除，用户可再次确认（第二次真请求）。
    expect(screen.getByRole("button", { name: "确认允许一次" })).toBeTruthy();
    expect(decisions).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "确认允许一次" }));
    const success = await findFeedback("已允许，她正在执行这一次操作。");
    expect(toneOf(success)).toBe("ok");
    expect(feedbackWith("这个能力授权申请已过期。")).toBeUndefined();
    // 列表已空（组件返回 null 分支之外仍保留结果卡），不出现内联 sf-self-error。
    expect(screen.queryByRole("button", { name: "允许一次" })).toBeNull();
    expect(document.querySelector(".sf-grant-request .sf-self-error")).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    expect(calls.filter((c) => c.method === "POST")[1]!.url).toContain("/crq-1/allow");
  });

  it("传入 onNotice 的宿主面板：成功结果交给面板汇总（子区块不重复渲染卡片）", async () => {
    installFetch((url, _init, method) => {
      const path = new URL(url, "http://localhost").pathname;
      if (method === "GET" && path === GRANT_PATH) return okRes({ pendingCount: 1, items: [grantRequest()] });
      if (method === "POST" && path.startsWith(`${GRANT_PATH}/crq-1/`)) return okRes({ state: "consumed" });
      return undefined;
    });
    const onNotice = vi.fn();
    render(
      <FeedbackLayer>
        <CapabilityGrantRequestsView density="compact" capabilities={[READ_CAP] as never} onNotice={onNotice} />
      </FeedbackLayer>,
    );
    await screen.findByText("只读笔记");
    fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认允许一次" }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("已允许，她正在执行这一次操作。"));
    expect(feedbackCards()).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8c. AssetDirectoryView — save failure/success float, draft preserved on failure
// ─────────────────────────────────────────────────────────────────────────────

describe("AssetDirectoryView · 成果区编辑保存结果浮层化", () => {
  const ENTRY = {
    entryId: "ae-1", fileName: "脚本.md", relativeDir: "成果/脚本",
    workspaceLabel: "会话工作区", sizeText: "1.2 KB", editedByUser: false, contentText: "第一版正文",
  };
  it("保存失败保留编辑态与草稿并显示 danger；再次保存成功才显示 ok 浮层与新版本指纹", async () => {
    let saves = 0;
    const { calls } = installFetch((url, init, method) => {
      if (method === "GET" && url.includes("/asset-directory")) return okRes({ items: [ENTRY] });
      if (method === "POST" && url === "/superfish/api/v3/asset-edit") {
        saves++;
        if (saves === 1) return failRes("ASSET_EDIT_FAILED", "成果文件被占用，保存失败", 409);
        const body = JSON.parse(String(init?.body)) as { content: string };
        return okRes({
          entry: { ...ENTRY, contentText: body.content },
          editedByUser: true,
          newContentHash: "abcdef1234567890",
          sourceLabel: "由你手动编辑",
        });
      }
      return undefined;
    });
    render(<FeedbackLayer><AssetDirectoryView active projectKey="pk" /></FeedbackLayer>);
    await screen.findByText("脚本.md");
    fireEvent.click(screen.getByTestId("edit-asset-btn-ae-1"));
    const textarea = screen.getByTestId("asset-textarea-ae-1") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "改过的正文" } });
    fireEvent.click(screen.getByTestId("save-asset-btn-ae-1"));

    const failure = await findFeedback("成果文件被占用，保存失败");
    expect(toneOf(failure)).toBe("danger");
    expect(feedbackWith("已保存「脚本.md」的修改")).toBeUndefined();
    expect(screen.getByTestId("asset-textarea-ae-1")).toBeTruthy();
    expect((screen.getByTestId("asset-textarea-ae-1") as HTMLTextAreaElement).value).toBe("改过的正文");
    expect(saves).toBe(1);

    fireEvent.click(screen.getByTestId("save-asset-btn-ae-1"));
    const success = await findFeedback("已保存「脚本.md」的修改，生成新版本");
    expect(toneOf(success)).toBe("ok");
    expect(feedbackWith("成果文件被占用，保存失败")).toBeUndefined();
    expect(saves).toBe(2);
    expect(screen.queryByTestId("asset-textarea-ae-1")).toBeNull();
    expect(screen.getByTestId("asset-version-hash-ae-1").textContent).toContain("abcdef123456");
    expect(document.querySelector(".sf-dl-notice-ok")).toBeNull();
    expect(document.querySelector(".sf-dl-notice-err")).toBeNull();
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. Regression guards: legacy inline markers gone; helper rejects old markup
// ─────────────────────────────────────────────────────────────────────────────

describe("回归护栏 · 旧内联提示位已移除（失败对照）", () => {
  it("失败对照：内联旧提示不会被视为可用浮层反馈（若回退到旧标记，上面的正例断言会失败）", () => {
    const host = document.createElement("div");
    host.innerHTML = '<div class="sf-library-inline-notice" role="status">已保存</div>';
    document.body.appendChild(host);
    // 旧标记既不在 .sf-feedback-stack 中，也不是 .sf-feedback 卡片。
    expect(feedbackWith("已保存")).toBeUndefined();
    expect(document.querySelector(".sf-library-inline-notice")).not.toBeNull();
    host.remove();
  });

  it("负对照：错误卡落在被模态禁用的页面层（旧版缺内层）或在隐藏祖先下，可达性判据必须失败", () => {
    const makeCard = (): HTMLElement => {
      const card = document.createElement("div");
      card.className = "sf-feedback";
      card.innerHTML = '<div class="sf-feedback-actions"><button type="button">重试</button></div>';
      return card;
    };
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const lockedBackground = document.createElement("div");
    lockedBackground.setAttribute("inert", "");
    lockedBackground.setAttribute("aria-hidden", "true");
    const pageStack = document.createElement("div");
    pageStack.className = "sf-feedback-stack";
    const pageCard = makeCard();
    pageStack.appendChild(pageCard);
    lockedBackground.appendChild(pageStack);
    document.body.append(dialog, lockedBackground);

    // 旧版 SfDialog 没有内层：卡片只能落在页面层 → 不在对话框内，判据失败。
    expect(dialogFeedbackIssue(dialog, pageCard)).toMatch(/not inside the dialog/);
    expect(() => assertDialogFeedbackReachable(dialog, pageCard, "重试")).toThrow();

    // 即使把整块背景锁搬进对话框，inert/aria-hidden 祖先仍使判据失败（不可被查询/点击）。
    dialog.appendChild(lockedBackground);
    expect(dialogFeedbackIssue(dialog, pageCard)).toMatch(/\[inert\]|\[aria-hidden=true\]/);
    expect(() => assertDialogFeedbackReachable(dialog, pageCard, "重试")).toThrow();

    // 另建一个真正挂在对话框自有 .sf-feedback-stack 里、无禁用/隐藏祖先的卡片：同一判据与
    // 按钮可达性通过（证明判据不是恒红，也不会替旧层/隐藏层放行）。
    const ownStack = document.createElement("div");
    ownStack.className = "sf-feedback-stack";
    const ownCard = makeCard();
    ownStack.appendChild(ownCard);
    dialog.appendChild(ownStack);
    expect(dialogFeedbackIssue(dialog, ownCard)).toBeNull();
    const control = assertDialogFeedbackReachable(dialog, ownCard, "重试");
    expect(control).toBeTruthy();
    expect(document.activeElement).toBe(control);

    lockedBackground.remove();
    dialog.remove();
  });

  it("旧内联提示类/测试 id 不再出现在已迁移源文件中", () => {
    const read = (p: string) => readFileSync(p, "utf8");
    const projectLibrary = read("src/client/pages/projects/ProjectLibrary.tsx");
    expect(projectLibrary).not.toContain("sf-library-inline-notice");
    expect(projectLibrary).not.toContain("inDialog");
    expect(projectLibrary).toContain("inModal?: boolean");

    const kr = read("src/client/pages/projects/KrLifecycleActions.tsx");
    expect(kr).not.toContain("OK_STYLE");
    expect(kr).not.toMatch(/<div role="status" style=\{OK_STYLE\}/);

    const home = read("src/client/agent/home/HomeView.tsx");
    expect(home).not.toContain("sf-feedback-banner");
    expect(home).not.toContain('data-testid="home-feedback"');

    const search = read("src/client/components/global-search/GlobalSearchDialog.tsx");
    expect(search).not.toContain("sf-gsearch-alert");

    const decision = read("src/client/delivery/DecisionControls.tsx");
    expect(decision).not.toContain("sf-dl-notice-err");
    expect(decision).toContain('data-testid={`delivery-receipt-${kr.krId}`}');

    for (const file of [
      "src/client/delivery/ImageAnnotator.tsx",
      "src/client/delivery/VideoAnnotator.tsx",
      "src/client/delivery/SpreadsheetPreview.tsx",
    ]) {
      const src = read(file);
      expect(src).not.toContain("setErrorText");
      expect(src).not.toContain("sf-dl-notice-err\" role=\"alert\">{errorText}");
      expect(src).toContain("Feedback");
    }

    const manage = read("src/client/agent/home/ManageSelfModal.tsx");
    expect(manage).toContain("<Feedback");
    expect(manage).not.toContain('role="status">{notice}');

    // 本测试自身也不得以「手动移除 inert/aria-hidden」或假层来制造可达性。
    const self = read("tests/m6x-notice.test.tsx");
    expect(self).not.toContain(["unlock", "PageFeedbackLayer"].join(""));
    expect(self).not.toMatch(/removeAttribute\(\s*["'](?:inert|aria-hidden)["']\s*\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. LibraryDetails — 旧凭据指引迁移，全局管理/读取保护/审计保留
// ─────────────────────────────────────────────────────────────────────────────

function credentialItem(over: Record<string, unknown> = {}) {
  return {
    ...baseItem("cred-m6x", "生产数据库口令", "db.internal:5432"),
    kind: "credential", account: "app_svc", environment: "生产", version: 3,
    links: [{ projectId: "p1", name: "项目一", shared: false, readers: [] }],
    ...over,
  };
}

function credentialDetailProps(over: Record<string, unknown> = {}): ComponentProps<typeof LibraryDetails> {
  return {
    item: credentialItem() as never,
    projectId: "p1",
    members: [],
    projects: [{ projectId: "p1", name: "项目一" }],
    busy: false,
    supported: true,
    edit: vi.fn(),
    notice: vi.fn(),
    submit: vi.fn(),
    back: vi.fn(),
    ...over,
  } as ComponentProps<typeof LibraryDetails>;
}

describe("LibraryDetails · 旧凭据指引迁移与保护保留", () => {
  it("旧「知识记忆」文案改为「记忆 → 密码与凭证」：全局管理入口仍走 onCredential，授权入口保留", () => {
    const { calls } = installFetch(() => undefined);
    const onCredential = vi.fn();
    const withCallback = render(<LibraryDetails {...credentialDetailProps({ onCredential })} />);
    fireEvent.click(screen.getByRole("button", { name: "管理凭据" }));
    expect(onCredential).toHaveBeenCalledWith("cred-m6x");
    expect(document.body.textContent).not.toContain("知识记忆");
    expect(document.body.textContent).not.toContain("请在「记忆 → 密码与凭证」");
    withCallback.unmount();

    render(<LibraryDetails {...credentialDetailProps()} />);
    expect(screen.getByText("请在「记忆 → 密码与凭证」中编辑或归档凭据。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "管理凭据" })).toBeNull();
    expect(document.body.textContent).not.toContain("知识记忆");
    // 真实授权与引用入口保持原样（指定会话 / 共享明文 / 解除引用）。
    expect(screen.getByRole("button", { name: "指定会话" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "共享明文" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "解除引用" })).toBeTruthy();
    // 项目侧凭据只有元信息与管理跳转：不挂载 ProtectedValue，不触发 warm/reveal 明文路径。
    expect(document.querySelector(".sfl-protected")).toBeNull();
    expect(screen.queryByRole("button", { name: "查看明文" })).toBeNull();
    expect(calls.some((call) => call.url.includes("/library/warm") || call.url.includes("/library/reveal"))).toBe(false);

    const source = readFileSync("src/client/pages/projects/LibraryDetails.tsx", "utf8");
    expect(source).not.toContain("知识记忆");
    expect(source).toContain("请在「记忆 → 密码与凭证」中编辑或归档凭据。");
  });

  it("读取保护与审计保留：明文只写入不可控 code，读取记录按真实接口展示", async () => {
    const secret = "占位演示口令-M6X";
    const { calls } = installFetch((url, _init, method) => {
      if (url === "/superfish/api/library/warm" && method === "POST") return okRes({ warmed: true });
      if (url === "/superfish/api/library/reveal" && method === "POST") return okRes({ secret });
      if (url === "/superfish/api/library/reads?id=cred-m6x" && method === "GET") {
        return okRes([{ actor: "成员甲", at: TS }]);
      }
      return undefined;
    });
    render(<LibraryDetails {...credentialDetailProps({ projectId: undefined })} />);
    expect(screen.queryByText(secret)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看明文" }));
    await waitFor(() => expect(document.querySelector(".sfl-protected code")?.textContent).toBe(secret));
    const code = document.querySelector(".sfl-protected code") as HTMLElement;
    expect(code.hidden).toBe(false);
    const holders = [...document.querySelectorAll("*")].filter((el) =>
      el.textContent === secret && el.children.length === 0);
    expect(holders).toEqual([code]);
    expect(screen.getByRole("button", { name: "隐藏" })).toBeTruthy();
    const reveal = calls.find((c) => c.url === "/superfish/api/library/reveal");
    expect(reveal?.method).toBe("POST");
    expect(reveal?.body).toEqual({ id: "cred-m6x", version: 3 });

    fireEvent.click(screen.getByRole("button", { name: "读取记录" }));
    expect(await screen.findByText("成员甲")).toBeTruthy();
    expect(screen.getByText("读取记录 · 最近 30 次")).toBeTruthy();
    const reads = calls.find((c) => c.url === "/superfish/api/library/reads?id=cred-m6x");
    expect(reads?.method).toBe("GET");
  });

  it("解密失败：无 onError 直挂时保留原内联 role=alert 文案；接入 onError 时只交浮层、不重复内联", async () => {
    const failureMessage = "无法解密此凭据，请检查 Windows 用户、设备和条目完整性。";
    installFetch((url, _init, method) => {
      if (url === "/superfish/api/library/warm" && method === "POST") return okRes({ warmed: true });
      if (url === "/superfish/api/library/reveal" && method === "POST") {
        return failRes("LIBRARY_INVALID", failureMessage, 400);
      }
      return undefined;
    });
    const direct = render(<LibraryDetails {...credentialDetailProps({ projectId: undefined })} />);
    fireEvent.click(screen.getByRole("button", { name: "查看明文" }));
    const inline = await screen.findByRole("alert");
    expect(inline.textContent).toBe(failureMessage);
    expect(inline.className).toContain("sfl-warning");
    expect(document.querySelector(".sfl-protected code")?.textContent).toBe("");
    expect(screen.getByRole("button", { name: "查看明文" })).toBeTruthy();
    direct.unmount();

    const onError = vi.fn();
    render(<LibraryDetails {...credentialDetailProps({ projectId: undefined, onError })} />);
    fireEvent.click(screen.getByRole("button", { name: "查看明文" }));
    await waitFor(() => expect(onError).toHaveBeenCalledWith({ code: "LIBRARY_INVALID", message: failureMessage }));
    expect(onError).toHaveBeenCalledWith(null);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain(failureMessage);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. CapabilityCenter — 连续保存不撞键，提示浮层不挤布局且按时消退
// ─────────────────────────────────────────────────────────────────────────────

const CAP_PATH = "/superfish/api/companion/tool-capabilities";
const CAP_EMPTY_LIMITS = {
  maxScopes: 32, scopeMaxChars: 128, maxCallsPerWindow: 1000, windowSecondsMax: 86400,
  noteMaxChars: 500, pageDefaultLimit: 20, pageMaxLimit: 50,
};
const TOOL_CARRIER_PREVIEW_SNAPSHOT = {
  state: "absent", canProvision: true, reason: null, carrier: null,
  preset: { tools: ["system.health", "project.summary"], scopes: ["system:read", "project:read"] },
  presetGrantActive: false,
  gray: { enabled: false, state: "disabled", reasons: [] },
  configError: null,
  confirm: { field: "confirm", value: true },
};

describe("CapabilityCenter · 连续保存不撞键，提示浮层不挤布局且按时消退", () => {
  it("运行配置连续保存两次：console.error 无同键警告，提示不落入文档流并按计算时长自动消退；工具循环仍可独立开启", async () => {
    let runtimePosts = 0;
    let loopPosts = 0;
    const { calls } = installFetch((url, _init, method) => {
      if (url === CAP_PATH && method === "GET") return okRes({ capabilities: [], limits: CAP_EMPTY_LIMITS });
      if (url === RUNTIME_CONFIG_PATH && method === "GET") return okRes(DEFAULT_RUNTIME_SNAPSHOT);
      if (url === RUNTIME_CONFIG_PATH && method === "POST") {
        runtimePosts += 1;
        return okRes({ ...DEFAULT_RUNTIME_SNAPSHOT, reloadRequired: true });
      }
      if (url === TOOL_LOOP_PATH && method === "GET") return okRes(TOOL_LOOP_SNAPSHOT);
      if (url === TOOL_LOOP_PATH && method === "POST") {
        loopPosts += 1;
        return okRes({ ...TOOL_LOOP_SNAPSHOT, enabled: true });
      }
      if (url === "/superfish/api/companion/tool-carrier/provision" && method === "GET") {
        return okRes(TOOL_CARRIER_PREVIEW_SNAPSHOT);
      }
      if (url.startsWith(`${CAP_PATH}/owner/requests`) && method === "GET") {
        return okRes({ pendingCount: 0, items: [] });
      }
      return undefined;
    });
    // spy 保留原实现（不换 mockImplementation）：真实告警仍会打到 stderr，且断言变红，绝不吞警告。
    const consoleError = vi.spyOn(console, "error");
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    const noticeText = "SuperFish 运行配置已保存；需重启或重新加载 SuperFish 宿主后生效。";
    const expectedDuration = Math.min(12000, Math.max(4200, Array.from(noticeText).length * 120));
    try {
      render(<CapabilityCenter onClose={() => {}} />);
      const dialog = await screen.findByRole("dialog", { name: "工具能力" });
      await within(dialog).findByTestId("runtime-config-section");
      await waitFor(() => expect(within(dialog).getByTestId("runtime-config-state").textContent).toBe("已启用"));
      await waitFor(() => expect(within(dialog).getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));

      const saveRuntime = async (): Promise<void> => {
        fireEvent.click(within(dialog).getByTestId("runtime-config-save"));
        fireEvent.click(await within(dialog).findByRole("button", { name: "确认保存运行配置" }));
      };
      await saveRuntime();
      await waitFor(() => expect(runtimePosts).toBe(1));
      const first = await waitFor(() => {
        const found = feedbackWith(noticeText);
        expect(found, "首次保存的 ok 浮层").toBeTruthy();
        return found!;
      });
      expect(blockedAncestor(first)).toBeNull();

      const secondSaveAt = Date.now();
      await saveRuntime();
      await waitFor(() => expect(runtimePosts).toBe(2));
      // 第二次保存生成新的 notice.id 与新的工具循环 revision；旧实现两者同为数字 2 会再次撞键。
      const second = await waitFor(() => {
        const found = feedbackWith(noticeText);
        expect(found, "第二次保存的 ok 浮层").toBeTruthy();
        expect(found).not.toBe(first);
        return found!;
      });
      // 工具循环区随 revision 重新读取：初始 1 次 + 两次保存后各 1 次。
      await waitFor(() => expect(
        calls.filter((c) => c.method === "GET" && c.url === TOOL_LOOP_PATH),
      ).toHaveLength(3));
      const duplicateKeyCalls = consoleError.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string"
          && /same key|two children with the same key|Keys should be unique/i.test(arg)));
      expect(duplicateKeyCalls, "连续保存后不得出现 React duplicate key 警告").toEqual([]);

      // 提示在反馈层（对话框自有 stack）里，不在 .sf-dialog-body / .sf-cap 文档流中，不挤布局。
      const stack = second.closest(".sf-feedback-stack") as HTMLElement;
      const cap = dialog.querySelector(".sf-cap") as HTMLElement;
      expect(stack).toBeTruthy();
      expect(dialog.contains(second)).toBe(true);
      expect(dialog.contains(stack)).toBe(true);
      expect(cap.contains(second)).toBe(false);
      expect(dialog.querySelector(".sf-dialog-body")?.contains(second)).toBe(false);
      expect(blockedAncestor(second)).toBeNull();
      const styleText = Array.from(dialog.querySelectorAll("style"))
        .map((s) => s.textContent ?? "").join("\n");
      expect(styleText).toMatch(/\.sf-feedback-stack\s*\{[^}]*position:\s*absolute/);
      expect(styleText).toMatch(/\.sf-feedback-stack\s*\{[^}]*pointer-events:\s*none/);
      expect(styleText).toMatch(/\.sf-feedback\s*\{[^}]*pointer-events:\s*auto/);

      // 按时消退：ok 提示按 120ms/字、4200–12000ms 计算定时，真实时钟到点后卡片与空 stack 一并移除。
      expect(timeoutSpy.mock.calls.some(([, delay]) => delay === expectedDuration)).toBe(true);
      await waitFor(() => expect(second.isConnected).toBe(false), {
        timeout: expectedDuration + 4000, interval: 50,
      });
      const elapsed = Date.now() - secondSaveAt;
      expect(elapsed).toBeGreaterThanOrEqual(expectedDuration - 200);
      expect(elapsed).toBeLessThan(expectedDuration + 4000);
      expect(feedbackWith(noticeText)).toBeUndefined();
      await waitFor(() => expect(dialog.querySelector(".sf-feedback-stack")).toBeNull());

      // 提示消退后工具循环仍可独立开启，且同样只出现浮层 ok 卡、无同键警告。
      const loop = within(dialog).getByTestId("tool-loop-config-section");
      fireEvent.click(within(loop).getByRole("switch", { name: "对话工具循环（实验）开关" }));
      fireEvent.click(within(loop).getByRole("button", { name: /确认开启/ }));
      await waitFor(() => expect(loopPosts).toBe(1));
      const loopCard = await findFeedback("对话工具循环（实验）已开启。");
      expect(toneOf(loopCard)).toBe("ok");
      expect(dialog.contains(loopCard)).toBe(true);
      await waitFor(() => expect(
        within(dialog).getByTestId("tool-loop-config-state").textContent,
      ).toBe("已开启"));
      expect(consoleError.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string"
          && /same key|two children with the same key|Keys should be unique/i.test(arg)))).toEqual([]);
    } finally {
      consoleError.mockRestore();
      timeoutSpy.mockRestore();
    }
  });
});
