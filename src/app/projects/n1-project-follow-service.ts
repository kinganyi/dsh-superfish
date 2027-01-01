import { randomUUID } from 'node:crypto';
import type { CallAttributionOptions, EngineForPanel } from '../../domain/engine.ts';
import { validateAttributionEnvelope } from '../../domain/governance-kernel.ts';
import { nowIso } from '../../domain/ids.ts';
import { normalizeSessionTitle, truncateUtf8ToBytes } from '../../domain/role-provisioning.ts';
import { readCorpusTextSafe, redactMetaString } from '../../domain/redact.ts';
import type { DomainResult, Effect } from '../../domain/types.ts';
import type {
  N1AskPushInput, N1DeliverableKind, N1DeviceGroup, N1ExecutorKind, N1ExecutorOption, N1OutcomeCreateInput,
  N1OutcomeItem, N1OutcomeVersion, N1ProjectDetail, N1ProjectSettings, N1PushPerSession, N1PushReceipt,
  N1SessionBinding, N1SessionBindingPatch, N1SessionBindInput, StageN1ProjectApiClient,
} from '../../shared/stage-n1-contracts.ts';
import { N1OutcomeStore, type N1DispatchTarget, type N1EventInput, type N1TurnSource } from '../../storage/n1-outcome-store.ts';
import type { SqlDatabase } from '../../storage/sqlite-engine.ts';
import type { PromptAndConfirmRunningResult } from './project-conversation-service.ts';
import { ProjectOutcomesService } from './project-outcomes-service.ts';
import type { ExecutionCursor, N1ExecutionBridge, TrustedExecutionEvent } from '../orchestration/n1-execution-bridge.ts';

type Intake = Parameters<StageN1ProjectApiClient['intakeOutcomeVersion']>[1];
type ProjectEngine = Pick<EngineForPanel, 'createProject' | 'updateProject' | 'deleteProject' | 'saveProjectGoal' | 'readDocContent'
  | 'claimSessionToProject' | 'unclaimSessionFromProject' | 'switchSessionBot' | 'getProjectDetail'
  | 'listProjectMemberships' | 'provisionProjectRole'>;
