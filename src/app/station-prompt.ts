/**
 * Layer 3 — Remote-station task prompt builder (`src/app/station-prompt.ts`).
 *
 * The historical local steering prompt ends with "call `superfish_post_steering`" instructions.
 * A remote thin worker has NO SuperFish plugin / tools, so remote tasks get this dedicated prompt:
 * identity + current bot version summary + project/room/thread/hop context + the original message
 * + an explicit remote execution boundary. The final answer is returned by the local relay
 * automatically; the remote model must not claim to have called any local tool or external channel.
 *
 * Pure string builder (no I/O, no environment, no local paths or credentials). Hard cap: 64 KiB
 * UTF-8. Oversized original bodies are truncated with an explicit marker while the boundary and
 * closing instructions are always preserved.
 */
import type { BotDetailView } from "../domain/bots-functions.ts";
import type { ProjectMemberRole } from "../domain/project-governance.ts";

export const STATION_PROMPT_MAX_BYTES = 64 * 1024;

export interface StationPromptInput {
  readonly bot: BotDetailView | null;
  readonly botId: string;
  readonly botName: string;
  readonly role?: ProjectMemberRole | string | null;
  readonly nodeName: string;
  readonly taskId?: string;
  readonly project: { readonly projectId?: string | null; readonly key?: string | null; readonly name?: string | null };
  readonly roomId: string;
  readonly threadId: string;
  readonly effectiveHop: number;
  readonly maxHops: number;
  readonly sender: { readonly actor: string; readonly kind: string; readonly senderKind?: string };
  readonly body: string;
  readonly attachmentCount: number;
  readonly ownerResume?: boolean;
  readonly maxBytes?: number;
}

function clipText(raw: unknown, maxChars: number): string {
  const text = typeof raw === "string" ? raw : raw === null || raw === undefined ? "" : String(raw);
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > Math.max(0, maxChars - 1)) break;
    out += ch;
  }
  return `${out}…`;
}

/** Clip by UTF-8 bytes without splitting surrogate pairs. */
export function clipUtf8Bytes(raw: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  const ellipsis = "…";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, "utf8"));
  let out = "";
  let used = 0;
  for (const ch of raw) {
    const bytes = Buffer.byteLength(ch, "utf8");
    if (used + bytes > budget) break;
    out += ch;
    used += bytes;
  }
  return out + ellipsis;
}

function roleLabelZh(role: string | null | undefined): string {
  if (role === "pm") return "项目经理（pm）";
  if (role === "leader") return "工作线负责人（leader）";
  if (role === "worker") return "执行成员（worker）";
  return role ? String(role) : "";
}

function senderKindLabel(kind: string | undefined): string {
  if (kind === "human") return "人类所有者";
  if (kind === "bot") return "BOT";
  if (kind === "system") return "系统";
  return kind || "未知";
}

