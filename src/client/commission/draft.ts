/**
 * m6 · 成果需求统一表单的纯逻辑（无 React / 无宿主依赖）。
 *
 * 同一份 draft 供三个入口使用：
 *  - 现场：现场弹窗提交 name/spec/teamSessionUids；
 *  - 项目跟进 RequirementForm：保留原字段与按钮语义；
 *  - 右侧栏 OutcomeRequestDialog：继续引用 RequirementForm。
 *
 * 约定：
 *  - 画幅默认「不限定」＝ ''，不再把 16:9 硬塞进代码/方案类需求；
 *  - 参考说明只有展开且非空才写入 spec（折叠不泄漏隐藏字段）；
 *  - 编辑已有需求时把本模块追加的尾部结构化行（参考说明/画幅参考）解析回受控字段，
 *    保存时按当前字段重新合成并替换旧行，绝不叠加冲突行；无画幅保持不限定、参考收起不写入；
 *  - 只把当前仍绑定且可投递的会话放进 teamSessionUids；已解绑/不可用的已选会话显式告警，不静默吞掉。
 */
import type { N1OutcomeCreateInput, N1SessionBinding } from '../../shared/stage-n1-contracts.ts';
import type {
  CommissionDraft, CommissionFieldErrors, CommissionRatio,
} from './types.ts';

export const COMMISSION_RATIO_VALUES: readonly CommissionRatio[] = Object.freeze(['', '16:9', '1:1', '9:16', '2:3', '21:9'] as const);

export const COMMISSION_RATIO_LABELS: Readonly<Record<CommissionRatio, string>> = Object.freeze({
  '': '不限定',
  '16:9': '横画幅 16:9',
  '1:1': '方画幅 1:1',
  '9:16': '竖画幅 9:16',
  '2:3': '竖画幅 2:3',
  '21:9': '宽银幕 21:9',
});

export interface CommissionRatioOption {
  readonly value: CommissionRatio;
  readonly label: string;
  /** 真实比例小方块的形状类别，供按钮画图形，不靠文字猜。 */
  readonly shape: 'free' | 'wide' | 'square' | 'portrait' | 'cinema';
}

export const COMMISSION_RATIO_OPTIONS: readonly CommissionRatioOption[] = Object.freeze([
  { value: '', label: '不限定', shape: 'free' },
  { value: '16:9', label: '横画幅 16:9', shape: 'wide' },
  { value: '1:1', label: '方画幅 1:1', shape: 'square' },
  { value: '9:16', label: '竖画幅 9:16', shape: 'portrait' },
  { value: '2:3', label: '竖画幅 2:3', shape: 'portrait' },
  { value: '21:9', label: '宽银幕 21:9', shape: 'cinema' },
] as const);

export function commissionRatioLabel(ratio: CommissionRatio): string {
  return COMMISSION_RATIO_LABELS[ratio] ?? String(ratio);
}

