/**
 * m6 · 成果需求统一内核出口。
 *
 * 现场弹窗直接使用 `<CommissionDialog ... />` + `createCommissionDraft`；
 * 项目跟进/右侧栏的 RequirementForm 复用 CommissionFields 与这里的纯函数；
 * 统一回执视图与重试用 `<CommissionReceiptPanel receipt adapter onChange onDismiss />`。
 */
export { CommissionFields, type CommissionFieldsProps } from './CommissionFields.tsx';
export { CommissionDialog, type CommissionDialogProps } from './CommissionDialog.tsx';
export {
  CommissionReceiptPanel, CommissionReceiptView,
  type CommissionReceiptPanelProps, type CommissionReceiptViewProps,
} from './CommissionReceipt.tsx';
export {
  COMMISSION_RATIO_LABELS, COMMISSION_RATIO_OPTIONS, COMMISSION_RATIO_VALUES,
  buildCommissionInput, commissionRatioLabel, composeCommissionSpec, createCommissionDraft,
  deriveOutcomeName, draftFromOutcome, resolveCommissionTeam, sessionDeliverable, sessionDisplayLabel,
  sessionHostArchived, sessionRoleText, sessionUnavailableReason, sortCommissionSessions,
  validateCommissionDraft,
  type CommissionRatioOption, type CommissionTeamResolution, type CommissionValidation,
} from './draft.ts';
export {
  describeEditReceipt, describeInitialReceipt, describeRetryReceipt, initialReceiptOf, isPushReceipt, retryAskText,
} from './receipt.ts';
export type {
  CommissionAdapter, CommissionBindingAdapter, CommissionDraft, CommissionFieldErrors, CommissionRatio,
  CommissionReceiptKind, CommissionReceiptLine, CommissionReceiptModel, CommissionReceiptSessionStatus,
  CommissionReceiptTone, N1OutcomeWithInitialReceipt,
} from './types.ts';
