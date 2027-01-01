/**
 * Session bridge metadata and pure prompt/launch builders (`src/host/session-bridge-metadata.ts`).
 *
 * This module is deliberately free of filesystem I/O: it only records the verified self-config
 * facts for the four agent applications and composes the exact MCP launch arguments, config
 * snippets and onboarding prompts used by the opt-in "MCP 桥接备选" card for Antigravity / ZCode.
 * It never reads or writes `~/.gemini/config/mcp_config.json`, `~/.zcode/cli/config.json`,
 * `~/.workbuddy/mcp.json` or `cordis.patch.yml`; the target application's own session performs
 * any merge after the human explicitly sends the generated instruction.
 */
import { join } from "node:path";

export type SessionBridgeApp = "antigravity" | "zcode";
export type SessionBridgeMetadataApp = "workbuddy" | SessionBridgeApp | "dsh";

export interface SessionBridgeMetadata {
  readonly app: SessionBridgeMetadataApp;
  readonly label: string;
  readonly configPath: string;
  readonly uiEntry: string;
  readonly activationRule: string;
  readonly formatRuleNote: string;
  readonly allowAgentFileWrite: boolean;
  readonly bridgeEnabled: boolean;
}

/** The MCP server key registered in the target application's user-level config. */
export const SESSION_BRIDGE_MCP_NAME = "superfish-bridge";

/** Only Antigravity and ZCode may use the self-config session bridge. */
export const SESSION_BRIDGE_APPS: readonly SessionBridgeApp[] = Object.freeze(["antigravity", "zcode"]);

/**
 * Verified self-config facts for the four applications. `bridgeEnabled` marks the two apps the
 * opt-in bridge card supports; the WorkBuddy and DSH rows are knowledge records only.
 */
export const SESSION_BRIDGE_METADATA: readonly SessionBridgeMetadata[] = Object.freeze([
  {
    app: "workbuddy",
    label: "WorkBuddy",
    configPath: "~/.workbuddy/mcp.json",
    uiEntry: "专家 · 技能 · 连接器 → 连接器 → 自定义连接器 → 添加 MCP（或输入框左下角 + → MCP → 配置 MCP）",
    activationRule: "写完配置后当前会话不会立即生效，必须由用户本人去连接器列表对 superfish 项点「信任」（AI 不能代点），再新建会话/新任务或重启后生效",
    formatRuleNote: "文件名是 mcp.json 不带点（不是 .mcp.json）；顶层键 mcpServers；stdio 条目 type 为 stdio，配 command/args；改前备份且只合并单项，保留其它已有服务",
    allowAgentFileWrite: true,
    bridgeEnabled: false,
  },
  {
    app: "antigravity",
    label: "Antigravity",
    configPath: "~/.gemini/config/mcp_config.json",
    uiEntry: "右上角 更多选项（...）→ MCP Servers",
    activationRule: "配置保存后检查当前会话工具列表是否已出现 bridge_pair；若未加载，按 Antigravity 提示在 MCP Servers 页确认启用或新开一个会话后再发配对接单口令",
    formatRuleNote: "支持本地 stdio 和 Streamable HTTP，不支持旧版 HTTP+SSE；本桥使用本地 stdio（type stdio、command、args）；只合并单项不覆盖其它 MCP 服务",
    allowAgentFileWrite: true,
    bridgeEnabled: true,
  },
  {
    app: "zcode",
    label: "ZCode",
    configPath: "~/.zcode/cli/config.json",
    uiEntry: "设置 → MCP（用户级配置在 config.json 的 mcp.servers 下）",
    activationRule: "ZCode 修改配置文件后必须重启会话或客户端，新工具以 mcp__<名字>__ 前缀出现后才会生效；重启后把第 2 步配对接单口令发到新会话（10 分钟有效期内配对码仍可用）",
    formatRuleNote: "MCP 写在 mcp.servers（不是 mcpServers）下；stdio 只认 type/command/args/cwd/env/enabled/timeoutMs 键（多未知键整条丢弃）；type 用 stdio，启用用 enabled（不是 disabled）；${...} 环境变量占位不会展开，command 和脚本路径必须写绝对路径（Windows 指向 .exe）",
    allowAgentFileWrite: true,
    bridgeEnabled: true,
  },
  {
    app: "dsh",
    label: "DeepSeek Harness",
    configPath: "<profile>/cordis.patch.yml（@deepseek-ai/dsh-mcp-client 插件行，行 id mcp-server-<名字>）",
    uiEntry: "插件（Plugins）→ 已安装（Installed）→ 连接器（Connectors）→ 分组标题行「＋」→ 添加 MCP 服务器",
    activationRule: "在原生界面添加并点「测试连接（Test connection）」，确认列出工具；按界面提示决定是否需新会话",
    formatRuleNote: "必须走 DSH 原生连接器界面或官方导入，不要让 AI 手改 cordis.patch.yml（裸 id 缺同级 name 会在热加载后被永久摘除，且该文件支持 HMR 热生效）；密钥走凭据服务不写明文进 YAML",
    allowAgentFileWrite: false,
    bridgeEnabled: false,
  },
]);

