/**
 * Track 2 host proxy (`agent-link-remote-dsh-driver.ts`) identity and failure-semantics tests.
 *
 * Offline only: a synthetic in-memory `callRpc` stands in for the loopback tunnel and the
 * isolated remote host. No real tunnel, SSH, account, application process, model or production
 * data is touched.
 */
import { describe, expect, it } from "vitest";
import type {
  LinkCapabilities,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../src/shared/agent-link.ts";
import { createRemoteTunnelDshDriver } from "../src/host/adapters/agent-link-remote-dsh-driver.ts";

const REMOTE_A = "stn_synthetic_remote_device_a";
const REMOTE_B = "stn_synthetic_remote_device_b";
const PROFILE = "dshp_synthetic_profile_001";
const WORKSPACE = "D:\\synthetic-remote-workspace";
const OTHER_WORKSPACE = "D:\\synthetic-other-workspace";
const FINGERPRINT = "dsht_synthetic_fingerprint";

const CAPS: LinkCapabilities = {
  tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
  create: true,
  resume: true,
  context: true,
  observe: true,
};

type RpcCall = { readonly op: string; readonly payload: Record<string, unknown> };

function boundScope(overrides: Partial<LinkScope> = {}): LinkScope {
  return { app: "dsh", deviceId: REMOTE_A, profileId: PROFILE, workspace: WORKSPACE, ...overrides };
}

function outerTarget(overrides: Partial<LinkTarget> = {}): LinkTarget {
  return { ...boundScope(), nativeId: "session-1", title: "合成会话", ...overrides };
}

function innerTarget(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    app: "dsh",
    deviceId: "local",
    profileId: PROFILE,
    workspace: WORKSPACE,
    nativeId: "session-1",
    title: "合成会话",
    ...overrides,
  };
}

function createHarness(
  handler: (op: string, payload: Record<string, unknown>) => unknown | Promise<unknown>,
  scope: LinkScope = boundScope(),
) {
  const calls: RpcCall[] = [];
  const driver = createRemoteTunnelDshDriver({
    scope,
    capabilities: CAPS,
    fingerprint: FINGERPRINT,
    callRpc: async (op, payload) => {
      calls.push({ op, payload });
      return await handler(op, payload);
    },
  });
  return { driver, calls };
}

type SendInput = {
  target: LinkTarget;
  requestId: string;
  text: string;
  history: LinkTurn[];
  notes: string[];
  model?: string;
};

function sendInput(overrides: Partial<SendInput> = {}): SendInput {
  return {
    target: outerTarget(),
    requestId: "req-synthetic-1",
    text: "  第一行：原文\n第二行 😀 尾随空格  ",
    history: [
      { role: "user", text: "历史提问", eventId: "h-1" },
      { role: "assistant", text: "历史答复", eventId: "h-2" },
    ],
    notes: ["备注甲", "备注乙"],
    ...overrides,
  };
}

async function expectRejectsWithCode(promise: Promise<unknown>, code: string, label = ""): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toMatchObject({ code });
}

