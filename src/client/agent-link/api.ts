/**
 * Agent Link client for `/superfish/api/agent-links/*`.
 *
 * Every request goes through the shared `fetchSuperfish` success-data envelope. This module only
 * transports and formats what the trusted host reports: it never creates capability evidence,
 * scopes, trust or binding generations on its own.
 */
import { fetchSuperfish, jsonRequestInit, type FetchResult } from "../api.ts";
import { SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS } from "../cache.ts";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkDiscovery,
  LinkEvidence,
  LinkMode,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../../shared/agent-link.ts";
import {
  LINK_ACCOUNT_ASSURANCE,
  linkAccountAssurance,
  linkAccountNeedsConfirmation,
  type LinkAccountAssurance,
  type LinkAccountAssuranceInfo,
} from "../../shared/agent-link.ts";

export type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkDiscovery,
  LinkEvidence,
  LinkMode,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../../shared/agent-link.ts";
export { LINK_ACCOUNT_ASSURANCE, linkAccountAssurance, linkAccountNeedsConfirmation };
export type { LinkAccountAssurance, LinkAccountAssuranceInfo };

export const AGENT_LINKS_PATH = "/agent-links";
export const LINK_LOCAL_DEVICE = "local";

export type LinkDeviceOnlineState = "unverified" | "online" | "offline";

export interface LinkDevice {
  readonly deviceId: string;
  readonly label: string;
  readonly online: boolean;
  /** Optional tri-state evidence; absent falls back to the legacy `online` boolean. */
  readonly onlineState?: LinkDeviceOnlineState;
}

/**
 * Host-derived discovery plus capabilities. `scope` is null until a trusted driver verifies
 * the program/configuration domain and workspace; it is not an official-account assertion.
 */
export type LinkEntry = LinkDiscovery & {
  readonly capabilities: LinkCapabilities;
  readonly scope: LinkScope | null;
  readonly recommended: LinkTier | null;
};

export interface LinkCatalog {
  readonly devices: readonly LinkDevice[];
  readonly entries: readonly LinkEntry[];
  readonly directReady: boolean;
  readonly commandReady: boolean;
}

export interface LinkBindingResult {
  readonly binding: LinkBinding | null;
}

export interface LinkTargetList {
  readonly targets: readonly LinkTarget[];
  readonly complete: boolean;
}

export interface LinkObserveResult {
  readonly turns: readonly LinkTurn[];
}

export interface LinkProbeInput {
  readonly deviceId: string;
  /** Optional session context so the trusted driver can derive the source workspace. */
  readonly sessionUid?: string;
  readonly app?: LinkApp;
  readonly executable?: string;
  readonly dataDir?: string;
}

export interface LinkTargetQuery {
  readonly sessionUid: string;
  readonly deviceId: string;
  readonly app: LinkApp;
  readonly query: string;
}

export interface LinkBindInput {
  readonly sessionUid: string;
  readonly expectedGeneration: number | null;
  readonly deviceId: string;
  readonly app: LinkApp;
  readonly profileId: string;
  readonly workspace: string;
  readonly nativeId: string | null;
  readonly title: string;
  readonly tier: LinkTier;
  readonly mode: LinkMode;
  readonly model?: string;
  readonly keepContext: boolean;
}

export interface LinkGenerationInput {
  readonly sessionUid: string;
  readonly expectedGeneration: number;
}

/** Owner-only WorkBuddy connector pairing result: one-time code, launch args, two-step guide. */
export interface LinkWorkbuddyPairing {
  readonly code: string;
  readonly expiresAt: number;
  readonly command: string;
  readonly args: readonly string[];
  readonly root: string;
  readonly workspace: string;
  /** WorkBuddy user-level mcp.json content for `superfish-link` only; NEVER contains the code. */
  readonly mcpJson: string;
  /** Full path of WorkBuddy's user-level config `<home>/.workbuddy/mcp.json` (no leading dot). */
  readonly mcpConfigPath: string;
  /** Step-1 prompt for an existing WorkBuddy session; embeds `pairRunPrompt` verbatim. */
  readonly setupPrompt: string;
  /** Step-2 prompt for the trusted new session; carries the one-time code and the claim loop. */
  readonly pairRunPrompt: string;
  /** Recovery prompt for paired-but-idle sessions; must NEVER contain the one-time code. */
  readonly reconnectPrompt: string;
}

