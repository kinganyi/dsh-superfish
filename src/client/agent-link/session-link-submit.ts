/**
 * 会话外部接续：纯草稿评估、绑定请求组装、侧栏会话解析与统一提交控制器。
 *
 * 本模块不依赖 React，所有 I/O 通过注入的 SessionLinkPorts 完成，便于单测与组件复用。
 * 纪律：
 *  - 草稿不合法时零写请求；
 *  - 外部绑定与当前生效绑定完全一致时视为幂等 noop（不发 bind/unbind，也不空增代次）；
 *  - 推荐档位未验证可用时绝不自动降档（由调用方只取 linkRecommended 的 tier）；
 *  - 已成功新建/解析出的会话按 sidebarText + botId + role + projectId 缓存复用，绝不重复建会话。
 */
import type { FetchResult } from "../api.ts";
import {
  bindLink,
  findLinkTargets,
  getLinkBinding,
  getLinkCatalog,
  linkAccountNeedsConfirmation,
  linkEntryForApp,
  linkTierEvidence,
  probeLinkDevice,
  probeSessionBridge,
  requestSessionBridgeGuide,
  requestWorkbuddyPairing,
  unbindLink,
  type LinkApp,
  type LinkBinding,
  type LinkBindingResult,
  type LinkBindInput,
  type LinkCatalog,
  type LinkGenerationInput,
  type LinkMode,
  type LinkProbeInput,
  type LinkSessionBridgeGuide,
  type LinkSessionBridgeStatus,
  type LinkTarget,
  type LinkTargetList,
  type LinkTargetQuery,
  type LinkTier,
  type LinkWorkbuddyPairing,
} from "./api.ts";
import type {
  N1CandidateSession,
  N1SessionBindInput,
  N1SessionBinding,
} from "../../shared/stage-n1-contracts.ts";
import type {
  W3QuickSessionInput,
  W3SessionInfo,
  W3SessionNoteInput,
} from "../stage-n1/project-follow/w3-client.ts";
import type { SidebarSessionOption } from "./SidebarSessionCombobox.tsx";

export interface SessionLinkDraft {
  deviceId: string;
  app: LinkApp;
  linkMode: LinkMode;
  tier: LinkTier | "";
  model: string;
  targetMode: "new" | "existing";
  nativeId: string | null;
  targetTitle: string;
  keepContext: boolean;
  accountConfirmed: boolean;
}

export interface LinkDraftContext {
  catalog: LinkCatalog | null;
  catalogLoaded: boolean;
  binding: LinkBinding | null;
  bindingLoaded: boolean;
  bindingError: boolean;
  bindingLoading: boolean;
  targetModelsLoaded?: boolean;
  /** When provided (not undefined/null), an existing target must be one of these known options. */
  targetOptions?: readonly LinkTarget[] | null;
}

export interface LinkDraftEvaluation {
  ok: boolean;
  reason: string | null;
  effectiveLinkMode: LinkMode;
  isNoop: boolean;
  resolvedTier: LinkTier | "";
  /** True only when an external draft exactly matches the current binding (no write needed). */
  unchangedBinding?: boolean;
}

function evaluateFailure(draft: SessionLinkDraft, reason: string): LinkDraftEvaluation {
  return {
    ok: false,
    reason,
    effectiveLinkMode: draft.linkMode,
    isNoop: false,
    resolvedTier: draft.tier,
  };
}

function targetMissing(draft: SessionLinkDraft, ctx: LinkDraftContext): boolean {
  const nativeId = typeof draft.nativeId === "string" ? draft.nativeId.trim() : "";
  if (nativeId.length === 0) return true;
  if (ctx.targetOptions === undefined || ctx.targetOptions === null) return false;
  const list = Array.isArray(ctx.targetOptions) ? ctx.targetOptions : [];
  return !list.some((target) => target && typeof target.nativeId === "string" && target.nativeId.trim() === nativeId);
}

