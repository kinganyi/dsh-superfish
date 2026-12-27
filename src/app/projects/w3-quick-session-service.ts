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
import { W3RequestError } from './w3-artifact-review-service.ts';

export interface W3QuickSessionDeps {
  /** Minimal structural view of the engine (only the two methods used here). */
  engine: {
    createProject(input: { name: string; type: 'mixed' }, actorId: string, options?: CallAttributionOptions): { ok: boolean; data?: { projectId?: string; key?: string; name?: string }; code?: string; message?: string; effects?: unknown[] };
    saveProjectGoal(projectId: string, title: string, content: string, actorId: string, options?: CallAttributionOptions): { ok: boolean; message?: string };
  };
  dispatcher?: Pick<SteeringDispatcher, 'provisionProjectRole'>;
  attribution?: CallAttributionOptions;
}

export interface W3QuickSessionInput {
  title?: unknown;
  botId?: unknown;
  role?: unknown;
  streamId?: unknown;
  cwd?: unknown;
  initialPrompt?: unknown;
}

export interface W3QuickSessionInfo {
  sessionUid: string;
  hostSessionId: string;
  title: string;
  role: 'pm' | 'leader' | 'worker';
  streamId: string | null;
  membershipId: string;
  presetId: string | null;
}

function field(v: unknown): string { return typeof v === 'string' ? v.trim() : ''; }

function validateInput(input: W3QuickSessionInput): { title: string; botId: string; role: 'pm' | 'leader' | 'worker'; streamId: string | null; cwd: string | null; initialPrompt: string | null } {
  const tc = normalizeSessionTitle(input.title);
  if (!tc.ok) throw new W3RequestError(tc.code, tc.message, 400);
  const botId = field(input.botId);
  if (!botId) throw new W3RequestError('BOT_REQUIRED', '请选择承接这次会话的伙伴 BOT', 400);
  const role = field(input.role);
  if (role !== 'pm' && role !== 'leader' && role !== 'worker') throw new W3RequestError('INVALID_ROLE', '岗位只能是项目经理、工作线负责人或执行成员', 400);
  const streamId = field(input.streamId) || null;
  if (role === 'leader' && !streamId) throw new W3RequestError('STREAM_REQUIRED', '工作线负责人必须选择所属工作线', 400);
  const cwd = field(input.cwd) || null;
  const initialPrompt = typeof input.initialPrompt === 'string' && input.initialPrompt.trim() ? input.initialPrompt.trim() : null;
  return { title: tc.title, botId, role, streamId: role === 'pm' ? null : streamId, cwd, initialPrompt };
}

export async function quickCreateSession(deps: W3QuickSessionDeps, projectId: string, input: W3QuickSessionInput): Promise<W3QuickSessionInfo> {
  if (!deps.dispatcher || typeof deps.dispatcher.provisionProjectRole !== 'function') {
    throw new W3RequestError('DISPATCHER_UNAVAILABLE', '会话编排器尚未就绪，暂时不能新建会话', 503);
  }
  const v = validateInput(input);
  const result = await deps.dispatcher.provisionProjectRole({
    projectKey: projectId, botId: v.botId, role: v.role, streamId: v.streamId, sessionTitle: v.title,
    ...(v.cwd ? { cwd: v.cwd } : {}), ...(v.initialPrompt ? { initialPrompt: v.initialPrompt } : {}),
    actorId: 'owner', actorKind: 'human', ...(deps.attribution?.attribution ? { attribution: deps.attribution.attribution } : {}),
  });
  if (!result.ok) throw new W3RequestError(result.code || 'SESSION_CREATE_FAILED', result.message || '未能创建项目会话', 409);
  return {
    sessionUid: result.sessionUid, hostSessionId: result.hostSessionId, title: result.title,
    role: v.role, streamId: v.role === 'pm' ? null : v.streamId, membershipId: result.membershipId,
    presetId: result.presetId ?? null,
  };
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
  const name = field(input.name).slice(0, 200);
  if (!name) throw new W3RequestError('INVALID_PROJECT_NAME', '请填写项目名称', 400);
  const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
  // Validate the session fields before creating anything so a typo never creates a project.
  const precheck = { title: validateInput(input) };
  const created = deps.engine.createProject({ name, type: 'mixed' }, 'owner', deps.attribution);
  if (!created.ok || !created.data?.projectId) throw new W3RequestError(created.code || 'PROJECT_CREATE_FAILED', created.message || '项目没有创建成功', 409);
  const projectId = String(created.data.projectId);
  if (goal) {
    try { deps.engine.saveProjectGoal(projectId, `${name} · 项目目标`, goal, 'owner', deps.attribution); } catch { /* goal is optional */ }
  }
  try {
    const session = await quickCreateSession(deps, projectId, { ...input, title: precheck.title.title });
    return { project: { id: projectId, name }, session, sessionError: null };
  } catch (error) {
    const code = error instanceof W3RequestError ? error.code : 'SESSION_CREATE_FAILED';
    const message = error instanceof Error ? error.message : '未能创建项目会话';
    return { project: { id: projectId, name }, session: null, sessionError: { code, message } };
  }
}
