/**
 * 设置 → 设备与 Agent 看板与配置弹窗的纯模型（无 React）。
 *
 * 约定：
 *  - 看板应用固定顺序：dsh, codex, antigravity, workbuddy, zcode, chatgpt，6 项齐全、分组互斥、并集完整；
 *  - 设备在线状态只按真实证据：catalog 的 onlineState/online 优先；本机无 catalog 证据时按本机进程事实
 *    标 online；仅出现在 /stations 且 lastProbeStatus === "ready" 的节点标 unverified（已握手，待确认 Agent 在线），
 *    绝不把未知或未确认说成在线；
 *  - 本机位置校验逐分支等价于既有设置页的 checkSavedLocation 逻辑（HTTP 200 不等于保存成功）。
 */
import {
  LINK_APP_DEFINITIONS,
  linkEntryForApp,
  linkTierGuidance,
  type LinkApp,
  type LinkCatalog,
  type LinkDevice,
  type LinkEntry,
  type LinkScope,
  type LinkTier,
} from "./api.ts";

export interface AgentBadgeInfo {
  app: LinkApp;
  label: string;
  groupLabel: string;
  shortMark: string;
  color: string;
  bg: string;
}

function groupLabelFor(app: LinkApp): string {
  for (const definition of LINK_APP_DEFINITIONS) {
    if (definition.app === app || definition.subs.some((sub) => sub.app === app)) return definition.label;
  }
  return app;
}

const BADGE_SEEDS: Readonly<Record<LinkApp, { label: string; shortMark: string; color: string; bg: string }>> = {
  dsh: { label: "DeepSeek Harness（本体）", shortMark: "DS", color: "#1F4FD8", bg: "#E7EEFF" },
  codex: { label: "ChatGPT · 包内 Codex", shortMark: "CX", color: "#0B6E4F", bg: "#E2F5EC" },
  chatgpt: { label: "ChatGPT · 普通聊天", shortMark: "GPT", color: "#0F7350", bg: "#E4F4EC" },
  antigravity: { label: "Antigravity", shortMark: "AG", color: "#7A2EB8", bg: "#F2E8FB" },
  workbuddy: { label: "WorkBuddy", shortMark: "WB", color: "#B45309", bg: "#FDF1DF" },
  zcode: { label: "ZCode", shortMark: "ZC", color: "#0E7490", bg: "#E0F5FA" },
};

export function agentBadgeInfo(app: LinkApp): AgentBadgeInfo {
  const seed = BADGE_SEEDS[app] ?? { label: app, shortMark: app.slice(0, 2).toUpperCase(), color: "#374151", bg: "#EEF0F4" };
  return {
    app,
    label: seed.label,
    groupLabel: groupLabelFor(app),
    shortMark: seed.shortMark,
    color: seed.color,
    bg: seed.bg,
  };
}

export function listBoardAgentOrder(): readonly LinkApp[] {
  return ["dsh", "codex", "antigravity", "workbuddy", "zcode", "chatgpt"];
}

export type BoardAgentBucket = "ready" | "setup" | "missing";

export interface BoardAgentItem {
  app: LinkApp;
  badge: AgentBadgeInfo;
  entry: LinkEntry | null;
  bucket: BoardAgentBucket;
  statusLabel: string;
  detail: string;
  readyTiers: readonly LinkTier[];
}

/**
 * 三组互斥规则（针对固定 6 个应用逐一判定，结果稳定、无重叠、并集等于全部 6 项）：
 *  options?.isLocal 缺省视为 false（非本机/未声明设备上下文）。
 *  1) 仅 options?.isLocal === true 且 app === "dsh"（本机宿主进程本身正在运行）→ 恒归 ready、statusLabel 为「原生已连接」，
 *     即便 entry 缺失或 installed 为 false/null 也不例外（消除左「未识别」右「已连接」矛盾），且先于 missing 判定；
 *  2) entry 缺失或 installed === false → missing（未识别）；entry 存在但 installed == null（尚未确认）同样归 missing，
 *     但 statusLabel 为「待探测确认」；
 *  3) 其它应用（含远端 dsh）installed === true 且（scope 非空 或 至少一个档位证据为 available）→ ready（已就绪）；
 *  4) 其它应用（含远端 dsh）installed === true 但 scope 为空且没有任何可用档位 → setup（识别到·待配置），
 *     statusLabel 按缺失面区分「待核验位置」/「待接入配置」（正常规则下只出现前者）。
 */