export interface N1TurnEnd {
  seq: number;
  /** IDs consumed in this turn only. The host adapter supplies these even for silent turns. */
  requestIds?: readonly string[];
  text?: string;
  presented?: readonly { path: string; description?: string }[];
}
export interface N1FollowPorts {
  controlDb: SqlDatabase;
  engine: ProjectEngine;
  actor?: CallAttributionOptions;
  flush?: (effects: readonly Effect[]) => Promise<unknown>;
  prompt: (input: { hostSessionId: string; text: string; requestId: string }) => Promise<PromptAndConfirmRunningResult>;
  readTurn?: (hostSessionId: string) => Promise<N1TurnEnd | null>;
  models?: () => Promise<string[]>;
  dshAvailable?: boolean;
  archived?: ReadonlySet<string>;
  /** Optional W1-C bridge. When absent, legacy DSH prompt behavior is retained. */
  executionBridge?: N1ExecutionBridge;
  /**
   * R-08：ACP 启动配置是否已由宿主确认注入（非空 command）。
   * 未提供或抛错一律按「未确认」保守处理，避免非 dsh 执行器冒充可投递。
   */
  acpConfigured?: boolean | (() => boolean);
  /**
   * Wave 2 W1-B: optional post-commit hook fired after `acceptOutcomeVersion` commits.
   * Fire-and-forget: sync throws and rejected promises are swallowed and never fail the accept.
   */
  onDeliveryAccepted?: (input: { projectId: string; outcomeId: string; deliveryId: string; versionId?: string }) => void | Promise<unknown>;
}
export class N1RequestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = 'INVALID_INPUT', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new N1RequestError(message);
}
function text(value: unknown, max = 100_000): string {
  check(typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0'), '请填写有效内容，长度不能超过限制');
  return value.trim();
}
function ids(value: unknown): string[] {
  check(Array.isArray(value) && value.length <= 100, '请选择有效的会话列表，一次最多 100 个');
  return [...new Set(value.map(v => text(v, 512)))];
}
function domain<T>(result: DomainResult<T>, effects: Effect[] = []): T {
  if (!result.ok) {
    const denied = ['POLICY_DENIED', 'HUMAN_GATE_REQUIRED', 'HUMAN_GATE_VIOLATION'].includes(result.code);
    throw new N1RequestError(denied ? '当前操作未获授权' : '项目操作未完成，请确认项目状态和关联记录',
      result.code, denied ? 403 : result.code.endsWith('NOT_FOUND') ? 404 : 409);
  }
  effects.push(...result.effects);
  return result.data;
}
function validateRequirement(input: N1OutcomeCreateInput): N1OutcomeCreateInput {
  return { name: text(input.name, 200), spec: text(input.spec), teamSessionUids: ids(input.teamSessionUids) };
}
function validateMedia(kind: N1DeliverableKind, uri: string) {
  check(['text','image','audio','video','file','link'].includes(kind), '不支持这种交付类型');
  if (kind === 'text') return;
  check(!/[\r\n]/.test(uri), '请提供有效路径或网址');
  if (/^https?:\/\//i.test(uri)) {
    const link = URL.canParse(uri) ? new URL(uri) : null;
    check(link && !link.username && !link.password, '请输入不带账户信息的有效网址');
  } else {
    check(kind !== 'link' && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(uri), '请提供文件绝对路径或有效网址');
  }
}
function fileKind(uri: string): N1DeliverableKind {
  const path = uri.split(/[?#]/)[0]!;
  if (/\.(png|jpe?g|webp|gif|avif)$/i.test(path)) return 'image';
  if (/\.(mp4|mov|webm|m4v)$/i.test(path)) return 'video';
  if (/\.(aac|mp3|wav|m4a|ogg|flac)$/i.test(path)) return 'audio';
  return /^https?:/i.test(uri) ? 'link' : 'file';
}
function summarize(perSession: N1PushPerSession[]): N1PushReceipt {
  const count = (s: N1PushPerSession['status']) => perSession.filter(r => r.status === s).length;
  const confirmedRunningCount = count('running');
  const queuedUnconfirmedCount = count('queued_unconfirmed');
  const failedCount = count('failed');
  const summary = [confirmedRunningCount && `${confirmedRunningCount} 个已开跑`,
    queuedUnconfirmedCount && `${queuedUnconfirmedCount} 个已入队，暂未确认开跑`, failedCount && `${failedCount} 个投递失败`];
  return { requestedCount: perSession.length, confirmedRunningCount, queuedUnconfirmedCount, failedCount, perSession,
    honestSummary: `共选 ${perSession.length} 个会话：${summary.filter(Boolean).join('，')}` };
}
function groupLabel(index: number): string {
  let label = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return `方案 ${label}`;
}

export interface N1DeliveryReadinessInput {
  readonly local: boolean;
  readonly executorKind: N1ExecutorKind;
  readonly dshAvailable?: boolean;
  readonly bridgeSupports?: (route: 'dsh' | 'acp' | 'avatar') => boolean;
  /** ACP 启动配置已确认可用；undefined/false 一律按未确认处理（保守）。 */
  readonly acpConfigured?: boolean;
}

export interface N1DeliveryReadiness {
  readonly deliveryReady: boolean;
  readonly deliveryNote?: string;
}

/**
 * R-08：按真实装配状态计算某个执行位置的投递通道是否接通。
 * 只有「路由端口已装配 + 该路由所需配置已确认」才返回 true；拿不到配置证据时保守返回 false。
 */
export function executorDeliveryReadiness(input: N1DeliveryReadinessInput): N1DeliveryReadiness {
  const supports = (route: 'dsh' | 'acp' | 'avatar') => input.bridgeSupports?.(route) === true;
  if (input.local && input.executorKind === 'dsh') {
    return input.dshAvailable === true
      ? { deliveryReady: true }
      : { deliveryReady: false, deliveryNote: '本机 DSH 会话投递尚未就绪，保存后仅记录配置，不会自动投递。' };
  }
  if (input.local) {
    if (!supports('acp')) {
      return { deliveryReady: false, deliveryNote: '跨 Agent 委托通道（ACP 执行端口）当前未装配，保存后仅记录配置，不会自动投递。' };
    }
    if (input.acpConfigured !== true) {
      return { deliveryReady: false, deliveryNote: '跨 Agent 委托通道（ACP 启动配置）当前未配置或未确认，保存后仅记录配置，不会自动投递。' };
    }
    return { deliveryReady: true };
  }
  if (!supports('avatar')) {
    return { deliveryReady: false, deliveryNote: '远端设备委托投递通道当前未接通，保存后仅记录配置，不会自动投递。' };
  }
  return { deliveryReady: true };
}

/** Explicit anchors prevent a busy conversation's unrelated replies being collected as a delivery. */
function classify(turn: N1TurnEnd, id: string, correlated: boolean) {
  const reply = readCorpusTextSafe(turn.text ?? '').trim();
  const anchors = [...reply.matchAll(/成果编号\s*[:：]\s*([\w-]+)/g)].map(m => m[1]);
  if (anchors.length && (!anchors.includes(id) || new Set(anchors).size !== 1)) return null;
  const anchored = anchors.includes(id) || correlated;
  const note = reply.replace(/【?成果编号\s*[:：]\s*[\w-]+】?/g, '').trim();
  const presented = anchored && turn.presented?.find(f => f.path?.trim());
  if (presented) {
    const uri = readCorpusTextSafe(presented.path.trim());
    return { kind: 'delivery' as const, uri, media: fileKind(uri), title: readCorpusTextSafe(presented.description ?? ''), note };
  }
  if (/(?:受阻|阻塞|卡在|无法(?:完成|继续|交付)|缺少(?:凭证|权限|资料)|需要(?:授权|权限)|blocked\b)/i.test(note)) {
    return { kind: 'blocked' as const, note };
  }
  const report = /(?:进度|进展|正在|目前|已完成|完成了|还需|下一步|尚未|未交付|progress\b)/i.test(note);
  const marker = /(?:【(?:正式交付|成果交付|交付回执|交付)】|(?:正式交付|成果交付|交付回执|交付物|已交付|交付)\s*[:：])\s*([\s\S]+)/.exec(note);
  if (anchored && (!report || marker) && !/(?:未交付|暂不交付|非交付|尚未完成)/.test(note)) {
    const path = /(?:^|[\s(（<`：:])((?:[A-Za-z]:[\\/]|\/(?!\/)|https?:\/\/)[^\r\n<>`"()（）]+?\.[a-zA-Z0-9]{1,10}(?:\?[^\s<>`]+)?)(?=$|[\s,，。;；`>)）])/m.exec(note)?.[1];
    const content = marker?.[1]?.trim();
    const uri = path || content;
    if (uri) return { kind: 'delivery' as const, uri, media: path || /^https?:\/\//i.test(uri) ? fileKind(uri) : 'text' as const, note, title: '' };
  }
  if (report && note.replace(/^(?:【?(?:进展|进度|progress)】?[:：]?)\s*/i, '').length >= 3) return { kind: 'progress' as const, note };
  return { kind: 'silent' as const };
}

export class N1ProjectFollowService {
  private readonly store: N1OutcomeStore;
  private readonly ports: N1FollowPorts;
  constructor(ports: N1FollowPorts) {
    this.ports = ports;
    this.store = new N1OutcomeStore(ports.controlDb);
  }

  private owner(): CallAttributionOptions {
    const auth = this.ports.actor;
    if (!auth?.humanApprovalVerified || auth.actorKind !== 'human' || auth.attribution?.actorId !== 'owner'
        || !validateAttributionEnvelope(auth.attribution, { requireAllFourSlots: true }).ok) {
      throw new N1RequestError('仅限本人操作', 'OWNER_REQUIRED', 403);
    }
    return auth;
  }

  private write<T>(action: string, id: string, apply: () => T): T {
    this.owner();
    return this.store.tx(() => {
      this.store.audit(action, id);
      return apply();
    });
  }

  private projectName(pid: string) {
    const name = this.store.projectName(pid);
    if (!name) throw new N1RequestError('没有找到项目', 'PROJECT_NOT_FOUND', 404);
    return name;
  }

  private acpConfigured(): boolean {
    try {
      const raw = this.ports.acpConfigured;
      return typeof raw === 'function' ? raw() === true : raw === true;
    } catch {
      return false;
    }
  }

  listProjects() { return this.store.projects(); }
  getProject(pid: string): N1ProjectDetail {
    const summary = this.store.projects(pid)[0];
    if (!summary) throw new N1RequestError('没有找到项目', 'PROJECT_NOT_FOUND', 404);
    const { rootPaths, goalId, goalVersion } = this.store.projectInfo(pid);
    const goalContent = goalId ? domain(this.ports.engine.readDocContent(goalId)).content : null;
    const detail = this.ports.engine.getProjectDetail?.(pid);
    const streams = detail?.ok ? detail.data.streams.map(s => ({ streamId: s.streamId, name: s.name, status: s.status })) : [];
    const pendingGoalProposals = detail?.ok ? detail.data.goalProposals?.filter(p=>p.status==="proposed").length : undefined;
    return { ...summary, rootPaths, goalVersion, goalContent, streams, ...(pendingGoalProposals ? {pendingGoalProposals} : {}) };
  }

  async createProject(input: { name: string; goal?: string; rootPath?: string | null }) {
    const name = text(input.name, 200);
    const goal = input.goal === undefined || input.goal === '' ? null : text(input.goal);
    const rootPath = input.rootPath === undefined || input.rootPath === null || input.rootPath === ''
      ? null
      : text(input.rootPath, 4096);
    const auth = this.owner();
    const effects: Effect[] = [];
    const pid = this.store.tx(() => {
      const project = domain(this.ports.engine.createProject({ name, type: 'mixed', ...(rootPath ? { rootPath } : {}) }, 'owner', auth), effects);
      if (goal) this.saveGoal(project.projectId, goal, effects);
      return project.projectId;
    });
    await this.ports.flush?.(effects);
    return this.getProject(pid);
  }

  async renameProject(pid: string, name: string) {
    this.projectName(pid);
    const result = this.ports.engine.updateProject(pid, { name: text(name, 200) }, 'owner', this.owner());
    domain(result);
    await this.ports.flush?.(result.effects);
    return this.getProject(pid);
  }
  async archiveProject(pid: string, archived: boolean) {
    check(typeof archived === 'boolean', '请指定归档或恢复');
    this.projectName(pid);
    const result = this.ports.engine.updateProject(pid, { status: archived ? 'archived' : 'active' }, 'owner', this.owner());
    domain(result);
    await this.ports.flush?.(result.effects);
    return { archived };
  }
  async deleteProject(pid: string) {
    this.projectName(pid);
    // Explicit owner DELETE is the confirmation. The engine retains policy checks, audit and FK-safe detach.
    const result = this.ports.engine.deleteProject(pid, { ...this.owner(), actorId: 'owner', confirmed: true });
    domain(result);
    await this.ports.flush?.(result.effects);
    return { deleted: true };
  }
  private saveGoal(pid: string, content: string, effects: Effect[]) {
    const title = `${this.projectName(pid)} · 项目目标`;
    return this.write('goal.save', pid, () => domain(this.ports.engine.saveProjectGoal(pid, title, text(content), 'owner', this.owner()), effects));
  }
  async saveProjectGoal(pid: string, content: string) {
    const effects: Effect[] = [];
    const { version } = this.saveGoal(pid, content, effects);
    await this.ports.flush?.(effects);
    return { version };
  }
  listProjectResources(pid: string, options: { includeArchived?: boolean; state?: string } = {}) {
    this.projectName(pid);
    const wanted = typeof options.state === 'string' && options.state.trim() ? options.state.trim() : null;
    const keep = (state: string) => wanted !== null ? state === wanted
      : options.includeArchived === true || state === 'active';
    const result = new ProjectOutcomesService({ controlDb: this.ports.controlDb }).listProjectOutcomes(pid);
    const artifactItems = result.items.filter(r => r.sourceKind === 'project_resource');
    const artifacts = artifactItems.filter(r => keep(r.status)).map(r => ({
      id: r.id, kind: r.libraryKind, location: r.location ?? '', title: r.title, note: r.note, state: r.status,
    }));
    return [...artifacts, ...this.store.resources(pid, options)];
  }

  async getExecutorCatalog(): Promise<N1DeviceGroup[]> {
    const models = await this.ports.models?.().catch(() => []) ?? [];
    const probes = this.store.executorProbes();
    const acpConfigured = this.acpConfigured();
    const bridgeSupports = (route: 'dsh' | 'acp' | 'avatar') => !!this.ports.executionBridge?.supports(route);
    const readiness = (local: boolean, kind: N1ExecutorKind) => executorDeliveryReadiness({
      local, executorKind: kind, dshAvailable: !!this.ports.dshAvailable, bridgeSupports, acpConfigured,
    });
    const options = (local: boolean, online: boolean): N1ExecutorOption[] => {
      const ready = (kind: N1ExecutorKind) => local && probes.some(r => r.kind === `cli_${kind}` && r.last_probe_status === 'ready');
      const options: N1ExecutorOption[] = [
        { kind: 'dsh', label: 'DSH 原生', models: models.length ? models : ['默认模型'],
          available: online && (local ? !!this.ports.dshAvailable : !!this.ports.executionBridge?.supports('avatar')),
          note: !local ? '远端执行须由设备确认接手' : models.length ? '宿主模型目录' : '暂未取得模型目录，使用会话默认模型',
          ...readiness(local, 'dsh') },
        { kind: 'codex', label: 'Codex', models: ['gpt-5-codex', 'gpt-5.2-codex'], available: ready('codex'), note: '预置可选目录',
          ...readiness(local, 'codex') },
        { kind: 'claude', label: 'Claude', models: ['claude-sonnet-4-5', 'claude-opus-4-5'], available: ready('claude'), note: '预置可选目录',
          ...readiness(local, 'claude') },
      ];
      if (ready('custom')) options.push({ kind: 'custom', label: '自定义代理', models: ['默认模型'], available: true,
        ...readiness(local, 'custom') });
      return options;
    };
    return [{ group: 'default', label: '默认', online: true, deviceId: null, executors: options(true, true) },
      { group: 'local', label: '本设备', online: true, deviceId: null, executors: options(true, true) },
      ...this.store.devices().map(device => ({ group: 'device' as const, ...device, executors: options(false, device.online) }))];
  }
  listBots() { return this.store.botOptions(); }
  listProjectSessions(pid: string): N1SessionBinding[] {
    this.projectName(pid);
    const liveArchived = this.ports.archived;
    return this.store.bindings(pid).map(binding => {
      // Overlay only the host's real archive set (display/delivery hint). It never feeds the
      // unbind decision, which is resolved from stored relations in the service below.
      const archived = binding.hostArchived === true
        || (binding.hostSessionId !== null && liveArchived?.has(binding.hostSessionId) === true);
      return archived ? { ...binding, hostArchived: true, status: 'archived' } : binding;
    });
  }
  listCandidateSessions(pid: string) {
    this.projectName(pid);
    return this.store.candidates().filter(s => !this.ports.archived?.has(s.hostSessionId));
  }

  private binding(pid: string, uid: string) {
    const row = this.listProjectSessions(pid).find(s => s.sessionUid === uid);
    check(row, '请先将该会话绑定到当前项目');
    return row;
  }

  private actorId(): string {
    const id = this.ports.actor?.attribution?.actorId;
    return typeof id === 'string' && id.trim() ? id.trim() : 'owner';
  }

  /**
   * The formal transaction requires a normalized session title (<= 80 UTF-8 bytes). A real user
   * title can be much longer: pass only a byte-safe truncated *temporary* title here and restore
   * the untouched original title right after the transaction (see applySeatTarget).
   */
  private provisionSessionTitle(raw: string | null, uid: string): string {
    const value = (raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
    if (!value) return `会话 ${uid.slice(0, 8)}`;
    const checked = normalizeSessionTitle(value);
    if (checked.ok) return checked.title;
    return truncateUtf8ToBytes(value, 80).trim() || `会话 ${uid.slice(0, 8)}`;
  }

  /**
   * Resolve a role patch to the exact (role, stream) target. Only the three canonical role keys are
   * accepted; any other value (e.g. the Chinese display label placed in `role`) is a 400.
   * Leader always requires a live workline of THIS project. Worker without streamId keeps its
   * existing workline (only an explicit null clears it). `roleTitle` is not read anywhere.
   */
  private seatTarget(pid: string, old: N1SessionBinding | undefined, patch: N1SessionBindingPatch):
    { role: 'pm' | 'leader' | 'worker'; streamId: string | null } | null {
    if (patch.role === undefined && patch.streamId === undefined) return null;
    const rawRole: unknown = patch.role === undefined ? (old?.roleKey ?? 'worker') : patch.role;
    if (rawRole !== 'pm' && rawRole !== 'leader' && rawRole !== 'worker') {
      throw new N1RequestError('不支持的项目岗位，请选择项目经理、工作线负责人或执行成员', 'INVALID_ROLE', 400);
    }
    const rawStream: unknown = patch.streamId;
    if (rawStream !== undefined && rawStream !== null && typeof rawStream !== 'string') {
      throw new N1RequestError('所选工作线格式不正确', 'INVALID_STREAM_ID', 400);
    }
    if (rawRole === 'leader') {
      const sid = typeof rawStream === 'string' ? rawStream.trim() : '';
      if (!sid) throw new N1RequestError('工作线负责人必须选择所属工作线', 'STREAM_REQUIRED', 400);
      const stream = this.store.activeStream(pid, sid);
      if (!stream) throw new N1RequestError('所选工作线不存在、不属于该项目或已归档', 'STREAM_NOT_FOUND', 400);
      return { role: 'leader', streamId: stream.streamId };
    }
    if (rawRole === 'pm') return { role: 'pm', streamId: null };
    // worker: undefined keeps the previous stream; only explicit null clears it; ''/whitespace is rejected; non-empty needs a live stream.
    if (rawStream === undefined) return { role: 'worker', streamId: old?.streamId ?? null };
    if (rawStream !== null && rawStream.trim() === '') {
      throw new N1RequestError('所选工作线格式不正确', 'INVALID_STREAM_ID', 400);
    }
    const sid = rawStream === null ? '' : rawStream.trim();
    if (!sid) return { role: 'worker', streamId: null };
    const stream = this.store.activeStream(pid, sid);
    if (!stream) throw new N1RequestError('所选工作线不存在、不属于该项目或已归档', 'STREAM_NOT_FOUND', 400);
    return { role: 'worker', streamId: stream.streamId };
  }

  /**
   * Apply an explicit role change. The seat's role is the only authority: display text, manager
   * pointer or anything `roleTitle` shaped never decides permission.
   * - worker: constrained in-place seat update (keeps the same membership row, `title` untouched).
   * - leader / pm: engine.provisionProjectRole is the formal role transaction (validation, membership
   *   consistency, event + four-slot audit). Its slot semantics replace a seat only after explicit intent.
   */
  private applySeatTarget(pid: string, uid: string, old: N1SessionBinding,
    target: { role: 'pm' | 'leader' | 'worker'; streamId: string | null }, confirmPm: boolean, effects: Effect[]): void {
    if (target.role === old.roleKey && target.streamId === (old.streamId ?? null)) return;
    if (!old.membershipId) throw new N1RequestError('该会话还没有岗位席位，请重新绑定后再设置', 'MEMBERSHIP_NOT_FOUND', 404);
    if (target.role === 'pm') {
      const pm = this.store.activePmSeat(pid);
      if (pm && pm.membershipId !== old.membershipId && pm.sessionUid !== uid && !confirmPm) {
        throw new N1RequestError('该项目已有现任项目经理，确认交接后才能把该会话设为项目经理', 'PM_HANDOVER_CONFIRM_REQUIRED', 409);
      }
    }
    if (target.role === 'worker') {
      try {
        this.store.changeSeatRole(pid, old.membershipId, 'worker', target.streamId);
      } catch (error) {
        if (error instanceof Error && error.message.includes('MEMBERSHIP_NOT_FOUND')) {
          throw new N1RequestError('岗位席位不存在或已失效', 'MEMBERSHIP_NOT_FOUND', 404);
        }
        throw error;
      }
      const attr = this.ports.actor?.attribution;
      this.store.recordRoleAssignedEvent({
        projectId: pid, sessionUid: uid, membershipId: old.membershipId, botId: old.botId ?? '',
        role: 'worker', streamId: target.streamId,
        previousRole: old.roleKey, previousStreamId: old.streamId ?? null,
        actorKind: attr?.actorKind ?? this.ports.actor?.actorKind ?? 'human',
        actorId: attr?.actorId ?? this.actorId(), onBehalfOf: attr?.onBehalfOf ?? null,
        recordedBy: attr?.recordedBy ?? 'panel:http', delegationRef: attr?.delegationRef ?? null,
      });
      return;
    }
    // Free the same session's previous seat first (same transaction) so the formal provisioning
    // transaction can assign the new role without violating the per-session active-seat unique index.
    const originalTitle = this.store.rawSessionTitle(uid);
    const provisionalTitle = this.provisionSessionTitle(originalTitle ?? old.name, uid);
    this.store.deactivateSeat(pid, old.membershipId);
    const result = this.ports.engine.provisionProjectRole({
      projectKey: pid, botId: old.botId ?? '', role: target.role,
      streamId: target.role === 'leader' ? target.streamId : null,
      sessionUid: uid, sessionTitle: provisionalTitle, assignedBy: this.actorId(),
      title: provisionalTitle,
      ...(this.ports.actor ?? {}),
    });
    if (!result.ok) {
      const status = result.code === 'SESSION_ALREADY_BOUND' || result.code === 'ROLE_SLOT_CONFLICT' ? 409 : 400;
      throw new N1RequestError(result.message || '岗位变更未完成', result.code || 'ROLE_ASSIGN_FAILED', status);
    }
    effects.push(...result.effects);
    if (originalTitle !== null) this.store.restoreSeatTitle(uid, result.data.membershipId, originalTitle);
    if (target.role === 'pm') {
      const current = this.store.settings(pid);
      this.store.saveSettings(pid, { ...current, managerSessionUid: uid });
    }
  }

  private configure(pid: string, uid: string, bot: string | null, patch: N1SessionBindingPatch, effects: Effect[], old?: N1SessionBinding) {
    const botId = patch.botId === undefined ? bot : text(patch.botId, 512);
    check(botId && this.store.botOptions().some(b => b.botId === botId), '请选择可用的伙伴');
    const locationGroup = patch.locationGroup === undefined ? old?.locationGroup ?? 'default' : patch.locationGroup;
    const executorKind = patch.executorKind === undefined ? old?.executorKind ?? 'dsh' : patch.executorKind;
    const shareRule = patch.shareRule === undefined ? old?.shareRule ?? 'confirm_each' : patch.shareRule;
    check(['default','local','device'].includes(locationGroup) && ['dsh','codex','claude','custom'].includes(executorKind)
      && ['confirm_each','selected_only','none'].includes(shareRule), '请选择有效的执行位置、代理与资料授权');
    const deviceId = locationGroup === 'device' ? (patch.deviceId === undefined ? old?.deviceId ?? null : patch.deviceId) : null;
    if (locationGroup === 'device') check(this.store.devices().some(d => d.deviceId === deviceId), '请选择有效的远端设备');
    const executorModel = patch.executorModel === undefined
      ? (old?.executorKind === executorKind ? old.executorModel : '默认模型') : text(patch.executorModel, 256);
    // Execution config only. Never writes sf_project_memberships.role / stream_id / title.
    this.store.saveExecConfig(pid, { sessionUid: uid, locationGroup, deviceId, executorKind, executorModel, shareRule });
    if (!old) {
      // First bind: create the baseline worker seat then go through the exact same seatTarget /
      // applySeatTarget entry as every later change (one formal path for first bind and updates).
      this.store.createSeat(pid, uid, botId, 'worker', null);
      domain(this.ports.engine.claimSessionToProject(uid, pid, null, 'owner', this.owner()), effects);
      const target = this.seatTarget(pid, undefined, patch);
      if (target) this.applySeatTarget(pid, uid, this.binding(pid, uid), target, patch.confirmPmHandover === true, effects);
    } else if (patch.role !== undefined || patch.streamId !== undefined) {
      const target = this.seatTarget(pid, old, patch);
      if (target) this.applySeatTarget(pid, uid, old, target, patch.confirmPmHandover === true, effects);
    }
    if (bot !== botId) {
      // Keep the seat and the session on the same BOT in this same store transaction before the
      // engine guard runs; an engine failure throws and rolls the membership bot sync back too.
      const seat = this.store.bindings(pid).find(s => s.sessionUid === uid && s.membershipId);
      if (seat?.membershipId && seat.botId !== botId) this.store.syncSeatBot(pid, seat.membershipId, botId);
      domain(this.ports.engine.switchSessionBot(uid, botId, 'owner', this.owner()), effects);
    }
  }

  async bindProjectSessions(pid: string, input: N1SessionBindInput) {
    this.projectName(pid);
    const hosts = ids(input.hostSessionIds);
    check(hosts.length, '请至少选择一个会话');
    const effects: Effect[] = [];
    this.write('sessions.bind', pid, () => {
      for (const host of hosts) {
        const s = this.store.bindable(host);
        check(s && !this.ports.archived?.has(host), '会话不存在、已绑定或不是可用的原生会话');
        this.configure(pid, s.uid, s.bot, input, effects);
      }
    });
    await this.ports.flush?.(effects);
    return this.listProjectSessions(pid);
  }
  async updateProjectSession(pid: string, uid: string, patch: N1SessionBindingPatch) {
    const old = this.binding(pid, uid);
    const effects: Effect[] = [];
    this.write('sessions.update', pid, () => this.configure(pid, uid, old.botId, patch, effects, old));
    await this.ports.flush?.(effects);
    return this.binding(pid, uid);
  }
  async unbindProjectSession(pid: string, uid: string) {
    // Authorization first: never disclose project/session existence to a non-owner caller.
    this.owner();
    const projectId = typeof pid === 'string' ? pid.trim() : '';
    const sessionUid = typeof uid === 'string' ? uid.trim() : '';
    this.projectName(projectId);
    // Decide and write in one real transaction. Dirty cross-project ownership/mirrors are
    // rejected before any audit, seat, config, presence or event write on either side.
    const decision = this.store.tx(() => {
      this.owner();
      const scope = this.store.unbindScope(projectId, sessionUid);
      if (scope === 'unknown') throw new N1RequestError('没有找到该会话', 'SESSION_NOT_FOUND', 404);
      if (scope === 'bound_elsewhere') throw new N1RequestError('该会话当前绑定在其他项目，未执行解绑', 'SESSION_BOUND_ELSEWHERE', 409);
      if (scope === 'conflict') throw new N1RequestError('该会话归属存在冲突，未执行解绑，请先核对项目与会话状态', 'SESSION_OWNERSHIP_CONFLICT', 409);
      if (scope === 'unbound') return { already: true as const };
      // bound_here covers real seats, archived-but-still-related sessions and "ghost" rows that
      // only keep sf_sessions.project_id (no active seat). unbindScope proved no other project's
      // seat, leader mirror or session/presence/stream pointer will be touched by the global unclaim.
      this.store.audit('sessions.unbind', projectId);
      this.store.unbind(projectId, sessionUid);
      const effects: Effect[] = [];
      domain(this.ports.engine.unclaimSessionFromProject(sessionUid, 'owner', this.owner()), effects);
      return { already: false as const, effects };
    });
    if (decision.already) return { unbound: true, already: true };
    await this.ports.flush?.(decision.effects);
    return { unbound: true };
  }
  getProjectSettings(pid: string) { this.projectName(pid); return this.store.settings(pid); }
  saveProjectSettings(pid: string, settings: N1ProjectSettings) {
    this.projectName(pid);
    const { managerSessionUid: manager, maxNudgeRounds: max } = settings;
    check(Number.isInteger(max) && max >= 0 && max <= 10, '自动催收轮数必须是 0 到 10 的整数');
    if (manager !== null) {
      this.binding(pid, text(manager, 512));
      const pm = this.store.activePmSeat(pid);
      // With a seated PM the nudge fallback must be that PM seat (or empty). Only projects with
      // no PM seat at all keep the legacy pointer tolerance — it never grants a role.
      if (pm && pm.sessionUid !== manager) {
        throw new N1RequestError('项目经理兜底会话只能选择现任项目经理（或留空）', 'MANAGER_NOT_CURRENT_PM', 400);
      }
    }
    this.write('settings.save', pid, () => {
      // This is only the N1 nudge fallback pointer. It never changes a role seat: the formal
      // role is role='pm' in sf_project_memberships and is changed only by the explicit role path.
      this.store.saveSettings(pid, { managerSessionUid: manager, maxNudgeRounds: max });
    });
    return this.store.settings(pid);
  }

  listOutcomes(pid: string) { this.projectName(pid); return this.store.outcomes({ pid }); }
  private outcome(id: string) {
    const item = this.store.outcomes({ id })[0];
    if (!item) throw new N1RequestError('没有找到成果需求', 'OUTCOME_NOT_FOUND', 404);
    return item;
  }
  private targets(pid: string, uids: string[]) {
    const bindings = new Map(this.listProjectSessions(pid).map(b => [b.sessionUid, b]));
    return uids.map(uid => {
      const b = bindings.get(uid);
      check(b, '收件会话不属于当前项目');
      return b;
    });
  }

  /** Write request IDs before calling the host. A very fast turn can end before prompt() resolves. */
  private commission(id: string, targets: N1SessionBinding[], event: N1EventInput) {
    const dispatch = targets.map<N1DispatchTarget>(t => ({ uid: t.sessionUid, requestId: `n1-${randomUUID()}`, status: null }));
    if (this.ports.executionBridge && event.isRevision) this.store.state(id, 'pending', 0);
    const eventId = this.store.addEvent(id, { ...event, targets, dispatch });
    return { eventId, dispatch, targets, event };
  }
  private async send(item: N1OutcomeItem, task: ReturnType<N1ProjectFollowService['commission']>, cursor?: ExecutionCursor) {
    const { event, dispatch, targets, eventId } = task;
    const heading = `【成果委托 · 项目：${this.projectName(item.projectId)} · 成果：${item.name} · 成果编号：${item.id}】`;
    const prompt = [heading, `成果要求：${item.spec}`, event.kind === 'requirement' ? '请按要求完成并交付。对照成果要求检验可用性，交回可打开的文件或链接。' : event.text,
      event.kind === 'ask' && (event.isRevision ? '请修改并交付新一版。注明依据的版本和改动，保留原件。' : '本次仅了解进展/回答问题，可不改动成果。仅回答问题，不启动改稿。'),
      event.timecodeSec != null && `时间点标记：${event.timecodeSec}s`,
      (event.kind === 'requirement' || event.isRevision) && '交付时注明是独立方案还是基于哪版迭代。不明时说明待判断，不自行定稿。',
      `请在回复中注明「成果编号：${item.id}」，并用「交付：」「进展：」或「受阻：」说明结果。`].filter(Boolean).join('\n');
    const perSession = await Promise.all(targets.map(async (b, i): Promise<N1PushPerSession> => {
      const pending = dispatch[i]!;
      const failed = (message: string): N1PushPerSession => ({ sessionUid: b.sessionUid, status: 'failed', message });
      if (!b.hostSessionId || !['idle','active','opening'].includes(b.status) || this.ports.archived?.has(b.hostSessionId)) {
        return failed('会话已归档或不可用，未投递');
      }
      try {
        const bridge = this.ports.executionBridge;
        const context = this.store.executionContext(item.projectId, b.sessionUid);
        if (bridge) {
          const result = cursor ? await bridge.remind(cursor, pending.requestId, `${heading}\n${event.text}`) : await bridge.dispatch({
            projectId: item.projectId,
            outcomeId: item.id,
            eventId,
            requestId: pending.requestId,
            target: b,
            ...context,
            text: readCorpusTextSafe(prompt),
          });
          const status = result.status === 'running' && result.confirmed ? 'running'
            : result.status === 'queued_unconfirmed' || result.status === 'running' ? 'queued_unconfirmed' : 'failed';
          return { sessionUid: b.sessionUid, status, message: result.message ?? (status === 'running' ? '已确认开跑'
            : status === 'queued_unconfirmed' ? '已入队，暂未确认开跑' : '投递失败，执行端口未就绪') };
        }
        if (b.executorKind !== 'dsh' || b.locationGroup === 'device' || (b.locationGroup === 'default' && context.defaults.deviceId))
          return failed('执行桥未就绪，未改投本机会话');
        const result = await this.ports.prompt({ hostSessionId: b.hostSessionId, text: readCorpusTextSafe(prompt), requestId: pending.requestId });
        const status = result.status === 'running' && result.confirmed ? 'running'
          : result.status === 'queued_unconfirmed' || result.status === 'running' ? 'queued_unconfirmed' : 'failed';
        return { sessionUid: b.sessionUid, status, message: status === 'running' ? '已确认开跑'
          : status === 'queued_unconfirmed' ? '已入队，暂未确认开跑' : '投递失败，请检查会话是否可用' };
      } catch { return failed('会话投递未成功'); }
    }));
    const receipt = summarize(perSession);
    dispatch.forEach((d, i) => { d.status = perSession[i]!.status; });
    this.store.recordReceipt(eventId, dispatch, receipt.honestSummary);
    return receipt;
  }

  async createOutcome(pid: string, input: N1OutcomeCreateInput) {
    const value = validateRequirement(input);
    const targets = this.targets(pid, value.teamSessionUids);
    const { id, task } = this.store.tx(() => {
      this.owner();
      const id = this.store.insert(pid, value);
      this.store.audit('outcome.create', id);
      const event = { kind: 'requirement', text: `${value.name}：${value.spec}`, isRevision: true } as const;
      if (targets.length) {
        // External execution is not a claim until the bridge reports a confirmed start.
        // Legacy prompt mode also starts pending and is promoted only from its real receipt.
        this.store.state(id, 'pending', 0);
        return { id, task: this.commission(id, targets, event) };
      }
      this.store.addEvent(id, event);
      return { id, task: null };
    });
    let initialReceipt: N1PushReceipt | undefined;
    if (task) {
      // The single real delivery attempt for this creation; its honest receipt is returned
      // without persisting a second copy or triggering any retry.
      initialReceipt = await this.send(this.outcome(id), task);
      if (!this.ports.executionBridge && initialReceipt.confirmedRunningCount > 0) this.store.confirmRunning(id);
    }
    const item = this.outcome(id);
    return initialReceipt ? { ...item, initialReceipt } : item;
  }
  updateOutcomeRequirement(id: string, input: N1OutcomeCreateInput) {
    const value = validateRequirement(input);
    const targets = this.targets(this.outcome(id).projectId, value.teamSessionUids);
    this.write('outcome.edit', id, () => {
      this.store.updateRequirement(id, value);
      this.store.addEvent(id, { kind: 'requirement', text: `需求已更新：${value.name} · ${value.spec}`, targets });
    });
    return this.outcome(id);
  }
  async pushOutcomeAsk(id: string, input: N1AskPushInput) {
    const item = this.outcome(id);
    const targets = this.targets(item.projectId, ids(input.targetSessionUids));
    check(targets.length, '请至少选择一个收件会话');
    const { isRevision, timecodeSec } = input;
    check(typeof isRevision === 'boolean', '请明确是否要求修改');
    check(timecodeSec == null || (Number.isFinite(timecodeSec) && timecodeSec >= 0), '时间点必须为非负秒数');
    // 非破坏扩展：/ask 请求可携带结构化 intent。缺省（旧客户端）完全沿用 isRevision 旧语义；
    // intent='redelivery' 表示“未送达初始需求的重新投递”，是原需求重投，既不是改稿也不是只追问。
    const intent = (input as N1AskPushInput & { intent?: unknown }).intent;
    check(intent === undefined || intent === 'question' || intent === 'revision' || intent === 'redelivery',
      '不支持的投递意图');
    const redelivery = intent === 'redelivery';
    const body = text(input.text);
    const task = this.write('outcome.ask', id, () => {
      if (redelivery) {
        // 记录为 requirement（原始需求）而非 ask 追问：提示词走“请按要求完成并交付”，
        // 不会拼接“本次仅了解进展/回答问题，仅回答问题，不启动改稿”，也不要求交新版；
        // isRevision:false = 不是改稿：不重置已成稿/复核状态，不抢先把状态改成 running。
        return this.commission(id, targets, { kind: 'requirement', text: body, isRevision: false });
      }
      if (isRevision) this.store.state(id, 'running', 0);
      return this.commission(id, targets, { kind: 'ask', text: body, isRevision, timecodeSec });
    });
    const receipt = await this.send(item, task);
    // 与 createOutcome 同口径：旧 prompt 模式只有在真实回执确认 running 时才把 pending 推进为 running；
    // 入队未确认/失败都不推进状态，绝不伪称 running（执行桥模式仍由可信执行事件推进）。
    if (redelivery && !this.ports.executionBridge && receipt.confirmedRunningCount > 0) this.store.confirmRunning(id);
    return { outcome: this.outcome(id), receipt };
  }
  acceptOutcomeVersion(id: string, versionId: string) {
    const chosen = this.outcome(id).versions.find(v => v.id === versionId);
    check(chosen, '请选择该成果已有的版本');
    const projectId = this.outcome(id).projectId;
    this.write('outcome.accept', id, () => {
      this.store.state(id, 'done', 0, null, null, chosen.id);
      this.store.addEvent(id, { kind: 'accept', text: `已定稿：${chosen.versionLabel} · ${chosen.title}`, deliveryId: chosen.id });
    });
    // 事务已提交：异步快照采集绝不能阻塞或影响接受动作本身。
    try {
      const pending = this.ports.onDeliveryAccepted?.({ projectId, outcomeId: id, deliveryId: chosen.id, versionId: chosen.id });
      if (pending && typeof (pending as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(pending).catch(() => {});
      }
    } catch { /* post-commit side effect only; the accepted state is final */ }
    return this.outcome(id);
  }

  private deliver(item: N1OutcomeItem, input: Intake, author?: N1SessionBinding, source?: N1TurnSource, summary = '',
    external?: TrustedExecutionEvent['route']) {
    const kind = input.kind === undefined ? 'text' : input.kind;
    const uri = text(input.content, 750_000);
    validateMedia(kind, uri);
    // Deliveries admitted after the same requirement/revision belong to one
    // parallel comparison round. A newer revision or acceptance starts a new
    // group; progress-only asks do not split the current round.
    const roundStart = item.events.findLastIndex(e => e.kind === 'accept' || (e.kind === 'ask' && e.isRevision));
    const roundDeliveryIds = new Set(item.events.slice(roundStart + 1)
      .filter(e => e.kind === 'delivery' && e.deliveryId).map(e => e.deliveryId!));
    const roundGroup = item.versions.find(v => roundDeliveryIds.has(v.id))?.groupId ?? `og_${randomUUID()}`;
    const v: N1OutcomeVersion = { id: `od_${randomUUID()}`, groupId: roundGroup,
      versionLabel: `第 ${new Set(item.versions.map(v => v.groupId)).size + 1} 版`, kind, title: text(input.title, 300),
      uri, summary, bySessionUid: author?.sessionUid ?? null, byHostSessionId: author?.hostSessionId ?? null,
      byBotName: author?.botName ?? null, createdAt: nowIso() };
    this.store.addVersion(item.id, v, external ?? (source ? 'turn' : 'manual'), source?.seq);
    this.store.state(item.id, 'review', 0);
    return this.store.addEvent(item.id, { kind: 'delivery', text: `收到${v.versionLabel}：${v.title}`, deliveryId: v.id,
      targets: author ? [author] : [], source });
  }
  intakeOutcomeVersion(id: string, input: Intake) {
    const item = this.outcome(id);
    const author = input.fromSessionUid == null ? undefined : this.binding(item.projectId, input.fromSessionUid);
    this.write('outcome.intake', id, () => this.deliver(item, input, author));
    return this.outcome(id);
  }
  organizeOutcomeGroups(id: string, input: { mode: 'linear' | 'parallel'; reason?: string }) {
    check(input.mode === 'linear' || input.mode === 'parallel', '请选择整理方式');
    const item = this.outcome(id);
    // Keep previous rounds intact. The latest intake batch begins after the last revision/acceptance.
    const start = item.events.findLastIndex(e => e.kind === 'accept' || (e.kind === 'ask' && e.isRevision));
    const batch = new Set(item.events.slice(start + 1).filter(e => e.kind === 'delivery').map(e => e.deliveryId));
    const versions = item.versions.filter(v => batch.has(v.id));
    check(versions.length > 1, '本轮至少需要两份交付才能整理');
    const prior = new Set(item.versions.filter(v => !batch.has(v.id)).map(v => v.groupId)).size;
    const shared = versions[0]!.groupId;
    const parallel = input.mode === 'parallel';
    versions.forEach((v, i) => {
      v.groupId = parallel ? shared : `og_${randomUUID()}`;
      v.versionLabel = parallel ? groupLabel(i) : `第 ${prior + i + 1} 版`;
    });
    const reason = input.reason ? `：${text(input.reason, 2000)}` : '';
    this.write('outcome.organize', id, () => {
      this.store.groupVersions(id, versions);
      this.store.addEvent(id, { kind: 'pm_sort', text: (parallel ? '已整理为并列方案' : '已按时间整理版本') + reason });
    });
    return this.outcome(id);
  }

  /** No HTTP route: this input is supplied only by the bound host worker adapter. */
  handleExecutionEvent(event: TrustedExecutionEvent): boolean {
    const bridge = this.ports.executionBridge;
    if (!bridge) return false;
    return this.store.tx(() => {
      const cursor = bridge.admit(event);
      if (!cursor) return false;
      const item = this.outcome(cursor.outcomeId);
      const author = this.binding(cursor.plan.projectId, cursor.plan.sessionUid);
      this.store.audit('outcome.execution.' + event.kind, item.id, true);
      if (event.kind === 'claimed') {
        bridge.advance(cursor, 'claimed');
        return true;
      }
      const content = text(readCorpusTextSafe(event.text ?? ''), 750_000);
      const eventId = event.kind === 'delivery'
        ? this.deliver(item, { content, kind: event.media ?? 'text', title: readCorpusTextSafe(event.title ?? '').slice(0, 300) || item.name },
          author, undefined, '', event.route)
        : this.report(item, author, event.kind, content.slice(0, 1000), undefined, event.sessionUid);
      bridge.attachReceipt(event, eventId);
      if (event.kind === 'progress') bridge.advance(cursor, 'progress');
      else bridge.finish(cursor, event.kind, eventId);
      return true;
    });
  }

  private report(item: N1OutcomeItem, author: N1SessionBinding, kind: 'blocked' | 'progress', note: string,
    source?: N1TurnSource, executionSessionUid?: string) {
    // A second seat's progress or blocker must not withdraw a version awaiting human review.
    const otherSeatOpen = kind === 'blocked' && this.ports.executionBridge
      && executionSessionUid
      && this.ports.executionBridge.hasOpenExecutionForOtherSeat(item.id, executionSessionUid);
    if (item.status !== 'review' && !otherSeatOpen) {
      if (kind === 'blocked') this.store.state(item.id, 'blocked', item.nudgeCount, note, item.progressNote);
      else this.store.state(item.id, 'running', item.nudgeCount, null, note);
    }
    return this.store.addEvent(item.id, { kind, text: note, targets: [author], source });
  }

  private silent(item: N1OutcomeItem, author: N1SessionBinding, cursor?: ExecutionCursor, source?: N1TurnSource) {
    const count = cursor?.nudges ?? item.nudgeCount;
    if (cursor?.expired || count >= item.maxNudgeRounds) {
      const reason = cursor?.expired ? '执行租约已过期，请核对原任务状态' : '自动催收已达上限仍未收到交付或有效交代';
      const id = this.report(item, author, 'blocked', reason, source, author.sessionUid);
      if (cursor) this.ports.executionBridge!.finish(cursor, 'blocked', id);
      return null;
    }
    if (cursor) this.ports.executionBridge!.advance(cursor, 'nudge');
    if (item.status !== 'review') {
      // A reminder only records that a nudge was sent. With the W1-C bridge,
      // status becomes running only after a trusted claim/confirmed start;
      // legacy DSH prompt mode still treats the nudge as running immediately.
      if (!this.ports.executionBridge) this.store.state(item.id, 'running', Math.max(item.nudgeCount, count + 1), null, item.progressNote);
      else this.store.state(item.id, item.status, Math.max(item.nudgeCount, count + 1), null, item.progressNote);
    }
    const task = this.commission(item.id, [author], { kind: 'nudge', text: '请提交交付物、具体进展或受阻原因。已有交付只需指出位置。' + '未完成时说明最近验证的结果、下一步或所缺条件，勿重复开工。', source });
    return { item, task, cursor };
  }

  /** Host scheduler entry. Reserve each reminder before I/O; concurrent ticks cannot send it twice. */
  async collectDueExecutions(limit = 50): Promise<number> {
    const bridge = this.ports.executionBridge;
    if (!bridge) return 0;
    let handled = 0;
    const sends = bridge.dueIds(limit).map(id => this.store.tx(() => {
      const cursor = bridge.dueCursor(id);
      if (!cursor) return null;
      const item = this.outcome(cursor.outcomeId);
      const author = this.binding(cursor.plan.projectId, cursor.plan.sessionUid);
      this.store.audit('outcome.execution.due', item.id, true);
      handled++;
      return this.silent(item, author, cursor);
    }));
    await Promise.all(sends.map(job => job && this.send(job.item, job.task, job.cursor)));
    return handled;
  }

  async handleSessionTurnEnd(hostSessionId: string, supplied?: N1TurnEnd): Promise<void> {
    const turn = supplied ?? await this.ports.readTurn?.(hostSessionId);
    if (!turn || !Number.isSafeInteger(turn.seq) || turn.seq < 0) return;
    // The transaction commits the unique turn marker before any async prompt, including reentrant callbacks.
    const sends = this.store.tx(() => {
      const pending = this.store.pendingTurns(hostSessionId, turn.seq, turn.requestIds);
      const tasks = [];
      for (const { id, uid, pid, eventId } of pending) {
        const bridge = this.ports.executionBridge;
        const cursor = bridge?.nativeCursor(eventId, uid);
        if (bridge && !cursor) continue; // External workers must use their own trusted channel.
        const correlated = !!turn.requestIds?.length && pending.length === 1;
        if (pending.length > 1 && !turn.text?.includes(id)) continue;
        const evidence = classify(turn, id, correlated);
        if (!evidence) continue;
        const item = this.outcome(id);
        const author = this.binding(pid, uid);
        const source = { uid, seq: turn.seq };
        this.store.audit('outcome.turn', id, true);
        if (evidence.kind === 'delivery') {
          const delivery = this.deliver(item, { kind: evidence.media, content: evidence.uri, title: evidence.title.slice(0, 300) || item.name },
            author, source, redactMetaString(evidence.note, 500));
          if (cursor) bridge!.finish(cursor, 'delivery', delivery);
        } else if (evidence.kind === 'progress' || evidence.kind === 'blocked') {
          const recorded = this.report(item, author, evidence.kind, evidence.note.slice(0, 1000), source, author.sessionUid);
          if (cursor && evidence.kind === 'progress') bridge!.advance(cursor, 'progress');
          if (cursor && evidence.kind === 'blocked') bridge!.finish(cursor, 'blocked', recorded);
        } else {
          const job = this.silent(item, author, cursor ?? undefined, source);
          if (job) tasks.push(job);
        }
      }
      return tasks;
    });
    await Promise.all(sends.map(({ item, task, cursor }) => this.send(item, task, cursor)));
  }
}
