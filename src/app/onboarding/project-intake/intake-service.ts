/**
 * Onboarding phase 1 — project intake orchestration.
 *
 * Idempotent by clientRequestId, reusing formal transactions only:
 *  - guide workspace/session: workspaceRegistry + sessionController.create (DSH defaults)
 *  - new project + session binding: N1ProjectFollowService (engine transactions)
 * No direct writes to sf_project_memberships / sf_sessions.
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveDshHomeDir, type HostContextLike } from "../../../host/host-ctx.ts";
import type { CallAttributionOptions, EngineForPanel, SuperfishEngine } from "../../../domain/engine.ts";
import { sha256Hex } from "../../../domain/hashing.ts";
import type { SqlDatabase } from "../../../storage/sqlite-engine.ts";
import { N1OutcomeStore } from "../../../storage/n1-outcome-store.ts";
import { N1ProjectFollowService } from "../../projects/n1-project-follow-service.ts";
import { readArchivedSessionSet } from "../../host-session-identity.ts";
import {
  extractCreatedSessionId,
  GUIDE_SESSION_TITLE,
  GUIDE_WORKSPACE_TITLE,
  listHostSessions,
  listWorkspaces,
  resolveDefaultModel,
  workspaceHasSession,
  workspacePathOf,
  type HostServices,
  type WorkspaceLike,
  type WorkspaceRecord,
} from "./host-bridge.ts";
import { collectSources, toSessionView, toWorkspaceView, type LibraryReadLike } from "./source-collector.ts";
import { buildDraft, extractBots } from "./draft-builder.ts";
import { installGuidePrompt, updateGuidePrompt } from "./guide-context.ts";
import { sanitizeFirstRunPublicMessage } from "../first-run-gate/public-message.ts";
import type {
  GuideView,
  IntakeAnalysisResult,
  IntakeArtifactView,
  IntakeBotView,
  IntakeCatalog,
  IntakeCommitResult,
  IntakeDraft,
  IntakeDraftSession,
  IntakeLatestView,
  IntakeSessionBinding,
  IntakeStageView,
} from "./types.ts";

const GUIDE_KEY = "onboarding_project_intake_guide";
const REQUEST_KEY_PREFIX = "onboarding_project_intake_req_";
const LATEST_KEY = "onboarding_project_intake_latest";
const PROJECT_KEY_PREFIX = "p-onb-";
const MAX_SESSIONS = 30;
export const PROJECT_INTAKE_FAILED_MESSAGE = "项目创建流程暂时没有完成，请稍后重试。";

export function projectIntakeErrorFallback(code: string): string {
  if (code === "PROJECT_INTAKE_FAILED") return PROJECT_INTAKE_FAILED_MESSAGE;
  if (code === "STATE_PERSIST_FAILED") return "本次进度未能保存，请稍后重试。";
  if (code === "PROJECT_CREATE_FAILED") return "项目没有创建成功";
  return "项目请求没有完成，请稍后重试。";
}

export class ProjectIntakeError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(sanitizeFirstRunPublicMessage(message, projectIntakeErrorFallback(code)));
    this.name = "ProjectIntakeError";
    this.code = code;
    this.status = status;
  }
}

export interface OutboxLike {
  flush(effects: readonly unknown[]): Promise<unknown> | unknown;
}

export interface ProjectIntakeServiceOptions {
  readonly engine: EngineForPanel;
  readonly controlDb: SqlDatabase;
  readonly dataDir: string;
  readonly library?: LibraryReadLike | null;
  readonly outbox?: OutboxLike | null;
  readonly host: HostServices;
  readonly attribution: CallAttributionOptions;
  readonly guideWorkspacePath?: string;
  /** Host context used only for the whitelisted guide prompt providers. */
  readonly hostContext?: HostContextLike | null;
  readonly now?: () => string;
}

interface StoredGuide {
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly workspaceTitle: string;
  readonly hostSessionId: string;
  readonly title: string;
  readonly lastProgress?: string;
  readonly updatedAt: string;
}

interface StoredCommitCheckpoint {
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly goalText: string;
  readonly draft: IntakeDraft;
  readonly bindings: IntakeSessionBinding[];
  readonly pmSessionHostId: string | null;
  readonly confirmPmHandover: boolean;
}

/** Durable pre-create intent so a crash between project commit and checkpoint save is recoverable. */
interface StoredCommitIntent {
  readonly projectKey: string;
  readonly projectName: string;
  readonly goalText: string;
  readonly selectedSessionIds: readonly string[];
  readonly sessionBots: Readonly<Record<string, string>>;
  readonly pmSessionHostId: string | null;
  readonly confirmPmHandover: boolean;
}

interface StoredRecord {
  readonly version: 1;
  readonly clientRequestId: string;
  readonly status: "creating" | "draft" | "partial" | "completed";
  readonly selectionKey: string;
  readonly analysis?: IntakeAnalysisResult;
  readonly commit?: StoredCommitCheckpoint;
  readonly intent?: StoredCommitIntent;
  readonly result?: IntakeCommitResult;
  readonly updatedAt: string;
}

interface GuideResult extends GuideView {
  readonly warnings: readonly string[];
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function cleanText(value: unknown, max: number, multiline = false): string {
  if (typeof value !== "string") return "";
  const noControl = multiline
    ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    : value.replace(/[\u0000-\u001f\u007f]/g, " ");
  return noControl.trim().slice(0, max);
}

function cleanClientRequestId(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(raw)) {
    throw new ProjectIntakeError("INVALID_CLIENT_REQUEST_ID", "请求编号格式不正确，请重新开始本次归纳。", 400);
  }
  return raw;
}