describe("轨二代理：构造与绑定范围", () => {
  it("合法远端范围构造成功，scope 复制且不触发远端调用", () => {
    let called = 0;
    const scope = boundScope();
    const driver = createRemoteTunnelDshDriver({
      scope,
      capabilities: CAPS,
      fingerprint: FINGERPRINT,
      callRpc: async () => {
        called += 1;
        return {};
      },
    });
    expect(driver.scope).toEqual(scope);
    expect(driver.scope).not.toBe(scope);
    expect(driver.capabilities).toEqual(CAPS);
    expect(called).toBe(0);
  });

  it("拒绝非远端或残缺的绑定范围与残缺参数", () => {
    const rpc = async () => ({});
    const make = (scope: unknown) => () => createRemoteTunnelDshDriver({
      scope: scope as LinkScope,
      capabilities: CAPS,
      fingerprint: FINGERPRINT,
      callRpc: rpc,
    });
    expect(make(boundScope({ app: "codex" }))).toThrow(RangeError);
    expect(make(boundScope({ deviceId: "local" }))).toThrow(RangeError);
    expect(make(boundScope({ deviceId: " local " }))).toThrow(RangeError);
    expect(make(boundScope({ deviceId: "" }))).toThrow(RangeError);
    expect(make(boundScope({ deviceId: "   " }))).toThrow(RangeError);
    expect(make(boundScope({ profileId: "   " }))).toThrow(RangeError);
    expect(make(boundScope({ workspace: "" }))).toThrow(RangeError);
    expect(make({ ...boundScope(), deviceId: undefined })).toThrow(RangeError);
    expect(() => createRemoteTunnelDshDriver(null as never)).toThrow(RangeError);
    expect(() => createRemoteTunnelDshDriver({
      scope: boundScope(),
      capabilities: {} as never,
      fingerprint: FINGERPRINT,
      callRpc: rpc,
    })).toThrow(RangeError);
    expect(() => createRemoteTunnelDshDriver({
      scope: boundScope(),
      capabilities: CAPS,
      fingerprint: "",
      callRpc: rpc,
    })).toThrow(RangeError);
    expect(() => createRemoteTunnelDshDriver({
      scope: boundScope(),
      capabilities: CAPS,
      fingerprint: FINGERPRINT,
      callRpc: null as never,
    })).toThrow(RangeError);
  });
});

describe("轨二代理：send 外层校验与原文保留", () => {
  it("正常发送：外层目标映射为 local，原文与历史、备注分别原样抵达", async () => {
    const { driver, calls } = createHarness((op) => {
      expect(op).toBe("send");
      return { status: "completed", reply: "好", eventId: "evt-1" };
    });
    const input = sendInput({ model: "synthetic-model" });
    const result = await driver.send(input);
    expect(result).toEqual({ status: "completed", reply: "好", eventId: "evt-1" });
    expect(calls).toHaveLength(1);
    const payload = calls[0]!.payload;
    expect(payload.scope).toEqual({ app: "dsh", deviceId: "local", profileId: PROFILE, workspace: WORKSPACE });
    const sent = payload.input as {
      target: LinkTarget;
      requestId: string;
      text: string;
      history: LinkTurn[];
      notes: string[];
      model?: string;
    };
    expect(sent.target).toEqual({
      app: "dsh",
      deviceId: "local",
      profileId: PROFILE,
      workspace: WORKSPACE,
      nativeId: "session-1",
      title: "合成会话",
    });
    expect(sent.requestId).toBe("req-synthetic-1");
    expect(sent.text).toBe(input.text);
    expect(sent.text.startsWith("  ")).toBe(true);
    expect(sent.text.endsWith("  ")).toBe(true);
    expect(sent.text).toContain("\n");
    expect(sent.text).toContain("😀");
    expect(sent.history).toEqual(input.history);
    expect(sent.notes).toEqual(input.notes);
    expect(sent.model).toBe("synthetic-model");
    expect(sent.text).not.toContain("历史提问");
    expect(sent.text).not.toContain("历史答复");
    expect(sent.text).not.toContain("备注甲");
    expect(input.target.deviceId).toBe(REMOTE_A);
  });

  it("未提供 model 时不向远端伪造该字段", async () => {
    const { driver, calls } = createHarness(() => ({ status: "accepted" }));
    expect(await driver.send(sendInput())).toEqual({ status: "accepted" });
    const sent = calls[0]!.payload.input as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(sent, "model")).toBe(false);
  });

  it("远端明确的业务拒绝原样透传且仅调用一次", async () => {
    const { driver, calls } = createHarness(() => ({ status: "rejected", reason: "TARGET_BUSY" }));
    expect(await driver.send(sendInput())).toEqual({ status: "rejected", reason: "TARGET_BUSY" });
    expect(calls).toHaveLength(1);
  });
});

