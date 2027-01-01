/**
 * Device board pure-model tests: agent grouping (stable, disjoint, complete 6 apps), device merge
 * & honest online states, saved-location verdict branches, AI setup prompts, WorkBuddy tri-state.
 * All fixtures are synthetic.
 */
import { describe, expect, it } from "vitest";
import {
  agentBadgeInfo,
  buildBoardDevices,
  buildLocalAiSetupPrompt,
  buildRemoteAiSetupPrompt,
  checkSavedLocationVerdict,
  classifyBoardAgents,
  classifyWorkbuddyBoardState,
  friendlyLocationErrorMessage,
  isWorkBuddyPairedIdleText,
  listBoardAgentOrder,
  normalizeLocationExecutableInput,
  pickAnchorSessionUid,
  stripWrappingQuotes,
  type LocationCandidate,
} from "../src/client/agent-link/device-board-model.ts";
import type { LinkApp, LinkEntry } from "../src/client/agent-link/api.ts";

function makeEntry(app: LinkApp, overrides: Partial<LinkEntry> = {}): LinkEntry {
  return {
    app,
    installed: true,
    executable: `D:\\sample\\${app}\\run.exe`,
    dataDir: `D:\\sample\\${app}-data`,
    detail: "合成探测结果",
    capabilities: {
      tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
      create: true,
      resume: true,
      context: true,
      observe: true,
      models: [],
    },
    scope: { app, deviceId: "local", profileId: `prof-${app}`, workspace: "D:\\sample\\ws" },
    recommended: null,
    ...overrides,
  };
}

describe("classifyBoardAgents", () => {
  it("入口缺失时固定 6 个应用全部归 missing，顺序稳定且每项 statusLabel 为未识别", () => {
    const result = classifyBoardAgents(undefined);
    expect(result.all.map((item) => item.app)).toEqual([...listBoardAgentOrder()]);
    expect(result.all).toHaveLength(6);
    expect(result.ready).toHaveLength(0);
    expect(result.setup).toHaveLength(0);
    expect(result.missing).toHaveLength(6);
    for (const item of result.missing) {
      expect(item.bucket).toBe("missing");
      expect(item.statusLabel).toBe("未识别");
      expect(item.detail).toBe("尚未完成探测确认");
      expect(item.entry).toBeNull();
      expect(item.readyTiers).toEqual([]);
    }
  });

  it("覆盖 ready / setup / missing 全部分支，分组无重叠、并集等于全部 6 个应用", () => {
    const entries: LinkEntry[] = [
      makeEntry("dsh", { detail: "侧栏本体已核实" }),
      makeEntry("codex", {
        scope: null,
        detail: "已识别到 Codex，等待核验位置",
        capabilities: {
          tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
          create: true,
          resume: true,
          context: true,
          observe: true,
          models: [],
        },
      }),
      makeEntry("antigravity", {
        scope: null,
        capabilities: {
          tiers: { sidebar: "available", background: "unsupported", task: "unknown", connector: "setup" },
          create: true,
          resume: true,
          context: true,
          observe: true,
          models: [],
        },
      }),
      makeEntry("workbuddy", { installed: false, scope: null, detail: "未找到 WorkBuddy 安装" }),
      makeEntry("zcode", { installed: null, scope: null, detail: "" }),
    ];
    const result = classifyBoardAgents(entries);
    expect(result.all.map((item) => item.app)).toEqual(["dsh", "codex", "antigravity", "workbuddy", "zcode", "chatgpt"]);
    expect(result.ready.map((item) => item.app)).toEqual(["dsh", "antigravity"]);
    expect(result.setup.map((item) => item.app)).toEqual(["codex"]);
    expect(result.missing.map((item) => item.app)).toEqual(["workbuddy", "zcode", "chatgpt"]);

    // 无重叠且并集为全部 6 项
    const bucketsApps = [...result.ready, ...result.setup, ...result.missing].map((item) => item.app);
    expect(new Set(bucketsApps).size).toBe(6);
    expect(bucketsApps).toHaveLength(6);

    const byApp = Object.fromEntries(result.all.map((item) => [item.app, item]));
    expect(byApp.dsh).toMatchObject({ bucket: "ready", statusLabel: "已就绪" });
    expect(byApp.dsh?.readyTiers).toEqual([]);
    expect(byApp.antigravity).toMatchObject({ bucket: "ready", statusLabel: "已就绪" });
    expect(byApp.antigravity?.readyTiers).toEqual(["sidebar"]);
    expect(byApp.codex).toMatchObject({ bucket: "setup", statusLabel: "待核验位置" });
    expect(byApp.codex?.detail).toBe("已识别到 Codex，等待核验位置");
    expect(byApp.workbuddy).toMatchObject({ bucket: "missing", statusLabel: "未识别" });
    expect(byApp.workbuddy?.detail).toBe("未找到 WorkBuddy 安装");
    expect(byApp.zcode).toMatchObject({ bucket: "missing", statusLabel: "待探测确认" });
    expect(byApp.zcode?.detail).toBe("尚未完成探测确认");
    expect(byApp.chatgpt).toMatchObject({ bucket: "missing", statusLabel: "未识别" });
  });

  it("installed=true 且 scope 非空即 ready（即使没有可用档位）；installed=true 且 scope 为空但 verified 非空也 ready", () => {
    const withScope = classifyBoardAgents([makeEntry("chatgpt", { installed: true, scope: { app: "chatgpt", deviceId: "local", profileId: "p", workspace: "D:\\sample\\ws" } })]);
    expect(withScope.all.find((item) => item.app === "chatgpt")).toMatchObject({ bucket: "ready", statusLabel: "已就绪" });
    expect(withScope.all.find((item) => item.app === "chatgpt")?.readyTiers).toEqual([]);

    const verifiedOnly = classifyBoardAgents([makeEntry("workbuddy", {
      scope: null,
      capabilities: {
        tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "available" },
        create: false,
        resume: false,
        context: false,
        observe: false,
        models: [],
      },
    })]);
    const wb = verifiedOnly.all.find((item) => item.app === "workbuddy");
    expect(wb).toMatchObject({ bucket: "ready", statusLabel: "已就绪" });
    expect(wb?.readyTiers).toEqual(["connector"]);
  });

  it("每个应用都有稳定品牌徽标（简称/主色/浅底色）", () => {
    const dsh = agentBadgeInfo("dsh");
    expect(dsh.label).toBe("DeepSeek Harness（本体）");
    expect(dsh.shortMark).toBe("DS");
    expect(dsh.color).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(dsh.bg).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(agentBadgeInfo("codex").shortMark).toBe("CX");
    expect(agentBadgeInfo("codex").groupLabel).toBe("ChatGPT");
    expect(agentBadgeInfo("chatgpt").shortMark).toBe("GPT");
    expect(agentBadgeInfo("antigravity").shortMark).toBe("AG");
    expect(agentBadgeInfo("workbuddy").shortMark).toBe("WB");
    expect(agentBadgeInfo("zcode").shortMark).toBe("ZC");
  });
});

