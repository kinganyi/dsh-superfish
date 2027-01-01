// @vitest-environment node
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CodexLinkError,
  createCodexIsolatedLinkDriver,
  discoverCodexInstallation,
  type CodexLinkDriver,
  type CodexLinkTimeouts,
} from "../src/host/adapters/agent-link-codex.ts";
import {
  createFakeCodexFixture,
  createLabSandbox,
  startFixedModelServer,
  type FakeCodexFixture,
  type FakeCodexScenario,
} from "./agent-link-codex-offline.ts";

const LAB_MODEL = "test-fixed";
const FAKE_LAB_URL = "http://127.0.0.1:9/v1";

function scopeFor(fixture: FakeCodexFixture) {
  return {
    app: "codex" as const,
    deviceId: "lab-device",
    profileId: "lab-profile",
    workspace: fixture.sandbox.workspace,
  };
}

function labHome(fixture: FakeCodexFixture) {
  return {
    homeDir: fixture.sandbox.homeDir,
    codexHome: fixture.sandbox.codexHome,
    tempDir: fixture.sandbox.tempDir,
    appDataDir: fixture.sandbox.appDataDir,
    localAppDataDir: fixture.sandbox.localAppDataDir,
  };
}

function makeFakeDriver(fixture: FakeCodexFixture, timeouts?: CodexLinkTimeouts): CodexLinkDriver {
  return createCodexIsolatedLinkDriver({
    forTestOnly: true,
    scope: scopeFor(fixture),
    executable: fixture.executable,
    executableArgsPrefix: fixture.argsPrefix,
    labHome: labHome(fixture),
    lab: { provider: "lab", model: LAB_MODEL, baseUrl: FAKE_LAB_URL },
    timeouts,
  });
}

async function withFake(
  scenario: FakeCodexScenario,
  body: (fixture: FakeCodexFixture, driver: CodexLinkDriver) => Promise<void>,
  timeouts?: CodexLinkTimeouts,
): Promise<void> {
  const fixture = createFakeCodexFixture(scenario);
  let driver: CodexLinkDriver | undefined;
  try {
    driver = makeFakeDriver(fixture, timeouts);
    await body(fixture, driver);
  } finally {
    try {
      await driver?.close?.();
    } finally {
      fixture.cleanup();
    }
  }
}

async function targetOf(driver: CodexLinkDriver, title = "目标会话", requestId = "create-1") {
  return driver.create({ title, requestId });
}

function snapshotTree(root: string, relative = ""): string[] {
  const out: string[] = [];
  const entries = readdirSync(join(root, relative), { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(`${next}/`);
      out.push(...snapshotTree(root, next));
    } else if (entry.isFile()) {
      out.push(`${next}:${readFileSync(join(root, next)).toString("base64")}`);
    }
  }
  return out;
}

