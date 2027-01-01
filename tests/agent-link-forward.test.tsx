// @vitest-environment jsdom
/**
 * 框选转发与新绑定联动（tree-82852ead909e79a5/forward@v1）。
 *
 * 覆盖：
 *  - 纯函数：绑定摘要白名单、按真实 sessionUid 选择、直传逐字原文+明确附言（不 trim、不加来源）；
 *  - GET /sessions：仅本人有权且有端口时才附 agentLink 五字段摘要，路径/原始账号/正文不泄露；
 *  - POST /w24-forward/deliver：direct 走 host 端口逐字直传（带非空 AbortSignal，不经 promptSession）；
 *    accepted / uncertain 诚实回执且同 requestId 不重发；同 requestId 换目标/代次/内容 409 冲突；
 *    停用/解绑/无权、旧代次、模式漂移、未带确认、换绑后旧代次全部 409 且绝不自动改道；
 *  - command/self 保留原 promptSession 语义，并在投递前一刻再次核对代次与模式；
 *  - to_peer 多活动候选拒绝（服务层 + panel 端口层）；
 *  - 弹窗：按真实 uid 选中、显示实际目标/模式/代次、直传只发选区原文+附言、
 *    断线/uncertain 锁定按钮并复用 requestId 防双发、accepted/uncertain 文案不写成功已读。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSessionForwardDirectText,
  buildSessionForwardDraftText,
  filterForwardSessionTargets,
  forwardFailureView,
  formatSessionMetaLabel,
  parseForwardAgentLink,
  type ForwardSessionTarget,
} from "../src/client/forward/sessionForwardModel.ts";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import {
  QUOTA_EXCEEDED_REASON,
  quotaExceededMessage,
} from "../src/shared/agent-link-failure-reason.ts";
import {
  ForwardService,
  toAgentLinkForwardSummary,
  type AgentLinkForwardPort,
  type AgentLinkForwardSendInput,
  type AgentLinkForwardSummary,
} from "../src/app/forward-service.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ensureSample2Schema, seedSample2Preview } from "../src/storage/placement-store.ts";
import { okResult } from "../src/domain/types.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";

const OWNER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
const OTHER: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function summaryOf(overrides: Partial<AgentLinkForwardSummary> = {}): AgentLinkForwardSummary {
  return { app: "chatgpt", mode: "direct", generation: 2, title: "外部真实目标", deviceId: "local", ...overrides };
}

function makePort(
  resolve: (sessionUid: string) => unknown,
  send?: (input: AgentLinkForwardSendInput) => Promise<unknown>,
) {
  const resolved: string[] = [];
  const sends: AgentLinkForwardSendInput[] = [];
  const port: AgentLinkForwardPort = {
    resolve(sessionUid: string) {
      resolved.push(sessionUid);
      return resolve(sessionUid) as AgentLinkForwardSummary | null;
    },
    async send(input: AgentLinkForwardSendInput) {
      sends.push(input);
      if (send) return (await send(input)) as never;
      return { status: "completed" };
    },
  };
  return { port, resolved, sends };
}

async function callPanel(
  handler: PanelRequestHandler,
  method: string,
  path: string,
  opts: { readonly body?: unknown; readonly peer?: WebServerPeerLike | null } = {},
): Promise<{ status: number; body: any; text: string }> {
  let status = 0;
  let text = "";
  const peer = opts.peer === undefined ? OWNER : opts.peer === null ? undefined : opts.peer;
  const res: any = {
    destroyed: false,
    writableEnded: false,
    writeHead(code: number) { status = code; return this; },
    setHeader() { return this; },
    end(payload?: unknown) {
      text = typeof payload === "string" ? payload : String(payload ?? "");
      this.writableEnded = true;
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  const req: any = { method, url: path, headers: {}, ...(opts.body !== undefined ? { body: opts.body } : {}) };
  await handler(req, res, peer);
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status, body, text };
}

function fakeEngine(overrides: Record<string, unknown> = {}): never {
  return {
    listSessions: () => okResult([]),
    getSessionByUid: (uid: string) => okResult({ sessionUid: uid, sessionId: `host-${uid}` }),
    listSessionsByBot: () => okResult([]),
    ...overrides,
  } as never;
}

function promptSpy() {
  const calls: Array<Record<string, unknown>> = [];
  const dispatcher = {
    promptSession: async (input: Record<string, unknown>) => {
      calls.push(input);
      return {
        ok: true,
        status: "queued",
        requestId: String(input.requestId ?? ""),
        hostSessionId: String(input.hostSessionId ?? ""),
      };
    },
  };
  return { calls, dispatcher };
}

function forwardHandler(
  db: SqlDatabase,
  extra: Record<string, unknown> = {},
): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: fakeEngine(),
    ctx: {} as never,
    outbox: new EffectsOutbox(),
    controlDb: db,
    ...extra,
  } as never);
}

// One migrated + seeded in-memory control DB shared by route tests (each test uses unique requestIds).
let sampleDb: SqlDatabase | null = null;
function getSampleDb(): SqlDatabase {
  if (!sampleDb) {
    sampleDb = openSqlite(":memory:");
    ensureMigrations(sampleDb, "control");
    ensureSample2Schema(sampleDb);
    seedSample2Preview(sampleDb);
  }
  return sampleDb;
}
afterAll(() => {
  try { sampleDb?.close(); } catch { /* closed */ }
});

const DELIVER_PATH = "/superfish/api/v3/w24-forward/deliver";