describe("buildBoardDevices", () => {
  const catalogDevices = [
    { deviceId: "local", label: "本机", online: true },
    { deviceId: "dev-a", label: "工作室电脑", online: true },
    { deviceId: "dev-b", label: "离线电脑", online: false },
    { deviceId: "dev-c", label: "待确认电脑", online: true, onlineState: "unverified" as const },
    { deviceId: "dev-a", label: "重复项", online: false },
  ];
  const stations = [
    { nodeId: "dev-a", name: "工作室节点", lastProbeStatus: "ready", lastProbeDetail: "握手正常", lastProbeAt: "2026-12-29T10:00:00.000Z", enabled: true },
    { nodeId: "node-only", name: "仅驻点节点", lastProbeStatus: "ready", lastProbeDetail: "握手记录", lastProbeAt: "2026-12-29T10:01:00.000Z", enabled: true },
    { nodeId: "node-off", name: "离线驻点", lastProbeStatus: "offline", lastProbeDetail: "SSH 不可达", enabled: true },
    { nodeId: "node-disabled", name: "已停用驻点", lastProbeStatus: "ready", enabled: false },
  ];

  it("本机永远排第一；按 deviceId 去重；合并 stations 中未出现在 catalog 的节点", () => {
    const devices = buildBoardDevices(catalogDevices, stations);
    expect(devices.map((device) => device.deviceId)).toEqual(["local", "dev-a", "dev-b", "dev-c", "node-only", "node-off", "node-disabled"]);
    expect(devices[0]).toMatchObject({ deviceId: "local", label: "本机", onlineState: "online", statusLabel: "在线", isLocal: true });
    expect(devices.filter((device) => device.deviceId === "dev-a")).toHaveLength(1);
    expect(devices.find((device) => device.deviceId === "dev-a")?.label).toBe("工作室电脑");
    expect(devices.find((device) => device.deviceId === "node-only")?.label).toBe("仅驻点节点");
  });

  it("online / offline / unverified 三态如实映射：offline 绝不显示在线；仅 stations ready 最多标待确认", () => {
    const byId = Object.fromEntries(buildBoardDevices(catalogDevices, stations).map((device) => [device.deviceId, device]));
    expect(byId["dev-a"]).toMatchObject({ onlineState: "online", statusLabel: "在线" });
    expect(byId["dev-a"]?.detail).toContain("握手正常");
    expect(byId["dev-b"]).toMatchObject({ onlineState: "offline", statusLabel: "离线" });
    expect(byId["dev-c"]).toMatchObject({ onlineState: "unverified", statusLabel: "待确认" });
    expect(byId["node-only"]).toMatchObject({ onlineState: "unverified", statusLabel: "待确认" });
    expect(byId["node-only"]?.detail).toBe("已握手，待确认 Agent 在线");
    expect(byId["node-off"]).toMatchObject({ onlineState: "offline", statusLabel: "离线" });
    expect(byId["node-off"]?.detail).toBe("SSH 不可达");
    expect(byId["node-disabled"]).toMatchObject({ onlineState: "offline", statusLabel: "离线" });
  });

  it("无 catalog 设备时本机仍排第一标在线；catalog 明确 offline 时本机也如实离线", () => {
    const onlyLocal = buildBoardDevices(undefined, null);
    expect(onlyLocal).toHaveLength(1);
    expect(onlyLocal[0]).toMatchObject({ deviceId: "local", label: "本机", onlineState: "online", statusLabel: "在线", isLocal: true });
    const offlineLocal = buildBoardDevices([{ deviceId: "local", label: "本机", online: false }], []);
    expect(offlineLocal[0]).toMatchObject({ onlineState: "offline", statusLabel: "离线", isLocal: true });
  });
});