/** Opt-in MCP self-config session bridge (Antigravity / ZCode only). */
export type LinkSessionBridgeApp = "antigravity" | "zcode";

export interface LinkSessionBridgeGuide {
  readonly app: LinkSessionBridgeApp;
  readonly workspace: string;
  readonly mcpName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly mcpConfigPath: string;
  readonly uiEntry: string;
  readonly activationNote: string;
  readonly mcpJson: string;
  readonly code: string;
  readonly expiresAt: number;
  readonly setupPrompt: string;
  readonly pairRunPrompt: string;
  readonly resumePrompt: string;
}

export type LinkSessionBridgeState = "unpaired" | "paired-idle" | "online";

export interface LinkSessionBridgeStatus {
  readonly app: LinkSessionBridgeApp;
  readonly workspace: string;
  readonly state: LinkSessionBridgeState;
  readonly detail: string;
}

export type LinkSessionBridgeSendStatus = "completed" | "rejected" | "uncertain" | "timeout";

export interface LinkSessionBridgeSendResult {
  readonly status: LinkSessionBridgeSendStatus;
  readonly reply?: string;
  readonly reason?: string;
}

export interface LinkSessionBridgeGuideInput {
  readonly sessionUid: string;
  readonly app: LinkSessionBridgeApp;
  readonly deviceId: string;
}

export interface LinkSessionBridgeStatusInput {
  readonly sessionUid: string;
  readonly app: LinkSessionBridgeApp;
  readonly deviceId: string;
}

export interface LinkSessionBridgeSendInput {
  readonly sessionUid: string;
  readonly app: LinkSessionBridgeApp;
  readonly deviceId: string;
  readonly requestId: string;
  readonly text: string;
}

export interface LinkSessionBridgeResetInput {
  readonly sessionUid: string;
  readonly app: LinkSessionBridgeApp;
  readonly deviceId: string;
}

function sessionUidQuery(sessionUid: string): string {
  return new URLSearchParams({ sessionUid }).toString();
}

/** GET only reads already-known discovery state; it never starts an application. */
export function getLinkCatalog(options: { readonly deviceId?: string; readonly sessionUid?: string } = {}): Promise<FetchResult<LinkCatalog>> {
  const params = new URLSearchParams({
    deviceId: options.deviceId ?? LINK_LOCAL_DEVICE,
    ...(typeof options.sessionUid === "string" && options.sessionUid.trim().length > 0 ? { sessionUid: options.sessionUid } : {}),
  });
  return fetchSuperfish<LinkCatalog>(`${AGENT_LINKS_PATH}/catalog?${params.toString()}`);
}

/** POST /probe is only sent after an explicit click. Empty location fields are omitted. */
export function probeLinkDevice(input: LinkProbeInput): Promise<FetchResult<LinkCatalog>> {
  const body: Record<string, string> = { deviceId: input.deviceId };
  if (typeof input.sessionUid === "string" && input.sessionUid.trim().length > 0) body.sessionUid = input.sessionUid;
  if (input.app) body.app = input.app;
  if (typeof input.executable === "string" && input.executable.length > 0) body.executable = input.executable;
  if (typeof input.dataDir === "string" && input.dataDir.length > 0) body.dataDir = input.dataDir;
  return fetchSuperfish<LinkCatalog>(`${AGENT_LINKS_PATH}/probe`, jsonRequestInit(body));
}

export function getLinkBinding(sessionUid: string): Promise<FetchResult<LinkBindingResult>> {
  return fetchSuperfish<LinkBindingResult>(`${AGENT_LINKS_PATH}/binding?${sessionUidQuery(sessionUid)}`);
}

export function findLinkTargets(input: LinkTargetQuery): Promise<FetchResult<LinkTargetList>> {
  return fetchSuperfish<LinkTargetList>(`${AGENT_LINKS_PATH}/targets`, jsonRequestInit({
    sessionUid: input.sessionUid,
    deviceId: input.deviceId,
    app: input.app,
    query: input.query,
  }));
}