describe("sessionForwardModel — 绑定摘要白名单与直传文本", () => {
  it("parseForwardAgentLink 只保留 app/mode/generation/title/deviceId 五字段并拒绝非法值", () => {
    const parsed = parseForwardAgentLink({
      app: "chatgpt", mode: "direct", generation: 7, title: "外部会话", deviceId: "local",
      profileId: "C:/secret/profile", workspace: "D:/secret/ws", account: "raw@account", body: "机密正文",
      path: "/tmp/x", nativeId: "native-secret",
    });
    expect(parsed).toEqual({ app: "chatgpt", mode: "direct", generation: 7, title: "外部会话", deviceId: "local" });
    expect(Object.keys(parsed!).sort()).toEqual(["app", "deviceId", "generation", "mode", "title"]);
    expect(JSON.stringify(parsed)).not.toMatch(/secret|raw@account|机密正文/);

    expect(parseForwardAgentLink(null)).toBeNull();
    expect(parseForwardAgentLink("x")).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), app: "unknown-app" })).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), mode: "auto" })).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), generation: 1.5 })).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), generation: -1 })).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), generation: "2" })).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), title: 3 })).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), deviceId: null })).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), status: "disabled" })).toBeNull();
    expect(parseForwardAgentLink({ ...summaryOf(), status: "revoked" })).toBeNull();
    // 正常 active 绑定被误传为原始行时只剥掉 status，不泄露其它字段
    expect(parseForwardAgentLink({ ...summaryOf(), status: "active", profileId: "C:/secret" })).toEqual(summaryOf());
  });

  it("toAgentLinkForwardSummary 服务端同样白名单，拒绝非法类型", () => {
    const out = toAgentLinkForwardSummary({
      app: "codex", mode: "command", generation: 3, title: "目标", deviceId: "dev-2",
      profileId: "p", workspace: "w", account: "a", body: "b", nativeId: "n",
    });
    expect(out).toEqual({ app: "codex", mode: "command", generation: 3, title: "目标", deviceId: "dev-2" });
    expect(toAgentLinkForwardSummary({ ...summaryOf(), mode: "reply" })).toBeNull();
    expect(toAgentLinkForwardSummary({ ...summaryOf(), generation: Number.NaN })).toBeNull();
    expect(toAgentLinkForwardSummary({ ...summaryOf(), generation: -3 })).toBeNull();
    expect(toAgentLinkForwardSummary({ ...summaryOf(), status: "disabled" })).toBeNull();
    expect(toAgentLinkForwardSummary({ ...summaryOf(), status: "paused" })).toBeNull();
    expect(toAgentLinkForwardSummary({ ...summaryOf(), status: "active" })).toEqual(summaryOf());
  });

  it("filterForwardSessionTargets 附上规范化摘要、丢弃畸形摘要，并可按绑定目标标题搜索", () => {
    const rows = [
      { sessionId: "s1", sessionUid: "u1", host: "dsh", title: "会话甲", status: "active", agentLink: { app: "chatgpt", mode: "direct", generation: 2, title: "外部目标 α", deviceId: "local", path: "/secret" } },
      { sessionId: "s2", sessionUid: "u2", host: "dsh", title: "会话乙", status: "active", agentLink: { app: "bogus", mode: "direct", generation: 1, title: "坏", deviceId: "local" } },
      { sessionId: "s3", sessionUid: "u3", host: "dsh", title: "会话丙", status: "active" },
    ];
    const all = filterForwardSessionTargets(rows);
    expect(all.items.find((x) => x.sessionUid === "u1")!.agentLink).toEqual({
      app: "chatgpt", mode: "direct", generation: 2, title: "外部目标 α", deviceId: "local",
    });
    expect(all.items.find((x) => x.sessionUid === "u2")!.agentLink).toBeNull();
    expect(all.items.find((x) => x.sessionUid === "u3")!.agentLink).toBeNull();
    expect(JSON.stringify(all.items).includes("/secret")).toBe(false);
    const searched = filterForwardSessionTargets(rows, { query: "α" });
    expect(searched.items.map((x) => x.sessionUid)).toEqual(["u1"]);
  });

  it("buildSessionForwardDirectText 逐字保留首尾空白/换行/emoji；无附言只发原文；有附言只在原文后空行附上明确输入", () => {
    const body = "  第一行前有空格\n第二行 😀  \n\n";
    expect(buildSessionForwardDirectText({ text: body })).toBe(body);
    expect(buildSessionForwardDirectText({ text: body, note: "" })).toBe(body);
    expect(buildSessionForwardDirectText({ text: body, note: "  请补充说明  " })).toBe(`${body}\n\n  请补充说明  `);
    const direct = buildSessionForwardDirectText({ text: body, note: "附言" });
    expect(direct.startsWith(body)).toBe(true);
    expect(direct).not.toContain("转发自");
    expect(direct).not.toContain("来源：");
  });

  it("formatSessionMetaLabel 显示实际目标与模式（直传/指挥/本体）", () => {
    const target = filterForwardSessionTargets([
      { sessionId: "s1", sessionUid: "u1", host: "dsh", title: "DSH 标题", botName: "伙伴", status: "active",
        agentLink: { app: "chatgpt", mode: "direct", generation: 2, title: "外部目标", deviceId: "local" } },
    ]).items[0]! as ForwardSessionTarget;
    const label = formatSessionMetaLabel(target);
    expect(label).toContain("直传");
    expect(label).toContain("ChatGPT");
    expect(label).toContain("外部目标");
    const command = { ...target, agentLink: { ...target.agentLink!, mode: "command" as const, app: "codex" as const, deviceId: "dev-2" } };
    expect(formatSessionMetaLabel(command)).toContain("指挥");
    expect(formatSessionMetaLabel(command)).toContain("Codex");
    expect(formatSessionMetaLabel(command)).toContain("dev-2");
  });

  it("forwardFailureView：仅额度耗尽可能映射为「额度已用尽」danger 标签与不自动重发说明，其它失败保持 null", () => {
    expect(forwardFailureView("quota-exceeded")).toEqual({
      label: "额度已用尽",
      tone: "danger",
      detail: "目标应用额度已用尽，请等额度重置后再试；系统不会自动重发或改投。",
    });
    expect(forwardFailureView("quota-exceeded: detail")).toEqual(forwardFailureView("quota-exceeded"));
    expect(forwardFailureView("turn-failed: You have hit your usage limit for the 5-hour window.")).toEqual(
      forwardFailureView("quota-exceeded"),
    );
    for (const other of [
      "AGENT_LINK_REJECTED",
      "AGENT_LINK_SEND_UNCERTAIN",
      "turn-failed: lab failure",
      "rate limit exceeded, retry in 1s",
      "429 Too Many Requests",
      "busy",
      "",
      null,
      undefined,
      123,
    ]) {
      expect(forwardFailureView(other), String(other)).toBeNull();
    }
  });
});

describe("GET /sessions — 本人有权才附可选 agentLink 摘要（无路径、原始账号、正文）", () => {
  const sessionRows = [
    { sessionUid: "u-bound", sessionId: "s-bound", host: "dsh", title: "已绑定会话", botName: "", cwd: "", projectKey: "", projectId: null, status: "active", lastSeenAt: null, openedAt: "2026-12-28T00:00:00Z", closedAt: null, hostArchived: false, hostBlank: false },
    { sessionUid: "u-plain", sessionId: "s-plain", host: "dsh", title: "普通会话", botName: "", cwd: "", projectKey: "", projectId: null, status: "active", lastSeenAt: null, openedAt: "2026-12-28T00:00:00Z", closedAt: null, hostArchived: false, hostBlank: false },
  ];
  const secretRaw = {
    app: "chatgpt", mode: "direct", generation: 3, title: "外部目标", deviceId: "local",
    profileId: "C:/secret/profile", workspace: "D:/secret/ws", account: "raw@account", body: "不应外泄的正文",
    kind: "dsh", status: "active",
  };
  function handlerWithPort(port: AgentLinkForwardPort | undefined) {
    return createPanelRequestHandler({
      prefix: DEFAULT_PANEL_API_PREFIX,
      engine: fakeEngine({ listSessions: () => okResult(sessionRows) }),
      ctx: {} as never,
      outbox: new EffectsOutbox(),
      ...(port ? { agentLinkForward: port } : {}),
    } as never);
  }

  it("owner：逐 sessionUid 调 resolve，只回五字段摘要；无绑定会话不带 agentLink", async () => {
    const { port, resolved, sends } = makePort((uid) => (uid === "u-bound" ? secretRaw : null));
    const res = await callPanel(handlerWithPort(port), "GET", "/superfish/api/sessions");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[0].agentLink).toEqual({
      app: "chatgpt", mode: "direct", generation: 3, title: "外部目标", deviceId: "local",
    });
    expect(Object.keys(res.body.data[0].agentLink).sort()).toEqual(["app", "deviceId", "generation", "mode", "title"]);
    expect("agentLink" in res.body.data[1]).toBe(false);
    expect(res.text).not.toMatch(/secret|raw@account|不应外泄的正文|C:\/secret/);
    expect(resolved).toEqual(["u-bound", "u-plain"]);
    expect(sends).toHaveLength(0);
  });

  it("非本人（peer 非 owner）→ 403，不调用 resolve、不泄露摘要", async () => {
    const { port, resolved } = makePort(() => secretRaw);
    const res = await callPanel(handlerWithPort(port), "GET", "/superfish/api/sessions", { peer: OTHER });
    expect(res.status).toBe(403);
    expect(res.body.ok).toBe(false);
    expect(resolved).toHaveLength(0);
    expect(res.text).not.toContain("外部目标");
  });

  it("无 peer 且未允许本地未认证 owner（isOwner=false）→ 照旧返回列表但不附摘要", async () => {
    const { port, resolved } = makePort(() => secretRaw);
    const res = await callPanel(handlerWithPort(port), "GET", "/superfish/api/sessions", { peer: null });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toHaveLength(2);
    expect("agentLink" in res.body.data[0]).toBe(false);
    expect(resolved).toHaveLength(0);
  });

  it("resolve 抛错 → 列表仍成功返回、不带摘要（不拖垮旧接口）；无端口时输出与旧版一致", async () => {
    const throwing: AgentLinkForwardPort = {
      resolve() { throw new Error("binding store down"); },
      async send() { return { status: "completed" }; },
    };
    const res = await callPanel(handlerWithPort(throwing), "GET", "/superfish/api/sessions");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toHaveLength(2);
    expect("agentLink" in res.body.data[0]).toBe(false);
    expect(res.text).not.toContain("binding store down");

    const noPort = await callPanel(handlerWithPort(undefined), "GET", "/superfish/api/sessions");
    expect(noPort.status).toBe(200);
    expect(noPort.body.data.map((r: any) => Object.keys(r).includes("agentLink"))).toEqual([false, false]);
  });
});

