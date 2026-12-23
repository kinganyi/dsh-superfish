/**
 * DSH 主会话归一化提醒状态机（纯 TypeScript，自包含，不导入 DSH 运行时）。
 *
 * 设计边界：
 *  - 只做旁听与归一化：不修改、不应答原始请求，不读写数据库，不产生真实事件。
 *  - 输入是 host 已抽取好的普通对象；所有输出提醒都是冻结的只读快照。
 *  - 终态按 sessionId + turn 去重；等待类按 sessionId + kind + (callId | timeout.id | 指纹) 去重。
 *  - resolved 提醒保留为墓碑：重复输入不会把它重新激活或重新提醒。
 */
import { redactPresenceText } from "../domain/presence-redact.ts";

export type SessionAlertKind =
  | "completed"
  | "error"
  | "interrupted"
  | "waiting_answer"
  | "waiting_approval";

export type PendingSessionAlertKind = "waiting_answer" | "waiting_approval";
export type SessionAlertStatus = "active" | "resolved";
export type SessionAlertResolution = "resolved" | "reconciled";
export type AlertChangeAction = "created" | "updated" | "unchanged";

/** 数值越小越优先；createdAt 升序、id 升序作为次序兜底。 */
export const SESSION_ALERT_PRIORITY: Readonly<Record<SessionAlertKind, number>> = Object.freeze({
  waiting_approval: 10,
  error: 20,
  waiting_answer: 30,
  interrupted: 40,
  completed: 50,
});

/** 摘要长度按 Unicode 码点计数；默认值足以展示，又不会把整段敏感正文带进提醒。 */
export const DSH_SESSION_ALERT_LIMITS = Object.freeze({
  maxErrorChars: 280,
  maxErrorCodeChars: 64,
  maxTitleChars: 120,
  maxCwdChars: 260,
  maxToolNameChars: 120,
  maxReasonChars: 280,
  maxQuestions: 5,
  maxQuestionChars: 240,
  maxQuestionIdChars: 120,
  maxQuestionHeaderChars: 80,
  maxOptionsPerQuestion: 12,
  maxOptionChars: 80,
});

const LIMITS = DSH_SESSION_ALERT_LIMITS;

export interface SessionAlertContext {
  readonly sessionId: string;
  readonly turn?: number;
  readonly title?: string;
  readonly cwd?: string;
  readonly origin?: string;
  readonly delegationDepth?: number;
}

export type TurnEndReasonInput =
  | string
  | {
      readonly kind: string;
      /** aborted 的取消原因可以是任意结构；归一化时只认 aborted 本身，不保存它。 */
      readonly reason?: unknown;
      readonly error?: unknown;
    };

export interface TurnEndInput extends SessionAlertContext {
  readonly turn: number;
  readonly reason: TurnEndReasonInput;
}

export interface AgentErrorInput extends SessionAlertContext {
  readonly turn: number;
  readonly step?: number;
  readonly error: unknown;
}

export interface UserQuestionOptionInput {
  readonly label?: string;
  readonly description?: string;
}

export interface UserQuestionItemInput {
  readonly id?: string;
  readonly question?: string;
  readonly header?: string;
  readonly options?: readonly (UserQuestionOptionInput | string)[];
  readonly multiSelect?: boolean;
  readonly intent?: { readonly kind?: string; readonly approve?: string; readonly callId?: string };
}

export interface PendingIdentityInput {
  readonly callId?: string;
  readonly timeoutId?: string;
  readonly timeout?: { readonly id?: string; readonly callId?: string };
  readonly wait?: { readonly callId?: string; readonly timed?: boolean };
}

export interface UserQuestionRequestInput extends SessionAlertContext, PendingIdentityInput {
  readonly questions?: readonly UserQuestionItemInput[];
}

export interface ApprovalRequestInput extends SessionAlertContext, PendingIdentityInput {
  readonly toolName: string;
  readonly reason?: string;
}

export interface SessionAlertQuestion {
  readonly id?: string;
  readonly header?: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly multiSelect: boolean;
}

export interface SessionAlertErrorInfo {
  /** 单行、已截断的错误摘要；绝不包含 stack。 */
  readonly message: string;
  readonly code: string;
  /** 仅错误兜底 onError 提供。 */
  readonly step?: number;
  readonly source: "agent-error" | "turn/end";
  readonly truncated: boolean;
}

export interface SessionAlertBase {
  readonly id: string;
  readonly key: string;
  readonly kind: SessionAlertKind;
  readonly status: SessionAlertStatus;
  readonly priority: number;
  readonly revision: number;
  readonly sessionId: string;
  readonly turn?: number;
  readonly title?: string;
  readonly cwd?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly resolvedAt?: number;
  readonly resolvedBy?: SessionAlertResolution;
}

export interface CompletedSessionAlert extends SessionAlertBase {
  readonly kind: "completed";
}

export interface ErrorSessionAlert extends SessionAlertBase {
  readonly kind: "error";
  readonly error: SessionAlertErrorInfo;
}

export interface InterruptedSessionAlert extends SessionAlertBase {
  readonly kind: "interrupted";
}

export interface WaitingAnswerSessionAlert extends SessionAlertBase {
  readonly kind: "waiting_answer";
  /** DS 侧稳定标识（callId / timeout.id）；走指纹键时缺省。 */
  readonly pendingRef?: string;
  readonly questions: readonly SessionAlertQuestion[];
  readonly questionCount: number;
  readonly truncated: boolean;
}

export interface WaitingApprovalSessionAlert extends SessionAlertBase {
  readonly kind: "waiting_approval";
  readonly pendingRef?: string;
  readonly toolName: string;
  readonly reason?: string;
}

export type SessionAlert =
  | CompletedSessionAlert
  | ErrorSessionAlert
  | InterruptedSessionAlert
  | WaitingAnswerSessionAlert
  | WaitingApprovalSessionAlert;

export interface AlertChange {
  readonly action: AlertChangeAction;
  /** 重复输入时返回既有提醒（可能是已 resolved 的墓碑，status 可用于区分）。 */
  readonly alert: SessionAlert;
}

export interface DshSessionAlertsOptions {
  readonly now?: () => number;
  /** 默认忽略子代理；仅显式打开时才接收 origin === "subagent" 或 delegationDepth > 0。 */
  readonly includeSubagents?: boolean;
  /** 内存提醒表（active + resolved 墓碑）的容量上限；默认 DEFAULT_MAX_SESSION_ALERTS。 */
  readonly maxAlerts?: number;
}