export function classifyBoardAgents(
  entries: readonly LinkEntry[] | null | undefined,
  options?: { readonly isLocal?: boolean },
): {
  ready: BoardAgentItem[];
  setup: BoardAgentItem[];
  missing: BoardAgentItem[];
  all: BoardAgentItem[];
} {
  const all = listBoardAgentOrder().map((app): BoardAgentItem => {
    const badge = agentBadgeInfo(app);
    const entry = linkEntryForApp(entries, app);
    const readyTiers = entry ? linkTierGuidance(entry).verified : [];
    if (app === "dsh" && options?.isLocal === true) {
      return {
        app,
        badge,
        entry,
        bucket: "ready",
        statusLabel: "原生已连接",
        detail: "本机 DeepSeek Harness 宿主进程正在运行，原生已连接，可直接使用",
        readyTiers,
      };
    }
    if (!entry) {
      return {
        app,
        badge,
        entry: null,
        bucket: "missing",
        statusLabel: "未识别",
        detail: "尚未完成探测确认",
        readyTiers: [],
      };
    }
    if (entry.installed === false) {
      return {
        app,
        badge,
        entry,
        bucket: "missing",
        statusLabel: "未识别",
        detail: entry.detail || "未在当前设备识别到该应用",
        readyTiers,
      };
    }
    if (entry.installed !== true) {
      return {
        app,
        badge,
        entry,
        bucket: "missing",
        statusLabel: "待探测确认",
        detail: entry.detail || "尚未完成探测确认",
        readyTiers,
      };
    }
    const hasScope = entry.scope !== null && entry.scope !== undefined;
    if (hasScope || readyTiers.length > 0) {
      return {
        app,
        badge,
        entry,
        bucket: "ready",
        statusLabel: "已就绪",
        detail: entry.detail || "程序与配置域已核验",
        readyTiers,
      };
    }
    return {
      app,
      badge,
      entry,
      bucket: "setup",
      statusLabel: hasScope ? "待接入配置" : "待核验位置",
      detail: entry.detail || "已识别到该应用，尚未核验位置或可用档位",
      readyTiers,
    };
  });
  return {
    ready: all.filter((item) => item.bucket === "ready"),
    setup: all.filter((item) => item.bucket === "setup"),
    missing: all.filter((item) => item.bucket === "missing"),
    all,
  };
}

export type BoardAgentStatusTone = "ok" | "warn" | "muted" | "danger";

export interface BoardAgentStatus {
  readonly label: string;
  readonly tone: BoardAgentStatusTone;
}

/**
 * 设备空间里每个 Agent 的唯一主状态词（IN-2026-12-31-010 设置设备空间）。
 * 只由真实证据决定：本机 DSH 恒「原生已连接」；WorkBuddy（本机）按 wbState；
 * 其它应用按 entry.installed / scope / 可用档位推导，绝不把 installed 当连接、把未知当可用。
 */
export function boardAgentStatus(
  item: BoardAgentItem,
  options: { readonly isLocal: boolean; readonly wbState: WorkbuddyBoardState },
): BoardAgentStatus {
  if (item.app === "dsh") {
    if (options.isLocal) return { label: "原生已连接", tone: "ok" };
    if (!item.entry) return { label: "尚未探测", tone: "muted" };
    if (item.entry.installed === false) return { label: "未找到程序", tone: "muted" };
    if (item.entry.installed !== true) return { label: "待探测确认", tone: "warn" };
    return item.bucket === "ready" ? { label: "已核验", tone: "ok" } : { label: "未核验", tone: "warn" };
  }
  if (item.app === "workbuddy" && options.isLocal) {
    if (options.wbState === "ready") return { label: "已接入可接单", tone: "ok" };
    if (options.wbState === "paired-idle") return { label: "已配对待接单", tone: "warn" };
    return { label: "待配对", tone: "muted" };
  }
  if (item.app === "chatgpt") return { label: "不支持自动控制", tone: "muted" };
  if (!item.entry) return { label: "尚未探测", tone: "muted" };
  if (item.entry.installed === false) return { label: "未找到程序", tone: "muted" };
  if (item.entry.installed !== true) return { label: "待探测确认", tone: "warn" };
  if (item.bucket === "ready") return { label: "可连接", tone: "ok" };
  return { label: "已找到程序 · 待检测", tone: "warn" };
}

