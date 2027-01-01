import type { RouteContext } from '../route-helpers.ts';
import type { PanelRouteDeps } from '../route-helpers.ts';
import { createWave2DeliverySnapshotHandler } from '../adapters/wave2-production-ports.ts';
import { extractHostSessionId, readArchivedSessionSet } from '../../app/host-session-identity.ts';
import { listNormalizedLlmCatalog } from '../../app/llm-runtime-helper.ts';
import { ProjectConversationService } from '../../app/projects/project-conversation-service.ts';
import { N1ProjectFollowService, N1RequestError, type N1FollowPorts, type N1TurnEnd } from '../../app/projects/n1-project-follow-service.ts';
import { N1ExecutionBridge, type N1ExecutionBridgePorts, type TrustedExecutionEvent } from '../../app/orchestration/n1-execution-bridge.ts';
import { N1OutcomeStore } from '../../storage/n1-outcome-store.ts';
import type { N1AskPushInput, N1OutcomeCreateInput, N1ProjectSettings, N1SessionBindInput } from '../../shared/stage-n1-contracts.ts';
import { handleW3ProjectRoutes } from './w3-project-routes.ts';

type Obj = Record<string, unknown>;
function obj(value: unknown): Obj { return value && typeof value === 'object' ? value as Obj : {}; }
function rpcId(data: Obj) { return obj(data.source).rpcId; }

/** Observe consumption, not session-wide activity or the inbox acknowledgement. Install before prompt(). */
function hostPrompt(deps: PanelRouteDeps): N1FollowPorts['prompt'] {
  return async ({ hostSessionId, text, requestId }) => {
    let consumed = false;
    let off: (() => void) | undefined;
    try {
      off = deps.ctx.on?.('session/event', (session, raw) => {
        const event = obj(raw);
        if (event.type === 'user/message' && extractHostSessionId(session) === hostSessionId && rpcId(obj(event.data)) === requestId) {
          consumed = true;
        }
      }, { global: true });
    } catch { /* With no observer an admitted prompt stays unconfirmed. */ }
    try {
      const conversation = new ProjectConversationService({
        // This adapter can prompt existing sessions only; it cannot create a seat or a session.
        async listBoundSessions({ projectKey }) {
          return new N1OutcomeStore(deps.controlDb!).bindings(projectKey).map(s => ({ ...s, host: 'dsh' }));
        },
        async provision() { throw new Error('本入口仅支持绑定已有会话'); },
        async prompt(input) {
          const result = await deps.steeringDispatcher?.promptSession({ ...input, requestId, mode: 'queue' });
          return { accepted: result?.ok === true && result.requestId === requestId && result.hostSessionId === hostSessionId, requestId };
        },
        async isDeliveryStarted() { return consumed; },
      });
      return await conversation.promptAndConfirmRunning({ hostSessionId, text, timeoutMs: off ? 1500 : 0, pollIntervalMs: 50 });
    } finally { off?.(); }
  };
}

/** Host wiring only. HTTP request bodies can neither override an adapter nor submit execution evidence. */
export type N1RouteDeps = PanelRouteDeps & { readonly n1Execution?: N1ExecutionBridgePorts };
function followService(deps: N1RouteDeps, actor?: N1FollowPorts['actor']) {
  if (!deps.controlDb) throw new N1RequestError('项目数据暂未就绪，请稍后重试', 'CONTROL_UNAVAILABLE', 503);
  const prompt = hostPrompt(deps);
  // Wave 2 W1-B: after an acceptance commits, capture the delivery's immutable snapshot.
  // The handler catches and logs its own errors; it is never awaited inside a SQLite transaction.
  const onDeliveryAccepted = deps.dataDir
    ? createWave2DeliverySnapshotHandler({ controlDb: deps.controlDb, dataDir: deps.dataDir, logger: deps.ctx?.logger })
    : undefined;
  // The W1-C link tables are applied by the integrator. Until then, preserve the
  // v2 N1 path; once present, every new commission is frozen into a K1 step.
  const bridge = new N1ExecutionBridge(deps.controlDb, {
    async dsh(input) {
      if (!input.plan.hostSessionId) return { status: 'failed' as const, confirmed: false, message: '原生会话不存在，未投递' };
      const result = await prompt({ hostSessionId: input.plan.hostSessionId, text: input.text, requestId: input.requestId });
      return { status: result.status, confirmed: result.confirmed, message: result.message };
    },
    ...deps.n1Execution,
  });
  const executionBridge = bridge.ready ? bridge : undefined;
  return new N1ProjectFollowService({ controlDb: deps.controlDb, actor, engine: deps.engine,
    flush: effects => deps.outbox.flush(effects), prompt, executionBridge, dshAvailable: !!deps.steeringDispatcher,
    archived: readArchivedSessionSet(deps.getWorkspaceRegistry?.()),
    ...(onDeliveryAccepted ? { onDeliveryAccepted } : {}),
    async models() {
      const { providers, defaultSelection } = await listNormalizedLlmCatalog({ llm: deps.llm ?? null, agentDefaultModel: deps.agentDefaultModel ?? null });
      const refs = providers.flatMap(p => p.models.map(m => m.ref));
      if (defaultSelection) refs.unshift(`${defaultSelection.provider}/${defaultSelection.model}`);
      return [...new Set(refs)];
    },
  });
}

