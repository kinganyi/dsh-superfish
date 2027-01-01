// @vitest-environment jsdom
/**
 * Soul shell pure unit tests: LeaveGuardRegistry + soulNavMapper 13-member exhaustiveness & exact shapes.
 * Includes the IN-029 boundary test of the shell's field-credential bridge: the real FieldSpacePage /
 * MemoryWorkspace arrive from the sibling trees at merge time, so this tree stubs those two module
 * boundaries while keeping the real StageN1Shell, LeaveGuardRegistry and soulNavMapper.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceProvider } from "../src/client/stage-n1/shell/Appearance.tsx";
import { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import { LeaveGuardRegistry, type LeaveGuardFn } from "../src/client/stage-n1/shell/shellLeaveGuard.ts";
import {
  mapCredentialsDispatch,
  mapSoulNavTarget,
  SOUL_TABS,
  TABLIST_ARIA_OWNS,
} from "../src/client/stage-n1/shell/soulNavMapper.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { clearDeepLinkQueue } from "../src/client/platform/navigator.ts";
import type { SfNavTarget } from "../src/client/platform/navigator.ts";
import { installSoulShellMockFetch } from "./soul-shell-mock-fetch";

const boundary = vi.hoisted(() => ({
  fieldProps: null as null | Record<string, unknown>,
}));

// Stub only the field page entry: it renders a button per shell callback so the shell's real props
// (registerLeaveGuard / onOpenCredentials / onOpenSettings) can be exercised before the field tree merges.
vi.mock("../src/client/field/index.ts", async () => {
  const React = await import("react");
  const FieldSpacePage = (props: Record<string, unknown>) => {
    boundary.fieldProps = props;
    const onOpenCredentials = props.onOpenCredentials as (() => void) | undefined;
    const onOpenSettings = props.onOpenSettings as ((section?: string, anchor?: string) => void) | undefined;
    return React.createElement(
      "div",
      { "data-testid": "stub-field-page" },
      React.createElement("button", {
        type: "button",
        "data-testid": "stub-open-credentials",
        onClick: () => { onOpenCredentials?.(); },
      }, "打开密码与凭证"),
      React.createElement("button", {
        type: "button",
        "data-testid": "stub-legacy-credential-settings",
        onClick: () => { onOpenSettings?.("storage", "credential-library"); },
      }, "旧凭据设置入口"),
      React.createElement("button", {
        type: "button",
        "data-testid": "stub-other-settings",
        onClick: () => { onOpenSettings?.("prefs"); },
      }, "其他设置"),
    );
  };
  return { FieldSpacePage };
});

// Stub the memory workspace entry: records the real shell navTarget (lens + seq) as DOM attributes.
vi.mock("../src/client/components/memory/index.ts", async () => {
  const React = await import("react");
  const MemoryWorkspace = (props: Record<string, unknown>) => {
    const nav = props.navTarget as { readonly lens?: string; readonly seq?: number } | null | undefined;
    return React.createElement("div", {
      "data-testid": "stub-memory-page",
      "data-lens": nav?.lens ?? "",
      "data-seq": nav?.seq === undefined ? "" : String(nav.seq),
    });
  };
  return { MemoryWorkspace };
});

describe("LeaveGuardRegistry：离开守卫注册、放行、取消与注销安全", () => {
  it("守卫未调 proceed 时不执行 commit（不写 navState / 不切 tab）；调 proceed 后只执行一次 commit", () => {
    const reg = new LeaveGuardRegistry();
    let capturedProceed: (() => void) | null = null;
    const guard = vi.fn<LeaveGuardFn>((proceed, _reason) => {
      capturedProceed = proceed;
      // Simulate user seeing a confirm dialog and not deciding yet (or cancelling).
    });
    reg.register("project", guard);
    const commit = vi.fn();

    const immediate = reg.attemptSwitch("project", "works", "切换一级页面", commit);
    expect(immediate).toBe(false);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(guard.mock.calls[0]?.[1]).toBe("切换一级页面");
    expect(commit).not.toHaveBeenCalled();

    // Calling proceed() once commits exactly once; repeated proceed() is idempotent.
    capturedProceed?.();
    expect(commit).toHaveBeenCalledTimes(1);
    capturedProceed?.();
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("只查当前要离开页的守卫：其它页守卫不被触发；同 id 切页直接执行 afterSwitch 不触发守卫", () => {
    const reg = new LeaveGuardRegistry();
    const projectGuard = vi.fn<LeaveGuardFn>((proceed) => proceed());
    const worksGuard = vi.fn<LeaveGuardFn>((proceed) => proceed());
    reg.register("project", projectGuard);
    reg.register("works", worksGuard);

    const sameCommit = vi.fn();
    expect(reg.attemptSwitch("project", "project", "同页", sameCommit)).toBe(true);
    expect(sameCommit).toHaveBeenCalledTimes(1);
    expect(projectGuard).not.toHaveBeenCalled();
    expect(worksGuard).not.toHaveBeenCalled();

    expect(reg.attemptSwitch("project", "knowledge", "跨页", vi.fn())).toBe(true);
    expect(projectGuard).toHaveBeenCalledTimes(1);
    expect(worksGuard).not.toHaveBeenCalled();
  });

  it("注销函数幂等且带引用判断：旧注销绝不误删后注册的新守卫", () => {
    const reg = new LeaveGuardRegistry();
    const g1 = vi.fn<LeaveGuardFn>();
    const g2 = vi.fn<LeaveGuardFn>();
    const unreg1 = reg.register("memory", g1);
    const unreg2 = reg.register("memory", g2);

    unreg1();
    unreg1(); // idempotent
    expect(reg.get("memory")).toBe(g2);
    expect(reg.has("memory")).toBe(true);

    // A no-longer-current guard calling attemptSwitch sees the NEW guard (g2).
    reg.attemptSwitch("memory", "project", "检查", vi.fn());
    expect(g1).not.toHaveBeenCalled();
    expect(g2).toHaveBeenCalledTimes(1);

    unreg2();
    expect(reg.has("memory")).toBe(false);
    unreg2();
  });
});

describe("soulNavMapper：全 13 个 SfNavTarget 纯映射精确字段", () => {
  it("SOUL_TABS / aria-owns 六项固定顺序正确", () => {
    expect([...SOUL_TABS]).toEqual(["project", "works", "knowledge", "bot", "evolution", "settings"]);
    expect(TABLIST_ARIA_OWNS).toBe("sf-soul-tab-project sf-soul-tab-works sf-soul-tab-knowledge sf-soul-tab-bot sf-soul-tab-evolution sf-soul-tab-settings");
  });

  it("home / project（含空 key 特殊分支与退化空 key）映射", () => {
    expect(mapSoulNavTarget({ type: "home", focus: "projects" }, 1)).toEqual({ tab: "project", fieldNav: null });
    const homeChat = mapSoulNavTarget({ type: "home", focus: "chat" }, 2);
    expect(homeChat).toMatchObject({ tab: "evolution", homeNav: { subTab: "home", focus: "chat", seq: 2 } });
    const homeDefault = mapSoulNavTarget({ type: "home" }, 3);
    expect(homeDefault).toEqual({ tab: "evolution", homeNav: { subTab: "home", seq: 3 } });

    const proj = mapSoulNavTarget({ type: "project", key: " p-a ", view: "materials", workId: "out1", versionId: "d1", krId: "kr1" }, 4);
    expect(proj.tab).toBe("project");
    expect(proj.fieldNav).toEqual({ key: " p-a ", view: "materials", workId: "out1", versionId: "d1", krId: "kr1", seq: 4 });

    const bindBot = mapSoulNavTarget({ type: "project", key: "", view: "sessions", botId: "bot_x" }, 5);
    expect(bindBot).toMatchObject({ tab: "project", fieldNav: { key: "", view: "sessions", botId: "bot_x", seq: 5 } });

    const badEmpty = mapSoulNavTarget({ type: "project", key: "  ", view: "goal" }, 6);
    expect(badEmpty.tab).toBe("project");
    expect(badEmpty.fieldNav).toBeNull();
    expect(badEmpty.notice).toContain("请先选择要打开的项目");
  });

  it("artifact 直落 works；delivery 按契约 17 §4.3 落 project 携带 projectKey/krId/workId", () => {
    expect(mapSoulNavTarget({ type: "artifact", artifactId: "out-1", versionId: "dv-1" }, 7)).toEqual({
      tab: "works",
      worksNav: { artifactId: "out-1", versionId: "dv-1", seq: 7 },
    });
    expect(mapSoulNavTarget({ type: "artifact", artifactId: "  " }, 8)).toMatchObject({
      tab: null,
      alert: expect.stringContaining("交付物标识为空"),
    });
    expect(mapSoulNavTarget({ type: "delivery", projectKey: "ka", krId: "kr-1", deliveryId: "dv-9" }, 9)).toEqual({
      tab: "project",
      fieldNav: { key: "ka", view: "results", krId: "kr-1", workId: "dv-9", seq: 9 },
    });
    const noDeliveryId = mapSoulNavTarget({ type: "delivery", projectKey: "ka", krId: "kr-1" }, 10);
    expect(noDeliveryId).toEqual({
      tab: "project",
      fieldNav: { key: "ka", view: "results", krId: "kr-1", seq: 10 },
    });
    expect(noDeliveryId.fieldNav && "workId" in noDeliveryId.fieldNav).toBe(false);
  });

  it("vault-doc / memory（无 query 键）/ library-shelf 映射", () => {
    const vd = mapSoulNavTarget({ type: "vault-doc", docId: "doc-tiaose", version: 2, line: 9 }, 10);
    expect(vd).toEqual({
      tab: "knowledge",
      memoryNav: { lens: "knowledge", docId: "doc-tiaose", version: 2, line: 9, seq: 10 },
    });

    const mem = mapSoulNavTarget({ type: "memory", entryId: "m1" }, 11);
    expect(mem).toEqual({ tab: "knowledge", memoryNav: { lens: "memory", entryId: "m1", seq: 11 } });
    expect(mem.memoryNav && "query" in mem.memoryNav).toBe(false);

    expect(mapSoulNavTarget({ type: "library-shelf", segment: "docs", q: "笔记" }, 12)).toMatchObject({
      tab: "knowledge",
      memoryNav: { lens: "knowledge", query: "笔记", seq: 12 },
    });
    expect(mapSoulNavTarget({ type: "library-shelf", segment: "memories" }, 13)).toMatchObject({
      tab: "knowledge",
      memoryNav: { lens: "memory", query: "", seq: 13 },
    });
  });

  it("bot 空 botId 只切 tab 不下发 partnersNav；proposal / settings / onboarding-run / analysis / session", () => {
    expect(mapSoulNavTarget({ type: "bot", botId: "   ", tab: "overview" }, 14)).toEqual({
      tab: "bot",
      partnersNav: null,
    });
    expect(mapSoulNavTarget({ type: "bot", botId: " bot_designer ", tab: "functions" }, 15)).toEqual({
      tab: "bot",
      partnersNav: { botId: "bot_designer", tab: "functions", seq: 15 },
    });

    const pReal = mapSoulNavTarget({ type: "proposal", proposalId: "prop-1" }, 16);
    expect(pReal).toMatchObject({ tab: "evolution", homeNav: { subTab: "growth", growthView: "stage", proposalId: "prop-1", seq: 16 } });
    const pEmpty = mapSoulNavTarget({ type: "proposal", proposalId: "" }, 17);
    expect(pEmpty.homeNav).toMatchObject({ proposalId: "", growthView: "stage" });
    expect(pEmpty.alert).toBeUndefined();
    expect(mapSoulNavTarget({ type: "proposal", proposalId: "p1", tab: "self" }, 18).tab).toBeNull();

    // IN-029 legacy credential address now lands on 记忆 → 密码与凭证.
    expect(mapSoulNavTarget({ type: "settings", section: "storage", anchor: "credential-library" }, 19)).toEqual({
      tab: "knowledge",
      memoryNav: { lens: "credentials", seq: 19 },
    });
    expect(mapSoulNavTarget({ type: "onboarding-run", runId: "run_7" }, 20)).toEqual({
      tab: null,
      action: "open-ingest",
      runId: "run_7",
    });
    expect(mapSoulNavTarget({ type: "onboarding-run", runId: "  " }, 21).action).toBeUndefined();
    expect(mapSoulNavTarget({ type: "analysis", groupKind: "corpus_triage" }, 22)).toEqual({
      tab: "evolution",
      homeNav: { subTab: "growth", growthView: "batches", groupKind: "corpus_triage", seq: 22 },
    });
    expect(mapSoulNavTarget({ type: "analysis" }, 23).homeNav).toMatchObject({ growthView: "batches", groupKind: "corpus_triage" });
    expect(mapSoulNavTarget({ type: "session", sessionId: "host-1" }, 24)).toEqual({ tab: null });
  });

  it("类型层 13 个成员全覆盖编译期校验", () => {
    const all: SfNavTarget[] = [
      { type: "home" },
      { type: "project", key: "k" },
      { type: "artifact", artifactId: "a" },
      { type: "delivery", projectKey: "p", krId: "k" },
      { type: "vault-doc", docId: "d" },
      { type: "memory", entryId: "m" },
      { type: "library-shelf", segment: "docs" },
      { type: "bot", botId: "b" },
      { type: "proposal", proposalId: "p" },
      { type: "settings", section: "prefs" },
      { type: "onboarding-run", runId: "r" },
      { type: "analysis" },
      { type: "session", sessionId: "s" },
    ];
    expect(new Set(all.map((t) => t.type)).size).toBe(13);
    for (let i = 0; i < all.length; i += 1) {
      expect(() => mapSoulNavTarget(all[i]!, 100 + i)).not.toThrow();
    }
  });

  it("IN-029 旧凭据设置入口仅精确 storage+credential-library 兼容到记忆凭证镜头；其余设置定位不变", () => {
    const legacy = mapSoulNavTarget({ type: "settings", section: "storage", anchor: "credential-library" }, 31);
    expect(legacy).toEqual({ tab: "knowledge", memoryNav: { lens: "credentials", seq: 31 } });
    expect(legacy).toEqual(mapCredentialsDispatch(31));
    expect(legacy.settingsNav).toBeUndefined();
    expect(legacy.memoryNav && "docId" in legacy.memoryNav).toBe(false);

    expect(mapSoulNavTarget({ type: "settings", section: "storage" }, 32)).toEqual({
      tab: "settings",
      settingsNav: { section: "storage", seq: 32 },
    });
    expect(mapSoulNavTarget({ type: "settings", section: "storage", anchor: "backup-center" }, 33)).toEqual({
      tab: "settings",
      settingsNav: { section: "storage", anchor: "backup-center", seq: 33 },
    });
    expect(mapSoulNavTarget({ type: "settings", section: "security", anchor: "bot-policy-panel" }, 34)).toEqual({
      tab: "settings",
      settingsNav: { section: "security", anchor: "bot-policy-panel", seq: 34 },
    });
    expect(mapSoulNavTarget({ type: "settings", section: "prefs" }, 35)).toEqual({
      tab: "settings",
      settingsNav: { section: "prefs", seq: 35 },
    });
    // Only the exact retired triple is redirected; same anchor under another section stays a settings link.
    expect(mapSoulNavTarget({ type: "settings", section: "prefs", anchor: "credential-library" }, 36)).toEqual({
      tab: "settings",
      settingsNav: { section: "prefs", anchor: "credential-library", seq: 36 },
    });
    // Fresh seq per call: each dispatch gets its own sequence number.
    expect(mapCredentialsDispatch(37)).not.toEqual(mapCredentialsDispatch(38));
  });
});

describe("StageN1Shell 现场凭据导航（field/memory 边界桩，真实壳+映射+离开守卫）", () => {
  const tab = (id: string): HTMLElement => document.getElementById(`sf-soul-tab-${id}`) as HTMLElement;

  function mountBoundaryShell(): void {
    render(
      <AppearanceProvider mode="light">
        <StageN1Shell
          openSession={vi.fn()}
          settingsPage={<div data-testid="stub-settings">设置</div>}
        />
      </AppearanceProvider>,
    );
  }

  beforeEach(() => {
    cleanup();
    clearDeepLinkQueue();
    clearSuperfishCache();
    boundary.fieldProps = null;
    window.history.replaceState(null, "", "/");
    try {
      window.localStorage.clear();
      window.sessionStorage.clear();
    } catch { /* ignore storage */ }
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    installSoulShellMockFetch({ pendingCount: 0 });
  });

  afterEach(() => {
    cleanup();
    clearDeepLinkQueue();
    clearSuperfishCache();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("onOpenCredentials 经统一分发切到 记忆/credentials 且每次新 seq；旧 settings 入口同落点；其他设置定位不变", async () => {
    mountBoundaryShell();
    await screen.findByTestId("stub-field-page");
    expect(tab("project").getAttribute("aria-selected")).toBe("true");
    expect(typeof boundary.fieldProps?.onOpenCredentials).toBe("function");

    // 1) The new field callback lands on knowledge → credentials with a real navTarget seq.
    fireEvent.click(screen.getByTestId("stub-open-credentials"));
    await waitFor(() => expect(tab("knowledge").getAttribute("aria-selected")).toBe("true"));
    const first = await screen.findByTestId("stub-memory-page");
    expect(first.getAttribute("data-lens")).toBe("credentials");
    const seq1 = Number(first.getAttribute("data-seq"));
    expect(seq1).toBeGreaterThan(0);
    expect(tab("settings").getAttribute("aria-selected")).toBe("false");
    expect(screen.queryByTestId("stub-settings")).toBeNull();

    // 2) Calling again must dispatch a new seq (never a stale/replayed target).
    fireEvent.click(screen.getByTestId("stub-open-credentials"));
    await waitFor(() => {
      expect(Number(screen.getByTestId("stub-memory-page").getAttribute("data-seq"))).toBeGreaterThan(seq1);
    });
    const seq2 = Number(screen.getByTestId("stub-memory-page").getAttribute("data-seq"));
    expect(screen.getByTestId("stub-memory-page").getAttribute("data-lens")).toBe("credentials");

    // 3) The retired settings credential entry stays compatible and lands on the same memory lens.
    fireEvent.click(screen.getByTestId("stub-legacy-credential-settings"));
    await waitFor(() => {
      expect(Number(screen.getByTestId("stub-memory-page").getAttribute("data-seq"))).toBeGreaterThan(seq2);
    });
    expect(tab("knowledge").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("stub-memory-page").getAttribute("data-lens")).toBe("credentials");
    expect(tab("settings").getAttribute("aria-selected")).toBe("false");

    // 4) Any other settings destination keeps its original landing.
    fireEvent.click(screen.getByTestId("stub-other-settings"));
    await waitFor(() => expect(tab("settings").getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByTestId("stub-settings")).toBeTruthy();
    expect(tab("knowledge").getAttribute("aria-selected")).toBe("false");
  }, 40000);

  it("onOpenCredentials 经过原有未保存离开守卫：拦截时不写 navState/不切页，proceed 后只切一次并落 credentials", async () => {
    mountBoundaryShell();
    await screen.findByTestId("stub-field-page");
    const register = boundary.fieldProps?.registerLeaveGuard as
      | ((guard: (proceed: () => void, reason?: string) => void) => () => void)
      | undefined;
    expect(typeof register).toBe("function");

    let proceed: (() => void) | null = null;
    let reason: string | undefined;
    const guard = vi.fn((p: () => void, r?: string) => {
      proceed = p;
      reason = r;
    });
    const unregister = register!(guard);

    fireEvent.click(screen.getByTestId("stub-open-credentials"));
    expect(guard).toHaveBeenCalledTimes(1);
    expect(typeof reason).toBe("string");
    expect((reason ?? "").length).toBeGreaterThan(0);
    // Blocked: active tab stays project, knowledge never mounted, no navState committed.
    expect(tab("project").getAttribute("aria-selected")).toBe("true");
    expect(tab("knowledge").getAttribute("aria-selected")).toBe("false");
    expect(screen.queryByTestId("stub-memory-page")).toBeNull();
    expect(proceed).not.toBeNull();

    // Continue editing (cancel) would simply never call proceed: still on project, no replay target.
    expect(screen.queryByTestId("stub-memory-page")).toBeNull();

    act(() => { proceed?.(); });
    await waitFor(() => expect(tab("knowledge").getAttribute("aria-selected")).toBe("true"));
    const memory = await screen.findByTestId("stub-memory-page");
    expect(memory.getAttribute("data-lens")).toBe("credentials");
    expect(Number(memory.getAttribute("data-seq"))).toBeGreaterThan(0);
    expect(guard).toHaveBeenCalledTimes(1); // proceed never re-triggers the leave guard
    unregister();
  }, 40000);
});
