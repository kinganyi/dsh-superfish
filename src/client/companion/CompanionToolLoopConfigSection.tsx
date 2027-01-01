import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import {
  fetchCompanionToolLoopConfig,
  setCompanionToolLoopEnabled,
  type CompanionToolLoopConfigSnapshotDto,
} from "./tool-capabilities-client.ts";

export const TOOL_LOOP_CONFIG_TITLE = "对话工具循环（实验）";
export const TOOL_LOOP_CONFIG_CONFIRM_TEXT =
  "确认开启对话工具循环（实验）？开启后会开启模型工具调用（模型可在对话中发起工具调用），并可能消耗模型调用额度。";
export const TOOL_LOOP_CONFIG_DEFAULT_TEXT =
  "默认关闭。只有主人可以开启或关闭；开启前会再次确认。开启后模型可以在对话中发起工具调用，可能消耗模型调用额度。";

/** Fixed safe error copy for a failed tool-loop config request (never raw server errors). */
export function companionToolLoopConfigErrorMessage(code?: string | null): string {
  switch (code) {
    case "TOOL_LOOP_CONFIG_CONFIRM_REQUIRED":
      return "开启对话工具循环（实验）需要二次确认。";
    case "TOOL_LOOP_CONFIG_UNAVAILABLE":
      return "当前 Companion V2 配置未启用，无法切换对话工具循环。";
    case "TOOL_LOOP_CONFIG_INVALID":
      return "对话工具循环配置请求无效。";
    default:
      return "对话工具循环设置没有完成，请稍后重试。";
  }
}

/** Why the switch is not editable here; content-free codes only. */
export function toolLoopConfigUnavailableText(
  snap: Pick<CompanionToolLoopConfigSnapshotDto, "companionV2" | "code">,
): string {
  switch (snap.companionV2) {
    case "missing":
      return "未启用 Companion V2：未找到 companion-v2.json，无法切换对话工具循环（不会自动新建配置）。";
    case "disabled":
      return "未启用 Companion V2：companion-v2.json 的 enabled 不是 true，无法切换对话工具循环。";
    case "invalid":
      return `companion-v2.json 无效${snap.code ? `（${snap.code}）` : ""}，已按 fail-closed 保持原样，无法切换对话工具循环。`;
    default:
      return "";
  }
}

export interface CompanionToolLoopConfigSectionProps {
  readonly onNotice?: (message: string) => void;
}

/**
 * 「工具能力」页的「对话工具循环（实验）」配置区：只读展示当前 toolLoop.enabled，owner 可切换。
 * 开启前必须经过本地二次确认（明确提示会开启模型工具调用、可能消耗模型调用额度）；关闭直接
 * 保存。它只调用 owner-only 的 GET/POST 配置路由，不调用模型、不自动轮询、不自动开启。
 */
export function CompanionToolLoopConfigSection({ onNotice }: CompanionToolLoopConfigSectionProps = {}): ReactNode {
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const [snap, setSnap] = useState<CompanionToolLoopConfigSnapshotDto | null>(null);
  const [loading, setLoading] = useState(true);
  const { notice, setNotice, error, setError } = useFeedback();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const result = await fetchCompanionToolLoopConfig();
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "TOOL_LOOP_CONFIG_LOAD_FAILED", message: companionToolLoopConfigErrorMessage(result.code) });
        return;
      }
      setSnap(result.data);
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

  const submit = async (enabled: boolean): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await setCompanionToolLoopEnabled(enabled);
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "TOOL_LOOP_CONFIG_SAVE_FAILED", message: companionToolLoopConfigErrorMessage(result.code) });
        setConfirming(false);
        return;
      }
      setSnap(result.data);
      setConfirming(false);
      const message = result.data.enabled
        ? "对话工具循环（实验）已开启。"
        : "对话工具循环（实验）已关闭。";
      const reloadText = result.data.reloadRequired ? "需重启或重新加载 SuperFish 宿主后生效。" : "";
      // A hosting panel (CapabilityCenter / ManageSelfModal) receives onNotice and renders the
      // single floating card itself; standalone use renders its own card here.
      if (onNotice) onNotice(`${message}${reloadText}`);
      else setNotice(`${message}${reloadText}`);
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const onToggle = (next: boolean): void => {
    if (busy || !snap || !snap.editable) return;
    setError(null);
    setNotice(null);
    if (next) {
      setConfirming(true);
      return;
    }
    void submit(false);
  };

  return <section className="sf-cap-loop" data-testid="tool-loop-config-section"
    aria-label="对话工具循环（实验）配置">
    <div className="sf-cap-title-row">
      <h3 className="sf-cap-title">{TOOL_LOOP_CONFIG_TITLE}</h3>
      <span className="sf-self-pill" data-testid="tool-loop-config-state"
        data-enabled={snap?.enabled === true ? "true" : "false"}>
        {loading ? <SfLoading label="正在读取…" variant="compact" /> : snap ? (snap.enabled ? "已开启" : "已关闭（默认）") : "未读取"}
      </span>
      <span className="sf-self-pill" data-status="draft">仅主人可配置</span>
    </div>
    <p className="sf-cap-hint">{TOOL_LOOP_CONFIG_DEFAULT_TEXT}</p>
    {loading && <p className="sf-cap-hint"><SfLoading label="正在读取对话工具循环设置…" variant="inline" /></p>}
    {!loading && snap && <>
      <p className="sf-cap-hint" data-testid="tool-loop-config-fact">
        当前 toolLoop.enabled：{snap.enabled ? "true" : "false"}（{snap.enabled ? "已开启" : "已关闭（默认）"}）
      </p>
      {!snap.editable && <p className="sf-cap-hint" data-testid="tool-loop-config-unavailable">
        {toolLoopConfigUnavailableText(snap)}
      </p>}
      {snap.editable && <>
        {snap.reloadRequired && <p className="sf-self-notice" role="status" data-testid="tool-loop-config-reload">
          已保存的改动需要重启或重新加载 SuperFish 宿主后生效。
        </p>}
        <label className="sf-cap-check">
          <input type="checkbox" role="switch" aria-label="对话工具循环（实验）开关"
            data-testid="tool-loop-config-toggle"
            checked={snap.enabled} disabled={busy || loading}
            onChange={(event) => onToggle(event.target.checked)} />
          <span><strong>允许对话中使用工具循环（实验）</strong>：默认关闭；开启后会开启模型工具调用，可能消耗模型调用额度。</span>
        </label>
        {confirming && <div className="sf-cap-confirm" role="group" aria-label="确认开启对话工具循环（实验）">
          <p className="sf-cap-confirm-text">{TOOL_LOOP_CONFIG_CONFIRM_TEXT}</p>
          <p className="sf-cap-hint">确认后才会保存开启；关闭该开关即可随时停用。</p>
          <div className="sf-cap-actions">
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy}
              onClick={() => void submit(true)}>{busy ? "正在保存…" : "确认开启（可能产生模型调用）"}</button>
            <button type="button" className="sf-btn sf-btn-sm" disabled={busy}
              onClick={() => setConfirming(false)}>取消</button>
          </div>
        </div>}
      </>}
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
      <button type="button" className="sf-btn sf-btn-sm" onClick={() => void load()}>重试读取对话工具循环设置</button>
    </div>}
  </section>;
}