/** Integrator supplies the existing runtime tick and trusted ACP/Avatar callback channels. */
export function createN1ExecutionObserver(deps: N1RouteDeps) {
  return {
    onExecutionEvent: (event: TrustedExecutionEvent) => followService(deps).handleExecutionEvent(event),
    collectDue: (limit?: number) => followService(deps).collectDueExecutions(limit),
  };
}

const RESOURCE_STATES = ['active', 'pending', 'archived', 'ignored'] as const;
function resourceOptions(sp: URLSearchParams): { includeArchived?: boolean; state?: string } {
  const state = (sp.get('state') ?? '').trim();
  if (state && !(RESOURCE_STATES as readonly string[]).includes(state)) {
    throw new N1RequestError('请选择有效的资料状态', 'INVALID_RESOURCE_STATE', 400);
  }
  const flag = (sp.get('includeArchived') ?? '').toLowerCase();
  return { ...(state ? { state } : {}), ...(['1', 'true', 'yes'].includes(flag) ? { includeArchived: true } : {}) };
}
type Route = (service: N1ProjectFollowService, id: string, uid: string, body: Obj, sp: URLSearchParams) => unknown;
const routes: Record<string, Route> = {
  'GET /n1/projects': s => s.listProjects(),
  'POST /n1/projects': (s, _id, _uid, b) => s.createProject({
    name: b.name as string,
    ...(b.goal !== undefined ? { goal: b.goal as string } : {}),
    ...(b.rootPath !== undefined ? { rootPath: b.rootPath as string | null } : {}),
  }),
  'GET /n1/projects/:id': (s, id) => s.getProject(id),
  'PATCH /n1/projects/:id': (s, id, _, b) => s.renameProject(id, b.name as string),
  'POST /n1/projects/:id/archive': (s, id, _, b) => s.archiveProject(id, b.archived as boolean),
  'DELETE /n1/projects/:id': (s, id) => s.deleteProject(id),
  'PUT /n1/projects/:id/goal': (s, id, _, b) => s.saveProjectGoal(id, b.content as string),
  'GET /n1/projects/:id/resources': (s, id, _uid, _body, sp) => s.listProjectResources(id, resourceOptions(sp)),
  'GET /n1/executor-catalog': s => s.getExecutorCatalog(),
  'GET /n1/bots/options': s => s.listBots(),
  'GET /n1/projects/:id/sessions': (s, id) => s.listProjectSessions(id),
  'GET /n1/projects/:id/session-candidates': (s, id) => s.listCandidateSessions(id),
  'POST /n1/projects/:id/sessions': (s, id, _, b) => s.bindProjectSessions(id, b as unknown as N1SessionBindInput),
  'PATCH /n1/projects/:id/sessions/:uid': (s, id, uid, b) => s.updateProjectSession(id, uid, b),
  'DELETE /n1/projects/:id/sessions/:uid': (s, id, uid) => s.unbindProjectSession(id, uid),
  'GET /n1/projects/:id/settings': (s, id) => s.getProjectSettings(id),
  'PUT /n1/projects/:id/settings': (s, id, _, b) => s.saveProjectSettings(id, b as unknown as N1ProjectSettings),
  'GET /n1/projects/:id/outcomes': (s, id) => s.listOutcomes(id),
  'POST /n1/projects/:id/outcomes': (s, id, _, b) => s.createOutcome(id, b as unknown as N1OutcomeCreateInput),
  'PATCH /n1/outcomes/:id': (s, id, _, b) => s.updateOutcomeRequirement(id, b as unknown as N1OutcomeCreateInput),
  'POST /n1/outcomes/:id/ask': (s, id, _, b) => s.pushOutcomeAsk(id, b as unknown as N1AskPushInput),
  'POST /n1/outcomes/:id/accept': (s, id, _, b) => s.acceptOutcomeVersion(id, b.versionId as string),
  'POST /n1/outcomes/:id/intake': (s, id, _, b) => s.intakeOutcomeVersion(id, b as Parameters<typeof s.intakeOutcomeVersion>[1]),
  'POST /n1/outcomes/:id/organize': (s, id, _, b) => s.organizeOutcomeGroups(id, b as Parameters<typeof s.organizeOutcomeGroups>[1]),
};

