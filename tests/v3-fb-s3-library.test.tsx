// @vitest-environment jsdom
/**
 * S3 (R-11 + R-03/R-19):
 * - 「密码与凭证」关联项目表单在局部收敛到 320-480px，不再拉成通栏；
 *   选项弹层宽度跟随紧凑触发器；
 * - 「项目资料」窗体缩为紧凑中等窗，靠内部滚动而非缩小字号，公共 props 接口不变。
 */
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LibraryManagerModal } from "../src/client/library-core/LibraryManagerModal.tsx";
import { LibraryDetails } from "../src/client/pages/projects/LibraryDetails.tsx";
import { libraryStyles } from "../src/client/pages/projects/libraryStyles.ts";
import { computeFloatingCoords } from "../src/client/utils/floatingGeometry.ts";
import type { LibraryItem, LibrarySnapshot } from "../src/domain/library.ts";

const TS = "2026-12-28T10:00:00.000Z";
const css = libraryStyles.replace(/\s+/g, " ");

function credential(over: Partial<LibraryItem> = {}): LibraryItem {
  return {
    id: "cred-1", kind: "credential", title: "生产数据库口令", location: "db.internal:5432",
    account: "app_svc", note: "", environment: "生产", version: 2, state: "active",
    source: "owner", sessionId: null, botId: null, updatedAt: TS, links: [], ...over,
  };
}

function snapshot(): LibrarySnapshot {
  return {
    projects: [{ projectId: "p1", name: "项目一" }],
    members: [],
    supported: true,
    sources: [],
    items: [{
      id: "m1", kind: "document", title: "测试资料", location: "docs/a.md", account: "", note: "",
      environment: "", version: 1, state: "active", source: "owner", sessionId: null, botId: null,
      updatedAt: TS, links: [],
    }],
  };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("S3 R-11 关联项目表单局部收敛", () => {
  it("credential detail opens 关联项目 with a dedicated sfl-link-form container (select + sharing choice + confirm button)", () => {
    render(<LibraryDetails item={credential()} members={[]}
      projects={[{ projectId: "p1", name: "项目一" }, { projectId: "p2", name: "另一个引用项目" }]}
      busy={false} supported edit={() => {}} notice={() => {}} submit={() => {}} back={() => {}} />);

    expect(document.querySelector(".sfl-link-form")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /关联项目/ }));

    const trigger = screen.getByRole("button", { name: "选择引用项目" });
    const form = trigger.closest(".sfl-link-form");
    expect(form).not.toBeNull();
    expect(form!.classList.contains("sfl-stack")).toBe(true);
    expect(form!.classList.contains("sf-well")).toBe(true);
    const confirm = screen.getByRole("button", { name: "确认关联" }) as HTMLButtonElement;
    expect(form!.contains(confirm)).toBe(true);
    expect(confirm.disabled).toBe(true);
    expect(form!.textContent).toContain("允许项目 BOT 读取明文");
    expect(form!.querySelectorAll(".sf-select-wrap")).toHaveLength(1);
  });

  it("libraryStyles constrains .sfl-link-form to 320-480px, keeps 确认关联 from stretching, with >=15px text", () => {
    const rule = /\.sfl-link-form\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).not.toBe("");
    const maxWidth = Number(/max-width:\s*(\d+(?:\.\d+)?)px/.exec(rule)?.[1]);
    expect(maxWidth).toBeGreaterThanOrEqual(320);
    expect(maxWidth).toBeLessThanOrEqual(480);
    expect(rule).toMatch(/width:\s*100%/);
    expect(rule).toMatch(/box-sizing:\s*border-box/);
    expect(rule).toMatch(/justify-self:\s*start/);

    const buttonRule = /\.sfl-link-form\s*>\s*button\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(buttonRule).toMatch(/justify-self:\s*start/);
    expect(buttonRule).toMatch(/width:\s*auto/);
    expect(buttonRule).not.toMatch(/(?:^|;)\s*width:\s*100%/);

    const fontRule = /\.sfl-link-form\s+button\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(fontRule).toMatch(/font-size:\s*15px/);
    // No text in this stylesheet drops below the 15px red line.
    const sizes = [...css.matchAll(/font-size:\s*(\d+)px/g)].map(m => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
  });

  it("SfSelect menu width follows the compact trigger via computeFloatingCoords (no wide dropdown)", () => {
    const trigger = { getBoundingClientRect: () => ({ width: 396, left: 120, top: 200, bottom: 236, right: 516, height: 36 }) } as unknown as HTMLElement;
    const coords = computeFloatingCoords(trigger, { minWidth: 176, clampWidthToViewport: true, flipThreshold: 180, minHeight: 110, maxHeight: 260 });
    expect(coords.width).toBe(396);
    expect(coords.minWidth).toBe(396);
    expect(coords.minWidth).toBeLessThanOrEqual(480);
  });
});