describe("Codex link driver — official app-server offline real process", () => {
  it(
    "creates, sends, restarts, resumes and reads back two turns with exact text/title/context",
    async () => {
      const sandbox = createLabSandbox("sf-agent-link-codex-real-");
      writeFileSync(join(sandbox.workspace, "sentinel.txt"), "不得改写 🙂\n", "utf8");
      const workspaceBefore = snapshotTree(sandbox.workspace);
      expect(workspaceBefore.length).toBe(1);
      const userText1 = "  sf_real_1  甲\n`code` 🙂\n  ";
      const userText2 = "sf_real_2  乙\n第二行  鱼类 🐟";
      const reply1 = "固定回复 1  甲\n`reply` 🙂";
      const reply2 = "固定回复 2  乙\n`done` 🐟";
      const fixed = await startFixedModelServer([
        { userText: userText1, reply: reply1 },
        { userText: userText2, reply: reply2 },
      ]);
      const discovery = discoverCodexInstallation();
      expect(discovery.installed).toBe(true);
      expect(discovery.executable).toBeTruthy();
      expect(discovery.version).toMatch(/^\d/);
      expect(discovery.detail).toContain("侧栏未验证");
      let driver1: CodexLinkDriver | undefined;
      let driver2: CodexLinkDriver | undefined;
      try {
        const baseOptions = {
          forTestOnly: true as const,
          scope: {
            app: "codex" as const,
            deviceId: "lab-device",
            profileId: "lab-profile",
            workspace: sandbox.workspace,
          },
          executable: discovery.executable!,
          labHome: {
            homeDir: sandbox.homeDir,
            codexHome: sandbox.codexHome,
            tempDir: sandbox.tempDir,
            appDataDir: sandbox.appDataDir,
            localAppDataDir: sandbox.localAppDataDir,
          },
          lab: { provider: "lab" as const, model: LAB_MODEL, baseUrl: fixed.baseUrl },
          timeouts: { requestMs: 15_000, completionMs: 20_000, closeMs: 2_500 },
        };
        driver1 = createCodexIsolatedLinkDriver(baseOptions);
        await driver1.ready();
        expect(driver1.identity).not.toBeNull();
        expect(driver1.identity?.codexHome).toBe(sandbox.codexHome);
        expect(driver1.identity?.workspace).toBe(sandbox.workspace);
        expect(driver1.identity?.accountPresent).toBe(false);
        expect(driver1.capabilities.tiers).toMatchObject({
          sidebar: "unknown",
          background: "available",
          task: "available",
          connector: "unsupported",
        });
        expect(driver1.capabilities.context).toBe(true);
        expect(driver1.capabilities.observe).toBe(true);
        const empty = await driver1.list("");
        expect(empty).toEqual({ targets: [], complete: true });
        const title = "原生标题 1 🙂";
        const target = await driver1.create({ title, requestId: "create-real-1" });
        expect(target.app).toBe("codex");
        expect(target.workspace).toBe(sandbox.workspace);
        expect(target.title).toBe(title);
        expect(target.nativeId.length).toBeGreaterThan(0);
        const sent1 = await driver1.send({
          target,
          requestId: "send-real-1",
          text: userText1,
          history: [],
          notes: [],
        });
        expect(sent1.status).toBe("completed");
        expect(sent1.reply).toBe(reply1);
        const observed1 = await driver1.observe!(target.nativeId);
        expect(observed1.map((turn) => [turn.role, turn.text])).toEqual([
          ["user", userText1],
          ["assistant", reply1],
        ]);
        const fingerprint = driver1.identity!.fingerprint;
        await driver1.close();
        driver1 = undefined;

        // A fresh app-server process, same CODEX_HOME/workspace and saved identity fingerprint.
        driver2 = createCodexIsolatedLinkDriver({ ...baseOptions, expectedFingerprint: fingerprint });
        await driver2.ready();
        expect(driver2.identity?.fingerprint).toBe(fingerprint);
        const listed = await driver2.list("原生标题");
        expect(listed.complete).toBe(true);
        expect(listed.targets).toHaveLength(1);
        expect(listed.targets[0].nativeId).toBe(target.nativeId);
        expect(listed.targets[0].title).toBe(title);
        const checked = await driver2.inspect(target.nativeId);
        expect(checked.status).toBe("ready");
        if (checked.status === "ready") {
          expect(checked.target.nativeId).toBe(target.nativeId);
          expect(checked.target.title).toBe(title);
        }
        // The old requestId is found in native history (clientUserMessageId ->
        // userMessage.clientId) after restart and is not delivered a second time.
        const crossRestartRetry = await driver2.send({
          target,
          requestId: "send-real-1",
          text: userText1,
          history: [],
          notes: [],
        });
        expect(crossRestartRetry).toEqual(sent1);
        expect(fixed.requests.length).toBe(1);
        const note = "独立上下文备注  乙 🙂";
        const sent2 = await driver2.send({
          target,
          requestId: "send-real-2",
          text: userText2,
          history: observed1,
          notes: [note],
        });
        expect(sent2.status).toBe("completed");
        expect(sent2.reply).toBe(reply2);
        const observed2 = await driver2.observe!(target.nativeId);
        expect(observed2.map((turn) => [turn.role, turn.text])).toEqual([
          ["user", userText1],
          ["assistant", reply1],
          ["user", userText2],
          ["assistant", reply2],
        ]);
        expect(fixed.requests.length).toBe(2);
        const firstRequest = fixed.requests[0];
        expect(firstRequest.lastUserText).toBe(userText1);
        expect(firstRequest.contextValues).toEqual([]);
        expect(
          firstRequest.body.input.some(
            (item: any) =>
              item?.role === "user" &&
              Array.isArray(item.content) &&
              item.content.some((part: any) => part?.type === "input_text" && part.text === userText1),
          ),
        ).toBe(true);
        const secondRequest = fixed.requests[1];
        expect(secondRequest.lastUserText).toBe(userText2);
        expect(
          secondRequest.body.input.some(
            (item: any) =>
              item?.role === "user" &&
              Array.isArray(item.content) &&
              item.content.some((part: any) => part?.type === "input_text" && part.text === userText2),
          ),
        ).toBe(true);
        // History/notes were carried by official additionalContext as separate
        // function_call_output entries, not concatenated into the user message.
        expect(secondRequest.contextNames).toContain("sf_history_0");
        expect(secondRequest.contextNames).toContain("sf_history_1");
        expect(secondRequest.contextNames).toContain("sf_note_0");
        expect(secondRequest.contextValues).toContain(`USER:\n${userText1}`);
        expect(secondRequest.contextValues).toContain(`ASSISTANT:\n${reply1}`);
        expect(secondRequest.contextValues).toContain(note);
        const userItem = secondRequest.body.input.find(
          (item: any) =>
            item?.role === "user" &&
            Array.isArray(item.content) &&
            item.content.some((part: any) => part?.type === "input_text" && part.text === userText2),
        );
        expect(userItem.content).toEqual([{ type: "input_text", text: userText2 }]);
        expect(JSON.stringify(userItem)).not.toContain(note);
        await driver2.close();
        driver2 = undefined;
        expect(snapshotTree(sandbox.workspace)).toEqual(workspaceBefore);
      } finally {
        try {
          await driver1?.close?.();
        } catch {
          // ignore
        }
        try {
          await driver2?.close?.();
        } catch {
          // ignore
        }
        try {
          await fixed.close();
        } finally {
          sandbox.cleanup();
        }
      }
    },
    120_000,
  );
});