describe("checkSavedLocationVerdict（与既有 checkSavedLocation 逐分支等价）", () => {
  const candidate: LocationCandidate = {
    app: "codex",
    label: "Codex 合成",
    deviceId: "local",
    executable: "C:\\Demo\\App\\codex.exe",
    dataDir: "C:\\Demo\\Data",
  };

  function catalogWith(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      devices: [{ deviceId: "local", label: "本机", online: true }],
      entries: [{
        app: "codex",
        installed: true,
        executable: "C:\\Demo\\App\\codex.exe",
        dataDir: "C:\\Demo\\Data",
        detail: "合成位置校验通过",
        capabilities: { tiers: {}, create: true, resume: true, context: true, observe: true, models: [] },
        scope: { app: "codex", deviceId: "local", profileId: "prof-codex", workspace: "C:\\Demo\\WS" },
        recommended: null,
        ...overrides,
      }],
      directReady: false,
      commandReady: false,
    };
  }

  it("正常通过；大小写与正斜杠等价通过", () => {
    expect(checkSavedLocationVerdict(candidate, catalogWith())).toEqual({ ok: true, applyResponseCatalog: true, message: "" });
    const normalized = catalogWith({ executable: "c:/demo/app/CODEX.exe", dataDir: "C:/DEMO/data" });
    expect(checkSavedLocationVerdict(candidate, normalized)).toEqual({ ok: true, applyResponseCatalog: true, message: "" });
  });

  it("同目录另一个 exe 或 dataDir 不符拒绝", () => {
    const wrongExe = checkSavedLocationVerdict(candidate, catalogWith({ executable: "C:\\Demo\\App\\other.exe" }));
    expect(wrongExe.ok).toBe(false);
    expect(wrongExe.applyResponseCatalog).toBe(false);
    expect(wrongExe.message).toContain("程序位置与提交的候选不一致");
    const wrongData = checkSavedLocationVerdict(candidate, catalogWith({ dataDir: "C:\\Demo\\OtherData" }));
    expect(wrongData.ok).toBe(false);
    expect(wrongData.message).toContain("数据目录与提交的候选不一致");
  });

  it("scope 为 null 拒绝；有 detail 用 detail，无 detail 用默认文案；applyResponseCatalog 为 true", () => {
    const withDetail = checkSavedLocationVerdict(candidate, catalogWith({ scope: null, detail: "未找到配置目录" }));
    expect(withDetail).toEqual({ ok: false, applyResponseCatalog: true, message: "本机位置校验未通过：未找到配置目录" });
    const noDetail = checkSavedLocationVerdict(candidate, catalogWith({ scope: null, detail: "" }));
    expect(noDetail.ok).toBe(false);
    expect(noDetail.applyResponseCatalog).toBe(true);
    expect(noDetail.message).toBe("本机位置校验未通过：服务端未核实「Codex 合成」的候选位置，未确认已保存。");
  });

  it("scope 无效 / app 或 deviceId 不符 / profileId 或 workspace 为空 / installed 非 true 全部拒绝", () => {
    expect(checkSavedLocationVerdict(candidate, catalogWith({ scope: "bad" })).message).toContain("核验范围无效");
    expect(checkSavedLocationVerdict(candidate, catalogWith({ scope: { app: "zcode", deviceId: "local", profileId: "p", workspace: "w" } })).message).toContain("属于其他应用");
    expect(checkSavedLocationVerdict(candidate, catalogWith({ scope: { app: "codex", deviceId: "remote-1", profileId: "p", workspace: "w" } })).message).toContain("不属于本机设备");
    expect(checkSavedLocationVerdict(candidate, catalogWith({ scope: { app: "codex", deviceId: "local", profileId: "", workspace: "w" } })).message).toContain("核验范围不完整");
    expect(checkSavedLocationVerdict(candidate, catalogWith({ scope: { app: "codex", deviceId: "local", profileId: "p", workspace: "   " } })).message).toContain("核验范围不完整");
    const notInstalled = checkSavedLocationVerdict(candidate, catalogWith({ installed: false }));
    expect(notInstalled.ok).toBe(false);
    expect(notInstalled.message).toContain("未确认已安装");
  });

  it("entries 缺项 / 重复拒绝；返回非对象格式拒绝", () => {
    const missing = checkSavedLocationVerdict(candidate, { entries: [] });
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain("缺少「Codex 合成」的条目");
    const duplicated = checkSavedLocationVerdict(candidate, { entries: [{ app: "codex" }, { app: "codex" }] });
    expect(duplicated.ok).toBe(false);
    expect(duplicated.message).toContain("多个「Codex 合成」条目");
    for (const malformed of [null, "text", 42, { entries: "no" }, { entries: [{ app: 123 }] }, []]) {
      const verdict = checkSavedLocationVerdict(candidate, malformed);
      expect(verdict.ok).toBe(false);
      expect(verdict.applyResponseCatalog).toBe(false);
      expect(verdict.message).toBe("本机位置校验未通过：返回的探测结果格式无效，未确认已保存。");
    }
  });
});

