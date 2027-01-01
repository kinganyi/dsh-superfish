// @vitest-environment jsdom
/**
 * Phase 3 (contract 05 #6): the memory page top-right tool entry is collapsed into one
 * 「整理与治理」 menu that jumps directly to import / maintenance / relink tabs, with a single
 * dialog instance, inline purge confirmation and honest restore/purge API calls.
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import { createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

function byId(root: ParentNode, testId: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`testid not found: ${testId}`);
  return el;
}
function maybeById(root: ParentNode, testId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}
function clickById(root: ParentNode, testId: string): void {
  fireEvent.click(byId(root, testId));
}

let server: MockApiServer | null = null;

afterEach(() => {
  cleanup();
  if (server) server.uninstall();
  server = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

async function openKnowledgeReady() {
  const view = render(<MemoryWorkspace />);
  const root = byId(view.container, "memory-workspace");
  const wrap = byId(root, "memory-lens-tabs");
  const tab = Array.from(wrap.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
    (b) => (b.textContent ?? "").trim() === "知识库",
  );
  if (!tab) throw new Error("知识库 tab not found");
  fireEvent.click(tab);
  await waitFor(() => expect(byId(root, "kb-doc-title").textContent).toBe("调色手记"));
  return { ...view, root };
}

describe("Phase 3 · 记忆页「整理与治理」菜单 (#6)", () => {
  it("renders one menu with 3 menuitems, closes on Escape / outside click, and keeps aria state", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady();
    const btn = byId(root, "kb-tools-btn") as HTMLButtonElement;
    expect(btn.textContent?.trim()).toBe("整理与治理");
    expect(btn.getAttribute("aria-haspopup")).toBe("menu");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(maybeById(document, "kb-tools-menu")).toBeNull();

    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const menu = byId(document, "kb-tools-menu");
    expect(menu.getAttribute("role")).toBe("menu");
    const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.map((el) => (el.textContent ?? "").trim())).toEqual(["文件与导入", "回收站与断链", "修复断链"]);
    expect(byId(document, "kb-menu-import")).toBeTruthy();
    expect(byId(document, "kb-menu-maintenance")).toBeTruthy();
    expect(byId(document, "kb-menu-relink")).toBeTruthy();
    // Opening the menu must not open a dialog.
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(0);

    // Escape closes the menu only.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(maybeById(document, "kb-tools-menu")).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");

    // Outside pointerdown closes the menu.
    fireEvent.click(btn);
    expect(maybeById(document, "kb-tools-menu")).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(maybeById(document, "kb-tools-menu")).toBeNull();
  });

  it("maintenance menu item lands directly on the maintenance tab in a single dialog; restore and purge stay honest", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady();
    fireEvent.click(byId(root, "kb-tools-btn"));
    fireEvent.click(byId(document, "kb-menu-maintenance"));
    expect(maybeById(document, "kb-tools-menu")).toBeNull();
    await waitFor(() => expect(maybeById(document, "kb-tools-pane-maint")).not.toBeNull());
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    await waitFor(() => expect(maybeById(document, "vault-trash-item-tr1")).not.toBeNull());
    const tabs = Array.from(byId(document, "kb-tools-tabs").querySelectorAll<HTMLElement>('[role="tab"]'));
    const activeTab = tabs.find((t) => t.getAttribute("aria-selected") === "true");
    expect(activeTab?.textContent?.trim()).toBe("回收站与断链");
    expect(server.requestsOf("GET", "/vault/trash").length).toBeGreaterThanOrEqual(1);

    // Restore a real trash row → POST restore, row removed.
    server.trash.push({
      trashId: "tr2",
      docId: "doc-old-2",
      title: "旧版装帧笔记",
      originalRelPath: "vault/装帧/旧版装帧笔记.md",
      priorAiVisible: false,
      originalVersion: 1,
      versionCount: 1,
      deletedAt: "2026-12-29T09:30:00.000Z",
      reason: "owner_trash",
    } as never);
    clickById(document, "vault-trash-refresh");
    await waitFor(() => expect(maybeById(document, "vault-trash-item-tr2")).not.toBeNull());
    clickById(document, "trash-restore-tr2");
    await waitFor(() => expect(server!.requestsOf("POST", "/vault/trash/tr2/restore").length).toBe(1));
    expect(server.requestsOf("POST", "/vault/trash/tr2/restore")[0]!.body).toEqual({});
    await waitFor(() => expect(maybeById(document, "vault-trash-item-tr2")).toBeNull());
    expect(byId(document, "vault-trash-notice").textContent).toContain("旧版装帧笔记");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);

    // Purge: first click only reveals inline confirm, no request yet; cancel does nothing.
    clickById(document, "trash-purge-tr1");
    await waitFor(() => expect(maybeById(document, "trash-purge-confirm-box-tr1")).not.toBeNull());
    expect(server.requestsOf("POST", "/vault/trash/tr1/purge").length).toBe(0);
    expect(byId(document, "trash-purge-warning").textContent).toContain("不可恢复");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(document.querySelectorAll('[role="alertdialog"]').length).toBe(0);
    clickById(document, "trash-purge-cancel-tr1");
    expect(maybeById(document, "trash-purge-confirm-box-tr1")).toBeNull();
    expect(server.requestsOf("POST", "/vault/trash/tr1/purge").length).toBe(0);

    clickById(document, "trash-purge-tr1");
    await waitFor(() => expect(maybeById(document, "trash-purge-confirm-box-tr1")).not.toBeNull());
    clickById(document, "trash-purge-confirm-tr1");
    await waitFor(() => expect(server!.requestsOf("POST", "/vault/trash/tr1/purge").length).toBe(1));
    expect(server.requestsOf("POST", "/vault/trash/tr1/purge")[0]!.body).toEqual({
      confirm: true,
      reason: "owner_trash_purge",
    });
    await waitFor(() => expect(maybeById(document, "vault-trash-item-tr1")).toBeNull());
    clickById(document, "kb-tools-close");
  });

  it("relink menu item lands directly on the relink tab (single dialog)", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady();
    fireEvent.click(byId(root, "kb-tools-btn"));
    fireEvent.click(byId(document, "kb-menu-relink"));
    await waitFor(() => expect(maybeById(document, "kb-tools-pane-relink")).not.toBeNull());
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    clickById(document, "kb-tools-close");
  });
});
