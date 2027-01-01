// @vitest-environment jsdom
/**
 * First-run floating card (`tests/onboarding-first-run/first-run-card.test.tsx`, jsdom).
 *
 * Updated for the m6 guide overhaul: the card is a non-modal body portal float; the first
 * successful display persists `guide_intro_seen` for the backend current version; later mounts
 * stay hidden; manual reopen is local-only; save failure keeps the card visible with a retry.
 * Storage stays the backend settings KV (zero localStorage/sessionStorage).
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GUIDE_INTRO_OPEN_EVENT,
  GUIDE_PREFERENCE_VERSION,
  GUIDE_OPEN_EVENT,
  GUIDE_PREFERENCES_PATH,
  defaultGuidePreferences,
  normalizeGuideApiBase,
  normalizeGuidePreferences as normalizeClientPreferences,
  resetGuideTaskPointers,
  saveGuideTaskPointer,
  type GuidePreferencesDoc,
} from "../../src/client/onboarding/guide-defaults/preferences.ts";
import {
  GUIDE_PREFERENCE_CURRENT_VERSION,
  GUIDE_PREFERENCES_SETTINGS_KEY,
  defaultGuidePreferences as defaultServerPreferences,
  normalizeGuidePreferences as normalizeServerPreferences,
} from "../../src/app/onboarding/guide-preferences/contract.ts";
import { ONBOARDING_FIRST_RUN_CSS } from "../../src/client/onboarding/guide-defaults/styles.ts";
import { OnboardingFirstRunCard } from "../../src/client/onboarding/OnboardingFirstRunCard.tsx";

const ROOT = join(import.meta.dirname, "..", "..");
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
  getMode: "ok" | "fail" | "deferred";
  postMode: "ok" | "fail";
  resolveGet: (() => void) | null;
  requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
}

function makeBackend(): { state: Backend; fetchImpl: ReturnType<typeof vi.fn> } {
  const state: Backend = {
    doc: defaultGuidePreferences(),
    getMode: "ok",
    postMode: "ok",
    resolveGet: null,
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
          state.resolveGet = () => resolve(jsonResponse({ preferences: state.doc, currentVersion: "phase1" }));
        });
      }
      return jsonResponse({ preferences: state.doc, currentVersion: "phase1" });
    }
    if (state.postMode === "fail") {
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
      return jsonResponse({ preferences: state.doc, currentVersion: "phase1" });
    }
    if (url.endsWith(`${GUIDE_PREFERENCES_PATH}/task`)) {
      const runId = String(body?.runId ?? "");
      const module = String(body?.module ?? "");
      const status = String(body?.status ?? "");
      const pointer = {
        runId,
        module,
        status,
        updatedAt: T,
        startedAt: T,
        ...(typeof body?.title === "string" ? { title: body.title } : {}),
        ...(body?.resultEntry !== undefined ? { resultEntry: body.resultEntry } : {}),
      };
      const history = state.doc.run_history.some((record) => record.runId === runId)
        ? state.doc.run_history.map((record) => (record.runId === runId ? pointer : record))
        : [...state.doc.run_history, pointer];
      state.doc = {
        ...state.doc,
        active_task: pointer as unknown as GuidePreferencesDoc["active_task"],
        task_pointers: { ...state.doc.task_pointers, [module]: pointer },
        run_history: history as unknown as GuidePreferencesDoc["run_history"],
        updated_at: T,
      };
      return jsonResponse({ preferences: state.doc, currentVersion: "phase1" });
    }
    if (url.endsWith(`${GUIDE_PREFERENCES_PATH}/reset`)) {
      state.doc = {
        ...state.doc,
        active_task: null,
        task_pointers: { project: null, memory: null, corpus: null },
        updated_at: T,
      };
      return jsonResponse({ preferences: state.doc, currentVersion: "phase1" });
    }
    return jsonResponse({ code: "NOT_FOUND", message: "not found" }, 404);
  });
  return { state, fetchImpl };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

let setItemSpy: ReturnType<typeof vi.spyOn>;
let getItemSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  setItemSpy = vi.spyOn(Storage.prototype, "setItem");
  getItemSpy = vi.spyOn(Storage.prototype, "getItem");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("OnboardingFirstRunCard · floating first-run intro", () => {
  it("renders nothing until the backend GET resolves, then shows a body-portal float (not inline) and persists intro-seen", async () => {
    const backend = makeBackend();
    backend.state.getMode = "deferred";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);

    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
    await waitFor(() => expect(backend.state.resolveGet).not.toBeNull());
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();

    backend.state.resolveGet!();
    const card = await screen.findByTestId("onboarding-first-run-card");
    expect(card.parentElement).toBe(document.body);
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBeNull();
    expect(card.getAttribute("aria-label")).toBe("新手提示");
    expect(card.style.position).toBe("fixed");
    expect(card.textContent).toContain("第一次用 SuperFish？");
    expect(card.textContent).toContain("创建项目");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("button", { name: "知道了" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开新手指引" })).toBeTruthy();

    await waitFor(() => expect(backend.state.requests.some((request) => request.method === "POST")).toBe(true));
    const post = backend.state.requests.find((request) => request.method === "POST")!;
    expect(post.body).toEqual({ version: "phase1", action: "dismiss", actor: "owner" });
    expect(backend.state.doc.guide_intro_seen).toBe(true);
    expect(backend.state.doc.guide_intro_version).toBe("phase1");
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(getItemSpy).not.toHaveBeenCalled();

    // A fresh mount stays hidden after the first successful display.
    cleanup();
    render(<OnboardingFirstRunCard />);
    await waitFor(() => expect(backend.state.requests.filter((r) => r.method === "GET").length).toBe(2));
    await flush();
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
  });

  it("renders nothing and never flashes when the backend preference service is unavailable", async () => {
    const backend = makeBackend();
    backend.state.getMode = "fail";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    await waitFor(() => expect(backend.fetchImpl).toHaveBeenCalledTimes(1));
    await flush();
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(backend.state.requests.filter((request) => request.method === "POST").length).toBe(0);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(getItemSpy).not.toHaveBeenCalled();
  });

  it("does not pretend a failed save succeeded: card stays visible with a role=alert error and the retry works", async () => {
    const backend = makeBackend();
    backend.state.postMode = "fail";
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    const card = await screen.findByTestId("onboarding-first-run-card");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("保存失败");
    expect(within(alert).getByRole("button", { name: "重试保存" })).toBeTruthy();
    expect(card).toBeTruthy();
    expect(backend.state.doc.card_dismissed).toBe(false);
    expect(backend.state.doc.guide_intro_seen).toBe(false);

    // Failure keeps error + retry; the user may still close locally for this mount (no fake save).
    const postCount = backend.state.requests.filter((request) => request.method === "POST").length;
    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
    await flush();
    expect(backend.state.doc.guide_intro_seen).toBe(false);
    expect(backend.state.doc.card_dismissed).toBe(false);
    expect(backend.state.requests.filter((request) => request.method === "POST").length).toBe(postCount);

    // Nothing was persisted → a fresh mount auto-shows again; explicit retry succeeds.
    cleanup();
    backend.state.postMode = "fail";
    render(<OnboardingFirstRunCard />);
    await screen.findByTestId("onboarding-first-run-card");
    await screen.findByRole("alert");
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

  it("is version-aware: a dismissal from an older version does not hide the current card", async () => {
    const backend = makeBackend();
    backend.state.doc = {
      ...defaultGuidePreferences(),
      version: "legacy-v0",
      guide_intro_seen: true,
      guide_intro_version: "legacy-v0",
      card_dismissed: true,
      card_dismissed_version: "legacy-v0",
      card_dismissed_at: T,
    };
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    await screen.findByTestId("onboarding-first-run-card");
    await waitFor(() => expect(backend.state.doc.guide_intro_version).toBe("phase1"));
    expect(backend.state.doc.card_dismissed_version).toBe("phase1");
    expect(backend.state.doc.card_dismissed_version).not.toBe("legacy-v0");
  });

  it("manual reopen uses the private first-run event only; opening the guide hides the float", async () => {
    const backend = makeBackend();
    backend.state.doc = {
      ...defaultGuidePreferences(),
      version: "phase1",
      guide_intro_seen: true,
      guide_intro_version: "phase1",
      card_dismissed: true,
      card_dismissed_version: "phase1",
      card_dismissed_at: T,
    };
    vi.stubGlobal("fetch", backend.fetchImpl);
    render(<OnboardingFirstRunCard />);
    await waitFor(() => expect(backend.fetchImpl).toHaveBeenCalledTimes(1));
    await flush();
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();

    // The guide-open event alone must NOT resurrect the float.
    act(() => {
      window.dispatchEvent(new Event(GUIDE_OPEN_EVENT));
    });
    await flush();
    expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull();

    act(() => {
      window.dispatchEvent(new Event(GUIDE_INTRO_OPEN_EVENT));
    });
    await screen.findByTestId("onboarding-first-run-card");
    // Manual reopen is local-only: no extra POST.
    await flush();
    expect(backend.state.requests.filter((request) => request.method === "POST").length).toBe(0);

    const listener = vi.fn();
    window.addEventListener(GUIDE_OPEN_EVENT, listener);
    fireEvent.click(screen.getByRole("button", { name: "打开新手指引" }));
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(GUIDE_OPEN_EVENT, listener);
    await waitFor(() => expect(screen.queryByTestId("onboarding-first-run-card")).toBeNull());
  });

  it("keeps CSS/copy constraints and shares the exact version + route with the backend contract", () => {
    expect(GUIDE_PREFERENCE_VERSION).toBe(GUIDE_PREFERENCE_CURRENT_VERSION);
    expect(GUIDE_PREFERENCE_VERSION).toBe("phase1");
    expect(GUIDE_OPEN_EVENT).toBe("sf:onboarding-guide-open");
    expect(GUIDE_INTRO_OPEN_EVENT).toBe("sf:onboarding-first-run-open");
    expect(GUIDE_PREFERENCES_PATH).toBe("/onboarding/guide-preferences");
    expect(GUIDE_PREFERENCES_SETTINGS_KEY).toBe("onboarding_guide_preferences_v1");
    expect(normalizeGuideApiBase()).toBe("/superfish/api");
    expect(normalizeGuideApiBase("/superfish/api/v3")).toBe("/superfish/api");
    expect(normalizeGuideApiBase("/superfish/api/v3/")).toBe("/superfish/api");
    expect(normalizeClientPreferences(defaultServerPreferences())).toEqual(normalizeServerPreferences(defaultServerPreferences()));

    const source = readFileSync(join(ROOT, "src/client/onboarding/OnboardingFirstRunCard.tsx"), "utf8");
    expect(source).not.toContain("localStorage");
    expect(source).not.toContain("sessionStorage");
    expect(source).not.toContain("不再显示");
    expect(source).toContain("createPortal(");
    expect(ONBOARDING_FIRST_RUN_CSS).not.toMatch(/color-mix\s*\(/i);
    expect(ONBOARDING_FIRST_RUN_CSS).toContain("var(--sf-");
    expect(ONBOARDING_FIRST_RUN_CSS).toContain("@media (prefers-reduced-motion:reduce)");
    const sizes = [...ONBOARDING_FIRST_RUN_CSS.matchAll(/font-size\s*:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
  });

  it("client task-pointer helpers POST /task and /reset and return the updated preferences", async () => {
    const backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetchImpl);
    const saved = await saveGuideTaskPointer({
      runId: "run-9",
      module: "corpus",
      status: "running",
      title: "历史对话初筛",
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.data.preferences.active_task?.runId).toBe("run-9");
      expect(saved.data.preferences.task_pointers.corpus?.status).toBe("running");
      expect(saved.data.preferences.run_history.length).toBe(1);
    }
    const taskPost = backend.state.requests.find((request) => request.method === "POST")!;
    expect(taskPost.url).toBe("/superfish/api/onboarding/guide-preferences/task");
    expect(taskPost.body).toEqual({
      runId: "run-9",
      module: "corpus",
      status: "running",
      title: "历史对话初筛",
      actor: "owner",
    });

    const reset = await resetGuideTaskPointers();
    expect(reset.ok).toBe(true);
    if (reset.ok) {
      expect(reset.data.preferences.active_task).toBeNull();
      expect(reset.data.preferences.task_pointers).toEqual({ project: null, memory: null, corpus: null });
      expect(reset.data.preferences.run_history.length).toBe(1);
    }
    const resetPost = backend.state.requests.filter((request) => request.method === "POST").at(-1)!;
    expect(resetPost.url).toBe("/superfish/api/onboarding/guide-preferences/reset");
    expect(resetPost.body).toEqual({ actor: "owner" });
  });
});