describe("Codex link driver — discovery and isolated boundary", () => {
  it("discovers the trusted official executable and never claims the desktop sidebar", () => {
    const discovery = discoverCodexInstallation();
    expect(discovery.app).toBe("codex");
    expect(discovery.installed).toBe(true);
    expect(discovery.executable).toBeTruthy();
    expect(discovery.version).toMatch(/^\d/);
    expect(discovery.detail).toContain("侧栏未验证");
    expect(discovery.dataDir).toBeTruthy();
    if (process.platform === "win32") {
      const executable = discovery.executable!.toLowerCase();
      expect(executable).toContain("\\windowsapps\\openai.codex_");
      expect(executable).toMatch(/\\app\\resources\\codex\.exe$/);
    }
  });

  it("rejects lab options without the explicit test-only marker or with a non-loopback endpoint", () => {
    const fixture = createFakeCodexFixture("basic");
    try {
      expect(() =>
        createCodexIsolatedLinkDriver({
          forTestOnly: false,
          scope: scopeFor(fixture),
          executable: fixture.executable,
          executableArgsPrefix: fixture.argsPrefix,
          labHome: labHome(fixture),
          lab: { provider: "lab", model: LAB_MODEL, baseUrl: FAKE_LAB_URL },
        } as any),
      ).toThrow(CodexLinkError);
      expect(() =>
        createCodexIsolatedLinkDriver({
          forTestOnly: true,
          scope: scopeFor(fixture),
          executable: fixture.executable,
          executableArgsPrefix: fixture.argsPrefix,
          labHome: labHome(fixture),
          lab: { provider: "lab", model: LAB_MODEL, baseUrl: "http://192.168.1.9:9/v1" },
        } as any),
      ).toThrow(CodexLinkError);
      expect(() =>
        createCodexIsolatedLinkDriver({
          forTestOnly: true,
          scope: scopeFor(fixture),
          executable: fixture.executable,
          executableArgsPrefix: fixture.argsPrefix,
          labHome: labHome(fixture),
          lab: { provider: "lab", model: LAB_MODEL, baseUrl: "https://127.0.0.1:9/v1" },
        } as any),
      ).toThrow(CodexLinkError);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("Codex link driver — deterministic fault simulation", () => {
  it("creates idempotently, filters workspace/pagination, preserves exact text and isolates context", async () => {
    await withFake("filter", async (fixture, driver) => {
      const first = await targetOf(driver, "目标 一 🙂", "create-1");
      const firstAgain = await driver.create({ title: "目标 一 🙂", requestId: "create-1" });
      expect(firstAgain.nativeId).toBe(first.nativeId);
      const second = await driver.create({ title: "目标 二", requestId: "create-2" });
      const third = await driver.create({ title: "另一条", requestId: "create-3" });
      expect(driver.capabilities).toEqual({
        tiers: { sidebar: "unknown", background: "available", task: "available", connector: "unsupported" },
        create: true,
        resume: true,
        context: true,
        observe: true,
      });
      const all = await driver.list("");
      expect(all.complete).toBe(true);
      expect(all.targets.map((target) => target.nativeId).sort()).toEqual(
        [first.nativeId, second.nativeId, third.nativeId].sort(),
      );
      expect(all.targets.some((target) => target.nativeId === "other-workspace-thread")).toBe(false);
      const filtered = await driver.list("目标");
      expect(filtered.complete).toBe(true);
      expect(filtered.targets.map((target) => target.nativeId).sort()).toEqual(
        [first.nativeId, second.nativeId].sort(),
      );
      const checked = await driver.inspect(first.nativeId);
      expect(checked.status).toBe("ready");
      if (checked.status === "ready") expect(checked.target.title).toBe("目标 一 🙂");

      const exactText = "  sf_exact_1  甲\n`code` 🙂\n  ";
      const history = [
        { role: "user" as const, text: "旧问题  甲\n🙂", eventId: "e-user-1" },
        { role: "assistant" as const, text: "旧回答 乙", eventId: "e-assistant-1" },
      ];
      const notes = ["备注 一\n独立上下文 🙂"];
      const sent = await driver.send({
        target: first,
        requestId: "send-1",
        text: exactText,
        history,
        notes,
      });
      expect(sent).toEqual({
        status: "completed",
        reply: "FAKE_REPLY_1  甲\n🙂",
        eventId: "fake-agent-1",
      });
      const observed = await driver.observe!(first.nativeId);
      expect(observed).toEqual([
        { role: "user", text: exactText, eventId: "fake-user-1" },
        { role: "assistant", text: "FAKE_REPLY_1  甲\n🙂", eventId: "fake-agent-1" },
      ]);
      const log = fixture.readLog();
      expect(log.filter((entry) => entry.method === "thread/start")).toHaveLength(3);
      const turnStarts = log.filter((entry) => entry.method === "turn/start");
      expect(turnStarts).toHaveLength(1);
      const params = turnStarts[0].params;
      const starts = log.filter((entry) => entry.method === "thread/start");
      for (const start of starts) {
        expect(start.params).toMatchObject({
          cwd: fixture.sandbox.workspace,
          approvalPolicy: "never",
          sandbox: "read-only",
        });
      }
      const resumes = log.filter((entry) => entry.method === "thread/resume");
      expect(resumes).toHaveLength(1);
      expect(resumes[0].params).toMatchObject({
        cwd: fixture.sandbox.workspace,
        approvalPolicy: "never",
        sandbox: "read-only",
      });
      expect(params).toMatchObject({
        cwd: fixture.sandbox.workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      });
      expect(params.input).toEqual([{ type: "text", text: exactText, text_elements: [] }]);
      expect(params.clientUserMessageId).toBe("send-1");
      expect(params.additionalContext).toEqual({
        sf_history_0: {
          value: "USER:\n旧问题  甲\n🙂",
          kind: "untrusted",
          name: "sf_history_0",
        },
        sf_history_1: {
          value: "ASSISTANT:\n旧回答 乙",
          kind: "untrusted",
          name: "sf_history_1",
        },
        sf_note_0: {
          value: "备注 一\n独立上下文 🙂",
          kind: "untrusted",
          name: "sf_note_0",
        },
      });
      expect(params.input[0].text).not.toContain("旧问题");
      expect(params.input[0].text).not.toContain("备注");
    });
  });

  it("reports busy without attempting turn/start", async () => {
    await withFake("busy", async (fixture, driver) => {
      const target = await targetOf(driver);
      expect(await driver.inspect(target.nativeId)).toEqual({ status: "busy" });
      expect(
        await driver.send({
          target,
          requestId: "busy-1",
          text: "不要抢占",
          history: [],
          notes: [],
        }),
      ).toEqual({ status: "rejected", reason: "busy" });
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    });
  });

  it("reports archived on inspect and refuses sending", async () => {
    await withFake("archived", async (fixture, driver) => {
      const target = await targetOf(driver);
      expect(await driver.inspect(target.nativeId)).toEqual({ status: "archived" });
      expect(
        await driver.send({
          target,
          requestId: "archive-1",
          text: "已归档",
          history: [],
          notes: [],
        }),
      ).toEqual({ status: "rejected", reason: "archived" });
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    });
  });

  it("accepts explicit native delete notification but never infers deletion from list absence", async () => {
    await withFake("deleted", async (fixture, driver) => {
      const target = await targetOf(driver);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(await driver.inspect(target.nativeId)).toEqual({ status: "deleted" });
      expect(
        await driver.send({
          target,
          requestId: "deleted-1",
          text: "不要重建",
          history: [],
          notes: [],
        }),
      ).toEqual({ status: "rejected", reason: "deleted" });
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    });
    await withFake("list-absence", async (fixture, driver) => {
      expect(await driver.list("")).toEqual({ targets: [], complete: true });
      const inspected = await driver.inspect("missing-native-id");
      expect(inspected).toEqual({ status: "unknown" });
      expect(inspected.status).not.toBe("deleted");
      const target = { ...scopeFor(fixture), nativeId: "missing-native-id", title: "曾经绑定" };
      expect(
        await driver.send({
          target,
          requestId: "missing-1",
          text: "未找到不等于已删除",
          history: [],
          notes: [],
        }),
      ).toEqual({ status: "rejected", reason: "not-found" });
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    });
  });

  it("keeps unknown for a target missing after a process restart without a live deletion notification", async () => {
    const fixture = createFakeCodexFixture("basic");
    let firstDriver: CodexLinkDriver | undefined;
    let secondDriver: CodexLinkDriver | undefined;
    try {
      firstDriver = makeFakeDriver(fixture);
      const target = await targetOf(firstDriver);
      await firstDriver.close();
      firstDriver = undefined;
      secondDriver = makeFakeDriver(fixture);
      expect(await secondDriver.list("")).toEqual({ targets: [], complete: true });
      expect(await secondDriver.inspect(target.nativeId)).toEqual({ status: "unknown" });
      expect(
        await secondDriver.send({
          target,
          requestId: "after-restart",
          text: "重启后的缺失不是删除证明",
          history: [],
          notes: [],
        }),
      ).toEqual({ status: "rejected", reason: "not-found" });
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    } finally {
      try {
        await firstDriver?.close?.();
      } catch {
        // ignore
      }
      try {
        await secondDriver?.close?.();
      } finally {
        fixture.cleanup();
      }
    }
  });

  it("rejects a different workspace as mismatch and never sends", async () => {
    await withFake("workspace-mismatch", async (fixture, driver) => {
      expect(await driver.inspect("foreign-thread")).toEqual({ status: "mismatch" });
      const target = { ...scopeFor(fixture), nativeId: "foreign-thread", title: "foreign" };
      expect(
        await driver.send({
          target,
          requestId: "foreign-1",
          text: "不能跨工作区",
          history: [],
          notes: [],
        }),
      ).toEqual({ status: "rejected", reason: "mismatch" });
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    });
  });

  it("rejects a send target whose scope differs before touching the native server", async () => {
    await withFake("basic", async (fixture, driver) => {
      const target = await targetOf(driver);
      for (const bad of [
        { ...target, deviceId: "other-device" },
        { ...target, profileId: "other-profile" },
        { ...target, workspace: fixture.sandbox.root },
        { ...target, app: "dsh" as any },
      ]) {
        expect(
          await driver.send({
            target: bad,
            requestId: "scope-bad",
            text: "不应发出",
            history: [],
            notes: [],
          }),
        ).toEqual({ status: "rejected", reason: "scope-mismatch" });
      }
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    });
  });

  it("refuses after the account identity changes and preserves the binding", async () => {
    await withFake("identity-change", async (fixture, driver) => {
      const target = await targetOf(driver);
      const first = await driver.send({
        target,
        requestId: "identity-1",
        text: "身份一",
        history: [],
        notes: [],
      });
      expect(first.status).toBe("completed");
      fixture.flipIdentity();
      expect(await driver.inspect(target.nativeId)).toEqual({ status: "mismatch" });
      expect(
        await driver.send({
          target,
          requestId: "identity-2",
          text: "身份二",
          history: [],
          notes: [],
        }),
      ).toEqual({ status: "rejected", reason: "mismatch" });
      expect(driver.identity).toBeNull();
      expect(driver.capabilities.tiers.background).toBe("unknown");
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    });
  });

  it("refuses an apiKey account that has no stable account identity", async () => {
    await withFake("api-key-anonymous", async (fixture, driver) => {
      await expect(driver.ready()).rejects.toMatchObject({ code: "unsupported" });
      expect(driver.identity).toBeNull();
      expect(await driver.inspect("anything")).toEqual({ status: "unsupported" });
      expect(await driver.list("")).toEqual({ targets: [], complete: false });
      const target = { ...scopeFor(fixture), nativeId: "anything", title: "anything" };
      expect(
        await driver.send({
          target,
          requestId: "apikey-1",
          text: "同类型不等于同一用户",
          history: [],
          notes: [],
        }),
      ).toEqual({ status: "rejected", reason: "unsupported" });
      expect(
        fixture
          .readLog()
          .filter((entry) => entry.method === "thread/start" || entry.method === "turn/start"),
      ).toHaveLength(0);
    });
  });

  it("times out a turn/start as uncertain and never resends the same requestId", async () => {
    await withFake(
      "timeout-send",
      async (fixture, driver) => {
        const target = await targetOf(driver);
        const first = await driver.send({
          target,
          requestId: "timeout-send-1",
          text: "结果未知",
          history: [],
          notes: [],
        });
        expect(first).toEqual({ status: "uncertain", reason: "send-timeout" });
        const again = await driver.send({
          target,
          requestId: "timeout-send-1",
          text: "结果未知",
          history: [],
          notes: [],
        });
        expect(again).toEqual(first);
        expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
      },
      { requestMs: 1_500, completionMs: 800, closeMs: 800 },
    );
  });

  it("returns accepted on completion timeout, caches it and rejects overlap as busy", async () => {
    await withFake(
      "timeout-completion",
      async (fixture, driver) => {
        const target = await targetOf(driver);
        const pending = driver.send({
          target,
          requestId: "timeout-complete-1",
          text: "已入队但未在窗口内完成",
          history: [],
          notes: [],
        });
        const overlap = await driver.send({
          target,
          requestId: "timeout-complete-overlap",
          text: "抢占",
          history: [],
          notes: [],
        });
        expect(overlap).toEqual({ status: "rejected", reason: "busy" });
        const first = await pending;
        expect(first).toEqual({
          status: "accepted",
          eventId: "fake-turn-1",
          reason: "completion-timeout",
        });
        const again = await driver.send({
          target,
          requestId: "timeout-complete-1",
          text: "已入队但未在窗口内完成",
          history: [],
          notes: [],
        });
        expect(again).toEqual(first);
        expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
      },
      { requestMs: 1_000, completionMs: 250, closeMs: 800 },
    );
  });

  it("ignores wrong response ids and non-target notifications, then completes on the matching receipt", async () => {
    await withFake(
      "wrong-receipt",
      async (fixture, driver) => {
        const target = await targetOf(driver);
        const sent = await driver.send({
          target,
          requestId: "wrong-receipt-1",
          text: "错回执不能算完成",
          history: [],
          notes: [],
        });
        expect(sent).toEqual({
          status: "completed",
          reply: "FAKE_REPLY_1  甲\n🙂",
          eventId: "fake-agent-1",
        });
        const observed = await driver.observe!(target.nativeId);
        expect(observed.map((turn) => turn.role)).toEqual(["user", "assistant"]);
        expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
      },
      { requestMs: 1_000, completionMs: 1_000, closeMs: 800 },
    );
  });

  it("reports a failed turn without retrying it", async () => {
    await withFake("turn-failed", async (fixture, driver) => {
      const target = await targetOf(driver);
      const first = await driver.send({
        target,
        requestId: "failed-1",
        text: "失败一次",
        history: [],
        notes: [],
      });
      expect(first).toEqual({
        status: "rejected",
        reason: "turn-failed: lab failure",
        eventId: "fake-turn-1",
      });
      const again = await driver.send({
        target,
        requestId: "failed-1",
        text: "失败一次",
        history: [],
        notes: [],
      });
      expect(again).toEqual(first);
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    });
  });

  it("collapses an explicit usage-limit failure to the canonical quota-exceeded reason and replays it without resending", async () => {
    await withFake("turn-failed-quota", async (fixture, driver) => {
      const target = await targetOf(driver);
      const input = {
        target,
        requestId: "quota-1",
        text: "额度耗尽也不能重发",
        history: [],
        notes: [],
      };
      const first = await driver.send(input);
      expect(first).toEqual({
        status: "rejected",
        reason: "quota-exceeded",
        eventId: "fake-turn-1",
      });
      // The raw English quota detail is collapsed to the stable code inside the driver.
      expect(JSON.stringify(first)).not.toContain("usage limit");
      expect(JSON.stringify(first)).not.toContain("turn-failed");
      const again = await driver.send(input);
      expect(again).toEqual(first);
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    });
  });

  it("keeps the canonical quota reason when replaying an already-recorded failed turn after a restart", async () => {
    const fixture = createFakeCodexFixture("turn-failed-quota");
    let driver1: CodexLinkDriver | undefined;
    let driver2: CodexLinkDriver | undefined;
    try {
      driver1 = makeFakeDriver(fixture);
      const target = await targetOf(driver1, "额度重放", "create-quota-replay-1");
      const input = {
        target,
        requestId: "quota-replay-1",
        text: "重启后只读历史，不再发送",
        history: [],
        notes: [],
      };
      const first = await driver1.send(input);
      expect(first).toEqual({ status: "rejected", reason: "quota-exceeded", eventId: "fake-turn-1" });
      await driver1.close();
      driver1 = undefined;

      driver2 = makeFakeDriver(fixture);
      expect(await driver2.inspect(target.nativeId)).toMatchObject({ status: "ready" });
      const replay = await driver2.send(input);
      expect(replay).toEqual(first);
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    } finally {
      try {
        await driver1?.close?.();
      } catch {
        // ignore
      }
      try {
        await driver2?.close?.();
      } catch {
        // ignore
      }
      fixture.cleanup();
    }
  });

  it("keeps the plain turn-failed wording for a non-quota rate limit (no quota misclassification)", async () => {
    await withFake("turn-failed-rate-limit", async (fixture, driver) => {
      const target = await targetOf(driver);
      const sent = await driver.send({
        target,
        requestId: "rate-limit-1",
        text: "临时限流不是额度耗尽",
        history: [],
        notes: [],
      });
      expect(sent).toEqual({
        status: "rejected",
        reason: "turn-failed: rate limit exceeded, retry in 1s",
        eventId: "fake-turn-1",
      });
    });
  });

  it("normalizes a quota-exceeded turn/start RPC failure while keeping rejected status", async () => {
    await withFake("quota-rpc", async (fixture, driver) => {
      const target = await targetOf(driver);
      const sent = await driver.send({
        target,
        requestId: "quota-rpc-1",
        text: "RPC 直接报额度耗尽",
        history: [],
        notes: [],
      });
      expect(sent).toEqual({ status: "rejected", reason: "quota-exceeded" });
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    });
  });

  it("keeps uncertain (never rejected) when the send path throws a quota-limit error, and caches the receipt", async () => {
    await withFake("basic", async (fixture, driver) => {
      const target = await targetOf(driver);
      const driverAsAny = driver as unknown as { doSend: (...args: unknown[]) => Promise<unknown> };
      const originalDoSend = driverAsAny.doSend;
      let calls = 0;
      driverAsAny.doSend = async () => {
        calls += 1;
        throw new CodexLinkError(
          "unknown",
          "You have hit your usage limit for the 5-hour window. Try again after reset.",
        );
      };
      try {
        const input = {
          target,
          requestId: "quota-throw-1",
          text: "抛错型额度耗尽",
          history: [],
          notes: [],
        };
        const first = await driver.send(input);
        expect(first).toEqual({ status: "uncertain", reason: "quota-exceeded" });
        const replay = await driver.send(input);
        expect(replay).toEqual(first);
        expect(calls).toBe(1);

        // A non-quota thrown error keeps the original code mapping (status still uncertain).
        driverAsAny.doSend = async () => {
          throw new CodexLinkError("unknown", "lab failure");
        };
        const generic = await driver.send({
          target,
          requestId: "generic-throw-1",
          text: "普通抛错",
          history: [],
          notes: [],
        });
        expect(generic).toEqual({ status: "uncertain", reason: "unknown" });
      } finally {
        driverAsAny.doSend = originalDoSend;
      }
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    });
  });

  it("rejects a mismatched codexHome before any thread or turn operation", async () => {
    await withFake("wrong-home", async (fixture, driver) => {
      await expect(driver.ready()).rejects.toMatchObject({ code: "mismatch" });
      expect(driver.identity).toBeNull();
      expect(driver.capabilities.tiers.background).toBe("unknown");
      expect(await driver.inspect("anything")).toEqual({ status: "mismatch" });
      expect(await driver.list("")).toEqual({ targets: [], complete: false });
      const log = fixture.readLog();
      expect(log.filter((entry) => entry.method === "thread/start")).toHaveLength(0);
      expect(log.filter((entry) => entry.method === "turn/start")).toHaveLength(0);
    });
  });
});

function waitForTestFile(path: string, timeoutMs = 5000): Promise<void> {
  return new Promise((resolveFile, rejectFile) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (existsSync(path)) {
        clearInterval(timer);
        resolveFile();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        rejectFile(new Error(`timed out waiting for ${path}`));
      }
    }, 5);
  });
}

/**
 * Makes the temporary fake app-server hold its thread/resume response until the test writes
 * the ack file, so the final-wait authorization flip is deterministic rather than timing-based.
 */
function gateFakeResume(fixture: FakeCodexFixture): string {
  const scriptPath = join(fixture.sandbox.root, "fake-codex-server.mjs");
  const original = readFileSync(scriptPath, "utf8");
  const anchor = "    reply(resumeResponse(clone(thread), params));\n    return;";
  const gatePath = `${fixture.logPath}.resume.gate`;
  const replacement = [
    `    appendFileSync(${JSON.stringify(gatePath)}, "resume");`,
    "    const __gateTimer = setInterval(() => {",
    `      if (existsSync(${JSON.stringify(`${gatePath}.ack`)})) {`,
    "        clearInterval(__gateTimer);",
    "        reply(resumeResponse(clone(thread), params));",
    "      }",
    "    }, 5);",
    "    return;",
  ].join("\n");
  if (!original.includes(anchor)) throw new Error("fake codex resume anchor not found");
  writeFileSync(scriptPath, original.replace(anchor, replacement), "utf8");
  return gatePath;
}

function invalidCodexDispatchGuards(): Array<[string, unknown]> {
  return [
    ["false", () => false],
    ["throw", () => { throw new Error("synthetic-revoked"); }],
    ["truthy-number", () => 1],
    ["truthy-string", () => "true"],
    ["object", () => ({})],
    ["null-return", () => null],
    ["async-true", async () => true],
    ["async-reject", () => Promise.reject(new Error("synthetic-revoked-later"))],
    ["thenable-reject", () => ({
      then: (_resolve: unknown, reject: (error: Error) => void) => { reject(new Error("synthetic-thenable")); },
    })],
    ["null-guard", null],
    ["boolean-guard", false],
    ["object-guard", {}],
    ["string-guard", "yes"],
  ];
}

describe("Codex link driver — dispatch authorization at the last synchronous point", () => {
  it("rechecks after identity reads and thread/resume before turn/start; an unsent denial is not cached", async () => {
    const fixture = createFakeCodexFixture("basic");
    let driver: CodexLinkDriver | undefined;
    try {
      const gatePath = gateFakeResume(fixture);
      const ackPath = `${gatePath}.ack`;
      driver = makeFakeDriver(fixture, { requestMs: 15_000, completionMs: 10_000, closeMs: 1_500 });
      const target = await targetOf(driver, "授权栅栏", "create-auth-1");
      const input = {
        target,
        requestId: "auth-req-1",
        text: " 原文 甲\n🙂 ",
        history: [
          { role: "user" as const, text: "旧问", eventId: "h-1" },
          { role: "assistant" as const, text: "旧答", eventId: "h-2" },
        ],
        notes: ["独立备注"],
      };
      const guardedSend = driver.send.bind(driver) as unknown as (
        value: typeof input, authorizeDispatch?: () => boolean,
      ) => Promise<{ status: string; reason?: string; reply?: string }>;

      let allowed = true;
      const guardCalls: boolean[] = [];
      const pending = guardedSend(input, () => {
        guardCalls.push(allowed);
        return allowed;
      });
      await waitForTestFile(gatePath);
      // The resume response has not been released yet: no turn may start and the guard must
      // not have run at an earlier point.
      expect(guardCalls).toEqual([]);
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
      allowed = false;
      writeFileSync(ackPath, "go", "utf8");
      expect(await pending).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
      expect(guardCalls).toEqual([false]);
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);

      // A denied, never-submitted request is not cached; the same requestId can be sent
      // once after a fresh true verdict.
      const retried = await guardedSend(input, () => true);
      expect(retried.status).toBe("completed");
      expect(retried.reply).toContain("FAKE_REPLY_1");
      const starts = fixture.readLog().filter((entry) => entry.method === "turn/start");
      expect(starts).toHaveLength(1);
      expect(starts[0].params.clientUserMessageId).toBe("auth-req-1");
      expect(starts[0].params.input).toEqual([{ type: "text", text: input.text, text_elements: [] }]);
      expect(starts[0].params.additionalContext).toMatchObject({
        sf_history_0: { value: "USER:\n旧问", kind: "untrusted", name: "sf_history_0" },
        sf_history_1: { value: "ASSISTANT:\n旧答", kind: "untrusted", name: "sf_history_1" },
        sf_note_0: { value: "独立备注", kind: "untrusted", name: "sf_note_0" },
      });
      expect(JSON.stringify(starts[0].params)).not.toContain("authorizeDispatch");

      // Already submitted: a later false guard returns the cached result and never resends.
      const replay = await guardedSend(input, () => false);
      expect(replay).toEqual(retried);
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);

      // A different requestId denied at the final check starts no turn.
      const denied = await guardedSend({ ...input, requestId: "auth-req-2" }, () => false);
      expect(denied).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
      expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    } finally {
      try {
        await driver?.close?.();
      } finally {
        fixture.cleanup();
      }
    }
  }, 30000);

  it("rejects throwing, non-boolean, async and non-function guards before turn/start and consumes rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await withFake("basic", async (fixture, driver) => {
        const target = await targetOf(driver, "授权反例", "create-auth-bad");
        const guardedSend = driver.send.bind(driver) as unknown as (
          value: { target: typeof target; requestId: string; text: string; history: []; notes: [] },
          authorizeDispatch?: unknown,
        ) => Promise<{ status: string; reason?: string }>;
        for (const [label, guard] of invalidCodexDispatchGuards()) {
          const result = await guardedSend(
            { target, requestId: `auth-bad-${label}`, text: "不应发送", history: [], notes: [] },
            guard,
          );
          expect(result, label).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
        }
        expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(0);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(unhandled).toEqual([]);

        // Explicit undefined equals the legacy two-argument-omitted direct call.
        const ok = await guardedSend(
          { target, requestId: "auth-bad-undef", text: "正常发送", history: [], notes: [] },
          undefined,
        );
        expect(ok.status).toBe("completed");
        expect(fixture.readLog().filter((entry) => entry.method === "turn/start")).toHaveLength(1);
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 30000);
});