/**
 * External draft matches the currently effective binding field by field (normalized by trimming
 * strings) AND the verified scope (profileId / workspace) still equals the binding. Used to make
 * an untouched advanced panel submit a pure no-op instead of writing an identical bind (which
 * could create a duplicate new target or bump the generation needlessly). Deliberately compares
 * binding attributes only: account confirmation is an action gate, not a binding attribute.
 */
function isUnchangedExternalBinding(draft: SessionLinkDraft, ctx: LinkDraftContext, entry: ReturnType<typeof linkEntryForApp>): boolean {
  const binding = ctx.binding;
  if (!binding) return false;
  if (draft.linkMode === "self") return false;
  if (!entry || !entry.scope) return false;
  if (entry.scope.profileId !== binding.profileId) return false;
  if (entry.scope.workspace !== binding.workspace) return false;
  if (draft.app !== binding.app) return false;
  if (draft.deviceId.trim() !== binding.deviceId.trim()) return false;
  if (draft.linkMode !== binding.mode) return false;
  if (draft.tier !== binding.tier) return false;
  if ((draft.model || "").trim() !== (binding.model || "").trim()) return false;
  if (draft.keepContext !== (binding.keepContext ?? true)) return false;
  // 目标身份：draft.nativeId 与 binding.nativeId 必须一致，且 targetMode 与 nativeId 的空/非空映射自洽。
  const draftNativeId = draft.nativeId ?? null;
  if (draftNativeId !== binding.nativeId) return false;
  if (draft.targetMode === "new" && draftNativeId !== null) return false;
  if (draft.targetMode === "existing" && draftNativeId === null) return false;
  if (draft.targetTitle.trim() !== (binding.title || "").trim()) return false;
  return true;
}

export function evaluateSessionLinkDraft(draft: SessionLinkDraft, ctx: LinkDraftContext): LinkDraftEvaluation {
  const bindingUnknown = !ctx.bindingLoaded || ctx.bindingError || ctx.bindingLoading;
  if (bindingUnknown) return evaluateFailure(draft, "尚未读取到当前绑定，暂不能保存");
  if (draft.linkMode === "self") {
    if (ctx.binding) {
      return { ok: true, reason: null, effectiveLinkMode: "self", isNoop: false, resolvedTier: draft.tier };
    }
    return { ok: true, reason: null, effectiveLinkMode: "self", isNoop: true, resolvedTier: "" };
  }

  // 幂等 noop 前置：只有目录已读取、entry 与 scope 都已核实且与 binding 的 scope/全部绑定字段一致时
  // 才直接返回 noop（零写请求，因此不绕过任何实际写入人门）。若目录/entry/scope 未知，则无法确认
  // scope 未变，不判 noop，继续走下方外部守卫提示先读取目录或探测。
  const earlyEntry = ctx.catalogLoaded && ctx.catalog ? linkEntryForApp(ctx.catalog.entries, draft.app) : null;
  if (ctx.catalogLoaded && ctx.catalog && earlyEntry && earlyEntry.scope && isUnchangedExternalBinding(draft, ctx, earlyEntry)) {
    return {
      ok: true,
      reason: null,
      effectiveLinkMode: draft.linkMode,
      isNoop: true,
      resolvedTier: draft.tier,
      unchangedBinding: true,
    };
  }

  if (!ctx.catalogLoaded || !ctx.catalog) return evaluateFailure(draft, "尚未读取到该能力的探测结果");
  const entry = linkEntryForApp(ctx.catalog.entries, draft.app);
  if (!entry) return evaluateFailure(draft, "尚未读取到该能力的探测结果");
  if (!entry.scope) return evaluateFailure(draft, "尚未完成程序/配置域核验，无法绑定");
  if (draft.linkMode === "command" && !ctx.catalog.commandReady) return evaluateFailure(draft, "默认指挥当前未确认可用");
  if (draft.linkMode === "direct" && !ctx.catalog.directReady) return evaluateFailure(draft, "程序直传当前未确认可用");
  if (!draft.tier) return evaluateFailure(draft, "请选择已验证可用的档位");
  if (linkTierEvidence(entry, draft.tier) !== "available") return evaluateFailure(draft, "所选档位尚未验证可用");
  const models: readonly string[] = entry.capabilities && Array.isArray(entry.capabilities.models) ? entry.capabilities.models : [];
  const targetModelInvalid = draft.model !== "" && !models.includes(draft.model);
  if (targetModelInvalid) return evaluateFailure(draft, "目标模型已失效，请重新选择目标模型，或明确选择「由目标应用决定」");
  if (draft.targetMode === "new" && !entry.capabilities?.create) return evaluateFailure(draft, "该应用当前不支持新建目标");
  if (draft.targetMode === "existing" && targetMissing(draft, ctx)) return evaluateFailure(draft, "请选择原会话，或明确选择新建目标");
  if (!draft.targetTitle.trim()) return evaluateFailure(draft, "请填写会话标题");
  if (linkAccountNeedsConfirmation(draft.app) && !draft.accountConfirmed) {
    return evaluateFailure(draft, "请先勾选确认已在目标应用核对当前账号与目标会话归属");
  }
  return { ok: true, reason: null, effectiveLinkMode: draft.linkMode, isNoop: false, resolvedTier: draft.tier };
}