describe("POST /w24-forward/deliver — direct 逐字直传、诚实回执与指纹幂等", () => {
  it("direct：仅调 host 端口 send，text 逐字原文不裁剪不加来源，附非空 AbortSignal，绝不走 promptSession", async () => {
    const { port, sends, resolved } = makePort(
      (uid) => (uid === "sess_writer" ? summaryOf({ generation: 2, mode: "direct" }) : null),
      async () => ({ status: "completed" }),
    );
    const prompt = promptSpy();
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: prompt.dispatcher });
    const rawText = "  开头两个空格\n第二行带 😀 表情  \n\n";
    const res = await callPanel(handler, "POST", DELIVER_PATH, {
      body: {
        kind: "to_session", targetSessionUid: "sess_writer", text: rawText, immediateSend: true,
        requestId: "req-al-direct-1", agentLinkGeneration: 2, agentLinkMode: "direct",
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.status).toBe("completed");
    expect(res.body.data.requestId).toBe("req-al-direct-1");
    expect(sends).toHaveLength(1);
    const input = sends[0]!;
    expect(input.sessionUid).toBe("sess_writer");
    expect(input.generation).toBe(2);
    expect(input.requestId).toBe("req-al-direct-1");
    expect(input.text).toBe(rawText);
    expect(typeof input.signal?.aborted).toBe("boolean");
    expect(typeof input.signal?.addEventListener).toBe("function");
    expect(input.signal.aborted).toBe(false);
    expect(resolved).toContain("sess_writer");
    expect(prompt.calls).toHaveLength(0);
    expect(JSON.stringify(res.body.data)).not.toMatch(/已读|成功/);
  });

  it("accepted / uncertain 回执诚实（不写成功/已读），同 requestId 重投返回首回执且不二次发送", async () => {
    let nextStatus: "accepted" | "uncertain" = "accepted";
    const { port, sends } = makePort(
      (uid) => (uid === "sess_writer" ? summaryOf({ generation: 2 }) : null),
      async () => ({ status: nextStatus }),
    );
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: promptSpy().dispatcher });
    const base = {
      kind: "to_session", targetSessionUid: "sess_writer", text: "逐字原文", immediateSend: true,
      requestId: "req-al-accepted-1", agentLinkGeneration: 2, agentLinkMode: "direct",
    };
    const accepted = await callPanel(handler, "POST", DELIVER_PATH, { body: base });
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.status).toBe("accepted");
    expect(String(accepted.body.data.message)).not.toMatch(/成功|已读/);
    expect(sends).toHaveLength(1);

    nextStatus = "uncertain";
    const uncertain = await callPanel(handler, "POST", DELIVER_PATH, {
      body: { ...base, requestId: "req-al-uncertain-1" },
    });
    expect(uncertain.status).toBe(200);
    expect(uncertain.body.data.status).toBe("uncertain");
    expect(String(uncertain.body.data.message)).toContain("未自动重发");
    expect(String(uncertain.body.data.message)).not.toMatch(/成功|已读/);
    expect(sends).toHaveLength(2);

    const retry = await callPanel(handler, "POST", DELIVER_PATH, {
      body: { ...base, requestId: "req-al-uncertain-1" },
    });
    expect(retry.status).toBe(200);
    expect(retry.body.data.status).toBe("uncertain");
    expect(retry.body.data.deduplicated).toBe(true);
    expect(sends).toHaveLength(2);

    const lookup = await callPanel(handler, "GET", "/superfish/api/v3/w24-forward/receipts/req-al-uncertain-1");
    expect(lookup.status).toBe(200);
    expect(lookup.body.data.status).toBe("uncertain");
  });

  it("端口抛错/返回畸形状态 → uncertain（不是假成功也不是可重投失败）；同 requestId 不重发", async () => {
    let mode: "throw" | "malformed" = "throw";
    const { port, sends } = makePort(
      (uid) => (uid === "sess_writer" ? summaryOf({ generation: 2 }) : null),
      async () => {
        if (mode === "throw") throw new Error("socket dropped mid-send");
        return { status: "strange" };
      },
    );
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port });
    const body = {
      kind: "to_session", targetSessionUid: "sess_writer", text: "未知结果原文", immediateSend: true,
      requestId: "req-al-throw-1", agentLinkGeneration: 2, agentLinkMode: "direct",
    };
    const thrown = await callPanel(handler, "POST", DELIVER_PATH, { body });
    expect(thrown.status).toBe(200);
    expect(thrown.body.data.status).toBe("uncertain");
    expect(thrown.body.data.error).toBe("AGENT_LINK_SEND_UNCERTAIN");
    expect(String(thrown.body.data.message)).toContain("未自动重发");
    expect(sends).toHaveLength(1);

    const again = await callPanel(handler, "POST", DELIVER_PATH, { body });
    expect(again.body.data.status).toBe("uncertain");
    expect(again.body.data.deduplicated).toBe(true);
    expect(sends).toHaveLength(1);

    mode = "malformed";
    const malformed = await callPanel(handler, "POST", DELIVER_PATH, {
      body: { ...body, requestId: "req-al-malformed-1", text: "畸形回执原文" },
    });
    expect(malformed.status).toBe(200);
    expect(malformed.body.data.status).toBe("uncertain");
    expect(malformed.body.data.error).toBe("AGENT_LINK_RESULT_UNKNOWN");
    expect(String(malformed.body.data.message)).not.toMatch(/成功|已读/);
  });

  it("同 requestId 换内容/换目标/换代次/换模式 → 409 FORWARD_REQUEST_CONFLICT，不复用旧回执也不发送", async () => {
    const { port, sends } = makePort(
      (uid) => summaryOf({ generation: 2, mode: "direct" }),
      async () => ({ status: "completed" }),
    );
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: promptSpy().dispatcher });
    const base = {
      kind: "to_session", targetSessionUid: "sess_writer", text: "原始内容甲", immediateSend: true,
      requestId: "req-al-conflict-1", agentLinkGeneration: 2, agentLinkMode: "direct",
    };
    const first = await callPanel(handler, "POST", DELIVER_PATH, { body: base });
    expect(first.status).toBe(200);
    expect(first.body.data.status).toBe("completed");
    expect(sends).toHaveLength(1);

    const variants = [
      { ...base, text: "被篡改的内容乙" },
      { ...base, targetSessionUid: "sess_storyboard" },
      { ...base, agentLinkGeneration: 3 },
      { ...base, agentLinkMode: "command" },
      { ...base, note: "偷偷加的附言" },
    ];
    for (const body of variants) {
      const res = await callPanel(handler, "POST", DELIVER_PATH, { body });
      expect(res.status).toBe(409);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("FORWARD_REQUEST_CONFLICT");
      expect(res.text).not.toContain("completed");
    }
    expect(sends).toHaveLength(1);
    // 旧回执仍是首次成功回执，不被冲突请求覆盖
    const lookup = await callPanel(handler, "GET", "/superfish/api/v3/w24-forward/receipts/req-al-conflict-1");
    expect(lookup.body.data.status).toBe("completed");
  });

  it("跨服务实例持久化回执也绑定指纹：换内容同 requestId 仍 409，不消费旧回执", async () => {
    const db = getSampleDb();
    const firstPort = makePort(() => summaryOf({ generation: 2 }), async () => ({ status: "completed" }));
    const svc1 = new ForwardService({ db, agentLinkForward: firstPort.port });
    const body = {
      kind: "to_session" as const, targetSessionUid: "sess_writer", text: "持久回执原文", immediateSend: true,
      sourceLabel: "来源", requestId: "req-al-persist-conflict", agentLinkGeneration: 2, agentLinkMode: "direct" as const,
    };
    const first = await svc1.deliverAsync(body);
    expect(first.status).toBe("completed");

    const secondPort = makePort(() => summaryOf({ generation: 2 }), async () => ({ status: "completed" }));
    const svc2 = new ForwardService({ db, agentLinkForward: secondPort.port });
    const conflict = await svc2.deliverAsync({ ...body, text: "另一个内容" });
    expect(conflict.status).toBe("failed");
    expect(conflict.error).toBe("FORWARD_REQUEST_CONFLICT");
    expect(secondPort.sends).toHaveLength(0);
    expect(svc2.getAsyncReceipt("req-al-persist-conflict")?.status).toBe("completed");
    // 同样内容重投仍返回首回执且不重发
    const same = await svc2.deliverAsync(body);
    expect(same.status).toBe("completed");
    expect(same.deduplicated).toBe(true);
    expect(secondPort.sends).toHaveLength(0);
  });

  it("父级 AbortSignal 中止在途直传 → 返回 uncertain，且端口收到的 signal 被中止（不假装未发）", async () => {
    let seenSignal: AbortSignal | null = null;
    const port: AgentLinkForwardPort = {
      resolve: () => summaryOf({ generation: 2 }),
      send: (input) => {
        seenSignal = input.signal;
        return new Promise((_resolve, reject) => {
          input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    };
    const db = getSampleDb();
    // isolated db copy not needed: unique request id on shared migrated db
    const svc = new ForwardService({ db, agentLinkForward: port });
    const controller = new AbortController();
    const pending = svc.deliverAsync({
      kind: "to_session", targetSessionUid: "sess_writer", text: "断线原文", immediateSend: true,
      sourceLabel: "来源", requestId: "req-al-abort-1", agentLinkGeneration: 2, agentLinkMode: "direct",
    }, { signal: controller.signal });
    await waitFor(() => expect(seenSignal).not.toBeNull());
    controller.abort();
    const receipt = await pending;
    expect(receipt.status).toBe("uncertain");
    expect(receipt.error).toBe("AGENT_LINK_SEND_UNCERTAIN");
    expect(seenSignal!.aborted).toBe(true);
    const retry = await svc.deliverAsync({
      kind: "to_session", targetSessionUid: "sess_writer", text: "断线原文", immediateSend: true,
      sourceLabel: "来源", requestId: "req-al-abort-1", agentLinkGeneration: 2, agentLinkMode: "direct",
    });
    expect(retry.status).toBe("uncertain");
    expect(retry.deduplicated).toBe(true);
  });

  it("quota-exceeded：rejected 仍为 failed、uncertain 仍为 uncertain；规范码与不自动重发说明透传，同 requestId 不二次发送", async () => {
    let mode: "rejected" | "uncertain" = "rejected";
    const { port, sends } = makePort(
      (uid) => (uid === "sess_writer" ? summaryOf({ generation: 2, mode: "direct" }) : null),
      async () => ({ status: mode, reason: "quota-exceeded" }),
    );
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port });
    const body = {
      kind: "to_session", targetSessionUid: "sess_writer", text: "额度耗尽直传原文", immediateSend: true,
      requestId: "req-al-quota-1", agentLinkGeneration: 2, agentLinkMode: "direct",
    };
    const rejected = await callPanel(handler, "POST", DELIVER_PATH, { body });
    expect(rejected.status).toBe(502);
    expect(rejected.body.ok).toBe(false);
    expect(rejected.body.error.code).toBe("quota-exceeded");
    expect(sends).toHaveLength(1);
    const rejectedRetry = await callPanel(handler, "POST", DELIVER_PATH, { body });
    expect(rejectedRetry.status).toBe(502);
    expect(rejectedRetry.body.error.code).toBe("quota-exceeded");
    expect(sends).toHaveLength(1);

    mode = "uncertain";
    const uncertainBody = { ...body, requestId: "req-al-quota-2", text: "额度不确定直传原文" };
    const uncertain = await callPanel(handler, "POST", DELIVER_PATH, { body: uncertainBody });
    expect(uncertain.status).toBe(200);
    expect(uncertain.body.data.status).toBe("uncertain");
    expect(uncertain.body.data.error).toBe("quota-exceeded");
    expect(uncertain.body.data.message).toBe(quotaExceededMessage("forward"));
    expect(uncertain.body.data.message).toContain("额度已用尽");
    expect(uncertain.body.data.message).toContain("系统不会自动重发或改投");
    expect(sends).toHaveLength(2);
    const uncertainRetry = await callPanel(handler, "POST", DELIVER_PATH, { body: uncertainBody });
    expect(uncertainRetry.body.data.deduplicated).toBe(true);
    expect(uncertainRetry.body.data.status).toBe("uncertain");
    expect(sends).toHaveLength(2);

    // Service-level receipt keeps status class + exact canonical error (non-quota stays unchanged).
    const quotaService = new ForwardService({
      db: getSampleDb(),
      agentLinkForward: makePort(() => summaryOf({ generation: 2 }), async () => ({ status: "rejected", reason: "quota-exceeded" })).port,
    });
    const quotaReceipt = await quotaService.deliverAsync({
      kind: "to_session", targetSessionUid: "sess_writer", text: "服务层额度原文", immediateSend: true,
      sourceLabel: "来源", requestId: "req-al-quota-svc-1", agentLinkGeneration: 2, agentLinkMode: "direct",
    });
    expect(quotaReceipt.status).toBe("failed");
    expect(quotaReceipt.error).toBe(QUOTA_EXCEEDED_REASON);
    expect(quotaReceipt.message).toBe(quotaExceededMessage("forward"));

    const genericPort = makePort(() => summaryOf({ generation: 2 }), async () => ({ status: "rejected", reason: "busy" }));
    const genericService = new ForwardService({ db: getSampleDb(), agentLinkForward: genericPort.port });
    const genericReceipt = await genericService.deliverAsync({
      kind: "to_session", targetSessionUid: "sess_writer", text: "服务层普通拒绝原文", immediateSend: true,
      sourceLabel: "来源", requestId: "req-al-quota-svc-2", agentLinkGeneration: 2, agentLinkMode: "direct",
    });
    expect(genericReceipt.status).toBe("failed");
    expect(genericReceipt.error).toBe("AGENT_LINK_REJECTED");
    expect(genericReceipt.message).toBe("投递未完成");
  });
});