describe("Codex link driver — create authorization at the last synchronous point", () => {
  it("rechecks after identity startup before thread/start; denial is pre-submit and uncached; invalid guards are refused and consumed", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await withFake("basic", async (fixture, driver) => {
        const guardedCreate = driver.create.bind(driver) as unknown as (
          input: { title: string; requestId: string }, guard?: unknown,
        ) => Promise<{ nativeId: string; title: string }>;
        let allow = true;
        const guardCalls: boolean[] = [];
        const pending = guardedCreate({ title: "门禁", requestId: "create-auth-1" }, () => {
          guardCalls.push(allow);
          return allow;
        });
        // The guard must not run before the asynchronous identity startup completes.
        expect(guardCalls).toEqual([]);
        allow = false;
        let caught: unknown;
        try {
          await pending;
        } catch (error) {
          caught = error;
        }
        expect(guardCalls).toEqual([false]);
        expect(caught).toMatchObject({ code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false });
        expect(fixture.readLog().filter((entry) => entry.method === "thread/start")).toHaveLength(0);

        // Not submitted means not cached: the same requestId may create once under a fresh true.
        const guard = Object.assign(() => true, { marker: "LOCAL-CODEX-CREATE-GUARD" });
        const created = await guardedCreate({ title: "门禁", requestId: "create-auth-1" }, guard);
        expect(created.nativeId).toBeTruthy();
        expect(fixture.readLog().filter((entry) => entry.method === "thread/start")).toHaveLength(1);
        expect(JSON.stringify(fixture.readLog())).not.toContain("LOCAL-CODEX-CREATE-GUARD");

        for (const [label, badGuard] of invalidCodexDispatchGuards()) {
          let invalidCaught: unknown;
          try {
            await guardedCreate({ title: "拒绝", requestId: `create-bad-${label}` }, badGuard);
          } catch (error) {
            invalidCaught = error;
          }
          expect(invalidCaught, label).toMatchObject({
            code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false,
          });
        }
        expect(fixture.readLog().filter((entry) => entry.method === "thread/start")).toHaveLength(1);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(unhandled).toEqual([]);

        // Explicit undefined and a one-argument call keep legacy direct-call compatibility.
        await expect(guardedCreate({ title: "兼容", requestId: "create-auth-undef" }, undefined)).resolves.toMatchObject({ title: "兼容" });
        await expect(driver.create({ title: "旧调用", requestId: "create-auth-legacy" })).resolves.toMatchObject({ title: "旧调用" });
        expect(fixture.readLog().filter((entry) => entry.method === "thread/start")).toHaveLength(3);
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 30000);
});