export function buildLinkBindInput(
  sessionUid: string,
  draft: SessionLinkDraft,
  ctx: LinkDraftContext,
  ev: LinkDraftEvaluation,
): LinkBindInput {
  if (!ev.ok || ev.isNoop || ev.effectiveLinkMode === "self") {
    throw new Error("当前草稿不需要生成绑定请求");
  }
  const entry = linkEntryForApp(ctx.catalog?.entries, draft.app);
  if (!entry || !entry.scope) throw new Error("尚未完成程序/配置域核验，无法生成绑定请求");
  if (!ev.resolvedTier) throw new Error("尚未选择已验证可用的档位");
  const models: readonly string[] = entry.capabilities && Array.isArray(entry.capabilities.models) ? entry.capabilities.models : [];
  const modelValid = draft.model !== "" && models.includes(draft.model);
  const matchedTarget = draft.targetMode === "existing" && Array.isArray(ctx.targetOptions)
    ? ctx.targetOptions.find((target) => target && target.nativeId === draft.nativeId) ?? null
    : null;
  const title = draft.targetMode === "existing" && matchedTarget
    ? matchedTarget.title
    : draft.targetTitle.trim();
  return {
    sessionUid,
    expectedGeneration: ctx.binding ? ctx.binding.generation : null,
    deviceId: draft.deviceId,
    app: draft.app,
    profileId: entry.scope.profileId,
    workspace: entry.scope.workspace,
    nativeId: draft.targetMode === "new" ? null : draft.nativeId,
    title,
    tier: ev.resolvedTier,
    mode: ev.effectiveLinkMode,
    ...(modelValid ? { model: draft.model } : {}),
    keepContext: draft.keepContext,
  };
}

export interface SidebarResolveInput {
  projectId?: string;
  currentSession?: { sessionUid: string; hostSessionId?: string | null; name: string } | null;
  sidebarText: string;
  picked?: { kind: "existing"; option: SidebarSessionOption } | { kind: "new"; name: string } | null;
  candidates?: readonly N1CandidateSession[];
  superfishSessions?: readonly { sessionUid: string; sessionId?: string; title?: string | null }[];
  botId?: string;
  role?: "pm" | "leader" | "worker";
  streamId?: string | null;
  execModel?: string | null;
  cwd?: string | null;
  note?: string;
}

export interface SidebarResolveResult {
  ok: boolean;
  sessionUid: string | null;
  hostSessionId?: string | null;
  disposition: "current" | "claimed-existing" | "created-new" | "existing-superfish" | "failed";
  message: string;
  warnings?: string[];
}