export function bindLink(input: LinkBindInput): Promise<FetchResult<{ readonly binding: LinkBinding }>> {
  const body: Record<string, unknown> = {
    sessionUid: input.sessionUid,
    expectedGeneration: input.expectedGeneration,
    deviceId: input.deviceId,
    app: input.app,
    profileId: input.profileId,
    workspace: input.workspace,
    nativeId: input.nativeId,
    title: input.title,
    tier: input.tier,
    mode: input.mode,
    keepContext: input.keepContext,
  };
  if (typeof input.model === "string" && input.model.length > 0) body.model = input.model;
  return fetchSuperfish<{ readonly binding: LinkBinding }>(`${AGENT_LINKS_PATH}/bind`, jsonRequestInit(body));
}

export function unbindLink(input: LinkGenerationInput): Promise<FetchResult<LinkBindingResult>> {
  return fetchSuperfish<LinkBindingResult>(`${AGENT_LINKS_PATH}/unbind`, jsonRequestInit({
    sessionUid: input.sessionUid,
    expectedGeneration: input.expectedGeneration,
  }));
}

export function clearLink(input: LinkGenerationInput): Promise<FetchResult<LinkBindingResult>> {
  return fetchSuperfish<LinkBindingResult>(`${AGENT_LINKS_PATH}/clear`, jsonRequestInit({
    sessionUid: input.sessionUid,
    expectedGeneration: input.expectedGeneration,
  }));
}

export function observeLink(input: LinkGenerationInput): Promise<FetchResult<LinkObserveResult>> {
  return fetchSuperfish<LinkObserveResult>(`${AGENT_LINKS_PATH}/observe`, jsonRequestInit({
    sessionUid: input.sessionUid,
    expectedGeneration: input.expectedGeneration,
  }));
}

/**
 * Explicit owner action only: obtain a one-time WorkBuddy pairing code together with the
 * local stdio MCP launch configuration. Never called on mount or automatically.
 */
export function requestWorkbuddyPairing(sessionUid: string): Promise<FetchResult<LinkWorkbuddyPairing>> {
  return fetchSuperfish<LinkWorkbuddyPairing>(
    `${AGENT_LINKS_PATH}/workbuddy-pairing`,
    jsonRequestInit({ sessionUid }),
  );
}

/**
 * Explicit owner click only: issue (or reuse) the one-time code and the 14-field guide for the
 * opt-in session bridge. Never called on mount, on expand or on a timer.
 */
export function requestSessionBridgeGuide(
  input: LinkSessionBridgeGuideInput,
): Promise<FetchResult<LinkSessionBridgeGuide>> {
  return fetchSuperfish<LinkSessionBridgeGuide>(
    `${AGENT_LINKS_PATH}/session-bridge-guide`,
    jsonRequestInit({ sessionUid: input.sessionUid, app: input.app, deviceId: input.deviceId }),
  );
}

/** Explicit owner click only: check bridge status once (advances pairing acceptance). */
export function probeSessionBridge(
  input: LinkSessionBridgeStatusInput,
): Promise<FetchResult<LinkSessionBridgeStatus>> {
  return fetchSuperfish<LinkSessionBridgeStatus>(
    `${AGENT_LINKS_PATH}/session-bridge-status`,
    jsonRequestInit({ sessionUid: input.sessionUid, app: input.app, deviceId: input.deviceId }),
  );
}

/** Explicit owner click only: send one task to the online session and await its real reply. */
export function sendSessionBridgeTask(
  input: LinkSessionBridgeSendInput,
): Promise<FetchResult<LinkSessionBridgeSendResult>> {
  return fetchSuperfish<LinkSessionBridgeSendResult>(
    `${AGENT_LINKS_PATH}/session-bridge-send`,
    {
      ...jsonRequestInit({
        sessionUid: input.sessionUid,
        app: input.app,
        deviceId: input.deviceId,
        requestId: input.requestId,
        text: input.text,
      }),
      timeoutMs: SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS,
    },
  );
}

