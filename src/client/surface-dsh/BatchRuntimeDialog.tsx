/**
 * Batch runtime location change dialog opened from `<ContextCard>`.
 *
 * Flow: select sessions -> RuntimePicker -> 查看预演 (preview-batch, read only) -> 确认修改
 * (apply-batch, owner-guarded). Applies session-level overrides only.
 */
import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { RuntimePicker } from "../runtime-picker/RuntimePicker.tsx";
import type {
  BotRuntimeRow,
  RuntimeApplyBatchResult,
  RuntimeOption,
  RuntimePreviewBatchResult,
  RuntimeSelection,
} from "./sample2-types.ts";
import { sample2PostJson } from "../forward/sample2-client.ts";

export interface BatchRuntimeDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly peers: readonly BotRuntimeRow[];
  readonly apiBase: string;
  readonly options?: readonly RuntimeOption[];
  readonly onApplied: (updated: readonly BotRuntimeRow[]) => void;
}

export function BatchRuntimeDialog(props: BatchRuntimeDialogProps): ReactElement {
  const [selected, setSelected] = useState<string[]>([]);
  const [target, setTarget] = useState<RuntimeSelection | null>(null);
  const [preview, setPreview] = useState<RuntimePreviewBatchResult | null>(null);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [appliedText, setAppliedText] = useState<string | null>(null);

  useEffect(() => {
    if (props.open) {
      setSelected([]);
      setPreview(null);
      setError(null);
      setAppliedText(null);
      setBusy(null);
    }
  }, [props.open]);

  const toggle = (sessionId: string): void => {
    setPreview(null);
    setSelected((prev) =>
      prev.includes(sessionId) ? prev.filter((id) => id !== sessionId) : [...prev, sessionId],
    );
  };

  const buildBody = (): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      sessionUids: selected,
      targetDeviceId: target?.deviceId ?? "",
      targetAgentId: target?.agentId ?? "",
    };
    if (target?.model) body.targetModel = target.model;
    return body;
  };

  const handlePreview = async (): Promise<void> => {
    if (busy || selected.length === 0 || !target) return;
    setBusy("preview");
    setError(null);
    try {
      const result = await sample2PostJson<RuntimePreviewBatchResult>(
        props.apiBase,
        "/runtime/preview-batch",
        buildBody(),
      );
      setPreview(result);
    } catch {
      setError("预演读取失败，请稍后再试");
    } finally {
      setBusy(null);
    }
  };

  const handleApply = async (): Promise<void> => {
    if (busy || !preview) return;
    setBusy("apply");
    setError(null);
    try {
      const result = await sample2PostJson<RuntimeApplyBatchResult>(
        props.apiBase,
        "/runtime/apply-batch",
        buildBody(),
      );
      props.onApplied(result.updated ?? []);
      setAppliedText(`已更新 ${result.updated?.length ?? 0} 个会话的运行位置`);
      props.onClose();
    } catch {
      setError("确认修改未成功，请稍后再试");
    } finally {
      setBusy(null);
    }
  };

  return (
    <SfDialog layoutKind="picker"
      open={props.open}
      title="批量调整运行位置"
      width={640}
      onClose={() => props.onClose()}
      footer={
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" onClick={() => props.onClose()}>
            取消
          </button>
          <button
            type="button"
            data-testid="batch-runtime-preview-btn"
            disabled={busy !== null || selected.length === 0 || !target}
            onClick={() => void handlePreview()}
          >
            查看预演
          </button>
          <button
            type="button"
            data-testid="batch-runtime-apply-btn"
            disabled={busy !== null || !preview}
            onClick={() => void handleApply()}
          >
            确认修改
          </button>
        </div>
      }
    >
      <div data-testid="batch-runtime-dialog">
        <p style={{ marginTop: 0 }}>选择要调整的会话（只改会话级运行位置，不改伙伴默认偏好）：</p>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {props.peers.map((peer) => (
            <label key={peer.botId} style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                type="checkbox"
                data-testid={`batch-runtime-check-${peer.botId}`}
                checked={selected.includes(peer.sessionUid)}
                onChange={() => toggle(peer.sessionUid)}
              />
              <span>{peer.name}</span>
              <span style={{ color: "var(--dsw-alias-label-secondary)", fontSize: 15 }}>
                {peer.deviceLabel} · {peer.agentLabel}
              </span>
            </label>
          ))}
        </div>
        <div style={{ marginTop: 10 }}>
          <RuntimePicker
            options={props.options}
            apiBase={props.apiBase}
            compact
            source="explicit"
            onChange={(next) => {
              setTarget(next);
              setPreview(null);
            }}
          />
        </div>
        {preview ? (
          <div data-testid="batch-runtime-preview" style={{ marginTop: 10, border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 8, padding: 8 }}>
            <div>{preview.diffSummary}</div>
            <div style={{ color: "var(--dsw-alias-label-secondary)", fontSize: 15 }}>
              影响 {preview.affectedCount} 个会话；正在运行不受影响 {preview.runningUnaffectedCount} 个；来源：{preview.nextSourceLabel}
            </div>
          </div>
        ) : null}
        {appliedText ? (
          <div data-testid="batch-runtime-applied" style={{ color: "var(--dsw-alias-state-success-primary)" }}>
            {appliedText}
          </div>
        ) : null}
        {error ? (
          <div role="status" style={{ color: "var(--dsw-alias-state-error-primary)" }}>
            {error}
          </div>
        ) : null}
      </div>
    </SfDialog>
  );
}