describe("拒绝停用/换绑/已解绑/旧代次/无权/模式漂移，不自动改道", () => {
  function directBody(overrides: Record<string, unknown> = {}) {
    return {
      kind: "to_session", targetSessionUid: "sess_writer", text: "不应投递的内容", immediateSend: true,
      requestId: "req-al-reject", agentLinkGeneration: 4, agentLinkMode: "direct", ...overrides,
    };
  }

  it("旧代次（换绑后）→ 409 AGENT_LINK_GENERATION_MISMATCH；先成功后换绑再用旧代次也拒", async () => {
    let current = summaryOf({ generation: 4, mode: "direct" });
    const { port, sends } = makePort(() => current, async () => ({ status: "completed" }));
    const prompt = promptSpy();
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: prompt.dispatcher });

    const stale = await callPanel(handler, "POST", DELIVER_PATH, {
      body: directBody({ requestId: "req-al-stale-1", agentLinkGeneration: 3 }),
    });
    expect(stale.status).toBe(409);
    expect(stale.body.ok).toBe(false);
    expect(stale.body.error.code).toBe("AGENT_LINK_GENERATION_MISMATCH");
    expect(sends).toHaveLength(0);
    expect(prompt.calls).toHaveLength(0);

    const ok = await callPanel(handler, "POST", DELIVER_PATH, { body: directBody({ requestId: "req-al-rebind-1" }) });
    expect(ok.status).toBe(200);
    expect(sends).toHaveLength(1);
    current = summaryOf({ generation: 5, mode: "direct" }); // 换绑
    const afterRebind = await callPanel(handler, "POST", DELIVER_PATH, {
      body: directBody({ requestId: "req-al-rebind-2", text: "换绑后的内容" }),
    });
    expect(afterRebind.status).toBe(409);
    expect(afterRebind.body.error.code).toBe("AGENT_LINK_GENERATION_MISMATCH");
    expect(sends).toHaveLength(1);
    expect(prompt.calls).toHaveLength(0);
  });

  it("停用/已解绑（resolve=null）与 resolve 抛错 → 409 AGENT_LINK_UNAVAILABLE，不发送不改道", async () => {
    const unbound = makePort(() => null, async () => ({ status: "completed" }));
    const prompt = promptSpy();
    const handlerA = forwardHandler(getSampleDb(), { agentLinkForward: unbound.port, steeringDispatcher: prompt.dispatcher });
    const res = await callPanel(handlerA, "POST", DELIVER_PATH, { body: directBody({ requestId: "req-al-unbound-1" }) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("AGENT_LINK_UNAVAILABLE");
    expect(unbound.sends).toHaveLength(0);
    expect(prompt.calls).toHaveLength(0);

    const throwing: AgentLinkForwardPort = {
      resolve() { throw new Error("offline"); },
      async send() { throw new Error("must not be called"); },
    };
    const handlerB = forwardHandler(getSampleDb(), { agentLinkForward: throwing, steeringDispatcher: prompt.dispatcher });
    const down = await callPanel(handlerB, "POST", DELIVER_PATH, { body: directBody({ requestId: "req-al-down-1" }) });
    expect(down.status).toBe(409);
    expect(down.body.error.code).toBe("AGENT_LINK_UNAVAILABLE");
    expect(prompt.calls).toHaveLength(0);
  });

  it("模式漂移（直传→指挥/本体）与未带确认命中直传绑定 → 409，绝不落回 promptSession", async () => {
    const drift = makePort(
      () => summaryOf({ generation: 4, mode: "command" }),
      async () => ({ status: "completed" }),
    );
    const prompt = promptSpy();
    const handlerA = forwardHandler(getSampleDb(), { agentLinkForward: drift.port, steeringDispatcher: prompt.dispatcher });
    const res = await callPanel(handlerA, "POST", DELIVER_PATH, { body: directBody({ requestId: "req-al-drift-1" }) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("AGENT_LINK_MODE_MISMATCH");
    expect(drift.sends).toHaveLength(0);
    expect(prompt.calls).toHaveLength(0);

    // 旧调用方（未附带代次/模式）命中直传绑定：必须要求重新确认，不能自动走 promptSession 裁剪原文
    const directPort = makePort(() => summaryOf({ generation: 4, mode: "direct" }), async () => ({ status: "completed" }));
    const handlerB = forwardHandler(getSampleDb(), { agentLinkForward: directPort.port, steeringDispatcher: prompt.dispatcher });
    const oldCaller = await callPanel(handlerB, "POST", DELIVER_PATH, {
      body: { kind: "to_session", targetSessionUid: "sess_writer", text: "旧调用方原文", immediateSend: true, requestId: "req-al-oldcaller-1" },
    });
    expect(oldCaller.status).toBe(409);
    expect(oldCaller.body.error.code).toBe("AGENT_LINK_CONFIRMATION_REQUIRED");
    expect(directPort.sends).toHaveLength(0);
    expect(prompt.calls).toHaveLength(0);
  });

  it("无权（非 owner）→ 403 OWNER_REQUIRED；直传端口未装配但带代次 → 503，不发送", async () => {
    const { port, resolved, sends } = makePort(() => summaryOf({ generation: 4, mode: "direct" }));
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: promptSpy().dispatcher });
    const denied = await callPanel(handler, "POST", DELIVER_PATH, { body: directBody({ requestId: "req-al-auth-1" }), peer: OTHER });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("OWNER_REQUIRED");
    expect(resolved).toHaveLength(0);
    expect(sends).toHaveLength(0);

    const noPort = forwardHandler(getSampleDb(), { steeringDispatcher: promptSpy().dispatcher });
    const unconfigured = await callPanel(noPort, "POST", DELIVER_PATH, { body: directBody({ requestId: "req-al-noport-1" }) });
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.body.ok).toBe(false);
    expect(unconfigured.body.error.code).toBe("AGENT_LINK_PORT_NOT_CONFIGURED");
  });

  it("非法绑定代次/模式/非会话目标 → 400 FORWARD_INVALID_INPUT", async () => {
    const { port, sends } = makePort(() => summaryOf({ generation: 4, mode: "direct" }));
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port });
    for (const body of [
      directBody({ requestId: "req-al-badgen-1", agentLinkGeneration: "4" }),
      directBody({ requestId: "req-al-badgen-2", agentLinkGeneration: -1 }),
      directBody({ requestId: "req-al-badmode-1", agentLinkGeneration: 4, agentLinkMode: "auto" }),
      directBody({ requestId: "req-al-badmode-2", agentLinkGeneration: undefined, agentLinkMode: "direct" }),
      { kind: "to_peer", targetBotId: "bot_paper", text: "x", sourceLabel: "s", requestId: "req-al-badkind-1", agentLinkGeneration: 4 },
    ]) {
      const res = await callPanel(handler, "POST", DELIVER_PATH, { body });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("FORWARD_INVALID_INPUT");
    }
    expect(sends).toHaveLength(0);
  });
});

