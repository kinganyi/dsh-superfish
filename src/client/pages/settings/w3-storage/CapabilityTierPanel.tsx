/**
 * W3 设置与备份中心 · 全能力三层开关（L0 快速开关 / L1 AI 帮配 / L2 人工确认矩阵）。
 *
 * 数据源与 M2 的 CapabilityGovernancePanel 相同：实时能力目录来自 /v3/w24-capabilities/catalog
 * 背后的同一个 CapabilityDescriber（capabilityId / riskLevel / riskReasonZh 完全一致）；
 * 开关状态与策略规则落在既有 sf_capability_catalog.enabled / sf_capability_policy_rules（真实表），
 * 不另建第二套能力开关库。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { SfLoading } from "../../../components/SfLoading.tsx";
import { SfDialog } from "../../../components/ui/SfDialog.tsx";
import { w3StorageApi, type W3CapabilityItem, type W3CapabilityLayers } from "./api.ts";
import { W3_STORAGE_CSS } from "./styles.ts";
import { SfButton } from "../../../components/ui/SfButton.tsx";
import { SfInput } from "../../../components/ui/SfInput.tsx";

export interface CapabilityTierPanelProps {
  readonly isActive?: boolean;
  /** 受控的层级页签请求：搜索直达子项时切到指定层级；不传时保持组件内自由切换。 */
  readonly requestedTier?: TierKey | null;
  readonly onRequestedTierHandled?: () => void;
}

export type TierKey = "L0" | "L1" | "L2";

const TIER_TABS: readonly { readonly key: TierKey; readonly label: string; readonly hint: string }[] = [
  { key: "L0", label: "L0 只读快速开关", hint: "只读能力不改动内容，可单开关，也可本组全开 / 全关（批量会先确认）。" },
  { key: "L1", label: "L1 可写能力 AI 帮配", hint: "可写能力可能改动内容：按真实策略字段保存一条规则（效果 / 优先级 / 需要工单 / 作用域）。" },
  { key: "L2", label: "L2 人工确认矩阵", hint: "危险或外部执行能力：逐项选择审批模式并保存，枚举严格对应后端 PolicyEffect。" },
];

const EFFECT_OPTIONS: readonly { readonly value: string; readonly label: string }[] = [
  { value: "require_approval", label: "每次人工确认（require_approval）" },
  { value: "allow", label: "允许（allow）" },
  { value: "deny", label: "禁止（deny）" },
];

function tierItems(data: W3CapabilityLayers | null, tier: TierKey): readonly W3CapabilityItem[] {
  return data?.layers?.[tier]?.items ?? [];
}

