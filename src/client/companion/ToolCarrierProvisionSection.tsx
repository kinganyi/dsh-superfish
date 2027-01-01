import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import { localTime } from "./client.ts";
import {
  confirmToolCarrierProvision,
  fetchToolCarrierProvisionPreview,
  type ToolCarrierProvisionConfirmDto,
  type ToolCarrierProvisionGrayDto,
  type ToolCarrierProvisionPreviewDto,
} from "./tool-capabilities-client.ts";

export const TOOL_CARRIER_PROVISION_TITLE = "工具载体（只读）";
export const TOOL_CARRIER_PROVISION_DEFAULT_TEXT =
  "只读工具载体是 kind 为 tool_carrier 的 BOT，只能使用固定的只读预设能力。本区只读展示当前状态：只有主人点击并二次确认后才会创建，不会自动创建，也不会轮询。";
export const TOOL_CARRIER_PROVISION_CONFIRM_TEXT =
  "确认创建只读工具载体？会创建一个 tool_carrier BOT，并授予固定的预设只读授权（system.health → system:read、project.summary → project:read），有效期 24 小时。";
export const TOOL_CARRIER_PROVISION_BAD_RESULT_TEXT = "只读工具载体返回结果不符合预期，已忽略。";

/** Fixed safe error copy for a failed tool-carrier provisioning request (never raw server text). */
export function toolCarrierProvisionErrorText(code?: string | null): string {
  switch (code) {
    case "TOOL_CARRIER_PROVISION_INVALID":
      return "工具载体开通请求无效。";
    case "TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED":
      return "开通只读工具载体需要显式确认（confirm:true）。";
    case "TOOL_CARRIER_PROVISION_UNAVAILABLE":
      return "工具载体开通服务暂不可用。";
    case "TOOL_CARRIER_PROVISION_CONFIG_INVALID":
      return "工具载体开通配置无效，已拒绝开通。";
    case "TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED":
      return "灰度门未通过，暂不能开通工具载体。";
    case "TOOL_CARRIER_PROVISION_CONFLICT":
      return "工具载体状态冲突，请人工检查后再试。";
    case "TOOL_CARRIER_PROVISION_FAILED":
      return "工具载体开通未完成，请稍后重试。";
    default:
      return "工具载体开通未完成，请稍后重试。";
  }
}

export function toolCarrierProvisionStateLabel(state: ToolCarrierProvisionPreviewDto["state"]): string {
  return state === "provisioned" ? "已存在（provisioned）" : "未创建（absent）";
}

export function toolCarrierProvisionGrayStateLabel(state: ToolCarrierProvisionGrayDto["state"]): string {
  switch (state) {
    case "disabled":
      return "未启用";
    case "observing":
      return "观察中";
    case "ready":
      return "已就绪";
    case "paused":
      return "已暂停";
    default:
      return "未知";
  }
}

export function toolCarrierProvisionReasonText(reason: string | null): string {
  switch (reason) {
    case null:
      return "";
    case "ALREADY_PROVISIONED":
      return "已存在只读工具载体（不会重复创建）。";
    case "CONFIG_INVALID":
      return "工具载体开通配置无效，已拒绝开通。";
    case "GRAY_GATE_BLOCKED":
      return "灰度门未通过，暂不能开通工具载体。";
    default:
      return "当前不可创建只读工具载体。";
  }
}

function graySummaryText(gray: ToolCarrierProvisionGrayDto): string {
  if (!gray.enabled) return "灰度门：未启用";
  const base = `灰度门：已启用 · ${toolCarrierProvisionGrayStateLabel(gray.state)}`;
  return gray.reasons.length > 0 ? `${base} · ${gray.reasons.join("、")}` : base;
}

export interface ToolCarrierProvisionSectionProps {
  readonly onNotice?: (message: string) => void;
}

/**
 * 「工具能力」页的「工具载体（只读）」区：只读展示 GET preview（当前状态 / 是否已存在 /
 * 可创建 / 预设只读授权 / 灰度门），owner 点「创建只读工具载体」后先本地二次确认，再
 * 发送唯一接受的 `{confirm:true}` POST。无自动创建，无轮询。
 */