export async function handleN1ProjectRoutes(rctx: RouteContext): Promise<boolean> {
  // W3 项目跟进深化路由（成果 8+2 预览 / 版内批注 / 一步建会话）随本 handler 一并转交，
  // 无需 PM 再改共享 panel-routes.ts；未匹配会立即返回 false，不影响既有 N1 路由。
  if (await handleW3ProjectRoutes(rctx)) return true;
  const { method, subpath, deps } = rctx;
  if (!subpath.startsWith('/n1/')) return false;
  const parts = subpath.split('/');
  const path = [...parts];
  if ((parts[2] === 'projects' || parts[2] === 'outcomes') && parts[3]) {
    path[3] = ':id';
    if (parts[4] === 'sessions' && parts[5]) path[5] = ':uid';
  }
  const key = `${method} ${path.join('/')}`;
  const handler = routes[key];
  if (!handler) return false;
  // The same owner boundary also protects reads of actual goal text, files and conversation details.
  if (!rctx.requireOwner()) {
    if (method !== 'GET' && deps.controlDb) new N1OutcomeStore(deps.controlDb).audit(key, '', false, true);
    return true;
  }
  try {
    const id = decodeURIComponent(parts[3] ?? '');
    const uid = decodeURIComponent(parts[5] ?? '');
    let body: Obj = {};
    if (method !== 'GET' && method !== 'DELETE') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      body = parsed.body;
    }
    const actor = rctx.panelAttribution(rctx.isOwner, 'owner', key === 'DELETE /n1/projects/:id' ? 'human_gate:project.delete' : undefined);
    const result = await handler(followService(deps, actor), id, uid, body, rctx.sp);
    rctx.sendJson(200, true, result, null);
  } catch (error) {
    if (!(error instanceof N1RequestError)) console.error('[n1-project-route-error]', key, error);
    const failure = error instanceof N1RequestError ? error : error instanceof URIError ? new N1RequestError('路径参数格式不正确')
      : error instanceof Error && /UNIQUE constraint failed/.test(error.message)
        ? new N1RequestError('该伙伴已占用相同岗位，请换一个伙伴或先解绑', 'ROLE_SLOT_CONFLICT', 409)
        : new N1RequestError('项目操作未完成，请稍后重试', 'N1_OPERATION_FAILED', 500);
    rctx.sendJson(failure.status, false, null, { code: failure.code, message: failure.message });
  }
  return true;
}

interface TurnCapture {
  requestIds: Set<string>;
  text: string;
  calls: Map<string, { path: string; description?: string }[]>;
  presented: { path: string; description?: string }[];
}
function rememberPresent(turn: TurnCapture, call: Obj) {
  const id = call.callId ?? call.toolCallId ?? call.id;
  if ((call.name ?? call.toolName) !== 'present' || typeof id !== 'string') return;
  let args = call.arguments ?? call.args ?? call.input;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return; }
  }
  const files = obj(args).files;
  if (Array.isArray(files)) turn.calls.set(id, files.slice(0, 4).map(obj).flatMap(f => typeof f.path === 'string'
    ? [{ path: f.path, description: typeof f.description === 'string' ? f.description : undefined }] : []));
}

/** Install once with ctx.on('session/event', createN1TurnObserver(routeDeps), { global: true }).
 * Capture only turns consuming our request IDs; never scan past conversations or store unrelated tool data. */
export function createN1TurnObserver(deps: PanelRouteDeps) {
  const turns = new Map<string, TurnCapture>();
  return (session: unknown, raw: unknown): void => {
    const host = extractHostSessionId(session);
    if (!host) return;
    const { type, seq, data: rawData } = obj(raw);
    const data = obj(rawData);
    if (type === 'turn/start') turns.delete(host);
    if (type === 'user/message') {
      const id = rpcId(data);
      if (typeof id !== 'string' || !id.startsWith('n1-')) return;
      if (!turns.has(host)) turns.set(host, { requestIds: new Set(), text: '', calls: new Map(), presented: [] });
      turns.get(host)!.requestIds.add(id);
    }
    const turn = turns.get(host);
    if (!turn) return;
    const message = obj(data.message);
    if (type === 'assistant/message') {
      const content = message.content ?? data.content;
      if (typeof content === 'string') turn.text = content;
      else if (Array.isArray(content)) {
        const parts = content.map(obj);
        parts.forEach(part => rememberPresent(turn, part));
        const text = parts.filter(p => p.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n');
        if (text) turn.text = text;
      }
    } else if (type === 'tool/call') rememberPresent(turn, data);
    else if (type === 'tool/result') {
      const id = String(data.callId ?? data.toolCallId ?? message.toolCallId ?? '');
      const presented = turn.calls.get(id);
      if (presented && !data.isError && !message.isError && !data.error && data.ok !== false) turn.presented.push(...presented);
      turn.calls.delete(id);
    } else if (type === 'turn/end') {
      turns.delete(host);
      if (typeof seq !== 'number') return;
      const end: N1TurnEnd = { seq, requestIds: [...turn.requestIds], text: turn.text, presented: turn.presented };
      // Never hold up the host event bus or throw into it.
      void Promise.resolve().then(() => followService(deps).handleSessionTurnEnd(host, end))
        .catch(() => deps.ctx.logger?.warn?.('[dsh-superfish] N1 回合核对未完成'));
    }
  };
}
