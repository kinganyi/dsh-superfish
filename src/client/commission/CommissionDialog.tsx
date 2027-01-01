/**
 * m6 · 现场/独立弹窗可直接复用的成果需求对话框（受控草稿 + 统一字段 + 统一回执）。
 *
 * 流程：
 *  表单 → 校验 → adapter.createOutcome()（真实记录）→ 回执（initialReceipt 可缺省 = 未确认）
 *  回执页重试 → adapter.pushOutcomeAsk()（/ask，只重新投递，绝不第二次创建记录）
 *  创建失败 → 留在表单，草稿一字不动，role=alert 显示真实错误
 *  编辑场景不走本组件（RequirementForm item 分支仅 update，不投递）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { N1OutcomeItem, N1SessionBinding } from '../../shared/stage-n1-contracts.ts';
import { SfLoading } from '../components/SfLoading.tsx';
import { SfButton } from '../components/ui/SfButton.tsx';
import { SfDialog } from '../components/ui/SfDialog.tsx';
import { CommissionFields } from './CommissionFields.tsx';
import { CommissionReceiptPanel } from './CommissionReceipt.tsx';
import {
  buildCommissionInput, createCommissionDraft, resolveCommissionTeam, validateCommissionDraft,
} from './draft.ts';
import { describeInitialReceipt } from './receipt.ts';
import { commissionStyles } from './styles.ts';
import type {
  CommissionAdapter, CommissionBindingAdapter, CommissionDraft, CommissionFieldErrors, CommissionReceiptModel,
} from './types.ts';

/** 关闭回执时交给外层的最终真实结果：model 已合并所有 /ask 重投后的最终逐会话状态。 */
export interface CommissionFinalResult {
  readonly outcome: N1OutcomeItem;
  readonly model: CommissionReceiptModel;
}

export interface CommissionDialogProps {
  readonly open: boolean;
  readonly projectId: string;
  readonly projectName?: string;
  /** 受控草稿：调用方持有；未成功创建前关闭不应清空。 */
  readonly draft: CommissionDraft;
  readonly onDraftChange: (next: CommissionDraft) => void;
  /** 当前项目真实已绑定会话（多选来源）。 */
  readonly sessions: readonly N1SessionBinding[];
  readonly adapter: CommissionAdapter;
  /** 内联绑定/刷新后回传合并后的真实会话列表，调用方据此更新自己的项目 store。 */
  readonly onSessionsChange?: (sessions: N1SessionBinding[]) => void;
  /** 可选：调用方自己的“新建会话”弹窗入口；不传则隐藏该按钮。 */
  readonly onNewSession?: () => void;
  /** 成果需求记录真实创建成功后调用一次；item 原样携带 initialReceipt（旧服无该字段）。 */
  readonly onSaved?: (item: N1OutcomeItem) => void;
  /**
   * 回执页点“完成”/叉/Esc 时先调用（调用方在此清草稿或按最终回执给提示），随后 onClose()。
   * final 携带当前真实最终回执模型（重试成功后为合并后的 running/queued/failed 等）；
   * 尚未真实创建/无回执模型时为 null，绝不拿首次失败回执冒充最终结果。
   */
  readonly onDone?: (final: CommissionFinalResult | null) => void;
  readonly onClose: () => void;
  readonly title?: string;
  readonly subtitle?: string;
  readonly width?: number;
  /** 外层数据装载期在同一 SfDialog 内展示加载态（不改变内部 phase/竞态状态机）。 */
  readonly loading?: boolean;
  /** 外层项目数据读取失败时的可见错误与重试入口（与装载/表单共用同一 SfDialog 面板）。 */
  readonly loadError?: string | null;
  readonly onRetryLoad?: () => void;
  readonly idPrefix?: string;
  readonly submitLabel?: string;
  readonly emptyHint?: ReactNode;
}

function failureText(reason: unknown, fallback: string): string {
  const message = reason instanceof Error && reason.message ? reason.message.trim() : '';
  return message ? message.slice(0, 300) : fallback;
}

