// @vitest-environment jsdom
/**
 * IN-2026-12-28-019 — DSH 文件展示卡只保留「转发」（官方分享图标按钮），走 IN-013/014「转到会话」真实草稿链路。
 * 含跨家族盲审 br-in019-ds 修复回归：
 *  - Orange-1：真实宿主 tool-present 事件存 canonical 绝对路径（Windows 盘符+反斜杠）时照常解析成功（不被 isSafePresentedPath 误拒）；
 *  - Orange-2：changed 坐标通过宿主 workspaceChanges.summary(sessionId, seq) 的 cwd + files[index].path 解析；服务不可用时诚实 resolved:false；
 *  - Yellow-1：路径解析未完成前「放入输入框草稿/复制文本」禁用，防止把裸内部 URL 抢写进草稿；
 *  - Yellow-2：selectedText 异步更新后「已复制」状态重置，不假报剪贴板内容；
 *  - Yellow-3：目标会话搜索框带 data-sf-autofocus，打开即聚焦搜索选会话（IN-013）；
 *  - Yellow-4：resolve GET 内层 requireOwnerGate 非 owner 返回 403；
 *  - Yellow-6：相对路径且缺 cwd 时只回 resolved:false，不冒充可用绝对路径成功。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DeliverableFileActionsSlot,
  DeliverableReviewFileActionsSlot,
  buildDeliverableForwardText,
  deliverableSessionIdFromActionUrl,
  deliverableTitleFromActionUrl,
  submitPresentedRefArtifact,
} from "../src/client/forward/registerDeliverableActions.ts";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import { setActiveHostDraftWriter, type HostDraftWriteResult } from "../src/client/forward/hostDraftWriter.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { createArtifactRouter, type ArtifactRouteResult } from "../src/host/routes/artifact-routes.ts";

const ACTION_URL = "api/present.open?sessionId=host-live-1&seq=3&index=0";

function okRes(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ ok: true, data }), text: async () => JSON.stringify({ ok: true, data }) };
}

const SESSION_ROWS = [
  { sessionId: "host-live-1", sessionUid: "sess_live_1", host: "dsh", title: "当前源会话", status: "active", lastSeenAt: "2026-12-28T08:00:00Z" },
  { sessionId: "host-target-2", sessionUid: "sess_target_2", host: "dsh", title: "目标伙伴会话", botName: "伙伴", status: "active", lastSeenAt: "2026-12-28T09:00:00Z" },
];

function installForwardFetch(overrides: {
  resolveData?: Record<string, unknown>;
  resolveOk?: boolean;
  deferredResolve?: { promise: Promise<unknown>; resolve: (v: unknown) => void };
} = {}) {
  const calls: string[] = [];
  const fake = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/superfish/api/sessions")) return okRes(SESSION_ROWS);
    if (url.includes("/artifacts/resolve-presented-ref")) {
      if (overrides.deferredResolve) {
        const v = await overrides.deferredResolve.promise;
        return okRes(v);
      }
      if (overrides.resolveOk === false) return { ok: false, status: 500, json: async () => ({ ok: false }) };
      return okRes(overrides.resolveData ?? {
        resolved: true, fileName: "验收报告.md", relativePath: "docs/验收报告.md", absolutePath: "D:\\work\\docs\\验收报告.md",
      });
    }
    return okRes({});
  });
  vi.stubGlobal("fetch", fake);
  return { calls, fake };
}

afterEach(() => {
  cleanup();
  setActiveHostDraftWriter(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("IN-2026-12-28-019 · DSH 文件卡只保留官方风「转发」按钮", () => {
  it("file 与 review 两个变体均只渲染转发图标按钮，无收进书房/提交为成果，挂载零请求", () => {
    const { fake } = installForwardFetch();
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false }));
    expect(screen.getByTestId("native-deliverable-actions")).toBeTruthy();
    const btn = screen.getByTestId("native-deliverable-forward") as HTMLButtonElement;
    expect(btn.getAttribute("aria-label")).toBe("转发");
    expect(btn.textContent).toBe("");
    expect(btn.querySelector("svg")).toBeTruthy();
    expect(screen.queryByTestId("native-deliverable-collect")).toBeNull();
    expect(screen.queryByTestId("native-deliverable-submit")).toBeNull();
    expect(screen.queryByText("收进书房")).toBeNull();
    expect(screen.queryByText("提交为成果")).toBeNull();
    expect(fake).not.toHaveBeenCalled();
    cleanup();

    render(createElement(DeliverableReviewFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false }));
    expect(screen.getByTestId("native-deliverable-forward")).toBeTruthy();
    expect(screen.queryByTestId("native-deliverable-collect")).toBeNull();
    expect(screen.queryByTestId("native-deliverable-submit")).toBeNull();
    expect(screen.queryByText("存到项目资料")).toBeNull();
  });

  it("available=false 仍渲染可点，pending=true 禁用转发，无 actionUrl 不渲染", () => {
    installForwardFetch();
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: false, pending: false }));
    expect((screen.getByTestId("native-deliverable-forward") as HTMLButtonElement).disabled).toBe(false);
    cleanup();
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: true }));
    expect((screen.getByTestId("native-deliverable-forward") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    const { container } = render(createElement(DeliverableFileActionsSlot, { available: true, pending: false }));
    expect(container.innerHTML).toBe("");
  });

  it("Yellow-1：解析未完成前草稿与复制按钮禁用并显示解析中提示；解析完成后放开且写入真实绝对路径草稿", async () => {
    let releaseResolve: (v: unknown) => void = () => {};
    const promise = new Promise<unknown>((res) => { releaseResolve = res; });
    installForwardFetch({ deferredResolve: { promise, resolve: releaseResolve } });
    const writerCalls: Array<{ id: string; text: string }> = [];
    setActiveHostDraftWriter(async (id, text): Promise<HostDraftWriteResult> => {
      writerCalls.push({ id, text });
      return { ok: true, via: "host", message: "已放入目标输入框草稿" };
    });

    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false }));
    fireEvent.click(screen.getByTestId("native-deliverable-forward"));
    await screen.findByTestId("session-forward-resolving");

    // Even after session list arrives, draft/send stay disabled while resolving (copy button removed per R-29).
    await waitFor(() => expect(screen.queryAllByTestId("session-forward-item").length).toBeGreaterThan(0));
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);

    releaseResolve({
      resolved: true, fileName: "验收报告.md", relativePath: "docs/验收报告.md", absolutePath: "D:\\work\\docs\\验收报告.md",
    });
    await waitFor(() => expect(screen.queryByTestId("session-forward-resolving")).toBeNull());
    // 解析完成但目标仍未被显式选择：两个发送按钮保持禁用（不默认预选他人）。
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("session-forward-source-card").textContent).toContain("D:\\work\\docs\\验收报告.md");

    // Source session excluded; no target selected by default; autofocus marker on search input; explicit pick enables send.
    expect(screen.getByTestId("session-forward-search").hasAttribute("data-sf-autofocus")).toBe(true);
    await waitFor(() => {
      const ids = Array.from(document.querySelectorAll('[data-testid="session-forward-item"]')).map((n) => n.getAttribute("data-session-id"));
      expect(ids).toContain("host-target-2");
      expect(ids).not.toContain("host-live-1");
    });
    const targetBtn = Array.from(document.querySelectorAll('[data-testid="session-forward-item"]')).find(
      (n) => n.getAttribute("data-session-id") === "host-target-2",
    ) as HTMLButtonElement;
    fireEvent.click(targetBtn);
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("session-forward-draft"));

    await waitFor(() => expect(writerCalls.length).toBe(1));
    expect(writerCalls[0]!.id).toBe("host-target-2");
    expect(writerCalls[0]!.text).toContain("文件：验收报告.md");
    expect(writerCalls[0]!.text).toContain("路径：D:\\work\\docs\\验收报告.md");
    expect(writerCalls[0]!.text).not.toContain("api/present.open");
    await waitFor(() => expect(screen.queryByTestId("session-forward-body")).toBeNull());
  });

  it("路径解析失败时给出准确不误导的提示；草稿写入失败时弹窗保持打开并报真实原因", async () => {
    installForwardFetch({ resolveOk: false });
    setActiveHostDraftWriter(() => ({ ok: false, message: "目标会话正在提交消息，草稿未改动" }));
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false }));
    fireEvent.click(screen.getByTestId("native-deliverable-forward"));
    await screen.findByTestId("session-forward-hint");
    expect(screen.getByTestId("session-forward-hint").textContent).toContain("未能自动读取该文件的本地路径");
    expect(screen.getByTestId("session-forward-hint").textContent).not.toContain("可补充路径后再");
    await waitFor(() => expect(screen.queryAllByTestId("session-forward-item").length).toBeGreaterThan(0));
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId("session-forward-draft"));
    await screen.findByTestId("session-forward-error");
    expect(screen.getByTestId("session-forward-error").textContent).toContain("目标会话正在提交消息");
    expect(screen.queryByTestId("session-forward-body")).not.toBeNull();
  });

  it("R-29：底部仅「发送到对话框」与「直接发送」（无复制按钮）；selectedText 异步更新后仍需显式选目标才可发送且纯函数辅助稳定", async () => {
    installForwardFetch();
    const { rerender } = render(createElement(SessionForwardDialog, {
      open: true, selectedText: "初版内容", sourceLabel: "测试来源", onClose: () => {},
    })); 
    expect(screen.queryByTestId("session-forward-copy")).toBeNull();
    expect(screen.getByTestId("session-forward-send").textContent).toContain("直接发送");
    expect(screen.getByTestId("session-forward-draft").textContent).toContain("发送到对话框");
    await waitFor(() => expect(screen.queryAllByTestId("session-forward-item").length).toBeGreaterThan(0));
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    rerender(createElement(SessionForwardDialog, {
      open: true, selectedText: "解析后的新内容", sourceLabel: "测试来源", onClose: () => {},
    }));
    // 新内容到达后仍未选择目标：按钮保持禁用。
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(false);

    expect(deliverableSessionIdFromActionUrl(ACTION_URL)).toBe("host-live-1");
    expect(deliverableSessionIdFromActionUrl("bad")).toBeNull();
    expect(deliverableTitleFromActionUrl(ACTION_URL)).toContain("交付文件");
    expect(buildDeliverableForwardText({ actionUrl: ACTION_URL })).toContain(ACTION_URL);
  });
});

describe("IN-019 · 只读路由 GET /artifacts/resolve-presented-ref 安全解析（真实宿主载荷）", () => {
  const dbs: SqlDatabase[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    while (dbs.length) { try { dbs.pop()!.close(); } catch {} }
    while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch {} }
  });

  function makeRouter(opts: {
    readEventImpl?: (args: { sessionId: string; seq: number }) => unknown;
    summaryImpl?: (sessionId: string, seq: number) => unknown;
    includeSessionRow?: boolean;
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "sf-resolve-fwd-"));
    dirs.push(dir);
    const db = openSqlite(join(dir, "control.sqlite"));
    dbs.push(db);
    db.exec("CREATE TABLE IF NOT EXISTS sf_sessions (session_id TEXT, session_uid TEXT, cwd TEXT)");
    if (opts.includeSessionRow !== false) {
      db.prepare("INSERT INTO sf_sessions (session_id, session_uid, cwd) VALUES (?, ?, ?)").run("host-live-1", "uid-1", "D:/work");
    }
    const services: Record<string, unknown> = {
      sessionQuery: {
        readEvent: async (args: { sessionId: string; seq: number }) => opts.readEventImpl ? opts.readEventImpl(args) : null,
      },
      ...(opts.summaryImpl !== undefined ? {
        workspaceChanges: { summary: (sid: string, seq: number) => opts.summaryImpl!(sid, seq) },
      } : {}),
    };
    const hostContext = { get: (name: string) => services[name] };
    return createArtifactRouter({ db, hostContext: hostContext as never });
  }

  async function callGet(router: ReturnType<typeof makeRouter>, actionUrl: string, isOwner = true): Promise<ArtifactRouteResult> {
    return router({ method: "GET", path: "/superfish/api/v3/artifacts/resolve-presented-ref?actionUrl=" + encodeURIComponent(actionUrl), isOwner });
  }

  it("Orange-1 真实载荷：present 事件存 Windows canonical 绝对路径（含反斜杠）时直接解析成功", async () => {
    const winAbs = "D:\\work\\docs\\报告 final.md";
    const router = makeRouter({ readEventImpl: () => ({
      target: { type: "deliverables/presented", data: { files: [{ path: winAbs, description: "交付说明\n第二行" }] } },
    }) });
    const r = await callGet(router, ACTION_URL);
    expect(r.kind).toBe("json");
    if (r.kind !== "json") return;
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const d = r.body.data as Record<string, unknown>;
    expect(d.resolved).toBe(true);
    expect(d.fileName).toBe("报告 final.md");
    expect(String(d.absolutePath).replace(/\\/g, "/")).toBe("D:/work/docs/报告 final.md");
    expect(d.relativePath).toBe("docs/报告 final.md");
    expect(d.description).toBe("交付说明 第二行");
  });

  it("兼容 legacy 相对路径（用会话 cwd 解析成绝对路径）；cwd 缺失时不冒充 resolved:true（Yellow-6）", async () => {
    const relRouter = makeRouter({ readEventImpl: () => ({
      target: { type: "deliverables/presented", data: { files: [{ path: "docs/legacy.md" }] } },
    }) });
    const r1 = await callGet(relRouter, ACTION_URL);
    expect(r1.kind === "json" && r1.body.ok).toBe(true);
    if (r1.kind === "json") {
      const d = r1.body.data as Record<string, unknown>;
      expect(d.resolved).toBe(true);
      expect(String(d.absolutePath).replace(/\\/g, "/")).toBe("D:/work/docs/legacy.md");
    }

  });

  it("cwd 缺失时相对路径返回 resolved:false（诚实降级）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-resolve-nocwd-"));
    dirs.push(dir);
    const db = openSqlite(join(dir, "control.sqlite"));
    dbs.push(db);
    db.exec("CREATE TABLE IF NOT EXISTS sf_sessions (session_id TEXT, session_uid TEXT, cwd TEXT)");
    const hostContext = {
      get: (name: string) => name === "sessionQuery" ? {
        readEvent: async () => ({ target: { type: "deliverables/presented", data: { files: [{ path: "docs/rel-only.md" }] } } }),
      } : undefined,
    };
    const router = createArtifactRouter({ db, hostContext: hostContext as never });
    const r = await callGet(router, ACTION_URL);
    expect(r.kind === "json" && r.body.ok).toBe(true);
    if (r.kind === "json") expect((r.body.data as Record<string, unknown>).resolved).toBe(false);
  });

  it("Orange-2 changed 坐标经 workspaceChanges.summary 解析成功；服务不可用或索引越界时 HTTP 200 resolved:false", async () => {
    const chRouter = makeRouter({
      summaryImpl: (sid, seq) => {
        expect(sid).toBe("host-live-1");
        expect(seq).toBe(9);
        return { cwd: "D:/repo", files: [{ path: "src/改.ts" }] };
      },
    });
    const r = await callGet(chRouter, "api/changes.open?sessionId=host-live-1&seq=9&index=0");
    expect(r.kind === "json" && r.status === 200 && r.body.ok).toBe(true);
    if (r.kind === "json") {
      const d = r.body.data as Record<string, unknown>;
      expect(d.resolved).toBe(true);
      expect(d.kind).toBe("changed");
      expect(d.fileName).toBe("改.ts");
      expect(String(d.absolutePath).replace(/\\/g, "/")).toBe("D:/repo/src/改.ts");
    }

    // No workspaceChanges service -> honest resolved:false (200, never throws)
    const noSvcRouter = makeRouter({});
    const r2 = await callGet(noSvcRouter, "api/changes.open?sessionId=host-live-1&seq=9&index=0");
    expect(r2.kind === "json" && r2.status === 200 && r2.body.ok).toBe(true);
    if (r2.kind === "json") expect((r2.body.data as Record<string, unknown>).resolved).toBe(false);
  });

  it("越界 ../ 段、站外 https URL、缺参安全拒绝；非 owner 请求被内层 owner 门拒绝 403（Yellow-4）", async () => {
    const traversalRouter = makeRouter({ readEventImpl: () => ({
      target: { type: "deliverables/presented", data: { files: [{ path: "../secret.txt" }] } },
    }) });
    const r1 = await callGet(traversalRouter, ACTION_URL);
    expect(r1.kind === "json" && r1.body.ok).toBe(true);
    if (r1.kind === "json") expect((r1.body.data as Record<string, unknown>).resolved).toBe(false);

    const r2 = await callGet(traversalRouter, "https://evil.example/api/present.open?sessionId=host-live-1&seq=3&index=0");
    expect(r2.kind === "json" && r2.status === 400 && r2.body.ok === false).toBe(true);

    const r3 = await traversalRouter({ method: "GET", path: "/superfish/api/v3/artifacts/resolve-presented-ref", isOwner: true });
    expect(r3.kind === "json" && r3.status === 400).toBe(true);

    const r4 = await callGet(traversalRouter, ACTION_URL, false);
    expect(r4.kind === "json" && r4.status === 403 && r4.body.ok === false).toBe(true);
  });
});

describe("导出工具 submitPresentedRefArtifact 严格回执校验保留", () => {
  it("2xx + ok:true + data.deliveryId 才算成功；裸 saved:true 判失败", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okRes({ saved: true, deliveryId: "deliv_ok_1" })));
    const good = await submitPresentedRefArtifact(ACTION_URL, "proj_1");
    expect(good).toEqual({ ok: true, deliveryId: "deliv_ok_1" });

    vi.stubGlobal("fetch", vi.fn(async () => okRes({ saved: true })));
    const bad = await submitPresentedRefArtifact(ACTION_URL, "proj_1");
    expect(bad.ok).toBe(false);
  });
});
