// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPreviewServer } from "../scripts/stage-n1-preview-server.mjs";
import { createStageN1Clients } from "../src/client/stage-n1/api-client.ts";
import Shell, { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import type { StageN1PagesBundle, StageN1ShellProps } from "../src/shared/stage-n1-contracts.ts";

afterEach(cleanup);

function mount(initialTab?: StageN1ShellProps["initialTab"]) {
  const clients = createStageN1Clients({ fetchImpl: vi.fn() });
  const openSession = vi.fn();
  const pages: StageN1PagesBundle = {
    ProjectPage({ client }) {
      const [draft, setDraft] = useState("");
      expect(client).toBe(clients.projectClient);
      return <input aria-label="项目草稿" value={draft} onChange={e => setDraft(e.target.value)} />;
    },
    KnowledgePage({ client, openSession: open }) {
      expect(client).toBe(clients.knowledgeClient);
      return <button onClick={() => open("knowledge-source")}>打开原话</button>;
    },
    BotPage({ client, openSession: open }) {
      expect(client).toBe(clients.botClient);
      return <button onClick={() => open("bot-work")}>打开对话</button>;
    },
  };
  return { ...render(<Shell pages={pages} openSession={openSession} initialTab={initialTab} {...clients} />), openSession };
}

const tab = (name: string) => screen.getByRole("tab", { name });
function checkActive(name: string) {
  const selected = screen.getByRole("tab", { selected: true });
  const panel = screen.getByRole("tabpanel", { name });
  expect(selected).toBe(tab(name));
  expect(selected.tabIndex).toBe(0);
  expect(selected.getAttribute("aria-controls")).toBe(panel.id);
  return panel;
}

describe("StageN1Shell", () => {
  it("只挂载访问过的页，切回保留草稿、滚动容器和会话回调", () => {
    expect(Shell).toBe(StageN1Shell);
    const { container, openSession } = mount();
    expect(screen.getAllByRole("tab").map(t => t.textContent)).toEqual(["项目跟进", "知识记忆", "伙伴 BOT"]);
    const first = checkActive("项目跟进");
    expect(screen.queryByText("打开原话")).toBeNull();
    expect(screen.queryByText("打开对话")).toBeNull();
    first.scrollTop = 120;
    const draft = screen.getByRole("textbox");
    fireEvent.change(draft, { target: { value: "待补充" } });
    fireEvent.click(tab("知识记忆"));
    checkActive("知识记忆");
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开原话" }));
    fireEvent.click(tab("伙伴 BOT"));
    checkActive("伙伴 BOT");
    fireEvent.click(screen.getByRole("button", { name: "打开对话" }));
    expect(openSession.mock.calls).toEqual([["knowledge-source"], ["bot-work"]]);
    fireEvent.click(tab("项目跟进"));
    expect(checkActive("项目跟进").scrollTop).toBe(120);
    expect(screen.getByDisplayValue("待补充")).toBe(draft);
    expect(container.textContent).not.toMatch(/进化|工作线/);
  });

  it("接受指定初始页，方向键循环切页并同步焦点", () => {
    mount("knowledge");
    checkActive("知识记忆");
    expect(screen.queryByLabelText("项目草稿")).toBeNull();
    expect(screen.queryByText("打开对话")).toBeNull();
    for (const [key, name] of [["End", "伙伴 BOT"], ["ArrowRight", "项目跟进"], ["ArrowLeft", "伙伴 BOT"], ["Home", "项目跟进"]]) {
      fireEvent.keyDown(screen.getByRole("tab", { selected: true }), { key });
      checkActive(name);
      expect(document.activeElement).toBe(tab(name));
    }
  });
});

const pid = "p #1";
const uid = "s+2";
const oid = "作/品";
const p = "/projects/p%20%231";
const o = "/outcomes/%E4%BD%9C%2F%E5%93%81";
const patch = {
  botId: "b1", roleTitle: "主笔", locationGroup: "device", deviceId: "d1",
  executorKind: "dsh", executorModel: "model-1", shareRule: "selected_only",
} as const;
const settings = { managerSessionUid: null, maxNudgeRounds: 0 };
const requirement = { name: "封面", spec: "适合小图", teamSessionUids: [uid] };
const ask = { text: "进展如何？", targetSessionUids: [uid], isRevision: false, timecodeSec: 0 };
const delivery = { title: "初稿", content: "正文", kind: "text", fromSessionUid: null } as const;
const grouping = { mode: "parallel", reason: "比较两种风格" } as const;
const excerpt = { sourceId: "doc:1", text: "选段", title: "参考" };
const review = { memoryId: "mem:2", action: "reject" } as const;
const profile = { name: "主笔", bio: "" };

type Clients = ReturnType<typeof createStageN1Clients>;
type Case = [method: string, path: string, run: (clients: Clients) => Promise<unknown>, body?: object, returnsVoid?: boolean];
const cases: Case[] = [
  ["GET", "/projects", c => c.projectClient.listProjects()],
  ["POST", "/projects", c => c.projectClient.createProject({ name: "新作", goal: "初稿" }), { name: "新作", goal: "初稿" }],
  ["GET", p, c => c.projectClient.getProject(pid)],
  ["PATCH", p, c => c.projectClient.renameProject(pid, "新名"), { name: "新名" }],
  ["POST", `${p}/archive`, c => c.projectClient.archiveProject(pid, false), { archived: false }, true],
  ["DELETE", p, c => c.projectClient.deleteProject(pid), undefined, true],
  ["PUT", `${p}/goal`, c => c.projectClient.saveProjectGoal(pid, "新目标"), { content: "新目标" }],
  ["GET", `${p}/resources`, c => c.projectClient.listProjectResources(pid)],
  ["GET", "/executor-catalog", c => c.projectClient.getExecutorCatalog()],
  ["GET", "/bots/options", c => c.projectClient.listBots()],
  ["GET", `${p}/sessions`, c => c.projectClient.listProjectSessions(pid)],
  ["GET", `${p}/session-candidates`, c => c.projectClient.listCandidateSessions(pid)],
  ["POST", `${p}/sessions`, c => c.projectClient.bindProjectSessions(pid, { hostSessionIds: ["host"] }), { hostSessionIds: ["host"] }],
  ["PATCH", `${p}/sessions/s%2B2`, c => c.projectClient.updateProjectSession(pid, uid, patch), patch],
  ["DELETE", `${p}/sessions/s%2B2`, c => c.projectClient.unbindProjectSession(pid, uid), undefined, true],
  ["GET", `${p}/settings`, c => c.projectClient.getProjectSettings(pid)],
  ["PUT", `${p}/settings`, c => c.projectClient.saveProjectSettings(pid, settings), settings],
  ["GET", `${p}/outcomes`, c => c.projectClient.listOutcomes(pid)],
  ["POST", `${p}/outcomes`, c => c.projectClient.createOutcome(pid, requirement), requirement],
  ["PATCH", o, c => c.projectClient.updateOutcomeRequirement(oid, requirement), requirement],
  ["POST", `${o}/ask`, c => c.projectClient.pushOutcomeAsk(oid, ask), ask],
  ["POST", `${o}/accept`, c => c.projectClient.acceptOutcomeVersion(oid, "v1"), { versionId: "v1" }],
  ["POST", `${o}/intake`, c => c.projectClient.intakeOutcomeVersion(oid, delivery), delivery],
  ["POST", `${o}/organize`, c => c.projectClient.organizeOutcomeGroups(oid, grouping), grouping],
  ["GET", "/knowledge/graph", c => c.knowledgeClient.getKnowledgeGraph()],
  ["GET", "/knowledge/items", c => c.knowledgeClient.listReaderItems()],
  ["GET", "/knowledge/items?side=knowledge&query=a+%26+b&directory=%E6%96%87%2F%23",
    c => c.knowledgeClient.listReaderItems({ directory: "文/#", query: "a & b", side: "knowledge" })],
  ["GET", "/knowledge/items/doc%3A1", c => c.knowledgeClient.getReaderItem("doc:1")],
  ["GET", "/knowledge/items/doc%3A1/provenance", c => c.knowledgeClient.getItemProvenance("doc:1")],
  ["POST", "/knowledge/excerpt", c => c.knowledgeClient.excerptToMemory(excerpt), excerpt],
  ["POST", "/knowledge/review", c => c.knowledgeClient.reviewMemoryItem(review), review, true],
  ["PUT", "/knowledge/items/doc%3A1", c => c.knowledgeClient.updateReaderDocument("doc:1", "# 正文", { version: 2, sha256: "abc" }), { bodyMarkdown: "# 正文", expectedBase: { version: 2, sha256: "abc" } }],
  ["POST", "/knowledge/items/doc%3A1/trash", c => c.knowledgeClient.trashReaderItem("doc:1"), undefined, true],
  ["GET", "/bots", c => c.botClient.listBotSummaries()],
  ["GET", "/bots/b%3F1", c => c.botClient.getBotDetail("b?1")],
  ["PATCH", "/bots/b%3F1", c => c.botClient.updateBotProfile("b?1", profile), profile],
  ["POST", "/bots/b%3F1/memories/m%251/forget", c => c.botClient.forgetBotMemory("b?1", "m%1"), undefined, true],
];

describe("createStageN1Clients", () => {
  it.each(cases)("%s %s", async (method, path, run, body, returnsVoid) => {
    const data = { outcome: { id: oid }, receipt: { honestSummary: "已送达，等待确认" } };
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true, data, error: null }));
    await expect(run(createStageN1Clients({ fetchImpl }))).resolves.toEqual(returnsVoid ? undefined : data);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`/superfish/api/n1${path}`);
    expect(init?.method).toBe(method);
    expect(init?.body).toBe(body && JSON.stringify(body));
    if (method !== "GET") expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
  });

  it("自定义根地址不重复斜杠，显式空查询不被丢弃", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true, data: [], error: null }));
    const { knowledgeClient } = createStageN1Clients({ baseUrl: "/local/api/", fetchImpl });
    await expect(knowledgeClient.listReaderItems({ query: "", directory: undefined })).resolves.toEqual([]);
    expect(fetchImpl.mock.calls[0][0]).toBe("/local/api/n1/knowledge/items?query=");
  });

  it("即使 HTTP 200，写操作也必须抛出业务错误", async () => {
    const fetchImpl = async () => Response.json({ ok: false, error: { message: "参数错误" } });
    await expect(createStageN1Clients({ fetchImpl }).projectClient.deleteProject(pid)).rejects.toThrow("参数错误");
  });

  it("非成功状态不能被成功信封掩盖，优先传达服务端说明", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, data: [] }, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ ok: false, error: { message: "没有权限" } }, { status: 403 }));
    const { botClient } = createStageN1Clients({ fetchImpl });
    await expect(botClient.listBotSummaries()).rejects.toThrow("500");
    await expect(botClient.forgetBotMemory("b", "m")).rejects.toThrow("没有权限");
  });

  it("网络、解析、信封异常均显式报错，不填充样例", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(new Response("not JSON", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ ok: 1, data: [] }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const { knowledgeClient } = createStageN1Clients({ fetchImpl });
    await expect(knowledgeClient.getKnowledgeGraph()).rejects.toThrow("无法连接");
    await expect(knowledgeClient.getKnowledgeGraph()).rejects.toThrow("502");
    await expect(knowledgeClient.getKnowledgeGraph()).rejects.toThrow("请求失败");
    await expect(knowledgeClient.getKnowledgeGraph()).rejects.toThrow("缺少数据");
  });

  it("不请求会被地址规范化或会缺失的编号", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { projectClient } = createStageN1Clients({ fetchImpl });
    await expect(projectClient.deleteProject("..")).rejects.toThrow("编号");
    await expect(projectClient.unbindProjectSession("p", "")).rejects.toThrow("编号");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("隔离预览", () => {
  const servers: Server[] = [];
  async function listen(server: Server) {
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("预览未绑定端口");
    return `http://127.0.0.1:${address.port}`;
  }
  afterEach(async () => {
    for (const server of servers.splice(0).reverse()) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("离线打包 React、内联样式并限制静态文件范围；未显式配置后端时返回 503", async () => {
    const tmp = mkdtempDisposableSync(join(tmpdir(), "n1-preview-"));
    try {
      const input = join(tmp.path, "input");
      mkdirSync(input);
      const entry = join(input, "entry.tsx");
      const root = join(tmp.path, "输出 目录");
      writeFileSync(entry, [
        'import "./main.css";',
        'import { createRoot } from "react-dom/client";',
        'createRoot(document.getElementById("root")!).render(<div>测试入口</div>);',
      ].join("\n"));
      writeFileSync(join(input, "main.css"), ".n1-test-style{color:navy}");
      execFileSync(process.execPath, ["scripts/stage-n1-build-preview.mjs", "--entry", entry, "--outdir", root], { stdio: "inherit" });
      expect(readdirSync(root).sort()).toEqual(["preview.html", "preview.js"]);
      const base = await listen(createPreviewServer({ root }));
      const page = await (await fetch(base)).text();
      expect(page).toContain("SuperFish Stage N1 样板预览");
      expect(page).toContain('./preview.js');
      const script = await fetch(`${base}/preview.js`);
      expect(script.headers.get("content-type")).toContain("javascript");
      expect(await script.text()).toContain(".n1-test-style");
      expect((await fetch(`${base}/missing.js`)).status).toBe(404);
      expect((await fetch(`${base}/..%2Finput/entry.tsx`)).status).toBe(403);
      symlinkSync(input, join(root, "outside"), "junction");
      expect((await fetch(`${base}/outside/entry.tsx`)).status).toBe(403);
      const offline = await fetch(`${base}/superfish/api/n1/projects`);
      expect(offline.status).toBe(503);
      expect(await offline.json()).toMatchObject({ ok: false, data: null, error: { code: "NO_BACKEND" } });
    } finally {
      tmp.remove();
    }
  });

  it.each(["", "/superfish/api/"])("代理保留请求、查询与错误信封（基址后缀 %s）", async suffix => {
    const tmp = mkdtempDisposableSync(join(tmpdir(), "n1-proxy-"));
    try {
      const seen: unknown[] = [];
      const failure = { ok: false, data: null, error: { code: "INVALID", message: "参数错误" } };
      const origin = await listen(createServer(async (req, res) => {
        let text = "";
        for await (const part of req.setEncoding("utf8")) text += part;
        seen.push([req.method, req.url, req.headers["content-type"], text]);
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify(failure));
      }));
      const base = await listen(createPreviewServer({ root: tmp.path, apiProxy: origin + suffix }));
      const path = "/superfish/api/n1/bots/b%3F1?query=a+%26+b";
      const body = JSON.stringify(profile);
      const response = await fetch(base + path, { method: "PATCH", body, headers: { "Content-Type": "application/json" } });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual(failure);
      expect(seen).toEqual([["PATCH", path, "application/json", body]]);
    } finally {
      tmp.remove();
    }
  });
});
