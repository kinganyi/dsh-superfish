/**
 * m6 · 右侧栏「项目成果 → 提出成果需求」统一弹窗（IN-010 #11 / task-54）。
 *
 * 复用 commission/CommissionDialog 统一内核：受控草稿 + 统一字段 + 真实创建 + 统一回执 + `/ask` 重推。
 * 只替换右栏自己的传输/装载层，不再包一层 SfDialog（避免叠弹窗），也不再引用旧 RequirementForm。
 *
 * 与右栏父组件（tabs-outcomes）的约定：`onSaved(result)` 会立刻关闭本弹窗并刷新列表/给出提示。
 * 因此：
 *  - 首次回执没有失败/未确认（全部 running、仅入队、或未选会话只保存）时，创建成功后立即把真实
 *    创建结果交回 `onSaved`，父层按其 initialReceipt 如实提示并刷新；
 *  - 首次回执存在投递失败或结果未确认时，绝不立刻调用 `onSaved`（否则回执与 `/ask` 重试会被关闭
 *    吞掉）：留在本弹窗回执页，逐会话展示真实原因；重试只走 `POST /n1/outcomes/:id/ask`，绝不再次
 *    创建记录；用户点「完成」/关闭（X、Escape）时才把「最终真实结果」交回 `onSaved`，由父层刷新列表；
 *  - 已建记录若因切项目/卸载而离开回执页，也会在离开前如实回传，避免丢掉刷新；
 *  - 切换项目时旧项目的迟到创建响应由 CommissionDialog 的 projectId/卸载保护作废，绝不误报成功。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { SfLoading } from '../components/SfLoading.tsx';
import { SfDialog } from '../components/ui/SfDialog.tsx';
import { createStageN1Clients } from '../stage-n1/api-client.ts';
import { userFacingFailure } from '../utils/errorText.ts';
import { CommissionDialog } from '../commission/CommissionDialog.tsx';
import type { CommissionFinalResult } from '../commission/CommissionDialog.tsx';
import { describeInitialReceipt, describeRetryReceipt } from '../commission/receipt.ts';
import { createCommissionDraft } from '../commission/draft.ts';
import type { CommissionAdapter, CommissionDraft, CommissionReceiptModel } from '../commission/types.ts';
import type {
  N1OutcomeItem, N1ProjectDetail, N1ProjectSettings, N1PushReceipt, N1SessionBinding,
} from '../../shared/stage-n1-contracts.ts';

interface OutcomeRequestData {
  readonly project: N1ProjectDetail;
  readonly sessions: N1SessionBinding[];
  readonly settings: N1ProjectSettings;
  readonly outcomes: N1OutcomeItem[];
}

interface PendingCreate {
  readonly projectId: string;
  readonly targets: string[];
  readonly sessions: readonly N1SessionBinding[];
}

const alertBox = {
  display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' as const,
  padding: '10px 12px', borderRadius: 8, fontSize: 15,
  border: '1px solid var(--sf-danger-border)', background: 'var(--sf-danger-soft)',
  color: 'var(--sf-danger)',
};

/**
 * 构造交给父层 onSaved 的「最终结果」：
 *  - 从未走过 `/ask` 重试 → 原样交回真实创建结果（initialReceipt 只来自服务端，不加工）；
 *  - 重试过且所有会话都有明确结果 → 按逐会话最终状态汇总回执，并绑定成果编号/项目；
 *  - 重试后仍有未确认会话 → 不伪造回执，去掉 initialReceipt 让父层按「投递结果未确认」如实提示。
 */
export function finalOutcomeOf(
  created: N1OutcomeItem,
  model: CommissionReceiptModel | null,
  retried: boolean,
): N1OutcomeItem {
  if (!retried || !model || model.outcomeId !== created.id) return created;
  const lines = model.lines;
  if (lines.length === 0 || lines.some(line => line.status === 'unknown')) {
    const { initialReceipt: _unconfirmed, ...rest } = created as N1OutcomeItem & { initialReceipt?: unknown };
    return rest as N1OutcomeItem;
  }
  const perSession: N1PushReceipt['perSession'] = lines.map(line => ({
    sessionUid: line.sessionUid,
    status: line.status as N1PushReceipt['perSession'][number]['status'],
    message: line.message,
  }));
  const receipt: N1PushReceipt = {
    requestedCount: perSession.length,
    confirmedRunningCount: perSession.filter(entry => entry.status === 'running').length,
    queuedUnconfirmedCount: perSession.filter(entry => entry.status === 'queued_unconfirmed').length,
    failedCount: perSession.filter(entry => entry.status === 'failed').length,
    perSession,
    honestSummary: model.summary,
  };
  return { ...created, initialReceipt: receipt } as N1OutcomeItem;
}