function uniqueStrings(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values ?? []) {
    if (typeof value !== 'string' || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** 归一化外部输入，避免旧草稿缺字段或带非法 ratio 破坏受控值。 */
export function createCommissionDraft(initial: Partial<CommissionDraft> = {}): CommissionDraft {
  const ratio = initial.ratio && COMMISSION_RATIO_VALUES.includes(initial.ratio) ? initial.ratio : '';
  const refNote = typeof initial.refNote === 'string' ? initial.refNote : '';
  return {
    name: typeof initial.name === 'string' ? initial.name : '',
    spec: typeof initial.spec === 'string' ? initial.spec : '',
    teamSessionUids: uniqueStrings(initial.teamSessionUids),
    ratio,
    refNote,
    refOpen: initial.refOpen ?? refNote.trim().length > 0,
  };
}

/** 保留现场旧行为：取需求说明第一行（去引号、最多 60 字）作为名称草稿；找不到时给默认名。 */
export function deriveOutcomeName(spec: string): string {
  const firstLine = String(spec ?? '').split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0) ?? '';
  const cleaned = firstLine.replace(/^[「『"']+|[」』"']+$/g, '').trim();
  const name = cleaned.length > 60 ? cleaned.slice(0, 60) : cleaned;
  return name || '新的成果需求';
}

/** 把受控字段合成最终提交的 spec：正文 +（展开且非空）参考说明 +（选了画幅）画幅参考。 */
export function composeCommissionSpec(draft: Pick<CommissionDraft, 'spec' | 'ratio' | 'refNote' | 'refOpen'>): string {
  const parts: string[] = [draft.spec.trim()];
  if (draft.refOpen) {
    const ref = draft.refNote.trim();
    if (ref) parts.push(`参考说明：${ref}`);
  }
  if (draft.ratio) parts.push(`画幅参考：${commissionRatioLabel(draft.ratio)}`);
  return parts.filter(part => part.length > 0).join('\n');
}

/** 宿主新增的 hostArchived 仅作可选字段读取；当前契约用 hostArchived 或 status==='archived' 表达归档。 */
export function sessionHostArchived(session: N1SessionBinding): boolean {
  return (session as N1SessionBinding & { hostArchived?: boolean }).hostArchived === true || session.status === 'archived';
}

/** 后端投递前置过滤同口径：有 hostSessionId、未归档、status ∈ idle/active/opening。 */
export function sessionDeliverable(session: N1SessionBinding): boolean {
  return !!session.hostSessionId && !sessionHostArchived(session)
    && ['idle', 'active', 'opening'].includes(session.status);
}

export function sessionDisplayLabel(session: N1SessionBinding): string {
  return [session.botName, session.name].filter(Boolean).join(' · ') || session.sessionUid;
}

const ROLE_TEXT: Readonly<Record<string, string>> = Object.freeze({ pm: '项目经理', leader: '负责人', worker: '执行成员' });

export function sessionRoleText(session: Pick<N1SessionBinding, 'roleKey' | 'roleLabel' | 'roleTitle'>): string {
  const key = session.roleKey as string | null | undefined;
  if (key && ROLE_TEXT[key]) return ROLE_TEXT[key]!;
  const fallback = [session.roleLabel, session.roleTitle].find(text => typeof text === 'string' && text.trim().length > 0);
  return fallback ? fallback.trim() : '执行成员';
}

/** 会话不可投递时的可见原因（不隐藏，也不假称可投递）。 */
export function sessionUnavailableReason(session: N1SessionBinding): string {
  if (sessionHostArchived(session)) return '已归档，不会投递';
  if (!session.hostSessionId) return '缺少宿主会话，不会投递';
  if (!['idle', 'active', 'opening'].includes(session.status)) return '状态不可用，不会投递';
  return '';
}

/** 展示排序：项目经理 → 负责人 → 执行成员，其余保持原顺序（稳定排序）。 */
export function sortCommissionSessions(sessions: readonly N1SessionBinding[]): N1SessionBinding[] {
  const rank = (s: N1SessionBinding): number => s.roleKey === 'pm' ? 0 : s.roleKey === 'leader' ? 1 : s.roleKey === 'worker' ? 2 : 3;
  return sessions.map((session, index) => ({ session, index }))
    .sort((a, b) => rank(a.session) - rank(b.session) || a.index - b.index)
    .map(entry => entry.session);
}

export interface CommissionTeamResolution {
  /** 实际会写进 teamSessionUids 的会话（当前项目仍绑定且可投递）。 */
  selected: string[];
  /** 草稿里选了、但项目中已不存在/已解绑的 uid。 */
  missing: string[];
  /** 草稿里选了、仍在项目里但当前不可投递（已归档/状态不可用）的 uid。 */
  unavailable: string[];
}

/** 显式解析草稿已选会话：用于提交与表单告警，绝不悄悄用空数组顶替。 */
export function resolveCommissionTeam(
  selectedUids: readonly string[],
  sessions: readonly N1SessionBinding[],
): CommissionTeamResolution {
  const byUid = new Map(sessions.map(session => [session.sessionUid, session] as const));
  const result: CommissionTeamResolution = { selected: [], missing: [], unavailable: [] };
  for (const uid of uniqueStrings(selectedUids)) {
    const session = byUid.get(uid);
    if (!session) result.missing.push(uid);
    else if (!sessionDeliverable(session)) result.unavailable.push(uid);
    else result.selected.push(uid);
  }
  return result;
}

export interface CommissionValidation {
  ok: boolean;
  errors: CommissionFieldErrors;
}

export function validateCommissionDraft(draft: Pick<CommissionDraft, 'name' | 'spec'>): CommissionValidation {
  const errors: CommissionFieldErrors = {};
  const name = draft.name.trim();
  const spec = draft.spec.trim();
  if (!name) errors.name = '请填写成果名称。';
  else if (name.length > 200) errors.name = '成果名称不能超过 200 字。';
  if (!spec) errors.spec = '请填写交付要求与验收约定，写清想要什么、什么样算做好。';
  else if (spec.length > 100_000) errors.spec = '交付要求与验收约定不能超过 100000 字。';
  return { ok: Object.keys(errors).length === 0, errors };
}

/** 生成 POST/PATCH body：只含后端契约的三个字段，不夹带画幅/参考等私有扩展。 */
export function buildCommissionInput(
  draft: CommissionDraft,
  sessions: readonly N1SessionBinding[],
): N1OutcomeCreateInput {
  const team = resolveCommissionTeam(draft.teamSessionUids, sessions);
  return {
    name: draft.name.trim(),
    spec: composeCommissionSpec(draft),
    teamSessionUids: team.selected,
  };
}

export interface ParsedCommissionSpec {
  /** 去掉尾部由本模块写入的「参考说明/画幅参考」行后的正文。 */
  readonly body: string;
  readonly ratio: CommissionRatio;
  readonly refNote: string;
  readonly hasRatio: boolean;
  readonly hasRefNote: boolean;
}

/**
 * 解析既有 spec 末尾的结构化附加行（参考说明：… / 画幅参考：…）。
 *
 * 只认尾部连续且值可识别的行，绝不改动正文中间或无法识别的用户文本：
 *  - 只回填最后一个可识别的画幅/参考行，多个旧行也一并从正文剥离（保存时只重写当前字段一次）；
 *  - 无画幅行 → ratio=''（不限定）；无参考行（或参考为空）→ refNote=''、不展开；
 *  - 无法识别的行保留在正文里，宁可回显也不静默丢用户内容。
 */
export function parseCommissionSpec(spec: string): ParsedCommissionSpec {
  const raw = typeof spec === 'string' ? spec : '';
  const lines = raw.split(/\r?\n/);
  let end = lines.length;
  let ratio: CommissionRatio = '';
  let refNote = '';
  let hasRatio = false;
  let hasRefNote = false;
  const skipTrailingBlank = (): void => {
    while (end > 0 && (lines[end - 1] ?? '').trim() === '') end -= 1;
  };
  skipTrailingBlank();
  while (end > 0) {
    const line = (lines[end - 1] ?? '').trim();
    if (line.startsWith('画幅参考：')) {
      const value = line.slice('画幅参考：'.length).trim();
      const match = COMMISSION_RATIO_VALUES.find(candidate => candidate !== '' && (candidate === value || COMMISSION_RATIO_LABELS[candidate] === value));
      if (!match) break;
      // 取最后写入（最靠右）的一条为当前值；更早的重复旧行一并剥离，保存时只重写一行。
      if (!hasRatio) {
        ratio = match;
        hasRatio = true;
      }
      end -= 1;
      skipTrailingBlank();
      continue;
    }
    if (line.startsWith('参考说明：')) {
      const value = line.slice('参考说明：'.length).trim();
      if (!value) break;
      if (!hasRefNote) {
        refNote = value;
        hasRefNote = true;
      }
      end -= 1;
      skipTrailingBlank();
      continue;
    }
    break;
  }
  if (!hasRatio && !hasRefNote) {
    return { body: raw, ratio: '', refNote: '', hasRatio: false, hasRefNote: false };
  }
  return { body: lines.slice(0, end).join('\n'), ratio, refNote, hasRatio, hasRefNote };
}

/** 编辑已有需求时，草稿来自真实记录：回填可识别的画幅/参考字段，正文不含旧附加行。 */
export function draftFromOutcome(item: Pick<N1OutcomeCreateInput, 'name' | 'spec' | 'teamSessionUids'>): CommissionDraft {
  const parsed = parseCommissionSpec(item.spec);
  return createCommissionDraft({
    name: item.name,
    spec: parsed.body,
    teamSessionUids: [...item.teamSessionUids],
    ratio: parsed.ratio,
    refNote: parsed.refNote,
    refOpen: parsed.hasRefNote,
  });
}