describe("S3 R-03/R-19 资料窗体缩小为紧凑中等窗", () => {
  it("LibraryManagerModal renders with --sf-dialog-w capped at 900px / 100vw-120px (no 1180px or 94vw)", async () => {
    const body = JSON.stringify({ ok: true, data: snapshot(), error: null, meta: { ts: "", durationMs: 0 } });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => body })));
    render(<LibraryManagerModal open projectId="p1" projectName="项目一" onClose={() => {}} />);
    await screen.findAllByText("测试资料");
    const dialog = screen.getByRole("dialog");
    const style = dialog.getAttribute("style") ?? "";
    expect(style).not.toContain("1180px");
    expect(style).not.toContain("94vw");
    expect(dialog.style.getPropertyValue("--sf-dialog-w").replace(/\s+/g, " ").trim())
      .toBe("min(900px, calc(100vw - 120px))");
    expect(style).toMatch(/--sf-dialog-w:\s*min\(900px/);
    expect(style).toContain("min(680px, calc(100dvh - 140px))");
    expect(style).toMatch(/max-height:\s*min\(/);
  });

  it("source + white-listed styles carry the compact height (min 680px / 100dvh-140px), panel override and internal list scroll", () => {
    const modalSrc = readFileSync("src/client/library-core/LibraryManagerModal.tsx", "utf8");
    expect(modalSrc).toContain('width: "min(900px, calc(100vw - 120px))"');
    expect(modalSrc).not.toMatch(/width:\s*"min\(1180px/);
    expect(modalSrc).not.toContain("94vw");
    // Public props interface unchanged for project-follow / materials-workbench callers.
    for (const line of [
      "readonly open: boolean;", "readonly projectId: string;", "readonly projectName?: string;",
      "readonly itemId?: string;", "readonly initialNew?: boolean;", "readonly onClose: () => void;",
      "readonly onCredential?: (id: string) => void;", "readonly openSession?: (sessionId: string) => void;",
    ]) expect(modalSrc).toContain(line);

    const librarySrc = readFileSync("src/client/pages/projects/ProjectLibrary.tsx", "utf8");
    expect(librarySrc).toContain('height: "min(680px, calc(100dvh - 140px))"');
    expect(librarySrc).toContain('maxHeight: "min(680px, calc(100dvh - 140px))"');
    expect(librarySrc).not.toContain("1180px");
    expect(librarySrc).not.toContain("94vw");

    const panelRule = /\.sf-dialog-portal-root\s+\.sf-dialog-panel\.sf-library-v3-modal-panel\.sf-library-v3-modal-panel\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(panelRule).not.toBe("");
    expect(panelRule).toMatch(/height:\s*min\(680px,\s*calc\(100dvh - 140px\)\)/);
    expect(panelRule).toMatch(/max-height:\s*min\(680px,\s*calc\(100dvh - 140px\)\)/);

    const listRule = /\.sf-dialog-portal-root\.sf-library-v3-modal\s+\.sfl-items\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(listRule).toMatch(/min-height:\s*0/);
    expect(listRule).toMatch(/overflow:\s*auto/);
  });
});