/** 内存提醒表默认总容量；超出时先淘汰已解决墓碑，再淘汰低优先级旧提醒。 */
export const DEFAULT_MAX_SESSION_ALERTS = 200;
/** 会话标题缓存默认上限（插件可用 maxTitles 覆盖）。 */
export const DEFAULT_MAX_SESSION_TITLES = 256;

interface AlertMeta {
  readonly turn?: number;
  readonly title?: string;
  readonly cwd?: string;
}

type NormalizedContext = AlertMeta & { readonly sessionId: string };

interface ErrorDraft {
  readonly message: string;
  readonly code?: string;
  readonly truncated: boolean;
  readonly hasMessage: boolean;
}

type TerminalDraft =
  | { readonly kind: "completed" }
  | { readonly kind: "interrupted" }
  | { readonly kind: "error"; readonly error: ErrorDraft };

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function validTurn(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function validStep(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** 仅读单个属性并吞掉 getter 异常，避免把原始错误对象/堆栈带出去。 */
function readProperty(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * 取首条有效行、压平空白并按码点截断；`at ...` 堆栈帧行整体丢弃。
 * 截断只追加一个省略号，不会切坏代理对。
 */
function cleanLine(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  const lines = text.split(/\r\n|\r|\n|\u2028|\u2029/);
  let firstIndex = -1;
  let skippedStackLine = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim()) continue;
    if (/^\s*at\s+/.test(line)) {
      skippedStackLine = true;
      continue;
    }
    firstIndex = i;
    break;
  }
  if (firstIndex < 0) return { text: "", truncated: skippedStackLine };
  const first = lines[firstIndex] ?? "";
  const dropped = skippedStackLine || lines.slice(firstIndex + 1).some((line) => line.trim().length > 0);
  const flattened = first
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // 所有进入提醒状态的自由文本（标题/cwd/问题/选项/工具名/reason/错误摘要）在源头统一脱敏；
  // presence 投影层会再执行一次（幂等），覆盖 attention/commitments 等其他来源。
  const normalized = redactPresenceText(flattened);
  const chars = Array.from(normalized);
  if (chars.length > maxChars) {
    return { text: `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`, truncated: true };
  }
  return { text: normalized, truncated: dropped };
}

function safeString(value: unknown, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  return typeof value === "string" ? cleanLine(value, maxChars) : { text: "", truncated: false };
}

/** 只从 error.message/error.code 抽摘要；不读 stack，不 JSON 序列化整个错误对象。 */
function sanitizeError(error: unknown): ErrorDraft {
  let raw: string | undefined;
  if (typeof error === "string") raw = error;
  else if (typeof error === "number" || typeof error === "bigint" || typeof error === "boolean") raw = String(error);
  else {
    const message = readProperty(error, "message");
    if (typeof message === "string") raw = message;
    else if (typeof message === "number" || typeof message === "bigint") raw = String(message);
  }
  const cleaned = raw !== undefined ? cleanLine(raw, LIMITS.maxErrorChars) : undefined;
  const hasMessage = cleaned !== undefined && cleaned.text.length > 0;
  let truncated = cleaned?.truncated ?? false;
  let code: string | undefined;
  const rawCode = readProperty(error, "code");
  if (typeof rawCode === "string" || typeof rawCode === "number") {
    const cleanCode = cleanLine(String(rawCode), LIMITS.maxErrorCodeChars);
    if (cleanCode.text) {
      code = cleanCode.text;
      truncated = truncated || cleanCode.truncated;
    }
  }
  return {
    message: hasMessage && cleaned ? cleaned.text : "未知错误",
    ...(code !== undefined ? { code } : {}),
    truncated,
    hasMessage,
  };
}

function readTurnEndKind(reason: unknown): string | undefined {
  if (typeof reason === "string") return reason.trim().toLowerCase() || undefined;
  const kind = readProperty(reason, "kind");
  return typeof kind === "string" ? kind.trim().toLowerCase() || undefined : undefined;
}

function draftFromTurnEnd(reason: TurnEndReasonInput): TerminalDraft | undefined {
  const kind = readTurnEndKind(reason);
  switch (kind) {
    case "completed":
      return { kind: "completed" };
    case "blocked":
      return { kind: "error", error: { message: "本轮被阻止", code: "BLOCKED", truncated: false, hasMessage: true } };
    case "max-tokens":
      return { kind: "error", error: { message: "本轮达到最大输出长度", code: "MAX_TOKENS", truncated: false, hasMessage: true } };
    case "error":
      return { kind: "error", error: sanitizeError(readProperty(reason, "error")) };
    case "aborted":
    case "interrupted":
      return { kind: "interrupted" };
    default:
      // forked、idle 与未知 kind 都不能被当成成功。
      return undefined;
  }
}

function stablePendingRef(input: PendingIdentityInput): string | undefined {
  return (
    nonEmpty(input.callId)
    ?? nonEmpty(input.wait?.callId)
    ?? nonEmpty(input.timeoutId)
    ?? nonEmpty(input.timeout?.id)
    ?? nonEmpty(input.timeout?.callId)
  );
}

const TEXT_ENCODER = new TextEncoder();

/** FNV-1a 64-bit，仅用于去重指纹，不用于任何安全用途。 */
function fingerprint(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of TEXT_ENCODER.encode(text)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

export interface QuestionSummary {
  readonly questions: readonly SessionAlertQuestion[];
  readonly questionCount: number;
  readonly truncated: boolean;
}

export function summarizeQuestions(input: UserQuestionRequestInput): QuestionSummary {
  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  const questions: SessionAlertQuestion[] = [];
  let truncated = rawQuestions.length > LIMITS.maxQuestions;
  for (let i = 0; i < rawQuestions.length && questions.length < LIMITS.maxQuestions; i += 1) {
    const raw = rawQuestions[i];
    const item: UserQuestionItemInput = raw !== null && typeof raw === "object" ? raw : {};
    const id = safeString(item.id, LIMITS.maxQuestionIdChars);
    const header = safeString(item.header, LIMITS.maxQuestionHeaderChars);
    const body = safeString(item.question, LIMITS.maxQuestionChars);
    truncated = truncated || id.truncated || header.truncated || body.truncated;
    const question = body.text || header.text || "（未提供问题内容）";
    if (!body.text) truncated = truncated || !header.text;
    const options: string[] = [];
    const rawOptions = Array.isArray(item.options) ? item.options : [];
    if (rawOptions.length > LIMITS.maxOptionsPerQuestion) truncated = true;
    for (const rawOption of rawOptions) {
      if (options.length >= LIMITS.maxOptionsPerQuestion) break;
      const rawLabel = typeof rawOption === "string" ? rawOption : readProperty(rawOption, "label");
      const label = safeString(rawLabel, LIMITS.maxOptionChars);
      if (!label.text) continue;
      truncated = truncated || label.truncated;
      options.push(label.text);
    }
    questions.push({
      ...(id.text ? { id: id.text } : {}),
      ...(header.text ? { header: header.text } : {}),
      question,
      options,
      multiSelect: item.multiSelect === true,
    });
  }
  if (questions.length === 0) {
    questions.push({ question: "（未提供问题内容）", options: [], multiSelect: false });
    truncated = true;
  }
  return { questions, questionCount: rawQuestions.length, truncated };
}

function summarizeApproval(input: ApprovalRequestInput): { readonly toolName: string; readonly reason?: string } {
  const tool = safeString(input.toolName, LIMITS.maxToolNameChars);
  const reason = safeString(input.reason, LIMITS.maxReasonChars);
  return {
    toolName: tool.text || "未知工具",
    ...(reason.text ? { reason: reason.text } : {}),
  };
}

/**
 * 计算等待类提醒的稳定 key（sessionId + kind + 稳定标识/指纹）。
 * host 可用它把 DS 侧 pending 集合映射成 reconcilePending 接受的 key。
 */
export function pendingAlertKey(
  kind: PendingSessionAlertKind,
  input: UserQuestionRequestInput | ApprovalRequestInput,
): string | undefined {
  const sessionId = nonEmpty(input.sessionId);
  if (!sessionId) return undefined;
  const ref = stablePendingRef(input);
  if (ref !== undefined) return `${sessionId}:${kind}:${ref}`;
  if (kind === "waiting_answer") {
    const summary = summarizeQuestions(input as UserQuestionRequestInput);
    return `${sessionId}:${kind}:fp:${fingerprint(JSON.stringify(summary.questions))}`;
  }
  const summary = summarizeApproval(input as ApprovalRequestInput);
  return `${sessionId}:${kind}:fp:${fingerprint(JSON.stringify([summary.toolName, summary.reason ?? ""]))}`;
}

function mergeMeta(existing: SessionAlert | undefined, incoming: AlertMeta): AlertMeta {
  return {
    ...(existing?.turn !== undefined ? { turn: existing.turn } : {}),
    ...(existing?.title !== undefined ? { title: existing.title } : {}),
    ...(existing?.cwd !== undefined ? { cwd: existing.cwd } : {}),
    ...(incoming.turn !== undefined ? { turn: incoming.turn } : {}),
    ...(incoming.title !== undefined ? { title: incoming.title } : {}),
    ...(incoming.cwd !== undefined ? { cwd: incoming.cwd } : {}),
  };
}

function makeBase<K extends SessionAlertKind>(
  kind: K,
  id: string,
  key: string,
  sessionId: string,
  meta: AlertMeta,
  at: number,
): SessionAlertBase & { readonly kind: K } {
  return {
    id,
    key,
    kind,
    priority: SESSION_ALERT_PRIORITY[kind],
    status: "active",
    revision: 1,
    sessionId,
    ...(meta.turn !== undefined ? { turn: meta.turn } : {}),
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
    createdAt: at,
    updatedAt: at,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function plainTerminalAlert(
  kind: "completed" | "interrupted",
  id: string,
  key: string,
  sessionId: string,
  meta: AlertMeta,
  at: number,
): SessionAlert {
  return deepFreeze({ ...makeBase(kind, id, key, sessionId, meta, at), kind });
}

function errorTerminalAlert(
  id: string,
  key: string,
  sessionId: string,
  meta: AlertMeta,
  error: SessionAlertErrorInfo,
  at: number,
): SessionAlert {
  return deepFreeze({ ...makeBase("error", id, key, sessionId, meta, at), kind: "error" as const, error });
}

function isPendingKind(kind: SessionAlertKind): kind is PendingSessionAlertKind {
  return kind === "waiting_answer" || kind === "waiting_approval";
}

function sameAlertContent(a: SessionAlert, b: SessionAlert): boolean {
  if (
    a.kind !== b.kind
    || a.sessionId !== b.sessionId
    || a.turn !== b.turn
    || a.title !== b.title
    || a.cwd !== b.cwd
  ) return false;
  switch (a.kind) {
    case "completed":
    case "interrupted":
      return true;
    case "error":
      return (
        b.kind === "error"
        && a.error.message === b.error.message
        && a.error.code === b.error.code
        && a.error.step === b.error.step
        && a.error.source === b.error.source
        && a.error.truncated === b.error.truncated
      );
    case "waiting_answer":
      return (
        b.kind === "waiting_answer"
        && a.pendingRef === b.pendingRef
        && a.questionCount === b.questionCount
        && a.truncated === b.truncated
        && JSON.stringify(a.questions) === JSON.stringify(b.questions)
      );
    case "waiting_approval":
      return (
        b.kind === "waiting_approval"
        && a.pendingRef === b.pendingRef
        && a.toolName === b.toolName
        && a.reason === b.reason
      );
  }
}

function compareAlerts(a: SessionAlert, b: SessionAlert): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 容量淘汰比较：已解决墓碑优先；其余按优先级数值大者（更不重要）优先，再按最旧更新时间。 */
function shouldEvict(candidate: SessionAlert, victim: SessionAlert): boolean {
  const candidateResolved = candidate.status === "resolved";
  const victimResolved = victim.status === "resolved";
  if (candidateResolved !== victimResolved) return candidateResolved;
  if (!candidateResolved && !victimResolved && candidate.priority !== victim.priority) {
    return candidate.priority > victim.priority;
  }
  if (candidate.updatedAt !== victim.updatedAt) return candidate.updatedAt < victim.updatedAt;
  return candidate.id < victim.id;
}

export class DshSessionAlerts {
  private readonly alerts = new Map<string, SessionAlert>();
  private readonly now: () => number;
  private readonly includeSubagents: boolean;
  private readonly maxAlerts: number;

  constructor(options: DshSessionAlertsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.includeSubagents = options.includeSubagents === true;
    this.maxAlerts = positiveInteger(options.maxAlerts, DEFAULT_MAX_SESSION_ALERTS);
  }

  /** 当前内存中的提醒条数（含 resolved 墓碑），用于容量诊断与测试。 */
  get size(): number {
    return this.alerts.size;
  }

  /** 归一化 turn/end；返回 created / updated / unchanged，无法识别（含子代理、forked、idle）返回 undefined。 */
  onTurnEnd(input: TurnEndInput): AlertChange | undefined {
    const draft = draftFromTurnEnd(input.reason);
    if (!draft) return undefined;
    const turn = validTurn(input.turn);
    const ctx = this.context(input);
    if (turn === undefined || !ctx) return undefined;
    const at = this.now();
    const key = `${ctx.sessionId}:${turn}`;
    const id = `turn:${key}`;
    const existing = this.alerts.get(id);
    if (!existing) {
      const meta = mergeMeta(undefined, { ...ctx, turn });
      const alert = draft.kind === "error"
        ? errorTerminalAlert(id, key, ctx.sessionId, meta, {
            message: draft.error.message,
            code: draft.error.code ?? "UNKNOWN",
            source: "turn/end",
            truncated: draft.error.truncated,
          }, at)
        : plainTerminalAlert(draft.kind, id, key, ctx.sessionId, meta, at);
      return this.commit(undefined, alert, at);
    }
    if (existing.kind === "error" && existing.error.source === "agent-error") {
      // onError 兜底先到：turn/end 是权威终态，只更新同一提醒，不新增。
      const meta = mergeMeta(existing, { ...ctx, turn });
      if (draft.kind === "error") {
        const prev = existing.error;
        const keepPrev = !draft.error.hasMessage && prev.message !== "未知错误";
        const error: SessionAlertErrorInfo = {
          message: keepPrev ? prev.message : draft.error.message,
          code: draft.error.code ?? prev.code,
          ...(prev.step !== undefined ? { step: prev.step } : {}),
          source: "turn/end",
          truncated: keepPrev ? prev.truncated : draft.error.truncated,
        };
        return this.commit(existing, errorTerminalAlert(id, key, ctx.sessionId, meta, error, at), at);
      }
      return this.commit(existing, plainTerminalAlert(draft.kind, id, key, ctx.sessionId, meta, at), at);
    }
    // 已由 turn/end 定案：重复 turn/end（含同轮不同终态）不再改动，避免抖动。
    return { action: "unchanged", alert: existing };
  }

  /** agent/error 兜底：按 sessionId+turn 建错误提醒，与随后同轮 turn/end error 合并为同一条。 */
  onError(input: AgentErrorInput): AlertChange | undefined {
    const turn = validTurn(input.turn);
    const ctx = this.context(input);
    if (turn === undefined || !ctx) return undefined;
    const key = `${ctx.sessionId}:${turn}`;
    const id = `turn:${key}`;
    const existing = this.alerts.get(id);
    if (
      existing
      && (existing.status === "resolved" || existing.kind !== "error" || existing.error.source !== "agent-error")
    ) {
      // 权威终态已先到，或提醒已解决：不让兜底错误覆盖或重复提醒。
      return { action: "unchanged", alert: existing };
    }
    const at = this.now();
    const facts = sanitizeError(input.error);
    const step = validStep(input.step);
    const prev = existing?.kind === "error" ? existing.error : undefined;
    let message = facts.message;
    let truncated = facts.truncated;
    if (prev && !facts.hasMessage && prev.message !== "未知错误") {
      message = prev.message;
      truncated = prev.truncated;
    }
    const nextStep = step ?? prev?.step;
    const error: SessionAlertErrorInfo = {
      message,
      code: facts.code ?? prev?.code ?? "UNKNOWN",
      ...(nextStep !== undefined ? { step: nextStep } : {}),
      source: "agent-error",
      truncated,
    };
    const meta = mergeMeta(existing, { ...ctx, turn });
    return this.commit(existing, errorTerminalAlert(id, key, ctx.sessionId, meta, error, at), at);
  }

  /** 旁听 user-questions/request：只归一化为 waiting_answer，不触碰原请求、不应答。 */
  onQuestionRequest(input: UserQuestionRequestInput): AlertChange | undefined {
    const ctx = this.context(input);
    if (!ctx) return undefined;
    const at = this.now();
    const ref = stablePendingRef(input);
    const summary = summarizeQuestions(input);
    const key = ref !== undefined
      ? `${ctx.sessionId}:waiting_answer:${ref}`
      : `${ctx.sessionId}:waiting_answer:fp:${fingerprint(JSON.stringify(summary.questions))}`;
    const id = `pending:${key}`;
    const existing = this.alerts.get(id);
    const candidate: SessionAlert = deepFreeze({
      ...makeBase("waiting_answer", id, key, ctx.sessionId, mergeMeta(existing, ctx), at),
      kind: "waiting_answer" as const,
      ...(ref !== undefined ? { pendingRef: ref } : {}),
      questions: summary.questions,
      questionCount: summary.questionCount,
      truncated: summary.truncated,
    });
    return this.commit(existing, candidate, at);
  }

  /** 旁听 approval/request：只归一化为 waiting_approval，不触碰原请求、不应答。 */
  onApprovalRequest(input: ApprovalRequestInput): AlertChange | undefined {
    const ctx = this.context(input);
    if (!ctx) return undefined;
    const at = this.now();
    const ref = stablePendingRef(input);
    const summary = summarizeApproval(input);
    const key = ref !== undefined
      ? `${ctx.sessionId}:waiting_approval:${ref}`
      : `${ctx.sessionId}:waiting_approval:fp:${fingerprint(JSON.stringify([summary.toolName, summary.reason ?? ""]))}`;
    const id = `pending:${key}`;
    const existing = this.alerts.get(id);
    const candidate: SessionAlert = deepFreeze({
      ...makeBase("waiting_approval", id, key, ctx.sessionId, mergeMeta(existing, ctx), at),
      kind: "waiting_approval" as const,
      ...(ref !== undefined ? { pendingRef: ref } : {}),
      toolName: summary.toolName,
      ...(summary.reason !== undefined ? { reason: summary.reason } : {}),
    });
    return this.commit(existing, candidate, at);
  }

  /** active 提醒快照：priority（小者优先）→ createdAt → id。 */
  listActive(): readonly SessionAlert[] {
    const items = [...this.alerts.values()].filter((item) => item.status === "active");
    items.sort(compareAlerts);
    return Object.freeze(items);
  }

  /** listActive 的别名，便于未来 exporter feed 直接取用。 */
  activeItems(): readonly SessionAlert[] {
    return this.listActive();
  }

  getAlert(id: string): SessionAlert | undefined {
    return this.alerts.get(id);
  }

  /**
   * 将指定等待提醒标记为 resolved（保留墓碑，防止重放再次提醒）。
   * 可传完整 key、id，或 DS 侧原始 callId/timeout.id；原始 ref 跨会话重名时必须同时给
   * sessionId。未给 sessionId 且命中多个同名 active 提醒时返回 false，绝不猜测首个会话。
   */
  resolvePending(kind: PendingSessionAlertKind, keyOrId: string, sessionId?: string): boolean {
    if (kind !== "waiting_answer" && kind !== "waiting_approval") return false;
    const token = nonEmpty(keyOrId);
    if (!token) return false;
    const scope = nonEmpty(sessionId);
    let item = this.alerts.get(token) ?? this.alerts.get(`pending:${token}`);
    if (item && scope !== undefined && item.sessionId !== scope) return false;
    if (!item) {
      const matches: SessionAlert[] = [];
      for (const candidate of this.alerts.values()) {
        if (
          candidate.status === "active"
          && candidate.kind === kind
          && candidate.pendingRef === token
          && (scope === undefined || candidate.sessionId === scope)
        ) {
          matches.push(candidate);
        }
      }
      if (matches.length !== 1) return false;
      item = matches[0];
    }
    if (!item || item.status !== "active" || item.kind !== kind || !isPendingKind(item.kind)) return false;
    return this.resolveStored(item, "resolved", this.now());
  }

  /**
   * 用 DS 侧当前仍 pending 的集合对账：不在集合内的 active 等待提醒标记 resolved。
   * 集合元素可传 key、id、`${kind}:${key}`，或原始 callId/timeout.id。终态提醒不受影响。
   */
  reconcilePending(pendingKeys: Iterable<string>): readonly string[] {
    const keep = new Set<string>();
    for (const raw of pendingKeys) {
      const token = nonEmpty(raw);
      if (token) keep.add(token);
    }
    const at = this.now();
    const resolved: string[] = [];
    for (const item of this.alerts.values()) {
      if (
        item.status !== "active"
        || (item.kind !== "waiting_answer" && item.kind !== "waiting_approval")
      ) continue;
      const ref = item.pendingRef;
      const kept = (
        keep.has(item.key)
        || keep.has(item.id)
        || keep.has(`${item.kind}:${item.key}`)
        || (ref !== undefined && (keep.has(ref) || keep.has(`${item.kind}:${ref}`)))
      );
      if (!kept && this.resolveStored(item, "reconciled", at)) resolved.push(item.id);
    }
    resolved.sort();
    return Object.freeze(resolved);
  }

  /** 清空全部状态（含墓碑）；仅用于宿主卸载/显式重置。 */
  clear(): void {
    this.alerts.clear();
  }

  /** 清掉某个会话的全部提醒（含墓碑），返回删除条数；用于 session/disposed 生命周期清理。 */
  clearSession(sessionId: string): number {
    const id = nonEmpty(sessionId);
    if (id === undefined) return 0;
    let removed = 0;
    for (const [key, item] of [...this.alerts]) {
      if (item.sessionId === id) {
        this.alerts.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private context(input: SessionAlertContext): NormalizedContext | undefined {
    const sessionId = nonEmpty(input.sessionId);
    if (!sessionId) return undefined;
    if (!this.includeSubagents) {
      if (typeof input.origin === "string" && input.origin.trim().toLowerCase() === "subagent") return undefined;
      if (
        typeof input.delegationDepth === "number"
        && input.delegationDepth > 0
      ) return undefined;
    }
    const title = safeString(input.title, LIMITS.maxTitleChars).text;
    const cwd = safeString(input.cwd, LIMITS.maxCwdChars).text;
    const turn = validTurn(input.turn);
    return {
      sessionId,
      ...(turn !== undefined ? { turn } : {}),
      ...(title ? { title } : {}),
      ...(cwd ? { cwd } : {}),
    };
  }

  private commit(existing: SessionAlert | undefined, candidate: SessionAlert, at: number): AlertChange {
    if (!existing) {
      this.ensureCapacityForNewEntry();
      this.alerts.set(candidate.id, candidate);
      return { action: "created", alert: candidate };
    }
    if (existing.status === "resolved" || sameAlertContent(existing, candidate)) {
      return { action: "unchanged", alert: existing };
    }
    const updated = deepFreeze({
      ...candidate,
      revision: existing.revision + 1,
      createdAt: existing.createdAt,
      updatedAt: at,
    }) as SessionAlert;
    this.alerts.set(updated.id, updated);
    return { action: "updated", alert: updated };
  }

  private resolveStored(item: SessionAlert, by: SessionAlertResolution, at: number): boolean {
    if (item.status !== "active") return false;
    const resolved = deepFreeze({
      ...item,
      status: "resolved",
      revision: item.revision + 1,
      updatedAt: at,
      resolvedAt: at,
      resolvedBy: by,
    }) as SessionAlert;
    this.alerts.set(item.id, resolved);
    return true;
  }

  private ensureCapacityForNewEntry(): void {
    while (this.alerts.size >= this.maxAlerts) {
      let victimKey: string | undefined;
      let victim: SessionAlert | undefined;
      for (const [key, candidate] of this.alerts) {
        if (victim === undefined || shouldEvict(candidate, victim)) {
          victimKey = key;
          victim = candidate;
        }
      }
      if (victimKey === undefined) break;
      this.alerts.delete(victimKey);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Host 旁听适配器（纯结构类型；不导入 DSH 运行时，不修改、不应答原请求）。
//
// pending 覆盖边界：typertGateway 是 RPC/事件网关，不是 pending 集合的权威读口；
// sessionProjections 的 userQuestions 仅覆盖带 callId 的 timed 问答、没有 approval 状态。
// 因此这里不轮询、不猜测 DS pending：等待提醒会随本请求的 next() 结算（或 signal abort）解析。
// 这是请求生命周期层面的确定事实，不冒充全局 pending 对账。
// ─────────────────────────────────────────────────────────────────────────────

export interface DshSessionAlertHostContext {
  on?(event: string, listener: (...args: unknown[]) => unknown, options?: unknown): unknown;
  get?(name: string): unknown;
  logger?: { warn?(...args: unknown[]): void };
}

export interface DshSessionAlertsPluginHandle {
  /** 已成功注册的事件名，便于诊断与测试。 */
  readonly attached: readonly string[];
  dispose(): void;
}

interface AbortSignalLike {
  readonly aborted?: boolean;
  addEventListener?(type: string, listener: (...args: unknown[]) => void, options?: unknown): unknown;
  removeEventListener?(type: string, listener: (...args: unknown[]) => void): unknown;
}

interface HostSessionMeta {
  readonly sessionId?: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly origin?: string;
  readonly delegationDepth?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

/** 收集 session/agent/header 的元数据层；只读，循环引用与 getter 异常均安全。 */
function hostLayers(value: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  const visit = (current: unknown, depth: number): void => {
    const record = asRecord(current);
    if (!record || seen.has(record) || depth > 5) return;
    seen.add(record);
    out.push(record);
    for (const key of ["session", "agent", "header"]) {
      const nested = readProperty(record, key);
      if (nested !== undefined && nested !== current) visit(nested, depth + 1);
    }
  };
  visit(value, 0);
  return out;
}

function hostSessionId(value: unknown, depth = 0): string | undefined {
  if (typeof value === "string") return nonEmpty(value);
  const record = asRecord(value);
  if (!record || depth > 5) return undefined;
  const direct = nonEmpty(readProperty(record, "sessionId")) ?? nonEmpty(readProperty(record, "id"));
  if (direct) return direct;
  for (const key of ["session", "agent"] as const) {
    const nested = readProperty(record, key);
    if (nested !== undefined && nested !== record) {
      const id = hostSessionId(nested, depth + 1);
      if (id) return id;
    }
  }
  return nonEmpty(readProperty(readProperty(record, "header"), "id"));
}

function hostSessionMeta(value: unknown): HostSessionMeta {
  let title: string | undefined;
  let cwd: string | undefined;
  let origin: string | undefined;
  let delegationDepth: number | undefined;
  for (const layer of hostLayers(value)) {
    if (cwd === undefined) cwd = nonEmpty(readProperty(layer, "cwd"));
    if (delegationDepth === undefined) {
      const depth = readProperty(layer, "delegationDepth");
      if (typeof depth === "number" && Number.isFinite(depth)) delegationDepth = depth;
    }
    if (origin === undefined) {
      const rawOrigin = nonEmpty(readProperty(layer, "origin"));
      if (rawOrigin !== undefined) {
        // 旧宿主把 side 作为子代理来源；归一为 subagent 交给核心默认过滤。
        const normalized = rawOrigin.toLowerCase();
        origin = normalized === "side" ? "subagent" : normalized;
      }
    }
    if (title === undefined) {
      title = nonEmpty(readProperty(layer, "title"));
      if (title === undefined) {
        const projections = asRecord(readProperty(layer, "projections"));
        title = nonEmpty(readProperty(asRecord(readProperty(projections, "values")), "title"));
      }
    }
  }
  const sessionId = hostSessionId(value);
  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(delegationDepth !== undefined ? { delegationDepth } : {}),
  };
}

function sessionLikeOf(value: unknown): unknown {
  const record = asRecord(value);
  if (!record) return undefined;
  const session = readProperty(record, "session");
  if (asRecord(session)) return session;
  const agent = asRecord(readProperty(record, "agent"));
  if (agent) {
    const nested = readProperty(agent, "session");
    return asRecord(nested) ? nested : agent;
  }
  return record;
}

/** 可选增强：从 DSH sessionProjections 的 title 单元读最新标题；服务缺失/异常时返回 undefined。 */
function readProjectedTitle(ctx: DshSessionAlertHostContext, value: unknown): string | undefined {
  try {
    const projections = typeof ctx.get === "function" ? ctx.get("sessionProjections") : readProperty(ctx, "sessionProjections");
    const stateOf = readProperty(projections, "stateOf");
    if (typeof stateOf !== "function") return undefined;
    const state = (stateOf as (session: unknown, key: string) => unknown).call(
      projections,
      sessionLikeOf(value),
      "title",
    );
    if (typeof state === "string") return nonEmpty(state);
    return nonEmpty(readProperty(state, "title"));
  } catch {
    return undefined;
  }
}

function titleForHostValue(
  ctx: DshSessionAlertHostContext,
  meta: HostSessionMeta,
  titles: Map<string, string>,
  value: unknown,
  maxTitles: number = DEFAULT_MAX_SESSION_TITLES,
): string | undefined {
  const cached = meta.sessionId !== undefined ? titles.get(meta.sessionId) : undefined;
  const title = cached ?? meta.title ?? readProjectedTitle(ctx, value);
  if (title !== undefined && meta.sessionId !== undefined) {
    // LRU：命中的标题移到 Map 尾部；超限时从最久未用的一端淘汰，缓存严格有界。
    titles.delete(meta.sessionId);
    titles.set(meta.sessionId, title);
    while (titles.size > maxTitles) {
      const oldest = titles.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      titles.delete(oldest);
    }
  }
  return title;
}

function hostAlertContext(meta: HostSessionMeta, title: string | undefined): SessionAlertContext | undefined {
  if (meta.sessionId === undefined) return undefined;
  return {
    sessionId: meta.sessionId,
    ...(title !== undefined ? { title } : {}),
    ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
    ...(meta.origin !== undefined ? { origin: meta.origin } : {}),
    ...(meta.delegationDepth !== undefined ? { delegationDepth: meta.delegationDepth } : {}),
  };
}

/** 只复制问题摘要需要的字段；detail/intent/description/raw signal 等不进入 tracker。 */
function pickQuestionInputs(value: unknown): UserQuestionItemInput[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((raw) => {
    const item = asRecord(raw);
    if (!item) return {};
    const out: {
      id?: string;
      question?: string;
      header?: string;
      options?: Array<UserQuestionOptionInput | string>;
      multiSelect?: boolean;
    } = {};
    const id = nonEmpty(readProperty(item, "id"));
    if (id !== undefined) out.id = id;
    const question = readProperty(item, "question");
    if (typeof question === "string") out.question = question;
    const header = readProperty(item, "header");
    if (typeof header === "string") out.header = header;
    const multiSelect = readProperty(item, "multiSelect");
    if (typeof multiSelect === "boolean") out.multiSelect = multiSelect;
    const rawOptions = readProperty(item, "options");
    if (Array.isArray(rawOptions)) {
      const options: Array<UserQuestionOptionInput | string> = [];
      for (const rawOption of rawOptions) {
        if (typeof rawOption === "string") {
          options.push(rawOption);
          continue;
        }
        const label = readProperty(rawOption, "label");
        options.push(typeof label === "string" ? { label } : {});
      }
      out.options = options;
    }
    return out;
  });
}

function pickPendingIdentity(record: Record<string, unknown> | undefined): PendingIdentityInput {
  if (!record) return {};
  const callId = nonEmpty(readProperty(record, "callId"));
  const timeoutId = nonEmpty(readProperty(record, "timeoutId"));
  const wait = asRecord(readProperty(record, "wait"));
  const waitCallId = nonEmpty(readProperty(wait, "callId"));
  const timeout = asRecord(readProperty(record, "timeout"));
  const timeoutObjectId = nonEmpty(readProperty(timeout, "id"));
  return {
    ...(callId !== undefined ? { callId } : {}),
    ...(timeoutId !== undefined ? { timeoutId } : {}),
    ...(waitCallId !== undefined ? { wait: { callId: waitCallId } } : {}),
    ...(timeoutObjectId !== undefined ? { timeout: { id: timeoutObjectId } } : {}),
  };
}

function asAbortSignalLike(value: unknown): AbortSignalLike | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  if (typeof readProperty(record, "addEventListener") !== "function") return undefined;
  if (typeof readProperty(record, "removeEventListener") !== "function") return undefined;
  return record as unknown as AbortSignalLike;
}

function reportHostObserverError(ctx: DshSessionAlertHostContext, event: string, error: unknown): void {
  try {
    const name = error instanceof Error ? error.name : typeof error;
    ctx.logger?.warn?.(`[dsh-superfish] session-alert observer failed (${event}: ${name})`);
  } catch {
    /* 观察失败绝不能影响宿主事件总线 */
  }
}

interface WaterfallSettlementWatch {
  settle(): void;
  attach(result: unknown): void;
}

/**
 * 旁听一个 waterfall 结果的生命周期：只在旁路挂 then/abort 监听，
 * 结算或取消时把本请求产生的等待提醒标为 resolved。不 await、不包装、不修改原返回值。
 */
function createWaterfallSettlementWatch(
  signal: unknown,
  alertId: string | undefined,
  kind: PendingSessionAlertKind,
  tracker: DshSessionAlerts,
  ctx: DshSessionAlertHostContext,
): WaterfallSettlementWatch {
  let settled = false;
  let removeAbort = (): void => {};
  const settle = (): void => {
    if (settled) return;
    settled = true;
    try {
      removeAbort();
    } catch {
      /* ignore */
    }
    if (alertId === undefined) return;
    try {
      tracker.resolvePending(kind, alertId);
    } catch (error) {
      reportHostObserverError(ctx, `resolve:${kind}`, error);
    }
  };
  const abort = asAbortSignalLike(signal);
  try {
    if (abort && abort.aborted !== true && typeof abort.addEventListener === "function") {
      const onAbort = (): void => settle();
      abort.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => {
        abort.removeEventListener?.("abort", onAbort);
      };
    }
  } catch {
    removeAbort = () => {};
  }
  return {
    settle,
    attach(result: unknown): void {
      let then: unknown;
      try {
        then = result !== null && (typeof result === "object" || typeof result === "function")
          ? (result as { then?: unknown }).then
          : undefined;
      } catch {
        then = undefined;
      }
      if (typeof then === "function") {
        try {
          void Promise.resolve(result).then(settle, settle);
        } catch {
          /* 观察挂接失败时保留原始返回行为 */
        }
      } else {
        settle();
      }
      if (abort?.aborted === true) settle();
    },
  };
}

/**
 * 旁路挂到 waterfall：同步 return next()，保持同一个返回值/异常；只在旁路挂 then/abort 监听，
 * 结算或取消时把本请求产生的等待提醒标为 resolved。不 await、不包装、不修改 next 的返回值。
 */
function passWaterfall(
  next: unknown,
  signal: unknown,
  alertId: string | undefined,
  kind: PendingSessionAlertKind,
  tracker: DshSessionAlerts,
  ctx: DshSessionAlertHostContext,
): unknown {
  const watch = createWaterfallSettlementWatch(signal, alertId, kind, tracker, ctx);
  if (typeof next !== "function") {
    watch.settle();
    return undefined;
  }
  let result: unknown;
  try {
    result = (next as () => unknown)();
  } catch (error) {
    watch.settle();
    throw error;
  }
  watch.attach(result);
  return result;
}

/** 用于 question-router 的末端放行观察：alert 已建立，只需挂上结果/取消的结算旁听。 */
function observeWaterfallResult(
  result: unknown,
  signal: unknown,
  alertId: string | undefined,
  kind: PendingSessionAlertKind,
  tracker: DshSessionAlerts,
  ctx: DshSessionAlertHostContext,
): void {
  createWaterfallSettlementWatch(signal, alertId, kind, tracker, ctx).attach(result);
}

/** 只读观察源：`QuestionRouterController.observeHumanQuestions` 的结构契约（避免循环依赖）。 */
export interface DshHumanQuestionPass {
  readonly request: unknown;
  readonly signal?: unknown;
  readonly result: unknown;
}

export interface DshHumanQuestionSource {
  observeHumanQuestions(observer: (pass: DshHumanQuestionPass) => void): () => void;
}

export interface DshSessionAlertsPluginOptions {
  /**
   * `installQuestionWaterfall` 返回的 controller：只观察最终放行给人类的提问。
   * 传入后本插件不再注册 `user-questions/request` waterfall 监听，绝不抢在治理路由之前误报。
   */
  readonly humanQuestionSource?: DshHumanQuestionSource;
  /** 会话标题缓存上限；默认 DEFAULT_MAX_SESSION_TITLES。 */
  readonly maxTitles?: number;
}

/**
 * 创建 Host 旁听适配器并挂上根 ctx 监听。它只调用传入的 tracker；不修改/应答任何请求。
 * `dispose()` 幂等解除监听，不清理 tracker 中已有 active 提醒（由宿主决定）。
 */
export function createDshSessionAlertsPlugin(
  ctx: DshSessionAlertHostContext,
  tracker: DshSessionAlerts,
  options: DshSessionAlertsPluginOptions = {},
): DshSessionAlertsPluginHandle {
  const titles = new Map<string, string>();
  const maxTitles = positiveInteger(options.maxTitles, DEFAULT_MAX_SESSION_TITLES);
  const disposers: Array<() => void> = [];
  const attached: string[] = [];
  let disposed = false;

  const rememberTitle = (sessionId: string, title: string): void => {
    titles.delete(sessionId);
    titles.set(sessionId, title);
    while (titles.size > maxTitles) {
      const oldest = titles.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      titles.delete(oldest);
    }
  };

  const register = (
    event: string,
    listener: (...args: unknown[]) => unknown,
    options: Record<string, unknown>,
  ): void => {
    if (typeof ctx.on !== "function") return;
    try {
      const handle = ctx.on(event, listener, options);
      attached.push(event);
      if (typeof handle === "function") {
        disposers.push(handle as () => void);
      } else {
        const dispose = readProperty(handle, "dispose");
        if (typeof dispose === "function") {
          disposers.push(() => {
            (dispose as (this: unknown) => void).call(handle);
          });
        }
      }
    } catch (error) {
      reportHostObserverError(ctx, `attach:${event}`, error);
    }
  };

  register("session/event", (session: unknown, event: unknown): void => {
    try {
      const ev = asRecord(event);
      const type = nonEmpty(readProperty(ev, "type"));
      if (type === "session/title") {
        const meta = hostSessionMeta(session);
        if (meta.sessionId === undefined) return;
        const data = asRecord(readProperty(ev, "data"));
        const title = nonEmpty(readProperty(data, "title")) ?? meta.title ?? readProjectedTitle(ctx, session);
        if (title !== undefined) rememberTitle(meta.sessionId, title);
        return;
      }
      if (type !== "turn/end") return;
      const meta = hostSessionMeta(session);
      const context = hostAlertContext(meta, titleForHostValue(ctx, meta, titles, session, maxTitles));
      if (!context) return;
      const data = asRecord(readProperty(ev, "data")) ?? {};
      const turn = readProperty(data, "turn") ?? readProperty(ev, "turn");
      const reason = readProperty(data, "reason") ?? readProperty(ev, "reason");
      if (typeof turn !== "number" || reason === undefined) return;
      tracker.onTurnEnd({ ...context, turn, reason: reason as TurnEndReasonInput });
    } catch (error) {
      reportHostObserverError(ctx, "session/event", error);
    }
  }, { global: true });

  register("agent/error", (payload: unknown): void => {
    try {
      const record = asRecord(payload);
      if (!record) return;
      const turn = readProperty(record, "turn");
      if (typeof turn !== "number") return;
      const meta = hostSessionMeta(record);
      const context = hostAlertContext(meta, titleForHostValue(ctx, meta, titles, record, maxTitles));
      if (!context) return;
      const step = readProperty(record, "step");
      tracker.onError({
        ...context,
        turn,
        ...(typeof step === "number" ? { step } : {}),
        error: readProperty(record, "error"),
      });
    } catch (error) {
      reportHostObserverError(ctx, "agent/error", error);
    }
  }, { global: true });

  register("approval/request", (request: unknown, next: unknown): unknown => {
    let alertId: string | undefined;
    let signal: unknown;
    try {
      const record = asRecord(request);
      signal = readProperty(record, "signal");
      if (record) {
        const meta = hostSessionMeta(record);
        const context = hostAlertContext(meta, titleForHostValue(ctx, meta, titles, record, maxTitles));
        if (context) {
          const toolName = readProperty(record, "toolName");
          const reason = readProperty(record, "reason");
          const input: ApprovalRequestInput = {
            ...context,
            ...pickPendingIdentity(record),
            toolName: typeof toolName === "string" ? toolName : "",
            ...(typeof reason === "string" ? { reason } : {}),
          };
          alertId = tracker.onApprovalRequest(input)?.alert.id;
        }
      }
    } catch (error) {
      reportHostObserverError(ctx, "approval/request", error);
    }
    return passWaterfall(next, signal, alertId, "waiting_approval", tracker, ctx);
  }, { prepend: true, global: true });

  // 会话销毁即释放：清掉该会话的提醒（含墓碑）与标题缓存，避免常驻进程无限留存。
  const onDisposed = (payload: unknown): void => {
    try {
      const sessionId = hostSessionId(payload);
      if (sessionId === undefined) return;
      titles.delete(sessionId);
      tracker.clearSession(sessionId);
    } catch (error) {
      reportHostObserverError(ctx, "session/disposed", error);
    }
  };
  register("session/disposed", onDisposed, { global: true });
  register("agent/disposed", onDisposed, { global: true });

  // 只观测治理路由真正放行给人类的提问：不注册 user-questions/request waterfall 监听。
  const source = options.humanQuestionSource;
  if (source && typeof source.observeHumanQuestions === "function") {
    try {
      const off = source.observeHumanQuestions((pass) => {
        if (disposed) return;
        let alertId: string | undefined;
        let signal: unknown;
        try {
          const record = asRecord(pass.request);
          signal = pass.signal ?? readProperty(record, "signal");
          if (record) {
            const meta = hostSessionMeta(record);
            const context = hostAlertContext(meta, titleForHostValue(ctx, meta, titles, record, maxTitles));
            if (context) {
              const questions = pickQuestionInputs(readProperty(record, "questions"));
              const input: UserQuestionRequestInput = {
                ...context,
                ...pickPendingIdentity(record),
                ...(questions !== undefined ? { questions } : {}),
              };
              alertId = tracker.onQuestionRequest(input)?.alert.id;
            }
          }
        } catch (error) {
          reportHostObserverError(ctx, "user-questions/request", error);
        }
        try {
          observeWaterfallResult(pass.result, signal, alertId, "waiting_answer", tracker, ctx);
        } catch (error) {
          reportHostObserverError(ctx, "user-questions/request", error);
        }
      });
      if (typeof off === "function") disposers.push(off);
    } catch (error) {
      reportHostObserverError(ctx, "observe:user-questions/request", error);
    }
  }

  return {
    attached: Object.freeze([...attached]),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      titles.clear();
      for (const dispose of disposers.splice(0)) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