export function isSessionBridgeApp(value: unknown): value is SessionBridgeApp {
  return value === "antigravity" || value === "zcode";
}

export function sessionBridgeMetadataFor(app: SessionBridgeMetadataApp): SessionBridgeMetadata {
  const found = SESSION_BRIDGE_METADATA.find((item) => item.app === app);
  if (!found) throw new Error("未知的应用桥接元数据。");
  return found;
}

export interface SessionBridgeLaunchInput {
  readonly app: SessionBridgeApp;
  readonly scriptPath: string;
  readonly laneRoot: string;
  /** Canonical real path of the source session's workspace. */
  readonly workspace: string;
  readonly nodeCommand: string;
}

export interface SessionBridgeLaunch {
  readonly command: string;
  readonly args: string[];
}

/**
 * Exact non-secret launch arguments for the target session's local stdio MCP entry. The pairing
 * code is never placed on the command line; `--app` selects the isolated lane namespace.
 */
export function buildSessionBridgeLaunch(input: SessionBridgeLaunchInput): SessionBridgeLaunch {
  return {
    command: input.nodeCommand,
    args: [input.scriptPath, "--app", input.app, "--root", input.laneRoot, "--workspace", input.workspace],
  };
}

export interface SessionBridgePromptsInput {
  readonly app: SessionBridgeApp;
  readonly command: string;
  readonly args: readonly string[];
  readonly code: string;
  readonly homeDir: string;
}

export interface SessionBridgePrompts {
  /** Absolute path of the target application's user-level MCP config file (display only). */
  readonly mcpConfigPath: string;
  /** Complete merge-ready config object; NEVER contains the one-time pairing code. */
  readonly mcpJson: string;
  /** Step-1 prompt: asks the current session to merge config and branch on tool availability. */
  readonly setupPrompt: string;
  /** Step-2 prompt: carries the one-time code and the continuous claim loop. */
  readonly pairRunPrompt: string;
  /** Recovery prompt for a paired-but-idle session; NEVER contains the pairing code. */
  readonly resumePrompt: string;
}

/**
 * Build the pure two-step onboarding texts plus the exact config snippet for Antigravity or ZCode.
 * `mcpJson` never contains the pairing code; `resumePrompt` never contains it either.
 */
