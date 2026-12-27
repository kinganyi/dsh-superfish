/**
 * 卡片与阅读器共享的直接验收/退回/发起迭代控件。
 * - 通过验收：POST /kr-decision accept -> 立即展示「已验收」；
 * - 退回：常用短语 chips 一键填入理由 -> POST /kr-decision reject -> 展示统一投递队列回执与投递状态；
 * - 发起迭代：accepted/delivered 卡片可生成新版本交付。
 */
import { useState, type ReactElement } from "react";
import { createDeliveryApi } from "./api.ts";
import type { DeliveryReceipt, KrCard, KrDecisionResponse } from "./types.ts";

export const DEFAULT_REJECT_CHIPS = ["画面节奏再紧凑些", "需要补一版说明"] as const;

export interface DecisionControlsProps {
  readonly kr: KrCard;
  readonly apiBase?: string;
  readonly onKrChanged?: (updatedKr: KrCard, result: KrDecisionResponse) => void;
  readonly compact?: boolean;
  /** 可选受控投递回执：成果台按 krId 共享，避免卡片从待处理队列移除卸载后回执丢失 */
  readonly controlledReceipt?: DeliveryReceipt | null;
  readonly onReceiptChange?: (receipt: DeliveryReceipt | null) => void;
}

export function DecisionControls(props: DecisionControlsProps): ReactElement {
  const { kr } = props;
  const api = createDeliveryApi(props.apiBase);
  const [busy, setBusy] = useState<"accept" | "reject" | "iterate" | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [localReceipt, setLocalReceipt] = useState<DeliveryReceipt | null>(null);
  const receipt = props.controlledReceipt !== undefined ? props.controlledReceipt : localReceipt;
  const setReceipt = (r: DeliveryReceipt | null): void => {
    setLocalReceipt(r);
    props.onReceiptChange?.(r);
  };
  const [infoText, setInfoText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const handleAccept = async (): Promise<void> => {
    if (busy) return;
    setBusy("accept");
    setErrorText(null);
    setInfoText(null);
    setReceipt(null);
    try {
      const res = await api.postDecision({ krId: kr.krId, decision: "accept" });
      const merged = { ...kr, ...res.kr };
      setRejectOpen(false);
      setInfoText("已通过验收");
      props.onKrChanged?.(merged, res);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "验收操作失败，请重试");
    } finally {
      setBusy(null);
    }
  };

  const handleRejectConfirm = async (): Promise<void> => {
    if (busy) return;
    const finalReason = reason.trim();
    if (!finalReason) return;
    setBusy("reject");
    setErrorText(null);
    setInfoText(null);
    setReceipt(null);
    try {
      const res = await api.postDecision({ krId: kr.krId, decision: "reject", reason: finalReason });
      let merged = { ...kr, ...res.kr, rejectReason: res.kr.rejectReason ?? finalReason };
      setRejectOpen(false);
      setReason("");
      if (res.deliveryReceipt) {
        setReceipt(res.deliveryReceipt);
      } else {
        setInfoText("结果已提交，投递状态待核实");
        try {
          const fresh = await api.getKrDetail(kr.krId);
          if (fresh.kr.krId === kr.krId && fresh.kr.status === res.kr.status) {
            merged = { ...merged, ...fresh.kr, rejectReason: fresh.kr.rejectReason ?? merged.rejectReason };
          }
        } catch {
          // The validated decision is still authoritative even if this read failed.
        }
      }
      props.onKrChanged?.(merged, res);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "退回请求失败，请重试");
    } finally {
      setBusy(null);
    }
  };

  const handleIterate = async (): Promise<void> => {
    if (busy) return;
    setBusy("iterate");
    setErrorText(null);
    setInfoText(null);
    setReceipt(null);
    try {
      const res = await api.postDecision({ krId: kr.krId, decision: "iterate" });
      const newVersion = res.newVersion;
      const versions = newVersion
        ? kr.versions.some((v) => v.versionId === newVersion.versionId)
          ? kr.versions.map((v) => (v.versionId === newVersion.versionId ? newVersion : v))
          : [...kr.versions, newVersion]
        : kr.versions;
      const merged: KrCard = {
        ...kr,
        ...(res.kr ?? {}),
        versions,
        currentVersionId: newVersion ? newVersion.versionId : (res.kr?.currentVersionId ?? kr.currentVersionId),
      };
      setInfoText(newVersion ? `已发起迭代，生成新版本 ${newVersion.label} 交付` : "已发起迭代");
      props.onKrChanged?.(merged, res);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : "发起迭代失败，请重试");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="sf-dl-decision-controls" style={{ display: "flex", flexDirection: "column", gap: 7 }} onClick={(e) => e.stopPropagation()}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
        <button data-sf-cap="delivery.accept"
          type="button"
          className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-ok"
          data-testid={`accept-kr-${kr.krId}`}
          disabled={busy !== null}
          onClick={() => void handleAccept()}
        >
          通过验收
        </button>
        <button data-sf-cap="delivery.reject"
          type="button"
          className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-danger"
          data-testid={`open-reject-${kr.krId}`}
          aria-expanded={rejectOpen}
          disabled={busy !== null}
          onClick={() => {
            setRejectOpen((v) => !v);
            setErrorText(null);
          }}
        >
          退回
        </button>
        {kr.status === "accepted" || kr.status === "delivered" ? (
          <button
            type="button"
            className="sf-dl-btn sf-dl-btn-sm"
            data-testid={`iterate-kr-${kr.krId}`}
            disabled={busy !== null}
            onClick={() => void handleIterate()}
          >
            发起迭代
          </button>
        ) : null}
      </div>

      {rejectOpen ? (
        <div className="sf-dl-subpanel" data-testid={`reject-form-${kr.krId}`} style={{ padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
          <input
            type="text"
            className="sf-dl-input"
            aria-label="退回理由"
            data-testid={`reject-reason-${kr.krId}`}
            placeholder="写一句退回修改理由"
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          {!reason.trim() ? <span role="status" style={{ fontSize: 15 }}>请填写退回原因</span> : null}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
            {DEFAULT_REJECT_CHIPS.map((chip) => (
              <button
                key={chip}
                type="button"
                className="sf-dl-chip"
                data-testid={`reject-chip-${chip}`}
                onClick={() => setReason(chip)}
              >
                {chip}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <button type="button" className="sf-dl-btn sf-dl-btn-sm" onClick={() => setRejectOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-danger"
              data-testid={`confirm-reject-${kr.krId}`}
              disabled={busy !== null || !reason.trim()}
              onClick={() => void handleRejectConfirm()}
            >
              确认退回
            </button>
          </div>
        </div>
      ) : null}

      {infoText ? <div role="status" style={{ fontSize: 15 }} data-testid={`decision-notice-${kr.krId}`}>{infoText}</div> : null}
      {receipt ? (
        <div className="sf-dl-notice-ok" data-testid={`delivery-receipt-${kr.krId}`} role="status">
          <div>{receipt.message}</div>
          <div className="sf-dl-muted" data-testid={`delivery-state-${kr.krId}`}>
            投递回执状态：{receipt.deliveryState}
            {receipt.deliveryState === "host_queued" ? "（已进入统一投递队列）" : ""}
          </div>
        </div>
      ) : null}
      {errorText ? <div className="sf-dl-notice-err" role="alert">{errorText}</div> : null}
    </div>
  );
}
