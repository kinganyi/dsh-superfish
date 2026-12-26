import type { N1ExecutorKind, N1SessionBinding, N1ShareRule } from '../../shared/stage-n1-contracts.ts';

/** A default can supply a device and a model, never an implicit file grant. */
export interface N1ExecutionDefaults {
  deviceId?: string | null;
  executorKind?: N1ExecutorKind;
  modelRef?: string | null;
}
export type N1ExecutionRoute = 'dsh' | 'acp' | 'avatar';
type Origin = 'session' | 'partner' | 'runtime';
export interface N1ExecutionPlan {
  readonly projectId: string;
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly membershipId: string | null;
  readonly bindingEpoch: number | null;
  readonly botId: string | null;
  readonly roleTitle: string;
  readonly deviceId: string | null;
  readonly executorKind: N1ExecutorKind;
  readonly modelRef: string | null;
  readonly shareRule: N1ShareRule;
  readonly route: N1ExecutionRoute;
  readonly origins: Readonly<{ location: Origin; executor: Origin; model: Origin }>;
}

function modelId(value?: string | null) {
  const id = value?.trim();
  return !id || id === '默认模型' ? null : id;
}

/** Resolve exactly once, before the first await. A configured session's executor is explicit,
 * even when it says DSH. An inherited model is meaningful only for the same agent and node. */
export function resolveExecutionPlan(input: {
  projectId: string;
  binding: N1SessionBinding;
  bindingEpoch: number | null;
  hasConfig?: boolean;
  defaults?: N1ExecutionDefaults;
}): N1ExecutionPlan {
  const { projectId, binding: b, bindingEpoch, defaults } = input;
  if (!projectId || !b.sessionUid || !b.hostSessionId || !['idle', 'active', 'opening'].includes(b.status)) {
    throw new Error('会话已归档或不可用，未投递');
  }
  if (!['default', 'local', 'device'].includes(b.locationGroup) || !['none', 'selected_only', 'confirm_each'].includes(b.shareRule)) {
    throw new Error('请核实执行位置和资料授权');
  }
  const inherited = b.locationGroup === 'default';
  const deviceId = inherited ? defaults?.deviceId ?? null : b.locationGroup === 'device' ? b.deviceId : null;
  if ((b.locationGroup === 'device' || deviceId !== null) && !deviceId?.trim()) throw new Error('请核实执行设备');
  const explicit = input.hasConfig !== false;
  const executorKind = explicit ? b.executorKind : defaults?.executorKind ?? 'dsh';
  if (!['dsh', 'codex', 'claude', 'custom'].includes(executorKind)) throw new Error('暂不支持此执行代理');
  const route = deviceId !== null ? 'avatar' : executorKind === 'dsh' ? 'dsh' : 'acp';
  if (route !== 'dsh' && (!b.membershipId || !b.botId || !Number.isSafeInteger(bindingEpoch) || bindingEpoch! < 0)) {
    throw new Error('请先确认伙伴与项目会话的绑定');
  }
  const chosen = explicit ? modelId(b.executorModel) : null;
  const fallback = defaults?.executorKind === executorKind && (defaults.deviceId ?? null) === deviceId
    ? modelId(defaults.modelRef) : null;
  const origins: N1ExecutionPlan['origins'] = Object.freeze({
    location: !inherited ? 'session' : defaults?.deviceId !== undefined ? 'partner' : 'runtime',
    executor: explicit ? 'session' : defaults?.executorKind ? 'partner' : 'runtime',
    model: chosen ? 'session' : fallback ? 'partner' : 'runtime',
  });
  return Object.freeze({ projectId, sessionUid: b.sessionUid, hostSessionId: b.hostSessionId,
    membershipId: b.membershipId, bindingEpoch, botId: b.botId, roleTitle: b.roleTitle,
    deviceId, executorKind, modelRef: chosen ?? fallback, shareRule: b.shareRule, route, origins });
}