export interface BoardDevice {
  deviceId: string;
  label: string;
  onlineState: "online" | "offline" | "unverified";
  statusLabel: string;
  isLocal: boolean;
  detail?: string;
}

const ONLINE_STATE_LABEL: Readonly<Record<BoardDevice["onlineState"], string>> = {
  online: "在线",
  offline: "离线",
  unverified: "待确认",
};

function deviceOnlineState(device: LinkDevice): BoardDevice["onlineState"] {
  if (device.onlineState === "online" || device.onlineState === "unverified" || device.onlineState === "offline") {
    return device.onlineState;
  }
  return device.online ? "online" : "offline";
}

function stationString(station: Record<string, unknown>, key: string): string {
  const value = station[key];
  return typeof value === "string" ? value : "";
}

export function buildBoardDevices(
  catalogDevices: readonly LinkDevice[] | undefined,
  stations?: readonly Record<string, unknown>[] | null,
): BoardDevice[] {
  const devices = Array.isArray(catalogDevices)
    ? catalogDevices.filter((device): device is LinkDevice => Boolean(device) && typeof device.deviceId === "string")
    : [];
  const stationList = Array.isArray(stations)
    ? stations.filter((station): station is Record<string, unknown> => Boolean(station) && typeof station === "object" && !Array.isArray(station))
    : [];
  const stationById = new Map<string, Record<string, unknown>>();
  for (const station of stationList) {
    const nodeId = stationString(station, "nodeId");
    if (nodeId && !stationById.has(nodeId)) stationById.set(nodeId, station);
  }

  const out: BoardDevice[] = [];
  const seen = new Set<string>();
  const localInCatalog = devices.find((device) => device.deviceId === "local");
  const localState: BoardDevice["onlineState"] = localInCatalog ? deviceOnlineState(localInCatalog) : "online";
  out.push({
    deviceId: "local",
    label: "本机",
    onlineState: localState,
    statusLabel: ONLINE_STATE_LABEL[localState],
    isLocal: true,
    ...(localState === "online" ? { detail: "本机在线" } : {}),
  });
  seen.add("local");

  for (const device of devices) {
    if (device.deviceId === "local" || seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    const station = stationById.get(device.deviceId);
    const state = deviceOnlineState(device);
    const detailParts: string[] = [];
    if (station) {
      const probeDetail = stationString(station, "lastProbeDetail");
      const lastProbeAt = stationString(station, "lastProbeAt");
      if (probeDetail) detailParts.push(probeDetail);
      else if (lastProbeAt) detailParts.push(`最近探测：${lastProbeAt}`);
    }
    out.push({
      deviceId: device.deviceId,
      label: device.label || (station ? stationString(station, "name") : "") || device.deviceId,
      onlineState: state,
      statusLabel: ONLINE_STATE_LABEL[state],
      isLocal: false,
      ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
    });
  }

  for (const station of stationList) {
    const nodeId = stationString(station, "nodeId");
    if (!nodeId || seen.has(nodeId)) continue;
    seen.add(nodeId);
    const enabled = station.enabled !== false;
    const probeStatus = stationString(station, "lastProbeStatus");
    // 仅 stations 给出 ready 握手证据、而 catalog 未给出在线状态时，最多标 unverified，绝不谎报在线。
    const state: BoardDevice["onlineState"] = enabled && probeStatus === "ready" ? "unverified" : "offline";
    const probeDetail = stationString(station, "lastProbeDetail");
    const detail = state === "unverified"
      ? "已握手，待确认 Agent 在线"
      : (probeDetail || (probeStatus ? `最近探测：${probeStatus}` : "尚未探测"));
    out.push({
      deviceId: nodeId,
      label: stationString(station, "name") || nodeId,
      onlineState: state,
      statusLabel: ONLINE_STATE_LABEL[state],
      isLocal: false,
      detail,
    });
  }
  return out;
}

/* ── 本机位置校验（与 AgentLinkSettings 的 checkSavedLocation 逐分支等价） ───────────────────── */

export interface LocationCandidate {
  app: LinkApp;
  label: string;
  deviceId: string;
  executable: string;
  dataDir: string;
}

export type SavedLocationVerdict = { ok: boolean; applyResponseCatalog: boolean; message: string };

/** Case-insensitive, slash-normalized local path key for comparing trusted location echoes. */
function normalizedLocalPath(raw: string): string {
  let value = raw.trim().replace(/\//g, "\\").replace(/\\+/g, "\\");
  if (!/^[A-Za-z]:\\$/.test(value)) value = value.replace(/\\+$/, "");
  return value.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Only an object whose entries array holds plain app-bearing records is a catalog this view may
 * store as trusted state; malformed arrays are rejected instead of reaching rendering.
 */
function returnedCatalog(value: unknown): LinkCatalog | null {
  if (!isRecord(value)) return null;
  const entries = (value as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return null;
  if (!entries.every((item) => isRecord(item) && typeof item.app === "string")) return null;
  return value as unknown as LinkCatalog;
}

function executableEchoMatches(returned: string | null, candidate: string): boolean {
  return typeof returned === "string"
    && returned.length > 0
    && normalizedLocalPath(returned) === normalizedLocalPath(candidate);
}

function dataDirectoryEchoMatches(returned: string | null, candidate: string): boolean {
  return typeof returned === "string"
    && returned.length > 0
    && normalizedLocalPath(returned) === normalizedLocalPath(candidate);
}

/**
 * Decide whether a successful HTTP probe response actually proves that "candidate" was verified
 * and saved. Missing or duplicate entries, an unconfirmed install state, an empty scope, an
 * app/device mismatch, an incomplete scope or a location echo that still points at another path
 * all reject the success claim.
 */
export function checkSavedLocationVerdict(candidate: LocationCandidate, value: unknown): SavedLocationVerdict {
  const catalog = returnedCatalog(value);
  if (!catalog) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的探测结果格式无效，未确认已保存。" };
  }
  const matches = catalog.entries.filter((item) => item.app === candidate.app);
  if (matches.length === 0) {
    return {
      ok: false,
      applyResponseCatalog: false,
      message: `本机位置校验未通过：返回的探测结果缺少「${candidate.label}」的条目，未确认已保存。`,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      applyResponseCatalog: false,
      message: `本机位置校验未通过：返回的探测结果包含多个「${candidate.label}」条目，无法确认已保存。`,
    };
  }
  const entry = matches[0]!;
  const scopeRaw = (entry as { scope?: unknown }).scope;
  if (scopeRaw === null || scopeRaw === undefined) {
    const detail = typeof entry.detail === "string" ? entry.detail.trim() : "";
    return {
      ok: false,
      applyResponseCatalog: true,
      message: detail
        ? `本机位置校验未通过：${detail}`
        : `本机位置校验未通过：服务端未核实「${candidate.label}」的候选位置，未确认已保存。`,
    };
  }
  if (typeof scopeRaw !== "object" || Array.isArray(scopeRaw)) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的核验范围无效，未确认已保存。" };
  }
  const scope = scopeRaw as Partial<LinkScope>;
  if (typeof scope.app !== "string" || scope.app !== candidate.app) {
    return {
      ok: false,
      applyResponseCatalog: false,
      message: `本机位置校验未通过：返回的核验结果属于其他应用，与所选「${candidate.label}」不一致，未确认已保存。`,
    };
  }
  if (typeof scope.deviceId !== "string" || scope.deviceId !== candidate.deviceId) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的核验结果不属于本机设备，未确认已保存。" };
  }
  if (
    typeof scope.profileId !== "string" || scope.profileId.trim().length === 0
    || typeof scope.workspace !== "string" || scope.workspace.trim().length === 0
  ) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的核验范围不完整，未确认已保存。" };
  }
  if (entry.installed !== true) {
    return {
      ok: false,
      applyResponseCatalog: false,
      message: `本机位置校验未通过：返回的「${candidate.label}」条目未确认已安装，未确认已保存。`,
    };
  }
  if (candidate.executable.length > 0 && !executableEchoMatches(entry.executable, candidate.executable)) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的程序位置与提交的候选不一致，未确认已保存。" };
  }
  if (candidate.dataDir.length > 0 && !dataDirectoryEchoMatches(entry.dataDir, candidate.dataDir)) {
    return { ok: false, applyResponseCatalog: false, message: "本机位置校验未通过：返回的数据目录与提交的候选不一致，未确认已保存。" };
  }
  return { ok: true, applyResponseCatalog: true, message: "" };
}

