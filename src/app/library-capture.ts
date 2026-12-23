/** Live owner messages only. No transcript, model call, generated note, or backfill. */
import type { CorpusSegmentInput } from "../domain/corpus-v3.ts";
import type { LibraryInput, LibraryKind } from "../domain/library.ts";
import { credentialAssignment, PASSWORD_LABEL, REDACT_RULES, redactMetaString, TOKEN_LABEL } from "../domain/redact.ts";
import type { DshEventLike, DshSessionMetaLike } from "./adapters/dsh-adapter.ts";
import { detectSubagentFromHostRecord } from "./host-session-identity.ts";
import type { LibraryService } from "./library-service.ts";

const SKIP = /示例|样例|举例|例如|比如|假设|占位|演示|临时|一次性|验证码|仅供参考|不(?:要|用|必|准|许)|勿|别(?:保存|记录|收录|存储)|禁止|作废|过期|泄露|随机生成|测试数据|[?？]|^\s*[>{[]|\x60{3}|(?:example|localhost)\.(?:org|com|net)|\b(?:sample|example|placeholder|dummy|demo|fake|temporary|one[- ]time|otp|expired|skip|do not|don't|never)\b/im;
const PLACEHOLDER = /^(?:x+|[*•]+|changeme|password|123456|redacted|none|null|your[-_].+)$|[<>{}]|\$\(|已脱敏|替换|填写|粘贴|\.{3}|…/i;
const RAW_KEYS = REDACT_RULES.filter(rule => rule.name === "openai_key" || rule.name === "github_token");
const ENV = /生产(?:环境)?|预发(?:布)?(?:环境)?|测试环境|开发环境|本地环境|\b(?:production|prod|staging|development|dev|test)\b/i;
const HOST = /(?:https?:\/\/|ssh:\/\/)?(?:(?:[a-z0-9_-]+\.)+[a-z]{2,24}|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?/gi;
const ACCOUNT = /(?:账号|帐号|用户名|账户|登录名|\b(?:user(?:name)?|account|login))\s*(?:[=：:]|是|为|\bis\b)\s*["'“\x60]?([\p{L}\p{N}_+.@-]{1,128})/giu;
const QUOTE_PAIRS: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’", "\x60": "\x60" };

function credential(text: string): LibraryInput | null {
  const loose = { naturalLanguage: "loose" } as const;
  const passwords = [...text.matchAll(credentialAssignment(PASSWORD_LABEL, loose))];
  const tokens = [...text.matchAll(credentialAssignment(TOKEN_LABEL, loose))];
  // Never guess which account or host goes with a value in a pasted credential list.
  if (passwords.length + tokens.length !== 1) return null;
  const password = passwords.length === 1;
  const match = (passwords[0] ?? tokens[0])!;
  const [assignment, label] = match;
  const raw = (match[2] ?? match[3])!;
  const close = QUOTE_PAIRS[raw[0]];
  if (close && (!raw.endsWith(close) || raw.length < 3)) return null;
  const secret = close ? raw.slice(1, -1) : raw.split(/[，；。、]/, 1)[0];
  if (secret.length < (password ? 4 : 12) || secret.length > 512 || PLACEHOLDER.test(secret)
    || (!close && /[^\x21-\x7e]|[,;]/.test(secret)) || !/[0-9A-Za-z]/.test(secret)) return null;
  const context = text.replace(assignment, " " + (close ? "" : raw.slice(secret.length)));
  if (context.includes(secret) || redactMetaString(context, 0) !== context || /:\/\/[^/\s]+@|[?&]\w+=/.test(context)) return null;
  const accounts = [...context.matchAll(ACCOUNT)];
  const hosts = [...context.replace(ACCOUNT, " ").matchAll(HOST)];
  if (accounts.length > 1 || hosts.length > 1) return null;
  const account = accounts[0]?.[1] ?? "";
  const location = hosts[0]?.[0] ?? "";
  if (password && !account && !location) return null;
  const environment = context.replace(ACCOUNT, " ").match(ENV)?.[0] ?? "";
  // A short allowlist is intentional: arbitrary surrounding prose is never metadata.
  const vendor = context.match(/\b(?:DeepSeek|OpenAI|GitHub|GitLab|Anthropic|Gemini|AWS|Azure)\b/i)?.[0];
  const purpose = password ? "登录凭据" : /^(?:api[ _-]?key|密钥)$/i.test(label) ? "API Key" : label;
  const title = [vendor ?? location, purpose].filter(Boolean).join(" ");
  if ([title, account, location, environment].some((value) => value.includes(secret))) return null;
  return { kind: "credential", title, location, account, secret, environment };
}

const POSITION_KINDS: [RegExp, LibraryKind][] = [
  [/服务器|主机|设备|跳板机/, "machine"],
  [/工作区|工作目录|项目根目录|仓库目录|源码目录/, "workspace"],
  [/依赖|SDK|运行时|工具链/, "dependency"],
  [/文档|指南|手册|需求书|设计稿|说明书|规格书/, "document"],
  [/交付物|交付目录|产物|安装包|发布目录|成果目录/, "artifact"],
  [/服务入口|服务地址|接口地址|API 地址|后台地址|仓库地址|部署地址/, "service"],
];

function position(line: string): LibraryInput | null {
  // Only explicit, labelled positions. Ordinary links, code snippets and path
  // mentions are left to the agent's semantic review and proposal tool.
  const match = line.trim().match(/^(?:[-*]\s*)?([\p{L}\p{N}_ -]{2,36}?)(?:的位置|位置|路径)?\s*(?:[：:=]|在|是|为)\s*(.+)$/u);
  if (!match) return null;
  const title = match[1].trim();
  const kind = POSITION_KINDS.find(([pattern]) => pattern.test(title))?.[1];
  if (!kind) return null;
  const raw = match[2].trim().replace(/[。；]$/, "");
  const quote = QUOTE_PAIRS[raw[0]];
  const location = quote && raw.endsWith(quote) ? raw.slice(1, -1) : raw;
  if (!location || location.length > 1024 || /[?#<>"'，、；。|\x60]|:\/\/[^/]*@|(?:^|[\\/])(?:temp|tmp|cache|\.cache|\.env|logs?)(?:[\\/._-]|$)/i.test(location)
    || (!quote && /\s/.test(location)) || PLACEHOLDER.test(location)) return null;
  const absolute = /^(?:https?:\/\/|ssh:\/\/|[A-Za-z]:[\\/]|\/|\\\\).+/i.test(location);
  if (!absolute && !(kind === "machine" && location.match(HOST)?.[0] === location)) return null;
  return { kind, title, location, environment: title.match(ENV)?.[0] ?? "" };
}

export function readLibraryInputs(text: string): LibraryInput[] {
  if (!text || text.length > 2048 || SKIP.test(text)) return [];
  if (PASSWORD_LABEL.test(text) || TOKEN_LABEL.test(text)) {
    const input = credential(text);
    if (input) return [input];
  }
  // A single recognizable key may be pasted without an assignment. No code, URLs, multiple
  // values, or pasted config. Use the same recognition as corpus redaction.
  const bare = RAW_KEYS.flatMap(rule => [...text.matchAll(rule.pattern)]);
  if (bare.length === 1 && text.length <= 600 && !/[=:\/\\]/.test(text) && !PASSWORD_LABEL.test(text)) {
    const raw = bare[0][0];
    const context = text.replace(raw, "").trim();
    if (!context || /API[ _-]?key|密钥|令牌|项目|DeepSeek|OpenAI|GitHub/i.test(context)) {
      const input = credential(context + "\nAPI Key: " + raw);
      return input ? [input] : [];
    }
  }
  if (PASSWORD_LABEL.test(text) || TOKEN_LABEL.test(text)) return [];
  if (redactMetaString(text, 0) !== text) return [];
  const items = text.split(/\r?\n/).map(position).filter((x): x is LibraryInput => x !== null);
  return items.length <= 4 ? items : [];
}

export async function captureLibraryMessage(
  library: Pick<LibraryService, "forSession" | "propose">,
  meta: DshSessionMetaLike,
  event: DshEventLike,
  segment: CorpusSegmentInput,
  flushPending?: () => void,
): Promise<void> {
  const sid = meta.sessionId.trim();
  if (!sid || segment.sessionId !== sid || segment.host !== "dsh" || segment.role !== "user"
    || segment.ingestMode !== "live" || segment.sourceKind !== "user" || segment.shadowed
    || event.type !== "user/message" || meta.parentSession || detectSubagentFromHostRecord(meta).isSubagent
    || meta.agentPreset === "superfish-analyst" || (event.seq ?? -1) < (meta.inheritedEventCount ?? 0)) return;
  // DSH session-controller creates owner input as {kind:'user', rpcId}. Other
  // principals are marked, and SF post/steer also use user-role messages.
  const source = event.data?.source as { kind?: unknown; rpcId?: unknown; principal?: unknown } | undefined;
  if (source?.kind !== "user" || source.principal != null || typeof source.rpcId !== "string"
    || !source.rpcId.trim() || /^sf[-_]/i.test(source.rpcId) || /^msg_sf_/.test(String(event.data?.id))
    || /^\s*[\[【]SuperFish/i.test(segment.text)) return;
  const inputs = readLibraryInputs(segment.text);
  if (!inputs.length) return;
  // A newly-created session or cwd change may still be in SessionRuntime's micro-batch.
  flushPending?.();
  const owner = library.forSession(sid);
  if (!owner) return;
  for (const input of inputs) {
    const current = library.forSession(sid);
    if (!current || current.projectId !== owner.projectId || current.botId !== owner.botId || current.sessionId !== owner.sessionId) return;
    await library.propose(sid, input, true);
  }
}