describe("AI 代配提示词", () => {
  const forbidden = ["UTF-8", "您", "Owner", ".mcp.json"];

  it("本机提示词含关键真实指引且不含禁词", () => {
    const prompt = buildLocalAiSetupPrompt();
    expect(prompt).toContain("mcp.json");
    expect(prompt).toContain("不带点");
    expect(prompt).toContain("信任");
    expect(prompt).toContain("superfish-link");
    expect(prompt).toContain("mcpServers");
    expect(prompt).toContain("cordis.patch.yml");
    expect(prompt).toContain("编造");
    expect(prompt).toContain("不要打印");
    expect(prompt).toContain("WorkBuddy");
    expect(prompt).toContain("DeepSeek Harness");
    for (const word of forbidden) expect(prompt).not.toContain(word);
    // P1-6：设置页给 AI 的提示词只做设备/连接/提示词，不提绑定会话，且按钮名与看板真实按钮一致。
    expect(prompt).toContain("设备与 Agent");
    expect(prompt).toContain("生成接入提示词");
    expect(prompt).toContain("生成 MCP 接入提示词");
    expect(prompt).toContain("检测连接");
    expect(prompt).not.toContain("绑定到会话");
    expect(prompt).not.toContain("保存绑定");
    expect(prompt).not.toContain("请先选择接收任务的会话");
    expect(prompt).not.toContain("生成接入指令」");
  });

  it("远端提示词含关键真实指引且不含禁词；contextSummary 可选拼在末尾", () => {
    const prompt = buildRemoteAiSetupPrompt();
    expect(prompt).toContain("OpenSSH");
    expect(prompt).toContain("测试并添加设备");
    expect(prompt).toContain("握手");
    expect(prompt).toContain("SSH 密钥");
    expect(prompt).toContain("不要向用户索要或收集密码");
    expect(prompt).toContain("设置 → 设备与 Agent");
    for (const word of forbidden) expect(prompt).not.toContain(word);

    const localWithContext = buildLocalAiSetupPrompt("当前已接入：工作室节点");
    expect(localWithContext).toContain("当前已接入：工作室节点");
    expect(localWithContext.startsWith(buildLocalAiSetupPrompt())).toBe(true);
    const remoteWithContext = buildRemoteAiSetupPrompt("当前已接入：工作室节点");
    expect(remoteWithContext).toContain("当前已接入：工作室节点");
    expect(buildLocalAiSetupPrompt("   ")).toBe(buildLocalAiSetupPrompt());
  });
});