export function CapabilityTierPanel(props: CapabilityTierPanelProps): ReactNode {
  const isActive = props.isActive !== false;
  const [data, setData] = useState<W3CapabilityLayers | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<TierKey>("L0");
  const { onRequestedTierHandled, requestedTier } = props;
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"on" | "off" | null>(null);

  useEffect(() => {
    if (!requestedTier) return;
    setTab(requestedTier);
    onRequestedTierHandled?.();
  }, [onRequestedTierHandled, requestedTier]);

  const [selectedId, setSelectedId] = useState("");
  const [effect, setEffect] = useState("require_approval");
  const [priority, setPriority] = useState("100");
  const [requireTicket, setRequireTicket] = useState(true);
  const [scopeFilter, setScopeFilter] = useState("");
  const [l2Draft, setL2Draft] = useState<Record<string, string>>({});

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    const res = await w3StorageApi.capabilityLayers();
    setLoading(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setData(res.data);
    setSelectedId((current) => current || (res.data.layers.L1.items[0]?.capabilityId ?? ""));
  }, []);

  useEffect(() => {
    if (isActive) void load();
  }, [isActive, load]);

  const afterAction = async (text: string): Promise<void> => {
    setNotice(text);
    await load();
  };

  const toggleOne = async (item: W3CapabilityItem): Promise<void> => {
    setBusy(`toggle:${item.capabilityId}`);
    setError(null);
    const res = await w3StorageApi.capabilityToggle(item.capabilityId, !item.enabled);
    setBusy(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    await afterAction(`${item.nameZh} 已${!item.enabled ? "开启" : "关闭"}。`);
  };

  const doBatch = async (enabled: boolean): Promise<void> => {
    const ids = tierItems(data, "L0").map((i) => i.capabilityId);
    setConfirm(null);
    setBusy(enabled ? "batch:on" : "batch:off");
    setError(null);
    const res = await w3StorageApi.capabilityBatchToggle(ids, enabled);
    setBusy(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    await afterAction(`L0 本组已${enabled ? "全开" : "全关"}：更新 ${res.data.updated}/${res.data.total} 项。`);
  };

  const saveRule = async (capabilityId: string, resolvedEffect: string): Promise<void> => {
    const parsedPriority = Number.parseInt(priority, 10);
    setBusy(`save:${capabilityId}`);
    setError(null);
    const res = await w3StorageApi.capabilityPolicyRule({
      capabilityId,
      effect: resolvedEffect,
      priority: Number.isFinite(parsedPriority) ? parsedPriority : 100,
      requireTicket,
      scopeFilter: scopeFilter.split(",").map((s) => s.trim()).filter(Boolean),
    });
    setBusy(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    await afterAction(`策略已保存：${res.data.capabilityId} → ${res.data.effect}（规则 ${res.data.ruleId}）`);
  };

  const saveL1 = async (): Promise<void> => {
    if (!selectedId) {
      setError("请先选择一项 L1 可写能力。");
      return;
    }
    await saveRule(selectedId, effect);
  };

  const saveL2 = async (item: W3CapabilityItem): Promise<void> => {
    const chosen = l2Draft[item.capabilityId] ?? item.activeEffect ?? item.defaultPolicy ?? "require_approval";
    await saveRule(item.capabilityId, chosen);
  };

  return (
    <section className="w3s-root" aria-label="全能力三层开关">
      <style>{W3_STORAGE_CSS}</style>
      <div className="w3s-card">
        <div className="w3s-row" style={{ justifyContent: "space-between" }}>
          <strong className="w3s-title">全能力三层开关</strong>
          <SfButton type="button"  disabled={loading} onClick={() => void load()}>
            {loading ? <SfLoading variant="compact" label="读取中…" /> : "刷新能力目录"}
          </SfButton>
        </div>
        <p className="w3s-sub">
          能力目录与「协作与存储治理 → 能力治理」同源（/v3/w24-capabilities/catalog 的 CapabilityDescriber），
          三层按 riskLevel 划分：L0 只读快速开关 · L1 可写 AI 帮配 · L2 人工确认矩阵。
        </p>
        {error && <div role="alert" className="w3s-alert">{error}</div>}
        {notice && <div role="status" className="w3s-ok">{notice}</div>}
        <div className="w3s-tabs" role="tablist" aria-label="全能力三层开关分组">
          {TIER_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              className="w3s-tab"
              aria-selected={tab === t.key}
              onClick={() => { setTab(t.key); setNotice(null); }}
            >
              {t.label}（{data ? data.counts[t.key] : "…"}）
            </button>
          ))}
        </div>
        <p className="w3s-sub">{TIER_TABS.find((t) => t.key === tab)?.hint}</p>
      </div>

      {tab === "L0" && (
        <div className="w3s-card" data-setting-anchor="cap-l0">
          <div className="w3s-row">
            <SfButton type="button"  disabled={busy !== null || tierItems(data, "L0").length === 0} onClick={() => setConfirm("on")}>
              本组全开
            </SfButton>
            <SfButton type="button"  disabled={busy !== null || tierItems(data, "L0").length === 0} onClick={() => setConfirm("off")}>
              本组全关
            </SfButton>
          </div>
          {tierItems(data, "L0").length === 0 ? <div className="w3s-sub">暂无 L0 只读能力。</div> : (
            <table className="w3s-table">
              <thead><tr><th>能力</th><th>用途</th><th>状态</th><th>开关</th></tr></thead>
              <tbody>
                {tierItems(data, "L0").map((item) => (
                  <tr key={item.capabilityId}>
                    <td>{item.nameZh}<br /><span className="w3s-mono">{item.toolName}</span></td>
                    <td>{item.purposeZh}</td>
                    <td>{item.enabled ? <span className="w3s-ok">已开启</span> : <span className="w3s-bad">已关闭</span>}</td>
                    <td>
                      <SfButton type="button"  disabled={busy !== null} onClick={() => void toggleOne(item)}>
                        {busy === `toggle:${item.capabilityId}` ? <SfLoading variant="compact" label="保存中…" /> : item.enabled ? "关闭" : "开启"}
                      </SfButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === "L1" && (
        <div className="w3s-card" data-setting-anchor="cap-l1">
          <strong className="w3s-title">L1 可写能力 · AI 帮配策略</strong>
          <p className="w3s-sub">
            只展示后端真实支持的策略字段：effect（allow / deny / require_approval）、priority（整数优先级，越大越先匹配）、
            requireTicket（是否需要人工工单）、scopeFilter（作用域列表）。保存后立即写入 sf_capability_policy_rules 并回读生效。
          </p>
          {tierItems(data, "L1").length === 0 ? <div className="w3s-sub">暂无 L1 可写能力。</div> : (
            <table className="w3s-table">
              <thead><tr><th>能力</th><th>用途</th><th>当前生效</th></tr></thead>
              <tbody>
                {tierItems(data, "L1").map((item) => (
                  <tr key={item.capabilityId}>
                    <td>{item.nameZh}<br /><span className="w3s-mono">{item.toolName}</span></td>
                    <td>{item.purposeZh}</td>
                    <td>{item.activeEffect ?? item.defaultPolicy ?? "deny"}{item.activeRuleId ? ` · ${item.activeRuleId}` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="w3s-row">
            <label>选择能力{" "}
              <select className="w3s-input" aria-label="L1 能力" value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
                {tierItems(data, "L1").map((item) => <option key={item.capabilityId} value={item.capabilityId}>{item.nameZh}</option>)}
              </select>
            </label>
            <label>处置{" "}
              <select className="w3s-input" aria-label="L1 策略效果" value={effect} onChange={(e) => setEffect(e.target.value)}>
                {EFFECT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
            <label>优先级{" "}
              <SfInput  aria-label="L1 策略优先级" type="number" value={priority} onChange={(e) => setPriority(e.target.value)} style={{ width: 90 }} />
            </label>
            <label>
              <input type="checkbox" checked={requireTicket} onChange={(e) => setRequireTicket(e.target.checked)} /> 需要人工工单
            </label>
            <label>作用域{" "}
              <SfInput  aria-label="L1 作用域" value={scopeFilter} onChange={(e) => setScopeFilter(e.target.value)} placeholder="逗号分隔，可留空" />
            </label>
            <SfButton variant="primary" type="button"  disabled={busy !== null} onClick={() => void saveL1()}>
              {busy === `save:${selectedId}` ? <SfLoading variant="compact" label="保存中…" /> : "保存策略"}
            </SfButton>
          </div>
        </div>
      )}

      {tab === "L2" && (
        <div className="w3s-card" data-setting-anchor="cap-l2">
          <strong className="w3s-title">L2 危险 / 外部执行 · 人工确认矩阵</strong>
          <p className="w3s-sub">逐项选择当前生效的审批模式（后端 PolicyEffect 枚举：require_approval / allow / deny），保存后立即生效。</p>
          {tierItems(data, "L2").length === 0 ? <div className="w3s-sub">暂无 L2 危险或外部执行能力。</div> : (
            <table className="w3s-table">
              <thead><tr><th>能力</th><th>风险说明</th><th>当前生效</th><th>审批模式</th><th>保存</th></tr></thead>
              <tbody>
                {tierItems(data, "L2").map((item) => {
                  const current = item.activeEffect ?? item.defaultPolicy ?? "require_approval";
                  return (
                    <tr key={item.capabilityId}>
                      <td>{item.nameZh}<br /><span className="w3s-mono">{item.toolName}</span></td>
                      <td>{item.riskReasonZh}</td>
                      <td>{current}{item.activeRuleId ? ` · ${item.activeRuleId}` : ""}</td>
                      <td>
                        <select
                          className="w3s-input"
                          aria-label={`L2 审批模式 ${item.nameZh}`}
                          value={l2Draft[item.capabilityId] ?? current}
                          onChange={(e) => setL2Draft((prev) => ({ ...prev, [item.capabilityId]: e.target.value }))}
                        >
                          {EFFECT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      </td>
                      <td>
                        <SfButton type="button"  disabled={busy !== null} onClick={() => void saveL2(item)}>
                          {busy === `save:${item.capabilityId}` ? <SfLoading variant="compact" label="保存中…" /> : "保存本行"}
                        </SfButton>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      {data && data.rules.length > 0 && (
        <div className="w3s-card">
          <strong className="w3s-title">当前生效策略规则（{data.rules.length} 条）</strong>
          <table className="w3s-table">
            <thead><tr><th>规则</th><th>匹配能力</th><th>效果</th><th>优先级</th><th>需工单</th></tr></thead>
            <tbody>
              {data.rules.map((r) => (
                <tr key={r.ruleId}>
                  <td className="w3s-mono">{r.ruleId}</td>
                  <td className="w3s-mono">{r.capabilityPattern}</td>
                  <td>{r.effect}</td>
                  <td>{r.priority}</td>
                  <td>{r.requireTicket ? "是" : "否"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <SfDialog layoutKind="review"
        open={confirm !== null}
        title={confirm === "on" ? "确认本组全开" : "确认本组全关"}
        onClose={() => setConfirm(null)}
        width={860}
        footer={(
          <>
            <SfButton type="button"  onClick={() => setConfirm(null)}>取消</SfButton>
            <SfButton variant="primary" type="button"  onClick={() => void doBatch(confirm === "on")}>确认</SfButton>
          </>
        )}
      >
        <p>
          将把本组 {tierItems(data, "L0").length} 项 L0 只读能力全部{confirm === "on" ? "开启" : "关闭"}。
          保存后会逐项写入 sf_capability_catalog.enabled 并回读显示真实状态。
        </p>
      </SfDialog>
    </section>
  );
}