/** Explicit owner click only: clear the SuperFish-side bridge pairing for this lane. */
export function resetSessionBridge(
  input: LinkSessionBridgeResetInput,
): Promise<FetchResult<{ readonly app: LinkSessionBridgeApp; readonly reset: true }>> {
  return fetchSuperfish<{ readonly app: LinkSessionBridgeApp; readonly reset: true }>(
    `${AGENT_LINKS_PATH}/session-bridge-reset`,
    jsonRequestInit({ sessionUid: input.sessionUid, app: input.app, deviceId: input.deviceId }),
  );
}

/* ── Pure display metadata / helpers (shared by settings, rail and project editors) ─────────── */

export const LINK_TIER_ORDER: readonly LinkTier[] = ["sidebar", "background", "task", "connector"];

export const LINK_TIER_LABEL: Readonly<Record<LinkTier, string>> = {
  sidebar: "侧栏接续",
  background: "后台对话",
  task: "后台任务分派",
  connector: "连接器",
};

export const LINK_EVIDENCE_LABEL: Readonly<Record<LinkEvidence, string>> = {
  available: "可用",
  unsupported: "不支持",
  unknown: "待验证",
  offline: "离线",
  auth: "需要登录",
  setup: "需要安装或配置",
};

export const LINK_EVIDENCE_REASON: Readonly<Record<LinkEvidence, string>> = {
  available: "",
  unsupported: "目标未提供这项能力",
  unknown: "尚未获得可信证据",
  offline: "目标当前离线",
  auth: "尚未完成或已失效的登录状态",
  setup: "需要先安装或配置对应组件/连接器",
};

export const LINK_MODE_LABEL: Readonly<Record<LinkMode, string>> = {
  self: "本体",
  command: "默认指挥",
  direct: "程序直传",
};

export interface LinkAppSubDefinition {
  readonly app: LinkApp;
  readonly label: string;
}

export interface LinkAppDefinition {
  readonly app: LinkApp;
  readonly label: string;
  readonly subs: readonly LinkAppSubDefinition[];
}

/** Application-level rows are exactly five; ChatGPT exposes chat and in-package Codex as sub-capabilities. */
export const LINK_APP_DEFINITIONS: readonly LinkAppDefinition[] = [
  { app: "dsh", label: "DeepSeek Harness", subs: [{ app: "dsh", label: "" }] },
  {
    app: "chatgpt",
    label: "ChatGPT",
    subs: [{ app: "chatgpt", label: "普通聊天" }, { app: "codex", label: "包内 Codex" }],
  },
  { app: "antigravity", label: "Antigravity", subs: [{ app: "antigravity", label: "" }] },
  { app: "workbuddy", label: "WorkBuddy", subs: [{ app: "workbuddy", label: "" }] },
  { app: "zcode", label: "ZCode", subs: [{ app: "zcode", label: "" }] },
];

export function linkAppDisplayName(app: LinkApp): string {
  if (app === "codex") return "ChatGPT · 包内 Codex";
  if (app === "chatgpt") return "ChatGPT · 普通聊天";
  return LINK_APP_DEFINITIONS.find((definition) => definition.app === app)?.label ?? app;
}

export interface LinkSubCapability {
  readonly app: LinkApp;
  readonly label: string;
  readonly entry: LinkEntry | null;
}

export interface LinkAppGroup {
  readonly app: LinkApp;
  readonly label: string;
  readonly subs: readonly LinkSubCapability[];
}

export function buildLinkAppGroups(entries: readonly LinkEntry[] | null | undefined): LinkAppGroup[] {
  const byApp = new Map<LinkApp, LinkEntry>();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.app !== "string" || byApp.has(entry.app)) continue;
    byApp.set(entry.app, entry);
  }
  return LINK_APP_DEFINITIONS.map((definition) => ({
    app: definition.app,
    label: definition.label,
    subs: definition.subs.map((sub) => ({ app: sub.app, label: sub.label, entry: byApp.get(sub.app) ?? null })),
  }));
}