describe("command / self / 未绑定旧语义保留，且 promptSession 前一刻二次核对绑定", () => {
  it("command 模式携带代次仍走原 promptSession 路径，receipt 语义与旧版一致", async () => {
    const { port, resolved } = makePort(() => summaryOf({ generation: 4, mode: "command" }));
    const prompt = promptSpy();
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: prompt.dispatcher });
    const res = await callPanel(handler, "POST", DELIVER_PATH, {
      body: {
        kind: "to_session", targetSessionUid: "sess_writer", text: "  指挥模式旧负载  ", immediateSend: true,
        requestId: "req-al-cmd-1", agentLinkGeneration: 4, agentLinkMode: "command",
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.status).toBe("queued");
    expect(prompt.calls).toHaveLength(1);
    expect(prompt.calls[0]!.hostSessionId).toBe("host-sess_writer");
    expect(prompt.calls[0]!.text).toBe("  指挥模式旧负载  ");
    expect(prompt.calls[0]!.requestId).toBe("req-al-cmd-1");
    // 起始核对 + promptSession 前一刻复核
    expect(resolved.filter((u) => u === "sess_writer").length).toBeGreaterThanOrEqual(2);
  });

  it("command 在 promptSession 前一刻被换绑（代次变化）→ 409，绝不投递", async () => {
    let resolveCalls = 0;
    const { port } = makePort(() => {
      resolveCalls += 1;
      return summaryOf({ generation: resolveCalls === 1 ? 4 : 5, mode: "command" });
    });
    const prompt = promptSpy();
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: prompt.dispatcher });
    const res = await callPanel(handler, "POST", DELIVER_PATH, {
      body: {
        kind: "to_session", targetSessionUid: "sess_writer", text: "换绑竞争原文", immediateSend: true,
        requestId: "req-al-cmd-race-1", agentLinkGeneration: 4, agentLinkMode: "command",
      },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("AGENT_LINK_GENERATION_MISMATCH");
    expect(prompt.calls).toHaveLength(0);
    expect(resolveCalls).toBeGreaterThanOrEqual(2);
  });

  it("command 在 promptSession 前一刻被切到 direct → 409，绝不走 promptSession", async () => {
    let resolveCalls = 0;
    const { port, sends } = makePort(() => {
      resolveCalls += 1;
      return resolveCalls === 1
        ? summaryOf({ generation: 4, mode: "command" })
        : summaryOf({ generation: 4, mode: "direct" });
    });
    const prompt = promptSpy();
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: prompt.dispatcher });
    const res = await callPanel(handler, "POST", DELIVER_PATH, {
      body: {
        kind: "to_session", targetSessionUid: "sess_writer", text: "模式竞争原文", immediateSend: true,
        requestId: "req-al-cmd-race-2", agentLinkGeneration: 4, agentLinkMode: "command",
      },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("AGENT_LINK_MODE_MISMATCH");
    expect(prompt.calls).toHaveLength(0);
    expect(sends).toHaveLength(0);
  });

  it("panel 端口紧贴 promptSession 的最后一次 guard 也阻断：第 3 次 resolve 换代次或切 direct 均 409、零投递", async () => {
    for (const finalMode of ["command", "direct"] as const) {
      let resolveCalls = 0;
      const { port } = makePort(() => {
        resolveCalls += 1;
        if (resolveCalls <= 2) return summaryOf({ generation: 4, mode: "command" });
        return summaryOf({ generation: finalMode === "command" ? 5 : 4, mode: finalMode });
      });
      const prompt = promptSpy();
      const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: prompt.dispatcher });
      const res = await callPanel(handler, "POST", DELIVER_PATH, {
        body: {
          kind: "to_session", targetSessionUid: "sess_writer", text: `端口末刻竞争-${finalMode}`, immediateSend: true,
          requestId: `req-al-port-guard-${finalMode}`, agentLinkGeneration: 4, agentLinkMode: "command",
        },
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe(
        finalMode === "command" ? "AGENT_LINK_GENERATION_MISMATCH" : "AGENT_LINK_MODE_MISMATCH",
      );
      expect(prompt.calls).toHaveLength(0);
      expect(resolveCalls).toBe(3);
    }
  });

  it("未绑定会话（resolve=null、无代次）保留旧原语义：走原 promptSession 路径", async () => {
    const { port } = makePort(() => null);
    const prompt = promptSpy();
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: prompt.dispatcher });
    const res = await callPanel(handler, "POST", DELIVER_PATH, {
      body: {
        kind: "to_session", targetSessionUid: "sess_writer", text: "旧未绑定原文", immediateSend: true,
        requestId: "req-al-legacy-1",
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("queued");
    expect(prompt.calls).toHaveLength(1);
    expect(prompt.calls[0]!.text).toBe("旧未绑定原文");
  });

  it("self（本体）带代次也走旧路径（不调用 send），代次不符则拒", async () => {
    const { port, sends } = makePort(() => summaryOf({ generation: 4, mode: "self" }));
    const prompt = promptSpy();
    const handler = forwardHandler(getSampleDb(), { agentLinkForward: port, steeringDispatcher: prompt.dispatcher });
    const ok = await callPanel(handler, "POST", DELIVER_PATH, {
      body: {
        kind: "to_session", targetSessionUid: "sess_writer", text: "本体旧路径", immediateSend: true,
        requestId: "req-al-self-1", agentLinkGeneration: 4, agentLinkMode: "self",
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe("queued");
    expect(prompt.calls).toHaveLength(1);
    expect(sends).toHaveLength(0);
  });
});

describe("to_peer 多活动候选必须拒绝（明确选择，不猜）", () => {
  it("panel 端口：同一伙伴多个 active/idle 候选 → 409 FORWARD_TARGET_AMBIGUOUS，不投递", async () => {
    const prompt = promptSpy();
    const engine = fakeEngine({
      listSessionsByBot: () => okResult([
        { sessionUid: "sess_writer", sessionId: "host-a", status: "active" },
        { sessionUid: "sess_other", sessionId: "host-b", status: "active" },
      ]),
    });
    const handler = createPanelRequestHandler({
      prefix: DEFAULT_PANEL_API_PREFIX,
      engine,
      ctx: {} as never,
      outbox: new EffectsOutbox(),
      controlDb: getSampleDb(),
      steeringDispatcher: prompt.dispatcher,
    } as never);
    const res = await callPanel(handler, "POST", DELIVER_PATH, {
      body: { kind: "to_peer", targetBotId: "bot_paper", text: "高风险投递", sourceLabel: "来源", requestId: "req-al-peer-amb-1" },
    });
    expect(res.status).toBe(409);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("FORWARD_TARGET_AMBIGUOUS");
    expect(prompt.calls).toHaveLength(0);
  });

  it("服务层：普通真实 BOT 在 sf_sessions 有两个可用会话 → FORWARD_TARGET_AMBIGUOUS，端口零调用", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-agent-link-fwd-"));
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanups.push(() => storage.close());
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    ensureMigrations(storage.controlDb, "control");
    ensureMigrations(storage.memoryDb, "memory");
    const engine = new SuperfishEngine(storage);
    const project = engine.createProject({ key: "amb-proj", name: "歧义项目", type: "code" }, "owner");
    expect(project.ok).toBe(true);
    const bot = engine.createBot({ name: "多会话伙伴", kind: "agent" }, "owner");
    expect(bot.ok).toBe(true);
    const projectId = project.ok ? project.data.projectId : null;
    const botId = bot.ok ? bot.data.botId : "";
    for (const [idx, status] of [["1", "active"], ["2", "active"]] as const) {
      const sess = engine.upsertSession({
        host: "dsh", sessionId: `amb-host-${idx}`, botId, projectId, status, title: `歧义会话${idx}`, skipAutoMatch: true,
      });
      expect(sess.ok).toBe(true);
    }
    const portCalls: unknown[] = [];
    const svc = new ForwardService({
      db: storage.controlDb,
      deliverPort: async (input) => { portCalls.push(input); return { ok: true, status: "delivered" }; },
    });
    const receipt = await svc.deliverAsync({
      kind: "to_peer", targetBotId: botId, text: "不能猜目标", sourceLabel: "来源", requestId: "req-al-peer-amb-2",
    });
    expect(receipt.status).toBe("failed");
    expect(receipt.error).toBe("FORWARD_TARGET_AMBIGUOUS");
    expect(portCalls).toHaveLength(0);
  });
});

// ─────────────────────────── Dialog tests ───────────────────────────

const DIALOG_ROWS = [
  { sessionId: "sess-src", sessionUid: "uid-src", host: "dsh", title: "当前会话", status: "active", lastSeenAt: "2026-12-28T11:00:00.000Z" },
  {
    sessionId: "sess-direct", sessionUid: "uid-direct", host: "dsh", title: "DSH 会话标题", botName: "伙伴", status: "active",
    lastSeenAt: "2026-12-28T10:00:00.000Z",
    agentLink: {
      app: "chatgpt", mode: "direct", generation: 3, title: "外部真实目标会话", deviceId: "local",
      profileId: "C:/secret/profile", workspace: "D:/secret/ws", account: "raw@account", body: "机密正文", nativeId: "native-x",
    },
  },
  {
    sessionId: "sess-cmd", sessionUid: "uid-cmd", host: "dsh", title: "指挥会话", status: "idle",
    lastSeenAt: "2026-12-28T09:00:00.000Z",
    agentLink: { app: "codex", mode: "command", generation: 4, title: "Codex 目标", deviceId: "dev-2" },
  },
  { sessionId: "sess-plain", sessionUid: "uid-plain", host: "dsh", title: "旧会话", status: "idle", lastSeenAt: "2026-12-28T08:00:00.000Z" },
];

interface DialogFetchOptions {
  readonly rows?: readonly unknown[];
  readonly respond: (
    body: Record<string, unknown>,
    index: number,
  ) => { readonly status?: number; readonly payload: unknown } | Promise<{ readonly status?: number; readonly payload: unknown }>;
}

function installDialogFetch(opts: DialogFetchOptions) {
  const deliverBodies: Array<Record<string, unknown>> = [];
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    const make = (status: number, payload: unknown): Response => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    }) as unknown as Response;
    if (url.includes("/sessions")) return make(200, { ok: true, data: opts.rows ?? DIALOG_ROWS });
    if (url.includes("/w24-forward/deliver")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      deliverBodies.push(body);
      const reply = await opts.respond(body, deliverBodies.length - 1);
      return make(reply.status ?? 200, reply.payload);
    }
    return make(404, { ok: false, error: { code: "NOT_FOUND", message: "not found" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, deliverBodies, calls };
}

async function waitForDialogReady(): Promise<void> {
  await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBeGreaterThan(0));
}

/** Explicitly pick a target session row (the dialog never preselects someone else's session). */
function pickForwardTarget(uid?: string): void {
  const selector = uid
    ? `[data-testid="session-forward-item"][data-session-uid="${uid}"]`
    : '[data-testid="session-forward-item"]';
  const item = document.querySelector(selector) as HTMLButtonElement | null;
  expect(item).toBeTruthy();
  fireEvent.click(item!);
}

describe("SessionForwardDialog — 显示实际目标/模式/代次并按真实 uid 选择", () => {
  it("下拉项与信息框显示实际绑定目标、模式、代次且不泄露路径/账户/正文；选择/请求使用真实 sessionUid", async () => {
    const selectedText = "  选中原文  ";
    installDialogFetch({ respond: () => ({ payload: { ok: true, data: { status: "completed" } } }) });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText, sourceLabel: "当前会话选段", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();

    // 默认不预选任何目标：触发框为占位提示、两个发送按钮禁用、无绑定信息框。
    const trigger = screen.getByTestId("session-forward-trigger");
    expect(trigger.textContent).toContain("请选择目标会话");
    expect(trigger.getAttribute("data-session-uid")).toBeNull();
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId("session-forward-agent-link")).toBeNull();

    // 显式选择首个 active：direct 绑定会话；触发框显示模式，data-session-uid 是真实 uid
    pickForwardTarget("uid-direct");
    expect(trigger.textContent).toContain("DSH 会话标题");
    expect(trigger.textContent).toContain("直传");
    expect(trigger.getAttribute("data-session-uid")).toBe("uid-direct");

    const option = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-direct"]') as HTMLElement;
    expect(option).toBeTruthy();
    expect(option.textContent).toContain("直传");
    expect(option.textContent).toContain("ChatGPT");
    expect(option.textContent).toContain("外部真实目标会话");
    expect(option.getAttribute("data-agent-link-mode")).toBe("direct");

    const info = screen.getByTestId("session-forward-agent-link");
    expect(info.textContent).toContain("直传");
    expect(info.textContent).toContain("ChatGPT");
    expect(info.textContent).toContain("外部真实目标会话");
    expect(info.textContent).toContain("第 3 代");
    expect(info.textContent).toContain("不添加来源");
    expect(document.body.textContent ?? "").not.toMatch(/C:\/secret|D:\/secret|raw@account|机密正文|native-x/);

    // 另选指挥绑定会话：信息框显示指挥/Codex/第4代
    const cmd = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-cmd"]') as HTMLButtonElement;
    fireEvent.click(cmd);
    expect(trigger.getAttribute("data-session-uid")).toBe("uid-cmd");
    expect(trigger.textContent).toContain("指挥");
    expect(screen.getByTestId("session-forward-agent-link").textContent).toContain("Codex");
    expect(screen.getByTestId("session-forward-agent-link").textContent).toContain("第 4 代");

    // 未绑定会话不显示绑定信息框
    const plain = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-plain"]') as HTMLButtonElement;
    fireEvent.click(plain);
    expect(trigger.textContent).toContain("旧会话");
    expect(screen.queryByTestId("session-forward-agent-link")).toBeNull();
  });

  it("两个会话共享同一 sessionId 时仍按真实 sessionUid 区分并发送到所选 uid", async () => {
    const rows = [
      { sessionId: "dup-id", sessionUid: "uid-a", host: "dsh", title: "甲", status: "active", lastSeenAt: "2026-12-28T10:00:00Z" },
      { sessionId: "dup-id", sessionUid: "uid-b", host: "dsh", title: "乙", status: "idle", lastSeenAt: "2026-12-28T09:00:00Z" },
    ];
    const { deliverBodies } = installDialogFetch({ rows, respond: () => ({ payload: { ok: true, data: { status: "queued" } } }) });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "共享 id 原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    const second = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-b"]') as HTMLButtonElement;
    fireEvent.click(second);
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(deliverBodies).toHaveLength(1));
    expect(deliverBodies[0]!.targetSessionUid).toBe("uid-b");
    expect(deliverBodies[0]!.targetSessionUid).not.toBe("dup-id");
  });
});