export interface SessionLinkPorts {
  readonly getLinkCatalog: typeof getLinkCatalog;
  readonly getLinkBinding: typeof getLinkBinding;
  readonly probeLinkDevice: typeof probeLinkDevice;
  readonly findLinkTargets: typeof findLinkTargets;
  readonly bindLink: typeof bindLink;
  readonly unbindLink: typeof unbindLink;
  readonly requestWorkbuddyPairing?: (sessionUid: string) => Promise<FetchResult<LinkWorkbuddyPairing>>;
  readonly requestSessionBridgeGuide?: typeof requestSessionBridgeGuide;
  readonly probeSessionBridge?: typeof probeSessionBridge;
  listCandidateSessions?(projectId: string): Promise<N1CandidateSession[]>;
  bindProjectSessions?(projectId: string, input: N1SessionBindInput): Promise<N1SessionBinding[]>;
  quickCreateSession?(projectId: string, input: W3QuickSessionInput): Promise<{ session: W3SessionInfo }>;
  addSessionNote?(input: W3SessionNoteInput): Promise<unknown>;
}

export function createDefaultSessionLinkPorts(extra?: Partial<SessionLinkPorts>): SessionLinkPorts {
  return {
    getLinkCatalog,
    getLinkBinding,
    probeLinkDevice,
    findLinkTargets,
    bindLink,
    unbindLink,
    requestWorkbuddyPairing,
    requestSessionBridgeGuide,
    probeSessionBridge,
    ...(extra ?? {}),
  };
}

export interface UnifiedLinkSubmitResult {
  ok: boolean;
  linkStatus: "bound" | "unbound" | "unchanged-self" | "failed";
  binding: LinkBinding | null;
  reason: string | null;
  message: string;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim();
  return "操作未完成，请稍后重试";
}

export async function submitSessionExternalLink(
  ports: SessionLinkPorts,
  sessionUid: string,
  draft: SessionLinkDraft,
  ctx: LinkDraftContext,
): Promise<UnifiedLinkSubmitResult> {
  const ev = evaluateSessionLinkDraft(draft, ctx);
  if (!ev.ok) {
    const reason = ev.reason ?? "当前设置无法保存";
    return { ok: false, linkStatus: "failed", binding: ctx.binding ?? null, reason, message: reason };
  }
  if (ev.isNoop) {
    if (ev.unchangedBinding === true) {
      return { ok: true, linkStatus: "unchanged-self", binding: ctx.binding ?? null, reason: null, message: "接续绑定保持不变" };
    }
    return { ok: true, linkStatus: "unchanged-self", binding: null, reason: null, message: "当前为本机本体，无需变更接续设置" };
  }
  const uid = typeof sessionUid === "string" ? sessionUid.trim() : "";
  if (uid.length === 0) {
    const reason = "尚未选择要接续的会话";
    return { ok: false, linkStatus: "failed", binding: ctx.binding ?? null, reason, message: reason };
  }
  if (ev.effectiveLinkMode === "self") {
    try {
      const res = await ports.unbindLink({ sessionUid: uid, expectedGeneration: ctx.binding!.generation });
      if (!res.ok) {
        return { ok: false, linkStatus: "failed", binding: ctx.binding ?? null, reason: res.message, message: res.message };
      }
      return {
        ok: true,
        linkStatus: "unbound",
        binding: res.data.binding ?? null,
        reason: null,
        message: "已解除外部绑定，回到本机本体",
      };
    } catch (error) {
      const message = errorText(error);
      return { ok: false, linkStatus: "failed", binding: ctx.binding ?? null, reason: message, message };
    }
  }
  let input: LinkBindInput;
  try {
    input = buildLinkBindInput(uid, draft, ctx, ev);
  } catch (error) {
    const message = errorText(error);
    return { ok: false, linkStatus: "failed", binding: ctx.binding ?? null, reason: message, message };
  }
  try {
    const res = await ports.bindLink(input);
    if (!res.ok) {
      return { ok: false, linkStatus: "failed", binding: ctx.binding ?? null, reason: res.message, message: res.message };
    }
    return {
      ok: true,
      linkStatus: "bound",
      binding: res.data.binding,
      reason: null,
      message: `已保存绑定（代次 ${res.data.binding.generation}），不会自动发送测试消息。`,
    };
  } catch (error) {
    const message = errorText(error);
    return { ok: false, linkStatus: "failed", binding: ctx.binding ?? null, reason: message, message };
  }
}