export function linkEntryForApp(entries: readonly LinkEntry[] | null | undefined, app: LinkApp): LinkEntry | null {
  return Array.isArray(entries) ? entries.find((entry) => entry?.app === app) ?? null : null;
}

export interface LinkQuickTargetOption {
  /** Effective target app used by the binding panel (`chatgpt` and `codex` stay distinct). */
  readonly app: LinkApp;
  readonly group: string;
  readonly subLabel: string;
  readonly label: string;
}

/**
 * Selectable continuation targets for the quick-create hand-off. It mirrors the five application
 * rows exactly (DeepSeek Harness, ChatGPT, Antigravity, WorkBuddy, ZCode); ChatGPT is split into
 * its two sub-capabilities "ChatGPT · 普通聊天" and "ChatGPT · 包内 Codex". Selecting an option
 * only seeds the panel form — it never probes, binds or sends anything by itself.
 */
export const LINK_QUICK_TARGET_OPTIONS: readonly LinkQuickTargetOption[] = LINK_APP_DEFINITIONS.flatMap((definition) =>
  definition.subs.map((sub) => ({
    app: sub.app,
    group: definition.label,
    subLabel: sub.label,
    label: sub.label ? `${definition.label} · ${sub.label}` : definition.label,
  })),
);

export function linkQuickTargetLabel(app: LinkApp | string | null | undefined): string {
  if (!app) return "";
  return LINK_QUICK_TARGET_OPTIONS.find((option) => option.app === app)?.label ?? String(app);
}

export interface LinkInitialSelection {
  readonly app: LinkApp;
  readonly subApp: LinkApp;
  readonly mode: LinkMode;
}

/**
 * Maps the quick-create hand-off target into the panel's initial form selection. With no target
 * the historical local/self defaults stay untouched. An external target starts on "默认指挥"
 * (the user may still explicitly switch to "程序直传" or back to self). Never probes or binds.
 */
export function linkInitialSelection(app?: LinkApp | null, mode?: LinkMode): LinkInitialSelection {
  const validMode: LinkMode | null = mode === "self" || mode === "command" || mode === "direct" ? mode : null;
  if (!app) return { app: "dsh", subApp: "dsh", mode: validMode ?? "self" };
  const effective = LINK_QUICK_TARGET_OPTIONS.find((option) => option.app === app);
  if (!effective) return { app: "dsh", subApp: "dsh", mode: validMode ?? "self" };
  return {
    app: app === "codex" ? "chatgpt" : app,
    subApp: app,
    mode: validMode ?? "command",
  };
}

/** Unknown or missing capability evidence is always reported as "unknown", never as available. */
export function linkTierEvidence(entry: LinkEntry | null | undefined, tier: LinkTier): LinkEvidence {
  const evidence = entry?.capabilities?.tiers?.[tier];
  return evidence === "available" || evidence === "unsupported" || evidence === "unknown" || evidence === "offline" || evidence === "auth" || evidence === "setup"
    ? evidence
    : "unknown";
}

/**
 * Only an explicitly recommended tier that itself has trusted `available` evidence becomes a default.
 * Unknown/unavailable recommendations never silently fall through to a lower tier.
 */
export function linkRecommended(entry: LinkEntry | null | undefined): { readonly tier: LinkTier | null; readonly note: string | null } {
  const recommended = entry?.recommended ?? null;
  if (!recommended || !LINK_TIER_ORDER.includes(recommended)) return { tier: null, note: null };
  const evidence = linkTierEvidence(entry, recommended);
  if (evidence === "available") {
    return { tier: recommended, note: `建议档位：${LINK_TIER_LABEL[recommended]}（已核实可用）` };
  }
  return {
    tier: null,
    note: `建议档位「${LINK_TIER_LABEL[recommended]}」当前为「${LINK_EVIDENCE_LABEL[evidence]}」（${LINK_EVIDENCE_REASON[evidence]}），不会自动改用下一档，请手动选择已验证的能力。`,
  };
}

