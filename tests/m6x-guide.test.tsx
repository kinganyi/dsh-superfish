// @vitest-environment jsdom
/**
 * m6 guide overhaul (`tests/m6x-guide.test.tsx`, jsdom).
 *
 * Acceptance evidence for task p1-guide:
 * 1. First-run card is an independent, non-modal portal float: no document-flow footprint, no
 *    inert host, never covers `[data-window-controls]`, never steals focus on auto-show.
 * 2. First successful display persists `guide_intro_seen` for the backend current version; later
 *    mounts stay hidden; manual reopen is local-only ("重看首次提示") and returns focus on close.
 * 3. Save failure never fakes success: card stays visible with `role="alert"` and a retry action.
 * 4. First-run float and guide dialog never stack (open guide hides card; reopen hides guide).
 * 5. Guide dialog removes duplicated top/bottom copy and the duplicate inner heading, uses the
 *    finalized HTTP illustrations and SfButton/SfDialog, natural height (editor), 3-column grid
 *    CSS, real production dialog wiring and single-dialog exclusivity.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/client/onboarding/guide-defaults/production-dialogs.tsx", async () => {
  const React = await import("react");
  const { SfDialog } = await import("../src/client/components/ui/SfDialog.tsx");
  const makeFake = (kind: "project" | "memory" | "corpus") =>
    function FakeDialog(props: {
      open: boolean;
      onClose: () => void;
      apiBase?: string;
      onOpenProject?: (key: string) => void;
      onOpenSession?: (hostSessionId: string) => void;
    }) {
      if (!props.open) return null;
      return React.createElement(
        SfDialog,
        { open: true, title: `${kind} 任务`, onClose: props.onClose, "data-testid": `fake-${kind}-dialog` },
        React.createElement("span", { "data-fake-api": props.apiBase ?? "" }, `fake-${kind}-body`),
        React.createElement(
          "button",
          { type: "button", "data-testid": `fake-close-${kind}`, onClick: () => props.onClose() },
          "收起任务",
        ),
      );
    };
  const fakeDialogs = { project: makeFake("project"), memory: makeFake("memory"), corpus: makeFake("corpus") };
  return { createProductionGuideDialogs: () => fakeDialogs };
});

import { OnboardingFirstRunCard, ONBOARDING_FIRST_RUN_CSS } from "../src/client/onboarding/OnboardingFirstRunCard.tsx";
import { OnboardingGuideEntry, ONBOARDING_GUIDE_CSS } from "../src/client/onboarding/OnboardingGuideEntry.tsx";
import {
  GUIDE_INTRO_OPEN_EVENT,
  GUIDE_OPEN_EVENT,
  GUIDE_PREFERENCES_PATH,
  GUIDE_PREFERENCE_VERSION,
  defaultGuidePreferences,
  type GuidePreferencesDoc,
} from "../src/client/onboarding/guide-defaults/preferences.ts";
import { findAllowedFinalAsset } from "../src/client/agent/home/portrait/assets/manifest.ts";

const ROOT = join(import.meta.dirname, "..");
const T = "2026-12-31T08:00:00.000Z";

function jsonResponse(data: unknown, status = 200): Response {
  const ok = status >= 200 && status < 300;
  const payload = {
    ok,
    data: ok ? data : null,
    error: ok ? null : data,
    meta: { ts: T, durationMs: 1 },
  };
  return { status, ok, json: async () => payload } as unknown as Response;
}

interface Backend {
  doc: GuidePreferencesDoc;
  currentVersion: string;
  getMode: "ok" | "fail" | "deferred";
  postMode: "ok" | "fail" | "deferred";
  resolveGet: (() => void) | null;
  resolvePost: ((ok: boolean) => void) | null;
  requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
}

function makeBackend(): { state: Backend; fetchImpl: ReturnType<typeof vi.fn> } {
  const state: Backend = {
    doc: defaultGuidePreferences(),
    currentVersion: GUIDE_PREFERENCE_VERSION,
    getMode: "ok",
    postMode: "ok",
    resolveGet: null,
    resolvePost: null,
    requests: [],
  };
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : String((input as { url?: string }).url ?? input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    state.requests.push({ url, method, body });
    if (method === "GET") {
      if (state.getMode === "fail") {
        return jsonResponse({ code: "GUIDE_PREFERENCES_READ_FAILED", message: "暂时无法读取新手引导偏好，请稍后重试。" }, 503);
      }
      if (state.getMode === "deferred") {
        return await new Promise<Response>((resolve) => {
          state.resolveGet = () => resolve(jsonResponse({ preferences: state.doc, currentVersion: state.currentVersion }));
        });
      }
      return jsonResponse({ preferences: state.doc, currentVersion: state.currentVersion });
    }
    const finishPost = (mode: "ok" | "fail"): Response => {
      if (mode === "fail") {
        return jsonResponse({ code: "GUIDE_PREFERENCES_UPDATE_FAILED", message: "保存失败，请稍后重试。" }, 503);
      }
      if (url.endsWith(`${GUIDE_PREFERENCES_PATH}/card`)) {
        const version = String(body?.version ?? "");
        const action = String(body?.action ?? "");
        state.doc = action === "complete"
          ? {
              ...state.doc,
              schema_version: 1,
              version,
              guide_intro_seen: true,
              guide_intro_version: version,
              guide_intro_seen_at: T,
              card_dismissed: true,
              card_dismissed_version: version,
              card_dismissed_at: T,
              card_completed: true,
              card_completed_version: version,
              card_completed_at: T,
              updated_at: T,
            }
          : {
              ...state.doc,
              schema_version: 1,
              version,
              guide_intro_seen: true,
              guide_intro_version: version,
              guide_intro_seen_at: T,
              card_dismissed: true,
              card_dismissed_version: version,
              card_dismissed_at: T,
              updated_at: T,
            };
        return jsonResponse({ preferences: state.doc, currentVersion: state.currentVersion });
      }
      return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404);
    };
    if (state.postMode === "deferred") {
      return await new Promise<Response>((resolve) => {
        state.resolvePost = (ok: boolean) => resolve(finishPost(ok ? "ok" : "fail"));
      });
    }
    return finishPost(state.postMode);
  });
  return { state, fetchImpl };
}

async function flush(ms = 25): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
}

const setItemSpy = vi.fn();
const getItemSpy = vi.fn();

beforeEach(() => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(setItemSpy);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(getItemSpy);
  setItemSpy.mockClear();
  getItemSpy.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  setDocumentHidden(false);
});

function openGuide(): HTMLElement {
  fireEvent.click(screen.getByTestId("onboarding-guide-trigger"));
  return screen.getByTestId("onboarding-guide-dialog");
}

const OLD_DUPLICATE_COPY = [
  "新装插件不用先初始化就能直接和超级肥鱼对话",
  "下面三件事按需开始，不做也不影响正常使用",
  "三件事都可以以后再做，不做也能直接和超级肥鱼对话",
] as const;

describe("OnboardingFirstRunCard · non-modal portal float", () => {
  it("renders as a body portal float outside the mount container, without fake pills/checkboxes and without stealing focus", async () => {
    const backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetchImpl);
    const hostInput = document.createElement("input");
    document.body.appendChild(hostInput);
    hostInput.focus();
    expect(document.activeElement).toBe(hostInput);

    render(<div data-testid="mount-host"><OnboardingFirstRunCard /></div>);
    const card = await screen.findByTestId("onboarding-first-run-card");

    // Out of the mount/document flow: the mount host stays empty and the card lives on <body>.
    const mountHost = screen.getByTestId("mount-host");
    expect(mountHost.contains(card)).toBe(false);
    expect(mountHost.childElementCount).toBe(0);
    expect(card.parentElement).toBe(document.body);
    expect(card.getAttribute("data-sf-portal-root")).toBe("");

    // Non-modal float, never an inert/modal dialog.
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBeNull();
    expect(card.getAttribute("aria-label")).toBe("新手提示");
    expect(card.getAttribute("data-sf-local-escape")).toBe("");
    expect(card.style.position).toBe("fixed");
    expect(Number(card.style.zIndex)).toBeLessThan(1200);

    // No old fake capsules / duplicate checkbox / duplicate completion button.
    expect(card.querySelectorAll("li").length).toBe(0);
    expect(within(card).queryByRole("checkbox")).toBeNull();
    expect(card.textContent).not.toContain("不再显示");
    expect(card.textContent).not.toContain("收起卡片不代表授权读取目录");
    expect(within(card).queryByRole("button", { name: "完成" })).toBeNull();
    const buttons = within(card).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["知道了", "打开新手指引"]);
    for (const button of buttons) expect(button.classList.contains("sf-ui-btn")).toBe(true);

    // The finalized illustration is a real HTTP asset, never base64.
    const art = card.querySelector("img") as HTMLImageElement;
    expect(art.getAttribute("src")).toBe("/superfish/api/v3/final-assets/m4-onboarding.webp");
    expect(art.getAttribute("src")!.startsWith("data:")).toBe(false);
    expect(findAllowedFinalAsset("m4-onboarding.webp")).toBeTruthy();

    // Auto display persisted intro-seen but never stole focus from the user's input.
    await waitFor(() => expect(backend.state.requests.some((r) => r.method === "POST")).toBe(true));
    await flush();
    expect(document.activeElement).toBe(hostInput);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(getItemSpy).not.toHaveBeenCalled();
    hostInput.remove();
  });

  it("persists guide_intro_seen for the backend current version on first successful display; a fresh mount stays hidden", async () => {
    const backend = makeBackend();
    backend.state.currentVersion = "phase1-m6";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    const card = await screen.findByTestId("onboarding-first-run-card");
    expect(card).toBeTruthy();

    await waitFor(() => expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(1));
    const post = backend.state.requests.find((r) => r.method === "POST")!;
    expect(post.url).toBe("/superfish/api/onboarding/guide-preferences/card");
    expect(post.body).toEqual({ version: "phase1-m6", action: "dismiss", actor: "owner" });
    expect(backend.state.doc.guide_intro_seen).toBe(true);
    expect(backend.state.doc.guide_intro_version).toBe("phase1-m6");
    // Exactly one write even though the card remains open for reading.
    await flush();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(1);

    cleanup();
    render(<OnboardingFirstRunCard />);
    await waitFor(() =>
      expect(backend.state.requests.filter((r) => r.method === "GET").length).toBe(2),
    );
    await flush();
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
  });

  it("save failure keeps role=alert + explicit retry, and the user can close for this mount without faking a save", async () => {
    const backend = makeBackend();
    backend.state.postMode = "fail";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    const card = await screen.findByTestId("onboarding-first-run-card");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("保存失败");
    expect(within(alert).getByRole("button", { name: "重试保存" })).toBeTruthy();
    expect(card.isConnected).toBe(true);
    expect(backend.state.doc.guide_intro_seen).toBe(false);
    expect(backend.state.doc.card_dismissed).toBe(false);
    const postsAfterFailure = backend.state.requests.filter((r) => r.method === "POST").length;
    expect(postsAfterFailure).toBe(1);

    // The user may close locally for this mount: no extra POST, nothing persisted.
    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    await flush();
    expect(backend.state.doc.guide_intro_seen).toBe(false);
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(postsAfterFailure);

    // Manual reopen in this mount keeps the failure context (error + retry) without any write.
    act(() => {
      window.dispatchEvent(new Event(GUIDE_INTRO_OPEN_EVENT));
    });
    const reopened = await screen.findByTestId("onboarding-first-run-card");
    expect(within(reopened).getByRole("alert").textContent).toContain("保存失败");
    expect(within(reopened).getByRole("button", { name: "重试保存" })).toBeTruthy();
    await flush();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(postsAfterFailure);
    fireEvent.click(within(reopened).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());

    // Because nothing was saved, a fresh mount auto-shows again (no fake success).
    cleanup();
    render(<OnboardingFirstRunCard />);
    await screen.findByTestId("onboarding-first-run-card");
    await screen.findByRole("alert");

    // Explicit retry: real success clears the error and the card stays open until the user closes it.
    backend.state.postMode = "ok";
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    await waitFor(() => expect(backend.state.doc.guide_intro_seen).toBe(true));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByTestId("onboarding-first-run-card")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());

    cleanup();
    render(<OnboardingFirstRunCard />);
    await flush();
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
  });

  it("late preference GET after opening and closing the guide never pops the card or writes seen", async () => {
    const backend = makeBackend();
    backend.state.getMode = "deferred";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(
      <>
        <OnboardingFirstRunCard />
        <OnboardingGuideEntry />
      </>,
    );
    await waitFor(() => expect(backend.state.resolveGet).not.toBeNull());

    // Open the guide (and close it again) while the preference GET is still in flight.
    const dialog = openGuide();
    fireEvent.click(within(dialog.querySelector(".sf-dialog-foot") as HTMLElement).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull());

    backend.state.resolveGet!();
    await flush(40);
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(0);
    expect(backend.state.doc.guide_intro_seen).toBe(false);
  });

  it("late preference GET after a manual reopen closed never pops; the manual view writes no timestamps", async () => {
    const backend = makeBackend();
    backend.state.getMode = "deferred";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    await waitFor(() => expect(backend.state.resolveGet).not.toBeNull());

    // Manual reopen works before prefs resolve and is strictly local-only.
    act(() => {
      window.dispatchEvent(new Event(GUIDE_INTRO_OPEN_EVENT));
    });
    const manualCard = await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(document.activeElement).toBe(manualCard));

    // GET resolves unseen while the manual view is open: no auto switch, no persistence.
    backend.state.resolveGet!();
    await flush(40);
    expect(screen.getByTestId("onboarding-first-run-card")).toBeTruthy();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    await flush(40);
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(0);
    expect(backend.state.doc.guide_intro_seen).toBe(false);
    expect(backend.state.doc.card_dismissed).toBe(false);

    // A fresh mount still auto-shows and only then persists: manual view did not consume the intro.
    cleanup();
    backend.state.getMode = "ok";
    render(<OnboardingFirstRunCard />);
    await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(backend.state.doc.guide_intro_seen).toBe(true));
  });

  it("hidden document never shows or writes seen in the background; it shows and persists once visible", async () => {
    setDocumentHidden(true);
    const backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    await waitFor(() => expect(backend.state.requests.some((r) => r.method === "GET")).toBe(true));
    await flush(40);
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(0);
    expect(backend.state.doc.guide_intro_seen).toBe(false);

    // Becoming visible triggers the first real display, and only then the persistence write.
    act(() => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(backend.state.doc.guide_intro_seen).toBe(true));
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    cleanup();
    render(<OnboardingFirstRunCard />);
    await flush(40);
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
  });

  it("in-flight save failure never affects the next open; closing is immediate and stays local", async () => {
    const backend = makeBackend();
    backend.state.postMode = "deferred";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    const card = await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(backend.state.resolvePost).not.toBeNull());

    // Close immediately while the first-show save is still in flight.
    fireEvent.click(within(card).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());

    // Manual reopen is a NEW open: the old in-flight failure must not inject an error into it.
    act(() => {
      window.dispatchEvent(new Event(GUIDE_INTRO_OPEN_EVENT));
    });
    const reopened = await screen.findByTestId("onboarding-first-run-card");
    backend.state.resolvePost!(false);
    await flush(40);
    expect(screen.getByTestId("onboarding-first-run-card")).toBe(reopened);
    expect(within(reopened).queryByRole("alert")).toBeNull();
    expect(backend.state.doc.guide_intro_seen).toBe(false);
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(1);

    // Closing the manual view makes no extra write; a later mount still auto-shows (unseen).
    fireEvent.click(within(reopened).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    await flush();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(1);
    cleanup();
    backend.state.postMode = "ok";
    render(<OnboardingFirstRunCard />);
    await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(backend.state.doc.guide_intro_seen).toBe(true));
  });

  it("a late save success after closing is remembered without re-opening or closing a later manual view", async () => {
    const backend = makeBackend();
    backend.state.postMode = "deferred";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    const card = await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(backend.state.resolvePost).not.toBeNull());
    fireEvent.click(within(card).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());

    act(() => {
      window.dispatchEvent(new Event(GUIDE_INTRO_OPEN_EVENT));
    });
    const reopened = await screen.findByTestId("onboarding-first-run-card");
    backend.state.resolvePost!(true);
    await flush(40);
    // Real server success is remembered, but the currently open manual view is not touched.
    expect(backend.state.doc.guide_intro_seen).toBe(true);
    expect(screen.getByTestId("onboarding-first-run-card")).toBe(reopened);
    fireEvent.click(within(reopened).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());

    cleanup();
    render(<OnboardingFirstRunCard />);
    await flush(40);
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
  });

  it("stays silent and unrendered when the preference GET fails (no fake state, no localStorage)", async () => {
    const backend = makeBackend();
    backend.state.getMode = "fail";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    await waitFor(() => expect(backend.state.requests.length).toBe(1));
    await flush();
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(0);
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it("manual reopen is local-only, focuses the float, restores focus on Escape, and hides when the guide opens", async () => {
    const backend = makeBackend();
    backend.state.doc = {
      ...defaultGuidePreferences(),
      version: GUIDE_PREFERENCE_VERSION,
      guide_intro_seen: true,
      guide_intro_version: GUIDE_PREFERENCE_VERSION,
      card_dismissed: true,
      card_dismissed_version: GUIDE_PREFERENCE_VERSION,
      card_dismissed_at: T,
    };
    vi.stubGlobal("fetch", backend.fetchImpl);
    const trigger = document.createElement("button");
    trigger.setAttribute("data-testid", "onboarding-guide-trigger");
    trigger.textContent = "新手指引";
    document.body.appendChild(trigger);
    trigger.focus();

    render(<OnboardingFirstRunCard />);
    await flush();
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();

    act(() => {
      window.dispatchEvent(new Event(GUIDE_INTRO_OPEN_EVENT));
    });
    const card = await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(document.activeElement).toBe(card));

    // Manual reopen never writes preferences again.
    await flush();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(0);

    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    expect(document.activeElement).toBe(trigger);

    // Reopen, then opening the guide dialog must make the float step aside.
    act(() => {
      window.dispatchEvent(new Event(GUIDE_INTRO_OPEN_EVENT));
    });
    await screen.findByTestId("onboarding-first-run-card");
    act(() => {
      window.dispatchEvent(new Event(GUIDE_OPEN_EVENT));
    });
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    trigger.remove();
  });

  it("opening the guide from the float hides the float and broadcasts only the guide-open event", async () => {
    const backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    const card = await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(backend.state.doc.guide_intro_seen).toBe(true));

    const guideOpenListener = vi.fn();
    const introOpenListener = vi.fn();
    window.addEventListener(GUIDE_OPEN_EVENT, guideOpenListener);
    window.addEventListener(GUIDE_INTRO_OPEN_EVENT, introOpenListener);
    fireEvent.click(within(card).getByRole("button", { name: "打开新手指引" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    expect(guideOpenListener).toHaveBeenCalledTimes(1);
    expect(introOpenListener).not.toHaveBeenCalled();
    window.removeEventListener(GUIDE_OPEN_EVENT, guideOpenListener);
    window.removeEventListener(GUIDE_INTRO_OPEN_EVENT, introOpenListener);
  });
});

describe("OnboardingGuideEntry · de-duplicated, illustrated, wired", () => {
  const fetchSpy = vi.fn(async () =>
    ({
      status: 200,
      ok: true,
      json: async () => ({ ok: true, data: {}, error: null, meta: { ts: T, durationMs: 1 } }),
    }) as unknown as Response,
  );

  beforeEach(() => {
    fetchSpy.mockClear();
    vi.stubGlobal("fetch", fetchSpy);
  });

  it("removes the duplicated top/bottom copy and inner heading; footer keeps only real actions", () => {
    render(createElement(OnboardingGuideEntry, {}));
    const dialog = openGuide();
    const dialogText = dialog.textContent ?? "";
    for (const oldCopy of OLD_DUPLICATE_COPY) expect(dialogText).not.toContain(oldCopy);

    // New single hero value sentence + boundary line.
    expect(within(dialog).getByText("把项目、记忆和语料交给超级肥鱼")).toBeTruthy();
    expect(within(dialog).getByText("按需开始；未确认前不会扫描目录或调用模型。")).toBeTruthy();
    expect(within(dialog).getByText("从这里开始")).toBeTruthy();

    // No duplicate inner title inside <details>; summary is the only label.
    const details = dialog.querySelector("details[data-guide-more]") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("更多数据准备（可选）");
    const exactDup = Array.from(details.querySelectorAll("h3")).filter((h) => h.textContent === "数据准备（可选）");
    expect(exactDup.length).toBe(0);
    expect(dialog.querySelectorAll(".sfg-guide-foot-note").length).toBe(0);

    const footer = dialog.querySelector(".sf-dialog-foot") as HTMLElement;
    expect(footer.textContent).not.toContain("超级肥鱼对话");
    expect(within(footer).getByRole("button", { name: "关闭" })).toBeTruthy();
    expect(within(footer).getByRole("button", { name: "重看首次提示" })).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("renders three core cards with finalized HTTP illustrations (no base64) and SfButton/SfDialog only", () => {
    render(createElement(OnboardingGuideEntry, {}));
    const dialog = openGuide();
    expect(dialog.getAttribute("data-sf-layout")).toBe("editor");
    expect(dialog.classList.contains("sfg-guide-dialog")).toBe(true);
    expect(dialog.style.getPropertyValue("--sf-dialog-w")).toBe("960px");

    const cards = Array.from(dialog.querySelectorAll("[data-guide-core-card]"));
    expect(cards.length).toBe(3);
    expect(cards.map((el) => el.getAttribute("data-guide-core-card"))).toEqual(["project", "memory", "corpus"]);
    for (const [action, title] of [
      ["project", "创建项目"],
      ["memory", "录入记忆"],
      ["corpus", "录入语料"],
    ] as const) {
      const card = dialog.querySelector(`[data-guide-core-card="${action}"]`) as HTMLElement;
      expect(within(card).getByRole("heading", { name: title, level: 4 })).toBeTruthy();
      expect(within(card).getByRole("button", { name: title })).toBeTruthy();
      expect(card.querySelector("img")).not.toBeNull();
    }

    const images = Array.from(dialog.querySelectorAll("img"));
    expect(images.length).toBe(4);
    for (const image of images) {
      const src = image.getAttribute("src") ?? "";
      expect(src.startsWith("data:")).toBe(false);
      expect(src.startsWith("/superfish/api/v3/final-assets/")).toBe(true);
      const fileName = src.split("/").pop() ?? "";
      expect(findAllowedFinalAsset(fileName), `${fileName} must be whitelisted`).toBeTruthy();
      expect(image.getAttribute("alt")).toBe("");
    }
    const fileNames = images.map((image) => (image.getAttribute("src") ?? "").split("/").pop());
    expect(fileNames).toContain("m4-onboarding.webp");
    expect(fileNames).toContain("c4-watercolor-workshop.webp");
    expect(fileNames).toContain("c4-watercolor-field-notes.webp");
    expect(fileNames).toContain("r2-still-life-artbook.webp");

    // Single button system: every button inside the dialog is either SfButton or the dialog close.
    for (const button of Array.from(dialog.querySelectorAll("button"))) {
      expect(
        button.classList.contains("sf-ui-btn") || button.classList.contains("sf-dialog-close"),
        `unexpected bare button: ${button.outerHTML.slice(0, 120)}`,
      ).toBe(true);
    }
    expect(dialog.querySelectorAll("button.sf-btn:not(.sf-ui-btn)").length).toBe(0);

    for (const testId of ["onboarding-production-open", "onboarding-production-ingest-open"]) {
      const legacyButton = screen.getByTestId(testId);
      expect(legacyButton.classList.contains("sf-ui-btn")).toBe(true);
      expect(dialog.querySelector("details")!.contains(legacyButton)).toBe(true);
    }
  });

  it("uses natural dialog height, a 3-column desktop grid and a single-column narrow fallback", () => {
    expect(ONBOARDING_GUIDE_CSS).toMatch(/\.sfg-guide-grid\{[^}]*grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
    expect(ONBOARDING_GUIDE_CSS).toMatch(/@media \(max-width:980px\)\{[^}]*\.sfg-guide-grid\{grid-template-columns:minmax\(0,1fr\)\}/);
    // Guide-scoped skin must not reintroduce the fixed review/compose height.
    const source = readFileSync(join(ROOT, "src/client/onboarding/OnboardingGuideEntry.tsx"), "utf8");
    expect(source).toContain('layoutKind="editor"');
    expect(source).not.toContain('layoutKind="review"');
  });

  it("wires each core card to its real production dialog and keeps exactly one dialog open", async () => {
    render(createElement(OnboardingGuideEntry, { apiBase: "/superfish/api/v3" }));
    for (const action of ["project", "memory", "corpus"] as const) {
      if (!screen.queryByTestId("onboarding-guide-dialog")) openGuide();
      fireEvent.click(document.querySelector(`[data-guide-core-task="${action}"]`)!);
      expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull();
      const fake = await screen.findByTestId(`fake-${action}-dialog`);
      expect(fake.querySelector("[data-fake-api]")!.getAttribute("data-fake-api")).toBe("/superfish/api/v3");
      expect(screen.getAllByRole("dialog").length).toBe(1);
      fireEvent.click(within(fake).getByTestId(`fake-close-${action}`));
      await waitFor(() => expect(screen.queryByTestId(`fake-${action}-dialog`)).toBeNull());
    }
    // The legacy tasks stay reachable and open through the same single-dialog path.
    openGuide();
    fireEvent.click(screen.getByTestId("onboarding-production-open"));
    await screen.findByTestId("onboarding-wizard");
    await waitFor(() => expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull());
    expect(screen.getAllByRole("dialog").length).toBe(1);
  });

  it("never stacks the first-run float and the guide dialog; 重看首次提示 closes the guide then reopens the float", async () => {
    const backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(
      <>
        <OnboardingFirstRunCard />
        <OnboardingGuideEntry />
      </>,
    );
    const float = await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(backend.state.doc.guide_intro_seen).toBe(true));

    // Card → 打开新手指引: float hides, guide dialog opens (never both).
    fireEvent.click(within(float).getByRole("button", { name: "打开新手指引" }));
    const dialog = await screen.findByTestId("onboarding-guide-dialog");
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
    expect(screen.getAllByRole("dialog").length).toBe(1);

    // Guide footer → 重看首次提示: guide closes first, float opens in this mount only.
    fireEvent.click(within(dialog.querySelector(".sf-dialog-foot") as HTMLElement).getByRole("button", { name: "重看首次提示" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull());
    await screen.findByTestId("onboarding-first-run-card");
    expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull();
    expect(screen.getAllByRole("dialog").length).toBe(1);

    // Header trigger while float visible: float hides, guide opens.
    fireEvent.click(screen.getByTestId("onboarding-guide-trigger"));
    await screen.findByTestId("onboarding-guide-dialog");
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    expect(screen.getAllByRole("dialog").length).toBe(1);

    // Manual reopen stays local-only: no extra preference writes.
    const postsBefore = backend.state.requests.filter((r) => r.method === "POST").length;
    fireEvent.click(within(document.querySelector(".sf-dialog-foot") as HTMLElement).getByRole("button", { name: "重看首次提示" }));
    await screen.findByTestId("onboarding-first-run-card");
    await flush();
    expect(backend.state.requests.filter((r) => r.method === "POST").length).toBe(postsBefore);
  });

  it("source/CSS discipline: no base64 image, no browser storage, no color-mix, all literal font sizes >= 15px", () => {
    const files = [
      "src/client/onboarding/OnboardingFirstRunCard.tsx",
      "src/client/onboarding/OnboardingGuideEntry.tsx",
      "src/client/onboarding/guide-defaults/contract.ts",
      "src/client/onboarding/guide-defaults/preferences.ts",
      "src/client/onboarding/guide-defaults/styles.ts",
    ];
    for (const rel of files) {
      const source = readFileSync(join(ROOT, rel), "utf8");
      expect(source).not.toContain("data:image/");
      expect(source).not.toMatch(/localStorage|sessionStorage/);
      expect(source).not.toMatch(/color-mix\s*\(/);
    }
    const firstRunSource = readFileSync(join(ROOT, "src/client/onboarding/OnboardingFirstRunCard.tsx"), "utf8");
    expect(firstRunSource).toContain("createPortal(");
    expect(firstRunSource).toContain('position: "fixed"');
    expect(firstRunSource).not.toContain("不再显示");

    for (const css of [ONBOARDING_GUIDE_CSS, ONBOARDING_FIRST_RUN_CSS]) {
      expect(css).toContain("var(--sf-");
      expect(css).toMatch(/@media \(prefers-reduced-motion:reduce\)/);
      expect(css).not.toMatch(/color-mix\s*\(/i);
      const sizes = [...css.matchAll(/font-size\s*:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
      expect(sizes.length).toBeGreaterThan(0);
      for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
    }
    // The guide intro copy is gone from the contract source as well.
    const contractSource = readFileSync(join(ROOT, "src/client/onboarding/guide-defaults/contract.ts"), "utf8");
    for (const oldCopy of OLD_DUPLICATE_COPY) expect(contractSource).not.toContain(oldCopy);
  });
});