describe("classifyWorkbuddyBoardState", () => {
  const workbuddyEntry = (connector: "available" | "setup" | "unknown" | "unsupported") => makeEntry("workbuddy", {
    capabilities: {
      tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector },
      create: false,
      resume: false,
      context: false,
      observe: false,
      models: [],
    },
  });

  it("三态与失败优先分支", () => {
    expect(classifyWorkbuddyBoardState(workbuddyEntry("available"), null)).toBe("ready");
    expect(classifyWorkbuddyBoardState(workbuddyEntry("available"), undefined)).toBe("ready");
    expect(classifyWorkbuddyBoardState(workbuddyEntry("setup"), null)).toBe("unpaired");
    expect(classifyWorkbuddyBoardState(null, null)).toBe("unpaired");
    expect(classifyWorkbuddyBoardState(undefined, undefined)).toBe("unpaired");

    // 显式检查失败优先于旧 catalog 的 available：绝不假报 ready。
    expect(classifyWorkbuddyBoardState(workbuddyEntry("available"), "尚未配对，请先生成接入提示词")).toBe("unpaired");
    expect(classifyWorkbuddyBoardState(workbuddyEntry("available"), "已配对，但专用会话当前没在接单")).toBe("paired-idle");
    expect(classifyWorkbuddyBoardState(workbuddyEntry("available"), "握手后未能保持可用状态")).toBe("paired-idle");
    expect(classifyWorkbuddyBoardState(workbuddyEntry("available"), "")).toBe("unpaired");
    expect(classifyWorkbuddyBoardState(null, "已配对但当前离线")).toBe("paired-idle");
    expect(classifyWorkbuddyBoardState(null, "网络异常")).toBe("unpaired");
  });

  it("isWorkBuddyPairedIdleText 精确识别配对暂停标志且不误判「尚未配对/未配对」", () => {
    expect(isWorkBuddyPairedIdleText("核验失败：已配对，但 WorkBuddy 专用会话当前没有在领取等待，暂不可接单。")).toBe(true);
    expect(isWorkBuddyPairedIdleText("核验失败：配对已确认，但 WorkBuddy 专用会话尚未开始领取等待，暂不可接单。")).toBe(true);
    expect(isWorkBuddyPairedIdleText("握手后未能保持可用状态")).toBe(true);
    expect(isWorkBuddyPairedIdleText("尚未配对。请由本人在 SuperFish 点击生成配对码")).toBe(false);
    expect(isWorkBuddyPairedIdleText("未配对。请由本人先配对")).toBe(false);
    expect(isWorkBuddyPairedIdleText("配对")).toBe(false);
    expect(isWorkBuddyPairedIdleText("")).toBe(false);
    expect(isWorkBuddyPairedIdleText(null)).toBe(false);
  });

  it("P1-1：无 lastProbeFailedMessage 时读 entry.detail 识别真实 200 catalog 的 paired-idle（含「配对已确认」分支）", () => {
    const withDetail = (detail: string, connector: "unknown" | "available" = "unknown") => ({
      ...workbuddyEntry(connector),
      detail,
    });
    expect(classifyWorkbuddyBoardState(withDetail("已在系统登记中找到程序；核验失败：已配对，但 WorkBuddy 专用会话当前没有在领取等待，暂不可接单。"), null)).toBe("paired-idle");
    // 后端刚确认配对但未 claim 的报错不含「已配对」三字，也要识别为 paired-idle。
    expect(classifyWorkbuddyBoardState(withDetail("核验失败：配对已确认，但 WorkBuddy 专用会话尚未开始领取等待，暂不可接单。"), undefined)).toBe("paired-idle");
    expect(classifyWorkbuddyBoardState(withDetail("核验失败：尚未配对。请由本人点击生成配对码"))).toBe("unpaired");
    expect(classifyWorkbuddyBoardState(withDetail("WorkBuddy 合成发现"))).toBe("unpaired");
    expect(classifyWorkbuddyBoardState(withDetail("核验失败：已配对，但 WorkBuddy 专用会话当前没有在领取等待", "available"))).toBe("ready");
  });

  it("P1-1：最新 lastProbeFailedMessage 明确为「尚未配对」时优先返回 unpaired，不被旧 detail 的「已配对」带偏", () => {
    const staleEntry = {
      ...workbuddyEntry("unknown"),
      detail: "核验失败：已配对，但 WorkBuddy 专用会话当前没有在领取等待，暂不可接单。",
    };
    expect(classifyWorkbuddyBoardState(staleEntry, "尚未配对。请由本人在 SuperFish 点击生成配对码")).toBe("unpaired");
    expect(classifyWorkbuddyBoardState(staleEntry, "网络超时")).toBe("unpaired");
    expect(classifyWorkbuddyBoardState(staleEntry, "已配对，但握手后未能保持可用状态")).toBe("paired-idle");
  });
});