describe("SessionForwardDialog — direct 逐字穿透、成功文案与防双发", () => {
  it("直传只发选区逐字原文+用户明确输入的附言：无来源/不裁剪/无 note 字段；completed 后保持弹窗并锁按钮", async () => {
    const selectedText = "  首部空格保留\n第二行 emoji 😀  \n\n";
    const noteValue = "  请补充说明  ";
    const { deliverBodies } = installDialogFetch({
      respond: () => ({ payload: { ok: true, data: { status: "completed", requestId: "x" } } }),
    });
    const onClose = vi.fn();
    const onDone = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true, selectedText, sourceLabel: "当前会话选段", currentHostSessionId: "sess-src", onClose, onDone,
    }));
    await waitForDialogReady();
    pickForwardTarget();
    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: noteValue } });
    fireEvent.click(screen.getByTestId("session-forward-send"));

    await waitFor(() => expect(screen.getByTestId("session-forward-success").textContent).toContain("目标已确认处理完成"));
    expect(deliverBodies).toHaveLength(1);
    const body = deliverBodies[0]!;
    expect(body.kind).toBe("to_session");
    expect(body.targetSessionUid).toBe("uid-direct");
    expect(body.immediateSend).toBe(true);
    expect(body.agentLinkGeneration).toBe(3);
    expect(body.agentLinkMode).toBe("direct");
    expect(typeof body.requestId).toBe("string");
    expect(String(body.requestId).startsWith("fwd_")).toBe(true);
    expect(body.text).toBe(`${selectedText}\n\n${noteValue}`);
    expect(body.text).not.toContain("转发自");
    expect(body.text).not.toContain("当前会话选段");
    expect("sourceLabel" in body).toBe(false);
    expect("note" in body).toBe(false);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    screen.getByTestId("session-forward-send").click();
    expect(deliverBodies).toHaveLength(1);
  });

  it("accepted 文案为「已接收、尚未确认处理完成」，不写成功/已读，按钮锁定不再发送", async () => {
    const { deliverBodies } = installDialogFetch({
      respond: () => ({ payload: { ok: true, data: { status: "accepted" } } }),
    });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "accepted 原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    pickForwardTarget();
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(screen.getByTestId("session-forward-accepted")).toBeTruthy());
    const accepted = screen.getByTestId("session-forward-accepted").textContent ?? "";
    expect(accepted).toContain("目标已接收本次发送");
    expect(accepted).toContain("尚未确认处理完成");
    expect(accepted).not.toMatch(/成功|已读/);
    // accepted 用中性提示，不放进成功框
    expect(screen.queryByTestId("session-forward-success")).toBeNull();
    expect(screen.queryByTestId("session-forward-uncertain")).toBeNull();
    expect(deliverBodies).toHaveLength(1);
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("session-forward-send"));
    expect(deliverBodies).toHaveLength(1);
  });

  it("uncertain 状态：显示未确认提示、不假报成功、按钮锁定不可静默重投（只发一次）", async () => {
    const { deliverBodies } = installDialogFetch({
      respond: () => ({ payload: { ok: true, data: { status: "uncertain", message: "直传结果无法确认，未自动重发" } } }),
    });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "uncertain 状态原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    pickForwardTarget();
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(screen.getByTestId("session-forward-uncertain")).toBeTruthy());
    const text = screen.getByTestId("session-forward-uncertain").textContent ?? "";
    expect(text).toContain("无法确认");
    expect(text).toContain("未自动重发");
    expect(text).toContain("未自动重试");
    expect(screen.queryByTestId("session-forward-success")).toBeNull();
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    expect(deliverBodies).toHaveLength(1);
    fireEvent.click(screen.getByTestId("session-forward-send"));
    expect(deliverBodies).toHaveLength(1);
  });

  it("uncertain 锁不被切换目标绕过：切走再切回仍锁定、提示仍在且没有新提交", async () => {
    const rows = [
      { sessionId: "sess-src", sessionUid: "uid-src", host: "dsh", title: "当前会话", status: "active", lastSeenAt: "2026-12-28T11:00:00.000Z" },
      {
        sessionId: "sess-a", sessionUid: "uid-a", host: "dsh", title: "直传目标甲", status: "active", lastSeenAt: "2026-12-28T10:00:00.000Z",
        agentLink: { app: "chatgpt", mode: "direct", generation: 3, title: "外部目标甲", deviceId: "local" },
      },
      {
        sessionId: "sess-b", sessionUid: "uid-b", host: "dsh", title: "直传目标乙", status: "idle", lastSeenAt: "2026-12-28T09:00:00.000Z",
        agentLink: { app: "chatgpt", mode: "direct", generation: 5, title: "外部目标乙", deviceId: "local" },
      },
    ];
    const { deliverBodies } = installDialogFetch({
      rows,
      respond: () => ({ payload: { ok: true, data: { status: "uncertain", message: "直传结果无法确认，未自动重发" } } }),
    });
    const view = render(createElement(SessionForwardDialog, {
      open: true, selectedText: "uncertain 切换目标原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    pickForwardTarget("uid-a");
    const trigger = () => screen.getByTestId("session-forward-trigger");
    const sendBtn = () => screen.getByTestId("session-forward-send") as HTMLButtonElement;
    const draftBtn = () => screen.getByTestId("session-forward-draft") as HTMLButtonElement;
    const uncertainText = () => screen.getByTestId("session-forward-uncertain").textContent ?? "";

    // 显式选择目标会话 A 并发送一次 → 进入 uncertain 锁定态。
    expect(trigger().getAttribute("data-session-uid")).toBe("uid-a");
    fireEvent.click(sendBtn());
    await waitFor(() => expect(screen.getByTestId("session-forward-uncertain")).toBeTruthy());
    const lockedText = uncertainText();
    expect(lockedText).toContain("无法确认");
    expect(lockedText).toContain("未自动重发");
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);
    expect(deliverBodies).toHaveLength(1);

    // 切到另一个直传目标会话 B：锁定与未确认提示仍在，按钮不可点。
    fireEvent.click(trigger());
    const optionB = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-b"]') as HTMLButtonElement;
    expect(optionB).toBeTruthy();
    fireEvent.click(optionB);
    expect(trigger().getAttribute("data-session-uid")).toBe("uid-b");
    expect(uncertainText()).toBe(lockedText);
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);

    // 切回原目标会话 A：仍保持锁定与提示，且没有新的直传提交。
    fireEvent.click(trigger());
    const optionA = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-a"]') as HTMLButtonElement;
    expect(optionA).toBeTruthy();
    fireEvent.click(optionA);
    expect(trigger().getAttribute("data-session-uid")).toBe("uid-a");
    expect(uncertainText()).toBe(lockedText);
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);
    fireEvent.click(sendBtn());
    expect(deliverBodies).toHaveLength(1);

    // 清空选择后再选回原目标：同样不能把锁定与提示抹掉。
    fireEvent.click(screen.getByTestId("session-forward-clear"));
    expect(screen.queryByTestId("session-forward-uncertain")).toBeTruthy();
    expect(uncertainText()).toBe(lockedText);
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);
    fireEvent.click(trigger());
    const optionAAgain = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-a"]') as HTMLButtonElement;
    expect(optionAAgain).toBeTruthy();
    fireEvent.click(optionAAgain);
    expect(trigger().getAttribute("data-session-uid")).toBe("uid-a");
    expect(uncertainText()).toBe(lockedText);
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);
    fireEvent.click(sendBtn());
    expect(deliverBodies).toHaveLength(1);

    // 原有语义保留：只有换一段新的转发内容（selectedText 变化）才解除旧的未确认锁。
    view.rerender(createElement(SessionForwardDialog, {
      open: true, selectedText: "另一段转发原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitFor(() => expect(screen.queryByTestId("session-forward-uncertain")).toBeNull());
    expect(sendBtn().disabled).toBe(false);
  });

  it("断线（fetch 抛错）：直传显示未确认并锁按钮；重开弹窗同内容同目标复用同一 requestId（服务端可去重，不换 id 双发）", async () => {
    const selectedText = "断线重开同一原文\n";
    const noteValue = "  同一附言  ";
    const { deliverBodies } = installDialogFetch({ respond: () => { throw new Error("network down"); } });
    const renderDialog = () => render(createElement(SessionForwardDialog, {
      open: true, selectedText, sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    const first = renderDialog();
    await waitForDialogReady();
    pickForwardTarget("uid-direct");
    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: noteValue } });
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(screen.getByTestId("session-forward-uncertain")).toBeTruthy());
    const uncertainText = screen.getByTestId("session-forward-uncertain").textContent ?? "";
    expect(uncertainText).toContain("无法确认");
    expect(uncertainText).toContain("未自动重试");
    expect(screen.queryByTestId("session-forward-success")).toBeNull();
    expect(screen.queryByTestId("session-forward-error")).toBeNull();
    expect(deliverBodies).toHaveLength(1);
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("session-forward-send"));
    expect(deliverBodies).toHaveLength(1);
    const firstRequestId = String(deliverBodies[0]!.requestId);

    // 重开弹窗（同选区同附言）：仍是同一次未决直传，复用同一 requestId 交给服务端去重
    first.unmount();
    renderDialog();
    await waitForDialogReady();
    pickForwardTarget("uid-direct");
    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: noteValue } });
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(deliverBodies).toHaveLength(2));
    expect(String(deliverBodies[1]!.requestId)).toBe(firstRequestId);
    await waitFor(() => expect(screen.getByTestId("session-forward-uncertain")).toBeTruthy());
  });

  it("服务端明确拒绝（409 换绑/旧代次）：显示错误、不假报成功、允许重新操作且下一次用新 requestId", async () => {
    const { deliverBodies } = installDialogFetch({
      respond: () => ({
        status: 409,
        payload: { ok: false, data: null, error: { code: "AGENT_LINK_GENERATION_MISMATCH", message: "目标绑定已更新或已换绑，未发送，请重新确认" } },
      }),
    });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "换绑拒绝原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    pickForwardTarget("uid-direct");
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(screen.getByTestId("session-forward-error").textContent).toContain("目标绑定已更新或已换绑"));
    expect(screen.getByRole("alert").textContent).toContain("未发送");
    expect(screen.queryByTestId("session-forward-success")).toBeNull();
    expect(screen.queryByTestId("session-forward-uncertain")).toBeNull();
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(false);
    expect(deliverBodies).toHaveLength(1);

    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(deliverBodies).toHaveLength(2));
    expect(deliverBodies[0]!.requestId).not.toBe(deliverBodies[1]!.requestId);
  });

  it("额度耗尽（rejected → 502 quota-exceeded）：显示「额度已用尽」标签与不自动重发说明，不假报成功、不自动重试", async () => {
    const { deliverBodies } = installDialogFetch({
      respond: () => ({
        status: 502,
        payload: { ok: false, data: null, error: { code: "quota-exceeded", message: "投递未完成" } },
      }),
    });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "额度耗尽原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    pickForwardTarget("uid-direct");
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(screen.getByTestId("session-forward-error")).toBeTruthy());
    const errorBox = screen.getByTestId("session-forward-error");
    expect(errorBox.textContent).toContain("额度已用尽");
    expect(errorBox.textContent).toContain("目标应用额度已用尽，请等额度重置后再试；系统不会自动重发或改投。");
    expect(errorBox.textContent).not.toContain("投递未完成");
    expect(errorBox.getAttribute("data-tone")).toBe("danger");
    const label = screen.getByTestId("session-forward-quota-label");
    expect(label.textContent).toBe("额度已用尽");
    expect(label.getAttribute("data-tone")).toBe("danger");
    expect(Number.parseFloat((label as HTMLElement).style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(screen.queryByTestId("session-forward-success")).toBeNull();
    expect(screen.queryByTestId("session-forward-uncertain")).toBeNull();
    expect(deliverBodies).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(deliverBodies).toHaveLength(1);
  });

  it("额度耗尽（uncertain）：保持未确认锁定、显示额度标签与说明，不自动重试（只发 1 次）", async () => {
    const { deliverBodies } = installDialogFetch({
      respond: () => ({
        payload: { ok: true, data: { status: "uncertain", error: "quota-exceeded", message: quotaExceededMessage("forward") } },
      }),
    });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "额度未知原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    pickForwardTarget("uid-direct");
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(screen.getByTestId("session-forward-uncertain")).toBeTruthy());
    const box = screen.getByTestId("session-forward-uncertain");
    expect(box.textContent).toContain("额度已用尽");
    expect(box.textContent).toContain("目标应用额度已用尽，请等额度重置后再试；系统不会自动重发或改投。");
    expect(screen.getByTestId("session-forward-uncertain-quota-label").textContent).toBe("额度已用尽");
    expect(box.getAttribute("data-tone")).toBe("danger");
    expect(screen.queryByTestId("session-forward-success")).toBeNull();
    expect(screen.queryByTestId("session-forward-error")).toBeNull();
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    expect(deliverBodies).toHaveLength(1);
    fireEvent.click(screen.getByTestId("session-forward-send"));
    expect(deliverBodies).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(deliverBodies).toHaveLength(1);
  });

  it("直传弹窗「发送到对话框」仍只走草稿 writer（旧草稿文本同源），不调用 /w24-forward/deliver", async () => {
    const selectedText = "草稿原文\n";
    const noteValue = "  草稿附言  ";
    const { deliverBodies } = installDialogFetch({ respond: () => ({ payload: { ok: true, data: { status: "completed" } } }) });
    const writer = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "已放入草稿" }));
    const onClose = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true, selectedText, sourceLabel: "当前会话选段", currentHostSessionId: "sess-src",
      hostDraftWriter: writer, onClose,
    }));
    await waitForDialogReady();
    pickForwardTarget("uid-direct");
    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: noteValue } });
    fireEvent.click(screen.getByTestId("session-forward-draft"));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    expect(writer.mock.calls[0]![0]).toBe("sess-direct"); // 草稿写入仍用宿主 sessionId
    expect(writer.mock.calls[0]![1]).toBe(buildSessionForwardDraftText({ text: selectedText, sourceLabel: "当前会话选段", note: noteValue }));
    expect(deliverBodies).toHaveLength(0);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe("SessionForwardDialog — command / 未绑定旧负载语义保留", () => {
  it("command 模式：原草稿文本+来源+trim 后的 note，并附绑定代次与模式；queued 回执按旧语义显示", async () => {
    const selectedText = "  指挥模式原文  ";
    const noteValue = "  说明文字  ";
    const { deliverBodies } = installDialogFetch({
      respond: () => ({ payload: { ok: true, data: { status: "queued" } } }),
    });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText, sourceLabel: "当前会话选段", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    const cmd = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-cmd"]') as HTMLButtonElement;
    fireEvent.click(cmd);
    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: noteValue } });
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(screen.getByTestId("session-forward-success").textContent).toContain("已发送到目标会话"));
    const body = deliverBodies[0]!;
    expect(body.targetSessionUid).toBe("uid-cmd");
    expect(body.text).toBe(buildSessionForwardDraftText({ text: selectedText, sourceLabel: "当前会话选段", note: noteValue }));
    expect(body.note).toBe("说明文字");
    expect(body.sourceLabel).toBe("当前会话选段");
    expect(body.agentLinkGeneration).toBe(4);
    expect(body.agentLinkMode).toBe("command");
    expect(body.immediateSend).toBe(true);
  });

  it("未绑定会话：负载不含任何 agentLink 字段，保持旧版来源/附言/草稿文本语义", async () => {
    const selectedText = "  未绑定原文  ";
    const noteValue = "  旧附言  ";
    const { deliverBodies } = installDialogFetch({
      respond: () => ({ payload: { ok: true, data: { status: "delivered" } } }),
    });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText, sourceLabel: "当前会话选段", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    const plain = document.querySelector('[data-testid="session-forward-item"][data-session-uid="uid-plain"]') as HTMLButtonElement;
    fireEvent.click(plain);
    expect(screen.queryByTestId("session-forward-agent-link")).toBeNull();
    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: noteValue } });
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(screen.getByTestId("session-forward-success").textContent).toContain("已发送到目标会话"));
    const body = deliverBodies[0]!;
    expect(body.targetSessionUid).toBe("uid-plain");
    expect("agentLinkGeneration" in body).toBe(false);
    expect("agentLinkMode" in body).toBe(false);
    expect(body.text).toBe(buildSessionForwardDraftText({ text: selectedText, sourceLabel: "当前会话选段", note: noteValue }));
    expect(body.note).toBe("旧附言");
    expect(body.sourceLabel).toBe("当前会话选段");
  });

  it("弹窗内所有新增可读文字字号 >=15px，且不新增第三个底部按钮", async () => {
    installDialogFetch({ respond: () => ({ payload: { ok: true, data: { status: "completed" } } }) });
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "字号检查原文", sourceLabel: "来源", currentHostSessionId: "sess-src", onClose: vi.fn(),
    }));
    await waitForDialogReady();
    pickForwardTarget("uid-direct");
    const info = screen.getByTestId("session-forward-agent-link");
    for (const el of [info, ...Array.from(info.querySelectorAll("*"))]) {
      const size = (el as HTMLElement).style.fontSize;
      if (size) expect(Number.parseFloat(size)).toBeGreaterThanOrEqual(15);
    }
    const foot = document.querySelector(".sf-dialog-foot") as HTMLElement;
    expect(Array.from(foot.querySelectorAll("button")).map((b) => (b.textContent ?? "").trim())).toEqual(["直接发送", "发送到对话框"]);
  });
});