function stringList(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const text = typeof item === "string" ? item.trim() : "";
    if (!text || text.length > 200 || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function selectionKey(workspaceIds: readonly string[], sessionIds: readonly string[]): string {
  return JSON.stringify([[...workspaceIds].sort(), [...sessionIds].sort()]);
}

function requestKey(clientRequestId: string): string {
  return `${REQUEST_KEY_PREFIX}${sha256Hex(clientRequestId).slice(0, 24)}`;
}

/** Deterministic project key derived from clientRequestId (matches ^[a-z0-9][a-z0-9_-]{1,63}$). */
export function onboardingProjectKey(clientRequestId: string): string {
  return `${PROJECT_KEY_PREFIX}${sha256Hex(clientRequestId).slice(0, 20)}`;
}

/** `N1ProjectFollowService.createProject` does not take a key; inject one at its engine port boundary. */
function withDeterministicCreateKey(engine: EngineForPanel, key: string): EngineForPanel {
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === "createProject") {
        return (
          input: Parameters<EngineForPanel["createProject"]>[0],
          actorId: Parameters<EngineForPanel["createProject"]>[1],
          options?: Parameters<EngineForPanel["createProject"]>[2],
        ) => target.createProject({ ...(input ?? {}), key } as Parameters<EngineForPanel["createProject"]>[0], actorId, options);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const requestLocks = new Map<string, Promise<unknown>>();
const guideLocks = new Map<string, Promise<unknown>>();

async function withGate<T>(
  locks: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const tail = previous.catch(() => undefined).then(() => gate);
  locks.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

function withRequestLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return withGate(requestLocks, key, fn);
}

function withGuideLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return withGate(guideLocks, key, fn);
}

function stage(
  key: IntakeStageView["key"],
  label: string,
  state: IntakeStageView["state"],
  detail?: string,
): IntakeStageView {
  return detail ? { key, label, state, detail } : { key, label, state };
}

function makeStages(mode: "draft" | "completed" | "partial", detail?: string): IntakeStageView[] {
  return [
    stage("read", "读取", "done"),
    stage("analyze", "分析", "done", mode === "draft" ? undefined : "已归纳"),
    stage("draft", "草案", "done"),
    stage("commit", "提交", mode === "draft" ? "pending" : "done", mode === "draft" ? undefined : detail),
    stage("result", "结果", mode === "draft" ? "pending" : "done"),
  ];
}

export class ProjectIntakeService {
  private readonly engine: EngineForPanel;
  private readonly controlDb: SqlDatabase;
  private readonly dataDir: string;
  private readonly library: LibraryReadLike | null;
  private readonly outbox: OutboxLike | null;
  private readonly host: HostServices;
  private readonly attribution: CallAttributionOptions;
  private readonly guideWorkspacePath: string;
  private readonly hostContext: HostContextLike | null;
  private readonly now: () => string;

  constructor(options: ProjectIntakeServiceOptions) {
    this.engine = options.engine;
    this.controlDb = options.controlDb;
    this.dataDir = options.dataDir;
    this.library = options.library ?? null;
    this.outbox = options.outbox ?? null;
    this.host = options.host;
    this.attribution = options.attribution;
    this.guideWorkspacePath = resolve(
      options.guideWorkspacePath
        ?? process.env.SUPERFISH_GUIDE_WORKSPACE_DIR
        ?? join(resolveDshHomeDir(), "workspace", GUIDE_WORKSPACE_TITLE),
    );
    this.hostContext = options.hostContext ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private actorId(): string {
    return nonEmpty(this.attribution.attribution?.actorId) || "owner";
  }

  private readSetting(key: string): Record<string, unknown> | null {
    try {
      const result = this.engine.getSetting(key);
      return result && result.ok ? (result.data as Record<string, unknown> | null) : null;
    } catch {
      return null;
    }
  }

  private writeSetting(key: string, value: Record<string, unknown>): void {
    let result: ReturnType<EngineForPanel["updateSettings"]>;
    try {
      result = this.engine.updateSettings(key, value, this.actorId(), this.attribution);
    } catch (error) {
      throw new ProjectIntakeError("STATE_PERSIST_FAILED", error instanceof Error ? error.message : "", 503);
    }
    if (!result || !result.ok) {
      const detail = (result as { readonly message?: unknown } | null | undefined)?.message;
      throw new ProjectIntakeError("STATE_PERSIST_FAILED", typeof detail === "string" ? detail : "", 503);
    }
  }

  private readGuide(): StoredGuide | null {
    const raw = this.readSetting(GUIDE_KEY);
    if (!raw) return null;
    const workspaceId = nonEmpty(raw.workspaceId);
    const hostSessionId = nonEmpty(raw.hostSessionId);
    if (!workspaceId || !hostSessionId) return null;
    return {
      workspaceId,
      workspacePath: nonEmpty(raw.workspacePath),
      workspaceTitle: nonEmpty(raw.workspaceTitle) || GUIDE_WORKSPACE_TITLE,
      hostSessionId,
      title: nonEmpty(raw.title) || GUIDE_SESSION_TITLE,
      ...(nonEmpty(raw.lastProgress) ? { lastProgress: nonEmpty(raw.lastProgress) } : {}),
      updatedAt: nonEmpty(raw.updatedAt) || this.now(),
    };
  }

  private saveGuide(guide: StoredGuide): void {
    this.writeSetting(GUIDE_KEY, { ...guide });
  }

  private readRecord(clientRequestId: string): StoredRecord | null {
    const raw = this.readSetting(requestKey(clientRequestId));
    if (!raw || raw.version !== 1) return null;
    if (nonEmpty(raw.clientRequestId) !== clientRequestId) return null;
    const status = raw.status;
    if (status !== "draft" && status !== "partial" && status !== "completed" && status !== "creating") return null;
    return raw as unknown as StoredRecord;
  }

  private saveRecord(record: StoredRecord): void {
    this.writeSetting(requestKey(record.clientRequestId), { ...record });
    // The latest index only points at user-restorable states (never the transient create intent).
    if (record.status === "draft" || record.status === "partial" || record.status === "completed") {
      try {
        this.writeSetting(LATEST_KEY, {
          version: 1,
          clientRequestId: record.clientRequestId,
          status: record.status,
          updatedAt: record.updatedAt,
        });
      } catch { /* index refresh is best effort; the request record itself is already durable */ }
    }
  }

  /** Read-only latest persisted draft/result for restoring the dialog after reload or restart. */
  latest(): IntakeLatestView {
    const index = this.readSetting(LATEST_KEY);
    const clientRequestId = nonEmpty(index?.clientRequestId);
    if (!clientRequestId) return { latest: null };
    const record = this.readRecord(clientRequestId);
    if (!record || record.status === "creating" || !record.analysis) return { latest: null };
    return {
      latest: {
        clientRequestId: record.clientRequestId,
        status: record.status,
        updatedAt: record.updatedAt,
        analysis: record.analysis,
        result: record.result ?? null,
      },
    };
  }

  /** Ledger title lookup from `sf_sessions` (fallback after the host title projection). */
  private ledgerTitleOf = (hostSessionId: string): string | null => {
    try {
      const result = this.engine.getSessionByHostId("dsh", hostSessionId);
      if (result && result.ok && result.data) return nonEmpty(result.data.title) || null;
    } catch { /* fall through to list */ }
    try {
      const listed = this.engine.listSessions();
      if (listed && listed.ok && Array.isArray(listed.data)) {
        const found = listed.data.find((s) => nonEmpty(s.sessionId) === hostSessionId);
        if (found) return nonEmpty(found.title) || null;
      }
    } catch { /* title hints are best effort */ }
    return null;
  }

  private guideView(guide: StoredGuide): GuideView {
    return {
      workspaceId: guide.workspaceId,
      workspaceTitle: guide.workspaceTitle,
      workspacePath: guide.workspacePath,
      hostSessionId: guide.hostSessionId,
      title: guide.title,
      reused: true,
    };
  }

  private syncGuidePrompt(guide: StoredGuide | null = this.readGuide()): void {
    if (!this.hostContext) return;
    try {
      if (guide) {
        installGuidePrompt(this.hostContext, {
          hostSessionId: guide.hostSessionId,
          progress: guide.lastProgress ?? "尚未开始归纳。",
        });
      } else {
        installGuidePrompt(this.hostContext, {});
      }
    } catch { /* prompt injection is best effort and never breaks the flow */ }
  }

  private setProgress(progress: string): void {
    const guide = this.readGuide();
    if (!guide) return;
    this.saveGuide({ ...guide, lastProgress: progress, updatedAt: this.now() });
    if (this.hostContext) updateGuidePrompt(this.hostContext, { hostSessionId: guide.hostSessionId, progress });
  }

  /** Read-only catalog: no guide creation, no session reads, no model calls. */
  async catalog(): Promise<IntakeCatalog> {
    const warnings: string[] = [];
    const guide = this.readGuide();
    this.syncGuidePrompt(guide);
    const registry = this.host.workspaceRegistry;
    if (!registry) warnings.push("宿主工作区服务暂不可用，无法读取工作区列表。");
    const allWorkspaces = await listWorkspaces(registry);
    if (!allWorkspaces.length && registry) warnings.push("还没有可选的 DSH 工作区。");
    const guideWorkspaceId = guide?.workspaceId ?? null;
    const guideSessionId = guide?.hostSessionId ?? null;
    const workspaces = allWorkspaces.filter((w) => w.id !== guideWorkspaceId);
    const allSessions = await listHostSessions(this.host, allWorkspaces, { ledgerTitleOf: this.ledgerTitleOf });
    if (!allSessions.length && (!this.host.sessionPersistence && !this.host.sessionQuery)) {
      warnings.push("宿主会话列表暂不可用。");
    }
    const sessions = allSessions.filter((s) => s.id !== guideSessionId && s.workspaceId !== guideWorkspaceId);
    const bots = extractBots(this.engine);
    if (bots.length === 0) warnings.push("没有读取到可用的既有伙伴与已挂载职能。");
    const defaultModel = await resolveDefaultModel(this.host);
    const modelNote = defaultModel.selection && defaultModel.usable
      ? `模型归纳将使用宿主默认模型 ${defaultModel.selection.provider}/${defaultModel.selection.model}，不会改用其他模型。`
      : defaultModel.selection
        ? `默认模型 ${defaultModel.selection.provider}/${defaultModel.selection.model} 暂不可用（${defaultModel.reason}），将使用本地规则草案。`
        : `宿主没有可用默认模型（${defaultModel.reason}），将使用本地规则草案。`;
    return {
      guide: guide ? this.guideView(guide) : null,
      workspaces: workspaces.map((w) => toWorkspaceView(w, guideWorkspaceId)),
      sessions: sessions.map(toSessionView),
      bots,
      defaultModel: defaultModel.selection,
      modelNote,
      warnings: [...new Set(warnings)],
      empty: workspaces.length === 0 && sessions.length === 0,
    };
  }

  /** Initialize or reuse the dedicated guide workspace + session. Only called after explicit user action. */
  private ensureGuide(): Promise<GuideResult & { warnings: readonly string[] }> {
    return withGuideLock(this.guideWorkspacePath, () => this.ensureGuideUnlocked());
  }

  private async ensureGuideUnlocked(): Promise<GuideResult & { warnings: readonly string[] }> {
    const registry = this.host.workspaceRegistry;
    const controller = this.host.sessionController;
    if (!registry || (typeof registry.create !== "function" && typeof registry.resolveByPath !== "function")) {
      throw new ProjectIntakeError("WORKSPACE_REGISTRY_UNAVAILABLE", "宿主工作区服务暂不可用，未创建指引工作区。", 503);
    }
    if (!controller || typeof controller.create !== "function") {
      throw new ProjectIntakeError("SESSION_CONTROLLER_UNAVAILABLE", "宿主会话服务暂不可用，未创建指引会话。", 503);
    }
    const stored = this.readGuide();
    const warnings: string[] = [];
    const listed = await listWorkspaces(registry);
    let workspaceRecord: WorkspaceRecord | null = stored
      ? listed.find((w) => w.id === stored.workspaceId) ?? null
      : null;
    let workspace: WorkspaceLike | null = workspaceRecord?.raw ?? null;
    if (!workspace && stored && typeof registry.get === "function") {
      try { workspace = registry.get(stored.workspaceId) ?? null; } catch { workspace = null; }
    }
    let workspaceReused = workspace !== null;
    if (!workspace) {
      try { await mkdir(this.guideWorkspacePath, { recursive: true }); } catch {
        throw new ProjectIntakeError("GUIDE_WORKSPACE_DIR_FAILED", "新手指引目录无法准备，未创建项目。", 503);
      }
      try {
        if (typeof registry.resolveByPath === "function") {
          const existing = await registry.resolveByPath(this.guideWorkspacePath);
          if (existing) workspace = existing;
        }
      } catch { /* create() below handles new directories and idempotency */ }
      if (!workspace) {
        if (typeof registry.create !== "function") {
          throw new ProjectIntakeError("WORKSPACE_REGISTRY_UNAVAILABLE", "宿主工作区服务暂不可用，未创建指引工作区。", 503);
        }
        try {
          workspace = await registry.create(this.guideWorkspacePath, GUIDE_WORKSPACE_TITLE);
        } catch {
          throw new ProjectIntakeError("GUIDE_WORKSPACE_CREATE_FAILED", "新手指引工作区初始化失败，未创建项目。", 502);
        }
      }
    }
    const workspaceId = nonEmpty(workspace?.id);
    if (!workspaceId) {
      throw new ProjectIntakeError("GUIDE_WORKSPACE_CREATE_FAILED", "新手指引工作区未能核对，未创建项目。", 502);
    }
    let hostSessionId = "";
    let sessionReused = false;
    if (stored && stored.workspaceId === workspaceId && stored.hostSessionId
      && workspaceHasSession(workspace, stored.hostSessionId)) {
      hostSessionId = stored.hostSessionId;
      sessionReused = true;
    }
    if (!hostSessionId) {
      let created: unknown;
      try {
        // Official DSH session creation: inherit the host default preset and model.
        created = await controller.create({ workspaceId });
      } catch {
        throw new ProjectIntakeError("GUIDE_SESSION_CREATE_FAILED", "新手指引会话未能创建，未创建项目。", 502);
      }
      hostSessionId = extractCreatedSessionId(created);
      if (!hostSessionId) {
        throw new ProjectIntakeError("GUIDE_SESSION_CREATE_FAILED", "新手指引会话未能核对，未创建项目。", 502);
      }
      if (typeof controller.rename === "function") {
        try {
          await controller.rename({ sessionId: hostSessionId, title: GUIDE_SESSION_TITLE });
        } catch {
          warnings.push("指引会话已创建，但标题未能设置，可在会话列表中手动重命名。");
        }
      }
    }
    const workspacePath = workspaceRecord?.path || workspacePathOf(registry, workspace) || this.guideWorkspacePath;
    const workspaceTitle = workspaceRecord?.title || nonEmpty(workspace.title) || GUIDE_WORKSPACE_TITLE;
    const progress = stored?.lastProgress ?? "指引会话已就绪，等待选择工作区或会话。";
    const guide: StoredGuide = {
      workspaceId,
      workspacePath,
      workspaceTitle,
      hostSessionId,
      title: GUIDE_SESSION_TITLE,
      lastProgress: progress,
      updatedAt: this.now(),
    };
    this.saveGuide(guide);
    this.syncGuidePrompt(guide);
    return { ...this.guideView(guide), reused: workspaceReused && sessionReused, warnings };
  }

  /** Explicit user click path: ensure guide session only. */
  async prepareGuide(): Promise<GuideResult> {
    const guide = await this.ensureGuide();
    return { ...guide, warnings: [...guide.warnings] };
  }

  async analyze(body: Record<string, unknown>): Promise<IntakeAnalysisResult> {
    try {
      return await this.analyzeUnlocked(body);
    } catch (error) {
      if (error instanceof ProjectIntakeError) {
        throw new ProjectIntakeError(error.code, error.message, error.status);
      }
      throw new ProjectIntakeError(
        "PROJECT_INTAKE_FAILED",
        PROJECT_INTAKE_FAILED_MESSAGE,
        500,
      );
    }
  }

  private async analyzeUnlocked(body: Record<string, unknown>): Promise<IntakeAnalysisResult> {
    const clientRequestId = cleanClientRequestId(body.clientRequestId);
    const workspaceIds = stringList(body.workspaceIds, 60);
    const sessionIds = stringList(body.sessionIds, MAX_SESSIONS * 2);
    if (workspaceIds.length === 0 && sessionIds.length === 0) {
      throw new ProjectIntakeError("NO_SESSION_SELECTED", "请至少选择一个 DSH 工作区或会话。", 400);
    }
    const key = selectionKey(workspaceIds, sessionIds);
    return withRequestLock(clientRequestId, async () => {
      const existing = this.readRecord(clientRequestId);
      if (existing) {
        if (existing.selectionKey !== key) {
          throw new ProjectIntakeError("CLIENT_REQUEST_CONFLICT", "这次请求编号已用于另一组选择，请重新开始一次归纳。", 409);
        }
        if (existing.analysis) {
          this.syncGuidePrompt();
          return existing.analysis;
        }
      }
      const guide = await this.ensureGuide();
      const collected = await collectSources({
        host: this.host,
        library: this.library,
        controlDb: this.controlDb,
        workspaceIds,
        sessionIds,
        guideWorkspaceId: guide.workspaceId,
        guideSessionId: guide.hostSessionId,
        maxSessions: MAX_SESSIONS,
        ledgerTitleOf: this.ledgerTitleOf,
      });
      if (collected.sessions.length === 0) {
        throw new ProjectIntakeError(
          "NO_READABLE_SESSION",
          collected.warnings.length > 0
            ? `所选范围内没有可读取的主会话。${collected.warnings.join(" ")}`
            : "所选范围内没有可读取的主会话，请换一个工作区或会话。",
          400,
        );
      }
      const bots = extractBots(this.engine);
      const warnings: string[] = [...guide.warnings, ...collected.warnings];
      if (bots.length === 0) warnings.push("没有可用的既有伙伴与已挂载职能，请在草案中暂不指定伙伴并先确认伙伴状态。");
      const built = await buildDraft({
        clientRequestId,
        sources: collected,
        bots,
        workspaceIds,
        sessionIds: collected.sessions.map((s) => s.info.id),
        host: this.host,
      });
      warnings.push(...built.warnings);
      if (built.mode === "local_rules" && !warnings.some((w) => w.includes("本地规则"))) {
        warnings.push("本次使用本地规则草案，未采用模型归纳。");
      }
      const analysis: IntakeAnalysisResult = {
        clientRequestId,
        mode: built.mode,
        modelNote: built.modelNote,
        model: built.model,
        modelAttempted: built.modelAttempted,
        draft: built.draft,
        bots,
        workspaces: collected.workspaces.map((w) => toWorkspaceView(w, guide.workspaceId)),
        stages: makeStages("draft"),
        warnings: [...new Set(warnings)],
        guide: {
          workspaceId: guide.workspaceId,
          workspaceTitle: guide.workspaceTitle,
          workspacePath: guide.workspacePath,
          hostSessionId: guide.hostSessionId,
          title: guide.title,
          reused: guide.reused,
        },
      };
      const record: StoredRecord = {
        version: 1,
        clientRequestId,
        status: "draft",
        selectionKey: key,
        analysis,
        updatedAt: this.now(),
      };
      this.saveRecord(record);
      this.setProgress(`已读取 ${collected.sessions.length} 个会话，草案已生成，等待用户确认。`);
      return analysis;
    });
  }

  private validateDraftInput(
    raw: unknown,
    analysis: IntakeAnalysisResult,
    allowedBots: ReadonlyMap<string, IntakeBotView>,
  ): {
    readonly name: string;
    readonly goalText: string;
    readonly sessions: readonly IntakeDraftSession[];
    readonly pmSessionHostId: string | null;
    readonly confirmPmHandover: boolean;
  } {
    const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    if (!input) throw new ProjectIntakeError("DRAFT_INVALID", "草案内容格式不正确。", 400);
    const name = cleanText(input.name, 120);
    if (!name) throw new ProjectIntakeError("INVALID_PROJECT_NAME", "请填写项目名称（1 到 120 字）。", 400);
    let goalText = "";
    if (input.goalText !== undefined && input.goalText !== null) {
      if (typeof input.goalText !== "string") throw new ProjectIntakeError("INVALID_GOAL", "项目目标格式不正确。", 400);
      goalText = cleanText(input.goalText, 2000, true);
    }
    const analyzedById = new Map(analysis.draft.sessions.map((s) => [s.hostSessionId, s]));
    let selectedIds: string[];
    if (input.selectedSessionIds === undefined) {
      selectedIds = analysis.draft.sessions.filter((s) => s.selected !== false).map((s) => s.hostSessionId);
    } else {
      selectedIds = stringList(input.selectedSessionIds, MAX_SESSIONS);
      if (!Array.isArray(input.selectedSessionIds)) throw new ProjectIntakeError("INVALID_DRAFT_SESSION", "所选会话格式不正确。", 400);
    }
    if (selectedIds.length === 0) throw new ProjectIntakeError("NO_SESSION_SELECTED", "请至少保留一个会话。", 400);
    for (const sid of selectedIds) {
      if (!analyzedById.has(sid)) throw new ProjectIntakeError("INVALID_DRAFT_SESSION", "草案包含未参与本次归纳的会话。", 400);
    }
    const botBySession = new Map<string, string>();
    const rawBots = input.sessionBots;
    if (Array.isArray(rawBots)) {
      for (const item of rawBots) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const sid = nonEmpty(rec.hostSessionId);
        const botId = nonEmpty(rec.botId);
        if (sid && botId) botBySession.set(sid, botId);
      }
    } else if (rawBots && typeof rawBots === "object") {
      for (const [sid, botId] of Object.entries(rawBots as Record<string, unknown>)) {
        const clean = nonEmpty(botId);
        if (nonEmpty(sid) && clean) botBySession.set(nonEmpty(sid), clean);
      }
    }
    const sessions: IntakeDraftSession[] = [];
    for (const sid of selectedIds) {
      const source = analyzedById.get(sid)!;
      const botId = botBySession.get(sid) ?? source.botId;
      if (!botId) throw new ProjectIntakeError("BOT_REQUIRED", "请为每个选中的会话选择负责伙伴。", 400);
      const bot = allowedBots.get(botId);
      if (!bot) throw new ProjectIntakeError("BOT_NOT_ALLOWED", "负责伙伴必须是当前可用的既有伙伴，且已挂载职能。", 400);
      sessions.push({ ...source, botId: bot.botId, botName: bot.name, selected: true });
    }
    let pmSessionHostId: string | null = null;
    if (input.pmSessionHostId !== undefined && input.pmSessionHostId !== null && nonEmpty(input.pmSessionHostId)) {
      pmSessionHostId = nonEmpty(input.pmSessionHostId);
      if (!selectedIds.includes(pmSessionHostId)) {
        throw new ProjectIntakeError("INVALID_PM_SESSION", "项目经理只能从本次选中的会话中指定。", 400);
      }
    }
    return { name, goalText, sessions, pmSessionHostId, confirmPmHandover: input.confirmPmHandover === true };
  }

  private followService(createKey?: string): N1ProjectFollowService {
    return new N1ProjectFollowService({
      controlDb: this.controlDb,
      actor: this.attribution,
      engine: createKey ? withDeterministicCreateKey(this.engine, createKey) : this.engine,
      ...(this.outbox ? { flush: (effects) => Promise.resolve(this.outbox!.flush(effects)) } : {}),
      prompt: async () => { throw new Error("project intake never prompts sessions"); },
      dshAvailable: false,
      archived: readArchivedSessionSet(this.host.workspaceRegistry),
    });
  }

  /**
   * Read-only lookup of a project previously created under the deterministic key.
   * Works even when the post-create `follow.createProject` detail read failed,
   * so a retry adopts the committed project instead of creating a second one.
   */
  private findProjectByKey(key: string): { readonly id: string; readonly key: string; readonly name: string } | null {
    try {
      const row = this.controlDb.prepare(
        "SELECT project_id, key, name FROM sf_projects WHERE key = ? OR project_id = ? LIMIT 1",
      ).get(key, key) as Record<string, unknown> | undefined;
      const id = nonEmpty(row?.project_id);
      if (id) return { id, key: nonEmpty(row?.key) || key, name: nonEmpty(row?.name) };
    } catch { /* fall through to engine reads */ }
    try {
      const detail = this.engine.getProjectDetail(key);
      if (detail && detail.ok && detail.data) {
        const project = detail.data.project as { readonly projectId?: unknown; readonly key?: unknown; readonly name?: unknown };
        const id = nonEmpty(project.projectId);
        if (id) return { id, key: nonEmpty(project.key) || key, name: nonEmpty(project.name) };
      }
    } catch { /* fall through to project list */ }
    try {
      const listed = this.engine.listProjects();
      if (listed && listed.ok && Array.isArray(listed.data)) {
        const found = listed.data.find((p) => nonEmpty(p.key) === key);
        if (found) return { id: nonEmpty(found.projectId), key: nonEmpty(found.key) || key, name: nonEmpty(found.name) };
      }
    } catch { /* unavailable */ }
    return null;
  }

  private async computeResult(input: {
    readonly clientRequestId: string;
    readonly projectId: string;
    readonly projectKey: string;
    readonly projectName: string;
    readonly goalText: string;
    readonly draft: IntakeDraft;
    readonly bindings: readonly IntakeSessionBinding[];
    readonly pmSessionHostId: string | null;
    readonly analysisWarnings: readonly string[];
  }): Promise<IntakeCommitResult> {
    const warnings: string[] = [...input.analysisWarnings];
    const bound = input.bindings.filter((b) => b.status === "bound");
    const failed = input.bindings.filter((b) => b.status === "failed");
    let key = input.projectKey;
    let name = input.projectName;
    try {
      const detail = this.engine.getProjectDetail(input.projectKey);
      if (detail && detail.ok && detail.data) {
        key = detail.data.project.key || key;
        name = detail.data.project.name || name;
      }
    } catch { /* keep created identifiers */ }
    let materialsCount = 0;
    if (this.library) {
      try {
        const snapshot = this.library.snapshot(input.projectId);
        materialsCount = (snapshot.items ?? []).filter((item) => nonEmpty(item.state) === "active").length;
      } catch {
        warnings.push("资料服务读取失败，资料数量暂未核对。");
      }
    } else {
      warnings.push("资料服务暂未连接，资料数量暂未核对。");
    }
    let outcomeRows: ReturnType<N1OutcomeStore["outcomes"]> = [];
    try {
      outcomeRows = new N1OutcomeStore(this.controlDb).outcomes({ pid: input.projectId });
    } catch {
      warnings.push("成果记录暂不可读取，成果数量暂未核对。");
    }
    const snapshotIds = new Set<string>();
    try {
      const rows = this.controlDb.prepare(
        `SELECT s.delivery_id FROM sf_artifact_snapshots s
         JOIN sf_outcome_deliveries d ON d.delivery_id = s.delivery_id
         JOIN sf_outcome_requests r ON r.outcome_id = d.outcome_id
         WHERE r.project_id = ?`,
      ).all(input.projectId) as Array<{ delivery_id?: unknown }>;
      for (const row of rows) {
        const id = nonEmpty(row.delivery_id);
        if (id) snapshotIds.add(id);
      }
    } catch { /* snapshots are additive evidence; count stays zero */ }
    const artifacts: IntakeArtifactView[] = [];
    for (const outcome of outcomeRows) {
      for (const version of outcome.versions ?? []) {
        artifacts.push({
          deliveryId: version.id,
          outcomeId: outcome.id,
          outcomeName: outcome.name,
          title: version.title,
          kind: version.kind,
          hasSnapshot: snapshotIds.has(version.id),
        });
      }
    }
    const outcomesCount = outcomeRows.length;
    const snapshotsCount = snapshotIds.size;
    const pendingFollowUps: string[] = [];
    if (!input.goalText.trim()) pendingFollowUps.push("项目目标尚未设置，请在项目目标页补充。");
    if (bound.length > 0 && !input.pmSessionHostId) {
      pendingFollowUps.push("项目经理尚未任命；会话暂为执行成员，请在项目会话页确认岗位。");
    }
    if (failed.length > 0) pendingFollowUps.push("仍有会话未完成绑定，可继续补齐，不会重复创建项目。");
    if (materialsCount + outcomesCount === 0) {
      pendingFollowUps.push("尚未核验到项目资料或成果，可在项目资料页补充或等待真实交付。");
    }
    const discovered = input.draft.evidence.materials.length + input.draft.evidence.outcomes.length;
    if (discovered > 0) {
      pendingFollowUps.push(`归纳时发现 ${discovered} 项已有资料或成果记录，未自动关联到新项目，请到项目资料页确认。`);
    }
    if (failed.length > 0) {
      const names = failed.slice(0, 3).map((f) => `${f.title || f.hostSessionId}（${f.error?.code ?? "SESSION_BIND_FAILED"}）`).join("、");
      warnings.push(`有 ${failed.length} 个会话未能绑定：${names}${failed.length > 3 ? " 等" : ""}。`);
    }
    const status: IntakeCommitResult["status"] = failed.length > 0 ? "partial" : "completed";
    return {
      clientRequestId: input.clientRequestId,
      status,
      project: { id: input.projectId, key, name },
      sessions: input.bindings,
      sessionCount: bound.length,
      failedSessionCount: failed.length,
      materialsCount,
      outcomesCount,
      artifactCount: artifacts.length,
      snapshotsCount,
      artifacts: artifacts.slice(0, 12),
      warnings: [...new Set(warnings)],
      pendingFollowUps,
      stages: makeStages(
        status === "partial" ? "partial" : "completed",
        `已绑定 ${bound.length} 个会话${failed.length ? `，${failed.length} 个未完成` : ""}`,
      ),
    };
  }

  /** Compare a retried draft against the checkpoint's normalized fields (confirmPmHandover is a one-way whitelist). */
  private draftConflicts(
    checkpoint: StoredCommitCheckpoint,
    draftInput: {
      readonly name: string;
      readonly goalText: string;
      readonly sessions: readonly IntakeDraftSession[];
      readonly pmSessionHostId: string | null;
    },
  ): boolean {
    if (checkpoint.projectName !== draftInput.name) return true;
    if ((checkpoint.goalText ?? "") !== draftInput.goalText) return true;
    if ((checkpoint.pmSessionHostId ?? null) !== draftInput.pmSessionHostId) return true;
    const stored = checkpoint.draft.sessions
      .filter((s) => s.selected !== false)
      .map((s) => `${s.hostSessionId}\u0000${s.botId}`)
      .sort();
    const incoming = draftInput.sessions
      .map((s) => `${s.hostSessionId}\u0000${s.botId}`)
      .sort();
    if (stored.length !== incoming.length) return true;
    return stored.some((value, idx) => value !== incoming[idx]);
  }

  async commit(body: Record<string, unknown>): Promise<IntakeCommitResult> {
    const clientRequestId = cleanClientRequestId(body.clientRequestId);
    return withRequestLock(clientRequestId, async () => {
      const record = this.readRecord(clientRequestId);
      if (!record?.analysis) {
        throw new ProjectIntakeError("ANALYSIS_REQUIRED", "请先完成项目归纳草案，再确认创建。", 409);
      }
      const analysis = record.analysis;
      const allowedBots = new Map(extractBots(this.engine).map((b) => [b.botId, b]));
      let checkpoint = record.commit ?? null;
      let validatedDraft: ReturnType<ProjectIntakeService["validateDraftInput"]> | null = null;
      if (body.draft !== undefined && body.draft !== null) {
        const draftInput = this.validateDraftInput(body.draft, analysis, allowedBots);
        if (checkpoint) {
          if (this.draftConflicts(checkpoint, draftInput)) {
            throw new ProjectIntakeError(
              "CLIENT_REQUEST_DRAFT_CONFLICT",
              "这个请求编号已经用于另一份草案，请重新开始一次归纳后再提交。",
              409,
            );
          }
          // confirmPmHandover is a monotonic whitelist: it may be confirmed on retry, never silently ignored.
          if (draftInput.confirmPmHandover && !checkpoint.confirmPmHandover) {
            checkpoint = { ...checkpoint, confirmPmHandover: true };
          }
        } else {
          validatedDraft = draftInput;
        }
      } else if (body.confirmPmHandover === true && checkpoint && !checkpoint.confirmPmHandover) {
        checkpoint = { ...checkpoint, confirmPmHandover: true };
      }
      if (record.status === "completed" && record.result) return record.result;
      const follow = this.followService();
      if (!checkpoint) {
        const draftInput = validatedDraft ?? this.validateDraftInput(body.draft, analysis, allowedBots);
        const deterministicKey = onboardingProjectKey(clientRequestId);
        let created = this.findProjectByKey(deterministicKey);
        if (!created) {
          // Durable create intent BEFORE the project transaction: if the checkpoint save or process
          // dies after the project commits, the same clientRequestId finds the project by key.
          this.saveRecord({
            version: 1,
            clientRequestId,
            status: "creating",
            selectionKey: record.selectionKey,
            analysis,
            intent: {
              projectKey: deterministicKey,
              projectName: draftInput.name,
              goalText: draftInput.goalText,
              selectedSessionIds: draftInput.sessions.map((s) => s.hostSessionId),
              sessionBots: Object.fromEntries(draftInput.sessions.map((s) => [s.hostSessionId, s.botId])),
              pmSessionHostId: draftInput.pmSessionHostId,
              confirmPmHandover: draftInput.confirmPmHandover,
            },
            updatedAt: this.now(),
          });
          let createError: unknown = null;
          try {
            const project = await this.followService(deterministicKey).createProject({
              name: draftInput.name,
              ...(draftInput.goalText ? { goal: draftInput.goalText } : {}),
            });
            const id = nonEmpty(project?.id) || nonEmpty((project as { readonly projectId?: unknown } | null)?.projectId);
            if (id) {
              created = {
                id,
                key: nonEmpty((project as { readonly key?: unknown } | null)?.key) || deterministicKey,
                name: nonEmpty((project as { readonly name?: unknown } | null)?.name) || draftInput.name,
              };
            }
          } catch (error) {
            createError = error;
          }
          if (!created) {
            // A post-commit detail read/flush failure must not report the committed project as absent.
            created = this.findProjectByKey(deterministicKey);
          }
          if (!created) {
            const message = sanitizeFirstRunPublicMessage(createError, projectIntakeErrorFallback("PROJECT_CREATE_FAILED"));
            throw new ProjectIntakeError("PROJECT_CREATE_FAILED", message, 409);
          }
        }
        const projectId = created.id;
        const projectKey = created.key || deterministicKey;
        const projectName = created.name || draftInput.name;
        const draft: IntakeDraft = {
          ...analysis.draft,
          name: draftInput.name,
          goalText: draftInput.goalText,
          selectedSessionIds: draftInput.sessions.map((s) => s.hostSessionId),
          sessions: analysis.draft.sessions.map((s) => {
            const chosen = draftInput.sessions.find((x) => x.hostSessionId === s.hostSessionId);
            return chosen ? { ...chosen, selected: true } : { ...s, selected: false };
          }),
        };
        checkpoint = {
          projectId,
          projectKey,
          projectName,
          goalText: draftInput.goalText,
          draft,
          bindings: [],
          pmSessionHostId: draftInput.pmSessionHostId,
          confirmPmHandover: draftInput.confirmPmHandover,
        };
        this.saveRecord({
          version: 1,
          clientRequestId,
          status: "partial",
          selectionKey: record.selectionKey,
          analysis,
          commit: checkpoint,
          updatedAt: this.now(),
        });
      }
      const selectedSessions = checkpoint.draft.sessions.filter((s) => s.selected !== false);
      const bindings: IntakeSessionBinding[] = [...checkpoint.bindings];
      const boundIds = new Set(bindings.filter((b) => b.status === "bound").map((b) => b.hostSessionId));
      const replaceBinding = (next: IntakeSessionBinding): void => {
        const idx = bindings.findIndex((b) => b.hostSessionId === next.hostSessionId);
        if (idx >= 0) bindings[idx] = next; else bindings.push(next);
      };
      for (const session of selectedSessions) {
        if (boundIds.has(session.hostSessionId)) continue;
        const bot = allowedBots.get(session.botId);
        if (!bot) {
          replaceBinding({
            hostSessionId: session.hostSessionId,
            title: session.title,
            status: "failed",
            botId: session.botId,
            botName: session.botName,
            error: { code: "BOT_NOT_ALLOWED", message: "负责伙伴当前不可用或未挂载职能。" },
          });
          continue;
        }
        try {
          const existing = this.engine.getSessionByHostId("dsh", session.hostSessionId);
          if (!existing || !existing.ok) {
            throw Object.assign(new Error("会话记录暂不可用"), { code: "SESSION_RECORD_UNAVAILABLE" });
          }
          let sessionUid = existing.data?.sessionUid ?? "";
          if (existing.data?.projectId && existing.data.projectId !== checkpoint.projectId) {
            throw Object.assign(new Error("该会话已归属其他项目"), { code: "SESSION_ALREADY_ASSIGNED" });
          }
          if (!existing.data) {
            // The host runtime passes the full engine; upsertSession is the formal engine writer for a session row.
            const engineWithUpsert = this.engine as EngineForPanel & Pick<SuperfishEngine, "upsertSession">;
            if (typeof engineWithUpsert.upsertSession !== "function") {
              throw Object.assign(new Error("会话记录服务暂不可用"), { code: "SESSION_RECORD_UNAVAILABLE" });
            }
            const upserted = engineWithUpsert.upsertSession({
              host: "dsh",
              sessionId: session.hostSessionId,
              title: session.title || GUIDE_SESSION_TITLE,
              cwd: session.cwd || null,
              status: "idle",
              skipAutoMatch: true,
            });
            if (!upserted || !upserted.ok) {
              throw Object.assign(new Error(upserted?.message || "会话记录写入失败"), { code: upserted?.code || "SESSION_RECORD_FAILED" });
            }
            sessionUid = upserted.data.sessionUid;
          }
          const isPm = checkpoint.pmSessionHostId === session.hostSessionId;
          await follow.bindProjectSessions(checkpoint.projectId, {
            hostSessionIds: [session.hostSessionId],
            botId: bot.botId,
            ...(isPm ? { role: "pm", ...(checkpoint.confirmPmHandover ? { confirmPmHandover: true } : {}) } : {}),
          });
          const after = new N1OutcomeStore(this.controlDb).bindings(checkpoint.projectId)
            .find((b) => b.hostSessionId === session.hostSessionId);
          boundIds.add(session.hostSessionId);
          replaceBinding({
            hostSessionId: session.hostSessionId,
            title: session.title,
            status: "bound",
            sessionUid: after?.sessionUid || sessionUid,
            botId: bot.botId,
            botName: bot.name,
            role: after?.roleKey ?? (isPm ? "pm" : "worker"),
          });
        } catch (error) {
          const raw = error as { code?: unknown; message?: unknown };
          const code = typeof raw?.code === "string" && /^[A-Z0-9_]{2,60}$/.test(raw.code) ? raw.code : "SESSION_BIND_FAILED";
          const message = sanitizeFirstRunPublicMessage(raw?.message, "会话绑定未完成，可继续补齐，不会重复创建项目。");
          replaceBinding({
            hostSessionId: session.hostSessionId,
            title: session.title,
            status: "failed",
            botId: bot.botId,
            botName: bot.name,
            error: { code, message },
          });
        }
        checkpoint = { ...checkpoint, bindings: [...bindings] };
        this.saveRecord({
          version: 1,
          clientRequestId,
          status: "partial",
          selectionKey: record.selectionKey,
          analysis,
          commit: checkpoint,
          updatedAt: this.now(),
        });
      }
      const result = await this.computeResult({
        clientRequestId,
        projectId: checkpoint.projectId,
        projectKey: checkpoint.projectKey,
        projectName: checkpoint.projectName,
        goalText: checkpoint.goalText,
        draft: checkpoint.draft,
        bindings,
        pmSessionHostId: checkpoint.pmSessionHostId,
        analysisWarnings: analysis.warnings,
      });
      const finalRecord: StoredRecord = {
        version: 1,
        clientRequestId,
        status: result.status === "completed" ? "completed" : "partial",
        selectionKey: record.selectionKey,
        analysis,
        commit: { ...checkpoint, bindings: [...bindings] },
        result,
        updatedAt: this.now(),
      };
      this.saveRecord(finalRecord);
      this.setProgress(
        result.status === "completed"
          ? `项目已创建：${result.project.name}（${result.sessionCount} 个会话）。`
          : `项目已创建：${result.project.name}，${result.failedSessionCount} 个会话待补齐。`,
      );
      return result;
    });
  }

  /** Exposed for tests/callers that want a fresh request id. */
  static newRequestId(): string {
    return `intake-${randomUUID()}`;
  }
}
