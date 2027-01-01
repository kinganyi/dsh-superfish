/**
 * W3 项目跟进深化 · 一步新建并绑定干净项目会话。
 *
 * Everything goes through the formal host/engine chain:
 *  - `SteeringDispatcher.provisionProjectRole` (validates Bot + title + role/stream, spawns the
 *    native root session through the host session controller, then commits the
 *    `sf_project_memberships` row through the engine's own transaction; it never leaves a
 *    session-less membership).
 *  - A brand-new project is created by `engine.createProject` first, then the same formal
 *    provisioning path runs. If provisioning fails the project row stays but we report the
 *    partial result honestly — never pretend the session exists.
 *
 * This module never runs SQL against `sf_project_memberships`.
 */
import type { CallAttributionOptions } from '../../domain/engine.ts';
import { normalizeSessionTitle } from '../../domain/role-provisioning.ts';
import type { SteeringDispatcher } from '../steering-dispatcher.ts';
import type { LibraryService } from '../library-service.ts';
import { SessionNotesService } from '../sidebar-rail/session-notes-service.ts';
import { N1OutcomeStore } from '../../storage/n1-outcome-store.ts';
import type { SqlDatabase } from '../../storage/sqlite-engine.ts';
import { W3RequestError } from './w3-artifact-review-service.ts';

export interface W3QuickSessionDeps {
  /** Minimal structural view of the engine (only the two methods used here). */
  engine: {
    createProject(input: { name: string; type: 'mixed' }, actorId: string, options?: CallAttributionOptions): { ok: boolean; data?: { projectId?: string; key?: string; name?: string }; code?: string; message?: string; effects?: unknown[] };
    saveProjectGoal(projectId: string, title: string, content: string, actorId: string, options?: CallAttributionOptions): { ok: boolean; message?: string };
    /** Optional read-only defaults lookup. Older unit stubs may omit these; then no partner default is invented. */
    getProjectDetail?(projectId: string): { ok: boolean; data?: { project?: { defaultBotId?: string | null } | null } | null } | null;
    getSetting?(key: string): { ok: boolean; data?: Record<string, unknown> | null } | null;
  };
  dispatcher?: Pick<SteeringDispatcher, 'provisionProjectRole'>;
  attribution?: CallAttributionOptions;
  /** Formal control DB used only for this session's exec config and its shared rail note. */
  controlDb?: SqlDatabase;
  library?: LibraryService;
}

export interface W3QuickSessionInput {
  title?: unknown;
  botId?: unknown;
  role?: unknown;
  streamId?: unknown;
  cwd?: unknown;
  initialPrompt?: unknown;
  /** Optional per-session execution model; never written to a global/default model setting. */
  model?: unknown;
  /** Optional note for the agent, stored as a session-scoped shared rail note (never appended to the prompt). */
  note?: unknown;
}

export interface W3QuickSessionInfo {
  sessionUid: string;
  hostSessionId: string;
  title: string;
  role: 'pm' | 'leader' | 'worker';
  streamId: string | null;
  membershipId: string;
  presetId: string | null;
  /** Requested per-session model, or null when the session follows the default. */
  model?: string | null;
  modelSaved?: boolean | null;
  noteSaved?: boolean | null;
  initialPrompt?: 'queued' | 'delivered' | 'failed' | 'unconfirmed' | null;
  /** Post-create partial failures. The session already exists; callers must not recreate it. */
  warnings?: string[];
}

function field(v: unknown): string { return typeof v === 'string' ? v.trim() : ''; }

interface NormalizedInput {
  title: string;
  botId: string;
  role: 'pm' | 'leader' | 'worker';
  streamId: string | null;
  cwd: string | null;
  initialPrompt: string | null;
  model: string | null;
  note: string | null;
}

function validateInput(input: W3QuickSessionInput): NormalizedInput {
  const tc = normalizeSessionTitle(input.title);
  if (!tc.ok) throw new W3RequestError(tc.code, tc.message, 400);
  const botId = field(input.botId);
  const role = field(input.role);
  if (role !== 'pm' && role !== 'leader' && role !== 'worker') throw new W3RequestError('INVALID_ROLE', '岗位只能是项目经理、工作线负责人或执行成员', 400);
  const streamId = field(input.streamId) || null;
  if (role === 'leader' && !streamId) throw new W3RequestError('STREAM_REQUIRED', '工作线负责人必须选择所属工作线', 400);
  const cwd = field(input.cwd) || null;
  const initialPrompt = typeof input.initialPrompt === 'string' && input.initialPrompt.trim() ? input.initialPrompt.trim() : null;
  let model: string | null = null;
  if (input.model !== undefined && input.model !== null) {
    if (typeof input.model !== 'string') throw new W3RequestError('INVALID_MODEL', '执行模型格式不正确', 400);
    model = input.model.trim() || null;
    if (model && model.length > 256) throw new W3RequestError('INVALID_MODEL', '执行模型名称过长（最多 256 字）', 400);
    if (model && /[\u0000-\u001f\u007f]/.test(model)) throw new W3RequestError('INVALID_MODEL', '执行模型名称包含不可用字符', 400);
  }
  let note: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') throw new W3RequestError('INVALID_NOTE', '给智能体的备注格式不正确', 400);
    note = input.note.trim() || null;
    if (note && note.length > 20000) throw new W3RequestError('INVALID_NOTE', '给智能体的备注过长（最多 20000 字）', 400);
    if (note && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(note)) throw new W3RequestError('INVALID_NOTE', '给智能体的备注包含不可用字符', 400);
  }
  return { title: tc.title, botId, role, streamId: role === 'pm' ? null : streamId, cwd, initialPrompt, model, note };
}