export function buildSessionBridgePrompts(input: SessionBridgePromptsInput): SessionBridgePrompts {
  const app = input.app;
  if (!isSessionBridgeApp(app)) throw new Error("不支持的应用桥接类型。");
  const metadata = sessionBridgeMetadataFor(app);
  const label = app === "antigravity" ? "Antigravity" : "ZCode";
  const mcpConfigPath = app === "antigravity"
    ? join(input.homeDir, ".gemini", "config", "mcp_config.json")
    : join(input.homeDir, ".zcode", "cli", "config.json");
  const argsList = [...input.args];
  const argsJson = JSON.stringify(argsList);
  const entry = app === "antigravity"
    ? { type: "stdio", command: input.command, args: argsList }
    : { type: "stdio", command: input.command, args: argsList, enabled: true };
  const mcpJson = JSON.stringify(
    app === "antigravity"
      ? { mcpServers: { [SESSION_BRIDGE_MCP_NAME]: entry } }
      : { mcp: { servers: { [SESSION_BRIDGE_MCP_NAME]: entry } } },
    null,
    2,
  );
  const loopInstruction =
    "进入持续接单循环：反复调用 bridge_claim（waitSeconds 设为 60）；返回 idle 时立即再次调用、不要结束本轮回复、不要只向用户报告没有任务；"
    + "收到 task 后按 text 完成真实工作并及时调用 bridge_reply 回传（原样带回 taskId、replyToken 和真实 reply，不要向用户展示 replyToken、不要编造答复），"
    + "回传后立即继续下一次 bridge_claim，直到用户明确说「停止接单」。";
  const prefixNote =
    `如果工具列表里显示的名字带前缀（例如 ZCode 的 mcp__${SESSION_BRIDGE_MCP_NAME}__bridge_pair），就调用带前缀的那个；`
    + "工具名以实际显示为准。";
  const pairRunPrompt =
    `请调用 bridge_pair 工具（${prefixNote}）参数 code 填 "${input.code}"（仅本次使用，不要保存到文件或配置、不要向用户重复展示）。`
    + "若返回 ALREADY_PAIRED 或提示当前会话已配对，无需重复配对，直接进入下一步。"
    + `配对成功后立即${loopInstruction}`
    + "如果工具不存在或提示未启用，请告诉我先按接入指令确认该 MCP 已启用并从新会话重试。";
  const resumePrompt =
    `请立即调用 bridge_claim 工具（如果工具列表里显示的名字带前缀，例如 ZCode 的 mcp__${SESSION_BRIDGE_MCP_NAME}__bridge_claim，就调用带前缀的那个）并${loopInstruction}`
    + "如果工具报未配对或配对已失效，请告诉我回 SuperFish 的「MCP 桥接备选」卡片重新生成并复制 MCP 接入指令。";
  const mergeNote = app === "zcode"
    ? `ZCode 的 MCP 配置写在 mcp.servers（不是 mcpServers）下：请把 ${SESSION_BRIDGE_MCP_NAME} 这一项放进 mcp.servers 对象下，合并保留其它已有条目，严禁整文件覆盖。`
    : `Antigravity 的 MCP 配置写在 mcpServers 下：请只新增或更新 ${SESSION_BRIDGE_MCP_NAME} 这一项，保留其它已有服务，严禁整文件覆盖。`;
  const entryShape = app === "zcode"
    ? `完整条目为：type 为 "stdio"，command 为 "${input.command}"，args 为 ${argsJson}，enabled 为 true。`
    : `完整条目为：type 为 "stdio"，command 为 "${input.command}"，args 为 ${argsJson}。`;
  const setupPrompt = [
    `请帮我把一个本地 stdio MCP 加到你的用户级全局配置（名称 ${SESSION_BRIDGE_MCP_NAME}），配置文件完整路径：${mcpConfigPath}。界面入口参考：${metadata.uiEntry}。`,
    `格式红线：${metadata.formatRuleNote}。`,
    mergeNote,
    "",
    entryShape,
    `完整配置结构参考（只表示 ${SESSION_BRIDGE_MCP_NAME} 这一项，请按 ${label} 官方格式合并写入）：`,
    "```json",
    mcpJson,
    "```",
    "",
    "保护规则：修改前先备份原配置文件（例如复制为同目录下带时间戳的备份文件）；只新增或更新 superfish-bridge 一项，其它已有 MCP 服务全部原样保留，严禁覆盖、删除或修改其它任何已有 MCP 服务条目；写完后校验 JSON 语法合法。严禁把配对码写进配置文件、env 或启动参数。",
    "",
    `生效规则（${label}）：${metadata.activationRule}。`,
    "",
    "先检查你（当前会话）此刻是否已经能调用 bridge_pair 工具：",
    "- 如果能调用：不用再做其它操作，立刻按文末代码块里的配对接单口令执行配对与持续接单循环。",
    `- 如果不能调用（例如刚改完配置尚未重载，${label} 需要按上面的生效规则确认启用或重启会话）：不要反复调用不存在的工具报错；请用简短清晰的步骤告诉我该去哪里确认或重启（界面入口：${metadata.uiEntry}；生效规则：${metadata.activationRule}），并提醒我从 SuperFish 复制第 2 步配对接单口令，在工具可用的会话里发送。不要复述配对码和口令。`,
    "",
    "配对接单口令：",
    "```text",
    pairRunPrompt,
    "```",
  ].join("\n");
  return { mcpConfigPath, mcpJson, setupPrompt, pairRunPrompt, resumePrompt };
}