describe("classifyBoardAgents 本机 dsh 恒原生已连接", () => {
  it("dsh 在 scope=null、四档 unknown 时仍归 ready 且 statusLabel 为原生已连接（isLocal: true），detail 不含待核验误导", () => {
    const result = classifyBoardAgents([
      makeEntry("dsh", {
        scope: null,
        detail: "已识别到该应用，尚未核验位置或可用档位",
        capabilities: {
          tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
          create: false,
          resume: false,
          context: false,
          observe: false,
          models: [],
        },
      }),
    ], { isLocal: true });
    const dsh = result.all.find((item) => item.app === "dsh")!;
    expect(dsh.bucket).toBe("ready");
    expect(dsh.statusLabel).toBe("原生已连接");
    expect(dsh.detail).not.toContain("尚未核验");
    expect(result.ready.map((item) => item.app)).toContain("dsh");
    expect(result.setup.map((item) => item.app)).not.toContain("dsh");
  });

  it("P2-6：isLocal=true 时 dsh 即使 installed=null/false 或 entry 缺失也一致归 ready「原生已连接」；非本机 installed=false 仍 missing", () => {
    const installedNull = classifyBoardAgents([makeEntry("dsh", { installed: null, scope: null })], { isLocal: true });
    expect(installedNull.all.find((item) => item.app === "dsh")).toMatchObject({ bucket: "ready", statusLabel: "原生已连接" });

    const localNotInstalled = classifyBoardAgents([makeEntry("dsh", { installed: false, scope: null })], { isLocal: true });
    expect(localNotInstalled.all.find((item) => item.app === "dsh")).toMatchObject({ bucket: "ready", statusLabel: "原生已连接" });
    expect(localNotInstalled.ready.some((item) => item.app === "dsh")).toBe(true);
    expect(localNotInstalled.missing.some((item) => item.app === "dsh")).toBe(false);

    const entryMissingLocal = classifyBoardAgents([], { isLocal: true });
    const localDsh = entryMissingLocal.all.find((item) => item.app === "dsh")!;
    expect(localDsh).toMatchObject({ bucket: "ready", statusLabel: "原生已连接", entry: null });
    expect(entryMissingLocal.missing.some((item) => item.app === "dsh")).toBe(false);

    const nonLocalNotInstalled = classifyBoardAgents([makeEntry("dsh", { installed: false, scope: null })]);
    expect(nonLocalNotInstalled.all.find((item) => item.app === "dsh")).toMatchObject({ bucket: "missing", statusLabel: "未识别" });
    const nonLocalMissing = classifyBoardAgents([], { isLocal: false });
    expect(nonLocalMissing.all.find((item) => item.app === "dsh")).toMatchObject({ bucket: "missing", statusLabel: "未识别" });
  });

  it("默认 1 参调用（不传 isLocal:true）或 isLocal:false 时 dsh 不返回原生已连接，按普通分类规则归组", () => {
    const scopeNullDsh = makeEntry("dsh", {
      scope: null,
      detail: "已识别到 dsh，等待核验位置",
      capabilities: {
        tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
        create: true,
        resume: true,
        context: true,
        observe: true,
        models: [],
      },
    });
    for (const result of [classifyBoardAgents([scopeNullDsh]), classifyBoardAgents([scopeNullDsh], { isLocal: false })]) {
      const dsh = result.all.find((item) => item.app === "dsh")!;
      expect(dsh.statusLabel).not.toBe("原生已连接");
      expect(dsh.bucket).toBe("setup");
      expect(dsh.statusLabel).toBe("待核验位置");
      expect(result.ready.some((item) => item.app === "dsh")).toBe(false);
      expect(result.setup.some((item) => item.app === "dsh")).toBe(true);
    }

    // 远端 dsh 若已有 scope 证据，按普通规则归 ready「已就绪」，仍不标「原生已连接」。
    const withScope = classifyBoardAgents([makeEntry("dsh", { scope: { app: "dsh", deviceId: "dev-remote", profileId: "p-r", workspace: "D:\\sample\\ws" } })]);
    expect(withScope.all.find((item) => item.app === "dsh")).toMatchObject({ bucket: "ready", statusLabel: "已就绪" });

    // 非本机 dsh installed === false 仍归 missing（不会冒充本机原生已连接）。
    const remoteNotInstalled = classifyBoardAgents([makeEntry("dsh", { installed: false, scope: null })], { isLocal: false });
    expect(remoteNotInstalled.all.find((item) => item.app === "dsh")).toMatchObject({ bucket: "missing", statusLabel: "未识别" });
  });
});