export function CommissionDialog(props: CommissionDialogProps) {
  const {
    open, projectId, projectName, draft, onDraftChange, sessions, adapter,
    onSessionsChange, onNewSession, onSaved, onDone, onClose,
    title = '提出成果需求', width = 780, loading = false, loadError = null, onRetryLoad,
    idPrefix = 'sf-commission-dialog', submitLabel = '创建需求', emptyHint,
  } = props;
  const [phase, setPhase] = useState<'form' | 'receipt'>('form');
  const [outcome, setOutcome] = useState<N1OutcomeItem | null>(null);
  const [model, setModel] = useState<CommissionReceiptModel | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [binding, setBinding] = useState(false);
  // 回执面板的 /ask 重投在途状态：必须由父层持有并纳入 locked，
  // 否则重试中点「完成」/叉/Esc 会关闭弹窗并把首次失败回执当成最终结果回传。
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<CommissionFieldErrors>({});
  const seq = useRef(0);
  const mounted = useRef(true);
  const retryingRef = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; seq.current += 1; };
  }, []);

  // 每次重新打开回到表单态；未完成创建时的旧请求（迟到响应）一并作废。
  useEffect(() => {
    if (!open) return;
    seq.current += 1;
    setPhase('form');
    setOutcome(null);
    setModel(null);
    setSubmitting(false);
    setBinding(false);
    retryingRef.current = false;
    setRetrying(false);
    setError('');
    setFieldErrors({});
  }, [open]);

  // 切项目：上一项目的在途响应、回执与错误全部作废，避免把 A 项目的记录/回执挂到 B 项目。
  useEffect(() => {
    seq.current += 1;
    setPhase('form');
    setOutcome(null);
    setModel(null);
    setSubmitting(false);
    setBinding(false);
    retryingRef.current = false;
    setRetrying(false);
    setError('');
    setFieldErrors({});
  }, [projectId]);

  const locked = submitting || binding || retrying;
  /** 同步判定：重投开始的回调先于 React 提交，用 ref 兜住同一批次内的关闭请求。 */
  const isLocked = (): boolean => locked || retryingRef.current;

  function handleRetryingChange(next: boolean): void {
    retryingRef.current = next;
    setRetrying(next);
  }

  function dismiss() {
    if (isLocked()) return;
    onClose();
  }

  async function submit() {
    if (locked) return;
    const validation = validateCommissionDraft(draft);
    setFieldErrors(validation.errors);
    if (!validation.ok) return;
    const input = buildCommissionInput(draft, sessions);
    const targets = [...input.teamSessionUids];
    const run = ++seq.current;
    setSubmitting(true);
    setError('');
    try {
      const result = await adapter.createOutcome(projectId, input);
      // 迟到/卸载后的响应不得改 UI、不得调用 onSaved 假报成功。
      if (!mounted.current || run !== seq.current) return;
      // 回执必须绑定真实项目与对象：返回的记录不属于当前项目时不当作成功。
      if (!result || !result.id || result.projectId !== projectId) {
        setError('服务返回的成果记录不属于当前项目，未确认创建结果，请核对后再操作。');
        return;
      }
      const next = describeInitialReceipt(result, targets, sessions);
      setOutcome(result);
      setModel(next);
      setPhase('receipt');
      onSaved?.(result);
    } catch (reason) {
      if (!mounted.current || run !== seq.current) return;
      setError(failureText(reason, '未能确认操作结果，请核对后重试。'));
    } finally {
      if (mounted.current && run === seq.current) setSubmitting(false);
    }
  }

  /**
   * 记录已创建后，无论点“完成”、点叉还是按 Escape，都清掉草稿，避免重开后再建一条重复记录。
   * 同时把内核此刻持有的**最终**回执模型（已含重试合并结果）回传外层，外层不得再用首次
   * initialReceipt 判定 ok/warn（否则重试成功后仍误报首次失败）。
   * 重投在途时（locked 或 retryingRef）一律不关闭、不回传，等本次响应把最终 model 落定后再关。
   */
  function closeAfterReceipt() {
    if (isLocked()) return;
    const final: CommissionFinalResult | null = outcome && model && model.outcomeId === outcome.id
      ? { outcome, model }
      : null;
    if (onDone) onDone(final);
    else onDraftChange(createCommissionDraft());
    onClose();
  }

  function finish() {
    if (isLocked()) return;
    closeAfterReceipt();
  }

  const bindingAdapter: CommissionBindingAdapter | undefined = adapter.listCandidateSessions && adapter.bindProjectSessions && adapter.listProjectSessions
    ? {
        listCandidateSessions: () => adapter.listCandidateSessions!(projectId),
        bindProjectSessions: hostSessionIds => adapter.bindProjectSessions!(projectId, { hostSessionIds }),
        listProjectSessions: () => adapter.listProjectSessions!(projectId),
      }
    : undefined;

  const subtitle = props.subtitle ?? projectName;
  const deliverTargetCount = resolveCommissionTeam(draft.teamSessionUids, sessions).selected.length;

  const footer = phase === 'form' ? (
    <>
      <SfButton variant="secondary" disabled={locked} onClick={dismiss}>取消</SfButton>
      <SfButton variant="primary" loading={submitting} disabled={locked} onClick={() => { void submit(); }}>
        {submitting ? '正在提交…' : (deliverTargetCount > 0 ? '提交并投递' : submitLabel)}
      </SfButton>
    </>
  ) : (
    <SfButton variant="primary" disabled={locked} onClick={finish}>完成</SfButton>
  );

  return (
    <SfDialog
      open={open}
      title={title}
      subtitle={subtitle}
      width={width}
      layoutKind="editor"
      panelClassName="sf-commission-dialog"
      panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
      dismissOnBackdrop={false}
      onClose={() => {
        if (isLocked()) return;
        if (phase === 'receipt') { closeAfterReceipt(); return; }
        onClose();
      }}
      onRequestClose={() => !isLocked()}
      footer={loading ? undefined : loadError ? (
        <SfButton variant="secondary" disabled={locked} onClick={dismiss}>取消</SfButton>
      ) : footer}
    >
      <div className="sf-commission">
        <style>{commissionStyles}</style>
        {loading ? (
          <div data-testid="outcome-request-loading" aria-busy="true" style={{ padding: '8px 0' }}>
            <SfLoading label="正在读取项目信息…" variant="inline" />
          </div>
        ) : loadError ? (
          <div className="sf-commission-alert" role="alert">
            <span className="sf-commission-grow">{loadError}</span>
            <SfButton variant="secondary" size="sm" onClick={() => onRetryLoad?.()}>重试</SfButton>
          </div>
        ) : phase === 'form' || !model ? (
          <>
            <CommissionFields
              draft={draft}
              onChange={next => { setFieldErrors({}); onDraftChange(next); }}
              sessions={sessions}
              disabled={submitting}
              errors={fieldErrors}
              idPrefix={idPrefix}
              adapter={bindingAdapter}
              onSessionsChange={onSessionsChange}
              onBindingChange={setBinding}
              onNewSession={onNewSession}
              emptyHint={emptyHint}
            />
            {error && <div className="sf-commission-alert" role="alert">{error}</div>}
          </>
        ) : (
          <CommissionReceiptPanel
            receipt={model}
            adapter={adapter}
            sessions={sessions}
            onChange={setModel}
            onRetryingChange={handleRetryingChange}
            idPrefix={idPrefix}
          />
        )}
      </div>
    </SfDialog>
  );
}
