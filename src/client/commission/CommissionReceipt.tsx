/**
 * m6 · 统一投递回执展示与重试面板。
 *
 * - 只渲染 CommissionReceiptModel（来自真实 initialReceipt / 回执合并），不猜字符串回执；
 * - 重试仅调用 pushOutcomeAsk（/ask），不新建第二条成果需求；
 * - 重试是对「未送达的初始需求」的重新投递：携带结构化 intent='redelivery'，
 *   服务端据此按原成果要求重投（不降级成“只追问/不改稿”，也不当成改稿）；
 *   旧服务忽略该可选字段时仍保持兼容（isRevision:false 的旧语义）；
 * - 重试在途/失败/迟到响应都不假成功：失败保留旧回执并显示真实错误，迟到或卸载后的响应被丢弃；
 * - 重试在途通过 onRetryingChange 透传给父层（弹窗据此锁定完成/叉/Esc，直到本次响应落定，
 *   再按合并后的最终 model 关闭）；重试在途时面板自己的关闭按钮同样不生效。
 */
import { useEffect, useRef, useState } from 'react';
import type { N1OutcomeItem, N1SessionBinding } from '../../shared/stage-n1-contracts.ts';
import { SfButton } from '../components/ui/SfButton.tsx';
import { SfAlertIcon, SfCheckIcon, SfInfoIcon } from '../components/ui/icons.ts';
import { commissionStyles } from './styles.ts';
import { describeRetryReceipt, retryAskText } from './receipt.ts';
import type { CommissionAdapter, CommissionReceiptModel } from './types.ts';

/** `/ask` 的可选结构化意图（非破坏字段扩展；类型定义留给共享契约维护者统一收敛）。 */
export type CommissionRetryIntent = 'redelivery';

export interface CommissionRetryAskInput {
  readonly text: string;
  readonly targetSessionUids: string[];
  readonly isRevision: boolean;
  readonly intent?: CommissionRetryIntent;
}

export interface CommissionReceiptViewProps {
  readonly receipt: CommissionReceiptModel;
  readonly idPrefix?: string;
}