describe("pickAnchorSessionUid", () => {
  const WS_PATH = "D:\\sample\\ws";

  it("空列表、null、undefined 返回 null", () => {
    expect(pickAnchorSessionUid([])).toBeNull();
    expect(pickAnchorSessionUid(null)).toBeNull();
    expect(pickAnchorSessionUid(undefined)).toBeNull();
  });

  it("P1-7：只挑 host 为 dsh、cwd 非空、非 closed/lost 且有 uid 的第一条，跳过 cwd:null/空串与非 dsh host", () => {
    const list = [
      { sessionUid: "closed-1", host: "dsh", status: "closed", cwd: WS_PATH },
      { sessionUid: "lost-1", host: "dsh", status: "lost", cwd: WS_PATH },
      { sessionUid: "null-cwd", host: "dsh", status: "active", cwd: null },
      { sessionUid: "empty-cwd", host: "dsh", status: "active", cwd: "" },
      { sessionUid: "blank-cwd", host: "dsh", status: "active", cwd: "   " },
      { sessionUid: "no-cwd-field", host: "dsh", status: "active" },
      { sessionUid: "other-host", host: "codex", status: "active", cwd: WS_PATH },
      { sessionUid: "no-host", status: "active", cwd: WS_PATH },
      { sessionUid: "   ", host: "dsh", status: "active", cwd: WS_PATH },
      { sessionUid: "", host: "dsh", status: "active", cwd: WS_PATH },
      { sessionUid: "active-ok", host: "dsh", status: "idle", cwd: "D:\\Work\\Second" },
      { sessionUid: "second-ok", host: "dsh", status: "active", cwd: WS_PATH },
    ];
    expect(pickAnchorSessionUid(list)).toBe("active-ok");
    expect(pickAnchorSessionUid([{ sessionUid: "no-status", host: "dsh", cwd: WS_PATH }])).toBe("no-status");
    expect(pickAnchorSessionUid([{ sessionUid: "c", host: "dsh", status: "closed", cwd: WS_PATH }])).toBeNull();
    expect(pickAnchorSessionUid([{ sessionUid: "nc", host: "dsh", status: "active", cwd: null }])).toBeNull();
  });

  it("P1-7：exclude 黑名单中的 uid 被跳过，自动顺延到下一条可用候选；全被排除时返回 null", () => {
    const list = [
      { sessionUid: "ses_first", host: "dsh", status: "active", cwd: "D:\\Work\\One" },
      { sessionUid: "ses_second", host: "dsh", status: "idle", cwd: "D:\\Work\\Two" },
    ];
    expect(pickAnchorSessionUid(list)).toBe("ses_first");
    expect(pickAnchorSessionUid(list, new Set(["ses_first"]))).toBe("ses_second");
    expect(pickAnchorSessionUid(list, new Set(["ses_first", "ses_second"]))).toBeNull();
  });
});