/* ── AI 代配提示词（真实接入机制，不虚构接口） ─────────────────────────────────────────────── */

/** 给本机 AI 的排查与接入提示词。所有操作都指向用户本人显式点击的面板流程。 */
export function buildLocalAiSetupPrompt(contextSummary?: string): string {
  const lines: string[] = [
    "你在一台运行 SuperFish 的电脑上，帮用户排查并接入以下智能体：",
    "1. DeepSeek Harness（本体）",
    "2. Codex（ChatGPT 包内 Codex）",
    "3. Antigravity",
    "4. WorkBuddy",
    "5. ZCode",
    "",
    "接入原则：",
    "- DSH、Codex、Antigravity、ZCode 优先走「设备与 Agent」页的可信探测与直接连接（点「检测连接」或顶部「探测」核验），不需要安装额外桥接。",
    "- 只有 WorkBuddy 与 MCP 自配置备选需要一次性配对码。请让用户在本机设备的 WorkBuddy 面板点「生成接入提示词」，或在 Antigravity / ZCode 卡片下方 MCP 接入区点「生成 MCP 接入提示词」，实时获取提示词。",
    "- 配对码、接入提示词与后续口令必须来自面板的实时返回，绝不能自行编造或改写配对码。",
    "- 手动修改 WorkBuddy 配置时，配置文件名是 mcp.json（不带点）。",
    "- 只把 mcpServers 里的 superfish-link 这一项合并进现有配置，保留其他已有服务。",
    "- 保存配置后，提醒用户本人到 WorkBuddy 里点「信任」；这一步只能用户本人操作。",
    "- 不代替用户点击信任，不自动发送测试消息，不自动绑定。",
    "",
    "禁止事项：",
    "- 不要自行修改宿主 profile 下的 cordis.patch.yml，不要写入只有 id 没有 name 的条目。",
    "- 不要在 profile 目录执行任何包安装命令。",
    "- 不要打印、复制或记录任何密钥、令牌或凭据明文。",
    "- 不要绕过面板校验强行写配置。",
    "",
    "排查步骤：",
    "1. 打开 SuperFish「设置 → 设备与 Agent」，点「探测」查看本机各智能体的识别结果。",
    "2. 按识别结果检查程序位置、数据目录与登录状态，缺失时提示用户在对应应用里完成安装或登录，或点「检测连接」重新核验。",
    "3. 连接核验通过后，核对页面显示的连接状态、可用档位与提示词对应的工作目录即可；本设置页只做设备与智能体检测、连接和生成接入提示词，不在此配置任何会话，后续在具体会话中需要接续时由用户在该会话内自行处理。",
  ];
  if (typeof contextSummary === "string" && contextSummary.trim().length > 0) {
    lines.push("", `当前环境补充：${contextSummary.trim()}`);
  }
  return lines.join("\n");
}

