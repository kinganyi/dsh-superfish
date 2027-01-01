// @vitest-environment jsdom
/**
 * Phase 3 classic-shell excision reverse guards.
 * - Source: classic entry (`App.tsx` import, `sf.ui.classicMode`, `?classic=1`, `onOpenClassic`,
 *   `readInitialClassicMode`, `经典高级设置面板`) is physically absent from src/client.
 * - Runtime: presetting localStorage["sf.ui.classicMode"]="1" and ?classic=1 still renders the
 *   soul 2A shell — if anyone secretly restores the classic branch this test turns red.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMainWithWorkspace } from "../src/client/index.tsx";
import { clearDeepLinkQueue } from "../src/client/platform/navigator.ts";
import { clearSuperfishCache, uiMemory } from "../src/client/cache.ts";
import { installSoulShellMockFetch } from "./soul-shell-mock-fetch";

const stored = new Map<string, string>();
const storageStub = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => { stored.set(key, value); },
  removeItem: (key: string) => { stored.delete(key); },
  clear: () => { stored.clear(); },
  key: (index: number) => Array.from(stored.keys())[index] ?? null,
  get length() { return stored.size; },
};

beforeEach(() => {
  stored.clear();
  Object.defineProperty(window, "localStorage", { configurable: true, value: storageStub });
  clearDeepLinkQueue();
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  stored.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Phase 3 · classic shell is physically retired", () => {
  it("classic entry markers are 0 in src/client/index.tsx and ShellFiveBridge.tsx", () => {
    const indexSrc = readFileSync(join(process.cwd(), "src/client/index.tsx"), "utf8");
    for (const marker of [
      "./App.tsx",
      "SuperfishMainPanel",
      "sf.ui.classicMode",
      "CLASSIC_MODE_STORAGE_KEY",
      "readInitialClassicMode",
      "onOpenClassic",
      "classic=1",
      "经典高级设置面板",
      "返回主界面",
    ]) {
      expect(indexSrc, `index.tsx still contains ${marker}`).not.toContain(marker);
    }
    const bridgeSrc = readFileSync(join(process.cwd(), "src/client/stage-n1/shell/ShellFiveBridge.tsx"), "utf8");
    expect(bridgeSrc).not.toContain("onOpenClassic");
    expect(bridgeSrc).not.toContain("经典高级设置面板");
    expect(bridgeSrc).toContain("FiveShellSettingsPage");
    expect(bridgeSrc).toContain("存储与语料");
  });

  it("URL ?classic=1 + localStorage classicMode=1 cannot bring back the classic panel; soul shell still renders", async () => {
    installSoulShellMockFetch();
    uiMemory.lastSettingsGroup = "prefs";
    window.localStorage.setItem("sf.ui.classicMode", "1");
    window.history.replaceState(null, "", "/?tab=bot&classic=1");
    const openSession = vi.fn(() => ({ ok: true as const }));
    const Main = createMainWithWorkspace(openSession);
    render(<Main />);
    for (const id of ["project", "works", "knowledge", "bot", "evolution", "settings"]) {
      expect(document.getElementById(`sf-soul-tab-${id}`)).toBeTruthy();
    }
    expect(document.getElementById("sf-soul-tab-bot")?.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByTestId("classic-workbench")).toBeNull();
    expect(screen.queryByText("经典高级设置面板（二级入口）")).toBeNull();
    expect(screen.queryByRole("button", { name: "返回主界面" })).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("经典高级设置面板");
    // Settings no longer exposes a classic entry button.
    fireEvent.click(document.getElementById("sf-soul-tab-settings")!);
    const settingsNav = await screen.findByRole("navigation", { name: "设置分组" });
    fireEvent.click(within(settingsNav).getByRole("button", { name: "超级肥鱼" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "唤醒超级肥鱼" }).length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: /经典/ })).toBeNull();
    // Preset localStorage value is never used to enter classic mode.
    await waitFor(() => expect(screen.queryByTestId("classic-workbench")).toBeNull());
  });
});