export function linkCapabilityNotes(entry: LinkEntry | null | undefined): readonly string[] {
  const capabilities = entry?.capabilities;
  if (!capabilities) return ["能力证据缺失，暂不可用"];
  const models = Array.isArray(capabilities.models) ? capabilities.models : [];
  return [
    `新建：${capabilities.create ? "支持" : "不支持"}`,
    `接续原会话：${capabilities.resume ? "支持" : "不支持"}`,
    capabilities.context ? "附加保留上下文：支持" : "附加保留上下文：不支持（不会接收附加内容）",
    `只读旁观：${capabilities.observe ? "支持" : "不支持"}`,
    `模型列表：${models.length > 0 ? `${models.length} 个` : "未提供"}`,
  ];
}

export interface LinkTierExplanation {
  readonly tier: LinkTier;
  readonly label: string;
  readonly evidence: LinkEvidence;
  readonly evidenceLabel: string;
  readonly reason: string;
  readonly available: boolean;
  readonly recommended: boolean;
}

export interface LinkTierGuidance {
  readonly ordered: readonly LinkTierExplanation[];
  readonly verified: readonly LinkTier[];
  readonly recommended: LinkTier | null;
}

/**
 * Explains all four tiers in their fixed priority order. Missing or malformed evidence stays
 * "unknown"; only `available` tiers become verified candidates, and nothing is auto-downgraded.
 */
export function linkTierGuidance(entry: LinkEntry | null | undefined): LinkTierGuidance {
  const recommendation = linkRecommended(entry);
  const ordered = LINK_TIER_ORDER.map((tier): LinkTierExplanation => {
    const evidence = linkTierEvidence(entry, tier);
    return {
      tier,
      label: LINK_TIER_LABEL[tier],
      evidence,
      evidenceLabel: LINK_EVIDENCE_LABEL[evidence],
      reason: LINK_EVIDENCE_REASON[evidence],
      available: evidence === "available",
      recommended: recommendation.tier === tier,
    };
  });
  return {
    ordered,
    verified: ordered.filter((item) => item.available).map((item) => item.tier),
    recommended: recommendation.tier,
  };
}

export type LinkStatusTone = "ok" | "warn" | "neutral";

/**
 * Explicit host statuses only. A list miss never reaches this function as "deleted"; unrecognized
 * raw statuses return null so the UI shows the raw value instead of inventing a send outcome.
 */
export function linkBindingStatusView(
  status: string,
  app?: LinkApp,
): { readonly text: string; readonly tone: LinkStatusTone; readonly detail?: string } | null {
  const unverifiedAccount = app !== undefined && linkAccountNeedsConfirmation(app);
  switch (status) {
    case "ready":
      return { text: "在原会话继续", tone: "ok" };
    case "deleted":
      return unverifiedAccount
        ? { text: "原会话已删除；官方账号未核，需先确认账号并手动重新绑定", tone: "warn" }
        : { text: "原会话已删除，下次发送时新建并接续", tone: "warn" };
    case "unknown":
      return unverifiedAccount
        ? { text: "暂时无法核实目标状态，已暂停发送；官方账号未核，不能判断是否换号", tone: "warn" }
        : { text: "暂时无法核实，已暂停发送", tone: "warn" };
    case "offline":
      return { text: "目标离线，已暂停发送", tone: "warn" };
    case "auth":
      return unverifiedAccount
        ? { text: "需要重新登录，已暂停发送；登录后仍需核对目标应用当前账号", tone: "warn" }
        : { text: "需要重新登录，已暂停发送", tone: "warn" };
    case "archived":
      return { text: "原会话已归档，已暂停发送", tone: "warn" };
    case "busy":
      return { text: "原会话正忙，已暂停发送", tone: "warn" };
    case "mismatch":
      return unverifiedAccount
        ? { text: "程序/配置域或目标不一致，已暂停发送；官方账号未核", tone: "warn" }
        : { text: "目标身份不一致，已暂停发送", tone: "warn" };
    case "unsupported":
      return { text: "目标暂不支持此方式，已暂停发送", tone: "warn" };
    default:
      return null;
  }
}

export function shortLinkPath(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw.length === 0) return "—";
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  return parts.length <= 3 ? raw : `…/${parts.slice(-3).join("/")}`;
}