/** 给另一台电脑上的 AI 的远端设备接入提示词（不收集密码，握手通过才保留设备）。 */
export function buildRemoteAiSetupPrompt(contextSummary?: string): string {
  const lines: string[] = [
    "你在一台需要作为远端设备接入的电脑上，帮用户把这台电脑接入本机的 SuperFish。",
    "请先完成以下检查，并把结果如实告诉用户：",
    "1. 检查本机 OpenSSH Server 是否已启用，且允许使用密钥登录。",
    "2. 确认登录用户名、内网 IP 地址，以及 SSH 端口（默认 22）可达。",
    "3. 列出这台电脑上已安装的智能体及其可执行文件位置：DeepSeek Harness、Codex、Antigravity、ZCode、WorkBuddy。",
    "4. 若缺少 Node 或入口程序，请指出缺失项并按探测报错补齐，不要绕过校验强行写配置。",
    "",
    "然后请用户回到运行 SuperFish 的那台电脑，按下面步骤操作：",
    "1. 打开「设置 → 设备与 Agent」，点「配置设备」进入「连接新设备」。",
    "2. 选择「手动填写连接」，填入这台电脑的主机地址、登录用户名和端口。",
    "3. 点「测试并添加设备」。系统会用本机已配置的 SSH 密钥或凭据做真实握手探测；握手通过才会保留设备，失败会自动清理，不会留下假设备。",
    "",
    "请遵守：",
    "- 只需要用户告知用户名、主机地址、端口和已安装智能体的位置。",
    "- 不要向用户索要或收集密码；连接使用本机已配置的 SSH 密钥或凭据。",
    "- 不要打印、复制或记录任何密钥、令牌或凭据明文。",
    "- 不要把未验证通过的状态说成已接入。",
  ];
  if (typeof contextSummary === "string" && contextSummary.trim().length > 0) {
    lines.push("", `当前环境补充：${contextSummary.trim()}`);
  }
  return lines.join("\n");
}