export function CommissionReceiptView({ receipt }: CommissionReceiptViewProps) {
  return (
    <section
      className="sf-commission-receipt"
      aria-label="投递回执"
      data-testid="commission-receipt"
      data-kind={receipt.kind}
      data-tone={receipt.tone}
    >
      <style>{commissionStyles}</style>
      <div className="sf-commission-receipt-hero">
        <span className="sf-commission-receipt-badge" aria-hidden="true">
          {receipt.tone === 'ok'
            ? <SfCheckIcon size={18} />
            : receipt.tone === 'danger' || receipt.tone === 'warn'
              ? <SfAlertIcon size={18} />
              : <SfInfoIcon size={18} />}
        </span>
        <div className="sf-commission-receipt-headtext">
          <h3 className="sf-commission-receipt-title">{receipt.title}</h3>
          <p className="sf-commission-receipt-summary">{receipt.summary}</p>
        </div>
      </div>
      {receipt.outcomeId && <p className="sf-commission-receipt-id">编号：{receipt.outcomeId}</p>}
      {receipt.lines.length > 0 && (
        <ul className="sf-commission-receipt-lines">
          {receipt.lines.map(line => (
            <li
              key={line.sessionUid}
              className="sf-commission-receipt-line"
              data-status={line.status}
              data-session-uid={line.sessionUid}
            >
              <div className="sf-commission-receipt-line-head">
                <span className="sf-commission-receipt-label">{line.label}</span>
                <span className="sf-commission-receipt-status">{line.statusLabel}</span>
              </div>
              {line.message !== line.statusLabel && (
                <span className="sf-commission-receipt-message">{line.message}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function failureText(reason: unknown, fallback: string): string {
  const message = reason instanceof Error && reason.message ? reason.message.trim() : '';
  return message ? message.slice(0, 300) : fallback;
}

export interface CommissionReceiptPanelProps {
  readonly receipt: CommissionReceiptModel;
  readonly adapter: Pick<CommissionAdapter, 'pushOutcomeAsk'>;
  readonly sessions?: readonly N1SessionBinding[];
  readonly onChange?: (next: CommissionReceiptModel) => void;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  /** 重试在途状态透传给父层：为 true 时父层不得关闭或回传首次结果，直到最终回执落定。 */
  readonly onRetryingChange?: (retrying: boolean) => void;
  readonly idPrefix?: string;
  readonly className?: string;
}

export function CommissionReceiptPanel(props: CommissionReceiptPanelProps) {
  const {
    receipt, adapter, sessions = [], onChange, onDismiss, dismissLabel = '知道了',
    onRetryingChange, className,
  } = props;
  const [model, setModel] = useState<CommissionReceiptModel>(receipt);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState('');
  const seq = useRef(0);
  const mounted = useRef(true);
  // 重试在途的同步标记：防止同一批次内的重复点击绕过尚未提交的 retrying 状态。
  const inFlight = useRef(false);
  const onRetryingChangeRef = useRef(onRetryingChange);
  onRetryingChangeRef.current = onRetryingChange;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; seq.current += 1; };
  }, []);
  useEffect(() => {
    setModel(receipt);
    setRetryError('');
  }, [receipt]);

  async function retry() {
    if (inFlight.current || retrying || !adapter.pushOutcomeAsk || !model.outcomeId || model.retrySessionUids.length === 0) return;
    const targets = [...model.retrySessionUids];
    const outcomeId = model.outcomeId;
    const run = ++seq.current;
    inFlight.current = true;
    setRetrying(true);
    setRetryError('');
    // 同步通知父层：重投开始即锁定关闭，不能等 React 下一次渲染才生效。
    onRetryingChangeRef.current?.(true);
    try {
      // 未送达初始需求的重新投递：结构化 intent 让服务端按“原需求重投”处理，
      // 绝不能被 isRevision:false 降级成“只追问/回答问题，不启动改稿”。
      // 保留 isRevision:false（这不是改稿；不重置已成稿状态、不要求交新版）。
      const payload: CommissionRetryAskInput = {
        text: retryAskText({ id: outcomeId, name: model.outcomeName } as N1OutcomeItem),
        targetSessionUids: targets,
        isRevision: false,
        intent: 'redelivery',
      };
      const result = await adapter.pushOutcomeAsk(outcomeId, payload);
      if (!mounted.current || run !== seq.current) return;
      // 回执必须绑定实际对象：返回的成果/项目对不上就忽略，绝不把别条记录的投递结果贴过来。
      if (result?.outcome && result.outcome.id !== outcomeId) {
        setRetryError('返回的回执不属于当前成果需求，已忽略。');
        return;
      }
      if (result?.outcome?.projectId && model.projectId && result.outcome.projectId !== model.projectId) {
        setRetryError('返回的回执不属于当前项目，已忽略。');
        return;
      }
      const next = describeRetryReceipt(model, result?.receipt, targets, sessions);
      setModel(next);
      onChange?.(next);
    } catch (reason) {
      if (!mounted.current || run !== seq.current) return;
      setRetryError(failureText(reason, '重试推送未完成，请稍后重试。'));
    } finally {
      if (run === seq.current) inFlight.current = false;
      if (mounted.current && run === seq.current) {
        setRetrying(false);
        // 只有本次重试的响应（成功合并最终 model / 失败保留旧回执并标错）落定后才解锁父层。
        onRetryingChangeRef.current?.(false);
      }
    }
  }

  const canRetry = !!adapter.pushOutcomeAsk && !!model.outcomeId && model.retrySessionUids.length > 0;
  return (
    <div className={className ? `sf-commission ${className}` : 'sf-commission'} data-testid="commission-receipt-panel">
      <style>{commissionStyles}</style>
      <CommissionReceiptView receipt={model} />
      {canRetry && (
        <div className="sf-commission-receipt-actions">
          <SfButton
            variant="secondary"
            loading={retrying}
            disabled={retrying}
            onClick={() => { void retry(); }}
          >
            {retrying ? '正在重新推送…' : (model.retryLabel ?? '重试推送')}
          </SfButton>
        </div>
      )}
      {retryError && <p className="sf-commission-receipt-alert" role="alert">{retryError}</p>}
      {onDismiss && (
        <div className="sf-commission-receipt-done">
          <SfButton
            variant="ghost"
            size="sm"
            disabled={retrying}
            onClick={() => { if (retrying || inFlight.current) return; onDismiss(); }}
          >
            {dismissLabel}
          </SfButton>
        </div>
      )}
    </div>
  );
}