export function OutcomeRequestDialog({ projectId, onClose, onSaved }: {
  projectId: string | null;
  onClose: () => void;
  onSaved: (result: N1OutcomeItem) => void;
}) {
  // 每次打开都使用独立的读缓存命名空间：关闭后再次打开不会沿用旧项目数据。
  const [client] = useState(() => createStageN1Clients({ baseUrl: '/superfish/api' }).projectClient);
  const [data, setData] = useState<OutcomeRequestData | null>(null);
  const [loadError, setLoadError] = useState<{ projectId: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<CommissionDraft>(() => createCommissionDraft());

  // 已真实创建、但尚未交回父层 onSaved 的记录（同一弹窗生命周期内只有一条）。
  const createdRef = useRef<N1OutcomeItem | null>(null);
  const reportedRef = useRef(false);
  const retriedRef = useRef(false);
  const receiptModelRef = useRef<CommissionReceiptModel | null>(null);
  const createdSessionsRef = useRef<readonly N1SessionBinding[]>([]);
  const createdTargetsRef = useRef<readonly string[]>([]);
  const pendingCreateRef = useRef<PendingCreate | null>(null);
  const sessionsRef = useRef<readonly N1SessionBinding[]>([]);
  sessionsRef.current = data?.sessions ?? [];

  // 始终指向最新渲染的回传逻辑（onSaved 可能随父层重渲染变化）。
  const finalizeRef = useRef<(final?: CommissionFinalResult | null) => void>(() => {});
  finalizeRef.current = (final) => {
    const created = createdRef.current;
    if (!created || reportedRef.current) return;
    reportedRef.current = true;
    // 优先使用统一弹窗回传的最终 model（与现场同一份最终真实回执）；卸载兜底时退回
    // 适配器在本次生命周期内合并出的 receiptModelRef，绝不读首次失败回执冒充最终结果。
    const finalModel = final && final.outcome && final.outcome.id === created.id && final.model.outcomeId === created.id
      ? final.model
      : receiptModelRef.current;
    onSaved(finalOutcomeOf(created, finalModel, retriedRef.current));
  };

  // 开启/装载：保留原四件套并发读取（项目、会话、设置、成果）与失败重试。
  useEffect(() => {
    setData(null);
    setLoadError(null);
    setDraft(createCommissionDraft());
    if (!projectId) return;
    let cancelled = false;
    const current = projectId;
    Promise.all([
      client.getProject(current),
      client.listProjectSessions(current),
      client.getProjectSettings(current),
      client.listOutcomes(current),
    ]).then(([project, sessions, settings, outcomes]) => {
      if (cancelled) return;
      setData({ project, sessions, settings, outcomes });
    }, reason => {
      if (cancelled) return;
      setLoadError({ projectId: current, message: userFacingFailure(reason, '项目信息加载失败') });
    });
    return () => { cancelled = true; };
  }, [client, projectId, attempt]);

  // 切项目/卸载：已建好但尚未回传的记录先如实交回（避免丢刷新）；在途创建由 CommissionDialog 的 projectId/卸载保护作废。
  useEffect(() => {
    return () => {
      finalizeRef.current();
      createdRef.current = null;
      reportedRef.current = false;
      retriedRef.current = false;
      receiptModelRef.current = null;
      pendingCreateRef.current = null;
    };
  }, [projectId]);

  const adapter = useMemo<CommissionAdapter>(() => ({
    createOutcome: async (pid, input) => {
      const targets = [...input.teamSessionUids];
      const sessions = [...sessionsRef.current];
      const result = await client.createOutcome(pid, input);
      // 只有本次提交（项目、请求体）与真实返回绑定：供 onSaved 时重建统一回执模型。
      pendingCreateRef.current = { projectId: pid, targets, sessions };
      return result;
    },
    pushOutcomeAsk: async (outcomeId, input) => {
      const result = await client.pushOutcomeAsk(outcomeId, input);
      const created = createdRef.current;
      const outcome = result?.outcome;
      // 与 CommissionReceiptPanel 相同的绑定校验：对象/项目对不上时面板会忽略，这里也不合并。
      const mismatched = !!outcome && (
        outcome.id !== outcomeId
        || (!!outcome.projectId && !!created?.projectId && outcome.projectId !== created.projectId)
      );
      if (created && created.id === outcomeId && !mismatched && !reportedRef.current) {
        const previous = receiptModelRef.current
          ?? describeInitialReceipt(created, createdTargetsRef.current, createdSessionsRef.current);
        receiptModelRef.current = describeRetryReceipt(
          previous, result?.receipt, input.targetSessionUids, createdSessionsRef.current,
        );
        retriedRef.current = true;
      }
      return result;
    },
    listCandidateSessions: pid => client.listCandidateSessions(pid),
    bindProjectSessions: (pid, input) => client.bindProjectSessions(pid, input),
    listProjectSessions: pid => client.listProjectSessions(pid),
  }), [client]);

  /**
   * 真实创建成功（已通过 CommissionDialog 的项目/编号校验）时绑定回执：
   *  - 需要重试（存在失败或未确认会话）→ 留在回执页，等待用户重试/完成；
   *  - 不需要重试 → 交回父层（父层会关闭并如实提示/刷新）。
   */
  function handleCreated(item: N1OutcomeItem): void {
    const pending = pendingCreateRef.current;
    const targets = pending && pending.projectId === projectId ? pending.targets : [...item.teamSessionUids];
    const sessions = pending && pending.projectId === projectId ? pending.sessions : sessionsRef.current;
    createdRef.current = item;
    reportedRef.current = false;
    retriedRef.current = false;
    createdSessionsRef.current = sessions;
    createdTargetsRef.current = targets;
    receiptModelRef.current = describeInitialReceipt(item, targets, sessions);
    if (receiptModelRef.current.retrySessionUids.length === 0) {
      finalizeRef.current();
      setDraft(createCommissionDraft());
    }
  }

  function patchSessions(next: N1SessionBinding[]): void {
    setData(previous => previous && previous.project.id === projectId ? { ...previous, sessions: next } : previous);
  }

  const current = projectId && data && data.project.id === projectId ? data : null;

  if (current && projectId) {
    return (
      <CommissionDialog
        key={projectId}
        open
        projectId={projectId}
        title="提出成果需求"
        subtitle={`${current.project.name} · 提交即创建成果需求记录；选择承接会话会立即投递，投递结果逐项如实回执，投递失败可单独重试推送（不会新建第二条记录）。`}
        draft={draft}
        onDraftChange={setDraft}
        sessions={current.sessions}
        adapter={adapter}
        onSessionsChange={patchSessions}
        onSaved={handleCreated}
        onDone={(final) => {
          // 回执页「完成」：先把最终真实结果交给父层，再清草稿（随后 CommissionDialog 会调用 onClose）。
          finalizeRef.current(final);
          setDraft(createCommissionDraft());
        }}
        onClose={onClose}
      />
    );
  }

  const errorForCurrent = !!projectId && loadError && loadError.projectId === projectId ? loadError.message : '';

  // 读取项目期间的轻量加载提示：不提前占用角色 dialog —— 数据到达后由统一的 CommissionDialog
  // 接管（同一个弹窗内核，不与外层 SfDialog 叠层）。读取失败/未关联项目仍由下方 SfDialog 承载。
  if (projectId && !current && !errorForCurrent) {
    return (
      <div data-testid="outcome-request-loading" aria-busy="true"
        style={{ position: 'fixed', left: '50%', top: '38%', transform: 'translate(-50%, -50%)', zIndex: 1205, minWidth: 280, maxWidth: 'calc(100vw - 32px)', boxSizing: 'border-box', padding: '16px 20px', borderRadius: 14, border: '1px solid var(--sf-border)', background: 'var(--sf-surface)', color: 'var(--sf-ink)', boxShadow: 'var(--sf-shadow-md)', fontSize: 15 }}>
        <strong style={{ display: 'block', fontSize: 17, marginBottom: 6 }}>提出成果需求</strong>
        <SfLoading label="正在读取项目信息…" variant="inline" />
      </div>
    );
  }

  return (
    <SfDialog open layoutKind="editor" title="提出成果需求" width={680}
      panelClassName="pf-root pf-pop pf-outcome-request" panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
      dismissOnBackdrop={false}
      onRequestClose={() => true}
      onClose={() => onClose()}>
      <div className="pf-dialog-body">
        {!projectId ? (
          <p className="pf-hint" role="status" style={{ fontSize: 15 }}>当前会话尚未关联项目，关联项目后即可提出成果需求。</p>
        ) : errorForCurrent ? (
          <div role="alert" style={alertBox}>
            <span style={{ fontSize: 15 }}>{errorForCurrent}</span>
            <button type="button" className="sf-btn sf-btn-sm" style={{ fontSize: 15 }}
              onClick={() => { setLoadError(null); setAttempt(value => value + 1); }}>重试</button>
          </div>
        ) : null}
      </div>
    </SfDialog>
  );
}