function failure(message: string): SidebarResolveResult {
  return { ok: false, sessionUid: null, disposition: "failed", message };
}

function trimOrEmpty(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

async function claimProjectSession(
  ports: SessionLinkPorts,
  projectId: string,
  input: SidebarResolveInput,
  hostSessionId: string,
  label: string,
): Promise<SidebarResolveResult> {
  const current = input.currentSession ?? null;
  if (current && current.hostSessionId && current.hostSessionId.trim() === hostSessionId) {
    return {
      ok: true,
      sessionUid: current.sessionUid,
      hostSessionId: current.hostSessionId,
      disposition: "current",
      message: "已选择当前会话，无需重复接入",
    };
  }
  if (!hostSessionId) {
    return failure("所选会话缺少宿主会话标识，请改从下拉列表重新选择");
  }
  const role = input.role;
  const streamId = trimOrEmpty(input.streamId);
  if (role === "leader" && !streamId) {
    return failure("该岗位需指定所属分组");
  }
  if (typeof ports.bindProjectSessions !== "function") {
    return failure("当前环境不支持把已有会话接入项目");
  }
  const payload: N1SessionBindInput = {
    hostSessionIds: [hostSessionId],
    ...(input.botId ? { botId: input.botId } : {}),
    ...(role ? { role } : {}),
    ...(role === "leader" && streamId ? { streamId } : {}),
    ...(input.execModel ? { executorModel: input.execModel } : {}),
  };
  let bindings: N1SessionBinding[];
  try {
    const result = await ports.bindProjectSessions(projectId, payload);
    bindings = Array.isArray(result) ? result : [];
  } catch (error) {
    return failure(`接入所选会话失败：${errorText(error)}`);
  }
  if (bindings.length === 0) {
    return failure("所选会话未能接入当前项目，请刷新项目会话后重试");
  }
  // 严格按 hostSessionId 精确匹配：绝不回退到列表首项（bindProjectSessions 可能返回项目全部成员会话，
  // 取首项会把无关的已有成员会话当作本次认领结果）。
  const matched = bindings.find((item) => item && item.hostSessionId === hostSessionId);
  if (!matched || typeof matched.sessionUid !== "string" || matched.sessionUid.trim().length === 0) {
    return failure("已提交认领但未在返回列表匹配到该宿主会话，请刷新会话列表核对，不要重复提交");
  }
  return {
    ok: true,
    sessionUid: matched.sessionUid,
    hostSessionId: matched.hostSessionId ?? hostSessionId,
    disposition: "claimed-existing",
    message: `已把会话「${label}」接入当前项目`,
  };
}

async function resolveSidebarWithPorts(ports: SessionLinkPorts, input: SidebarResolveInput): Promise<SidebarResolveResult> {
  const projectId = trimOrEmpty(input.projectId);
  const picked = input.picked ?? null;

  if (!projectId) {
    // 非项目场景（设置页等）：只能绑定已有 SuperFish 会话，绝不新建。
    const text = trimOrEmpty(input.sidebarText);
    if (picked && picked.kind === "existing" && picked.option.sessionUid) {
      return {
        ok: true,
        sessionUid: picked.option.sessionUid,
        disposition: "existing-superfish",
        message: `已选择会话「${picked.option.label}」`,
      };
    }
    const sessions = Array.isArray(input.superfishSessions) ? input.superfishSessions : [];
    const raw = input.sidebarText;
    const byUid = sessions.find((item) => item && typeof item.sessionUid === "string" && (item.sessionUid === raw || item.sessionUid === text));
    if (byUid) {
      return {
        ok: true,
        sessionUid: byUid.sessionUid,
        disposition: "existing-superfish",
        message: "已匹配到已有会话",
      };
    }
    if (text.length > 0) {
      const titleMatches = sessions.filter((item) => item && typeof item.title === "string" && item.title.trim() === text);
      if (titleMatches.length === 1) {
        return {
          ok: true,
          sessionUid: titleMatches[0]!.sessionUid,
          disposition: "existing-superfish",
          message: "已按会话名称匹配到已有会话",
        };
      }
      if (titleMatches.length > 1) {
        return failure("找到多个同名会话，请从下拉列表直接选择要接续的会话");
      }
    }
    const current = input.currentSession ?? null;
    if (current && text.length > 0 && text === current.name.trim()) {
      return {
        ok: true,
        sessionUid: current.sessionUid,
        hostSessionId: current.hostSessionId ?? null,
        disposition: "current",
        message: "已选择当前会话",
      };
    }
    return failure("当前场景请从下拉列表选择一个已有会话；新建会话请前往对应项目操作");
  }

  // 项目内模式
  const current = input.currentSession ?? null;
  const role = input.role;
  const streamId = trimOrEmpty(input.streamId);

  if (picked && picked.kind === "existing") {
    const option = picked.option;
    const hostSessionId = trimOrEmpty(option.hostSessionId) || trimOrEmpty(option.value);
    const sameAsCurrent = Boolean(current) && (
      (hostSessionId.length > 0 && Boolean(current?.hostSessionId) && trimOrEmpty(current?.hostSessionId) === hostSessionId)
      || (typeof option.sessionUid === "string" && option.sessionUid.trim().length > 0 && option.sessionUid === current?.sessionUid)
    );
    if (sameAsCurrent && current) {
      return {
        ok: true,
        sessionUid: current.sessionUid,
        hostSessionId: current.hostSessionId ?? hostSessionId,
        disposition: "current",
        message: "已选择当前会话，无需重复接入",
      };
    }
    if (!hostSessionId) {
      return failure("所选会话缺少宿主会话标识，请改从下拉列表重新选择");
    }
    return claimProjectSession(ports, projectId, input, hostSessionId, option.label || hostSessionId);
  }

  const text = picked && picked.kind === "new" ? trimOrEmpty(picked.name) : trimOrEmpty(input.sidebarText);
  if (text.length === 0) {
    return failure("请先选择或输入会话名称");
  }
  if (current && text === current.name.trim()) {
    return {
      ok: true,
      sessionUid: current.sessionUid,
      hostSessionId: current.hostSessionId ?? null,
      disposition: "current",
      message: "已选择当前会话，无需重复接入",
    };
  }
  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  const matches = candidates.filter((candidate) => candidate && typeof candidate.title === "string" && candidate.title.trim() === text);
  if (matches.length > 1) {
    return failure("找到多个同名会话，请从下拉列表直接选择要接续的会话");
  }
  if (matches.length === 1) {
    const hostSessionId = trimOrEmpty(matches[0]!.hostSessionId);
    if (hostSessionId.length === 0) {
      return failure("所选会话缺少宿主会话标识，请改从下拉列表重新选择");
    }
    return claimProjectSession(ports, projectId, input, hostSessionId, text);
  }

  // 确实是要新建的名字
  if (role === "leader" && !streamId) {
    return failure("该岗位需指定所属分组");
  }
  if (typeof ports.quickCreateSession !== "function") {
    return failure("当前环境不支持新建会话，请前往项目会话面板操作");
  }
  const note = typeof input.note === "string" ? input.note : "";
  const payload: W3QuickSessionInput = {
    title: text,
    ...(input.botId ? { botId: input.botId } : {}),
    role: role ?? "worker",
    streamId: role === "pm" ? null : (input.streamId || null),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    initialPrompt: null,
    ...(input.execModel ? { model: input.execModel } : {}),
    ...(note.trim() ? { note: note.trim() } : {}),
  };
  let created: { session: W3SessionInfo };
  try {
    created = await ports.quickCreateSession(projectId, payload);
  } catch (error) {
    return failure(`新建会话失败：${errorText(error)}`);
  }
  const session = created && created.session ? created.session : null;
  if (!session || typeof session.sessionUid !== "string" || session.sessionUid.trim().length === 0) {
    return failure("新建会话返回结果缺少会话标识，请刷新项目会话列表核对，不要重复新建");
  }
  const warnings: string[] = Array.isArray(session.warnings)
    ? session.warnings.filter((warning): warning is string => typeof warning === "string" && warning.trim().length > 0)
    : [];
  if (note.trim().length > 0 && session.noteSaved === false) {
    warnings.push("会话已创建，但给智能体的备注未保存");
  }
  return {
    ok: true,
    sessionUid: session.sessionUid,
    hostSessionId: session.hostSessionId,
    disposition: "created-new",
    message: "已新建会话并绑定到当前项目",
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function createSessionLinkSubmitter(ports: SessionLinkPorts): {
  resolveSidebar(input: SidebarResolveInput & { forceNewName?: string }): Promise<SidebarResolveResult>;
  submitExternalLink(sessionUid: string, draft: SessionLinkDraft, ctx: LinkDraftContext): Promise<UnifiedLinkSubmitResult>;
  reset(): void;
  hasCreatedSession(): boolean;
} {
  const cache = new Map<string, SidebarResolveResult>();
  const inFlight = new Map<string, Promise<SidebarResolveResult>>();
  /** 实例级「已成功新建会话」槽：同一 projectId 下后续重试一律复用，改名/换伙伴也不二次新建。 */
  let createdSession: { readonly projectId: string; readonly result: SidebarResolveResult } | null = null;
  let createdFlag = false;
  let generation = 0;

  const reuseMessage = "复用已创建的会话，不重复新建";

  async function resolveSidebar(raw: SidebarResolveInput & { forceNewName?: string }): Promise<SidebarResolveResult> {
    let input: SidebarResolveInput = raw;
    if (typeof raw.forceNewName === "string" && raw.forceNewName.trim().length > 0) {
      const forced = raw.forceNewName.trim();
      input = { ...raw, sidebarText: forced, picked: { kind: "new", name: forced } };
    }
    const projectId = trimOrEmpty(input.projectId);
    if (!projectId) {
      return resolveSidebarWithPorts(ports, input);
    }
    if (createdSession && createdSession.projectId === projectId) {
      return { ...createdSession.result, message: `${createdSession.result.message}；${reuseMessage}` };
    }
    const picked = input.picked ?? null;
    const effectiveText = picked && picked.kind === "new" ? trimOrEmpty(picked.name) : trimOrEmpty(input.sidebarText);
    const key = JSON.stringify([projectId, effectiveText, input.botId ?? "", input.role ?? "worker"]);
    const cached = cache.get(key);
    if (cached) {
      return { ...cached, message: `${cached.message}；${reuseMessage}` };
    }
    const pending = inFlight.get(key);
    if (pending) {
      const shared = await pending;
      return shared.ok ? { ...shared, message: `${shared.message}；${reuseMessage}` } : shared;
    }
    const startGen = generation;
    const task = resolveSidebarWithPorts(ports, input).then((result) => {
      if (startGen === generation && result.ok && (result.disposition === "created-new" || result.disposition === "claimed-existing")) {
        cache.set(key, result);
        if (result.disposition === "created-new") {
          createdFlag = true;
          createdSession = { projectId, result };
        }
      }
      return result;
    }).finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
    inFlight.set(key, task);
    return task;
  }

  return {
    resolveSidebar,
    submitExternalLink(sessionUid, draft, ctx) {
      return submitSessionExternalLink(ports, sessionUid, draft, ctx);
    },
    reset() {
      generation += 1;
      cache.clear();
      inFlight.clear();
      createdSession = null;
      createdFlag = false;
    },
    hasCreatedSession() {
      return createdFlag;
    },
  };
}
