// @vitest-environment jsdom
/**
 * W4 M2 FE 修复 — R1（提交为成果严格回执）/ O3（收进书房真建知识文档）/ O4（available 不隐藏后端动作）.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DeliverableFileActionsSlot,
  DeliverableReviewFileActionsSlot,
  deliverableTitleFromActionUrl,
  submitPresentedRefArtifact,
} from "../src/client/forward/registerDeliverableActions.ts";
import { resetNativeSessionLinkCache } from "../src/client/native-slots/sessionLink.ts";
import {
  clearSuperfishCache,
  isSuperfishTaggedCacheFresh,
  superfishTagVersion,
  writeSuperfishTaggedCache,
} from "../src/client/cache.ts";

const ACTION_URL = "api/present.open?sessionId=host-live-1&seq=3&index=0";

interface Captured {
  url: string;
  body: Record<string, unknown> | undefined;
}

function card(): Record<string, unknown> {
  return {
    projectKey: "n1-key",
    projectId: "proj_n1_1",
    projectName: "N1 实证项目",
    streamId: "stream_1",
    streamName: "主线一",
    bot: { botId: "bot_me", name: "现场编剧", sessionUid: "sess_n1_me", deviceLabel: "本机", agentLabel: "DSH 原生", modelLabel: "默认模型", status: "idle", currentTaskText: "", runtimeSource: "inherited", runtimeSourceLabel: "继承自会话设置", locationHint: "" },
    peers: [],
    availableStreams: [],
    sessionTitle: "现场会话",
  };
}

function installFetch(handlers: {
  fromRef?: () => unknown;
  knowledge?: () => unknown;
  library?: () => unknown;
} = {}): Captured[] {
  const calls: Captured[] = [];
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" && init.body.length > 0
      ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, body });
    const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ ok: true, data }), text: async () => JSON.stringify({ ok: true, data }) });
    if (url.endsWith("/superfish/api/n1/projects")) return ok([{ id: "proj_n1_1", name: "N1 实证项目" }]);
    if (url.includes("/superfish/api/n1/projects/proj_n1_1/sessions")) return ok([{ sessionUid: "sess_n1_me", hostSessionId: "host-live-1", name: "现场会话" }]);
    if (url.includes("/superfish/api/v3/context-card")) return ok(card());
    if (url.endsWith("/superfish/api/v3/artifacts/from-presented-ref")) {
      const v = handlers.fromRef?.() ?? envelope({ saved: true, deliveryId: "deliv_123" });
      return v as Response;
    }
    if (url.endsWith("/superfish/api/n1/knowledge/docs")) {
      const v = handlers.knowledge?.() ?? envelope({ id: "doc:doc_1", title: "x" });
      return v as Response;
    }
    if (url.endsWith("/superfish/api/library")) return (handlers.library?.() ?? ok({ saved: true })) as Response;
    return ok({});
  });
  vi.stubGlobal("fetch", fake);
  return calls;
}

function envelope(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ ok: true, data }), text: async () => JSON.stringify({ ok: true, data }) };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetNativeSessionLinkCache();
  clearSuperfishCache();
});

describe("W4 M2 FE R1 — 提交为成果严格校验真实成果编号", () => {
  it("2xx + ok:true + data.deliveryId 才显示已提交为项目成果，并失效 project:{id}:outcomes 缓存 tag", async () => {
    installFetch();
    writeSuperfishTaggedCache("w4fe:outcomes", { items: [] }, ["project:proj_n1_1:outcomes", "outcomes"], 60_000);
    const before = superfishTagVersion("project:proj_n1_1:outcomes");
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false, sessionId: "host-live-1" }));
    await waitFor(() => expect(screen.getByTestId("native-deliverable-submit")).toBeTruthy());
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("native-deliverable-submit"));
    await waitFor(() => expect(screen.getByTestId("native-deliverable-feedback").textContent).toContain("已提交为项目成果"));
    expect(screen.getByTestId("native-deliverable-feedback").textContent).toContain("deliv_123");
    expect(superfishTagVersion("project:proj_n1_1:outcomes")).toBeGreaterThan(before);
    expect(isSuperfishTaggedCacheFresh("w4fe:outcomes")).toBe(false);
  });

  it("旧版裸 saved:true（无 deliveryId）不得当成功；非 2xx 显示后端真实 error.message", async () => {
    installFetch({ fromRef: () => envelope({ saved: true }) });
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false, sessionId: "host-live-1" }));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("native-deliverable-submit"));
    await waitFor(() => expect(screen.getByTestId("native-deliverable-feedback").textContent).toContain("缺少真实成果编号"));
    expect(screen.getByTestId("native-deliverable-feedback").textContent).not.toContain("已提交为项目成果");
    cleanup();
    resetNativeSessionLinkCache();

    installFetch({
      fromRef: () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: { code: "X", message: "后端说不行" } }) }),
    });
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false, sessionId: "host-live-1" }));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("native-deliverable-submit"));
    await waitFor(() => expect(screen.getByTestId("native-deliverable-feedback").textContent).toBe("后端说不行"));
    cleanup();

    const outcome = await submitPresentedRefArtifact(ACTION_URL, "proj_n1_1");
    expect(outcome).toHaveProperty("ok", false);
  });

  it("没有所属项目时不发 from-presented-ref 请求并提示「未识别所属项目」", async () => {
    const fake = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/superfish/api/n1/projects")) return envelope([]);
      return envelope({});
    });
    vi.stubGlobal("fetch", fake);
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false, sessionId: "host-none" }));
    fireEvent.click(screen.getByTestId("native-deliverable-submit"));
    await waitFor(() => expect(screen.getByTestId("native-deliverable-feedback").textContent).toContain("未识别所属项目"));
    expect(fake.mock.calls.some((c) => String(c[0]).includes("from-presented-ref"))).toBe(false);
  });
});

describe("W4 M2 FE O3 — 收进书房真建知识文档 / 存到项目资料真实资料接口", () => {
  it("收进书房 POST /superfish/api/n1/knowledge/docs（真实标题+来源快照），不再写 /library 元数据", async () => {
    const calls = installFetch();
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false, sessionId: "host-live-1" }));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("native-deliverable-collect"));
    await waitFor(() => expect(screen.getByTestId("native-deliverable-feedback").textContent).toContain("已收进书房"));
    const docCall = calls.find((c) => c.url.endsWith("/superfish/api/n1/knowledge/docs"));
    expect(docCall).toBeTruthy();
    expect(docCall!.body?.title).toBe(deliverableTitleFromActionUrl(ACTION_URL));
    expect(docCall!.body?.title).not.toBe("官方交付文件");
    expect(String(docCall!.body?.relPath)).toMatch(/\.md$/);
    expect(String(docCall!.body?.bodyMarkdown)).toContain(ACTION_URL);
    expect(calls.some((c) => c.url.endsWith("/superfish/api/library"))).toBe(false);
  });

  it("知识文档未返回 docId 时不显示成功；review 变体走 /library 且带真实 projectId/真实标题", async () => {
    installFetch({ knowledge: () => envelope({ title: "缺编号" }) });
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false, sessionId: "host-live-1" }));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("native-deliverable-collect"));
    await waitFor(() => expect(screen.getByTestId("native-deliverable-feedback").textContent).toContain("未确认收进书房"));
    expect(screen.getByTestId("native-deliverable-feedback").textContent).not.toContain("已收进书房");
    cleanup();
    resetNativeSessionLinkCache();

    const calls = installFetch();
    render(createElement(DeliverableReviewFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false, sessionId: "host-live-1" }));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("native-deliverable-collect"));
    await waitFor(() => expect(screen.getByTestId("native-deliverable-feedback").textContent).toContain("已存到项目资料"));
    const lib = calls.find((c) => c.url.endsWith("/superfish/api/library"));
    expect(lib?.body?.projectId).toBe("proj_n1_1");
    const input = lib?.body?.input as Record<string, unknown>;
    expect(input.title).toBe(deliverableTitleFromActionUrl(ACTION_URL));
  });
});

describe("W4 M2 FE O4 — available=false 不隐藏纯后端动作", () => {
  it("available=false 时交付动作按钮仍渲染且可点击（远程执行主机）", async () => {
    const calls = installFetch();
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: false, pending: false, sessionId: "host-live-1" }));
    expect(screen.getByTestId("native-deliverable-actions")).toBeTruthy();
    const collect = screen.getByTestId("native-deliverable-collect") as HTMLButtonElement;
    expect(collect.disabled).toBe(false);
    expect((screen.getByTestId("native-deliverable-submit") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("native-deliverable-forward") as HTMLButtonElement).disabled).toBe(false);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThanOrEqual(3));
    fireEvent.click(collect);
    await waitFor(() => expect(calls.some((c) => c.url.includes("knowledge/docs"))).toBe(true));
  });
});
