// @vitest-environment jsdom
/** W24 主弹窗 LibraryManagerModal：SfDialog XL wrapper, original LibraryBrowser mount, initialNew, store refresh on close. */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { LibraryManagerModal } from "../src/client/library-core/LibraryManagerModal.tsx";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";

afterEach(() => { cleanup(); resetLibraryStores(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const TS = "2026-12-27T10:00:00.000Z";
function snapshot() {
  const base = { account: "", note: "", environment: "", version: 1, source: "owner", sessionId: null, botId: null, updatedAt: TS, links: [] };
  return { projects: [{ projectId: "p1", name: "项目一" }], members: [], supported: true, sources: [],
    items: [
      { ...base, id: "m1", kind: "document", title: "测试资料", location: "docs/a.md", state: "active" },
      { ...base, id: "m2", kind: "document", title: "待确认资料", location: "docs/b.md", state: "pending" },
      { ...base, id: "c1", kind: "credential", title: "数据库口令", location: "保险柜", state: "active" },
    ] };
}
function stubFetch() {
  const body = JSON.stringify({ ok: true, data: snapshot(), error: null, meta: { ts: "", durationMs: 0 } });
  const f = vi.fn(async () => ({ ok: true, status: 200, text: async () => body }));
  vi.stubGlobal("fetch", f);
  return f;
}

describe("W24 LibraryManagerModal", () => {
  it("mounts a role=dialog XL modal with the original LibraryBrowser (state tabs + core actions render)", async () => {
    const f = stubFetch();
    const onClose = vi.fn();
    render(<LibraryManagerModal open projectId="p1" projectName="项目一" onClose={onClose} />);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("项目资料");
    await screen.findAllByText("测试资料");
    expect(screen.getByRole("button", { name: /新增资料/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /引用已有/ })).toBeTruthy();
    for (const label of ["在用", "待确认", "已归档", "已忽略"]) expect(dialog.textContent).toContain(label);
    const called = f.mock.calls.map(c => String(c[0]));
    expect(called.some(url => url.includes("/superfish/api/library") && url.includes("projectId=p1"))).toBe(true);
    // XL width contract is set on the dialog panel CSS variable.
    expect(dialog.getAttribute("style") ?? "").toContain("--sf-dialog-w");
  });

  it("initialNew opens the new-item editor immediately and closing triggers store.refresh", async () => {
    stubFetch();
    const lib = getLibraryStore("p1");
    const refresh = vi.spyOn(lib, "refresh");
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      return <LibraryManagerModal open={open} projectId="p1" projectName="项目一" initialNew onClose={() => { onClose(); setOpen(false); }} />;
    }
    render(<Harness />);
    await screen.findAllByText("测试资料");
    expect(screen.getByText("新增资料")).toBeTruthy();
    // The new-item editor is open inside the manager (an SfGlassModal with its own icon 关闭 button).
    // Target the manager's own top-level close control explicitly.
    const managerClose = document.querySelector(".sf-dialog-close") as HTMLElement | null;
    expect(managerClose).not.toBeNull();
    expect(managerClose?.getAttribute("aria-label")).toBe("关闭");
    fireEvent.click(managerClose!);
    expect(onClose).toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
