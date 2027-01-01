/**
 * Session link submit pure-logic tests: evaluateSessionLinkDraft guard order & exact reasons,
 * unchanged-binding idempotency, buildLinkBindInput, submitSessionExternalLink messages,
 * and createSessionLinkSubmitter duplicate-creation prevention. All fixtures are synthetic.
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildLinkBindInput,
  createDefaultSessionLinkPorts,
  createSessionLinkSubmitter,
  evaluateSessionLinkDraft,
  submitSessionExternalLink,
  type LinkDraftContext,
  type SessionLinkDraft,
  type SessionLinkPorts,
  type SidebarResolveInput,
} from "../src/client/agent-link/session-link-submit.ts";
import {
  linkAccountNeedsConfirmation,
  type LinkApp,
  type LinkBinding,
  type LinkCatalog,
  type LinkEntry,
  type LinkTarget,
} from "../src/client/agent-link/api.ts";

const WS = "D:\\sample\\ws";
const UID = "ses_test_1";

function makeCaps(overrides: Partial<LinkEntry["capabilities"]> = {}): LinkEntry["capabilities"] {
  return {
    tiers: { sidebar: "unsupported", background: "available", task: "unknown", connector: "setup" },
    create: true,
    resume: true,
    context: true,
    observe: true,
    models: ["codex-1", "codex-2"],
    ...overrides,
  };
}

function makeEntry(app: LinkApp, overrides: Partial<LinkEntry> = {}): LinkEntry {
  return {
    app,
    installed: true,
    executable: `D:\\sample\\${app}\\run.exe`,
    dataDir: `D:\\sample\\${app}-data`,
    detail: "合成驱动已读取",
    capabilities: makeCaps(),
    scope: { app, deviceId: "local", profileId: `prof-${app}`, workspace: WS },
    recommended: "background",
    ...overrides,
  };
}

function makeCatalog(entries: readonly LinkEntry[], overrides: Partial<LinkCatalog> = {}): LinkCatalog {
  return {
    devices: [{ deviceId: "local", label: "本机", online: true }],
    entries,
    commandReady: true,
    directReady: true,
    ...overrides,
  };
}

const CODEX_ENTRY = makeEntry("codex");
const ZCODE_ENTRY = makeEntry("zcode", {
  capabilities: makeCaps({
    tiers: { sidebar: "available", background: "unknown", task: "unsupported", connector: "setup" },
    models: ["zc-1", "zc-2"],
  }),
  recommended: "sidebar",
});
const CATALOG = makeCatalog([CODEX_ENTRY, ZCODE_ENTRY]);

function baseCtx(overrides: Partial<LinkDraftContext> = {}): LinkDraftContext {
  return {
    catalog: CATALOG,
    catalogLoaded: true,
    binding: null,
    bindingLoaded: true,
    bindingError: false,
    bindingLoading: false,
    ...overrides,
  };
}

function baseDraft(overrides: Partial<SessionLinkDraft> = {}): SessionLinkDraft {
  return {
    deviceId: "local",
    app: "codex",
    linkMode: "command",
    tier: "background",
    model: "",
    targetMode: "new",
    nativeId: null,
    targetTitle: "新目标会话",
    keepContext: true,
    accountConfirmed: true,
    ...overrides,
  };
}

function makeBinding(overrides: Partial<LinkBinding> = {}): LinkBinding {
  return {
    sessionUid: UID,
    generation: 4,
    deviceId: "local",
    app: "codex",
    profileId: "prof-codex",
    workspace: WS,
    nativeId: null,
    title: "同一标题",
    tier: "background",
    mode: "command",
    model: "codex-1",
    keepContext: true,
    status: "ready",
    ...overrides,
  };
}

function okResult<T>(data: T): { ok: true; data: T; durationMs: number; ts: string } {
  return { ok: true, data, durationMs: 1, ts: "2026-12-29T00:00:00.000Z" };
}

function failResult(message: string, code = "TEST_FAIL"): { ok: false; code: string; message: string } {
  return { ok: false, code, message };
}

function makePorts(overrides: Record<string, unknown> = {}): SessionLinkPorts {
  const base: Record<string, unknown> = {
    getLinkCatalog: vi.fn(async () => failResult("unused")),
    getLinkBinding: vi.fn(async () => failResult("unused")),
    probeLinkDevice: vi.fn(async () => failResult("unused")),
    findLinkTargets: vi.fn(async () => failResult("unused")),
    bindLink: vi.fn(async () => failResult("unused")),
    unbindLink: vi.fn(async () => failResult("unused")),
  };
  return { ...base, ...overrides } as unknown as SessionLinkPorts;
}

const TARGETS: readonly LinkTarget[] = [
  { app: "codex", deviceId: "local", profileId: "prof-codex", workspace: WS, nativeId: "nat-1", title: "旧会话" },
];

describe("evaluateSessionLinkDraft 守卫顺序与 reason 文案", () => {
  it("绑定未读取/出错/加载中一律阻断，self 与外部模式同一规则", () => {
    for (const ctx of [
      baseCtx({ bindingLoaded: false }),
      baseCtx({ bindingError: true }),
      baseCtx({ bindingLoading: true }),
    ]) {
      const ev = evaluateSessionLinkDraft(baseDraft(), ctx);
      expect(ev.ok).toBe(false);
      expect(ev.reason).toBe("尚未读取到当前绑定，暂不能保存");
    }
    const selfEv = evaluateSessionLinkDraft(baseDraft({ linkMode: "self" }), baseCtx({ bindingLoaded: false }));
    expect(selfEv.ok).toBe(false);
    expect(selfEv.reason).toBe("尚未读取到当前绑定，暂不能保存");
  });

  it("目录未读取/为空/无对应应用条目 → 尚未读取到该能力的探测结果", () => {
    for (const ctx of [
      baseCtx({ catalogLoaded: false }),
      baseCtx({ catalog: null }),
      baseCtx({ catalog: makeCatalog([ZCODE_ENTRY]) }),
    ]) {
      const ev = evaluateSessionLinkDraft(baseDraft({ app: "codex" }), ctx);
      expect(ev.ok).toBe(false);
      expect(ev.reason).toBe("尚未读取到该能力的探测结果");
    }
  });

  it("scope 为空 → 尚未完成程序/配置域核验，无法绑定", () => {
    const noScope = makeEntry("codex", { scope: null });
    const ev = evaluateSessionLinkDraft(baseDraft(), baseCtx({ catalog: makeCatalog([noScope, ZCODE_ENTRY]) }));
    expect(ev.ok).toBe(false);
    expect(ev.reason).toBe("尚未完成程序/配置域核验，无法绑定");
  });

  it("指挥通道未就绪 → 默认指挥当前未确认可用；程序穿透未就绪 → 程序直传当前未确认可用", () => {
    const cmd = evaluateSessionLinkDraft(baseDraft({ linkMode: "command" }), baseCtx({ catalog: makeCatalog([CODEX_ENTRY], { commandReady: false }) }));
    expect(cmd.ok).toBe(false);
    expect(cmd.reason).toBe("默认指挥当前未确认可用");
    const direct = evaluateSessionLinkDraft(baseDraft({ linkMode: "direct" }), baseCtx({ catalog: makeCatalog([CODEX_ENTRY], { directReady: false }) }));
    expect(direct.ok).toBe(false);
    expect(direct.reason).toBe("程序直传当前未确认可用");
  });

  it("档位为空或证据非 available → 对应阻断原因", () => {
    const empty = evaluateSessionLinkDraft(baseDraft({ tier: "" }), baseCtx());
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe("请选择已验证可用的档位");
    const bad = evaluateSessionLinkDraft(baseDraft({ tier: "task" }), baseCtx());
    expect(bad.ok).toBe(false);
    expect(bad.reason).toBe("所选档位尚未验证可用");
  });

  it("目标模型不在 capabilities.models 内 → 目标模型已失效…", () => {
    const ev = evaluateSessionLinkDraft(baseDraft({ model: "codex-gone" }), baseCtx());
    expect(ev.ok).toBe(false);
    expect(ev.reason).toBe("目标模型已失效，请重新选择目标模型，或明确选择「由目标应用决定」");
  });

  it("不支持新建目标；existing 缺 nativeId 或不在 targetOptions 内 → 请选择原会话…", () => {
    const noCreate = makeEntry("codex", { capabilities: makeCaps({ create: false }) });
    const newEv = evaluateSessionLinkDraft(baseDraft({ targetMode: "new" }), baseCtx({ catalog: makeCatalog([noCreate]) }));
    expect(newEv.ok).toBe(false);
    expect(newEv.reason).toBe("该应用当前不支持新建目标");

    const existingNull = evaluateSessionLinkDraft(baseDraft({ targetMode: "existing", nativeId: null }), baseCtx());
    expect(existingNull.ok).toBe(false);
    expect(existingNull.reason).toBe("请选择原会话，或明确选择新建目标");

    const existingMissing = evaluateSessionLinkDraft(
      baseDraft({ targetMode: "existing", nativeId: "nat-unknown", targetTitle: "旧会话" }),
      baseCtx({ targetOptions: TARGETS }),
    );
    expect(existingMissing.ok).toBe(false);
    expect(existingMissing.reason).toBe("请选择原会话，或明确选择新建目标");

    const existingInOptions = evaluateSessionLinkDraft(
      baseDraft({ targetMode: "existing", nativeId: "nat-1", targetTitle: "旧会话" }),
      baseCtx({ targetOptions: TARGETS }),
    );
    expect(existingInOptions.ok).toBe(true);
    expect(existingInOptions.reason).toBeNull();
  });

  it("会话标题为空 → 请填写会话标题", () => {
    const ev = evaluateSessionLinkDraft(baseDraft({ targetTitle: "   " }), baseCtx());
    expect(ev.ok).toBe(false);
    expect(ev.reason).toBe("请填写会话标题");
  });

  it("未核账号应用未勾选确认 → 请先勾选确认…；勾选后放行", () => {
    expect(linkAccountNeedsConfirmation("zcode")).toBe(true);
    expect(linkAccountNeedsConfirmation("codex")).toBe(false);
    const zcodeDraft = baseDraft({ app: "zcode", tier: "sidebar", targetMode: "new", accountConfirmed: false });
    const ev = evaluateSessionLinkDraft(zcodeDraft, baseCtx());
    expect(ev.ok).toBe(false);
    expect(ev.reason).toBe("请先勾选确认已在目标应用核对当前账号与目标会话归属");
    const confirmed = evaluateSessionLinkDraft({ ...zcodeDraft, accountConfirmed: true }, baseCtx());
    expect(confirmed.ok).toBe(true);
    expect(confirmed.reason).toBeNull();
  });

  it("全部通过 → ok / isNoop false / resolvedTier 原样；self 无绑定 noop；self 有绑定解绑", () => {
    const pass = evaluateSessionLinkDraft(baseDraft(), baseCtx());
    expect(pass).toEqual({ ok: true, reason: null, effectiveLinkMode: "command", isNoop: false, resolvedTier: "background" });

    const selfNoop = evaluateSessionLinkDraft(baseDraft({ linkMode: "self" }), baseCtx());
    expect(selfNoop).toEqual({ ok: true, reason: null, effectiveLinkMode: "self", isNoop: true, resolvedTier: "" });

    const binding = makeBinding();
    const selfUnbind = evaluateSessionLinkDraft(baseDraft({ linkMode: "self", tier: "background" }), baseCtx({ binding }));
    expect(selfUnbind).toEqual({ ok: true, reason: null, effectiveLinkMode: "self", isNoop: false, resolvedTier: "background" });
  });

  it("外部绑定与草稿完全一致 → unchangedBinding noop；改任一字段恢复为变更", () => {
    const binding = makeBinding({ nativeId: null, title: "同一标题", model: "codex-1", keepContext: true });
    const ctx = baseCtx({ binding });
    const same = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "同一标题", keepContext: true }),
      ctx,
    );
    expect(same.ok).toBe(true);
    expect(same.isNoop).toBe(true);
    expect(same.unchangedBinding).toBe(true);
    expect(same.resolvedTier).toBe("background");

    const titleChanged = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "另一个标题", keepContext: true }),
      ctx,
    );
    expect(titleChanged.ok).toBe(true);
    expect(titleChanged.isNoop).toBe(false);
    expect(titleChanged.unchangedBinding).toBeUndefined();

    const keepChanged = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "同一标题", keepContext: false }),
      ctx,
    );
    expect(keepChanged.ok).toBe(true);
    expect(keepChanged.isNoop).toBe(false);

    const modelChanged = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-2", targetMode: "new", targetTitle: "同一标题", keepContext: true }),
      ctx,
    );
    expect(modelChanged.ok).toBe(true);
    expect(modelChanged.isNoop).toBe(false);

    // existing 目标身份一致也视为未变更。
    const existingBinding = makeBinding({ nativeId: "nat-1", title: "旧会话" });
    const existingSame = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "existing", nativeId: "nat-1", targetTitle: "旧会话", keepContext: true }),
      baseCtx({ binding: existingBinding, targetOptions: TARGETS }),
    );
    expect(existingSame.ok).toBe(true);
    expect(existingSame.isNoop).toBe(true);
    expect(existingSame.unchangedBinding).toBe(true);

    // 档位证据为 unknown、但字段与 binding 完全一致且 scope 一致：直接 noop（零写、不重检证据）。
    const invalidTierBinding = makeBinding({ tier: "task" });
    const invalidTier = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", tier: "task", targetMode: "new", targetTitle: "同一标题" }),
      baseCtx({ binding: invalidTierBinding }),
    );
    expect(invalidTier.ok).toBe(true);
    expect(invalidTier.isNoop).toBe(true);
    expect(invalidTier.unchangedBinding).toBe(true);

    // 但字段真正改动（把 tier 改成证据为 unknown 的 task）后，档位守卫照常阻断。
    const changedTier = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", tier: "task", targetMode: "new", targetTitle: "同一标题" }),
      baseCtx({ binding: makeBinding({ tier: "background" }) }),
    );
    expect(changedTier.ok).toBe(false);
    expect(changedTier.reason).toBe("所选档位尚未验证可用");
  });

  it("noop 前置：字段与 scope 未变时，即使账号未勾选、模型已失效、commandReady=false、候选不含当前 nativeId，也直接 noop", () => {
    // zcode：accountConfirmed=false 且字段与 binding 一致 → 直接 noop，不要求重勾账号确认
    const zcodeBinding = makeBinding({
      app: "zcode", profileId: "prof-zcode", tier: "sidebar", model: "", nativeId: null, title: "同一标题",
    });
    const zcodeDraft = baseDraft({
      app: "zcode", tier: "sidebar", model: "", targetMode: "new", targetTitle: "同一标题", accountConfirmed: false,
    });
    const zcodeNoop = evaluateSessionLinkDraft(zcodeDraft, baseCtx({ binding: zcodeBinding }));
    expect(zcodeNoop.ok).toBe(true);
    expect(zcodeNoop.isNoop).toBe(true);
    expect(zcodeNoop.unchangedBinding).toBe(true);
    expect(zcodeNoop.reason).toBeNull();

    // codex model "codex-1" 已不在最新 models 列表里，但用户没改 model（草稿与 binding 一致）→ 仍 noop
    const staleCodex = makeEntry("codex", { capabilities: makeCaps({ models: ["codex-2"] }) });
    const staleModelNoop = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "同一标题" }),
      baseCtx({ binding: makeBinding({ model: "codex-1", title: "同一标题" }), catalog: makeCatalog([staleCodex, ZCODE_ENTRY]) }),
    );
    expect(staleModelNoop.ok).toBe(true);
    expect(staleModelNoop.isNoop).toBe(true);
    expect(staleModelNoop.unchangedBinding).toBe(true);

    // commandReady=false 但字段未改 → 仍 noop
    const notReadyNoop = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "同一标题" }),
      baseCtx({
        binding: makeBinding({ model: "codex-1", title: "同一标题" }),
        catalog: makeCatalog([CODEX_ENTRY, ZCODE_ENTRY], { commandReady: false }),
      }),
    );
    expect(notReadyNoop.ok).toBe(true);
    expect(notReadyNoop.isNoop).toBe(true);

    // existing 绑定 + 查找目标返回子集不含当前 nativeId，但字段未改 → 仍 noop
    const existingBinding = makeBinding({ nativeId: "nat-1", title: "旧会话", model: "" });
    const subsetOnly: readonly LinkTarget[] = [
      { app: "codex", deviceId: "local", profileId: "prof-codex", workspace: WS, nativeId: "nat-2", title: "另一个会话" },
    ];
    const existingNoop = evaluateSessionLinkDraft(
      baseDraft({ model: "", targetMode: "existing", nativeId: "nat-1", targetTitle: "旧会话" }),
      baseCtx({ binding: existingBinding, targetOptions: subsetOnly }),
    );
    expect(existingNoop.ok).toBe(true);
    expect(existingNoop.isNoop).toBe(true);
    expect(existingNoop.unchangedBinding).toBe(true);
  });

  it("scope 不一致或字段真正改动后不判 noop；账号/模型/档位/目标守卫照常拦截", () => {
    const binding = makeBinding({ model: "codex-1", title: "同一标题" });
    const sameDraft = baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "同一标题" });

    // scope.profileId 变了：不能判 noop，按新 scope 重新 bind
    const movedProfile = makeEntry("codex", { scope: { app: "codex", deviceId: "local", profileId: "prof-codex-new", workspace: WS } });
    const profileCtx = baseCtx({ binding, catalog: makeCatalog([movedProfile, ZCODE_ENTRY]) });
    const profileChanged = evaluateSessionLinkDraft(sameDraft, profileCtx);
    expect(profileChanged.ok).toBe(true);
    expect(profileChanged.isNoop).toBe(false);
    expect(profileChanged.unchangedBinding).toBeUndefined();
    const moveInput = buildLinkBindInput(UID, sameDraft, profileCtx, profileChanged);
    expect(moveInput.profileId).toBe("prof-codex-new");

    // scope.workspace 变了：同样不判 noop，并取新 workspace
    const movedWorkspace = makeEntry("codex", { scope: { app: "codex", deviceId: "local", profileId: "prof-codex", workspace: "D:\\sample\\other-ws" } });
    const wsCtx = baseCtx({ binding, catalog: makeCatalog([movedWorkspace, ZCODE_ENTRY]) });
    const wsChanged = evaluateSessionLinkDraft(sameDraft, wsCtx);
    expect(wsChanged.ok).toBe(true);
    expect(wsChanged.isNoop).toBe(false);
    const wsInput = buildLinkBindInput(UID, sameDraft, wsCtx, wsChanged);
    expect(wsInput.workspace).toBe("D:\\sample\\other-ws");

    // 目录未读取 / entry.scope 为空：无法确认 scope 未变 → 绝不判 noop
    const notLoaded = evaluateSessionLinkDraft(sameDraft, baseCtx({ binding, catalogLoaded: false }));
    expect(notLoaded.ok).toBe(false);
    expect(notLoaded.isNoop).toBe(false);
    const noScope = makeEntry("codex", { scope: null });
    const scopeUnknown = evaluateSessionLinkDraft(sameDraft, baseCtx({ binding, catalog: makeCatalog([noScope, ZCODE_ENTRY]) }));
    expect(scopeUnknown.ok).toBe(false);
    expect(scopeUnknown.reason).toBe("尚未完成程序/配置域核验，无法绑定");

    // zcode 改了标题 + 未勾选确认 → 账号确认守卫阻断
    const zcodeBinding = makeBinding({ app: "zcode", profileId: "prof-zcode", tier: "sidebar", model: "", nativeId: null, title: "同一标题" });
    const zcodeChanged = evaluateSessionLinkDraft(
      baseDraft({ app: "zcode", tier: "sidebar", model: "", targetMode: "new", targetTitle: "改过的标题", accountConfirmed: false }),
      baseCtx({ binding: zcodeBinding }),
    );
    expect(zcodeChanged.ok).toBe(false);
    expect(zcodeChanged.reason).toBe("请先勾选确认已在目标应用核对当前账号与目标会话归属");

    // codex model 被改坏（不在 models 里）→ 模型失效守卫阻断
    const badModel = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-gone", targetMode: "new", targetTitle: "同一标题" }),
      baseCtx({ binding }),
    );
    expect(badModel.ok).toBe(false);
    expect(badModel.reason).toBe("目标模型已失效，请重新选择目标模型，或明确选择「由目标应用决定」");

    // existing 绑定改了标题、候选又不含当前 nativeId → 目标守卫阻断
    const existingBinding = makeBinding({ nativeId: "nat-1", title: "旧会话", model: "" });
    const subsetOnly: readonly LinkTarget[] = [
      { app: "codex", deviceId: "local", profileId: "prof-codex", workspace: WS, nativeId: "nat-2", title: "另一个会话" },
    ];
    const retitled = evaluateSessionLinkDraft(
      baseDraft({ model: "", targetMode: "existing", nativeId: "nat-1", targetTitle: "改过的标题" }),
      baseCtx({ binding: existingBinding, targetOptions: subsetOnly }),
    );
    expect(retitled.ok).toBe(false);
    expect(retitled.reason).toBe("请选择原会话，或明确选择新建目标");

    // keepContext 改动：not noop 且（其余守卫满足）通过
    const keepChanged = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "同一标题", keepContext: false }),
      baseCtx({ binding }),
    );
    expect(keepChanged.ok).toBe(true);
    expect(keepChanged.isNoop).toBe(false);

    // targetMode=new 却带 nativeId（与 binding.nativeId=null 不自洽）不算 noop
    const newWithNative = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "new", nativeId: "nat-1", targetTitle: "同一标题" }),
      baseCtx({ binding }),
    );
    expect(newWithNative.ok).toBe(true);
    expect(newWithNative.isNoop).toBe(false);
  });
});

describe("buildLinkBindInput", () => {
  it("new 模式 nativeId 为 null；expectedGeneration 取 binding.generation；model 合法才写入；scope 来自 entry", () => {
    const binding = makeBinding({ generation: 4 });
    const draft = baseDraft({ targetMode: "new", nativeId: "ignored-native", targetTitle: " 新标题 ", model: "codex-1" });
    const ctx = baseCtx({ binding });
    const ev = evaluateSessionLinkDraft(draft, ctx);
    expect(ev.ok).toBe(true);
    const input = buildLinkBindInput(UID, draft, ctx, ev);
    expect(input).toEqual({
      sessionUid: UID,
      expectedGeneration: 4,
      deviceId: "local",
      app: "codex",
      profileId: "prof-codex",
      workspace: WS,
      nativeId: null,
      title: "新标题",
      tier: "background",
      mode: "command",
      model: "codex-1",
      keepContext: true,
    });
    const noBindingInput = buildLinkBindInput(UID, draft, baseCtx(), evaluateSessionLinkDraft(draft, baseCtx()));
    expect(noBindingInput.expectedGeneration).toBeNull();
  });

  it("existing 模式优先用 targetOptions 中对应 target.title；无 targetOptions 时用草稿标题", () => {
    const draft = baseDraft({ targetMode: "existing", nativeId: "nat-1", targetTitle: "草稿里的标题" });
    const ctxWithTargets = baseCtx({ targetOptions: TARGETS });
    const ev1 = evaluateSessionLinkDraft(draft, ctxWithTargets);
    expect(ev1.ok).toBe(true);
    const input1 = buildLinkBindInput(UID, draft, ctxWithTargets, ev1);
    expect(input1.nativeId).toBe("nat-1");
    expect(input1.title).toBe("旧会话");

    const ctxNoTargets = baseCtx();
    const ev2 = evaluateSessionLinkDraft(draft, ctxNoTargets);
    expect(ev2.ok).toBe(true);
    const input2 = buildLinkBindInput(UID, draft, ctxNoTargets, ev2);
    expect(input2.title).toBe("草稿里的标题");
  });

  it("失效 model 绝不写入请求；非法评估（未通过/noop/self）一律抛错", () => {
    const draft = baseDraft({ targetMode: "new", targetTitle: "新标题", model: "codex-gone" });
    const forcedEval = { ok: true, reason: null, effectiveLinkMode: "command" as const, isNoop: false, resolvedTier: "background" as const };
    const input = buildLinkBindInput(UID, draft, baseCtx(), forcedEval);
    expect("model" in input).toBe(false);

    const failedEval = evaluateSessionLinkDraft(draft, baseCtx());
    expect(failedEval.ok).toBe(false);
    expect(() => buildLinkBindInput(UID, draft, baseCtx(), failedEval)).toThrow();
    const selfNoop = evaluateSessionLinkDraft(baseDraft({ linkMode: "self" }), baseCtx());
    expect(() => buildLinkBindInput(UID, baseDraft({ linkMode: "self" }), baseCtx(), selfNoop)).toThrow();
    const unchanged = evaluateSessionLinkDraft(
      baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "同一标题" }),
      baseCtx({ binding: makeBinding({ model: "codex-1", title: "同一标题" }) }),
    );
    expect(unchanged.isNoop).toBe(true);
    expect(() => buildLinkBindInput(UID, baseDraft(), baseCtx(), unchanged)).toThrow();
  });
});

describe("submitSessionExternalLink", () => {
  it("草稿未通过：零写请求，返回失败与 reason 原文", async () => {
    const bindLink = vi.fn();
    const unbindLink = vi.fn();
    const ports = makePorts({ bindLink, unbindLink });
    const res = await submitSessionExternalLink(ports, UID, baseDraft({ tier: "" }), baseCtx());
    expect(res.ok).toBe(false);
    expect(res.linkStatus).toBe("failed");
    expect(res.reason).toBe("请选择已验证可用的档位");
    expect(res.message).toBe("请选择已验证可用的档位");
    expect(bindLink).not.toHaveBeenCalled();
    expect(unbindLink).not.toHaveBeenCalled();
  });

  it("self 无绑定 noop：不发 bind/unbind，message 为当前为本机本体，无需变更接续设置", async () => {
    const bindLink = vi.fn();
    const unbindLink = vi.fn();
    const ports = makePorts({ bindLink, unbindLink });
    const res = await submitSessionExternalLink(ports, UID, baseDraft({ linkMode: "self" }), baseCtx());
    expect(res).toEqual({
      ok: true,
      linkStatus: "unchanged-self",
      binding: null,
      reason: null,
      message: "当前为本机本体，无需变更接续设置",
    });
    expect(bindLink).not.toHaveBeenCalled();
    expect(unbindLink).not.toHaveBeenCalled();
  });

  it("外部绑定完全一致：返回 unchanged-self 且零写入", async () => {
    const bindLink = vi.fn();
    const unbindLink = vi.fn();
    const binding = makeBinding({ model: "codex-1", title: "同一标题", nativeId: null });
    const ports = makePorts({ bindLink, unbindLink });
    const res = await submitSessionExternalLink(
      ports,
      UID,
      baseDraft({ model: "codex-1", targetMode: "new", targetTitle: "同一标题" }),
      baseCtx({ binding }),
    );
    expect(res).toEqual({
      ok: true,
      linkStatus: "unchanged-self",
      binding,
      reason: null,
      message: "接续绑定保持不变",
    });
    expect(bindLink).not.toHaveBeenCalled();
    expect(unbindLink).not.toHaveBeenCalled();
  });

  it("self 有外部绑定：按当前代次解绑，成功与失败都如实返回", async () => {
    const binding = makeBinding({ generation: 7 });
    const unbindLink = vi.fn(async () => okResult({ binding: null }));
    const ports = makePorts({ unbindLink });
    const ok = await submitSessionExternalLink(ports, UID, baseDraft({ linkMode: "self" }), baseCtx({ binding }));
    expect(unbindLink).toHaveBeenCalledWith({ sessionUid: UID, expectedGeneration: 7 });
    expect(ok).toEqual({ ok: true, linkStatus: "unbound", binding: null, reason: null, message: "已解除外部绑定，回到本机本体" });

    const failing = vi.fn(async () => failResult("代次已变化，请刷新绑定"));
    const failed = await submitSessionExternalLink(makePorts({ unbindLink: failing }), UID, baseDraft({ linkMode: "self" }), baseCtx({ binding }));
    expect(failed.ok).toBe(false);
    expect(failed.linkStatus).toBe("failed");
    expect(failed.message).toBe("代次已变化，请刷新绑定");
    expect(failed.binding).toBe(binding);
  });

  it("外部绑定：失败原样返回后端 message；成功返回绑定代次与唯一结论", async () => {
    const draft = baseDraft({ targetMode: "existing", nativeId: "nat-1", targetTitle: "旧会话" });
    const ctx = baseCtx({ targetOptions: TARGETS });

    const failBind = vi.fn(async () => failResult("代次冲突，请刷新后重试", "GENERATION_CONFLICT"));
    const failed = await submitSessionExternalLink(makePorts({ bindLink: failBind }), UID, draft, ctx);
    expect(failed.ok).toBe(false);
    expect(failed.linkStatus).toBe("failed");
    expect(failed.reason).toBe("代次冲突，请刷新后重试");
    expect(failed.message).toBe("代次冲突，请刷新后重试");
    expect(failBind).toHaveBeenCalledTimes(1);
    expect(failBind).toHaveBeenCalledWith(expect.objectContaining({
      sessionUid: UID,
      expectedGeneration: null,
      nativeId: "nat-1",
      title: "旧会话",
      mode: "command",
      tier: "background",
    }));

    const saved = makeBinding({ generation: 3, nativeId: "nat-1", title: "旧会话" });
    const okBind = vi.fn(async () => okResult({ binding: saved }));
    const success = await submitSessionExternalLink(makePorts({ bindLink: okBind }), UID, draft, ctx);
    expect(success).toEqual({
      ok: true,
      linkStatus: "bound",
      binding: saved,
      reason: null,
      message: "已保存绑定（代次 3），不会自动发送测试消息。",
    });
  });

  it("createDefaultSessionLinkPorts 接上真实 api 函数并允许覆盖", () => {
    const ports = createDefaultSessionLinkPorts();
    expect(typeof ports.getLinkCatalog).toBe("function");
    expect(typeof ports.getLinkBinding).toBe("function");
    expect(typeof ports.probeLinkDevice).toBe("function");
    expect(typeof ports.findLinkTargets).toBe("function");
    expect(typeof ports.bindLink).toBe("function");
    expect(typeof ports.unbindLink).toBe("function");
    const override = vi.fn(async () => failResult("override"));
    const custom = createDefaultSessionLinkPorts({ bindLink: override as unknown as SessionLinkPorts["bindLink"] });
    expect(custom.bindLink).toBe(override);
    expect(typeof custom.getLinkCatalog).toBe("function");
  });
});

describe("createSessionLinkSubmitter 侧栏解析与防重复建会话", () => {
  it("新会话创建成功后外部绑定失败；相同输入重试直接复用 sessionUid，quickCreateSession 只调用 1 次", async () => {
    const quickCreateSession = vi.fn(async () => ({
      session: {
        sessionUid: "ses_new_1",
        hostSessionId: "host-new-1",
        title: "新项目会话",
        role: "worker" as const,
        streamId: null,
        membershipId: "membership-1",
        presetId: null,
      },
    }));
    const bindProjectSessions = vi.fn();
    const bindLink = vi.fn()
      .mockResolvedValueOnce(failResult("代次冲突，请刷新后重试"))
      .mockResolvedValueOnce(okResult({ binding: makeBinding({ generation: 3, sessionUid: "ses_new_1" }) }));
    const ports = makePorts({ quickCreateSession, bindProjectSessions, bindLink });
    const submitter = createSessionLinkSubmitter(ports);
    const input: SidebarResolveInput = {
      projectId: "project-alpha",
      sidebarText: "新项目会话",
      currentSession: null,
      candidates: [],
      botId: "botAlpha",
      role: "worker",
      cwd: WS,
    };

    const first = await submitter.resolveSidebar(input);
    expect(first.ok).toBe(true);
    expect(first.disposition).toBe("created-new");
    expect(first.sessionUid).toBe("ses_new_1");
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    expect(bindProjectSessions).not.toHaveBeenCalled();
    expect(submitter.hasCreatedSession()).toBe(true);

    const draft = baseDraft();
    const ctx = baseCtx();
    const firstSubmit = await submitter.submitExternalLink("ses_new_1", draft, ctx);
    expect(firstSubmit.ok).toBe(false);
    expect(firstSubmit.linkStatus).toBe("failed");
    expect(firstSubmit.message).toBe("代次冲突，请刷新后重试");
    expect(bindLink).toHaveBeenCalledTimes(1);

    const second = await submitter.resolveSidebar(input);
    expect(second.ok).toBe(true);
    expect(second.sessionUid).toBe("ses_new_1");
    expect(second.disposition).toBe("created-new");
    expect(second.message).toContain("复用已创建的会话，不重复新建");
    expect(quickCreateSession).toHaveBeenCalledTimes(1);

    const secondSubmit = await submitter.submitExternalLink("ses_new_1", draft, ctx);
    expect(secondSubmit.ok).toBe(true);
    expect(secondSubmit.linkStatus).toBe("bound");
    expect(bindLink).toHaveBeenCalledTimes(2);
    expect(bindLink).toHaveBeenLastCalledWith(expect.objectContaining({ sessionUid: "ses_new_1", expectedGeneration: null }));

    submitter.reset();
    expect(submitter.hasCreatedSession()).toBe(false);
  });

  it("首次创建成功后改会话名/换伙伴再 resolveSidebar：同一实例复用首次 sessionUid，quickCreateSession 仍只调用 1 次；reset 后才重新新建", async () => {
    const quickCreateSession = vi.fn(async () => ({
      session: {
        sessionUid: "ses_new_1",
        hostSessionId: "host-new-1",
        title: "新项目会话",
        role: "worker" as const,
        streamId: null,
        membershipId: "membership-1",
        presetId: null,
      },
    }));
    const bindProjectSessions = vi.fn();
    const submitter = createSessionLinkSubmitter(makePorts({ quickCreateSession, bindProjectSessions }));
    const input: SidebarResolveInput = {
      projectId: "project-alpha",
      sidebarText: "新项目会话",
      currentSession: null,
      candidates: [],
      botId: "botAlpha",
      role: "worker",
      cwd: WS,
    };
    const first = await submitter.resolveSidebar(input);
    expect(first.ok).toBe(true);
    expect(first.disposition).toBe("created-new");
    expect(first.sessionUid).toBe("ses_new_1");
    expect(quickCreateSession).toHaveBeenCalledTimes(1);

    // 改名 + 换伙伴重试：绝不二次新建，仍复用 ses_new_1
    const renamed = await submitter.resolveSidebar({ ...input, sidebarText: "改名后的会话", botId: "botBeta" });
    expect(renamed.ok).toBe(true);
    expect(renamed.sessionUid).toBe("ses_new_1");
    expect(renamed.disposition).toBe("created-new");
    expect(renamed.message).toContain("复用已创建的会话，不重复新建");
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    expect(bindProjectSessions).not.toHaveBeenCalled();

    // 即使显式 forceNewName 也不在 reset 前新建（防止同一提交周期内的重复创建）
    const forced = await submitter.resolveSidebar({ ...input, forceNewName: "强制新名" });
    expect(forced.sessionUid).toBe("ses_new_1");
    expect(quickCreateSession).toHaveBeenCalledTimes(1);

    // reset 后恢复可新建
    submitter.reset();
    const afterReset = await submitter.resolveSidebar({ ...input, sidebarText: "改名后的会话" });
    expect(afterReset.ok).toBe(true);
    expect(quickCreateSession).toHaveBeenCalledTimes(2);
  });

  it("bindProjectSessions 返回列表不含所认领的 hostSessionId：严格失败，绝不回退取别的成员会话 uid", async () => {
    const quickCreateSession = vi.fn();
    const bindProjectSessions = vi.fn(async () => [{
      sessionUid: "ses_unrelated",
      hostSessionId: "host-other",
      name: "无关的已有成员会话",
      status: "active",
      botId: null,
      botName: null,
      roleKey: "worker",
      roleLabel: "执行成员",
      roleTitle: "执行成员",
      streamId: null,
      streamName: null,
      locationGroup: "local",
      deviceId: "local",
      executorKind: "dsh",
      executorModel: "default",
      shareRule: "confirm_each",
      membershipId: "membership-x",
    }]);
    const submitter = createSessionLinkSubmitter(makePorts({ quickCreateSession, bindProjectSessions }));
    const res = await submitter.resolveSidebar({
      projectId: "project-alpha",
      sidebarText: "外部会话",
      picked: {
        kind: "existing",
        option: { value: "host-9", label: "外部会话", sessionUid: "ses_other", hostSessionId: "host-9" },
      },
      botId: "botAlpha",
      role: "worker",
    });
    expect(bindProjectSessions).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.disposition).toBe("failed");
    expect(res.sessionUid).toBeNull();
    expect(res.message).toContain("已提交认领但未在返回列表匹配到该宿主会话");
    expect(res.message).toContain("不要重复提交");
    expect(JSON.stringify(res)).not.toContain("ses_unrelated");
    expect(quickCreateSession).not.toHaveBeenCalled();
  });

  it("current 会话名字不触发任何创建或绑定请求", async () => {
    const quickCreateSession = vi.fn();
    const bindProjectSessions = vi.fn();
    const submitter = createSessionLinkSubmitter(makePorts({ quickCreateSession, bindProjectSessions }));
    const result = await submitter.resolveSidebar({
      projectId: "project-alpha",
      sidebarText: "当前会话",
      currentSession: { sessionUid: "ses_cur", hostSessionId: "host-cur", name: "当前会话" },
      candidates: [{ hostSessionId: "host-other", title: "其他会话", cwd: WS, updatedAt: null }],
      botId: "botAlpha",
      role: "worker",
    });
    expect(result.ok).toBe(true);
    expect(result.disposition).toBe("current");
    expect(result.sessionUid).toBe("ses_cur");
    expect(quickCreateSession).not.toHaveBeenCalled();
    expect(bindProjectSessions).not.toHaveBeenCalled();
    const selfSubmit = await submitter.submitExternalLink("ses_cur", baseDraft({ linkMode: "self", app: "dsh" }), baseCtx());
    expect(selfSubmit.ok).toBe(true);
    expect(selfSubmit.linkStatus).toBe("unchanged-self");
  });

  it("picked 已有候选会话调用 bindProjectSessions 认领其 sessionUid，而不是新建", async () => {
    const quickCreateSession = vi.fn();
    const bindProjectSessions = vi.fn(async () => [{
      sessionUid: "ses_claimed",
      hostSessionId: "host-9",
      name: "外部会话",
      status: "active",
      botId: null,
      botName: null,
      roleKey: "worker",
      roleLabel: "执行成员",
      roleTitle: "执行成员",
      streamId: null,
      streamName: null,
      locationGroup: "local",
      deviceId: "local",
      executorKind: "dsh",
      executorModel: "default",
      shareRule: "confirm_each",
      membershipId: "membership-2",
    }]);
    const submitter = createSessionLinkSubmitter(makePorts({ quickCreateSession, bindProjectSessions }));
    const res = await submitter.resolveSidebar({
      projectId: "project-alpha",
      sidebarText: "外部会话",
      picked: {
        kind: "existing",
        option: { value: "host-9", label: "外部会话", sessionUid: "ses_other", hostSessionId: "host-9" },
      },
      botId: "botAlpha",
      role: "worker",
    });
    expect(res.ok).toBe(true);
    expect(res.disposition).toBe("claimed-existing");
    expect(res.sessionUid).toBe("ses_claimed");
    expect(quickCreateSession).not.toHaveBeenCalled();
    expect(bindProjectSessions).toHaveBeenCalledTimes(1);
    expect(bindProjectSessions).toHaveBeenCalledWith("project-alpha", {
      hostSessionIds: ["host-9"],
      botId: "botAlpha",
      role: "worker",
    });
  });

  it("未传 picked 时按 candidates 精确同名认领，仍不新建", async () => {
    const quickCreateSession = vi.fn();
    const bindProjectSessions = vi.fn(async () => [{ sessionUid: "ses_cand", hostSessionId: "host-cand" }]);
    const submitter = createSessionLinkSubmitter(makePorts({ quickCreateSession, bindProjectSessions }));
    const res = await submitter.resolveSidebar({
      projectId: "project-alpha",
      sidebarText: "已有候选",
      candidates: [{ hostSessionId: "host-cand", title: "已有候选", cwd: WS, updatedAt: null }],
      botId: "botAlpha",
      role: "worker",
    });
    expect(res.ok).toBe(true);
    expect(res.disposition).toBe("claimed-existing");
    expect(res.sessionUid).toBe("ses_cand");
    expect(quickCreateSession).not.toHaveBeenCalled();
    expect(bindProjectSessions).toHaveBeenCalledWith("project-alpha", {
      hostSessionIds: ["host-cand"],
      botId: "botAlpha",
      role: "worker",
    });
  });

  it("新建返回 warnings 与 noteSaved=false 时如实带出，不丢警告、不重试创建", async () => {
    const quickCreateSession = vi.fn(async () => ({
      session: {
        sessionUid: "ses_warn",
        hostSessionId: "host-warn",
        title: "带备注会话",
        role: "worker" as const,
        streamId: null,
        membershipId: "membership-3",
        presetId: null,
        noteSaved: false,
        warnings: ["初始任务未投递"],
      },
    }));
    const submitter = createSessionLinkSubmitter(makePorts({ quickCreateSession }));
    const res = await submitter.resolveSidebar({
      projectId: "project-alpha",
      sidebarText: "带备注会话",
      botId: "botAlpha",
      role: "worker",
      note: "给智能体的备注",
    });
    expect(res.ok).toBe(true);
    expect(res.sessionUid).toBe("ses_warn");
    expect(res.warnings).toEqual(["初始任务未投递", "会话已创建，但给智能体的备注未保存"]);
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    expect(quickCreateSession).toHaveBeenCalledWith("project-alpha", expect.objectContaining({
      title: "带备注会话",
      role: "worker",
      initialPrompt: null,
      note: "给智能体的备注",
    }));
  });

  it("leader 未指定所属分组提前拒绝；非项目场景只能绑定已有会话", async () => {
    const quickCreateSession = vi.fn();
    const submitter = createSessionLinkSubmitter(makePorts({ quickCreateSession }));
    const leader = await submitter.resolveSidebar({
      projectId: "project-alpha",
      sidebarText: "负责人会话",
      role: "leader",
      streamId: null,
    });
    expect(leader.ok).toBe(false);
    expect(leader.message).toBe("该岗位需指定所属分组");
    expect(quickCreateSession).not.toHaveBeenCalled();

    const pickedExisting = await submitter.resolveSidebar({
      sidebarText: "任意文字",
      picked: { kind: "existing", option: { value: "ses_9", label: "某会话", sessionUid: "ses_9" } },
    });
    expect(pickedExisting.ok).toBe(true);
    expect(pickedExisting.sessionUid).toBe("ses_9");
    expect(pickedExisting.disposition).toBe("existing-superfish");

    const byTitle = await submitter.resolveSidebar({
      sidebarText: "发布准备会话",
      superfishSessions: [{ sessionUid: "ses_2", sessionId: "host-2", title: "发布准备会话" }],
    });
    expect(byTitle.ok).toBe(true);
    expect(byTitle.sessionUid).toBe("ses_2");

    const byCurrent = await submitter.resolveSidebar({
      sidebarText: "当前会话",
      currentSession: { sessionUid: "ses_cur", name: "当前会话" },
    });
    expect(byCurrent.ok).toBe(true);
    expect(byCurrent.sessionUid).toBe("ses_cur");
    expect(byCurrent.disposition).toBe("current");

    const notFound = await submitter.resolveSidebar({
      sidebarText: "想新建的名字",
      superfishSessions: [{ sessionUid: "ses_2", title: "发布准备会话" }],
    });
    expect(notFound.ok).toBe(false);
    expect(notFound.disposition).toBe("failed");
    expect(notFound.message).toBe("当前场景请从下拉列表选择一个已有会话；新建会话请前往对应项目操作");
  });
});