/* ── WorkBuddy 三态灯（与 AgentLinkPanel.classifyWorkbuddyConnectorState 等价） ──────────────── */

export type WorkbuddyBoardState = "unpaired" | "paired-idle" | "ready";

const WB_PAIRED_IDLE_MARKERS = [
  "已配对",
  "配对已确认",
  "尚未开始领取等待",
  "没有在领取等待",
  "握手后未能保持可用状态",
] as const;

/**
 * 识别 WorkBuddy「已配对但未在领取等待（暂停接单）」的中英文上下文标志。
 * 明确排除「尚未配对」「未配对」等未配对文案，绝不只靠宽泛的「配对」二字误判。
 */
export function isWorkBuddyPairedIdleText(text: string | null | undefined): boolean {
  if (typeof text !== "string" || text.trim().length === 0) return false;
  if (text.includes("尚未配对") || text.includes("未配对")) return false;
  return WB_PAIRED_IDLE_MARKERS.some((marker) => text.includes(marker));
}

/**
 * 三态优先级（从高到低）：
 *  1) `lastProbeFailedMessage` 非 null/undefined（最近一次显式检查有失败返回，含空串）：
 *     优先信这次最新失败原因——含配对暂停标志返回 "paired-idle"，否则返回 "unpaired"
 *     （例如刚探到「尚未配对」时不被旧 `entry.detail` 残留的「已配对」带偏，也不对 available 假报 ready）。
 *  2) 无 `lastProbeFailedMessage` 且 `connector === "available"` → "ready"（已接入可接单）。
 *  3) 无 `lastProbeFailedMessage`、`connector !== "available"`，但 `entry.detail` 含配对暂停标志
 *     → "paired-idle"（覆盖真实后端 200 catalog 把「核验失败：已配对…」写进 detail 的路径）。
 *  4) 其余 → "unpaired"。
 */
export function classifyWorkbuddyBoardState(
  entry: LinkEntry | null | undefined,
  lastProbeFailedMessage?: string | null,
): WorkbuddyBoardState {
  const hasFailureMessage = lastProbeFailedMessage !== null && lastProbeFailedMessage !== undefined;
  if (hasFailureMessage) {
    return isWorkBuddyPairedIdleText(lastProbeFailedMessage) ? "paired-idle" : "unpaired";
  }
  if (entry?.capabilities?.tiers?.connector === "available") return "ready";
  if (isWorkBuddyPairedIdleText(entry?.detail ?? "")) {
    return "paired-idle";
  }
  return "unpaired";
}

/* ── 免选会话的工作目录锚点与位置输入清洗 ─────────────────────────────────────────────────── */

/**
 * 从会话列表挑一个仅用于借工作目录（cwd）的内部锚点会话标识：
 * sessionUid 为非空字符串、host 为 "dsh"、status 不是 closed / lost，且 cwd 为非空字符串的第一条；
 * 跳过 exclude 黑名单中的 uid（例如后端已报该目录在磁盘失效的候选）；找不到返回 null。
 */
export function pickAnchorSessionUid(
  sessions: readonly {
    readonly sessionUid?: unknown;
    readonly host?: unknown;
    readonly status?: unknown;
    readonly cwd?: unknown;
  }[] | null | undefined,
  exclude?: ReadonlySet<string>,
): string | null {
  if (!Array.isArray(sessions)) return null;
  for (const item of sessions) {
    if (!item || typeof item !== "object") continue;
    const rawUid = item.sessionUid;
    if (typeof rawUid !== "string") continue;
    const uid = rawUid.trim();
    if (!uid) continue;
    if (exclude && (exclude.has(uid) || exclude.has(rawUid))) continue;
    if (item.host !== "dsh") continue;
    const status = item.status;
    if (typeof status === "string" && (status === "closed" || status === "lost")) continue;
    if (typeof item.cwd !== "string" || item.cwd.trim().length === 0) continue;
    return uid;
  }
  return null;
}

