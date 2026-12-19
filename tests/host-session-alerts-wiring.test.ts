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
      list.push(entry);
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
  return { ctx, handlers, logs, emitGlobal };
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
      expect(completed).toMatchObject({ kind: "completed", title: "宿主接线标题", cwd: "I:\\host-proj" });
      exporter.refresh();
      const firstSnapshot = await snapshot();
      expect(firstSnapshot.items.map((item) => item.id)).toEqual(["session:turn:s-host:1"]);
      const completedItem = firstSnapshot.items[0]!;
      expect(completedItem.kind).toBe("attention");
      expect(completedItem.summary).toBe("本轮任务已完成");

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
});