function assertDispatcher(deps: W3QuickSessionDeps): asserts deps is W3QuickSessionDeps & { dispatcher: NonNullable<W3QuickSessionDeps['dispatcher']> } {
  if (!deps.dispatcher || typeof deps.dispatcher.provisionProjectRole !== 'function') {
    throw new W3RequestError('DISPATCHER_UNAVAILABLE', '会话编排器尚未就绪，暂时不能新建会话', 503);
  }
}

function assertPostCreateDeps(deps: W3QuickSessionDeps, input: NormalizedInput): void {
  if ((input.model || input.note) && !deps.controlDb) {
    throw new W3RequestError('CONTROL_UNAVAILABLE', '会话数据暂未就绪，暂时不能保存执行模型或智能体备注', 503);
  }
}

/**
 * Resolve the optional partner without inventing one: existing project default first, then the
 * system's existing default_bot setting. The dispatcher/engine must still validate the BOT.
 */
async function resolveBotId(deps: W3QuickSessionDeps, projectId: string | null, requested: string): Promise<string> {
  if (requested) return requested;
  if (projectId) {
    try {
      const detail = deps.engine.getProjectDetail?.(projectId);
      const candidate = detail?.ok ? detail.data?.project?.defaultBotId : null;
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    } catch { /* fall through to the system default */ }
  }
  try {
    const setting = deps.engine.getSetting?.('default_bot');
    const candidate = setting?.ok && setting.data && typeof setting.data.botId === 'string' ? setting.data.botId.trim() : '';
    if (candidate) return candidate;
  } catch { /* no default available */ }
  throw new W3RequestError('BOT_REQUIRED', '请选择承接这次会话的伙伴 BOT；未选择时需要已有默认助手', 400);
}

function safeReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : '';
  const cleaned = raw.replace(/^请求失败：/, '').trim();
  return /[\u4e00-\u9fff]/.test(cleaned)
    && !/sessionUid|owner|https?:|sqlite|SQL|UNIQUE|constraint|[\r\n]/i.test(cleaned)
    ? cleaned.slice(0, 120)
    : '服务暂时不可用';
}

async function finishCreatedSession(
  deps: W3QuickSessionDeps,
  projectId: string,
  input: NormalizedInput,
  base: W3QuickSessionInfo,
  raw: unknown,
): Promise<W3QuickSessionInfo> {
  const warnings: string[] = [];
  let modelSaved: boolean | null = null;
  let noteSaved: boolean | null = null;

  if (input.model && deps.controlDb) {
    try {
      // Per-project-session execution config only. This never calls a global model setter.
      new N1OutcomeStore(deps.controlDb).saveExecConfig(projectId, {
        sessionUid: base.sessionUid,
        locationGroup: 'default',
        deviceId: null,
        executorKind: 'dsh',
        executorModel: input.model,
        shareRule: 'confirm_each',
      });
      modelSaved = true;
    } catch (error) {
      modelSaved = false;
      warnings.push(`会话已创建，但执行模型未保存（${safeReason(error)}）。请到「项目会话」重新选择模型，不要重复创建会话。`);
    }
  }

  if (input.note && deps.controlDb) {
    try {
      // Reuse the existing session-note service. shareWithBot lets this session's agent read it;
      // syncToLibrary is off so the note does not leak into project-wide materials.
      await new SessionNotesService({ db: deps.controlDb, ...(deps.library ? { library: deps.library } : {}) }).createNote({
        sessionUid: base.sessionUid,
        title: '给智能体的备注',
        body: input.note,
        shareWithBot: true,
        syncToLibrary: false,
      });
      noteSaved = true;
    } catch (error) {
      noteSaved = false;
      warnings.push(`会话已创建，但智能体备注未保存（${safeReason(error)}）。请到该会话的便签中补记，不要重复创建会话。`);
    }
  }

  let initialPrompt: W3QuickSessionInfo['initialPrompt'] = null;
  if (input.initialPrompt) {
    const delivery = raw && typeof raw === 'object'
      ? (raw as { initialPromptDelivery?: { ok?: boolean; status?: string; code?: string; reason?: string; aborted?: boolean } }).initialPromptDelivery
      : undefined;
    if (delivery?.ok === true) {
      initialPrompt = delivery.status === 'delivered' ? 'delivered' : 'queued';
    } else if (delivery && delivery.ok === false) {
      initialPrompt = 'failed';
      const code = typeof delivery.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(delivery.code) ? `（${delivery.code}）` : '';
      warnings.push(delivery.aborted
        ? `会话已创建，但初始任务的投递结果未确认${code}（已中止，不会自动重试）。请到会话中核对是否收到，不要重复创建会话。`
        : `会话已创建，但初始任务未投递${code}。请到会话中手动发送，不要重复创建会话。`);
    } else {
      initialPrompt = 'unconfirmed';
      warnings.push('会话已创建，但未能确认初始任务是否已加入会话队列；请到会话中核对，不要重复创建会话。');
    }
  }

  return {
    ...base,
    model: input.model,
    modelSaved,
    noteSaved,
    initialPrompt,
    ...(warnings.length ? { warnings } : {}),
  };
}