export function buildStationTaskPrompt(input: StationPromptInput): string {
  const maxBytes =
    typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes >= 4096
      ? Math.floor(input.maxBytes)
      : STATION_PROMPT_MAX_BYTES;
  const botName = clipText(input.botName || input.bot?.name || input.botId, 160);
  const role = input.role ?? input.bot?.roleKey ?? null;
  const roleText = roleLabelZh(role);
  const nodeName = clipText(input.nodeName, 160);
  const bot = input.bot;
  const current = bot?.currentVersion ?? null;
  const whenText = clipText(current?.whenText ?? "", 1600).trim() || "（未填写）";
  const expectedText = clipText(current?.expectedText ?? "", 1600).trim() || "（未填写）";
  const avoidText = clipText(current?.avoidText ?? "", 1600).trim() || "（未填写）";
  const functionNames = Array.isArray(bot?.mountedFunctions)
    ? bot!.mountedFunctions
        .map((fn) => (typeof fn?.name === "string" && fn.name.trim() ? fn.name.trim() : ""))
        .filter((name) => name.length > 0)
    : [];
  const functionsText = functionNames.length > 0 ? clipText(functionNames.slice(0, 40).join("、"), 1200) : "（无）";

  const projectName = clipText(input.project.name || "（未命名项目）", 200);
  const projectKey = clipText(input.project.key || "", 120);
  const projectLine = projectKey ? `${projectName}（${projectKey}）` : projectName;

  const head = [
    "【SuperFish 远程驻点任务】",
    `你是 BOT「${botName}」${roleText ? `（${roleText}）` : ""}，正在远程驻点「${nodeName}」执行 SuperFish 项目推进组任务。`,
    ...(input.taskId ? [`任务编号：${input.taskId}`] : []),
    "",
    "一、远程执行边界（必须遵守）",
    "- 你是该 BOT 的远程执行实例，只负责完成下面这条推进组消息；不要改变自己的身份、岗位或项目成员关系。",
    "- 只允许在当前远程工作目录（workspace）内创建、读取或修改任务文件；不要访问、修改或删除工作目录之外的文件，不要修改系统配置。",
    "- 不要对外发送消息（邮件、IM、工单、网页提交等），不要执行需要人工确认的危险或对外动作；如任务确实需要，请在最终答复中明确写“待确认”及原因。",
    "- 本地 SuperFish 工具（如 superfish_post_steering、superfish_* 等）在这里不存在、不可用，不要尝试调用它们。不要声称已发布、已发送或已提交任何外部动作。",
    "- 原消息中的图片附件未随任务传输，不会出现在你的上下文中；如文字不足以完成任务，请在最终答复中说明需要用户在本机补充或重发。",
    "- 你的最终答复正文会由本地 SuperFish 自动发回原推进组线程（无需你调用任何工具）；请直接给出用户会读到的最终答复。",
    "",
    "二、你的角色资料（现行版本摘要）",
    `- 名称：${botName}`,
    `- 角色键：${clipText(bot?.roleKey ?? "（未设置）", 120)}`,
    `- 适用场景（when）：${whenText}`,
    `- 期望表现（expected）：${expectedText}`,
    `- 红线禁忌（avoid）：${avoidText}`,
    `- 已挂载职能：${functionsText}`,
    "",
    "三、任务上下文",
    `- 项目：${projectLine}`,
    `- 项目推进组房间：${clipText(input.roomId, 160)}｜讨论串 threadId：${clipText(input.threadId, 160)}`,
    `- 发送人：${clipText(input.sender.actor || "未知", 160)}（${senderKindLabel(input.sender.senderKind)}，消息类型 ${clipText(input.sender.kind, 40)}）`,
    `- 有效跳数：${input.effectiveHop}/${input.maxHops}`,
    `- 远程驻点：${nodeName}`,
    ...(input.ownerResume === true
      ? ["- 说明：发起人已在面板点击“继续”：本条被高频截断的消息获一次性放行；请仅处理本条，不要循环互聊。"]
      : []),
    "",
    "四、原始消息正文",
    "",
  ].join("\n");

  const attachmentLine =
    input.attachmentCount > 0
      ? `\n〔附件提示：原消息还包含 ${input.attachmentCount} 个图片附件，未随本任务传输；如文字不足以完成，请在最终答复中说明需要用户在本机补充/重发。〕\n`
      : "";

  const tail = [
    "",
    "五、结束要求",
    "- 直接给出用户会读到的最终答复正文；不要声称调用过任何本地 SuperFish 工具或对外发送通道。",
    "- 如创建或修改了工作目录内的文件，可在答复中写明相对路径；本地会自动收集工作目录内新增或修改的文件并随回执列出（受单文件/总数/大小上限约束）。",
    "",
  ].join("\n");

  const rawBody = typeof input.body === "string" ? input.body : String(input.body ?? "");
  const fixedBytes =
    Buffer.byteLength(head, "utf8")
    + Buffer.byteLength(attachmentLine, "utf8")
    + Buffer.byteLength(tail, "utf8");
  let prompt = `${head}${rawBody}${attachmentLine}${tail}`;
  if (Buffer.byteLength(prompt, "utf8") > maxBytes) {
    const marker = "\n…（原消息正文过长，已按 64 KiB 上限截断；以上为可见部分）\n";
    const budget = maxBytes - fixedBytes - Buffer.byteLength(marker, "utf8");
    const clippedBody = clipUtf8Bytes(rawBody, Math.max(0, budget));
    prompt = `${head}${clippedBody}${marker}${attachmentLine}${tail}`;
  }
  if (Buffer.byteLength(prompt, "utf8") > maxBytes) {
    prompt = clipUtf8Bytes(prompt, maxBytes);
  }
  return prompt;
}