describe("轨二代理：send 错配不触达远端", () => {
  it("错设备、缺设备、内层设备误作外层、错应用、错工作区、错 profile、错会话、非法目标均拒绝且零调用", async () => {
    const badTargets: Array<[string, unknown]> = [
      ["错设备", outerTarget({ deviceId: REMOTE_B })],
      ["缺设备", { ...outerTarget(), deviceId: undefined }],
      ["内层 local 误作外层", outerTarget({ deviceId: "local" })],
      ["错应用", outerTarget({ app: "codex" })],
      ["错工作区", outerTarget({ workspace: OTHER_WORKSPACE })],
      ["错 profile", outerTarget({ profileId: "dshp_other_profile" })],
      ["空白会话", outerTarget({ nativeId: "   " })],
      ["缺会话", { ...outerTarget(), nativeId: undefined }],
      ["缺标题", { ...outerTarget(), title: undefined }],
      ["非字符串标题", { ...outerTarget(), title: 42 }],
      ["目标为 null", null],
    ];
    for (const [label, target] of badTargets) {
      const { driver, calls } = createHarness(() => {
        throw new Error("不应触达远端");
      });
      const result = await driver.send(sendInput({ target: target as LinkTarget }));
      expect(result, label).toEqual({ status: "rejected", reason: "scope-mismatch" });
      expect(calls, label).toHaveLength(0);
    }
  });

  it("发送输入结构残缺时拒绝且零调用", async () => {
    const cases: Array<[string, unknown]> = [
      ["请求标识空白", { ...sendInput(), requestId: "   " }],
      ["文本非字符串", { ...sendInput(), text: 123 }],
      ["history 非数组", { ...sendInput(), history: "历史" }],
      ["notes 非数组", { ...sendInput(), notes: "备注" }],
      ["notes 含非字符串", { ...sendInput(), notes: ["备注", 7] }],
      ["history 角色非法", { ...sendInput(), history: [{ role: "system", text: "x", eventId: "1" }] }],
      ["history 事件标识非字符串", { ...sendInput(), history: [{ role: "user", text: "x", eventId: 1 }] }],
      ["model 非字符串", { ...sendInput(), model: 9 }],
      ["输入为 null", null],
    ];
    for (const [label, input] of cases) {
      const { driver, calls } = createHarness(() => {
        throw new Error("不应触达远端");
      });
      const result = await driver.send(input as never);
      expect(result, label).toEqual({ status: "rejected", reason: "invalid-input" });
      expect(calls, label).toHaveLength(0);
    }
  });
});

describe("轨二代理：send 交付后失败只报不确定且不重发", () => {
  it("通道抛错：uncertain/RESULT_UNKNOWN，远端调用恰好一次", async () => {
    const { driver, calls } = createHarness(() => {
      throw Object.assign(new Error("合成隧道中断"), { code: "BRIDGE_TIMEOUT" });
    });
    expect(await driver.send(sendInput())).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.op).toBe("send");
  });

  it("响应畸形：uncertain/RESULT_UNKNOWN，且不重发", async () => {
    const responses: unknown[] = [
      null,
      "completed",
      { status: "ok" },
      { status: "completed", reply: 123 },
      { status: "completed", eventId: 9 },
      { status: "uncertain", reason: 7 },
    ];
    for (const response of responses) {
      const { driver, calls } = createHarness(() => response);
      expect(await driver.send(sendInput())).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
      expect(calls).toHaveLength(1);
    }
  });

  it("uncertain 与 accepted 业务结果原样透传，各只调用一次", async () => {
    for (const response of [{ status: "uncertain", reason: "REMOTE_BUSY" }, { status: "accepted" }]) {
      const { driver, calls } = createHarness(() => response);
      expect(await driver.send(sendInput())).toEqual(response);
      expect(calls).toHaveLength(1);
    }
  });
});