export async function quickCreateSession(deps: W3QuickSessionDeps, projectId: string, input: W3QuickSessionInput): Promise<W3QuickSessionInfo> {
  assertDispatcher(deps);
  const normalized = validateInput(input);
  const v: NormalizedInput = { ...normalized, botId: await resolveBotId(deps, projectId, normalized.botId) };
  assertPostCreateDeps(deps, v);
  const result = await deps.dispatcher.provisionProjectRole({
    projectKey: projectId, botId: v.botId, role: v.role, streamId: v.streamId, sessionTitle: v.title,
    ...(v.cwd ? { cwd: v.cwd } : {}), ...(v.initialPrompt ? { initialPrompt: v.initialPrompt } : {}),
    // Quick create always spawns a fresh native session. For a worker this explicit internal
    // intent grants an independent seat instead of rebinding an existing same-BOT/same-stream
    // seat; it is decided here from the validated role and never read from request input.
    ...(v.role === 'worker' ? { seatIntent: 'new-seat' as const } : {}),
    actorId: 'owner', actorKind: 'human', ...(deps.attribution?.attribution ? { attribution: deps.attribution.attribution } : {}),
  });
  if (!result.ok) throw new W3RequestError(result.code || 'SESSION_CREATE_FAILED', result.message || '未能创建项目会话', 409);
  return finishCreatedSession(deps, projectId, v, {
    sessionUid: result.sessionUid, hostSessionId: result.hostSessionId, title: result.title,
    role: v.role, streamId: v.role === 'pm' ? null : v.streamId, membershipId: result.membershipId,
    presetId: result.presetId ?? null,
  }, result);
}

export interface W3QuickProjectResult {
  project: { id: string; name: string };
  session: W3QuickSessionInfo | null;
  /** Present only when the project was created but the session provision failed. */
  sessionError: { code: string; message: string } | null;
}

export async function quickCreateProjectWithSession(
  deps: W3QuickSessionDeps,
  input: W3QuickSessionInput & { name?: unknown; goal?: unknown },
): Promise<W3QuickProjectResult> {
  assertDispatcher(deps);
  const name = field(input.name).slice(0, 200);
  if (!name) throw new W3RequestError('INVALID_PROJECT_NAME', '请填写项目名称', 400);
  const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
  // Validate every session field and resolve the optional partner BEFORE creating anything so an
  // invalid input or a missing default never leaves a project without a session.
  const normalized = validateInput(input);
  const precheck: NormalizedInput = { ...normalized, botId: await resolveBotId(deps, null, normalized.botId) };
  assertPostCreateDeps(deps, precheck);
  const created = deps.engine.createProject({ name, type: 'mixed' }, 'owner', deps.attribution);
  if (!created.ok || !created.data?.projectId) throw new W3RequestError(created.code || 'PROJECT_CREATE_FAILED', created.message || '项目没有创建成功', 409);
  const projectId = String(created.data.projectId);
  if (goal) {
    try { deps.engine.saveProjectGoal(projectId, `${name} · 项目目标`, goal, 'owner', deps.attribution); } catch { /* goal is optional */ }
  }
  try {
    const session = await quickCreateSession(deps, projectId, { ...input, title: precheck.title, botId: precheck.botId });
    return { project: { id: projectId, name }, session, sessionError: null };
  } catch (error) {
    const code = error instanceof W3RequestError ? error.code : 'SESSION_CREATE_FAILED';
    const message = error instanceof Error ? error.message : '未能创建项目会话';
    return { project: { id: projectId, name }, session: null, sessionError: { code, message } };
  }
}
