// @vitest-environment jsdom
/**
 * W3 self line — Task A production mount evidence:
 * CompanionOrb pointer-events boundary / safe bottom / drag, OneSelfHomeProduction wrapper,
 * OnboardingProductionEntry, production /v3 URL alignment, HabitProposalCard cross-proposal isolation.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionOrb } from "../src/client/agent/overlay/CompanionOrb.tsx";
import { registerHomeOverlay } from "../src/client/agent/overlay/registerHomeOverlay.ts";
import { OneSelfHomeProduction } from "../src/client/agent/home/OneSelfHomeProduction.tsx";
import { HabitProposalCard } from "../src/client/agent/home/HabitProposalCard.tsx";
import { OnboardingProductionEntry } from "../src/client/onboarding/OnboardingProductionEntry.tsx";
import { apiUrl } from "../src/client/agent/api.ts";
import { DEFAULT_API_BASE } from "../src/client/agent/types.ts";
import { FINAL_PORTRAIT_ASSET_MAP } from "../src/client/agent/home/portrait/assets/manifest.ts";
import { readFileSync } from "node:fs";

function jsonResponse(body: unknown, status = 200): Response {
  return { status, ok: status >= 200 && status < 300, json: async () => body } as unknown as Response;
}

afterEach(() => {
  cleanup();
  try { vi.unstubAllGlobals(); } catch { /* ignore */ }
});

describe("W3-self A: CompanionOrb pointer-events and placement", () => {
  it("outer layer and anchor are pointer-events none; only the 48px golden-whale ball and 360x480 bubble are auto; bottom is 132px; drag moves it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: { settings: {}, messages: [] } })));
    render(createElement(CompanionOrb, { containerMode: "fixed" }));
    const layer = screen.getByTestId("companion-orb-layer");
    const anchor = screen.getByTestId("companion-orb-anchor");
    expect(layer.style.pointerEvents).toBe("none");
    expect(anchor.style.pointerEvents).toBe("none");
    expect(anchor.style.bottom).toBe("132px");
    const orb = screen.getByTestId("companion-orb");
    expect(orb.style.pointerEvents).toBe("auto");
    expect(orb.style.width).toBe("48px");
    expect(orb.style.height).toBe("48px");

    fireEvent.pointerDown(orb, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(orb, { pointerId: 1, clientX: 110, clientY: 120 });
    fireEvent.pointerUp(orb, { pointerId: 1, clientX: 110, clientY: 120 });
    await waitFor(() => expect(anchor.style.transform).toContain("translate(10px, 20px)"));
    // A drag must not also toggle the bubble (the synthetic click is swallowed), a later click opens it.
    expect(screen.queryByTestId("companion-bubble")).toBeNull();
    fireEvent.click(orb);
    expect(screen.queryByTestId("companion-bubble")).toBeNull();
    fireEvent.click(orb);
    const bubble = await screen.findByTestId("companion-bubble");
    expect(bubble.style.pointerEvents).toBe("auto");
    expect(bubble.style.width).toBe("360px");
    expect(bubble.style.height).toBe("480px");
  });

  it("registerHomeOverlay(ctx) accepts the client index ClientContext shape and returns an idempotent disposer", () => {
    const names: string[] = [];
    const ctx = { slots: { inject(name: string) { names.push(name); return () => {}; }, register() { return () => {}; } } };
    const dispose = registerHomeOverlay(ctx as never);
    expect(typeof dispose).toBe("function");
    expect(names).toContain("shell.overlay");
    expect(names).toContain("sidebar.right.pane.tab");
    expect(names).toContain("sidebar.right.pane.tab.title");
    dispose(); dispose();
  });
});

describe("W3-self A: OneSelfHomeProduction", () => {
  it("uses the production /superfish/api/v3 base and the final portrait asset map; exports the onboarding entry", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
      calls.push(url);
      return jsonResponse({ ok: true, data: {} });
    }));
    const { unmount } = render(createElement(OneSelfHomeProduction, {}));
    expect(screen.getByTestId("one-self-home-production")).toBeTruthy();
    // R-53: 身份与状态只展示身份/版本/在线状态与出现场合，新手指引移至 Star 左侧独立入口。
    fireEvent.click(screen.getByRole("button", { name: "身份与状态" }));
    expect(screen.queryByTestId("onboarding-production-entry")).toBeNull();
    expect(screen.queryByText("挂载能力")).toBeNull();
    expect(screen.queryByText("需确认能力")).toBeNull();
    const portrait = document.querySelector('[data-testid="self-portrait"]') as HTMLElement | null;
    expect(portrait?.getAttribute("data-portrait-source")).toBe("asset");
    expect(portrait?.getAttribute("data-asset-key")).toBe("full:calm");
    expect(document.querySelector('[data-testid="self-portrait"] img')?.getAttribute("src")).toBe(FINAL_PORTRAIT_ASSET_MAP["full:calm"]);
    await waitFor(() => expect(calls.some((u) => u.startsWith("/superfish/api/v3/home/"))).toBe(true));
    expect(calls.every((u) => !u.startsWith("/sample"))).toBe(true);
    unmount();

    render(createElement(OneSelfHomeProduction, { showOnboardingEntry: false }));
    fireEvent.click(screen.getByRole("button", { name: "身份与状态" }));
    expect(screen.getByTestId("one-self-home-production")).toBeTruthy();
    expect(screen.queryByTestId("onboarding-production-entry")).toBeNull();
  });
});