describe("轨二代理：list 内层设备核实与混合列表", () => {
  it("混合列表中仅保留内层 local 且 scope 匹配的项，并映射外层设备；丢项不报完整", async () => {
    const validA = innerTarget();
    const validB = innerTarget({ nativeId: "session-2", title: "第二会话" });
    const response = {
      targets: [
        validA,
        validB,
        innerTarget({ deviceId: REMOTE_B }),
        { ...innerTarget({ nativeId: "missing-device" }), deviceId: undefined },
        innerTarget({ deviceId: "LOCAL" }),
        innerTarget({ nativeId: "wrong-workspace", workspace: OTHER_WORKSPACE }),
        innerTarget({ nativeId: "wrong-profile", profileId: "dshp_other_profile" }),
        innerTarget({ nativeId: "wrong-app", app: "codex" }),
        innerTarget({ nativeId: "   " }),
        { ...innerTarget({ nativeId: "bad-title" }), title: 42 },
        null,
        "not-a-target",
      ],
      complete: true,
    };
    const { driver, calls } = createHarness(() => response);
    const listed = await driver.list("会话");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.payload.scope).toEqual({ app: "dsh", deviceId: "local", profileId: PROFILE, workspace: WORKSPACE });
    expect(calls[0]!.payload.query).toBe("会话");
    expect(listed.complete).toBe(false);
    expect(listed.targets).toEqual([
      { app: "dsh", deviceId: REMOTE_A, profileId: PROFILE, workspace: WORKSPACE, nativeId: "session-1", title: "合成会话" },
      { app: "dsh", deviceId: REMOTE_A, profileId: PROFILE, workspace: WORKSPACE, nativeId: "session-2", title: "第二会话" },
    ]);
    expect(validA.deviceId).toBe("local");
    expect(validB.deviceId).toBe("local");
  });

  it("全部有效且 complete 为 true 才报告完整；complete 非 true 时不报完整", async () => {
    const { driver } = createHarness(() => ({ targets: [innerTarget()], complete: true }));
    const full = await driver.list("");
    expect(full).toEqual({
      targets: [{
        app: "dsh",
        deviceId: REMOTE_A,
        profileId: PROFILE,
        workspace: WORKSPACE,
        nativeId: "session-1",
        title: "合成会话",
      }],
      complete: true,
    });
    for (const complete of [false, "true", 1, undefined]) {
      const { driver: other } = createHarness(() => ({ targets: [innerTarget()], complete }));
      const listed = await other.list("");
      expect(listed.targets).toHaveLength(1);
      expect(listed.complete).toBe(false);
    }
  });

  it("空列表在 complete 为 true 时可报告完整", async () => {
    const { driver } = createHarness(() => ({ targets: [], complete: true }));
    expect(await driver.list("")).toEqual({ targets: [], complete: true });
  });

  it("列表响应结构非法抛 BRIDGE_INVALID_RESPONSE；查询非字符串零调用", async () => {
    for (const response of [null, {}, { targets: "x" }]) {
      const { driver, calls } = createHarness(() => response);
      await expectRejectsWithCode(driver.list(""), "BRIDGE_INVALID_RESPONSE");
      expect(calls).toHaveLength(1);
    }
    const { driver, calls } = createHarness(() => ({ targets: [], complete: true }));
    await expect(driver.list(42 as never)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe("轨二代理：inspect 精确核对内层设备与会话标识", () => {
  it("正常 ready：返回目标映射为外层设备", async () => {
    const { driver, calls } = createHarness(() => ({ status: "ready", target: innerTarget() }));
    const check = await driver.inspect("session-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.op).toBe("inspect");
    expect(calls[0]!.payload).toEqual({
      scope: { app: "dsh", deviceId: "local", profileId: PROFILE, workspace: WORKSPACE },
      nativeId: "session-1",
    });
    expect(check).toEqual({
      status: "ready",
      target: {
        app: "dsh",
        deviceId: REMOTE_A,
        profileId: PROFILE,
        workspace: WORKSPACE,
        nativeId: "session-1",
        title: "合成会话",
      },
    });
  });

  it("返回错设备、缺设备、设备大小写、外层设备、错应用、错 profile、错工作区、错会话均不可标 ready", async () => {
    const badTargets: Array<[string, Record<string, unknown>]> = [
      ["错设备", innerTarget({ deviceId: REMOTE_B })],
      ["缺设备", { ...innerTarget(), deviceId: undefined }],
      ["设备大小写", innerTarget({ deviceId: "LOCAL" })],
      ["外层设备", innerTarget({ deviceId: REMOTE_A })],
      ["错应用", innerTarget({ app: "codex" })],
      ["错 profile", innerTarget({ profileId: "dshp_other_profile" })],
      ["错工作区", innerTarget({ workspace: OTHER_WORKSPACE })],
      ["错会话", innerTarget({ nativeId: "session-2" })],
      ["空白会话", innerTarget({ nativeId: "   " })],
    ];
    for (const [label, target] of badTargets) {
      const { driver, calls } = createHarness(() => ({ status: "ready", target }));
      const check = await driver.inspect("session-1");
      expect(calls, label).toHaveLength(1);
      expect(check, label).toEqual({ status: "mismatch" });
    }
  });

  it("inspect 请求空白或非字符串：拒绝且零调用", async () => {
    for (const blank of ["", "   ", "\t\n", undefined, null, 42]) {
      const { driver, calls } = createHarness(() => ({ status: "ready", target: innerTarget() }));
      const check = await driver.inspect(blank as never);
      expect(check).toEqual({ status: "unknown" });
      expect(calls).toHaveLength(0);
    }
  });

  it("inspect 的 nativeId 必须逐字符相同，不做裁剪", async () => {
    const requested = " session-1 ";
    const { driver } = createHarness(() => ({ status: "ready", target: innerTarget({ nativeId: requested }) }));
    const ok = await driver.inspect(requested);
    expect(ok).toEqual({
      status: "ready",
      target: {
        app: "dsh",
        deviceId: REMOTE_A,
        profileId: PROFILE,
        workspace: WORKSPACE,
        nativeId: requested,
        title: "合成会话",
      },
    });
    const { driver: other } = createHarness(() => ({ status: "ready", target: innerTarget({ nativeId: "session-1" }) }));
    expect(await other.inspect(requested)).toEqual({ status: "mismatch" });
  });

  it("ready 目标结构残缺返回 unknown，不误标 ready", async () => {
    for (const response of [
      { status: "ready" },
      { status: "ready", target: null },
      { status: "ready", target: "x" },
      { status: "ready", target: { ...innerTarget(), title: 42 } },
      { status: "ready", target: { ...innerTarget(), nativeId: undefined } },
    ]) {
      const { driver } = createHarness(() => response);
      const check = await driver.inspect("session-1");
      expect(check.status).not.toBe("ready");
    }
  });

  it("ready 但标题非法返回 unknown；非 ready 状态原样透传，未知状态与通道异常降为 unknown", async () => {
    const { driver: badTitle } = createHarness(() => ({
      status: "ready",
      target: { ...innerTarget(), title: 42 },
    }));
    expect(await badTitle.inspect("session-1")).toEqual({ status: "unknown" });
    for (const status of ["deleted", "archived", "busy", "auth", "offline", "mismatch", "unknown", "unsupported"]) {
      const { driver } = createHarness(() => ({ status }));
      expect(await driver.inspect("session-1")).toEqual({ status });
    }
    for (const response of [{ status: "weird" }, { status: 7 }, null, {}]) {
      const { driver } = createHarness(() => response);
      expect(await driver.inspect("session-1")).toEqual({ status: "unknown" });
    }
    const { driver, calls } = createHarness(() => {
      throw new Error("合成隧道中断");
    });
    expect(await driver.inspect("session-1")).toEqual({ status: "unknown" });
    expect(calls).toHaveLength(1);
  });
});

describe("轨二代理：create 回传身份核实", () => {
  it("正常创建：请求发往内层 local，返回映射外层设备", async () => {
    const { driver, calls } = createHarness((op, payload) => {
      expect(op).toBe("create");
      expect(payload.input).toEqual({ title: "新会话", requestId: "create-1", model: "synthetic-model" });
      return innerTarget({ nativeId: "created-1", title: "新会话" });
    });
    const created = await driver.create({ title: "新会话", requestId: "create-1", model: "synthetic-model" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.payload.scope).toEqual({ app: "dsh", deviceId: "local", profileId: PROFILE, workspace: WORKSPACE });
    expect(created).toEqual({
      app: "dsh",
      deviceId: REMOTE_A,
      profileId: PROFILE,
      workspace: WORKSPACE,
      nativeId: "created-1",
      title: "新会话",
    });
  });

  it("返回错设备、缺设备、设备大小写、外层设备、错应用、错 profile、错工作区时拒绝 BRIDGE_SCOPE_MISMATCH", async () => {
    const bad: Array<[string, unknown]> = [
      ["错设备", innerTarget({ deviceId: REMOTE_B })],
      ["缺设备", { ...innerTarget(), deviceId: undefined }],
      ["设备大小写", innerTarget({ deviceId: "LOCAL" })],
      ["外层设备", innerTarget({ deviceId: REMOTE_A })],
      ["错应用", innerTarget({ app: "codex" })],
      ["错 profile", innerTarget({ profileId: "dshp_other_profile" })],
      ["错工作区", innerTarget({ workspace: OTHER_WORKSPACE })],
    ];
    for (const [label, response] of bad) {
      const { driver, calls } = createHarness(() => response);
      await expectRejectsWithCode(
        driver.create({ title: "新会话", requestId: "create-1" }),
        "BRIDGE_SCOPE_MISMATCH",
        label,
      );
      expect(calls, label).toHaveLength(1);
    }
  });

  it("返回结构残缺时拒绝 BRIDGE_INVALID_RESPONSE；远端调用异常原样上抛", async () => {
    for (const response of [
      null,
      "x",
      { ...innerTarget(), nativeId: "   " },
      { ...innerTarget(), nativeId: undefined },
      { ...innerTarget(), title: 42 },
    ]) {
      const { driver } = createHarness(() => response);
      await expectRejectsWithCode(
        driver.create({ title: "新会话", requestId: "create-1" }),
        "BRIDGE_INVALID_RESPONSE",
      );
    }
    const sentinel = Object.assign(new Error("合成创建未知"), { code: "BRIDGE_TIMEOUT" });
    const { driver } = createHarness(() => {
      throw sentinel;
    });
    await expect(driver.create({ title: "新会话", requestId: "create-1" })).rejects.toBe(sentinel);
  });
});

describe("轨二代理：observe 能力与响应校验", () => {
  it("声明可观察时用内层 scope 读取并原样返回 turns", async () => {
    const turns: LinkTurn[] = [
      { role: "user", text: "历史原文", eventId: "1" },
      { role: "assistant", text: "历史答复", eventId: "2" },
    ];
    const { driver, calls } = createHarness(() => turns);
    expect(await driver.observe!("session-1")).toEqual(turns);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.payload).toEqual({
      scope: { app: "dsh", deviceId: "local", profileId: PROFILE, workspace: WORKSPACE },
      nativeId: "session-1",
    });
  });

  it("未声明可观察或 nativeId 空白时零调用抛错；响应非法抛 BRIDGE_INVALID_RESPONSE", async () => {
    const calls: RpcCall[] = [];
    const noObserve = createRemoteTunnelDshDriver({
      scope: boundScope(),
      capabilities: { ...CAPS, observe: false },
      fingerprint: FINGERPRINT,
      callRpc: async (op, payload) => {
        calls.push({ op, payload });
        return [];
      },
    });
    await expect(noObserve.observe!("session-1")).rejects.toThrow();
    const blank = createHarness(() => []);
    await expect(blank.driver.observe!("   ")).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
    expect(blank.calls).toHaveLength(0);
    const bad = createHarness(() => [{ role: "system", text: "x", eventId: "1" }]);
    await expectRejectsWithCode(bad.driver.observe!("session-1"), "BRIDGE_INVALID_RESPONSE");
  });
});

describe("轨二代理：close", () => {
  it("close 幂等且不触达远端", async () => {
    const { driver, calls } = createHarness(() => ({}));
    await driver.close?.();
    await driver.close?.();
    expect(calls).toHaveLength(0);
  });
});

describe("轨二代理：发送提交前最后授权复核", () => {
  type GuardedSend = (input: SendInput, authorizeDispatch?: () => boolean) => Promise<LinkResult>;
  const guardedSend = (driver: ReturnType<typeof createRemoteTunnelDshDriver>) =>
    driver.send.bind(driver) as unknown as GuardedSend;

  it("在交给可信 callRpc 之前只判一次，正常 true 与未传兼容，回调与附加字段不进报文", async () => {
    const order: string[] = [];
    let guardCalls = 0;
    const { driver, calls } = createHarness(() => {
      order.push("callRpc");
      return { status: "completed", reply: "好", eventId: "evt-auth-1" };
    });
    const send = guardedSend(driver);
    const input = sendInput();
    const guard = Object.assign(() => {
      guardCalls += 1;
      order.push("guard");
      return true;
    }, { marker: "LOCAL-GUARD-ONLY" });
    expect(await send(input, guard)).toEqual({ status: "completed", reply: "好", eventId: "evt-auth-1" });
    expect(order).toEqual(["guard", "callRpc"]);
    expect(guardCalls).toBe(1);
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0]!.payload).sort()).toEqual(["input", "scope"]);
    const payloadText = JSON.stringify(calls[0]!.payload);
    expect(payloadText).not.toContain("authorizeDispatch");
    expect(payloadText).not.toContain("LOCAL-GUARD-ONLY");
    const sent = calls[0]!.payload.input as Record<string, unknown>;
    expect(sent.text).toBe(input.text);
    expect(sent.history).toEqual(input.history);
    expect(sent.notes).toEqual(input.notes);

    // A callback smuggled as an extra input property is stripped by explicit mapping.
    const extraInput = {
      ...sendInput({ requestId: "req-synthetic-extra" }),
      authorizeDispatch: () => true,
    } as unknown as SendInput;
    expect(await send(extraInput, () => true)).toMatchObject({ status: "completed" });
    expect(calls).toHaveLength(2);
    const second = calls[1]!.payload.input as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(second, "authorizeDispatch")).toBe(false);
    expect(second.requestId).toBe("req-synthetic-extra");

    // Omitting the guard, or passing undefined explicitly, keeps direct callers compatible.
    expect(await driver.send(sendInput({ requestId: "req-synthetic-legacy" }))).toMatchObject({ status: "completed" });
    expect(await send(sendInput({ requestId: "req-synthetic-undef" }), undefined)).toMatchObject({ status: "completed" });
    expect(calls).toHaveLength(4);
  });

  it("回调拒绝、抛出、非布尔、异步值或不可用一律 AUTHORIZATION_UNVERIFIED，零远端调用且消费异步拒绝", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const cases: Array<[string, unknown]> = [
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
      for (const [label, guard] of cases) {
        const { driver, calls } = createHarness(() => ({ status: "completed" }));
        const result = await guardedSend(driver)(sendInput({ requestId: `req-auth-${label}` }), guard as never);
        expect(result, label).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
        expect(calls, label).toHaveLength(0);
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("放行后的通道失败仍是 uncertain 且只调用一次；后来失效只阻止未提交的新发送", async () => {
    const { driver, calls } = createHarness(() => {
      throw Object.assign(new Error("synthetic-tunnel-drop"), { code: "BRIDGE_TIMEOUT" });
    });
    const send = guardedSend(driver);
    expect(await send(sendInput({ requestId: "req-auth-submitted" }), () => true)).toEqual({
      status: "uncertain",
      reason: "RESULT_UNKNOWN",
    });
    expect(calls).toHaveLength(1);
    expect(await send(sendInput({ requestId: "req-auth-later" }), () => false)).toEqual({
      status: "rejected",
      reason: "AUTHORIZATION_UNVERIFIED",
    });
    expect(calls).toHaveLength(1);
  });
});