export function ToolCarrierProvisionSection({ onNotice }: ToolCarrierProvisionSectionProps = {}): ReactNode {
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const [snap, setSnap] = useState<ToolCarrierProvisionPreviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const { notice, setNotice, error, setError } = useFeedback();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ToolCarrierProvisionConfirmDto | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = await fetchToolCarrierProvisionPreview();
      if (!mounted.current) return;
      if (!res.ok) {
        setError({ code: res.code || "TOOL_CARRIER_PROVISION_LOAD_FAILED", message: toolCarrierProvisionErrorText(res.code) });
        return;
      }
      setSnap(res.data);
      setError(null);
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [setError]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);

  const submitConfirm = async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await confirmToolCarrierProvision();
      if (!mounted.current) return;
      if (!res.ok) {
        setError({ code: res.code || "TOOL_CARRIER_PROVISION_FAILED", message: toolCarrierProvisionErrorText(res.code) });
        setConfirming(false);
        return;
      }
      const data = res.data;
      if (!data || typeof data.carrier !== "object" || data.carrier === null
        || typeof data.carrier.botId !== "string") {
        setError({ code: "TOOL_CARRIER_PROVISION_BAD_RESULT", message: TOOL_CARRIER_PROVISION_BAD_RESULT_TEXT });
        setConfirming(false);
        return;
      }
      setConfirming(false);
      setResult(data);
      const message = data.created
        ? "只读工具载体已创建。"
        : data.granted
          ? "已为只读工具载体补齐预设只读授权。"
          : "只读工具载体已存在，未重复创建。";
      if (onNotice) onNotice(message);
      else setNotice(message);
      setSnap((prev) => prev === null ? prev : {
        ...prev,
        state: "provisioned",
        canProvision: false,
        reason: "ALREADY_PROVISIONED",
        carrier: data.carrier,
        presetGrantActive: prev.presetGrantActive || data.granted || data.grant !== null,
      });
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const cancelConfirm = (): void => {
    if (busyRef.current) return;
    setConfirming(false);
    setError(null);
  };

  return <section className="sf-cap-carrier" data-testid="tool-carrier-provision-section"
    aria-label="工具载体（只读）" aria-busy={loading || busy}>
    <div className="sf-cap-title-row">
      <h3 className="sf-cap-title">{TOOL_CARRIER_PROVISION_TITLE}</h3>
      <span className="sf-self-pill" data-testid="tool-carrier-provision-state">
        {loading ? <SfLoading label="正在读取…" variant="compact" /> : snap ? toolCarrierProvisionStateLabel(snap.state) : "未读取"}
      </span>
      <span className="sf-self-pill" data-status="draft">仅主人可确认</span>
    </div>
    <p className="sf-cap-hint">{TOOL_CARRIER_PROVISION_DEFAULT_TEXT}</p>
    {loading && <p className="sf-cap-hint"><SfLoading label="正在读取工具载体状态…" variant="inline" /></p>}
    {!loading && snap && <>
      <dl className="sf-cap-facts" aria-label="工具载体状态详情">
        <div><dt>当前状态</dt><dd data-testid="tool-carrier-provision-state-text">
          {toolCarrierProvisionStateLabel(snap.state)}
        </dd></div>
        <div><dt>是否已存在</dt><dd data-testid="tool-carrier-provision-exists">
          {snap.state === "provisioned" ? "是" : "否"}
        </dd></div>
        <div><dt>可创建</dt><dd data-testid="tool-carrier-provision-can-provision">
          {snap.canProvision ? "是" : "否"}
        </dd></div>
        <div><dt>预设只读授权</dt><dd data-testid="tool-carrier-provision-grant-active">
          {snap.presetGrantActive ? "已生效" : "未生效"}
        </dd></div>
        <div><dt>灰度门</dt><dd data-testid="tool-carrier-provision-gray">{graySummaryText(snap.gray)}</dd></div>
        <div><dt>预设工具</dt><dd data-testid="tool-carrier-provision-preset-tools">{snap.preset.tools.join("、")}</dd></div>
        <div><dt>预设 scope</dt><dd data-testid="tool-carrier-provision-preset-scopes">{snap.preset.scopes.join("、")}</dd></div>
      </dl>
      {snap.carrier !== null && <div className="sf-cap-test-result" data-testid="tool-carrier-provision-carrier">
        <div className="sf-cap-history-head">
          <strong>已存在的只读工具载体</strong>
          <span className="sf-self-pill" data-status="active">{snap.carrier.status}</span>
        </div>
        <p>载体 ID：{snap.carrier.botId}</p>
        <p>名称：{snap.carrier.name} · 类型：{snap.carrier.kind}</p>
      </div>}
      {snap.reason !== null && <p className="sf-cap-hint" data-testid="tool-carrier-provision-reason">
        {toolCarrierProvisionReasonText(snap.reason)}
      </p>}
      {snap.configError !== null && <p className="sf-self-error" data-testid="tool-carrier-provision-config-error">
        配置错误：{snap.configError}
      </p>}
      {snap.canProvision && result === null && !confirming && <div className="sf-cap-actions">
        <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy || loading}
          aria-label="创建只读工具载体" onClick={() => { setError(null); setConfirming(true); }}>
          创建只读工具载体
        </button>
        <span className="sf-cap-hint">点击后还要本地二次确认；只发送固定的 {"{confirm:true}"} 请求体，不会自动创建。</span>
      </div>}
      {confirming && <div className="sf-cap-confirm" role="group" aria-label="确认创建只读工具载体">
        <p className="sf-cap-confirm-text">{TOOL_CARRIER_PROVISION_CONFIRM_TEXT}</p>
        <p className="sf-cap-hint">确认后只会发送 {"{confirm:true}"} 这一固定请求体；不会自动创建，也不会轮询。</p>
        <div className="sf-cap-actions">
          <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy}
            aria-label="确认创建只读工具载体" onClick={() => void submitConfirm()}>
            {busy ? "正在创建…" : "确认创建只读工具载体"}
          </button>
          <button type="button" className="sf-btn sf-btn-sm" disabled={busy}
            aria-label="取消创建只读工具载体" onClick={cancelConfirm}>取消</button>
        </div>
      </div>}
      {result !== null && <div className="sf-cap-test-result" role="region"
        aria-label="只读工具载体创建结果" data-testid="tool-carrier-provision-result">
        <div className="sf-cap-history-head">
          <strong>{result.created ? "只读工具载体已创建" : result.granted ? "已为只读工具载体补齐预设只读授权" : "只读工具载体已存在"}</strong>
          <span className="sf-self-pill" data-status="active">
            {result.created ? "已创建" : result.granted ? "已授权" : "未重复创建"}
          </span>
        </div>
        <p data-testid="tool-carrier-provision-carrier-id">载体 ID：{result.carrier.botId}</p>
        <p>名称：{result.carrier.name} · 状态：{result.carrier.status}</p>
        <p>新建载体：{result.created ? "是" : "否"} · 新授权：{result.granted ? "是" : "否"} · 原本已存在：{result.alreadyProvisioned ? "是" : "否"}</p>
        {result.grant !== null && <p>授权：v{result.grant.version} · 到期：{localTime(new Date(result.grant.expiresAt).toISOString())}</p>}
        {result.auditId !== null && <p>审计编号：{result.auditId}</p>}
      </div>}
    </>}
    {error && (
      <Feedback
        key={error.code + error.message}
        tone="danger"
        code={error.code}
        message={error.message}
        onDismiss={() => setError(null)}
      />
    )}
    {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
    {!loading && !snap && <div className="sf-self-actions">
      <button type="button" className="sf-btn sf-btn-sm" onClick={() => void load()}>重试读取工具载体状态</button>
    </div>}
  </section>;
}