describe("W3-self A: OnboardingProductionEntry and production URL reachability", () => {
  it("is a visible click entry that opens OnboardingWizard and DirectoryIngestModal without slash commands", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: {} })));
    render(createElement(OnboardingProductionEntry, {}));
    expect(screen.getByTestId("onboarding-production-open").textContent).toContain("一键初始化");
    fireEvent.click(screen.getByTestId("onboarding-production-open"));
    await screen.findByTestId("onboarding-wizard");
    expect(screen.getByTestId("onboarding-step-1")).toBeTruthy();
    cleanup();
    render(createElement(OnboardingProductionEntry, {}));
    fireEvent.click(screen.getByTestId("onboarding-production-ingest-open"));
    await screen.findByTestId("directory-ingest-modal");
  });

  it("client default apiBase and paths match the real /v3 dispatcher (home companion + onboarding scan)", async () => {
    expect(DEFAULT_API_BASE).toBe("/superfish/api/v3");
    for (const path of ["/home/companion-bubble", "/home/portable-history", "/home/companion-bubble/send",
      "/home/companion-bubble/settings", "/home/portable-history/merge-to-main",
      "/onboarding/scan/start", "/onboarding/scan/progress", "/onboarding/drafts/generate", "/onboarding/commit"]) {
      expect(apiUrl(undefined, path)).toBe("/superfish/api/v3" + path);
    }

    const dir = mkdtempSync(join(tmpdir(), "sf-w3-dispatch-"));
    try {
      const { openSqlite } = await import("../src/storage/sqlite-engine.ts");
      const { ensureMigrations } = await import("../src/storage/migrator.ts");
      const { ensureSelfAndOnboardingSchema, createSample3RuntimeForRoutes, seedSample3Preview } = await import("../src/host/routes/one-self-routes.ts");
      const { handleSampleV3Request } = await import("../src/host/routes/sample-v3-dispatch.ts");
      const { createRouteContext } = await import("../src/host/route-helpers.ts");
      const db = openSqlite(join(dir, "control.sqlite"));
      ensureMigrations(db, "control");
      ensureSelfAndOnboardingSchema(db);
      seedSample3Preview(db, dir);
      const sample3 = createSample3RuntimeForRoutes({ db, dataDir: dir, autoStart: false });
      const runtime = { sample3 } as never;

      const call = async (method: string, pathWithQuery: string, body?: unknown) => {
        const url = new URL("http://127.0.0.1" + pathWithQuery);
        const out = { status: 0, text: "" };
        const res: any = { writeHead(code: number) { out.status = code; return this; }, setHeader() { return this; },
          end(payload?: unknown) { out.text = String(payload ?? ""); return this; }, on() { return this; }, once() { return this; }, off() { return this; } };
        const rctx = createRouteContext({ req: { method, body } as never, res, peer: { principal: { kind: "owner", id: "w3-test" } },
          method, subpath: pathWithQuery.split("?")[0]!.replace("/superfish/api/v3", "/v3"),
          seg: [], sp: url.searchParams, isOwner: true, startedMs: Date.now(), deps: { engine: {}, outbox: {} } as never });
        await handleSampleV3Request(runtime, rctx);
        let json: any = null; try { json = JSON.parse(out.text); } catch { /* ignore */ }
        return { status: out.status, json };
      };
      const bubble = await call("GET", "/superfish/api/v3/home/companion-bubble");
      expect(bubble.status).toBe(200);
      expect(bubble.json?.ok).toBe(true);
      const started = await call("POST", "/superfish/api/v3/onboarding/scan/start", { mode: "synthetic" });
      expect(started.status).toBe(200);
      expect(typeof started.json?.data?.runId).toBe("string");
      sample3.dispose(); db.close();
    } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); } catch { /* windows lock best effort */ } }
  });
});

describe("W3-self A: HabitProposalCard cross-proposal isolation", () => {
  it("a decided proposal does not leak its status/text into the next different-id proposal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: { status: "active", habitText: "已改甲" } })));
    const a = { proposalId: "prop-A", status: "proposed" as const, habitText: "甲的习惯", evidenceQuote: "甲原话" };
    const b = { proposalId: "prop-B", status: "proposed" as const, habitText: "乙的习惯", evidenceQuote: "乙原话" };
    const view = render(createElement(HabitProposalCard, { proposal: a }));
    fireEvent.click(screen.getByTestId("habit-adopt"));
    await waitFor(() => expect(screen.getByTestId("habit-proposal-card").getAttribute("data-proposal-status")).toBe("active"));
    view.rerender(createElement(HabitProposalCard, { proposal: b }));
    await waitFor(() => expect(screen.getByTestId("habit-proposal-text").textContent).toContain("乙的习惯"));
    expect(screen.getByTestId("habit-proposal-card").getAttribute("data-proposal-status")).toBe("proposed");
    expect(screen.getByTestId("habit-adopt")).toBeTruthy();
    // HomeView keys the card by proposal id as the structural half of the same guarantee.
    const homeSource = readFileSync(join(process.cwd(), "src/client/agent/home/HomeView.tsx"), "utf8");
    expect(homeSource).toContain("key={proposal.proposalId}");
  });
});