describe("stripWrappingQuotes", () => {
  it("剥除首尾直引号、弯引号与首尾混排引号，不动中间字符", () => {
    expect(stripWrappingQuotes('  "C:\\Apps\\Demo\\app.exe"  ')).toBe("C:\\Apps\\Demo\\app.exe");
    expect(stripWrappingQuotes("“D:\\Work\\Demo”")).toBe("D:\\Work\\Demo");
    expect(stripWrappingQuotes('"C:\\Apps\\WorkBuddy\\WorkBuddy.exe”')).toBe("C:\\Apps\\WorkBuddy\\WorkBuddy.exe");
    expect(stripWrappingQuotes("'“C:\\Apps\\a.exe”’")).toBe("C:\\Apps\\a.exe");
    expect(stripWrappingQuotes('\'  “C:\\Apps\\b.exe"  \'')).toBe("C:\\Apps\\b.exe");
    expect(stripWrappingQuotes("")).toBe("");
    expect(stripWrappingQuotes("  “”  ")).toBe("");
    expect(stripWrappingQuotes('"')).toBe("");
    expect(stripWrappingQuotes('C:\\Apps\\"inner"\\app.exe')).toBe('C:\\Apps\\"inner"\\app.exe');
  });
});

describe("normalizeLocationExecutableInput", () => {
  it("目录路径自动补官方 .exe 名称（含 dsh / codex 特殊名称），尾部分隔符不重复", () => {
    expect(normalizeLocationExecutableInput('“C:\\DemoTools\\Antigravity”', "antigravity")).toBe("C:\\DemoTools\\Antigravity\\Antigravity.exe");
    expect(normalizeLocationExecutableInput('"D:\\Apps\\DeepSeek Harness\\"', "dsh")).toBe("D:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe");
    expect(normalizeLocationExecutableInput("D:\\Apps\\Codex", "codex")).toBe("D:\\Apps\\Codex\\codex.exe");
    expect(normalizeLocationExecutableInput("C:/Apps/ZCode/", "zcode")).toBe("C:/Apps/ZCode\\ZCode.exe");
    expect(normalizeLocationExecutableInput("D:\\Apps\\WB", "workbuddy")).toBe("D:\\Apps\\WB\\WorkBuddy.exe");
    expect(normalizeLocationExecutableInput("D:\\Apps\\ChatGPT", "chatgpt")).toBe("D:\\Apps\\ChatGPT\\ChatGPT.exe");
  });

  it("已是 .exe（忽略大小写）不重复补扩展名，原样返回清洗后字符串；空输入返回空串", () => {
    expect(normalizeLocationExecutableInput('"C:\\Demo\\custom.EXE”', "dsh")).toBe("C:\\Demo\\custom.EXE");
    expect(normalizeLocationExecutableInput("  'C:\\Demo\\codex.exe'  ", "codex")).toBe("C:\\Demo\\codex.exe");
    expect(normalizeLocationExecutableInput("   ", "codex")).toBe("");
    expect(normalizeLocationExecutableInput('"”', "codex")).toBe("");
  });
});

describe("friendlyLocationErrorMessage", () => {
  it("剥离叠层前缀、隐藏英文参数名并润色路径提示，绝不含 executable / dataDir", () => {
    const msg = friendlyLocationErrorMessage("本机位置校验未通过：安装位置或数据目录校验未通过：参数 executable 必须是合法的本机可执行文件路径。");
    expect(msg).not.toContain("executable");
    expect(msg).not.toContain("dataDir");
    expect(msg.match(/校验未通过：/g)).toHaveLength(1);
    expect(msg).toContain("程序位置");
    expect(msg).toContain("安装文件夹");
    expect(msg).toContain(".exe");

    const dataMsg = friendlyLocationErrorMessage("本机位置校验未通过：参数 dataDir 必须是合法的本机绝对路径");
    expect(dataMsg).not.toContain("dataDir");
    expect(dataMsg).not.toContain("executable");
    expect(dataMsg).toContain("数据目录");
    expect(dataMsg).toContain("绝对路径");
  });

  it("本机连接通道拒绝手输时给出接入提示词指引；嵌套 executablePath 也不泄露子串", () => {
    const channelMsg = friendlyLocationErrorMessage("本机位置校验未通过：本机连接通道不接受手输程序路径参数 executable");
    expect(channelMsg).toContain("接入提示词");
    expect(channelMsg).not.toContain("executable");
    expect(channelMsg).not.toContain("dataDir");
    const nested = friendlyLocationErrorMessage("字段 executablePath 与 dataDirExtra 不合法");
    expect(nested).not.toContain("executable");
    expect(nested).not.toContain("dataDir");
  });
});