const WRAPPING_QUOTES: ReadonlySet<string> = new Set(['"', "'", "“", "”", "‘", "’"]);

/** 循环剥除首尾两端的直/弯单双引号（含首尾混排），不动中间字符，最后去掉首尾空白。 */
export function stripWrappingQuotes(raw: string): string {
  let value = (typeof raw === "string" ? raw : "").trim();
  while (value.length > 0) {
    const hasFirst = WRAPPING_QUOTES.has(value[0]!);
    const hasLast = WRAPPING_QUOTES.has(value[value.length - 1]!);
    if (!hasFirst && !hasLast) break;
    if (hasFirst) value = value.slice(1);
    if (hasLast && value.length > 0 && WRAPPING_QUOTES.has(value[value.length - 1]!)) {
      value = value.slice(0, -1);
    }
    value = value.trim();
  }
  return value.trim();
}

const OFFICIAL_EXECUTABLE_NAMES: Readonly<Record<LinkApp, string>> = {
  dsh: "DeepSeek Harness.exe",
  chatgpt: "ChatGPT.exe",
  codex: "codex.exe",
  antigravity: "Antigravity.exe",
  workbuddy: "WorkBuddy.exe",
  zcode: "ZCode.exe",
};

/**
 * 清洗程序位置输入：剥首尾引号后，若非空且不以 .exe（忽略大小写）结尾，视为安装目录并补官方程序名。
 */
export function normalizeLocationExecutableInput(raw: string, app: LinkApp): string {
  const cleaned = stripWrappingQuotes(raw);
  if (!cleaned) return "";
  if (/\.exe$/i.test(cleaned)) return cleaned;
  const withoutTrailingSlash = cleaned.replace(/[\\/]+$/g, "");
  if (!withoutTrailingSlash) return cleaned;
  return `${withoutTrailingSlash}\\${OFFICIAL_EXECUTABLE_NAMES[app] ?? "app.exe"}`;
}

/**
 * 把位置校验报错统一整理成一句人话：合并重复前缀，隐藏内部字段英文名，通道限制给出明确指引。
 */
export function friendlyLocationErrorMessage(raw: string): string {
  const prefixes = ["本机位置校验未通过：", "安装位置或数据目录校验未通过："];
  let body = (typeof raw === "string" ? raw : "").trim();
  let strippedPrefix = true;
  while (strippedPrefix && body.length > 0) {
    strippedPrefix = false;
    for (const prefix of prefixes) {
      if (body.startsWith(prefix)) {
        body = body.slice(prefix.length).trim();
        strippedPrefix = true;
      }
    }
  }
  if (body.includes("本机连接通道不接受手输程序")) {
    return "该应用通过「设备与 Agent」页的接入提示词自动接入，本机连接通道不支持手输程序路径或位置修正。";
  }
  body = body
    .replace(/参数\s*executable\b/g, "程序位置")
    .replace(/参数\s*dataDir\b/g, "数据目录")
    .replace(/\bexecutable\b/g, "程序位置")
    .replace(/\bdataDir\b/g, "数据目录")
    .replace(/executable/gi, "程序位置")
    .replace(/dataDir/g, "数据目录");
  if (body.includes("必须是合法的本机可执行文件路径")) {
    if (/程序位置\s*必须是合法的本机可执行文件路径/.test(body)) {
      body = body.replace(/程序位置\s*必须是合法的本机可执行文件路径[。]?/g, "程序位置请填写安装文件夹或 .exe 程序文件的完整路径（无需带引号）");
    } else {
      body = body.replace(/必须是合法的本机可执行文件路径[。]?/g, "请填写安装文件夹或 .exe 程序文件的完整路径（无需带引号）");
    }
  } else if (body.includes("必须是合法的本机绝对路径")) {
    body = body.replace(/必须是合法的本机绝对路径[。]?/g, "请填写有效的绝对路径（例如 C:\\...）");
  }
  body = body.trim();
  return body.length > 0 ? `本机位置校验未通过：${body}` : "本机位置校验未通过：请检查填写的内容后重试。";
}
