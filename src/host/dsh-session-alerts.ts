/**
 * DSH 主会话归一化提醒状态机（纯 TypeScript，自包含，不导入 DSH 运行时）。
 *
 * 设计边界：
 *  - 只做旁听与归一化：不修改、不应答原始请求，不读写数据库，不产生真实事件。
 *  - 输入是 host 已抽取好的普通对象；所有输出提醒都是冻结的只读快照。
 *  - 终态按 sessionId + turn 去重；等待类按 sessionId + kind + (callId | timeout.id | 指纹) 去重。
 *  - resolved 提醒保留为墓碑：重复输入不会把它重新激活或重新提醒。
 */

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
}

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
  const normalized = first
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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

interface QuestionSummary {
  readonly questions: readonly SessionAlertQuestion[];
  readonly questionCount: number;
  readonly truncated: boolean;
}

function summarizeQuestions(input: UserQuestionRequestInput): QuestionSummary {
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

export class DshSessionAlerts {
  private readonly alerts = new Map<string, SessionAlert>();
  private readonly now: () => number;
  private readonly includeSubagents: boolean;

  constructor(options: DshSessionAlertsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.includeSubagents = options.includeSubagents === true;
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
   * 可传完整 key、id，或 DS 侧原始 callId/timeout.id。
   */
  resolvePending(kind: PendingSessionAlertKind, keyOrId: string): boolean {
    if (kind !== "waiting_answer" && kind !== "waiting_approval") return false;
    const token = nonEmpty(keyOrId);
    if (!token) return false;
    let item = this.alerts.get(token) ?? this.alerts.get(`pending:${token}`);
    if (!item) {
      for (const candidate of this.alerts.values()) {
        if (
          candidate.status === "active"
          && (candidate.kind === "waiting_answer" || candidate.kind === "waiting_approval")
          && candidate.kind === kind
          && candidate.pendingRef === token
        ) {
          item = candidate;
          break;
        }
      }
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
}
