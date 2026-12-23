import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

type Listener = (...args: unknown[]) => unknown;

/** 最小 Fake Host：只记录真实中间件注册；emitGlobal 只触发 adapter 的 global 监听，避免驱动无关运行时副作用。 */
function createFakeHostContext() {
  const handlers = new Map<string, Array<{ listener: Listener; options?: unknown }>>();
  const logs: unknown[][] = [];
  const ctx = {
    on(event: string, listener: Listener, options?: unknown): () => void {
      const list = handlers.get(event) ?? [];
      const entry = { listener, options };
      // Cordis `prepend` unshifts ahead of all existing hooks；普通注册追加在末尾。
      if ((options as { readonly prepend?: unknown } | undefined)?.prepend === true) list.unshift(entry);
      else list.push(entry);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(entry);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get(_name: string): unknown {
      return undefined;
    },
    webServer: { register: () => () => {} },
    logger: {
      info(...args: unknown[]) { logs.push(["info", ...args]); },
      warn(...args: unknown[]) { logs.push(["warn", ...args]); },
      error(...args: unknown[]) { logs.push(["error", ...args]); },
    },
  };
  const emitGlobal = (event: string, ...args: unknown[]): unknown[] => {
    const out: unknown[] = [];
    for (const entry of [...(handlers.get(event) ?? [])]) {
      const options = entry.options as { readonly global?: unknown } | undefined;
      if (options?.global === true) out.push(entry.listener(...args));
    }
    return out;
  };
  /** 忠实模拟 Cordis waterfall：hooks 按数组顺序外层→内层，不调用 next() 即否决后续链（含终端）。 */
  const emitWaterfall = (event: string, request: unknown, terminal: () => unknown): unknown => {
    const snapshot = [...(handlers.get(event) ?? [])];
    let index = 0;
    const next = (): unknown => {
      const entry = snapshot[index];
      index += 1;
      if (!entry) return terminal();
      return entry.listener(request, next);
    };
    return next();
  };
  return { ctx, handlers, logs, emitGlobal, emitWaterfall };
}

describe("真实 Host 接线（applyForTest + Fake ctx）", () => {
  it("Host 创建 tracker、监听 turn/end 与 approval/request，并把 session alert 暴露给认证 snapshot", async () => {
    const previousPresence = process.env.SUPERFISH_DESKTOP_PRESENCE;
    const previousPort = process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
    process.env.SUPERFISH_DESKTOP_PRESENCE = "1";
    process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = "0";
    const dir = mkdtempSync(join(tmpdir(), "sf-host-session-alerts-"));
    const host = createFakeHostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx, {
        dataDir: dir,
        aiWorkerEnabled: false,
        allowUnauthenticatedLocalOwner: false,
        factoryPresetOnBoot: false,
        stationRelayOnBoot: false,
        corpusBackfillOnBoot: false,
      });
      expect(handle.sessionAlerts).toBeDefined();
      expect(handle.desktopPresence).toBeDefined();
      const exporter = handle.desktopPresence!;
      const deadline = Date.now() + 5_000;
      while (!exporter.address && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(exporter.address).not.toBeNull();
      const pairing = JSON.parse(readFileSync(exporter.pairingFile, "utf8")) as { readonly token: string; readonly baseUrl: string };
      const auth = { Authorization: `Bearer ${pairing.token}` };
      const snapshot = async () => {
        const response = await fetch(`${exporter.address!.baseUrl}/v1/snapshot`, { headers: auth });
        expect(response.status).toBe(200);
        return await response.json() as {
          readonly items: readonly { id: string; kind: string; summary: string; sourceRevision: string }[];
        };
      };

      const session = {
        id: "s-host",
        header: { id: "s-host", cwd: "I:\\host-proj", origin: "main", delegationDepth: 0 },
      };
      host.emitGlobal("session/event", session, { type: "session/title", data: { title: "宿主接线标题" } });
      host.emitGlobal("session/event", session, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
      const completed = handle.sessionAlerts.getAlert("turn:s-host:1");
      expect(completed).toMatchObject({ kind: "completed", title: "宿主接线标题", cwd: "[路径已隐藏]" });
      exporter.refresh();
      const firstSnapshot = await snapshot();
      expect(firstSnapshot.items.map((item) => item.id)).toEqual(["session:turn:s-host:1"]);
      const completedItem = firstSnapshot.items[0]!;
      expect(completedItem.kind).toBe("attention");
      expect(completedItem.summary).toBe("会话「宿主接线标题」：本轮任务已完成");

      let release!: (value: "allowed-once") => void;
      const downstream = new Promise<"allowed-once">((resolve) => {
        release = resolve;
      });
      const approvalRequest = {
        agent: { id: "s-host", session },
        toolName: "bash",
        callId: "call-host-approval",
        reason: "执行宿主接线测试",
      };
      const returned = host.emitGlobal("approval/request", approvalRequest, () => downstream);
      expect(returned).toEqual([downstream]);
      const pendingAlert = handle.sessionAlerts.getAlert("pending:s-host:waiting_approval:call-host-approval");
      expect(pendingAlert).toMatchObject({
        kind: "waiting_approval",
        title: "宿主接线标题",
        toolName: "bash",
        reason: "执行宿主接线测试",
      });
      exporter.refresh();
      const pendingSnapshot = await snapshot();
      const pendingItem = pendingSnapshot.items.find(
        (item) => item.id === "session:pending:s-host:waiting_approval:call-host-approval",
      );
      expect(pendingItem).toMatchObject({ kind: "approval" });
      expect(pendingItem?.summary).toContain("bash");
      expect(pendingItem?.summary).toContain("执行宿主接线测试");
      expect(pendingSnapshot.items.some((item) => item.id === completedItem.id)).toBe(true);

      release("allowed-once");
      await downstream;
      await Promise.resolve();
      expect(handle.sessionAlerts.getAlert("pending:s-host:waiting_approval:call-host-approval")?.status).toBe("resolved");
      expect(handle.sessionAlerts.activeItems().map((alert) => alert.id)).toEqual(["turn:s-host:1"]);
      exporter.refresh();
      const finalSnapshot = await snapshot();
      expect(finalSnapshot.items.map((item) => item.id)).toEqual([completedItem.id]);
      expect(finalSnapshot.items[0]?.sourceRevision).toBe(completedItem.sourceRevision);
    } finally {
      try {
        await handle?.disposeAsync();
      } catch {
        /* cleanup best effort */
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* cleanup best effort */
      }
      if (previousPresence === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
      else process.env.SUPERFISH_DESKTOP_PRESENCE = previousPresence;
      if (previousPort === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
      else process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = previousPort;
    }
  }, 30_000);

  it("未启用桌宠时：不挂载告警监听、不产生告警或内存累积", async () => {
    const previousPresence = process.env.SUPERFISH_DESKTOP_PRESENCE;
    const previousPort = process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
    delete process.env.SUPERFISH_DESKTOP_PRESENCE;
    delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
    const dir = mkdtempSync(join(tmpdir(), "sf-host-alerts-off-"));
    const host = createFakeHostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx, {
        dataDir: dir,
        aiWorkerEnabled: false,
        allowUnauthenticatedLocalOwner: false,
        factoryPresetOnBoot: false,
        stationRelayOnBoot: false,
        corpusBackfillOnBoot: false,
      });
      expect(handle.desktopPresence).toBeUndefined();
      expect(handle.sessionAlerts.size).toBe(0);
      // 只有 questionRouter 的 user-questions/request 钩子；没有任何告警监听。
      expect(host.handlers.get("user-questions/request")).toHaveLength(1);
      expect((host.handlers.get("user-questions/request")![0]!.options as { prepend?: boolean }).prepend).toBe(true);
      const globalAlertHooks = (event: string): number => (host.handlers.get(event) ?? []).filter(
        (entry) => (entry.options as { global?: unknown } | undefined)?.global === true,
      ).length;
      expect(globalAlertHooks("session/event")).toBe(0);
      expect(globalAlertHooks("agent/error")).toBe(0);
      expect(globalAlertHooks("approval/request")).toBe(0);
      const session = { id: "s-off", header: { id: "s-off", cwd: "I:\\off", origin: "main", delegationDepth: 0 } };
      expect(host.emitGlobal("session/event", session, {
        type: "turn/end",
        data: { turn: 1, reason: { kind: "completed" } },
      })).toEqual([]);
      let nextCalled = 0;
      const result = await host.emitWaterfall(
        "user-questions/request",
        { agent: { id: "unbound-off" }, questions: [{ id: "q", question: "需要回答吗？" }] },
        async () => {
          nextCalled += 1;
          return { answers: [] };
        },
      );
      expect(nextCalled).toBe(1);
      expect(result).toEqual({ answers: [] });
      expect(handle.sessionAlerts.size).toBe(0);
      expect(handle.sessionAlerts.activeItems()).toHaveLength(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* cleanup best effort */ }
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* cleanup best effort */ }
      if (previousPresence === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
      else process.env.SUPERFISH_DESKTOP_PRESENCE = previousPresence;
      if (previousPort === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
      else process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = previousPort;
    }
  }, 30_000);

  it("桌宠启用时：Leader 静默拦截的 Worker 提问不产生告警；真正放行给人类的提问才产生并可结算", async () => {
    const previousPresence = process.env.SUPERFISH_DESKTOP_PRESENCE;
    const previousPort = process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
    process.env.SUPERFISH_DESKTOP_PRESENCE = "1";
    process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = "0";
    const dir = mkdtempSync(join(tmpdir(), "sf-host-alerts-on-"));
    const host = createFakeHostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx, {
        dataDir: dir,
        aiWorkerEnabled: false,
        allowUnauthenticatedLocalOwner: false,
        factoryPresetOnBoot: false,
        stationRelayOnBoot: false,
        corpusBackfillOnBoot: false,
      });
      expect(handle.desktopPresence).toBeDefined();
      const deadline = Date.now() + 5_000;
      while (!handle.desktopPresence!.address && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(handle.desktopPresence!.address).not.toBeNull();
      const { engine } = handle;
      const leaderBot = engine.createBot({ name: "R01 负责人", whenText: "负责把问题接住" }, "owner").data;
      const workerBot = engine.createBot({ name: "R01 执行者", whenText: "负责执行任务" }, "owner").data;
      const proj = engine.createProject({ name: "R01 告警路由测试", type: "code" }, "owner").data;
      const stream = engine.createStream({ projectKey: proj.key, name: "研发线", actorId: "owner" }).data;
      const workerSess = engine.upsertSession({
        host: "dsh",
        sessionId: "dsh-r01-worker",
        botId: workerBot.botId,
        projectId: proj.projectId,
        streamId: stream.streamId,
        title: "R01 执行会话",
      }).data;
      const leaderSess = engine.upsertSession({
        host: "dsh",
        sessionId: "dsh-r01-leader",
        botId: leaderBot.botId,
        projectId: proj.projectId,
        streamId: stream.streamId,
        title: "R01 负责人会话",
      }).data;
      const assign = engine.assignProjectRole({
        projectKey: proj.key,
        botId: leaderBot.botId,
        role: "leader",
        streamId: stream.streamId,
        sessionTitle: leaderSess.title,
        sessionUid: leaderSess.sessionUid,
        assignedBy: "owner",
      });
      expect(assign.ok).toBe(true);

      // 仍然只有治理路由一个 user-questions/request 钩子；告警插件没有抢挂第二个 prepend。
      expect(host.handlers.get("user-questions/request")).toHaveLength(1);
      const globalAlertHooks = (event: string): number => (host.handlers.get(event) ?? []).filter(
        (entry) => (entry.options as { global?: unknown } | undefined)?.global === true,
      ).length;
      expect(globalAlertHooks("session/event")).toBe(1);
      expect(globalAlertHooks("agent/error")).toBe(1);
      expect(globalAlertHooks("approval/request")).toBe(1);
      expect((host.handlers.get("session/disposed") ?? []).filter(
        (entry) => (entry.options as { global?: boolean } | undefined)?.global === true,
      )).toHaveLength(1);

      let humanNextCalled = 0;
      const workerAsk = host.emitWaterfall(
        "user-questions/request",
        {
          agent: { id: workerSess.sessionId },
          wait: { callId: "call-r01-worker" },
          questions: [{
            id: "q_r01",
            question: "Worker 的提问会不会误报成等待人类回答？",
            options: [{ label: "会" }, { label: "不会" }],
          }],
        },
        async () => {
          humanNextCalled += 1;
          return { answers: [] };
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(humanNextCalled).toBe(0);
      expect(handle.sessionAlerts.size).toBe(0);
      expect(handle.sessionAlerts.activeItems()).toHaveLength(0);

      const tickets = engine.listQuestionTickets({ projectId: proj.projectId, status: "routed_to_leader" }).data;
      expect(tickets).toHaveLength(1);
      const answered = handle.questionRouter.answerTicket({
        ticketId: tickets[0]!.ticketId,
        answers: [{ id: "q_r01", selected: ["不会"] }],
        actorKind: "human",
        actorId: "owner",
      });
      expect(answered.ok).toBe(true);
      const routedResult = await workerAsk as { answers: { id: string; selected: string[] }[] };
      expect(routedResult.answers[0]?.selected).toEqual(["不会"]);
      expect(handle.sessionAlerts.size).toBe(0);

      // 无法路由的会话（passthrough_human）→ 真正调用人类 next() → 才建 waiting_answer 提醒。
      let releaseHuman!: (value: unknown) => void;
      const humanAnswer = new Promise((resolve) => {
        releaseHuman = resolve;
      });
      const humanAsk = host.emitWaterfall(
        "user-questions/request",
        {
          agent: { id: "dsh-r01-unbound" },
          wait: { callId: "call-r01-human" },
          questions: [{ id: "q_human", question: "需要人类拍板的问题？", options: [{ label: "继续" }] }],
        },
        () => {
          humanNextCalled += 1;
          return humanAnswer;
        },
      );
      expect(humanNextCalled).toBe(1);
      const active = handle.sessionAlerts.activeItems();
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({
        kind: "waiting_answer",
        sessionId: "dsh-r01-unbound",
        pendingRef: "call-r01-human",
      });
      // 桌宠启用时的既有会话生命周期提醒仍照常工作。
      host.emitGlobal(
        "session/event",
        { id: "dsh-r01-unbound", header: { id: "dsh-r01-unbound", cwd: "I:\\r01", origin: "main", delegationDepth: 0 } },
        { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
      );
      expect(handle.sessionAlerts.getAlert("turn:dsh-r01-unbound:1")?.kind).toBe("completed");

      releaseHuman({ answers: [{ id: "q_human", selected: ["继续"] }] });
      await humanAsk;
      await Promise.resolve();
      expect(handle.sessionAlerts.getAlert(active[0]!.id)).toMatchObject({ status: "resolved" });
      expect(handle.sessionAlerts.activeItems().map((alert) => alert.id)).toEqual(["turn:dsh-r01-unbound:1"]);

      // disposed 清掉该会话全部提醒（含已解决墓碑）。
      host.emitGlobal("session/disposed", { id: "dsh-r01-unbound" });
      expect(handle.sessionAlerts.size).toBe(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* cleanup best effort */ }
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* cleanup best effort */ }
      if (previousPresence === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
      else process.env.SUPERFISH_DESKTOP_PRESENCE = previousPresence;
      if (previousPort === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
      else process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = previousPort;
    }
  }, 45_000);
});
